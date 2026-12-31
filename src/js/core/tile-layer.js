/**
 * tile-layer.js —— 超高倍缩放时的「高清分块」层（浏览 / 批注模式共用，2026 重构版）。
 *
 * 【为什么需要它】
 * 整页位图受 canvas 单边/面积上限与内存约束：600% 缩放时一页需要 7000×10000 设备像素，
 * 根本渲染不起，只能降采样 → 放到最大就发糊。分块只画「视口附近」这一小块区域：
 *   - 每块在页面 CSS 坐标里若干百 px 见方，按屏幕真实 DPR 渲染成 1:1 设备像素；
 *   - 视口区域需要的总像素只和视口大小有关，与缩放倍率无关 → 放多大都清晰；
 *   - 光栅化交给 PDF.js 的 renderer worker，主线程只收到 ImageBitmap 帧后做一次合成。
 *
 * 【代（generation）与过渡】
 * - 每次「缩放」把当前代整体 CSS 缩放到新比例，作为旧图过渡层；新代只补视口附近的块，
 *   全部块就绪后旧代淡出并释放。这就是 PDF 阅读器常见的“先糊一下 → 迅速变清晰”。
 * - 旋转 / 视口尺寸变化 / DPR 变化无法用缩放过渡 → 直接换新代。
 * - 旧版有一个 validateAndRepair 每次缩放都把两代全部丢弃重建一次（画两遍、闪一下，
 *   还会让本可显示的旧代消失）。这一版不再有任何“反复自检重建”：代际只由上面的
 *   事件驱动，状态永远与最近一次 update(view) 一致。
 *
 * 【只替换脏块、像素无缝】
 * - 几何按「左右/上下边界分别取整」计算相邻块共享同一条像素边，杜绝 1px 缝或叠。
 * - 滚动时仅丢弃不在新计划里的块、只补缺失的块；已就绪的块原样保留。
 * - 块画布在渲染成功后才挂进 DOM（并在挂入后做 CSS 淡入），半成品/被取消的块不会
 *   被合成到页面上，避免“错位/叠影”。
 *
 * 【内存】
 * 单页有块数上限与总像素预算两道护栏；视口越大/DPR 越高，像素密度自动压低。
 * 释放时 canvas 宽高置 0 才真正回收 backing store。
 */

/** 预取缓冲：视口四周各扩 0.2 个视口（viewer 计算 visibleRect 时用同一个值） */
export let TILE_PREFETCH_RATIO = 0.2;
/** 整页“底图”的像素预算：分块生效时，整页位图只当垫底，不需要清晰 */
export let BACKDROP_MAX_PIXELS = 2_500_000;
/** 整页位图清晰度 < 屏幕密度的 85% → 启用分块补丁 */
export let TILE_ENTER_RATIO = 0.85;
/** 恢复到 95% 以上才关掉分块（滞回，避免在阈值附近反复重绘整页） */
export let TILE_EXIT_RATIO = 0.95;
/** 单块在页面 CSS 坐标里的边长候选（从密到疏，自适应块数上限） */
let TILE_SIZES = [512, 640, 768, 1024];
/** 单页最多同时持有 / 排队多少块 */
let MAX_TILES_PER_PAGE = 12;
/** 单页分块的总像素预算（约 64MB 位图） */
let MAX_TILE_PIXELS = 16_000_000;
/** 块的分块 DPR 上限 */
let MAX_TILE_DPR = 3;
/** 新块淡入时长（和 CSS 里的动画时长保持一致） */
let TILE_FADE_MS = 150;
/** 失败/被取消的块重试间隔与次数上限 */
let RETRY_DELAY = 120;
let MAX_RETRIES = 3;

function tuningNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

/** 由 config.json 的 tuning.tiles 注入。 */
export function configureTileTuning(tuning = {}) {
  TILE_PREFETCH_RATIO = tuningNumber(tuning.prefetchRatio, TILE_PREFETCH_RATIO);
  BACKDROP_MAX_PIXELS = tuningNumber(tuning.backdropMaxPixels, BACKDROP_MAX_PIXELS);
  TILE_ENTER_RATIO = tuningNumber(tuning.enterRatio, TILE_ENTER_RATIO);
  TILE_EXIT_RATIO = tuningNumber(tuning.exitRatio, TILE_EXIT_RATIO);
  if (Array.isArray(tuning.sizes) && tuning.sizes.length) {
    TILE_SIZES = tuning.sizes.map(Number).filter((value) => Number.isFinite(value) && value > 0);
    if (!TILE_SIZES.length) TILE_SIZES = [512, 640, 768, 1024];
  }
  MAX_TILES_PER_PAGE = tuningNumber(tuning.maxPerPage, MAX_TILES_PER_PAGE);
  MAX_TILE_PIXELS = tuningNumber(tuning.maxPixels, MAX_TILE_PIXELS);
  MAX_TILE_DPR = tuningNumber(tuning.maxDpr, MAX_TILE_DPR);
  TILE_FADE_MS = tuningNumber(tuning.fadeMs, TILE_FADE_MS);
  RETRY_DELAY = tuningNumber(tuning.retryDelayMs, RETRY_DELAY);
  MAX_RETRIES = tuningNumber(tuning.maxRetries, MAX_RETRIES);
}

const clamp = (value, min, max) => Math.min(Math.max(value, min), max);

/** canvas 宽高置 0 才会让浏览器真正释放 backing store */
function freeCanvas(canvas) {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
  canvas.remove();
}

export class TileLayer {
  #engine;
  #pageNumber;

  /** @type {HTMLDivElement|null} 分块层的宿主（占位块里的绝对定位层） */
  #host = null;
  /** 当前代分块：{ el, tiles: Map<key, tile>, dead } */
  #current = null;
  /** 上一代分块：缩放过渡用，整体 CSS 缩放后等新块盖满再丢弃 */
  #previous = null;

  #scale = 0;
  #rotation = -1;
  #dpr = 0;
  #viewportW = 0;
  #viewportH = 0;
  #pageW = 0;
  #pageH = 0;
  #tileCss = 0;

  #pending = 0;
  #destroyed = false;
  #lastView = null;
  #retryTimer = 0;
  #retryCount = 0;
  /** @type {Set<{layer: object, timer: number}>} 正在淡出的旧层（销毁时要一起释放） */
  #fading = new Set();

  constructor({ engine, pageNumber }) {
    if (!engine) throw new Error('TileLayer 需要 engine');
    this.#engine = engine;
    this.#pageNumber = pageNumber;
  }

  /* ---------------- 对外接口 ---------------- */

  /** 当前分块对应的布局 scale（渲染器判断过渡比例用） */
  get scale() {
    return this.#scale;
  }

  /** 挂到占位块上（只在需要分块时才调用，避免 950 页文档创建一堆空层） */
  attach(placeholder) {
    if (this.#host || this.#destroyed) return;
    const host = document.createElement('div');
    host.className = 'page-tile-layer';
    placeholder.appendChild(host);
    this.#host = host;
    this.#current = this.#createLayer();
  }

  /**
   * 冻结：把当前分块整体缩放到新比例后保留，不再补新块。
   * 用于「分块即将关闭、整页底图还在重绘」的过渡：旧块虽然略糊但位置正确，
   * 等整页底图就绪后由渲染器 destroy() 掉，避免出现几百毫秒的模糊闪烁。
   */
  freeze(ratio = 1) {
    if (this.#destroyed || !this.#current) return;
    for (const tile of this.#current.tiles.values()) tile.token.cancelled = true;
    this.#disposeLayer(this.#previous);
    this.#previous = null;
    const legacy = this.#current;
    legacy.el.style.transformOrigin = '0 0';
    legacy.el.style.transform = `scale(${ratio})`;
    legacy.el.classList.add('is-legacy');
    this.#previous = legacy;
    this.#current = this.#createLayer();
  }

  /**
   * 冻结后的过渡层跟随当前视图重新缩放。
   * 冻结层只是「整页底图重绘期间」的垫底；若期间用户继续缩放，旧层的缩放比例
   * 必须同步更新，否则它仍停留在上一次缩放的几何尺寸，出现“只剩左上角 / 局部放大”
   * 的错位（页面底图本身是对的，但被错位的旧分块盖住）。
   */
  rescaleLegacy(ratio) {
    if (this.#destroyed || !Number.isFinite(ratio) || ratio <= 0) return;
    const legacy = this.#previous;
    if (!legacy) return;
    legacy.el.style.transformOrigin = '0 0';
    legacy.el.style.transform = `scale(${ratio})`;
  }

  /**
   * 按当前视图维护分块。
   * @param {object} view viewer 传来的视图描述：
   *   { scale, rotation, dpr, width, height, viewportWidth, viewportHeight,
   *     visibleRect: {x,y,width,height}|null }   // 页面 CSS 坐标里与视口+缓冲的交集
   */
  update(view) {
    if (this.#destroyed || !this.#host) return;
    this.#lastView = view;
    const rotationChanged = view.rotation !== this.#rotation;
    const scaleChanged = this.#scale > 0 && Math.abs(view.scale - this.#scale) > 1e-6;
    const effectiveDpr = this.#planDpr(view);
    const geometryChanged =
      view.viewportWidth !== this.#viewportW ||
      view.viewportHeight !== this.#viewportH ||
      view.width !== this.#pageW ||
      view.height !== this.#pageH ||
      effectiveDpr !== this.#dpr;

    if (rotationChanged) {
      // 旋转后分块无法用缩放过渡，直接清理
      this.#resetLayers();
    } else if (scaleChanged) {
      this.#promotePrevious(view.scale / this.#scale);
    } else if (geometryChanged) {
      // 视口/DPR/页面尺寸变了：块的位置与像素密度都变了 → 重新来一代
      this.#resetLayers();
    }

    this.#scale = view.scale;
    this.#rotation = view.rotation;
    this.#dpr = effectiveDpr;
    this.#viewportW = view.viewportWidth;
    this.#viewportH = view.viewportHeight;
    this.#pageW = view.width;
    this.#pageH = view.height;

    const visible = view.visibleRect;
    if (!visible || !this.#current || this.#pageW <= 0) {
      // 页面完全不在视口附近：分块没有意义，该释放就释放（空层就不重建了，省得每帧抖）
      if (this.#current && this.#current.tiles.size > 0) {
        this.#disposeLayer(this.#current);
        this.#current = this.#createLayer();
      }
      if (this.#previous) {
        this.#disposeLayer(this.#previous);
        this.#previous = null;
      }
      return;
    }

    const plan = this.#plan(view, visible);
    // 1) 当前代里不再需要的块：立即释放
    for (const [key, tile] of [...this.#current.tiles]) {
      if (!plan.has(key)) this.#disposeTile(tile);
    }
    // 2) 缺失的块：排进 PDF.js 队列渲染（按离视口中心由近到远）
    for (const [key, geometry] of plan) {
      if (this.#current.tiles.has(key)) continue;
      this.#startTile(key, geometry);
    }
    if (plan.size === 0) this.#finishPrevious();
    else this.#maybeFinishPrevious();
  }

  /** 释放全部分块并移除宿主（页滚出视口 / 切模式 / 缩放回低倍率） */
  destroy() {
    if (this.#destroyed) return;
    this.#destroyed = true;
    if (this.#retryTimer) {
      clearTimeout(this.#retryTimer);
      this.#retryTimer = 0;
    }
    for (const entry of this.#fading) {
      clearTimeout(entry.timer);
      this.#disposeLayer(entry.layer);
    }
    this.#fading.clear();
    this.#disposeLayer(this.#current);
    this.#disposeLayer(this.#previous);
    this.#current = null;
    this.#previous = null;
    this.#host?.remove();
    this.#host = null;
  }

  stats() {
    return {
      page: this.#pageNumber,
      tiles: this.#current ? this.#current.tiles.size : 0,
      legacyTiles: this.#previous ? this.#previous.tiles.size : 0,
      pending: this.#pending,
      destroyed: this.#destroyed,
    };
  }

  /**
   * 容错自检：当前分块层的几何/代际/计划是否与 view 一致。
   * 只读、无副作用；未渲染完成的块属于正常在途状态，不算错误。
   * 供渲染器在缩放/滚动静置后调用，发现异常才 repair（不会每次缩放都重建）。
   */
  isHealthy(view) {
    if (this.#destroyed || !this.#host || !this.#host.isConnected) return false;
    if (!this.#current || this.#current.dead || this.#scale <= 0) return false;
    if (view.rotation !== this.#rotation) return false;
    if (Math.abs(view.scale - this.#scale) > 1e-4) return false;
    if (Math.abs(this.#planDpr(view) - this.#dpr) > 1e-3) return false;
    if (view.viewportWidth !== this.#viewportW || view.viewportHeight !== this.#viewportH) return false;
    if (view.width !== this.#pageW || view.height !== this.#pageH) return false;
    const visible = view.visibleRect;
    if (!visible) return this.#current.tiles.size === 0;
    const plan = this.#plan(view, visible);
    if (!plan.size) return this.#current.tiles.size === 0;
    for (const [key, geometry] of plan) {
      const tile = this.#current.tiles.get(key);
      if (!tile) return false;
      if (!tile.rendered) continue;
      const canvas = tile.canvas;
      if (!canvas || !canvas.isConnected) return false;
      if (canvas.width !== geometry.pxW || canvas.height !== geometry.pxH) return false;
      const dpr = this.#dpr;
      if (Math.abs(parseFloat(canvas.style.left) - geometry.pxLeft / dpr) > 0.6) return false;
      if (Math.abs(parseFloat(canvas.style.top) - geometry.pxTop / dpr) > 0.6) return false;
      if (Math.abs(parseFloat(canvas.style.width) - geometry.pxW / dpr) > 0.6) return false;
      if (Math.abs(parseFloat(canvas.style.height) - geometry.pxH / dpr) > 0.6) return false;
    }
    for (const key of this.#current.tiles.keys()) {
      if (!plan.has(key)) return false;
    }
    if (this.#previous) {
      let allRendered = true;
      for (const tile of this.#current.tiles.values()) {
        if (!tile.rendered) {
          allRendered = false;
          break;
        }
      }
      // 所有新块都已就绪却还留着旧代：说明收尾漏了，按不健康处理
      if (allRendered) return false;
    }
    return true;
  }

  /** 强制按当前 view 重建分块代（仅在 isHealthy 失败时调用） */
  repair(view) {
    if (this.#destroyed || !this.#host || !view) return;
    this.#lastView = view;
    this.#resetLayers();
    this.#scale = 0;
    this.#rotation = -1;
    this.#dpr = 0;
    this.#viewportW = 0;
    this.#viewportH = 0;
    this.#pageW = 0;
    this.#pageH = 0;
    this.update(view);
  }

  /* ---------------- 分块规划 ---------------- */

  /** 选择块尺寸：视口越大，块越大，保证块数不超过上限 */
  #computeTileCss(view) {
    if (this.#tileCss) return this.#tileCss;
    const regionW = Math.max(1, view.viewportWidth) * (1 + 2 * TILE_PREFETCH_RATIO);
    const regionH = Math.max(1, view.viewportHeight) * (1 + 2 * TILE_PREFETCH_RATIO);
    for (const size of TILE_SIZES) {
      const cols = Math.ceil(regionW / size) + 1;
      const rows = Math.ceil(regionH / size) + 1;
      if (cols * rows <= MAX_TILES_PER_PAGE) {
        this.#tileCss = size;
        return size;
      }
    }
    this.#tileCss = TILE_SIZES[TILE_SIZES.length - 1];
    return this.#tileCss;
  }

  /** 分块 DPR：真实 DPR 封顶，再按单页像素预算压下来 */
  #planDpr(view) {
    const regionW = Math.max(1, view.viewportWidth) * (1 + 2 * TILE_PREFETCH_RATIO);
    const regionH = Math.max(1, view.viewportHeight) * (1 + 2 * TILE_PREFETCH_RATIO);
    const budgetDpr = Math.sqrt(MAX_TILE_PIXELS / (regionW * regionH));
    return clamp(Math.min(view.dpr, MAX_TILE_DPR, budgetDpr), 1, MAX_TILE_DPR);
  }

  /**
   * 解析出「需要哪些块」：返回 Map<key, geometry>。
   * 像素边界按「边取整」：相邻块的右/左边界、下/上边界永远是同一个整数，
   * 这样 CSS 摆放后不会出现 1px 的缝或重叠。
   */
  #plan(view, visible) {
    const tileCss = this.#computeTileCss(view);
    const dpr = this.#dpr; // update() 里已按像素预算算好的「有效分块 DPR」
    const pageW = this.#pageW;
    const pageH = this.#pageH;
    const colMax = Math.max(0, Math.ceil(pageW / tileCss) - 1);
    const rowMax = Math.max(0, Math.ceil(pageH / tileCss) - 1);
    const col0 = clamp(Math.floor(visible.x / tileCss), 0, colMax);
    const col1 = clamp(Math.ceil((visible.x + visible.width) / tileCss) - 1, 0, colMax);
    const row0 = clamp(Math.floor(visible.y / tileCss), 0, rowMax);
    const row1 = clamp(Math.ceil((visible.y + visible.height) / tileCss) - 1, 0, rowMax);

    const plan = new Map();
    const centerX = visible.x + visible.width / 2;
    const centerY = visible.y + visible.height / 2;
    let budget = MAX_TILE_PIXELS;

    // 一次收集所有候选块，按离视口中心的距离排序，便于在预算内优先保证中间区域
    const candidates = [];
    for (let row = row0; row <= row1; row++) {
      for (let col = col0; col <= col1; col++) {
        const cssLeft = col * tileCss;
        const cssTop = row * tileCss;
        const cssRight = Math.min(pageW, cssLeft + tileCss);
        const cssBottom = Math.min(pageH, cssTop + tileCss);
        const cssW = cssRight - cssLeft;
        const cssH = cssBottom - cssTop;
        const pxLeft = Math.round(cssLeft * dpr);
        const pxTop = Math.round(cssTop * dpr);
        // 边取整 → 相邻块共用同一个像素边界，无缝拼接
        const pxRight = Math.round(cssRight * dpr);
        const pxBottom = Math.round(cssBottom * dpr);
        const pxW = Math.max(1, pxRight - pxLeft);
        const pxH = Math.max(1, pxBottom - pxTop);
        const dx = cssLeft + cssW / 2 - centerX;
        const dy = cssTop + cssH / 2 - centerY;
        candidates.push({
          key: `${col},${row}`,
          col,
          row,
          cssLeft,
          cssTop,
          cssW,
          cssH,
          pxLeft,
          pxTop,
          pxW,
          pxH,
          pixels: pxW * pxH,
          distance: dx * dx + dy * dy,
        });
      }
    }

    candidates.sort((a, b) => a.distance - b.distance);
    for (const geometry of candidates) {
      if (plan.size >= MAX_TILES_PER_PAGE) break;
      if (geometry.pixels > budget) continue;
      budget -= geometry.pixels;
      plan.set(geometry.key, geometry);
    }
    return plan;
  }

  /* ---------------- 渲染 ---------------- */

  #startTile(key, geometry) {
    const layer = this.#current;
    if (!layer || layer.dead) return;
    const canvas = document.createElement('canvas');
    canvas.className = 'page-tile';
    // CSS 尺寸用「设备像素 / dpr」，保证与设备像素严格 1:1，避免块之间出现接缝
    const dpr = this.#dpr;
    canvas.style.left = `${geometry.pxLeft / dpr}px`;
    canvas.style.top = `${geometry.pxTop / dpr}px`;
    canvas.style.width = `${geometry.pxW / dpr}px`;
    canvas.style.height = `${geometry.pxH / dpr}px`;

    const token = { cancelled: false };
    const tile = { key, geometry, canvas, token, layer, rendering: true, rendered: false, doomed: false };
    layer.tiles.set(key, tile);
    this.#pending += 1;

    this.#engine
      .renderPageTile(
        this.#pageNumber,
        canvas,
        {
          scale: this.#scale * dpr,
          rotationDelta: this.#rotation,
          pixelWidth: geometry.pxW,
          pixelHeight: geometry.pxH,
          offsetX: geometry.pxLeft,
          offsetY: geometry.pxTop,
        },
        token
      )
      .then(
        (ok) => this.#settleTile(tile, ok),
        (error) => {
          this.#settleTile(tile, false);
          console.error(`[pdf] 第 ${this.#pageNumber} 页分块渲染失败`, error);
        }
      );
  }

  #settleTile(tile, ok) {
    tile.rendering = false;
    this.#pending = Math.max(0, this.#pending - 1);
    if (this.#destroyed || tile.layer !== this.#current) {
      // 旧世代 / 已销毁：结果作废，随旧层一起释放（旧代里已画好的块继续用于过渡）
      // 注意：画布是渲染成功后才挂进 DOM 的，所以这里的 canvas 一定是尚未显示的半成品，
      // 直接释放即可（已画好的旧代块不会再次进入 settle）。
      freeCanvas(tile.canvas);
      return;
    }
    if (!ok || tile.token.cancelled) {
      // 被取消或失败：移除并稍后重试（缩放后新块会重新排进队列）
      this.#disposeTile(tile);
      this.#scheduleRetry();
      return;
    }
    tile.rendered = true;
    // 渲染完成才挂进 DOM：未完成/被取消的半成品不会闪到用户眼前
    tile.layer.el.appendChild(tile.canvas);
    tile.canvas.classList.add('is-ready');
    this.#retryCount = 0;
    this.#maybeFinishPrevious();
  }

  #scheduleRetry() {
    if (this.#destroyed || this.#retryTimer || !this.#lastView) return;
    if (this.#retryCount >= MAX_RETRIES) {
      // 多次重试仍失败：放弃旧代，避免旧图一直压在上面（残留也会被释放）
      this.#finishPrevious();
      return;
    }
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = 0;
      this.#retryCount += 1;
      if (!this.#destroyed && this.#lastView) this.update(this.#lastView);
    }, RETRY_DELAY);
  }

  /* ---------------- 代际切换 / 释放 ---------------- */

  #createLayer() {
    const el = document.createElement('div');
    el.className = 'tile-group';
    this.#host?.appendChild(el);
    return { el, tiles: new Map(), dead: false };
  }

  /** 丢弃当前/上一代，重新来一代空的（旋转 / 视口变化时用） */
  #resetLayers() {
    this.#disposeLayer(this.#current);
    this.#disposeLayer(this.#previous);
    this.#previous = null;
    this.#current = this.#createLayer();
    this.#tileCss = 0;
  }

  /** 缩放后把当前代整体缩放到新比例，作为「旧图过渡层」垫在新块下面 */
  #promotePrevious(ratio) {
    this.#disposeLayer(this.#previous);
    this.#previous = null;
    if (this.#current) {
      const legacy = this.#current;
      // 旧代还排队/渲染中的块已经没用了：标记取消（排队中的会被 PDF.js 队列直接跳过）
      for (const tile of legacy.tiles.values()) tile.token.cancelled = true;
      legacy.el.style.transformOrigin = '0 0';
      legacy.el.style.transform = `scale(${ratio})`;
      legacy.el.classList.add('is-legacy');
      this.#previous = legacy;
    }
    this.#current = this.#createLayer();
  }

  #maybeFinishPrevious() {
    if (!this.#previous || !this.#current) return;
    for (const tile of this.#current.tiles.values()) {
      if (!tile.rendered) return; // 还有块没铺上，旧层继续顶住
    }
    this.#finishPrevious();
  }

  #finishPrevious() {
    const previous = this.#previous;
    if (!previous) return;
    this.#previous = null;
    previous.el.classList.remove('is-legacy');
    previous.el.classList.add('is-fading');
    const entry = { layer: previous, timer: 0 };
    entry.timer = setTimeout(() => {
      this.#fading.delete(entry);
      this.#disposeLayer(previous);
    }, TILE_FADE_MS);
    this.#fading.add(entry);
  }

  #disposeTile(tile) {
    tile.token.cancelled = true;
    tile.layer?.tiles.delete(tile.key);
    if (tile.rendering) tile.doomed = true; // 渲染中不能动 canvas，等回来自己释放
    else freeCanvas(tile.canvas);
  }

  #disposeLayer(layer) {
    if (!layer || layer.dead) return;
    layer.dead = true;
    for (const tile of layer.tiles.values()) {
      tile.token.cancelled = true;
      tile.layer = null;
      if (tile.rendering) tile.doomed = true;
      else freeCanvas(tile.canvas);
    }
    layer.tiles.clear();
    layer.el.remove();
  }
}
