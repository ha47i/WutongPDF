/**
 * viewer.js —— 虚拟列表 + 布局 / 缩放 / 文字层引擎（纯原生，无框架）
 *
 * 【性能设计（流畅度优先）】
 * 1. 渲染交给 PDF.js 的 renderer worker（见 pdf-engine.js），主线程只做位图合成；
 * 2. relayout 复用占位 div，不重建 DOM；统一尺寸时只改 2 个 CSS 变量（950 页也是 O(1)）；
 * 3. IntersectionObserver 只创建一次，rootMargin 用百分比（随容器尺寸自动适配），
 *    缩放/改布局不再重建观察器；
 * 4. 缩放提交时“先不重绘”：旧位图 CSS 拉伸顶住画面，延迟 120ms 后在后台按新倍率
 *    渲染并热替换 → 缩放瞬间不再卡顿；
 * 5. 手势开始（双指/滚轮）时取消后台渲染并移除文字层，把 CPU 让给手势；
 * 6. 文字层延迟构建（只在视口附近的已渲染页，最多 6 页）。
 *
 * 【缩放模型】
 * 缩放是绝对比例 scale（CSS 像素 / PDF 点），「适应宽度/高度」只做一次性计算；
 * 百分比按 96/72 换算（100% ≈ 屏幕实际大小），上限 600%、下限 25%。
 *
 * 【缩放锚点】
 * - 双指捏合：以两指中点为缩放中心（transform-origin + 提交后滚动还原都按中点算）；
 * - Ctrl+滚轮：以鼠标位置为中心；
 * - 放大/缩小/适应按钮：以视口顶部中心为中心。
 *
 * 【虚拟列表 / IntersectionObserver】
 * 每页一个固定宽高的占位 div 撑起滚动高度：
 *   占位宽 = PDF 原始宽 × scale，占位高 = PDF 原始高 × scale
 * 观察器 root 为滚动容器，rootMargin 上下（横向布局为左右）各扩展 1.5 个视口：
 * 进入范围 → 渲染；离开范围 → 取消 RenderTask、canvas 宽高清零、移除文字层。
 *
 * 【内容渲染器（阶段三：双模式分离）】
 * 本文件只负责「虚拟列表 + 布局 + 缩放 + 文字层」，页面里到底画什么交给内容渲染器：
 *   - 浏览模式：browse-renderer.js（PDF.js 实时渲染的 canvas）；
 *   - 批注模式：annotate-renderer.js（预生成大图作底 + 空批注层）。
 * 两种模式共用同一批占位块 / 滚动容器 / 缩放状态，切换时只替换渲染器与块内内容，
 * 所以滚动位置、页码、布局、旋转完全连续（见 useRenderer）。
 *
 * 注意：批注模式禁用文本功能（不做选择/复制/搜索高亮），因此不构建文字层；
 * 切回浏览模式后文字层与搜索高亮会按需重建（见 scheduleTextLayers / handleTextLayerBuilt）。
 *
 * 【分块补丁（超高倍缩放）】
 * 整页位图受 canvas 上限约束，高倍率下必然发糊；两种模式都会在清晰度不够时启用
 * 「分块补丁」：渲染器维护视口附近按屏幕 1:1 像素的小块（tile-layer.js）。
 * viewer 只负责在滚动/缩放后把「视口与每页的交集」推给渲染器（view.visibleRect），
 * 真正渲染/替换/释放块由渲染器与 TileLayer 完成。
 */

import { TILE_PREFETCH_RATIO } from './tile-layer.js';

const CSS_UNITS = 96 / 72; // PDF.js 约定：1pt = 1px，屏幕 100% 需要再乘 96/72
// 缩放百分比是“相对屏幕”的：100% = 当前布局下适应宽度。
// 因此超大/超小 PDF 都能正常缩到 10% / 放大到 1000%，不再受绝对 PDF 尺寸限制。
let MIN_ZOOM_RATIO = 0.1;
let MAX_ZOOM_RATIO = 10;
// 仅用于防止极端参数产生 0/无限尺寸的绝对护栏
let ABS_MIN_SCALE = 1e-4;
let ABS_MAX_SCALE = 500;
let ZOOM_STEP = 1.2;
// 分页间距 / 留白按 PDF 点定义，再乘以 scale → 不同倍率下视觉间距一致
let GAP_PT = 8;
let PADDING_PT = 12;
let GAP_RANGE = [6, 64];
let PADDING_RANGE = [12, 96];

let FIRST_PAINT_TIMEOUT = 1500;
let RENDER_HOLD = 300; // 缩放提交后暂缓重绘：连续缩放时只在停手后渲染一次，避免反复大画布分配
let TEXT_LAYER_DELAY = 250; // 文字层延迟构建
let TEXT_LAYER_CHUNK = 120; // 文字层分片构建，避免一次创建上千 span 造成长任务
let MAX_TEXT_LAYERS = 6;
let MAX_REFRESH_PAGES = 6;

// 触摸惯性的手感参数
let MOMENTUM_GAIN = 1.6; // 松手初速度增益（1 = 原速，越大“甩”得越远）
let MOMENTUM_DECAY = 0.965; // 每帧速度保留比例（越大滑行越久）
/** 显式跳页后冻结“滚动反推页码”的时长：防止页码闪烁/回跳 */
let PAGE_SYNC_HOLD_MS = 140;
let EDGE_BOUNCE_LIMIT = 56;
let EDGE_BOUNCE_FACTOR = 0.35;
let EDGE_RETURN_MS = 300;
let WHEEL_ZOOM_SENSITIVITY = 0.0025;
let WHEEL_COMMIT_DELAY_MS = 180;
let SCROLL_IDLE_MS = 200;

function numberOr(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

/** 由 main.js 在构造 viewer 前注入 config.json 的数值；未提供时保持内置默认。 */
export function configureViewerTuning(tuning = {}) {
  MIN_ZOOM_RATIO = numberOr(tuning.minZoomRatio, MIN_ZOOM_RATIO);
  MAX_ZOOM_RATIO = numberOr(tuning.maxZoomRatio, MAX_ZOOM_RATIO);
  ABS_MIN_SCALE = numberOr(tuning.absMinScale, ABS_MIN_SCALE);
  ABS_MAX_SCALE = numberOr(tuning.absMaxScale, ABS_MAX_SCALE);
  ZOOM_STEP = numberOr(tuning.zoomStep, ZOOM_STEP);
  GAP_PT = numberOr(tuning.gapPt, GAP_PT);
  PADDING_PT = numberOr(tuning.paddingPt, PADDING_PT);
  if (Array.isArray(tuning.gapRange) && tuning.gapRange.length === 2) GAP_RANGE = tuning.gapRange.map(Number);
  if (Array.isArray(tuning.paddingRange) && tuning.paddingRange.length === 2) PADDING_RANGE = tuning.paddingRange.map(Number);
  FIRST_PAINT_TIMEOUT = numberOr(tuning.firstPaintTimeoutMs, FIRST_PAINT_TIMEOUT);
  RENDER_HOLD = numberOr(tuning.renderHoldMs, RENDER_HOLD);
  TEXT_LAYER_DELAY = numberOr(tuning.textLayerDelayMs, TEXT_LAYER_DELAY);
  TEXT_LAYER_CHUNK = numberOr(tuning.textLayerChunk, TEXT_LAYER_CHUNK);
  MAX_TEXT_LAYERS = numberOr(tuning.maxTextLayers, MAX_TEXT_LAYERS);
  MAX_REFRESH_PAGES = numberOr(tuning.maxRefreshPages, MAX_REFRESH_PAGES);
  MOMENTUM_GAIN = numberOr(tuning.momentumGain, MOMENTUM_GAIN);
  MOMENTUM_DECAY = numberOr(tuning.momentumDecay, MOMENTUM_DECAY);
  PAGE_SYNC_HOLD_MS = numberOr(tuning.pageSyncHoldMs, PAGE_SYNC_HOLD_MS);
  EDGE_BOUNCE_LIMIT = numberOr(tuning.edgeBounceLimit, EDGE_BOUNCE_LIMIT);
  EDGE_BOUNCE_FACTOR = numberOr(tuning.edgeBounceFactor, EDGE_BOUNCE_FACTOR);
  EDGE_RETURN_MS = numberOr(tuning.edgeReturnMs, EDGE_RETURN_MS);
  WHEEL_ZOOM_SENSITIVITY = numberOr(tuning.wheelZoomSensitivity, WHEEL_ZOOM_SENSITIVITY);
  WHEEL_COMMIT_DELAY_MS = numberOr(tuning.wheelCommitDelayMs, WHEEL_COMMIT_DELAY_MS);
  SCROLL_IDLE_MS = numberOr(tuning.scrollIdleMs, SCROLL_IDLE_MS);
}

const clamp = (value, min, max) => Math.min(Math.max(value, min), max);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** PDF.js Util.transform：两个 2D 仿射矩阵相乘 */
function transformMatrix(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

// 测量用离屏 canvas（文字层横向缩放 / 竖直基线）
let measureContext = null;
function getMeasureContext() {
  if (!measureContext) {
    measureContext = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  }
  return measureContext;
}

const ascentCache = new Map();
const ASCII_QUOTE = '"';

/** 估算字体基线比例（尽量对齐 PDF.js TextLayer 的做法） */
function getAscent(family, style) {
  const key = family || 'sans-serif';
  const cached = ascentCache.get(key);
  if (cached !== undefined) return cached;
  let ratio = 0.8;
  try {
    const ctx = getMeasureContext();
    ctx.font = `12px ${quoteFamily(key)}`;
    const metrics = ctx.measureText('');
    const ascent = metrics.fontBoundingBoxAscent;
    const descent = Math.abs(metrics.fontBoundingBoxDescent || 0);
    if (ascent) ratio = ascent / (ascent + descent || 1);
    else if (style?.ascent) ratio = style.ascent;
    else if (style?.descent) ratio = 1 + style.descent;
  } catch {
    // 保底 0.8
  }
  ascentCache.set(key, ratio);
  return ratio;
}

function quoteFamily(family) {
  return family.includes(' ') ? `${ASCII_QUOTE}${family}${ASCII_QUOTE}` : family;
}

export class PdfViewer {
  #engine;
  #scroller;
  #pagesEl;
  #onPageChange;
  #onZoomChange;
  #onTextLayerBuilt;
  #onPinchStart;

  /** @type {'single'|'double'|'horizontal'} */
  #layout = 'single';
  /** 绝对缩放：CSS 像素 / PDF 点 */
  #scale = 1;
  /** 全局顺时针旋转增量（0/90/180/270） */
  #rotation = 0;

  #pageCount = 0;
  #currentPage = 1;

  /** @type {Array<{width:number,height:number}>} 每页 CSS 尺寸 */
  #sizes = [];
  /** @type {Array<{left:number,top:number,width:number,height:number}>} 每页相对 #pages 的位置 */
  #rects = [];
  /** #pages 在滚动内容坐标系中的原点 */
  #pagesOrigin = { left: 0, top: 0 };
  /** @type {HTMLDivElement[]} 每页占位块 */
  #placeholderEls = [];
  #inlineSizes = false;

  /**
   * @type {object|null} 当前页面内容渲染器（browse-renderer / annotate-renderer）：
   * 契约见 browse-renderer.js 文件头，viewer 只调 mount/render/release/needsRender/…
   */
  #renderer = null;
  /** @type {Map<number,{el:HTMLDivElement,scale:number}>} 文字层 */
  #textLayers = new Map();
  /** @type {Map<number,Promise<void>>} 每页在途的文字层构建（后台构建与搜索按需构建互斥，避免同页挂两份） */
  #textBuilds = new Map();
  /** 文字层代次：打开新文档 / 清空文字层 / 切换渲染器时自增；离屏构建跨过这些时自动作废 */
  #textEpoch = 0;
  /**
   * 文字层横向缩放比例缓存：page -> { ratios: Array<number|undefined> }
   * 该比例与缩放倍率无关（字体大小随 scale 线性变化），缩放后重建文字层可复用，省掉 measureText。
   */
  #textMetrics = new Map();

  #io = null;
  #relayoutToken = 0;
  #scrollRaf = false;
  #destroyed = false;
  /** 显式跳页后的一小段时间内不根据滚动位置反推页码（防闪烁/回跳） */
  #pageSyncHoldUntil = 0;
  /** 初始适应模式：width / height（来自 config.json） */
  #initialFit = 'width';

  #zoomPreview = null;
  #pinch = null;
  #wheelCommitTimer = 0;
  /** 单指拖拽平移状态（touch-action: none 后自行实现，杜绝浏览器页面缩放） */
  #pan = null;
  #momentumRaf = 0;
  /** 惯性滚动自然结束后的一小段收尾时间（最后一帧的 scroll 事件仍是惯性产生的） */
  #momentumIdleUntil = 0;
  /** 手型工具：允许鼠标/单指拖拽平移（批注模式“手”工具开启） */
  #panEnabled = false;
  /** 非“手”工具时的多指操作行为：'multi-draw' | 'zoom-pan' | 'pan' | 'zoom' */
  #annotateMultiTouch = 'zoom-pan';
  /** 多笔同画进行中（多指按在墨迹画布上）：touchmove 不要 preventDefault，避免干扰 pointer 绘制 */
  #multiDrawPressing = false;
  /** @type {null | {pointerId:number, startX:number, startY:number, startLeft:number, startTop:number}} */
  #mousePan = null;
  /** 页面四周为空时的橡皮筋位移（拖拽超界时允许微移，松手回弹） */
  #edgeOffset = { x: 0, y: 0 };
  #edgeAnimTimer = 0;
  /** 只让视口附近的少数页面参与橡皮筋/回弹，避免页数多时全体页面逐帧重算/合成 */
  #edgeTargets = new Set();

  #refreshQueue = new Set();
  #refreshTimer = 0;
  #renderHoldUntil = 0;
  #textTimer = 0;
  /** 滚动停止后延迟恢复高成本渲染（分块/大图），手势期间只做轻量墨迹取景 */
  #scrollIdleTimer = 0;
  /** 手势/缩放结束后的渲染状态自检与分块重建善后 */
  #validationTimer = 0;
  #validationRepairStreak = 0;
  /** 手势期间延迟释放滚出视口的旧页，等 UI 线程空闲后再销毁大画布 */
  #releaseQueue = new Set();
  #releaseTimer = 0;
  /** 当前开着「分块补丁」的页码集合（滚出视口附近时要通知渲染器释放分块） */
  #tilePages = new Set();
  /** 正在书写/擦除：暂停后台渲染，保证笔迹跟手 */
  #interactionBusy = false;
  /** 当前显示“页面加载转圈”的页码集合（只处理可见页，避免遍历全部占位） */
  #loadingPages = new Set();
  #loadingSyncScheduled = false;
  /** 转圈显示期间的兜底复查定时器：确保 isLoading 变化漏通知时也能自动消失 */
  #loadingRecheckTimer = 0;

  constructor({
    engine,
    scroller,
    pagesEl,
    renderer = null,
    initialLayout = 'single',
    initialFit = 'width',
    onPageChange,
    onZoomChange,
    onTextLayerBuilt,
    onPinchStart,
    tuning = null,
  }) {
    if (!engine || !scroller || !pagesEl) {
      throw new Error('PdfViewer 需要 engine / scroller / pagesEl');
    }
    if (tuning && typeof tuning === 'object') configureViewerTuning(tuning);
    this.#engine = engine;
    this.#scroller = scroller;
    this.#pagesEl = pagesEl;
    if (['single', 'double', 'horizontal'].includes(initialLayout)) this.#layout = initialLayout;
    this.#initialFit = initialFit === 'height' ? 'height' : 'width';
    this.#onPageChange = onPageChange ?? null;
    this.#onZoomChange = onZoomChange ?? null;
    this.#onTextLayerBuilt = onTextLayerBuilt ?? null;
    this.#onPinchStart = onPinchStart ?? null;
    if (renderer) this.#installRenderer(renderer);
    this.#bindEvents();
  }

  /* ---------------- 只读状态 ---------------- */

  get pageCount() {
    return this.#pageCount;
  }

  get currentPage() {
    return this.#currentPage;
  }

  get layout() {
    return this.#layout;
  }

  get scale() {
    return this.#scale;
  }

  get rotation() {
    return this.#rotation;
  }

  get zoomPercent() {
    const base = this.#zoomBaseScale();
    return base > 0 ? Math.round((this.#scale / base) * 100) : 100;
  }

  /** 当前内容模式：'browse'（PDF.js 实时渲染）| 'annotate'（大图作底） */
  get contentMode() {
    return this.#renderer?.mode ?? 'browse';
  }

  /** 是否允许拖拽平移（批注模式“手”工具开启；浏览模式始终允许） */
  get panEnabled() {
    return this.#panEnabled;
  }

  /** 切换“手型”平移模式（批注工具栏切换到手时开启，其它工具关闭） */
  setPanEnabled(enabled) {
    const next = !!enabled;
    if (this.#panEnabled === next) return;
    this.#panEnabled = next;
    this.#scroller.classList.toggle('pan-enabled', next);
    if (!next) this.#endMousePan();
  }

  /** 设置非“手”工具时的多指操作行为（由批注工具栏的手设置驱动） */
  setAnnotateMultiTouch(mode) {
    this.#annotateMultiTouch = ['multi-draw', 'zoom-pan', 'pan', 'zoom'].includes(mode)
      ? mode
      : 'zoom-pan';
  }

  get annotateMultiTouch() {
    return this.#annotateMultiTouch;
  }

  /** 主动手势进行中（按住拖动 / 捏合 / 鼠标拖拽 / 缩放预览） */
  get gestureActive() {
    return this.#isActiveGesture();
  }

  /** 松手后的惯性滚动中（仍有 momentum rAF 在推进滚动位置） */
  get momentumActive() {
    // 惯性最后一帧把 rAF 清零后，它触发的 scroll 事件仍可能在之后才派发；
    // 留一点收尾时间，避免把惯性尾帧误判成用户的新滚动操作。
    return !!this.#momentumRaf || performance.now() < this.#momentumIdleUntil;
  }

  /** 事件目标是否落在滚动区域内（工具栏 / 目录面板 / 浮层等 UI 不属于画布手势范围） */
  #isInsideScroller(target) {
    return target instanceof Node && this.#scroller.contains(target);
  }

  /** 事件目标是否落在墨迹画布上（在画布上=书写；画布外=按“手”操作平移/缩放） */
  #isInkTarget(target) {
    return target instanceof Element && !!target.closest('.annotation-active');
  }

  /** 调试用：当前渲染器的资源统计（验证大图/位图没有泄漏） */
  debugStats() {
    return {
      contentMode: this.contentMode,
      pageCount: this.#pageCount,
      textLayers: this.#textLayers.size,
      renderer: this.#renderer?.stats?.() ?? null,
    };
  }

  /* ---------------- 对外操作 ---------------- */

  /** 打开文档（静默，无遮罩） */
  async open(source) {
    if (this.#destroyed) return 0;
    const token = ++this.#relayoutToken;
    this.#cancelRefreshTimers();
    this.#disconnectObserver();
    this.#renderer?.reset();
    this.#textEpoch += 1;
    this.#clearTextLayers();
    this.#tilePages.clear();
    this.#loadingPages.clear();
    if (this.#loadingRecheckTimer) clearTimeout(this.#loadingRecheckTimer);
    this.#loadingRecheckTimer = 0;
    this.#pagesEl.replaceChildren();
    this.#placeholderEls = [];
    this.#sizes = [];
    this.#rects = [];
    this.#pageCount = 0;
    this.#currentPage = 1;
    this.#textMetrics.clear();

    const pageCount = await this.#engine.load(source);
    if (token !== this.#relayoutToken || this.#destroyed) return pageCount;

    this.#pageCount = pageCount;
    this.#scale = this.#computeFitScale(this.#initialFit);
    this.#notifyZoom();
    await this.relayout({ deferRender: false });
    return pageCount;
  }

  /**
   * 重排：缩放、布局、窗口尺寸变化后唯一的布局入口（静默、轻量）。
   * @param {{anchor?:object, deferRender?:boolean}} options
   *   deferRender=true：旧位图先拉伸顶住，稍后在后台重绘（用于缩放，避免卡顿）
   */
  async relayout({ anchor = null, deferRender = false, smoothScroll = false } = {}) {
    if (this.#destroyed || this.#pageCount === 0) return;
    this.#clearEdgeOffset(false);
    const token = ++this.#relayoutToken;
    const targetAnchor = anchor ?? this.#captureAnchor();
    this.#abortZoomPreview();

    // 1) 取消进行中的渲染（位图保留，用于过渡）
    this.#cancelPendingRenders();

    // 2) 计算尺寸与间距
    const previousSizes = this.#sizes;
    this.#sizes = this.#computePageSizes();
    const scaleChanged =
      previousSizes.length === 0 ||
      Math.abs(this.#sizes[0].width - previousSizes[0].width) > 0.5;

    const { gap, padding } = this.#spacingFor(this.#scale);
    this.#pagesEl.style.setProperty('--page-gap', `${gap}px`);
    this.#pagesEl.style.setProperty('--page-padding', `${padding}px`);

    // 3) 复用占位 DOM（只在页数变化时重建），应用新尺寸
    const rebuilt = this.#ensurePlaceholders();
    this.#pagesEl.className = `pages layout-${this.#layout}`;
    this.#applyPlaceholderSizes();

    // 4) 缓存位置（只触发一次布局），恢复滚动锚点
    this.#cacheRects();
    this.#restoreAnchor(targetAnchor, smoothScroll);

    // 5) 观察器：仅在占位重建时创建
    if (rebuilt || !this.#io) {
      this.#disconnectObserver();
      this.#createObserver();
    }

    // 6) 缩放变化：文字层位置失效 → 移除；同时暂缓重绘，先让旧位图/旧大图顶住
    if (scaleChanged) {
      this.#clearTextLayers();
      if (deferRender) {
        const hold = this.#renderer?.renderHoldMs ?? RENDER_HOLD;
        this.#renderHoldUntil = performance.now() + hold;
      }
    }

    // 7) 首屏（打开文档时同步渲染，其它情况后台补）
    if (!deferRender) {
      this.#scheduleRefresh(0);
      const anchorPage = clamp(targetAnchor?.page ?? 1, 1, this.#pageCount);
      await Promise.race([
        this.#requestRender(anchorPage),
        delay(FIRST_PAINT_TIMEOUT),
      ]);
      if (token !== this.#relayoutToken) return;
    } else {
      this.#scheduleRefresh(0);
    }

    // 8) 文字层延迟构建 + 分块补丁同步
    this.#scheduleTextLayers();
    this.#syncTiles();
    this.#updateCurrentPage(true);
    this.#scheduleLoadingSync();
  }

  /** 切换布局：single / double / horizontal（保持当前缩放与位图） */
  async setLayout(layout) {
    if (!['single', 'double', 'horizontal'].includes(layout) || layout === this.#layout) return;
    this.#layout = layout;
    await this.relayout({ deferRender: true });
  }

  /** 适应宽度：一次性把 scale 调到刚好铺满宽度 */
  async fitWidth() {
    if (this.#pageCount === 0) return;
    return this.#zoomTo(this.#computeFitScale('width'), this.#topCenterPoint(), { limit: false });
  }

  /** 适应高度：一次性把 scale 调到刚好铺满高度 */
  async fitHeight() {
    if (this.#pageCount === 0) return;
    return this.#zoomTo(this.#computeFitScale('height'), this.#topCenterPoint(), { limit: false });
  }

  /** 放大一级（以视口顶部中心为锚点） */
  async zoomIn() {
    if (this.#pageCount === 0) return;
    return this.#zoomTo(this.#scale * ZOOM_STEP, this.#topCenterPoint());
  }

  /** 缩小一级 */
  async zoomOut() {
    if (this.#pageCount === 0) return;
    return this.#zoomTo(this.#scale / ZOOM_STEP, this.#topCenterPoint());
  }

  /** 设置缩放百分比：100% = 当前布局下适应宽度；范围 10%-1000% */
  async setZoomPercent(percent) {
    if (this.#pageCount === 0) return;
    const value = clamp(Number(percent) || 100, MIN_ZOOM_RATIO * 100, MAX_ZOOM_RATIO * 100);
    const scale = this.#zoomBaseScale() * (value / 100);
    return this.#zoomTo(scale, this.#topCenterPoint());
  }

  /** 顺时针旋转全部页面 90°（在 0/90/180/270 间循环） */
  async rotateClockwise() {
    if (this.#pageCount === 0) return;
    this.#rotation = (this.#rotation + 90) % 360;
    // 旋转后页面宽高互换，旧位图/旧大图方向不对：全部释放，重新生成
    this.#clearTextLayers();
    this.#renderer?.invalidate();
    const anchor = {
      page: clamp(this.#currentPage || 1, 1, this.#pageCount),
      fx: 0.5,
      fy: 0.5,
      screenX: this.#scroller.clientWidth / 2,
      screenY: this.#scroller.clientHeight / 2,
    };
    await this.relayout({ anchor, deferRender: false });
  }

  /* ---------------- 文字层对外接口（搜索定位用） ---------------- */

  /** 取得某页已构建好的文字层元素；没有则返回 null */
  getTextLayer(pageNumber) {
    // 批注模式禁用文本功能：文字层根本不会被构建
    if (this.contentMode === 'annotate') return null;
    const entry = this.#textLayers.get(pageNumber);
    // 元素可能已被热替换/重建流程摘掉，不能把游离节点交给搜索模块
    return entry?.el.isConnected ? entry.el : null;
  }

  /** 确保某页文字层已构建（必要时先生成页面内容），返回文字层元素 */
  async ensureTextLayer(pageNumber) {
    if (this.#destroyed || !this.#pageCount || !this.#renderer) return null;
    // 批注模式禁用文本功能（选择 / 复制 / 搜索高亮都依赖文字层）
    if (this.#renderer.mode === 'annotate') return null;
    const page = clamp(Math.trunc(pageNumber) || 1, 1, this.#pageCount);
    const existing = this.#textLayers.get(page);
    if (existing?.el.isConnected) return existing.el;
    if (!this.#pageHasContent(page)) {
      await this.#requestRender(page);
    }
    if (!this.#pageHasContent(page)) return null;
    // 搜索定位是用户显式操作：即使刚好还在滚动尾帧也立即构建，保证高亮/定位可用
    await this.#buildTextLayer(page, { allowWhileScrolling: true });
    const built = this.#textLayers.get(page);
    return built?.el.isConnected ? built.el : null;
  }

  /** 把某页的某个纵向偏移滚动到视口内（搜索命中定位用） */
  revealPageOffset(pageNumber, offsetY) {
    const rect = this.#pageContentRect(clamp(pageNumber, 1, this.#pageCount));
    if (!rect) return;
    const vertical = this.#layout !== 'horizontal';
    if (vertical) {
      this.#scroller.scrollTo({
        top: rect.top + offsetY - this.#scroller.clientHeight * 0.3,
        behavior: 'auto',
      });
    } else {
      this.#scroller.scrollTo({
        left: rect.left + offsetY - this.#scroller.clientWidth * 0.3,
        top: rect.top,
        behavior: 'auto',
      });
    }
  }

  /** 滚动到指定页：直接跳（不再用浏览器平滑滚动，避免与滚动页码同步互相打架） */
  goToPage(pageNumber) {
    const page = clamp(Math.trunc(pageNumber) || 1, 1, this.#pageCount || 1);
    const rect = this.#rects[page - 1];
    if (!rect) return;
    this.#stopMomentum();
    // 显式跳页后短暂“冻结”滚动推导的页码：否则自动滚动过程中 #updateCurrentPage 会把
    // 页码改回中间的旧页，表现为页码闪烁甚至看起来没跳过去。
    this.#pageSyncHoldUntil = performance.now() + PAGE_SYNC_HOLD_MS;
    this.#currentPage = page;
    this.#onPageChange?.(page);

    const vertical = this.#layout !== 'horizontal';
    if (vertical) {
      // 顶部工具栏是浮在滚动区之上的；跳页时留出它的高度，页面顶端不能钻到工具栏下面。
      const topArea = typeof document !== 'undefined' ? document.querySelector('.top-area') : null;
      const topBarBottom = topArea ? topArea.getBoundingClientRect().bottom : 0;
      const topInset = Math.max(0, topBarBottom - this.#scroller.getBoundingClientRect().top + 10);
      this.#scroller.scrollTo({
        top: this.#pagesOrigin.top + rect.top - topInset,
        left: this.#pagesOrigin.left + rect.left + rect.width / 2 - this.#scroller.clientWidth / 2,
        behavior: 'auto',
      });
    } else {
      this.#scroller.scrollTo({
        left: this.#pagesOrigin.left + rect.left,
        top: this.#pagesOrigin.top + rect.top + rect.height / 2 - this.#scroller.clientHeight / 2,
        behavior: 'auto',
      });
    }
  }

  destroy() {
    this.#destroyed = true;
    this.#stopMomentum();
    this.#cancelWheelCommit();
    this.#cancelRefreshTimers();
    if (this.#scrollIdleTimer) clearTimeout(this.#scrollIdleTimer);
    this.#scrollIdleTimer = 0;
    if (this.#validationTimer) clearTimeout(this.#validationTimer);
    this.#validationTimer = 0;
    this.#validationRepairStreak = 0;
    if (this.#loadingRecheckTimer) clearTimeout(this.#loadingRecheckTimer);
    this.#loadingRecheckTimer = 0;
    if (this.#edgeAnimTimer) clearTimeout(this.#edgeAnimTimer);
    this.#edgeAnimTimer = 0;
    this.#clearEdgeTargets();
    if (this.#releaseTimer) clearTimeout(this.#releaseTimer);
    this.#releaseTimer = 0;
    this.#releaseQueue.clear();
    this.#renderer?.reset();
    this.#renderer = null;
    this.#clearTextLayers();
    this.#tilePages.clear();
    this.#disconnectObserver();
    window.removeEventListener('wheel', this.#onWheel, { capture: true });
    document.removeEventListener('touchstart', this.#onTouchStart);
    document.removeEventListener('touchmove', this.#onTouchMove);
    document.removeEventListener('touchend', this.#onTouchEnd);
    document.removeEventListener('touchcancel', this.#onTouchEnd);
    document.removeEventListener('gesturestart', this.#onGesture, { capture: true });
    document.removeEventListener('gesturechange', this.#onGesture, { capture: true });
    this.#scroller.removeEventListener('scroll', this.#onScroll);
    this.#scroller.removeEventListener('pointerdown', this.#onPointerDownPan);
    window.removeEventListener('pointermove', this.#onPointerMovePan);
    window.removeEventListener('pointerup', this.#onPointerUpPan);
    window.removeEventListener('pointercancel', this.#onPointerUpPan);
    this.#endMousePan();
    this.#pagesEl.replaceChildren();
  }

  /* ---------------- 缩放 ---------------- */

  /** 100% 对应的绝对 scale：当前布局下适应宽度 */
  #zoomBaseScale() {
    if (this.#pageCount === 0) return this.#scale || 1;
    const base = this.#computeFitScale('width');
    return base > 0 ? base : 1;
  }

  /** 相对屏幕的缩放范围：10% - 1000% of fit-width */
  #clampZoomScale(scale) {
    const base = this.#zoomBaseScale();
    return clamp(scale, base * MIN_ZOOM_RATIO, base * MAX_ZOOM_RATIO);
  }

  #topCenterPoint() {
    const rect = this.#scroller.getBoundingClientRect();
    const vertical = this.#layout !== 'horizontal';
    return vertical
      ? { x: rect.left + this.#scroller.clientWidth / 2, y: rect.top }
      : { x: rect.left, y: rect.top + this.#scroller.clientHeight / 2 };
  }

  /** 以某个屏幕点为锚点设置绝对缩放（deferRender 避免缩放瞬间卡顿） */
  async #zoomTo(nextScale, point, { limit = true, smooth = false } = {}) {
    const scale = limit
      ? this.#clampZoomScale(nextScale)
      : clamp(nextScale, ABS_MIN_SCALE, ABS_MAX_SCALE);
    if (Math.abs(scale - this.#scale) < 1e-6) {
      this.#notifyZoom();
      return;
    }
    const anchor = this.#captureAnchorAt(point.x, point.y);
    this.#scale = scale;
    this.#notifyZoom();
    await this.relayout({ anchor, deferRender: true, smoothScroll: smooth });
  }

  /** 分页间距 / 留白：按 PDF 点 × 当前 scale，保证不同倍率视觉一致 */
  #spacingFor(scale) {
    return {
      gap: clamp(Math.round(GAP_PT * scale), GAP_RANGE[0], GAP_RANGE[1]),
      padding: clamp(Math.round(PADDING_PT * scale), PADDING_RANGE[0], PADDING_RANGE[1]),
    };
  }

  /** 「适应宽度 / 适应高度」的 scale（间距依赖 scale，迭代两次收敛） */
  #computeFitScale(mode) {
    const page = this.#engine.getFirstPageSize(this.#rotation);
    if (!page.width || !page.height) return this.#scale;
    const scrollerWidth = this.#scroller.clientWidth;
    const scrollerHeight = this.#scroller.clientHeight;
    const columns = this.#layout === 'double' ? 2 : 1;

    let scale = mode === 'width' ? scrollerWidth / page.width : scrollerHeight / page.height;
    for (let i = 0; i < 2; i++) {
      const { gap, padding } = this.#spacingFor(scale);
      const availableWidth = Math.max(scrollerWidth - padding * 2 - gap * (columns - 1), 120);
      const availableHeight = Math.max(scrollerHeight - padding * 2, 120);
      scale = mode === 'width' ? availableWidth / page.width : availableHeight / page.height;
    }
    return clamp(scale, ABS_MIN_SCALE, ABS_MAX_SCALE);
  }

  /** 每页 CSS 尺寸 = PDF 旋转后尺寸 × 当前 scale（与容器无关） */
  #computePageSizes() {
    const sizes = new Array(this.#pageCount);
    for (let pageNumber = 1; pageNumber <= this.#pageCount; pageNumber++) {
      const page = this.#engine.getPageSize(pageNumber, this.#rotation);
      sizes[pageNumber - 1] = { width: page.width * this.#scale, height: page.height * this.#scale };
    }
    return sizes;
  }

  #pageScale(pageNumber) {
    const size = this.#sizes[pageNumber - 1];
    const pageSize = this.#engine.getPageSize(pageNumber, this.#rotation);
    if (!size || !pageSize.width) return this.#scale;
    return size.width / pageSize.width;
  }

  /* ---------------- 占位 DOM / 位置缓存 ---------------- */

  /** 只在页数变化时重建占位 DOM；返回是否重建 */
  #ensurePlaceholders() {
    if (this.#placeholderEls.length === this.#pageCount && this.#pagesEl.children.length === this.#pageCount) {
      return false;
    }
    this.#clearTextLayers();
    const fragment = document.createDocumentFragment();
    this.#placeholderEls = [];
    for (let pageNumber = 1; pageNumber <= this.#pageCount; pageNumber++) {
      const placeholder = document.createElement('div');
      placeholder.className = 'page-placeholder';
      placeholder.dataset.pageNumber = String(pageNumber);
      // 内容层交给当前渲染器（浏览模式=canvas，批注模式=大图容器+批注层）
      this.#renderer?.mount(pageNumber, placeholder, this.#pageView(pageNumber));
      this.#ensureLoadingIndicator(placeholder);
      fragment.appendChild(placeholder);
      this.#placeholderEls.push(placeholder);
    }
    this.#pagesEl.className = `pages layout-${this.#layout}`;
    this.#pagesEl.replaceChildren(fragment);
    return true;
  }

  /**
   * 应用占位尺寸：
   * - 所有页尺寸相同的常见情况：只写 2 个 CSS 变量（950 页也是 O(1)）；
   * - 尺寸混合：逐页写 inline style。
   */
  #applyPlaceholderSizes() {
    const sizes = this.#sizes;
    if (!sizes.length) return;
    const first = sizes[0];
    const uniform = sizes.every(
      (s) => Math.abs(s.width - first.width) < 0.5 && Math.abs(s.height - first.height) < 0.5
    );
    if (uniform) {
      this.#pagesEl.style.setProperty('--page-w', `${first.width}px`);
      this.#pagesEl.style.setProperty('--page-h', `${first.height}px`);
      if (this.#inlineSizes) {
        for (const el of this.#placeholderEls) {
          el.style.width = '';
          el.style.height = '';
        }
        this.#inlineSizes = false;
      }
      return;
    }
    for (let i = 0; i < this.#placeholderEls.length; i++) {
      this.#placeholderEls[i].style.width = `${sizes[i].width}px`;
      this.#placeholderEls[i].style.height = `${sizes[i].height}px`;
    }
    this.#inlineSizes = true;
  }

  /** 缓存每页位置：offset* 比 getBoundingClientRect 便宜，且不会受 transform 影响 */
  #cacheRects() {
    const pagesRect = this.#pagesEl.getBoundingClientRect();
    const scrollerRect = this.#scroller.getBoundingClientRect();
    this.#pagesOrigin = {
      left: pagesRect.left - scrollerRect.left + this.#scroller.scrollLeft,
      top: pagesRect.top - scrollerRect.top + this.#scroller.scrollTop,
    };
    const first = this.#placeholderEls[0];
    if (first) void first.offsetTop; // 触发一次布局，后面全是缓存读取
    const rects = new Array(this.#placeholderEls.length);
    for (let i = 0; i < this.#placeholderEls.length; i++) {
      const el = this.#placeholderEls[i];
      rects[i] = {
        left: el.offsetLeft,
        top: el.offsetTop,
        width: el.offsetWidth,
        height: el.offsetHeight,
      };
    }
    this.#rects = rects;
  }

  /**
   * #pages 在未应用 transform 时的屏幕左上角。
   * 缩放预览期间 getBoundingClientRect() 返回的是被 scale 后的盒子，
   * 用它算 transform-origin 会让双指缩放围绕错误的位置展开。
   */
  #pagesUntransformedOrigin() {
    const scrollerRect = this.#scroller.getBoundingClientRect();
    return {
      left: scrollerRect.left + this.#pagesOrigin.left - this.#scroller.scrollLeft,
      top: scrollerRect.top + this.#pagesOrigin.top - this.#scroller.scrollTop,
    };
  }

  #pageContentRect(pageNumber) {
    const rect = this.#rects[pageNumber - 1];
    if (!rect) return null;
    return {
      left: this.#pagesOrigin.left + rect.left,
      top: this.#pagesOrigin.top + rect.top,
      width: rect.width,
      height: rect.height,
    };
  }

  /* ---------------- 滚动锚点 / 当前页 ---------------- */

  /**
   * 以某个屏幕点（client 坐标）为锚点记录内容位置。
   * 缩放后把同一个内容点还原到同一个屏幕点，就实现了“以该点为缩放中心”。
   */
  #captureAnchorAt(clientX, clientY) {
    const scrollerRect = this.#scroller.getBoundingClientRect();
    const screenX = clamp(clientX - scrollerRect.left, 0, this.#scroller.clientWidth);
    const screenY = clamp(clientY - scrollerRect.top, 0, this.#scroller.clientHeight);
    if (!this.#rects.length) return { page: 1, fx: 0.5, fy: 0, screenX, screenY };

    const contentX = this.#scroller.scrollLeft + screenX;
    const contentY = this.#scroller.scrollTop + screenY;
    const page = this.#pageAtContentPoint(contentX, contentY);
    const rect = this.#pageContentRect(page);
    if (!rect || !rect.width || !rect.height) return { page, fx: 0.5, fy: 0, screenX, screenY };
    return {
      page,
      fx: clamp((contentX - rect.left) / rect.width, 0, 1),
      fy: clamp((contentY - rect.top) / rect.height, 0, 1),
      screenX,
      screenY,
    };
  }

  /** 默认锚点：垂直布局用“视口顶部 + 水平中心”，横向布局用“视口左侧 + 垂直中心” */
  #captureAnchor() {
    const scrollerRect = this.#scroller.getBoundingClientRect();
    const vertical = this.#layout !== 'horizontal';
    const clientX = vertical
      ? scrollerRect.left + this.#scroller.clientWidth / 2
      : scrollerRect.left;
    const clientY = vertical
      ? scrollerRect.top
      : scrollerRect.top + this.#scroller.clientHeight / 2;
    return this.#captureAnchorAt(clientX, clientY);
  }

  #restoreAnchor(anchor, smooth = false) {
    if (!anchor) return;
    const page = clamp(anchor.page || 1, 1, this.#pageCount);
    const rect = this.#pageContentRect(page);
    if (!rect) return;
    const left = rect.left + anchor.fx * rect.width - (anchor.screenX ?? 0);
    const top = rect.top + anchor.fy * rect.height - (anchor.screenY ?? 0);
    if (smooth) {
      this.#scroller.scrollTo({ left, top, behavior: 'smooth' });
    } else {
      this.#scroller.scrollLeft = left;
      this.#scroller.scrollTop = top;
    }
  }

  /** 内容坐标系里找点所在的页（两轴都判断，找不到退化到最近的页） */
  #pageAtContentPoint(contentX, contentY) {
    let nearest = 1;
    let nearestDistance = Infinity;
    for (let i = 0; i < this.#rects.length; i++) {
      const rect = this.#pageContentRect(i + 1);
      if (!rect) continue;
      if (
        contentX >= rect.left &&
        contentX < rect.left + rect.width &&
        contentY >= rect.top &&
        contentY < rect.top + rect.height
      ) {
        return i + 1;
      }
      const dx = contentX - (rect.left + rect.width / 2);
      const dy = contentY - (rect.top + rect.height / 2);
      const distance = dx * dx + dy * dy;
      if (distance < nearestDistance) {
        nearestDistance = distance;
        nearest = i + 1;
      }
    }
    return nearest;
  }

  /** 视口中心所在页码（工具栏实时页码；双页只看主滚动轴） */
  #pageNumberAtCenter() {
    if (!this.#rects.length) return 1;
    const vertical = this.#layout !== 'horizontal';
    const pointX = this.#scroller.scrollLeft + this.#scroller.clientWidth / 2;
    const pointY = this.#scroller.scrollTop + this.#scroller.clientHeight / 2;
    if (vertical) {
      for (let i = 0; i < this.#rects.length; i++) {
        const rect = this.#pageContentRect(i + 1);
        if (rect && pointY >= rect.top && pointY < rect.top + rect.height) return i + 1;
      }
    } else {
      for (let i = 0; i < this.#rects.length; i++) {
        const rect = this.#pageContentRect(i + 1);
        if (rect && pointX >= rect.left && pointX < rect.left + rect.width) return i + 1;
      }
    }
    return this.#pageAtContentPoint(pointX, pointY);
  }

  #updateCurrentPage(force = false) {
    if (this.#destroyed) return;
    if (!force && performance.now() < this.#pageSyncHoldUntil) return;
    const page = this.#pageNumberAtCenter();
    if (force || page !== this.#currentPage) {
      this.#currentPage = page;
      this.#onPageChange?.(page);
    }
  }

  /* ---------------- IntersectionObserver（只创建一次） ---------------- */

  #createObserver() {
    if (!this.#placeholderEls.length) return;
    // rootMargin 由渲染器决定：浏览模式缓冲 1.5 屏提前渲染；批注模式收紧到 1 屏省内存。
    // 用百分比表达，容器尺寸变化时自动适配，无需重建。
    this.#io = new IntersectionObserver(this.#handleIntersect, {
      root: this.#scroller,
      rootMargin: this.#renderer?.rootMargin ?? '150% 150%',
      threshold: 0,
    });
    for (const placeholder of this.#placeholderEls) this.#io.observe(placeholder);
  }

  #disconnectObserver() {
    if (this.#io) {
      this.#io.disconnect();
      this.#io = null;
    }
  }

  #handleIntersect = (entries) => {
    if (this.#destroyed || this.#zoomPreview) return;
    const renderer = this.#renderer;
    if (!renderer) return;
    for (const entry of entries) {
      const pageNumber = Number(entry.target.dataset.pageNumber);
      if (!pageNumber) continue;
      if (!entry.isIntersecting) {
        // 已滚出观察范围：取消待刷新，避免停滚后为已经看不见的页白做一次整页渲染
        this.#refreshQueue.delete(pageNumber);
        if (this.#isGestureBusy()) {
          this.#releaseQueue.add(pageNumber);
          this.#scheduleReleaseFlush();
        } else {
          this.#releaseQueue.delete(pageNumber);
          this.#releasePage(pageNumber);
        }
        continue;
      }
      this.#releaseQueue.delete(pageNumber);
      if (renderer.isPending(pageNumber)) continue;
      const view = this.#pageView(pageNumber);
      if (!renderer.needsRender(pageNumber, view)) continue;
      if (renderer.hasContent(pageNumber, view)) {
        // 已有旧内容：排队做热替换/换清晰度，避免在滚动瞬间占用资源
        this.#refreshQueue.add(pageNumber);
        this.#scheduleRefresh(0);
      } else {
        if (this.#isGestureBusy()) {
          // 手势期间不生成大图/高清分块；先铺超低清缩略图，停止后再在后台补高清。
          renderer.ensureThumbnail?.(pageNumber, view);
          this.#refreshQueue.add(pageNumber);
          this.#scheduleRefresh(140);
        } else {
          void this.#requestRender(pageNumber);
        }
      }
    }
  };

  /* ---------------- 渲染调度 ---------------- */

  #scheduleRefresh(delayMs = 0) {
    const hold = this.#renderHoldUntil - performance.now();
    const wait = Math.max(delayMs, hold, 0);
    if (this.#refreshTimer) {
      clearTimeout(this.#refreshTimer);
      this.#refreshTimer = 0;
    }
    if (wait <= 0) {
      this.#flushRefresh();
      return;
    }
    this.#refreshTimer = setTimeout(() => {
      this.#refreshTimer = 0;
      this.#flushRefresh();
    }, wait);
  }

  /** 优先刷新视口附近的页（最多 MAX_REFRESH_PAGES 页，按离当前页的距离排序） */
  #flushRefresh() {
    if (this.#destroyed || this.#zoomPreview || this.#interactionBusy || !this.#renderer) return;
    if (this.#isGestureBusy()) {
      this.#scheduleRefresh(120);
      return;
    }
    const renderer = this.#renderer;
    const queued = [...this.#refreshQueue];
    this.#refreshQueue.clear();
    const visible = this.#visiblePageNumbers(0.75);
    const candidates = new Set([...queued, ...visible]);
    const list = [...candidates].sort(
      (a, b) => Math.abs(a - this.#currentPage) - Math.abs(b - this.#currentPage)
    );
    let started = 0;
    for (const pageNumber of list) {
      if (started >= MAX_REFRESH_PAGES) break;
      if (renderer.isPending(pageNumber)) continue;
      if (!renderer.needsRender(pageNumber, this.#pageView(pageNumber))) continue;

      const launch = () => {
        if (this.#destroyed || this.#renderer !== renderer) return;
        void this.#requestRender(pageNumber);
      };
      if (started < 2) {
        // 前两页立即开始（保证首屏），其余分帧启动，避免同一任务里连续分配多张大画布
        launch();
      } else {
        setTimeout(launch, 0);
      }
      started += 1;
    }
  }

  /**
   * 高频滚动/捏合期间暂停启动高成本渲染、暂停销毁页面资源，只保留已有内容。
   * 滚动也计入「忙」：滚动帧里不启动整页 canvas 渲染、不释放滚出视口的 canvas / 文字层，
   * 等停滚后由 #flushRefresh / #scheduleReleaseFlush 统一补上（低端机滚动只做绘制）。
   */
  #isGestureBusy() {
    return this.#isActiveGesture() || this.#interactionBusy || this.#isScrolling();
  }

  /** 是否正在滚动（滚动事件后 SCROLL_IDLE_MS 内仍算滚动中） */
  #isScrolling() {
    return this.#scrollRaf || this.#scrollIdleTimer !== 0;
  }

  /** 是否处于主动手势中（触摸平移、双指捏合、缩放预览、鼠标拖拽） */
  #isActiveGesture() {
    return !!(this.#pan || this.#pinch || this.#zoomPreview || this.#mousePan);
  }

  /** 视口附近（含缓冲比例）的页码列表 */
  #visiblePageNumbers(bufferRatio = 0) {
    const vertical = this.#layout !== 'horizontal';
    const scrollPos = vertical ? this.#scroller.scrollTop : this.#scroller.scrollLeft;
    const viewSize = vertical ? this.#scroller.clientHeight : this.#scroller.clientWidth;
    const start = scrollPos - viewSize * bufferRatio;
    const end = scrollPos + viewSize * (1 + bufferRatio);
    const result = [];
    for (let i = 0; i < this.#rects.length; i++) {
      const rect = this.#rects[i];
      const pageStart = vertical ? rect.top : rect.left;
      const pageEnd = pageStart + (vertical ? rect.height : rect.width);
      if (pageEnd >= start && pageStart <= end) result.push(i + 1);
    }
    return result;
  }

  #cancelPendingRenders() {
    // 渲染器自己知道该取消什么（浏览模式取消 RenderTask；批注模式取消大图/缩略图生成）
    this.#renderer?.cancelPending();
  }

  /* ---------------- 内容渲染器（浏览 / 批注模式共用的虚拟列表 + 可替换内容层） ---------------- */

  /**
   * 安装内容渲染器。占位块、滚动容器、缩放与布局状态全部复用，
   * 只替换「页面里的内容怎么画」——这是浏览模式与批注模式共存的基石。
   * @param {object} renderer 满足 ContentRenderer 契约（见 browse-renderer.js 文件头）
   * @param {{awaitContent?: boolean}} options awaitContent=false 时不等待首屏内容
   */
  async useRenderer(renderer, { awaitContent = true } = {}) {
    if (!renderer || renderer === this.#renderer || this.#destroyed) return;
    const previous = this.#renderer;
    this.#stopMomentum();
    this.#abortZoomPreview();
    this.#cancelRefreshTimers();
    this.#textEpoch += 1;
    this.#clearTextLayers(); // 文字层挂在旧内容层上，必须先移除
    this.#tilePages.clear(); // 旧渲染器的分块随 previous.reset() 一起销毁
    this.#installRenderer(renderer);
    previous?.reset();

    if (this.#pageCount === 0) return;

    const anchor = this.#captureAnchor();
    // 占位块本身复用（尺寸不变 → 滚动位置天然连续），只重建块内的内容层
    for (let i = 0; i < this.#placeholderEls.length; i++) {
      const pageNumber = i + 1;
      const placeholder = this.#placeholderEls[i];
      placeholder.replaceChildren();
      renderer.mount(pageNumber, placeholder, this.#pageView(pageNumber));
      this.#ensureLoadingIndicator(placeholder);
    }
    // rootMargin 随模式变化 → 观察器重建（模式切换是低频操作，重建成本可忽略）
    this.#disconnectObserver();
    this.#createObserver();
    this.#renderHoldUntil = 0;
    this.#restoreAnchor(anchor);

    if (awaitContent) {
      // 等首屏内容就绪：浏览模式等第一张 canvas，批注模式等大图（超时就先显示）
      const timeout = renderer.mode === 'annotate' ? 2500 : FIRST_PAINT_TIMEOUT;
      await this.#renderVisibleContent(timeout);
      if (this.#destroyed || this.#renderer !== renderer) return;
    }
    this.#scheduleRefresh(0);
    this.#scheduleTextLayers();
    this.#syncTiles();
    this.#updateCurrentPage(true);
    this.#scheduleLoadingSync();
  }

  /** 取当前视图快照（模式切换前后恢复滚动位置 / 页码 / 布局 / 缩放 / 旋转） */
  captureViewState() {
    return {
      page: this.#currentPage,
      layout: this.#layout,
      scale: this.#scale,
      rotation: this.#rotation,
      scrollTop: this.#scroller.scrollTop,
      scrollLeft: this.#scroller.scrollLeft,
      anchor: this.#captureAnchor(),
    };
  }

  /** 恢复视图快照（布局尺寸未变时就是精确还原滚动位置） */
  restoreViewState(state) {
    if (!state || this.#destroyed) return;
    this.#scroller.scrollTop = state.scrollTop;
    this.#scroller.scrollLeft = state.scrollLeft;
    this.#updateCurrentPage(true);
  }

  /** 批注数据变化（导入/静默保存清空）后，刷新浏览模式的只读墨迹层 */
  refreshAnnotations() {
    this.#renderer?.refreshAnnotations?.();
  }

  /** 开始书写/擦除时立即停止页面惯性滚动，避免落笔瞬间页面还在动导致笔画错位 */
  stopMotion() {
    this.#stopMomentum();
    this.#cancelWheelCommit();
  }

  /**
   * 书写/擦除进行中：暂停后台整页/分块/文字渲染，把主线程留给笔迹。
   * 高分辨率 + 高倍率下，这能明显减少书写掉帧；结束后再补渲染。
   */
  setInteractionBusy(busy) {
    this.#interactionBusy = !!busy;
    if (busy) {
      this.#refreshQueue.clear();
      this.#cancelRefreshTimers();
      return;
    }
    this.#scheduleRefresh(0);
    this.#syncTiles();
    this.#scheduleLoadingSync();
  }

  /**
   * 阶段八：虚拟列表“原地”插入一页。
   * 不销毁/重建全部占位与渲染状态：只插入 1 个 DOM 块、平移页号、重算一次 rect，
   * 否则 900+ 页文档插一页会重建上千个批注层，直接卡死。
   */
  async applyPageInsertion(insertedPage) {
    const pageCount = this.#engine.pageCount;
    if (this.#destroyed || pageCount === 0) return;
    const page = clamp(Math.trunc(insertedPage) || 1, 1, pageCount);
    this.#pageCount = pageCount;
    this.#sizes = this.#computePageSizes();

    const index = page - 1;
    const placeholder = document.createElement('div');
    placeholder.className = 'page-placeholder';
    placeholder.dataset.pageNumber = String(page);
    const previous = this.#placeholderEls[index - 1] ?? null;
    if (previous?.nextSibling) this.#pagesEl.insertBefore(placeholder, previous.nextSibling);
    else if (previous) this.#pagesEl.appendChild(placeholder);
    else this.#pagesEl.insertBefore(placeholder, this.#pagesEl.firstChild);
    this.#placeholderEls.splice(index, 0, placeholder);
    for (let i = index + 1; i < this.#placeholderEls.length; i++) {
      this.#placeholderEls[i].dataset.pageNumber = String(i + 1);
    }

    // 渲染器状态页号后移（DOM/canvas 都保留，只改 key 与 state.pageNumber）
    this.#renderer?.remapPageNumbers?.((pageNumber) => (pageNumber >= page ? pageNumber + 1 : pageNumber));
    this.#renderer?.mount(page, placeholder, this.#pageView(page));

    // 文字层按页号缓存，插入后全部作废；分块集合同步清理
    this.#clearTextLayers();
    this.#tilePages.clear();
    // 旧刷新队列里的页号已经整体后移，作废避免按旧页号重绘
    this.#refreshQueue.clear();
    if (this.#refreshTimer) {
      clearTimeout(this.#refreshTimer);
      this.#refreshTimer = 0;
    }

    this.#pagesEl.className = `pages layout-${this.#layout}`;
    this.#applyPlaceholderSizes();
    this.#cacheRects();
    this.#io?.observe(placeholder);

    this.#currentPage = page;
    this.#onPageChange?.(page);
    this.#restoreAnchor({
      page,
      fx: 0.5,
      fy: 0,
      screenX: this.#scroller.clientWidth / 2,
      screenY: 0,
    });

    this.#scheduleRefresh(0);
    this.#scheduleTextLayers();
    this.#syncTiles();
    await this.#requestRender(page);
  }

  /**
   * 阶段八：虚拟列表“原地”删除一页（不重建其它页面/画布）。
   */
  async applyPageRemoval(pageNumber) {
    const pageCount = this.#engine.pageCount;
    if (this.#destroyed || pageCount === 0) return;
    const page = clamp(Math.trunc(pageNumber) || 1, 1, Math.max(1, pageCount + 1));
    const index = page - 1;
    const placeholder = this.#placeholderEls[index];
    if (!placeholder) return;

    this.#io?.unobserve(placeholder);
    this.#renderer?.removePage?.(page);
    placeholder.remove();
    this.#placeholderEls.splice(index, 1);
    for (let i = index; i < this.#placeholderEls.length; i++) {
      this.#placeholderEls[i].dataset.pageNumber = String(i + 1);
    }

    this.#renderer?.remapPageNumbers?.((pageIndex) => (pageIndex > page ? pageIndex - 1 : pageIndex));
    this.#pageCount = pageCount;
    this.#sizes = this.#computePageSizes();

    this.#clearTextLayers();
    this.#tilePages.clear();
    this.#refreshQueue.clear();
    if (this.#refreshTimer) {
      clearTimeout(this.#refreshTimer);
      this.#refreshTimer = 0;
    }

    this.#pagesEl.className = `pages layout-${this.#layout}`;
    this.#applyPlaceholderSizes();
    this.#cacheRects();

    const nextPage = clamp(page, 1, this.#pageCount);
    this.#currentPage = nextPage;
    this.#onPageChange?.(nextPage);
    this.#restoreAnchor({
      page: nextPage,
      fx: 0.5,
      fy: 0,
      screenX: this.#scroller.clientWidth / 2,
      screenY: 0,
    });

    this.#scheduleRefresh(0);
    this.#scheduleTextLayers();
    this.#syncTiles();
    await this.#requestRender(nextPage);
  }

  /**
   * 插入页前的轻量准备：只取消在途渲染/刷新（避免任务用旧页号读到插入后的新页），
   * 不销毁任何页面/画布状态。
   */
  preparePageInsertionInPlace() {
    ++this.#relayoutToken;
    this.#cancelPendingRenders();
    this.#refreshQueue.clear();
    if (this.#refreshTimer) {
      clearTimeout(this.#refreshTimer);
      this.#refreshTimer = 0;
    }
    if (this.#textTimer) {
      clearTimeout(this.#textTimer);
      this.#textTimer = 0;
    }
  }

  /**
   * 打开新文档后恢复旧文档的视图状态（缩放 / 旋转 / 布局 / 滚动位置）。
   * 阶段七：静默保存批注后用新 PDF 重载浏览模式，用户看到的位置不跳。
   */
  async restoreDocumentState(state) {
    if (!state || this.#destroyed || this.#pageCount === 0) return;
    if (state.layout && ['single', 'double', 'horizontal'].includes(state.layout)) {
      this.#layout = state.layout;
    }
    if (Number.isFinite(state.rotation)) {
      this.#rotation = ((state.rotation % 360) + 360) % 360;
    }
    if (Number.isFinite(state.scale)) {
      this.#scale = clamp(state.scale, ABS_MIN_SCALE, ABS_MAX_SCALE);
    }
    this.#notifyZoom();
    await this.relayout({ deferRender: false });
    this.restoreViewState(state);
  }

  /**
   * 当前页的渲染视图描述，传给渲染器。
   * 渲染器因此不需要反向依赖 viewer 的内部字段（页面 pt 尺寸 / 布局 scale / 旋转 / DPR）。
   * visibleRect 是页面 CSS 坐标里「视口 + 预取缓冲」的交集，分块补丁据此决定渲染哪些块。
   */
  #pageView(pageNumber) {
    const css = this.#sizes[pageNumber - 1];
    const pt = this.#engine.getPageSize(pageNumber, this.#rotation);
    const visibleRect = this.#visiblePageRect(pageNumber);
    const pageType = this.#engine.getPageType(pageNumber);
    return {
      scale: css && pt.width ? css.width / pt.width : this.#scale,
      rotation: this.#rotation,
      layout: this.#layout,
      dpr: window.devicePixelRatio || 1,
      width: css?.width ?? 0,
      height: css?.height ?? 0,
      pageWidthPt: pt.width,
      pageHeightPt: pt.height,
      viewportWidth: this.#scroller.clientWidth,
      viewportHeight: this.#scroller.clientHeight,
      visibleRect,
      // 手势状态：主动手势（按住拖动/捏合/缩放预览）期间渲染器必须让路；
      // 松手后的惯性滚动仍允许后台继续渲染（momentumActive）。
      gestureActive: this.#isActiveGesture(),
      momentumActive: !!this.#momentumRaf,
      scrolling: this.#scrollIdleTimer !== 0,
      // 阶段八：虚拟页面信息（类型/id/原始页号），渲染器据此决定是否走 PDF.js
      pageType,
      pageId: this.#engine.getPageId(pageNumber),
      originalPageNumber:
        pageType === 'pdf' ? (this.#engine.virtualToOriginal(pageNumber - 1) ?? 0) + 1 : null,
      // 视口与页面的交集（不加缓冲）：墨迹画布用它决定“取景窗”放在哪
      viewportRect: this.#viewportPageRect(pageNumber),
    };
  }

  /** 页面 CSS 坐标里「视口与页面」的交集（不加缓冲），页面不在视口内返回 null */
  #viewportPageRect(pageNumber) {
    const rect = this.#pageContentRect(pageNumber);
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    const scroller = this.#scroller;
    const left = Math.max(rect.left, scroller.scrollLeft);
    const right = Math.min(rect.left + rect.width, scroller.scrollLeft + scroller.clientWidth);
    const top = Math.max(rect.top, scroller.scrollTop);
    const bottom = Math.min(rect.top + rect.height, scroller.scrollTop + scroller.clientHeight);
    if (right <= left || bottom <= top) return null;
    return {
      x: left - rect.left,
      y: top - rect.top,
      width: right - left,
      height: bottom - top,
    };
  }

  /**
   * 页面 CSS 坐标里「视口与页面」的交集，四周再扩 TILE_PREFETCH_RATIO 个视口做预取。
   * 页面完全不在视口附近时返回 null（分块补丁会因此释放）。
   */
  #visiblePageRect(pageNumber) {
    const rect = this.#pageContentRect(pageNumber);
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    const scroller = this.#scroller;
    const scrollLeft = scroller.scrollLeft;
    const scrollTop = scroller.scrollTop;
    const viewWidth = scroller.clientWidth;
    const viewHeight = scroller.clientHeight;
    const marginX = viewWidth * TILE_PREFETCH_RATIO;
    const marginY = viewHeight * TILE_PREFETCH_RATIO;
    const left = Math.max(rect.left, scrollLeft - marginX);
    const right = Math.min(rect.left + rect.width, scrollLeft + viewWidth + marginX);
    const top = Math.max(rect.top, scrollTop - marginY);
    const bottom = Math.min(rect.top + rect.height, scrollTop + viewHeight + marginY);
    if (right <= left || bottom <= top) return null;
    return {
      x: left - rect.left,
      y: top - rect.top,
      width: right - left,
      height: bottom - top,
    };
  }

  /**
   * 滚动/缩放后维护分块补丁：
   * 把视口附近的页交给渲染器；离开视口附近的页通知渲染器释放分块（分块很占内存）。
   * 注意：视口内的页即使 updateTiles 返回 false（分块关闭）也不能直接 clearTiles ——
   * 渲染器可能正用“冻结的旧分块”顶住整页位图重绘，等位图就绪后它会自己撤掉。
   */
  #syncTiles() {
    const renderer = this.#renderer;
    if (
      !renderer?.updateTiles ||
      this.#destroyed ||
      this.#zoomPreview ||
      this.#interactionBusy ||
      this.#pageCount === 0
    ) {
      return;
    }
    const current = new Set();
    for (const pageNumber of this.#visiblePageNumbers(0.5)) {
      const view = this.#pageView(pageNumber);
      current.add(pageNumber);
      // 即使 visibleRect 为 null 也要通知：渲染器会据此释放该页的分块/墨迹画布（内存卫生）
      renderer.updateTiles(pageNumber, view);
    }
    // 滚动期间先把旧分块保留（离屏页被 content-visibility 跳过），手势停止后再清理，
    // 避免在滚动帧里销毁/重建大量 canvas 造成掉帧。
    if (!this.#isGestureBusy()) {
      for (const pageNumber of this.#tilePages) {
        if (!current.has(pageNumber)) renderer.clearTiles?.(pageNumber);
      }
      this.#tilePages = current;
    }
    // 滚动中的校验交给停滚后的 idle 回调统一安排（校验需要读几何，会强制布局）
    if (!this.#isScrolling()) this.#scheduleValidation(120);
  }

  /** 等手势完全结束后再验证，避免在滚动/捏合帧里做重活 */
  #scheduleValidation(delay = 120) {
    if (this.#validationTimer) clearTimeout(this.#validationTimer);
    this.#validationTimer = window.setTimeout(() => {
      this.#validationTimer = 0;
      this.#runPostGestureValidation();
    }, delay);
  }

  /**
   * 缩放/滚动的善后：不假设前面一定做对，结束后主动检查并修复。
   * 1) 页面 CSS 尺寸必须等于当前 view 的宽高；
   * 2) 渲染器按当前 view 检查底图 / 分块 / 墨迹：只修复确实不一致的状态，正常不重建；
   * 3) 若仍有底图/分块在渲染，稍后复查；修复后延迟复检并连续多次时降频，避免死循环。
   */
  #runPostGestureValidation() {
    if (this.#destroyed) return;
    if (this.#zoomPreview || this.#isGestureBusy()) {
      // 滚动中不轮询校验（每次校验都要读 placeholder 几何 → 强制布局）；
      // 停滚后的 idle 回调会重新安排 #scheduleValidation(0)。只有按住手势时才短间隔复查。
      if (!this.#isScrolling()) this.#scheduleValidation(80);
      return;
    }
    let repaired = false;
    let pendingWork = false;
    let sizeMismatch = false;
    for (const pageNumber of this.#visiblePageNumbers(0.5)) {
      const view = this.#pageView(pageNumber);
      const placeholder = this.#placeholderEls[pageNumber - 1];
      if (!placeholder) continue;
      const rect = placeholder.getBoundingClientRect();
      if (
        Math.abs(rect.width - view.width) > 2 ||
        Math.abs(rect.height - view.height) > 2
      ) {
        sizeMismatch = true;
        break;
      }
      const result = this.#renderer?.validateAndRepair?.(pageNumber, view);
      if (result) repaired = true;
      if (
        !pendingWork &&
        typeof this.#renderer?.hasPendingWork === 'function' &&
        this.#renderer.hasPendingWork(pageNumber)
      ) {
        pendingWork = true;
      }
    }
    if (sizeMismatch) {
      // 布局尺寸和当前 view 不一致：立即重新套用页面尺寸并再检查
      this.relayout({ deferRender: true });
      this.#scheduleValidation(180);
      return;
    }
    if (repaired) {
      this.#validationRepairStreak += 1;
      const delay = this.#validationRepairStreak >= 3 ? 1800 : 520;
      this.#scheduleValidation(delay);
    } else if (pendingWork) {
      // 还有底图/分块在渲染：稍后再复查一次，确保它们完成后确实落到正确状态，
      // 也覆盖「重试多次仍失败后分块缺失」这类延迟显现的错误。
      this.#scheduleValidation(520);
    } else {
      this.#validationRepairStreak = 0;
    }
  }

  #pageHasContent(pageNumber) {
    return this.#renderer?.hasContent(pageNumber, this.#pageView(pageNumber)) ?? false;
  }

  #scheduleReleaseFlush(delay = 260) {
    if (this.#releaseTimer) return;
    this.#releaseTimer = window.setTimeout(() => {
      this.#releaseTimer = 0;
      if (this.#destroyed) return;
      if (this.#isGestureBusy()) {
        this.#scheduleReleaseFlush(120);
        return;
      }
      this.#flushReleaseQueue();
    }, delay);
  }

  #flushReleaseQueue() {
    for (const pageNumber of [...this.#releaseQueue]) {
      this.#releaseQueue.delete(pageNumber);
      this.#releasePage(pageNumber);
    }
  }

  /**
   * 等首屏内容就绪（最长等 timeout 毫秒）。
   * 只等离当前页最近的那一页：批注模式大图生成较慢，遮罩不该把整屏都等完，
   * 其余可视页在遮罩消失后继续在后台生成（任务已经全部入队）。
   */
  async #renderVisibleContent(timeoutMs = FIRST_PAINT_TIMEOUT) {
    const renderer = this.#renderer;
    if (!renderer) return;
    const pages = this.#visiblePageNumbers(0).sort(
      (a, b) => Math.abs(a - this.#currentPage) - Math.abs(b - this.#currentPage)
    );
    if (!pages.length) return;
    const tasks = pages.map((pageNumber) =>
      this.#requestRender(pageNumber)
    );
    await Promise.race([tasks[0], delay(timeoutMs)]);
  }

  /** 释放某页内容资源（滚出观察范围时） */
  #releasePage(pageNumber) {
    this.#renderer?.release(pageNumber);
    this.#removeTextLayer(pageNumber);
    this.#tilePages.delete(pageNumber);
    this.#scheduleLoadingSync();
  }

  /** 记录渲染器并接上「某页内容就绪」回调（文字层/搜索高亮据此重建） */
  #installRenderer(renderer) {
    this.#renderer = renderer;
    renderer.onPageReady = () => {
      this.#scheduleTextLayers();
      this.#syncTiles();
      this.#scheduleLoadingSync();
    };
  }

  /* ---------------- 页面加载转圈（只影响可见页，非遮罩） ---------------- */

  #ensureLoadingIndicator(placeholder) {
    if (!placeholder) return null;
    let indicator = placeholder.querySelector(':scope > .page-loading');
    if (indicator) return indicator;
    indicator = document.createElement('div');
    indicator.className = 'page-loading';
    indicator.setAttribute('role', 'status');
    indicator.setAttribute('aria-label', '正在加载页面');
    const spinner = document.createElement('span');
    spinner.className = 'page-loading-spinner';
    spinner.setAttribute('aria-hidden', 'true');
    indicator.appendChild(spinner);
    placeholder.appendChild(indicator);
    return indicator;
  }

  /**
   * 只在「当前可见、且渲染器认为还没画完」的页面上显示小转圈。
   * 不是整页遮罩、也不做模糊：页面里已有内容时照常可读可交互。
   */
  #syncLoadingIndicators() {
    const renderer = this.#renderer;
    if (this.#destroyed || !renderer) return;
    const wanted = new Set();
    for (const pageNumber of this.#visiblePageNumbers(0)) {
      let loading = false;
      try {
        loading =
          typeof renderer.isLoading === 'function'
            ? renderer.isLoading(pageNumber)
            : !renderer.hasContent(pageNumber, this.#pageView(pageNumber)) ||
              renderer.isPending(pageNumber);
      } catch {
        loading = false;
      }
      const placeholder = this.#placeholderEls[pageNumber - 1];
      if (!loading) {
        // 当前可见页已不再加载：无论之前是否登记过，都强制撤掉转圈，防止状态漏同步。
        placeholder?.querySelector(':scope > .page-loading.is-visible')?.classList.remove('is-visible');
        continue;
      }
      if (!placeholder) continue;
      const indicator = this.#ensureLoadingIndicator(placeholder);
      indicator?.classList.add('is-visible');
      wanted.add(pageNumber);
    }
    for (const pageNumber of this.#loadingPages) {
      if (wanted.has(pageNumber)) continue;
      const placeholder = this.#placeholderEls[pageNumber - 1];
      placeholder?.querySelector(':scope > .page-loading')?.classList.remove('is-visible');
    }
    this.#loadingPages = wanted;
    // 兜底：只要还有转圈显示，就定时复查 isLoading，避免某次完成通知丢失后转圈永久停留。
    if (wanted.size) {
      if (!this.#loadingRecheckTimer) {
        this.#loadingRecheckTimer = window.setTimeout(() => {
          this.#loadingRecheckTimer = 0;
          this.#syncLoadingIndicators();
        }, 300);
      }
    } else if (this.#loadingRecheckTimer) {
      clearTimeout(this.#loadingRecheckTimer);
      this.#loadingRecheckTimer = 0;
    }
  }

  /** 合并同一帧内的多次状态变化，只在微任务里同步一次转圈状态 */
  #scheduleLoadingSync() {
    if (this.#loadingSyncScheduled || this.#destroyed) return;
    this.#loadingSyncScheduled = true;
    queueMicrotask(() => {
      this.#loadingSyncScheduled = false;
      this.#syncLoadingIndicators();
    });
  }

  /** 统一的渲染入口：结束时刷新转圈状态（成功/取消/失败都会走到） */
  #requestRender(pageNumber) {
    const renderer = this.#renderer;
    if (!renderer) return Promise.resolve(false);
    let task;
    try {
      task = renderer.render(pageNumber, this.#pageView(pageNumber));
    } catch (error) {
      task = Promise.reject(error);
    }
    return Promise.resolve(task)
      .catch(() => false)
      .finally(() => {
        if (!this.#destroyed && this.#renderer === renderer) this.#scheduleLoadingSync();
      });
  }

  /* ---------------- 文字层（选择 / 复制） ---------------- */

  #scheduleTextLayers(delayMs = TEXT_LAYER_DELAY) {
    // 批注模式禁用文本功能（不需要选择/复制/搜索高亮），直接不构建文字层
    if (this.#renderer?.mode === 'annotate') return;
    if (this.#textTimer) clearTimeout(this.#textTimer);
    this.#textTimer = setTimeout(() => {
      this.#textTimer = 0;
      void this.#buildTextLayers();
    }, delayMs);
  }

  /** 只为视口附近、已渲染的页构建文字层（最多 MAX_TEXT_LAYERS 页） */
  async #buildTextLayers() {
    if (this.#destroyed || this.#zoomPreview) return;
    const pages = this.#visiblePageNumbers(0.5)
      .sort((a, b) => Math.abs(a - this.#currentPage) - Math.abs(b - this.#currentPage))
      .slice(0, MAX_TEXT_LAYERS);
    for (const pageNumber of pages) {
      // 滚动开始就放弃后台构建：文字层留到停滚后的空闲窗口再建（避免半截文字层边滚动边排版）
      if (this.#destroyed || this.#zoomPreview || this.#isScrolling()) return;
      await this.#buildTextLayer(pageNumber);
    }
  }

  /**
   * 构建单页文字层（选择 / 复制 / 搜索高亮用）。
   *
   * 低端机优化：
   * 1. 离屏构建：span 先放进未挂载的 DocumentFragment，分片只做 JS 创建/测量，
   *    不触发样式/布局/绘制；全部建好后一次性挂载，只排一次版、只绘一次；
   * 2. 时间片让出：每片最多 TEXT_LAYER_CHUNK 条，且 JS 超过约 8ms 就提前让出主线程；
   * 3. 可中止：后台构建期间一旦开始滚动/缩放，立即丢弃半成品，停滚后重新完整构建；
   *    搜索定位（ensureTextLayer）传 allowWhileScrolling，不受滚动中止影响。
   * 4. 同页互斥：同一页同时只允许一个构建在途。后台构建遇到在途直接跳过（交给在途那次）；
   *    搜索的 urgent 构建会等在途结束后检查：在途已完成/已挂载就直接复用，被中止了才立即补建。
   */
  async #buildTextLayer(pageNumber, options = {}) {
    const { allowWhileScrolling = false } = options;
    const inFlight = this.#textBuilds.get(pageNumber);
    if (inFlight) {
      // 后台构建：已有在途任务，交给它完成，避免同一页挂出两份 .text-layer
      if (!allowWhileScrolling) return;
      await inFlight.catch(() => {});
      const existing = this.#textLayers.get(pageNumber);
      if (existing?.el.isConnected && Math.abs(existing.scale - this.#pageScale(pageNumber)) < 1e-6) return;
      // 在途任务被滚动/缩放中止了：urgent 请求重新完整构建一次
    }
    const task = this.#buildTextLayerNow(pageNumber, options);
    this.#textBuilds.set(pageNumber, task);
    try {
      await task;
    } finally {
      if (this.#textBuilds.get(pageNumber) === task) this.#textBuilds.delete(pageNumber);
    }
  }

  async #buildTextLayerNow(pageNumber, { allowWhileScrolling = false } = {}) {
    const renderer = this.#renderer;
    if (!renderer || renderer.mode === 'annotate') return;
    // 离屏构建可能跨过 open()/缩放/切模式/换渲染器：捕获代次，落地前校验，旧任务直接丢弃
    const epoch = this.#textEpoch;
    // 文字层只依赖「布局 scale」：批注模式下底图是大图，但 DOM 尺寸与布局完全一致
    const scale = this.#pageScale(pageNumber);
    const existing = this.#textLayers.get(pageNumber);
    // 已存在但被从 DOM 里摘掉（内容层重建/热替换）→ 作废重来
    if (existing && existing.el.isConnected && Math.abs(existing.scale - scale) < 1e-6) return;
    if (existing) {
      existing.el.remove();
      this.#textLayers.delete(pageNumber);
    }
    if (!this.#pageHasContent(pageNumber)) return;

    let data;
    try {
      if (typeof this.#engine.getTextLayerData !== 'function') return;
      data = await this.#engine.getTextLayerData(pageNumber, scale, this.#rotation);
    } catch {
      return;
    }

    // 期间可能发生缩放/释放/切模式，校验后再落地，避免文字层错位
    const stillValid = () =>
      !this.#destroyed &&
      !this.#zoomPreview &&
      (allowWhileScrolling || !this.#isScrolling()) &&
      this.#textEpoch === epoch &&
      this.#renderer === renderer &&
      Math.abs(this.#pageScale(pageNumber) - scale) < 1e-6 &&
      this.#pageHasContent(pageNumber);
    if (!stillValid()) return;

    const { viewport, textContent } = data;
    const items = textContent.items;
    const placeholder = this.#placeholderEls[pageNumber - 1];
    if (!placeholder) return;

    const metrics = this.#textMetrics.get(pageNumber) ?? { ratios: new Array(items.length) };
    this.#textMetrics.set(pageNumber, metrics);
    const ctx = getMeasureContext();

    // 离屏构建：不挂 DOM，避免每片都触发一次「半成品文字层」的样式/布局/绘制
    const fragment = document.createDocumentFragment();
    const sliceBudgetMs = 8;
    let index = 0;
    while (index < items.length) {
      // 后台构建期间开始滚动/缩放：丢弃半成品（还没挂载，不会造成半截文字层）
      if (!stillValid()) return;
      const sliceStart = performance.now();
      const sliceEnd = Math.min(index + TEXT_LAYER_CHUNK, items.length);
      while (index < sliceEnd) {
        const item = items[index];
        index += 1;
        if (!item.str) continue;
        const tx = transformMatrix(viewport.transform, item.transform);
        const fontHeight = Math.hypot(tx[2], tx[3]);
        if (!fontHeight) continue;
        const angle = Math.atan2(tx[1], tx[0]);
        const style = textContent.styles?.[item.fontName];
        const family = style?.fontFamily || 'sans-serif';
        const ascent = getAscent(family, style);

        const span = document.createElement('span');
        span.textContent = item.str;
        span.dataset.item = String(index - 1); // 搜索高亮按条目索引定位
        let left = tx[4];
        let top = tx[5] - fontHeight * ascent;
        if (angle !== 0) {
          const fontAscent = fontHeight * ascent;
          left += fontAscent * Math.sin(angle);
          top = tx[5] - fontAscent * Math.cos(angle);
        }
        span.style.left = `${left}px`;
        span.style.top = `${top}px`;
        span.style.fontSize = `${fontHeight}px`;
        span.style.fontFamily = family;

        const transforms = [];
        if (angle !== 0) transforms.push(`rotate(${angle}rad)`);
        const itemIndex = index - 1;
        if (item.str.length > 1 && item.width > 0) {
          // 横向缩放比例与缩放倍率无关：第一次算完缓存，缩放后重建直接复用（省 measureText）
          let ratio = metrics.ratios[itemIndex];
          if (ratio === undefined) {
            const targetWidth = item.width * viewport.scale;
            ctx.font = `${fontHeight}px ${quoteFamily(family)}`;
            const measured = ctx.measureText(item.str).width;
            ratio = measured > 0 ? targetWidth / measured : null;
            metrics.ratios[itemIndex] = ratio;
          }
          if (ratio) transforms.push(`scaleX(${ratio})`);
        }
        if (transforms.length) span.style.transform = transforms.join(' ');
        fragment.appendChild(span);
        // 低端机：每 16 条检查一次 JS 预算，超时就提前让出（不等到 120 条）
        if ((index & 15) === 0 && performance.now() - sliceStart >= sliceBudgetMs) break;
      }
      if (index < items.length) {
        // 让出主线程：分片之间可以正常处理滚动/输入
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }

    if (!stillValid()) return;

    // 一次性挂载：只触发一次样式/布局/绘制；稳态清晰度与逐条挂载完全一致
    const el = document.createElement('div');
    el.className = 'text-layer';
    el.dataset.pageNumber = String(pageNumber);
    el.appendChild(fragment);
    placeholder.appendChild(el);
    this.#textLayers.set(pageNumber, { el, scale });
    // 通知搜索模块：文字层已（重新）构建，可以重建高亮
    this.#onTextLayerBuilt?.(pageNumber, el);
  }

  #removeTextLayer(pageNumber) {
    const entry = this.#textLayers.get(pageNumber);
    if (!entry) return;
    entry.el.remove();
    this.#textLayers.delete(pageNumber);
  }

  #clearTextLayers() {
    this.#textEpoch += 1;
    this.#textBuilds.clear();
    for (const entry of this.#textLayers.values()) entry.el.remove();
    this.#textLayers.clear();
  }

  /* ---------------- 缩放手势（预览 + 提交） ---------------- */

  /**
   * 开始缩放预览：以传入的屏幕点（双指中点 / 鼠标位置）作为缩放中心，
   * 只改 CSS transform，手势结束后统一重排。
   */
  #beginZoomPreview(clientX, clientY) {
    if (this.#destroyed || !this.#rects.length) return null;
    if (this.#zoomPreview) return this.#zoomPreview;
    this.#clearEdgeOffset(false);

    const pagesOrigin = this.#pagesUntransformedOrigin();
    const anchor = this.#captureAnchorAt(clientX, clientY);
    this.#zoomPreview = {
      startScale: this.#scale,
      rawRatio: 1,
      appliedRatio: 1,
      anchor,
      originX: clientX - pagesOrigin.left,
      originY: clientY - pagesOrigin.top,
    };
    this.#pagesEl.style.transformOrigin = `${this.#zoomPreview.originX}px ${this.#zoomPreview.originY}px`;
    this.#pagesEl.style.willChange = 'transform';
    this.#pagesEl.classList.add('is-zooming');

    // 手势期间把 CPU 让给手势：停掉后台渲染、移除文字层
    this.#cancelPendingRenders();
    this.#clearTextLayers();
    this.#cancelRefreshTimers();
    return this.#zoomPreview;
  }

  #setZoomPreviewRatio(rawRatio) {
    const preview = this.#zoomPreview;
    if (!preview) return;
    const target = this.#clampZoomScale(preview.startScale * rawRatio);
    preview.rawRatio = rawRatio;
    preview.appliedRatio = target / preview.startScale;
    this.#pagesEl.style.transform = `scale(${preview.appliedRatio})`;
    this.#onZoomChange?.(Math.round((target / this.#zoomBaseScale()) * 100));
  }

  async #commitZoomPreview() {
    const preview = this.#zoomPreview;
    if (!preview) return;
    this.#zoomPreview = null;
    this.#resetPreviewTransform();
    const nextScale = this.#clampZoomScale(preview.startScale * preview.appliedRatio);
    if (Math.abs(nextScale - this.#scale) < 1e-4) {
      this.#notifyZoom();
      this.#scheduleRefresh(0);
      this.#scheduleTextLayers();
      this.#scheduleValidation(0);
      return;
    }
    this.#scale = nextScale;
    // 预览期间页面已经用 transform 显示最终大小；提交时只把布局换成真实尺寸，
    // 这里不能再启动平滑滚动——否则会与刚提交的锚点位置竞争，出现缩放后抽搐。
    this.#notifyZoom();
    await this.relayout({ anchor: preview.anchor, deferRender: true });

    // 双指缩放后如果页面比视口窄（两侧留白），提交时被滚动范围钳制到中间；
    // 先保留“想保持的锚点位置”与中心的差值，再平滑回弹，避免瞬间生硬居中。
    const anchor = preview.anchor;
    const rect = anchor
      ? this.#pageContentRect(clamp(anchor.page || 1, 1, this.#pageCount))
      : null;
    if (rect) {
      const maxLeft = Math.max(0, this.#scroller.scrollWidth - this.#scroller.clientWidth);
      const maxTop = Math.max(0, this.#scroller.scrollHeight - this.#scroller.clientHeight);
      const desiredLeft = rect.left + anchor.fx * rect.width - (anchor.screenX ?? 0);
      const desiredTop = rect.top + anchor.fy * rect.height - (anchor.screenY ?? 0);
      const dx = maxLeft < 1 ? this.#scroller.scrollLeft - desiredLeft : 0;
      const dy = maxTop < 1 ? this.#scroller.scrollTop - desiredTop : 0;
      if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
        this.#setEdgeOffset(
          dx,
          dy,
          Math.max(64, this.#scroller.clientWidth * 0.4, this.#scroller.clientHeight * 0.4)
        );
        requestAnimationFrame(() => {
          if (!this.#destroyed && !this.#zoomPreview) this.#clearEdgeOffset(true);
        });
      }
    }
    this.#scheduleValidation(0);
  }

  #abortZoomPreview() {
    if (!this.#zoomPreview) return;
    this.#zoomPreview = null;
    this.#resetPreviewTransform();
    this.#notifyZoom();
  }

  #resetPreviewTransform() {
    this.#pagesEl.style.transform = '';
    this.#pagesEl.style.transformOrigin = '';
    this.#pagesEl.style.willChange = '';
    this.#pagesEl.classList.remove('is-zooming');
  }

  /* ---------------- 事件 ---------------- */

  #bindEvents() {
    this.#scroller.addEventListener('scroll', this.#onScroll, { passive: true });

    // 页面级缩放（触控板捏合 = Ctrl+滚轮）在 window 的捕获阶段拦截：只缩放 PDF
    window.addEventListener('wheel', this.#onWheel, { passive: false, capture: true });
    // 拦截桌面浏览器/WebView 的整页键盘缩放快捷键，避免界面本身被缩放
    window.addEventListener('keydown', (event) => {
      if ((event.ctrlKey || event.metaKey) && ['+', '-', '=', '0'].includes(event.key)) {
        event.preventDefault();
      }
    }, { capture: true });
    // 双指手势在 document 上接管：阻止浏览器页面缩放，交给自定义 pinch
    document.addEventListener('touchstart', this.#onTouchStart, { passive: false });
    document.addEventListener('touchmove', this.#onTouchMove, { passive: false });
    document.addEventListener('touchend', this.#onTouchEnd, { passive: true });
    document.addEventListener('touchcancel', this.#onTouchEnd, { passive: true });
    document.addEventListener('gesturestart', this.#onGesture, { passive: false, capture: true });
    document.addEventListener('gesturechange', this.#onGesture, { passive: false, capture: true });

    // 手型工具：鼠标/触控笔拖拽平移（触摸平移仍走 touch 事件）
    this.#scroller.addEventListener('pointerdown', this.#onPointerDownPan);
    window.addEventListener('pointermove', this.#onPointerMovePan);
    window.addEventListener('pointerup', this.#onPointerUpPan);
    window.addEventListener('pointercancel', this.#onPointerUpPan);
  }

  #onScroll = () => {
    // 不依赖 UI 监听器先执行：滚动发生的同一事件里就标记手势态，
    // 避免页边界处 IntersectionObserver 抢在 is-scrolling 之前启动大图渲染。
    if (typeof document !== 'undefined') document.documentElement.classList.add('is-scrolling');
    if (this.#scrollIdleTimer) clearTimeout(this.#scrollIdleTimer);
    this.#scrollIdleTimer = window.setTimeout(() => {
      this.#scrollIdleTimer = 0;
      if (!this.#destroyed) {
        this.#syncTiles();
        this.#flushReleaseQueue();
        // 滚动期间延后的整页渲染/文字层在这里补上：此时已停滚，空出一帧做重活
        this.#scheduleRefresh(0);
        this.#scheduleTextLayers();
        this.#scheduleValidation(0);
        this.#scheduleLoadingSync();
      }
    }, SCROLL_IDLE_MS);
    if (this.#scrollRaf || this.#destroyed) return;
    this.#scrollRaf = true;
    requestAnimationFrame(() => {
      this.#scrollRaf = false;
      this.#updateCurrentPage();
      // 滚到“已渲染但还没建文字层”的页时补建（防抖，停了才建）
      this.#scheduleTextLayers();
      // 分块补丁：滚出视口附近的块立即释放，新进入的块开始渲染
      this.#syncTiles();
      this.#scheduleLoadingSync();
    });
  };

  /** Ctrl + 滚轮 / 触控板捏合 → 以鼠标位置为中心无极缩放 */
  #onWheel = (event) => {
    this.#stopMomentum();
    if (!event.ctrlKey) return;
    event.preventDefault();
    const preview = this.#beginZoomPreview(event.clientX, event.clientY);
    if (!preview) return;
    preview.rawRatio *= Math.exp(-event.deltaY * WHEEL_ZOOM_SENSITIVITY);
    this.#setZoomPreviewRatio(preview.rawRatio);
    this.#cancelWheelCommit();
    this.#wheelCommitTimer = window.setTimeout(() => {
      void this.#commitZoomPreview();
    }, WHEEL_COMMIT_DELAY_MS);
  };

  #cancelWheelCommit() {
    if (this.#wheelCommitTimer) {
      clearTimeout(this.#wheelCommitTimer);
      this.#wheelCommitTimer = 0;
    }
  }

  /* ---------------- 手型工具：鼠标拖拽平移 ---------------- */

  #setEdgeOffset(x, y, limit = EDGE_BOUNCE_LIMIT) {
    if (this.#zoomPreview) return;
    const next = {
      x: clamp(Number(x) || 0, -limit, limit),
      y: clamp(Number(y) || 0, -limit, limit),
    };
    if (Math.abs(next.x) < 0.05 && Math.abs(next.y) < 0.05) {
      this.#clearEdgeOffset(false);
      return;
    }
    this.#edgeOffset = next;
    clearTimeout(this.#edgeAnimTimer);
    // 不移动 #pages 本身：transform 在 #pages 上会改变滚动容器的 scrollWidth，
    // 导致右/下边缘回弹时 scrollLeft 被浏览器钳制，释放后位置回不来。
    // 改为移动页面占位块，并由 #pages 的 overflow:clip 隔离，不产生滚动溢出。
    this.#pagesEl.classList.remove('edge-settling');
    if (this.#edgeTargets.size === 0) this.#syncEdgeTargets();
    // 只改视口附近 1~3 个占位块的 inline transform；不给 #pages 设自定义属性，
    // 避免继承变量导致 950 页全部参与样式重算。
    this.#applyEdgeTargetTransform();
  }

  #clearEdgeOffset(animate = true) {
    const { x, y } = this.#edgeOffset;
    this.#edgeOffset = { x: 0, y: 0 };
    clearTimeout(this.#edgeAnimTimer);
    const pages = this.#pagesEl;
    const hadOffset = Math.abs(x) >= 0.05 || Math.abs(y) >= 0.05;
    if (!animate || !hadOffset) {
      pages.classList.remove('edge-settling');
      this.#clearEdgeTargets();
      return;
    }
    // 松手后让占位块从当前偏移平滑回到 0；与 #pages 的缩放 transform 互不干扰
    pages.classList.add('edge-settling');
    this.#applyEdgeTargetTransform();
    this.#edgeAnimTimer = window.setTimeout(() => {
      pages.classList.remove('edge-settling');
      this.#clearEdgeTargets();
    }, EDGE_RETURN_MS);
  }

  /** 给视口附近（含半屏缓冲）的页面加/换 edge-move 类；远处的页面保持无 transform */
  #syncEdgeTargets() {
    const next = new Set();
    for (const pageNumber of this.#visiblePageNumbers(0.5)) {
      const el = this.#placeholderEls[pageNumber - 1];
      if (el) next.add(el);
    }
    for (const el of this.#edgeTargets) {
      if (!next.has(el)) el.classList.remove('edge-move');
    }
    for (const el of next) el.classList.add('edge-move');
    this.#edgeTargets = next;
    this.#applyEdgeTargetTransform();
  }

  #clearEdgeTargets() {
    for (const el of this.#edgeTargets) {
      el.classList.remove('edge-move');
      el.style.transform = '';
    }
    this.#edgeTargets.clear();
  }

  #applyEdgeTargetTransform() {
    const { x, y } = this.#edgeOffset;
    const value = `translate(${x.toFixed(2)}px, ${y.toFixed(2)}px)`;
    for (const el of this.#edgeTargets) el.style.transform = value;
  }

  #onPointerDownPan = (event) => {
    if (this.#mousePan || this.#zoomPreview) return;
    if (event.button !== 0) return;
    if (event.pointerType === 'touch') return; // 触摸平移走 touch 事件
    if (!this.#isInsideScroller(event.target)) return;
    const target = event.target;
    if (target instanceof Element && target.closest('button, input, select, textarea, label, a')) {
      return; // 不拦截工具栏/表单
    }
    // 手工具：整块区域都能拖；非手工具（笔/荧光笔/擦除）：墨迹画布以外的区域按“手”处理
    const canPan =
      this.#panEnabled || (this.contentMode === 'annotate' && !this.#isInkTarget(target));
    if (!canPan) return;
    this.#stopMomentum();
    // 若上一次回弹动画还没结束，先归零再锁定滚动范围，避免把瞬时 transform 当成真实溢出。
    this.#clearEdgeOffset(false);
    this.#mousePan = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startLeft: this.#scroller.scrollLeft,
      startTop: this.#scroller.scrollTop,
      // 在手势开始时锁定真实滚动范围：不能在手势中用被 transform 撑大的 scrollWidth，
      // 否则橡皮筋位移会让下一次计算误以为页面突然可滚动，从而在“跟手/回中”间抖动。
      maxLeft: Math.max(0, this.#scroller.scrollWidth - this.#scroller.clientWidth),
      maxTop: Math.max(0, this.#scroller.scrollHeight - this.#scroller.clientHeight),
    };
    this.#scroller.classList.add('is-panning');
    try {
      this.#scroller.setPointerCapture(event.pointerId);
    } catch {
      // 合成事件没有真实 pointer，忽略
    }
    event.preventDefault();
  };

  #onPointerMovePan = (event) => {
    const pan = this.#mousePan;
    if (!pan || event.pointerId !== pan.pointerId) return;
    const scroller = this.#scroller;
    const desiredLeft = pan.startLeft - (event.clientX - pan.startX);
    const desiredTop = pan.startTop - (event.clientY - pan.startY);
        const maxLeft = pan.maxLeft ?? Math.max(0, scroller.scrollWidth - scroller.clientWidth);
        const maxTop = pan.maxTop ?? Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    const nextLeft = clamp(desiredLeft, 0, maxLeft);
    const nextTop = clamp(desiredTop, 0, maxTop);
    scroller.scrollLeft = nextLeft;
    scroller.scrollTop = nextTop;
        // 缩放溢出时滑到首尾继续拖，也保留轻微橡皮筋；松手平滑回弹。
    this.#setEdgeOffset(-(desiredLeft - nextLeft) * EDGE_BOUNCE_FACTOR, -(desiredTop - nextTop) * EDGE_BOUNCE_FACTOR);
  };

  #onPointerUpPan = (event) => {
    const pan = this.#mousePan;
    if (!pan) return;
    if (event.pointerId != null && event.pointerId !== pan.pointerId) return;
    this.#endMousePan();
  };

  #endMousePan() {
    const pan = this.#mousePan;
    if (!pan) return;
    this.#mousePan = null;
    this.#scroller.classList.remove('is-panning');
    this.#clearEdgeOffset(true);
    try {
      if (this.#scroller.hasPointerCapture(pan.pointerId)) {
        this.#scroller.releasePointerCapture(pan.pointerId);
      }
    } catch {
      // 忽略
    }
  }

  /**
   * 触摸开始：双指 → 缩放（中点为锚）；单指 → 自定义拖拽平移。
   * 因为 scroller 设了 touch-action: none，浏览器不会自己滚动或缩放页面，
   * 所以“偶尔缩放整个网页”的问题从源头被消除。
   * 批注模式下单指默认是“书写”，只有切到“手”工具才允许单指平移；
   * 双指始终捏合缩放（会先中断当前笔画）。
   */
  #onTouchStart = (event) => {
    // 即使双指从工具栏/灰边开始，也不允许 WebView 把整个界面 pinch-zoom；
    // 单指点击 UI 仍按原样交给按钮处理。
    if (event.touches.length >= 2 && !this.#isInsideScroller(event.target)) {
      event.preventDefault();
      return;
    }
    // 只接管滚动区域（画布/页面/灰边）里的触摸；工具栏、目录面板等 UI 交给浏览器，
    // 否则非手模式下点 UI 会被当成“画布外手势”而开始平移并 preventDefault，按钮就点不动了。
    if (!this.#isInsideScroller(event.target)) return;
    const touchCount = event.touches.length;
    // 只有“批注模式 + 非手工具 + 按在墨迹画布上”才是书写手势；其余一律按“手”处理
    const inkTouch =
      this.contentMode === 'annotate' && !this.#panEnabled && this.#isInkTarget(event.target);
    const mode = inkTouch ? this.#annotateMultiTouch : 'hand';

    if (touchCount >= 2) {
      // 多笔同画：多指都按在墨迹画布上 → 交给 pointer 事件各自画，不拦截、不缩放
      if (inkTouch && mode === 'multi-draw') {
        this.#multiDrawPressing = true;
        this.#stopMomentum();
        this.#pan = null;
        return;
      }
      event.preventDefault(); // 2 指以上一律拦住（禁掉浏览器整页缩放）
      this.#multiDrawPressing = false;
      this.#stopMomentum();
      this.#pan = null;
      this.#clearEdgeOffset(false);
      // 正在书写的笔画要作废，让位给多指手势
      this.#onPinchStart?.();
      if (touchCount !== 2) return;
      // 画布外/手工具：沿用“手”的缩放；画布内非手工具：按用户设置（缩放与移动/仅移动/仅缩放）
      // 手工具下双指始终同时支持缩放与移动，不受手设置里的多指模式影响
      const gestureMode = mode === 'hand' ? 'zoom-pan' : mode;
      const midpoint = this.#touchMidpoint(event.touches);
      this.#pinch = {
        distance: this.#touchDistance(event.touches),
        mode: gestureMode,
        startLeft: this.#scroller.scrollLeft,
        startTop: this.#scroller.scrollTop,
        startMidX: midpoint.x,
        startMidY: midpoint.y,
        maxLeft: Math.max(0, this.#scroller.scrollWidth - this.#scroller.clientWidth),
        maxTop: Math.max(0, this.#scroller.scrollHeight - this.#scroller.clientHeight),
      };
      if (gestureMode !== 'pan') this.#beginZoomPreview(midpoint.x, midpoint.y);
      return;
    }

    // 单指：按在墨迹画布上 → 书写/擦除（不拦截）；画布外 → 按“手”平移
    if (inkTouch) return;

    const touch = event.touches[0];
    if (!touch) return;
    this.#stopMomentum();
    this.#clearEdgeOffset(false);
    this.#pan = {
      startX: touch.clientX,
      startY: touch.clientY,
      startLeft: this.#scroller.scrollLeft,
      startTop: this.#scroller.scrollTop,
      lastX: touch.clientX,
      lastY: touch.clientY,
      lastT: performance.now(),
      velocityX: 0,
      velocityY: 0,
      maxLeft: Math.max(0, this.#scroller.scrollWidth - this.#scroller.clientWidth),
      maxTop: Math.max(0, this.#scroller.scrollHeight - this.#scroller.clientHeight),
    };
  };

  #onTouchMove = (event) => {
    if (event.touches.length >= 2 && !this.#isInsideScroller(event.target)) {
      event.preventDefault();
      return;
    }
    if (!this.#isInsideScroller(event.target)) return;
    if (this.#pinch && event.touches.length === 2) {
      event.preventDefault();
      const pinch = this.#pinch;
      const midpoint = this.#touchMidpoint(event.touches);
      if (pinch.mode === 'pan') {
        // 仅移动：两指平均位移直接平移画布
        this.#scroller.scrollLeft = clamp(pinch.startLeft - (midpoint.x - pinch.startMidX), 0, pinch.maxLeft);
        this.#scroller.scrollTop = clamp(pinch.startTop - (midpoint.y - pinch.startMidY), 0, pinch.maxTop);
        return;
      }
          if (pinch.mode === 'zoom-pan') {
            // 缩放与移动：两指中点位移平移，同时按两指间距缩放（锚点跟着中点走）
            this.#scroller.scrollLeft = clamp(pinch.startLeft - (midpoint.x - pinch.startMidX), 0, pinch.maxLeft);
            this.#scroller.scrollTop = clamp(pinch.startTop - (midpoint.y - pinch.startMidY), 0, pinch.maxTop);
            const preview = this.#zoomPreview;
            if (preview) {
              const pagesOrigin = this.#pagesUntransformedOrigin();
              preview.originX = midpoint.x - pagesOrigin.left;
              preview.originY = midpoint.y - pagesOrigin.top;
              preview.anchor = this.#captureAnchorAt(midpoint.x, midpoint.y);
              // 平移同时移动双指中点时，缩放中心也必须一起移动；否则松手提交锚点会跳回旧位置。
              this.#pagesEl.style.transformOrigin = `${preview.originX}px ${preview.originY}px`;
            }
          }
      const distance = this.#touchDistance(event.touches);
      if (pinch.distance > 0) this.#setZoomPreviewRatio(distance / pinch.distance);
      return;
    }
    if (this.#pan && event.touches.length === 1) {
      event.preventDefault();
      const touch = event.touches[0];
      const now = performance.now();
      const dt = Math.max(8, now - this.#pan.lastT);
      const dx = touch.clientX - this.#pan.lastX;
      const dy = touch.clientY - this.#pan.lastY;
      const desiredLeft = this.#pan.startLeft - (touch.clientX - this.#pan.startX);
      const desiredTop = this.#pan.startTop - (touch.clientY - this.#pan.startY);
      const maxLeft = this.#pan.maxLeft ?? Math.max(0, this.#scroller.scrollWidth - this.#scroller.clientWidth);
      const maxTop = this.#pan.maxTop ?? Math.max(0, this.#scroller.scrollHeight - this.#scroller.clientHeight);
      const nextLeft = clamp(desiredLeft, 0, maxLeft);
      const nextTop = clamp(desiredTop, 0, maxTop);
      this.#scroller.scrollLeft = nextLeft;
      this.#scroller.scrollTop = nextTop;
    this.#setEdgeOffset(-(desiredLeft - nextLeft) * EDGE_BOUNCE_FACTOR, -(desiredTop - nextTop) * EDGE_BOUNCE_FACTOR);
      // 指数平滑速度，松手后做惯性滚动（近期采样权重更大，跟手更明显）
      this.#pan.velocityX = this.#pan.velocityX * 0.62 + (dx / dt) * 0.38;
      this.#pan.velocityY = this.#pan.velocityY * 0.62 + (dy / dt) * 0.38;
      this.#pan.lastX = touch.clientX;
      this.#pan.lastY = touch.clientY;
      this.#pan.lastT = now;
      return;
    }
    // 多笔同画时多指都按在画布上：不要 preventDefault，避免干扰 pointer 绘制
    if (event.touches.length > 1 && !this.#multiDrawPressing) event.preventDefault();
  };

  #onTouchEnd = (event) => {
    if (event.touches.length === 0) this.#multiDrawPressing = false;
    if (this.#pinch) {
      if (event.touches.length < 2) {
        const mode = this.#pinch.mode;
        this.#pinch = null;
        if (mode !== 'pan') void this.#commitZoomPreview();
      }
      return;
    }
    if (!this.#pan) return;
    if (event.touches.length === 0) {
      const { velocityX, velocityY } = this.#pan;
      this.#pan = null;
      this.#clearEdgeOffset(true);
      this.#startMomentum(velocityX, velocityY);
    } else {
      this.#pan = null;
      this.#clearEdgeOffset(true);
    }
  };
  /**
   * 松手惯性：速度按指数衰减，rAF 驱动，任何新的手势/滚轮都会打断。
   * 调参：MOMENTUM_GAIN 放大初速度，MOMENTUM_DECAY 控制衰减快慢（越大滑得越远）。
   */
  #startMomentum(velocityX, velocityY) {
    const speed = Math.hypot(velocityX, velocityY);
    if (speed < 0.02) return;
    this.#momentumIdleUntil = 0;
    // 松手时手指通常已经减速，这里给一个增益，让“甩”出去的感觉更明显
    let vx = velocityX * MOMENTUM_GAIN;
    let vy = velocityY * MOMENTUM_GAIN;
    let last = performance.now();
    const step = (now) => {
      const dt = Math.min(64, now - last);
      last = now;
      const decay = Math.pow(MOMENTUM_DECAY, dt / 16);
      vx *= decay;
      vy *= decay;
      this.#scroller.scrollLeft -= vx * dt;
      this.#scroller.scrollTop -= vy * dt;
      if (!this.#destroyed && Math.hypot(vx, vy) > 0.01) {
        this.#momentumRaf = requestAnimationFrame(step);
      } else {
        this.#momentumRaf = 0;
        this.#momentumIdleUntil = performance.now() + 240;
      }
    };
    this.#momentumRaf = requestAnimationFrame(step);
  }

  #stopMomentum() {
    if (this.#momentumRaf) {
      cancelAnimationFrame(this.#momentumRaf);
      this.#momentumRaf = 0;
    }
  }

  #onGesture = (event) => {
    event.preventDefault();
  };

  #touchDistance(touches) {
    const [a, b] = touches;
    return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
  }

  #touchMidpoint(touches) {
    const [a, b] = touches;
    return { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 };
  }

  /* ---------------- 计时器 / 通知 ---------------- */

  #cancelRefreshTimers() {
    this.#refreshQueue.clear();
    if (this.#refreshTimer) {
      clearTimeout(this.#refreshTimer);
      this.#refreshTimer = 0;
    }
    if (this.#textTimer) {
      clearTimeout(this.#textTimer);
      this.#textTimer = 0;
    }
  }

  #notifyZoom() {
    this.#onZoomChange?.(this.zoomPercent);
  }
}
