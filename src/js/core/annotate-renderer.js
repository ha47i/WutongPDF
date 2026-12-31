/**
 * annotate-renderer.js —— 批注模式的页面内容渲染器（2026 重构版）。
 *
 * 页面结构保持不变：
 *   <div class="page-placeholder is-annotate">
 *     <div class="page-image-layer">        ← 低清缩略图 + 整页底图
 *       <canvas class="page-image-thumb">   ← 192px 缩略图（先垫底，防白屏）
 *       <canvas class="page-image-big">     ← 整页底图（bitmaprenderer 零拷贝显示）
 *     </div>
 *     <div class="page-guide-layer"></div>   ← 参考线
 *     <div class="page-annotation-layer"></div> ← 墨迹取景画布（按需创建）
 *     <div class="page-tile-layer">…</div>   ← 高清分块（超高倍率才有）
 *   </div>
 *
 * ======================================================================
 * 这一版把「谁在什么时候渲染」彻底拆成三层，保证主线程只做轻量工作：
 *
 *   1. 缩略图（THUMB）：约 192px 宽，几十 KB，滚到没渲染过的页面时先垫底。
 *      放在有容量上限的 LRU 位图缓存里，滚回来不用重渲染。
 *   2. 底图（BACKDROP）：整页位图。低倍率下它就是最终画面（按 DPR 清晰渲染）；
 *      高倍率下退成固定像素预算（与缩放无关）的垫底图，清晰度交由分块。
 *      只有「清晰度档位」变化时才重新生成，缩放过程中不会反复重绘。
 *   3. 高清分块（TileLayer）：视口附近按屏幕 1:1 像素的小块，滚动只补新块。
 *      所有光栅化都走 PDF.js 的 renderer worker（离屏 OffscreenCanvas）。
 *
 * ======================================================================
 * 与旧实现相比修掉的问题：
 *
 *   - 不再做「每页反复检查/强制重建分块」的 validateAndRepair：旧版每次缩放
 *     都会把已经画好的分块整代丢弃再重画一遍，既浪费又会出现短暂空白/错位。
 *     现在分块的生命周期只由 TileLayer 内的「代」管理，缩放一次只换代一次。
 *   - 不再用 `html.is-scrolling`（UI 的滚动期 CSS 标记）来暂停渲染：
 *     主动手势（按住拖动/捏合/缩放预览）暂停；松手后的惯性滚动照常渲染。
 *   - 不再每帧轮询 `requestAnimationFrame` 等滚动结束；手势结束由 viewer 的
 *     scroll-idle 回调触发一次同步即可。
 *   - 滚出视口缓冲区的页，除了释放分块，还会释放墨迹层（透明指针层 + 画布）；
 *     页号重排（插入/删除空白页）时同步销毁旧分块并更新 TileLayer 的页号，
 *     避免在途分块按旧页号画到错误的页上。
 *   - 分块像素边界统一按「边取整」计算，相邻块严格相接，不出现 1px 缝/叠。
 *   - 像素预算/缩略图缓存更保守：页滚出后不常驻大画布；底图/缩略图位图都由
 *     显式 close() 释放（reduce 内存压力，减少因显存/内存抖动导致的掉帧）。
 *
 * 契约与旧版一致（viewer 只依赖下列公开成员）：
 *   mode / rootMargin / renderHoldMs / onPageReady
 *   mount, render, release, reset, invalidate, cancelPending, updateTiles,
 *   clearTiles, needsRender, hasContent, isPending, isLoading, ensureThumbnail,
 *   removePage, remapPageNumbers, refreshAnnotations, stats
 */

import {
  TileLayer,
  BACKDROP_MAX_PIXELS,
  TILE_ENTER_RATIO,
  TILE_EXIT_RATIO,
  configureTileTuning,
} from './tile-layer.js';

const clamp = (value, min, max) => Math.min(Math.max(value, min), max);

// —— 整页底图尺寸上限 ——
let MAX_IMAGE_WIDTH = 4000;
let MAX_IMAGE_HEIGHT = 5000;
let MAX_IMAGE_PIXELS = 12_000_000;
let MAX_DPR = 3;

// —— 清晰度判定 ——
let SHARPEN_RATIO = 1.15;
let SHRINK_RATIO = 1.8;
let MIN_SHRINK_WIDTH = 640;

// —— 缩略图 ——
let THUMB_WIDTH = 192;
let THUMB_CACHE_LIMIT = 32;

function tuningNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

/** 由 config.json 的 tuning.image / tuning.tiles 注入预算。 */
export function configureAnnotateRendererTuning(tuning = {}) {
  MAX_IMAGE_WIDTH = tuningNumber(tuning.maxWidth, MAX_IMAGE_WIDTH);
  MAX_IMAGE_HEIGHT = tuningNumber(tuning.maxHeight, MAX_IMAGE_HEIGHT);
  MAX_IMAGE_PIXELS = tuningNumber(tuning.maxPixels, MAX_IMAGE_PIXELS);
  MAX_DPR = tuningNumber(tuning.maxDpr, MAX_DPR);
  SHARPEN_RATIO = tuningNumber(tuning.sharpenRatio, SHARPEN_RATIO);
  SHRINK_RATIO = tuningNumber(tuning.shrinkRatio, SHRINK_RATIO);
  MIN_SHRINK_WIDTH = tuningNumber(tuning.minShrinkWidth, MIN_SHRINK_WIDTH);
  THUMB_WIDTH = tuningNumber(tuning.thumbWidth, THUMB_WIDTH);
  THUMB_CACHE_LIMIT = tuningNumber(tuning.thumbCacheLimit, THUMB_CACHE_LIMIT);
}

/** 释放一块 canvas（宽高置 0 才会真正回收 backing store） */
function freeCanvas(canvas) {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
  canvas.remove();
}

/** 把 ImageBitmap 画进一张新 canvas；bitmaprenderer 可用时零拷贝转移所有权 */
function paintBitmap(canvas, bitmap, width, height) {
  const bitmapCtx = canvas.getContext('bitmaprenderer');
  if (bitmapCtx) {
    // 所有权转移给 canvas（位图本身被 close，不需要再单独释放）
    bitmapCtx.transferFromImageBitmap(bitmap);
    return;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    bitmap.close();
    return;
  }
  ctx.drawImage(bitmap, 0, 0, width, height);
  // 2D 路径已经拷贝进 canvas，位图立刻释放
  bitmap.close();
}

export class AnnotateRenderer {
  mode = 'annotate';
  /** 底图生成有延迟：缓冲收紧到 1 个视口，避免同时生成太多页 */
  rootMargin = '100% 100%';
  /** 缩放结束 150ms 后再按新倍率重算清晰度 */
  renderHoldMs = 150;
  /** @type {((pageNumber: number) => void) | null} */
  onPageReady = null;

  #engine;
  /** @type {import('./annotator.js').Annotator | null} */
  #annotator = null;
  /**
   * @type {Map<number, {
   *   pageNumber: number,
   *   placeholder: HTMLDivElement | null,
   *   imageLayer: HTMLDivElement | null,
   *   annotationLayer: HTMLDivElement | null,
   *   canvas: HTMLCanvasElement | null,
   *   canvasPx: { width: number, height: number } | null,
   *   rotation: number,
   *   thumbEl: HTMLCanvasElement | null,
   *   thumbPainted: boolean,
   *   thumbLoading: boolean,
   *   token: number,
   *   pending: Promise<boolean> | null,
   *   pendingTarget: { scale: number, width: number, height: number } | null,
   *   view: object | null,
   *   blank: boolean,
   *   blankCanvas: HTMLCanvasElement | null,
   *   tilesActive: boolean,
   *   tilesFrozen: boolean,
   *   tiles: TileLayer | null,
   *   annotationAttached: boolean,
   * }>}
   */
  #states = new Map();
  /** pageNumber -> 缩略图 ImageBitmap（LRU，切模式/换文档时全部 close） */
  #thumbs = new Map();
  #thumbPrefetchTimer = 0;

  constructor({ engine, annotator, tuning = null }) {
    if (!engine) throw new Error('AnnotateRenderer 需要 engine');
    if (tuning && typeof tuning === 'object') {
      configureAnnotateRendererTuning(tuning.image || {});
      configureTileTuning(tuning.tiles || {});
    }
    this.#engine = engine;
    // 墨迹内核（透明指针层 / PDF 坐标 / 基础笔）由 main.js 创建后注入
    this.#annotator = annotator ?? null;
  }

  /* ---------------- 渲染器契约 ---------------- */

  mount(pageNumber, placeholder, view) {
    const existing = this.#states.get(pageNumber);
    if (existing && existing.placeholder === placeholder && existing.imageLayer?.isConnected) {
      existing.view = view;
      return;
    }
    if (existing) this.#releaseState(existing);

    const imageLayer = document.createElement('div');
    imageLayer.className = 'page-image-layer';
    const guideLayer = document.createElement('div');
    guideLayer.className = 'page-guide-layer';
    const annotationLayer = document.createElement('div');
    annotationLayer.className = 'page-annotation-layer';
    placeholder.classList.add('is-annotate');
    placeholder.classList.toggle('is-blank-page', view?.pageType === 'blank');
    placeholder.replaceChildren(imageLayer, guideLayer, annotationLayer);

    const state = this.#makeState(pageNumber, placeholder, imageLayer, annotationLayer, view);
    this.#states.set(pageNumber, state);
    // 缩略图缓存命中 → 立刻铺底，滚回已看过的页面不白屏
    const thumb = this.#thumbs.get(pageNumber);
    if (thumb) this.#paintThumb(state, thumb);
    this.#scheduleThumbPrefetch(900);
  }

  hasContent(pageNumber) {
    const state = this.#states.get(pageNumber);
    if (state?.blank) return true;
    return !!(state && (state.thumbPainted || state.canvas));
  }

  isPending(pageNumber) {
    return !!this.#states.get(pageNumber)?.pending;
  }

  /** 供 viewer 决定是否显示页内小转圈：没有任何可显示内容，或底图正在重画 */
  isLoading(pageNumber) {
    const state = this.#states.get(pageNumber);
    if (!state) return false;
    if (state.blank) return false;
    return !this.hasContent(pageNumber) || !!state.pending;
  }

  /** 容错校验用：该页是否仍有关键异步工作（底图或分块在渲染中），需稍后复查 */
  hasPendingWork(pageNumber) {
    const state = this.#states.get(pageNumber);
    if (!state) return false;
    return !!state.pending || (state.tiles?.stats()?.pending ?? 0) > 0;
  }

  needsRender(pageNumber, view) {
    const state = this.#states.get(pageNumber);
    if (!state) return false;
    if (view.pageType === 'blank') return !state.blank;
    const plan = this.#plan(view, state);
    if (!state.canvas || !state.canvasPx) return true;
    if (state.rotation !== view.rotation) return true;
    return this.#resolutionNeed(state, plan.target) !== null;
  }

  render(pageNumber, view) {
    const state = this.#states.get(pageNumber);
    if (!state) return Promise.resolve(false);
    state.view = view;
    // 阶段八：空白页直接白底，不生成底图/缩略图/分块
    if (view.pageType === 'blank') {
      this.#renderBlank(state, view);
      return Promise.resolve(true);
    }
    state.placeholder?.classList.remove('is-blank-page');
    state.imageLayer?.classList.remove('is-blank');
    if (state.blankCanvas) {
      state.blankCanvas.remove();
      state.blankCanvas = null;
    }
    if (state.blank) {
      state.blank = false;
      this.#destroyTiles(state);
    }

    const plan = this.#plan(view, state);
    // 分块与墨迹层先同步（分块渲染是异步的、不阻塞这里）
    this.#syncTiles(state, view, plan);
    this.#syncAnnotation(state, view);
    if (!plan.target.width) return Promise.resolve(false);

    const need = this.#resolutionNeed(state, plan.target);
    if (!need) return Promise.resolve(true);

    if (state.pending) {
      const pendingTarget = state.pendingTarget;
      // 正在生成的目标和现在差不多 → 直接复用，避免同一页反复排队
      if (
        pendingTarget &&
        plan.target.width > 0 &&
        Math.abs(pendingTarget.width - plan.target.width) <= plan.target.width * 0.15
      ) {
        return state.pending;
      }
      // 目标差得远（缩放后清晰度档位变了）→ 取消旧任务，按新目标重来
      this.#cancelState(state);
    }
    return this.#generate(state, plan.target);
  }

  /**
   * 滚动 / 缩放后维护分块 + 墨迹取景。
   * 只有「主动手势」（gestureActive：手指/鼠标还按着、捏合、缩放预览）期间暂停；
   * 松手后的惯性滚动（momentumActive）照常按当前视口补块、补清晰度。
   */
  updateTiles(pageNumber, view) {
    const state = this.#states.get(pageNumber);
    if (!state) return false;
    state.view = view;
    if (view.pageType === 'blank') {
      this.#renderBlank(state, view);
      return false;
    }
    const plan = this.#plan(view, state);
    if (view.gestureActive) {
      // 主动手势：只补低清缩略图（便宜），把主线程/GPU 让给手势本身。
      this.ensureThumbnail(pageNumber, view);
    } else {
      this.#syncTiles(state, view, plan);
    }
    // 墨迹层自己做滚动期冻结（见 annotator.js），这里只同步挂载关系。
    this.#syncAnnotation(state, view);
    return plan.tiles;
  }

  /**
   * 缩放/滚动静置后的容错自检：只修复「确实不一致」的状态，正常完成的页面不重建。
   * 覆盖：底图 canvas 丢失/尺寸记录不符/朝向错误/清晰度需求漏刷新、
   * 分块层丢失/比例或几何错位/旧代残留、墨迹分块缺失或几何损坏。
   * @returns {boolean} 是否执行了修复（viewer 会据此延迟复检）
   */
  validateAndRepair(pageNumber, view) {
    const state = this.#states.get(pageNumber);
    if (!state || !state.placeholder || !state.placeholder.isConnected || !view) return false;
    if (view.pageType === 'blank') return false; // 空白页走 #renderBlank 快速路径
    if (state.blank) return false;
    state.view = view;
    const plan = this.#plan(view, state);
    let repaired = false;

    // 1) 墨迹层 / 分块层：先走正常同步路径，再检查内部几何是否健康
    this.#syncAnnotation(state, view);
    this.#syncTiles(state, view, plan);
    if (plan.tiles && state.tiles && !state.tiles.isHealthy(view)) {
      state.tiles.repair(view);
      repaired = true;
    }
    if (this.#annotator?.validateAndRepair?.(pageNumber, view)) repaired = true;

    // 2) 底图 canvas 自身损坏 / 被移出 DOM：尝试重新挂回，尺寸不符则丢弃重画
    if (
      state.canvas &&
      (!state.canvas.isConnected ||
        !state.canvasPx ||
        state.canvas.width !== state.canvasPx.width ||
        state.canvas.height !== state.canvasPx.height)
    ) {
      if (!state.canvas.isConnected && state.imageLayer?.isConnected) {
        state.imageLayer.appendChild(state.canvas);
      } else {
        this.#cancelState(state);
        this.#disposeBigCanvas(state);
        state.rotation = -1;
      }
      repaired = true;
    }

    // 3) 朝向不对：底图和分块都不能再复用
    if (state.canvas && state.rotation !== view.rotation) {
      this.#cancelState(state);
      this.#destroyTiles(state);
      this.#disposeBigCanvas(state);
      state.rotation = -1;
      repaired = true;
    }

    // 4) 底图缺失 / 清晰度不足 / 在途任务目标已过期
    const need = this.#resolutionNeed(state, plan.target);
    const baseBad =
      !!plan.target.width &&
      (!state.canvas || !state.canvasPx || state.rotation !== view.rotation || need !== null);
    const pendingStale = () => {
      const pending = state.pendingTarget;
      return (
        !pending ||
        !pending.width ||
        Math.abs(pending.width - plan.target.width) > plan.target.width * 0.15
      );
    };
    if (baseBad) {
      if (state.pending) {
        if (pendingStale()) {
          this.#cancelState(state);
          repaired = true;
        }
      } else {
        repaired = true;
        void this.render(pageNumber, view);
      }
    } else if (state.pending && pendingStale()) {
      // 底图已够用，却还挂着一张过期目标的任务：取消掉避免它之后覆盖画面
      this.#cancelState(state);
      repaired = true;
    }
    return repaired;
  }

  /**
   * 只生成/铺一张超低清预览图。用于主动手势期间：大图渲染推迟，但页面不会空白。
   */
  ensureThumbnail(pageNumber, view) {
    const state = this.#states.get(pageNumber);
    if (!state || !view || view.pageType === 'blank' || state.blank) return;
    state.view = view;
    if (state.canvas || state.thumbPainted) return;
    const cached = this.#thumbs.get(pageNumber);
    if (cached) {
      this.#paintThumb(state, cached);
      return;
    }
    if (state.pending || state.thumbLoading) return;
    state.thumbLoading = true;
    const token = state.token;
    this.#ensureThumb(state, token)
      .catch(() => {})
      .finally(() => {
        state.thumbLoading = false;
      });
  }

  clearTiles(pageNumber) {
    const state = this.#states.get(pageNumber);
    if (!state) return;
    this.#destroyTiles(state);
    // 页已经离开视口附近：只释放墨迹画布，保留墨迹页的索引与坐标映射。
    // 真正离开 IO 缓冲时 release() 会 detachPage；这样滚回有大量笔迹的页面时
    // 不必重新为上千条笔迹算包围盒/重建索引（低端机上会掉帧）。
    if (state.annotationAttached) this.#annotator?.suspendPage?.(pageNumber);
  }

  release(pageNumber) {
    const state = this.#states.get(pageNumber);
    if (!state) return;
    this.#cancelState(state);
    this.#engine.cancelPage(pageNumber); // 分块 / 缩略图任务一起取消
    this.#destroyTiles(state);
    this.#annotator?.detachPage(pageNumber); // 墨迹画布回收（笔迹数据保留）
    state.annotationAttached = false;
    this.#disposeBigCanvas(state);
    this.#disposeThumbCanvas(state);
    state.blank = false;
    state.placeholder?.classList.remove('is-blank-page');
    state.imageLayer?.classList.remove('is-blank');
    if (state.blankCanvas) {
      state.blankCanvas.remove();
      state.blankCanvas = null;
    }
  }

  /** 取消所有整页底图 / 缩略图生成（缩放提交时调用；分块有自己的取消标记） */
  cancelPending() {
    for (const state of this.#states.values()) {
      const hadPending = !!state.pending || state.thumbLoading;
      state.token += 1;
      state.pending = null;
      state.pendingTarget = null;
      state.thumbLoading = false;
      if (hadPending) this.#engine.cancelPage(state.pageNumber, 'bitmap');
    }
  }

  /**
   * 释放全部位图资源，但保留每个占位块的挂载状态。
   * 用于「旋转页面」：占位块还在，只是方向变了，需要按新方向重新生成大图/分块。
   */
  invalidate() {
    this.#engine.cancelAll();
    for (const state of this.#states.values()) {
      state.token += 1;
      state.pending = null;
      state.pendingTarget = null;
      state.thumbLoading = false;
      state.rotation = -1;
      this.#destroyTiles(state);
      this.#annotator?.detachPage(state.pageNumber);
      state.annotationAttached = false;
      this.#disposeBigCanvas(state);
      this.#disposeThumbCanvas(state);
    }
    for (const bitmap of this.#thumbs.values()) bitmap.close();
    this.#thumbs.clear();
  }

  /** 释放全部资源：底图、分块、缩略图、LRU 缓存、DOM 引用（切模式 / 换文档） */
  reset() {
    if (this.#thumbPrefetchTimer) clearTimeout(this.#thumbPrefetchTimer);
    this.#thumbPrefetchTimer = 0;
    this.invalidate();
    this.#states.clear();
  }

  /** 虚拟列表删除页：释放该页状态，不重建其它页 */
  removePage(pageNumber) {
    if (this.#states.has(pageNumber)) {
      this.release(pageNumber);
      this.#states.delete(pageNumber);
    }
    const bitmap = this.#thumbs.get(pageNumber);
    if (bitmap) {
      this.#thumbs.delete(pageNumber);
      bitmap.close();
    }
  }

  /**
   * 虚拟列表插入/删除页：页号整体平移，但不重建状态/画布。
   * 分块必须作废（它内部记录着页号，继续画会按旧页号取到别的页）；底图/缩略图
   * 与页内容绑定，按新页号复用即可。底图任务已由 viewer 的 preparePageInsertionInPlace
   * 提前取消。
   */
  remapPageNumbers(mapper) {
    if (typeof mapper !== 'function') return;
    const nextStates = new Map();
    for (const [pageNumber, state] of this.#states) {
      const nextPageNumber = mapper(pageNumber);
      state.pageNumber = nextPageNumber;
      // 在途任务全部作废（不能把旧页号的位图提交到新页号上）
      state.token += 1;
      state.pending = null;
      state.pendingTarget = null;
      state.thumbLoading = false;
      this.#destroyTiles(state);
      nextStates.set(nextPageNumber, state);
    }
    this.#states = nextStates;
    const nextThumbs = new Map();
    for (const [pageNumber, bitmap] of this.#thumbs) {
      nextThumbs.set(mapper(pageNumber), bitmap);
    }
    this.#thumbs = nextThumbs;
  }

  /** 笔迹数据变化（导入/清空）后，同步已挂载页面的墨迹层 */
  refreshAnnotations() {
    for (const state of this.#states.values()) {
      if (!state.view || !state.annotationLayer) continue;
      const attached = this.#annotator?.attachPage(
        state.pageNumber,
        state.annotationLayer,
        state.view
      );
      state.annotationAttached = !!attached;
    }
  }

  /** 调试用：当前底图/分块/缩略图/任务数量（验证没有资源泄漏） */
  stats() {
    let images = 0;
    let pending = 0;
    let tiles = 0;
    let legacyTiles = 0;
    for (const state of this.#states.values()) {
      if (state.canvas) images += 1;
      if (state.pending) pending += 1;
      const tileStats = state.tiles?.stats();
      if (tileStats) {
        tiles += tileStats.tiles;
        legacyTiles += tileStats.legacyTiles;
      }
    }
    return {
      mode: this.mode,
      pages: this.#states.size,
      images,
      thumbs: this.#thumbs.size,
      pending,
      tiles,
      legacyTiles,
    };
  }

  /* ---------------- 动态分辨率 ---------------- */

  /**
   * 规划这一页的「整页底图目标像素」与「是否需要高清分块」。
   *
   * - 低倍率：底图按 DPR 渲染，整页就是清晰的最终画面；
   * - 高倍率：整页需要的像素超过底图上限，底图退化成固定像素预算的垫底图
   *   （尺寸与缩放倍率无关 → 分块区间内缩放不用重绘底图），清晰度交由分块补丁。
   */
  #plan(view, state) {
    const widthPt = view.pageWidthPt || 0;
    const heightPt = view.pageHeightPt || 0;
    if (!widthPt || !heightPt) {
      return { dpr: 1, tiles: false, target: { scale: 0, width: 0, height: 0 } };
    }

    const dpr = clamp(view.dpr || 1, 1, MAX_DPR);
    const sharpScale = view.scale * dpr; // 屏幕 1:1 需要的 像素/点
    const areaPt = widthPt * heightPt;

    // 整页底图在“全清晰度”下能到多少像素（受宽/高/面积三重上限约束）
    let baseScale = Math.min(
      sharpScale,
      MAX_IMAGE_WIDTH / widthPt,
      MAX_IMAGE_HEIGHT / heightPt
    );
    if (areaPt * baseScale * baseScale > MAX_IMAGE_PIXELS) {
      baseScale = Math.sqrt(MAX_IMAGE_PIXELS / areaPt);
    }
    baseScale = Math.max(baseScale, 0.01);

    const relative = baseScale / sharpScale;
    const tiles = state.tilesActive ? relative < TILE_EXIT_RATIO : relative < TILE_ENTER_RATIO;

    let targetScale = baseScale;
    if (tiles) {
      // 底图只当垫底：固定像素预算（与缩放无关 → 缩放时不必重绘）
      targetScale = Math.min(baseScale, Math.sqrt(BACKDROP_MAX_PIXELS / areaPt));
    }
    return {
      dpr,
      tiles,
      target: {
        scale: targetScale,
        width: Math.max(1, Math.round(widthPt * targetScale)),
        height: Math.max(1, Math.round(heightPt * targetScale)),
      },
    };
  }

  /**
   * 当前底图的清晰度是否还够用：
   *   'initial'（还没有底图）| 'sharpen'（被拉伸得明显糊）| 'shrink'（远大于需要）
   */
  #resolutionNeed(state, target) {
    if (!target.width) return null;
    if (!state.canvas || !state.canvasPx) return 'initial';
    const ratio = target.width / state.canvasPx.width;
    if (ratio > SHARPEN_RATIO) return 'sharpen';
    if (ratio < 1 / SHRINK_RATIO && state.canvasPx.width > MIN_SHRINK_WIDTH) return 'shrink';
    return null;
  }

  /* ---------------- 墨迹层 ---------------- */

  /** 阶段八空白页：纯白底 + 可编辑墨迹层，不调用 PDF.js */
  #renderBlank(state, view) {
    if (!state.blank) {
      if (state.pending) this.#cancelState(state);
      this.#engine.cancelPage(state.pageNumber);
      this.#destroyTiles(state);
      this.#disposeBigCanvas(state);
      this.#disposeThumbCanvas(state);
      state.blank = true;
      state.placeholder?.classList.add('is-annotate', 'is-blank-page');
      state.imageLayer?.classList.add('is-blank');
      state.imageLayer?.classList.add('is-visible');
    }
    state.view = view;
    // 只放一张 2×2 的纯白小位图，由 CSS（width/height:100%）拉伸铺满整页。
    // 以前这里按 `view.width × dpr` 建“整页白底 canvas”：普通页还不大，
    // 空白页放大到 500%~1000% 时就是上亿像素（数百 MB~数 GB）→ 标签页直接闪退。
    // 白色由 CSS 负责视觉，这张小位图只给取色器/合成提供一个真实像素源。
    if (!state.blankCanvas) {
      const canvas = document.createElement('canvas');
      canvas.className = 'blank-page-canvas';
      canvas.width = 2;
      canvas.height = 2;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, 2, 2);
      }
      state.imageLayer?.appendChild(canvas);
      state.blankCanvas = canvas;
    }
    this.#syncAnnotation(state, view);
    // 空白页没有底图任务；不要回调 onPageReady，否则会和 viewer 的 updateTiles 递归
  }

  #syncAnnotation(state, view) {
    const annotator = this.#annotator;
    if (!annotator) return;
    if (!view.visibleRect) {
      // 页面暂时不在视口内：保留墨迹页（索引）但清掉分块画布。
      // 不能在这里直接 detach：一离开视口就重建 1500 条笔迹索引会造成滚动回跳卡顿。
      if (state.annotationAttached) {
        annotator.updatePageView(state.pageNumber, view);
      }
      return;
    }
    annotator.attachPage(state.pageNumber, state.annotationLayer, view);
    state.annotationAttached = true;
  }

  /* ---------------- 分块补丁 ---------------- */

  #syncTiles(state, view, plan) {
    state.tilesActive = plan.tiles;
    if (!plan.tiles) {
      if (!state.tiles) return;
      if (state.tilesFrozen) {
        // 冻结层只是整页底图重绘期间的过渡：期间若继续缩放，必须同步重算旧层的缩放比例，
        // 否则它会停留在上一次缩放的尺寸（局部放大/只剩左上角），并且底图落在容差内时
        // 不会再触发重绘，这层错位旧块就会永久残留。
        const layerScale = state.tiles.scale || view.scale;
        if (layerScale > 0) state.tiles.rescaleLegacy(view.scale / layerScale);
        // 当前底图已够用（resolutionNeed === null 时不会再重绘）或本轮没有在途底图：
        // 过渡层已无存在必要，必须撤掉，避免永久盖在正确底图上面。
        if (!state.pending && this.#resolutionNeed(state, plan.target) === null) {
          this.#destroyTiles(state);
        }
        return;
      }
      // 底图已经够清晰：分块直接撤；否则先冻结旧块顶住，等整页底图重绘完再撤
      if (this.#isBaseFresh(state, view, plan)) this.#destroyTiles(state);
      else {
        state.tiles.freeze(view.scale / (state.tiles.scale || view.scale));
        state.tilesFrozen = true;
      }
      return;
    }
    if (state.tilesFrozen) this.#destroyTiles(state);
    const layer = this.#ensureTiles(state);
    layer?.update(view);
  }

  /** 整页底图是否已经是当前视图需要的清晰度（±2px 抗取整误差） */
  #isBaseFresh(state, view, plan) {
    if (!state.canvas || !state.canvasPx || state.rotation !== view.rotation) return false;
    return (
      Math.abs(state.canvasPx.width - plan.target.width) <= 2 &&
      Math.abs(state.canvasPx.height - plan.target.height) <= 2
    );
  }

  #ensureTiles(state) {
    if (state.tiles) return state.tiles;
    if (!state.placeholder) return null;
    const layer = new TileLayer({ engine: this.#engine, pageNumber: state.pageNumber });
    layer.attach(state.placeholder);
    state.tiles = layer;
    return layer;
  }

  #destroyTiles(state) {
    if (!state.tiles) return;
    state.tiles.destroy();
    state.tiles = null;
    state.tilesActive = false;
    state.tilesFrozen = false;
  }

  /* ---------------- 生成 / 绘制 ---------------- */

  #generate(state, target) {
    const token = ++state.token;
    state.pendingTarget = target;
    const promise = (async () => {
      // 1) 若缩略图已在 LRU 里，立刻铺底（只是一次很小的 drawImage）。
      //    注意：这里不再为了每页底图去“先渲染一张缩略图”——那会让同一页
      //    在 worker 里画两遍（缩略图 + 底图），滚动经过大量页面时是主要负担。
      //    没有缩略图时页面先显示页内小转圈，等底图直接到位即可。
      if (!state.thumbPainted) {
        const cached = this.#thumbs.get(state.pageNumber);
        if (cached) this.#paintThumb(state, cached);
      }

      // 2) 离屏渲染整页底图（PDF.js renderer worker）
      const rotation = state.view?.rotation ?? 0;
      const result = await this.#engine.renderPageBitmap(state.pageNumber, target.scale, rotation);
      if (!result) return false; // 被取消
      if (token !== state.token || !state.imageLayer?.isConnected) {
        result.bitmap.close(); // 期间滚出视口 / 缩放 → 位图直接销毁
        return false;
      }
      this.#commitBigImage(state, result);
      state.rotation = rotation;
      // 分块关闭后的过渡层：整页底图就绪了就可以撤掉
      if (state.tilesFrozen) this.#destroyTiles(state);
      // 必须在 onPageReady 之前清掉 pending：viewer 的 onPageReady 会同步“页内加载转圈”，
      // 若此时 pending 仍指向当前 Promise，isLoading 会被误判为仍在加载 → 转圈卡住不消失。
      if (state.token === token) {
        state.pending = null;
        state.pendingTarget = null;
      }
      this.onPageReady?.(state.pageNumber);
      return true;
    })()
      .catch((error) => {
        console.error(`[pdf] 第 ${state.pageNumber} 页底图生成失败`, error);
        return false;
      })
      .finally(() => {
        if (state.token === token) {
          state.pending = null;
          state.pendingTarget = null;
        }
      });
    state.pending = promise;
    return promise;
  }

  /** 缩略图：优先缓存，缺了才用小比例离屏渲染 */
  async #ensureThumb(state, token) {
    const cached = this.#thumbs.get(state.pageNumber);
    if (cached) {
      this.#paintThumb(state, cached);
      return;
    }
    const widthPt = state.view?.pageWidthPt || 0;
    if (!widthPt) return;
    const rotation = state.view?.rotation ?? 0;
    const result = await this.#engine.renderPageBitmap(
      state.pageNumber,
      THUMB_WIDTH / widthPt,
      rotation
    );
    if (!result) return;
    if (token !== state.token) {
      result.bitmap.close();
      return;
    }
    this.#rememberThumb(state.pageNumber, result.bitmap);
    this.#paintThumb(state, result.bitmap);
  }

  /** 把缩略图画到垫底的 canvas 上（canvas 是拷贝，位图留在 LRU 里可复用） */
  #paintThumb(state, bitmap) {
    let canvas = state.thumbEl;
    if (!canvas) {
      canvas = document.createElement('canvas');
      canvas.className = 'page-image-thumb';
      state.thumbEl = canvas;
      state.imageLayer?.prepend(canvas);
    }
    if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
    }
    const ctx = canvas.getContext('2d');
    if (ctx) ctx.drawImage(bitmap, 0, 0);
    state.thumbPainted = true;
  }

  /** 提交整页底图：新 canvas 淡入，旧图淡入结束后再释放（不闪白） */
  #commitBigImage(state, { bitmap, width, height }) {
    const canvas = document.createElement('canvas');
    canvas.className = 'page-image-big is-visible';
    canvas.width = width;
    canvas.height = height;
    paintBitmap(canvas, bitmap, width, height);

    const previous = state.canvas;
    state.imageLayer?.appendChild(canvas);
    state.canvas = canvas;
    state.canvasPx = { width, height };

    if (previous) {
      // 等新图淡入完成再释放旧图，避免替换瞬间闪一下
      setTimeout(() => freeCanvas(previous), 220);
    }
  }

  /* ---------------- 缩略图预取（空闲时慢慢铺） ---------------- */

  #scheduleThumbPrefetch(delay = 300) {
    if (this.#thumbPrefetchTimer) return;
    this.#thumbPrefetchTimer = window.setTimeout(() => {
      this.#thumbPrefetchTimer = 0;
      this.#prefetchNextThumb();
    }, delay);
  }

  #prefetchNextThumb() {
    if (typeof document !== 'undefined' && document.documentElement.classList.contains('is-scrolling')) {
      this.#scheduleThumbPrefetch(400);
      return;
    }
    const states = [...this.#states.values()];
    if (!states.length) return;
    const centerState = states.find((state) => state.canvas) || states[0];
    const centerPage = centerState.pageNumber || 1;
    const candidate = states
      .filter(
        (state) =>
          state.view &&
          state.view.pageType !== 'blank' &&
          !state.blank &&
          !state.canvas &&
          !state.thumbPainted &&
          !state.pending &&
          !state.thumbLoading &&
          Math.abs(state.pageNumber - centerPage) <= 6
      )
      .sort((a, b) => Math.abs(a.pageNumber - centerPage) - Math.abs(b.pageNumber - centerPage))[0];
    if (!candidate) return;
    candidate.thumbLoading = true;
    const token = candidate.token;
    this.#ensureThumb(candidate, token)
      .catch(() => {})
      .finally(() => {
        candidate.thumbLoading = false;
        this.#scheduleThumbPrefetch(180);
      });
  }

  /* ---------------- 资源释放 ---------------- */

  #makeState(pageNumber, placeholder, imageLayer, annotationLayer, view) {
    return {
      pageNumber,
      placeholder,
      imageLayer,
      annotationLayer,
      canvas: null,
      canvasPx: null,
      rotation: -1,
      thumbEl: null,
      thumbPainted: false,
      thumbLoading: false,
      token: 0,
      pending: null,
      pendingTarget: null,
      view: view ?? null,
      blank: false,
      blankCanvas: null,
      tilesActive: false,
      tilesFrozen: false,
      tiles: null,
      annotationAttached: false,
    };
  }

  /** 取消该页进行中的底图任务（代际 +1 使旧结果作废，并真正取消 PDF.js RenderTask） */
  #cancelState(state) {
    state.token += 1;
    state.pending = null;
    state.pendingTarget = null;
    this.#engine.cancelPage(state.pageNumber, 'bitmap');
  }

  #disposeBigCanvas(state) {
    if (!state.canvas) return;
    freeCanvas(state.canvas);
    state.canvas = null;
    state.canvasPx = null;
  }

  #disposeThumbCanvas(state) {
    if (!state.thumbEl) return;
    freeCanvas(state.thumbEl);
    state.thumbEl = null;
    state.thumbPainted = false;
  }

  #releaseState(state) {
    state.token += 1;
    state.pending = null;
    state.pendingTarget = null;
    state.thumbLoading = false;
    this.#engine.cancelPage(state.pageNumber);
    this.#destroyTiles(state);
    this.#annotator?.detachPage(state.pageNumber);
    state.annotationAttached = false;
    this.#disposeBigCanvas(state);
    this.#disposeThumbCanvas(state);
    state.blank = false;
    state.placeholder?.classList.remove('is-blank-page');
    state.imageLayer?.classList.remove('is-blank');
    if (state.blankCanvas) {
      state.blankCanvas.remove();
      state.blankCanvas = null;
    }
  }

  /** 缩略图 LRU：超出上限先 close 最久未用的位图 */
  #rememberThumb(pageNumber, bitmap) {
    const old = this.#thumbs.get(pageNumber);
    if (old && old !== bitmap) old.close();
    this.#thumbs.delete(pageNumber);
    this.#thumbs.set(pageNumber, bitmap);
    while (this.#thumbs.size > THUMB_CACHE_LIMIT) {
      const [oldestPage, oldestBitmap] = this.#thumbs.entries().next().value;
      this.#thumbs.delete(oldestPage);
      oldestBitmap.close();
    }
  }
}
