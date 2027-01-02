/**
 * browse-renderer.js —— 浏览模式的页面内容渲染器：PDF.js 实时渲染的 canvas。
 *
 * 这是从 viewer.js 里抽出来的「浏览模式」实现，viewer 只负责虚拟列表 / 布局 / 缩放，
 * 「每一页里到底画什么」交给渲染器。两个渲染器（浏览 / 批注）实现同一套契约：
 *
 *   mode          'browse' | 'annotate'
 *   rootMargin    IntersectionObserver 的缓冲范围
 *   renderHoldMs  缩放提交后暂缓重绘的时间
 *   onPageReady   由 viewer 注入：某页内容就绪（含热替换完成）
 *   mount(pageNumber, placeholder, view)   占位块创建/重建时建内容层
 *   render(pageNumber, view) -> Promise<boolean>   必要时渲染（永不 reject）
 *   needsRender(pageNumber, view) -> boolean
 *   isPending(pageNumber) -> boolean
 *   hasContent(pageNumber, view) -> boolean        已有可显示内容
 *   updateTiles(pageNumber, view) -> boolean       维护「分块补丁」（滚动时由 viewer 调用）
 *   clearTiles(pageNumber)                         释放该页分块
 *   release(pageNumber)                            释放单页资源
 *   reset()                                        释放全部资源与状态
 *
 * view 由 viewer 计算好后传入，渲染器不反向依赖 viewer 的内部字段：
 *   { scale, rotation, layout, dpr, width, height, pageWidthPt, pageHeightPt,
 *     viewportWidth, viewportHeight, visibleRect }
 *
 * 【两层内容】
 * 1. 整页基底 canvas：低倍率下就是最终画面（热替换避免缩放闪白）；
 * 2. 分块补丁 layer（tile-layer.js）：整页位图受 canvas 面积上限约束、高倍率会糊，
 *    这时只按屏幕 DPR 渲染「视口附近」的小块，放到最大也清晰，且滚动只补新块。
 */

import { PAGE_CANVAS_MAX_PIXELS, CANVAS_MAX_DIMENSION } from './pdf-engine.js';
import {
  TileLayer,
  BACKDROP_MAX_PIXELS,
  TILE_ENTER_RATIO,
  TILE_EXIT_RATIO,
} from './tile-layer.js';

/** 整页基底的 DPR 上限（沿用原行为：DPR 超过 2 收益很小，封顶省内存） */
const MAX_BASE_DPR = 2;

/** canvas 宽高置 0 才会让浏览器真正释放 backing store */
function freeCanvas(canvas) {
  canvas.width = 0;
  canvas.height = 0;
  canvas.remove();
}

export class BrowseRenderer {
  mode = 'browse';
  /** 上下左右各扩展 1.5 个视口：滚动时提前渲染下一屏 */
  rootMargin = '150% 150%';
  /** 缩放提交后暂缓 300ms：连续缩放只在停手后渲染一次，避免反复分配大画布 */
  renderHoldMs = 300;
  /** @type {((pageNumber: number) => void) | null} */
  onPageReady = null;

  #engine;
  /** @type {import('./annotator.js').Annotator | null} 浏览模式的只读墨迹叠加层 */
  #annotator = null;
  /**
   * @type {Map<number, {
   *   pageNumber: number,
   *   placeholder: HTMLDivElement | null,
   *   canvas: HTMLCanvasElement | null,
   *   rotation: number,
   *   pxWidth: number,
   *   pxHeight: number,
   *   rendered: boolean,
   *   promise: Promise<boolean> | null,
   *   renderToken: number,
   *   pendingPlan: {pxWidth:number, pxHeight:number, rotation:number} | null,
   *   tilesActive: boolean,
   *   tiles: TileLayer | null,
   * }>}
   */
  #states = new Map();

  constructor({ engine, annotator = null }) {
    if (!engine) throw new Error('BrowseRenderer 需要 engine');
    this.#engine = engine;
    this.#annotator = annotator;
  }

  /* ---------------- 渲染器契约 ---------------- */

  mount(pageNumber, placeholder) {
    const state = this.#slot(pageNumber);
    state.placeholder = placeholder;
    // 从批注模式切回来时占位块上可能还挂着 is-annotate（灰底），清掉
    placeholder.classList.remove('is-annotate');
  }

  hasContent(pageNumber) {
    const state = this.#states.get(pageNumber);
    if (state?.blank) return !!state.rendered;
    return !!(state?.rendered && state.canvas);
  }

  isPending(pageNumber) {
    return !!this.#states.get(pageNumber)?.promise;
  }

  /** 页面还没有可显示内容，或正在生成新的清晰画面 → 由 viewer 显示页内小转圈 */
  isLoading(pageNumber) {
    const state = this.#states.get(pageNumber);
    if (!state) return false;
    if (state.blank) return !state.rendered;
    return !this.hasContent(pageNumber) || !!state.promise;
  }

  /** 容错校验用：该页是否仍有关键异步工作（底图或分块在渲染中），需稍后复查 */
  hasPendingWork(pageNumber) {
    const state = this.#states.get(pageNumber);
    if (!state) return false;
    return !!state.promise || (state.tiles?.stats()?.pending ?? 0) > 0;
  }

  needsRender(pageNumber, view) {
    const state = this.#states.get(pageNumber);
    if (!state) return false;
    if (view.pageType === 'blank') return !(state.blank && state.rendered);
    const plan = this.#plan(view, state);
    if (!state.rendered || !state.canvas) return true;
    if (state.rotation !== view.rotation) return true;
    return state.pxWidth !== plan.pxWidth || state.pxHeight !== plan.pxHeight;
  }

  render(pageNumber, view) {
    const state = this.#states.get(pageNumber);
    if (state) state.view = view;
    const placeholder = state?.placeholder;
    if (!state || !placeholder || !view.width) return Promise.resolve(false);

    // 阶段八：空白页不走 PDF.js，直接白底 + 只读批注层
    if (view.pageType === 'blank') {
      this.#renderBlank(state, view);
      return Promise.resolve(true);
    }
    placeholder.classList.remove('is-blank-page');
    if (state.blank) {
      state.blank = false;
      this.#destroyTiles(state);
    }
    if (state.promise) return state.promise;

    const plan = this.#plan(view, state);
    // 整页位图是否够清晰决定要不要上分块；分块先铺，基底位图并行渲染
    this.#syncTiles(state, view, plan);

    if (state.rendered && state.canvas && !this.needsRender(pageNumber, view)) {
      return Promise.resolve(true);
    }

    const targetRotation = view.rotation;
    // 已有旧位图 → 另开离屏 canvas 做“热替换”，旧图继续显示避免闪白
    const hasBitmap = !!state.rendered && !!state.canvas;
    const canvas = hasBitmap
      ? document.createElement('canvas')
      : state.canvas ?? document.createElement('canvas');
    canvas.className = 'page-canvas';
    if (!hasBitmap) {
      // 只插到最前面：分块层、文字层等其它子节点要保留
      placeholder.prepend(canvas);
      state.canvas = canvas;
    }

    const token = ++state.renderToken;
    state.pendingPlan = {
      pxWidth: plan.pxWidth,
      pxHeight: plan.pxHeight,
      rotation: targetRotation,
    };
    state.promise = this.#engine
      .renderPage(pageNumber, canvas, view.scale, targetRotation, { pixelRatio: plan.ratio })
      .then((rendered) => {
        if (this.#states.get(pageNumber) !== state || state.renderToken !== token) {
          if (canvas !== state.canvas) freeCanvas(canvas);
          return false;
        }
        state.promise = null;
        state.pendingPlan = null;
        if (!rendered) {
          if (canvas !== state.canvas) freeCanvas(canvas);
          return false;
        }
        if (canvas !== state.canvas) {
          // 热替换：新位图就绪后再换下旧 canvas 并释放内存。
          // 只替换 canvas 本身（replaceWith），不重建占位块子节点，
          // 否则会把这页已建好的文字层/分块层一起冲掉。
          const oldCanvas = state.canvas;
          if (oldCanvas && oldCanvas.parentNode === state.placeholder) {
            oldCanvas.replaceWith(canvas);
          } else {
            state.placeholder?.prepend(canvas);
          }
          state.canvas = canvas;
          if (oldCanvas) freeCanvas(oldCanvas);
        }
        state.rotation = targetRotation;
        state.pxWidth = plan.pxWidth;
        state.pxHeight = plan.pxHeight;
        state.rendered = true;
        // 分块关闭后的过渡层：整页位图就绪了就可以撤掉
        if (state.tilesFrozen) this.#destroyTiles(state);
        this.#syncAnnotationLayer(state, view);
        this.onPageReady?.(pageNumber);
        return true;
      })
      .catch((error) => {
        if (this.#states.get(pageNumber) === state && state.renderToken === token) {
          state.promise = null;
          state.pendingPlan = null;
        }
        if (canvas !== state.canvas) freeCanvas(canvas);
        if (this.#states.get(pageNumber) === state && state.renderToken === token) {
          console.error(`[pdf] 第 ${pageNumber} 页渲染失败`, error);
        }
        return false;
      });

    return state.promise;
  }

  /** 滚动 / 缩放后维护分块补丁；返回该页当前是否在使用分块 */
  updateTiles(pageNumber, view) {
    const state = this.#states.get(pageNumber);
    if (!state) return false;
    state.view = view;
    if (view.pageType === 'blank') {
      this.#renderBlank(state, view);
      return false;
    }
    const plan = this.#plan(view, state);
    this.#syncTiles(state, view, plan);
    this.#syncAnnotationLayer(state, view);
    return plan.tiles;
  }

  /**
   * 缩放/滚动静置后的容错自检：只修复「确实不一致」的页面。
   * 正常渲染完成后的页面不会产生任何重建；发现旧朝向/旧规格在途任务、
   * 丢失/错位的分块或缺失底图时，立即取消旧任务并按当前 view 重来。
   * @returns {boolean} 是否发生了修复动作（viewer 会据此延迟复检）
   */
  validateAndRepair(pageNumber, view) {
    const state = this.#states.get(pageNumber);
    if (!state || !state.placeholder || !view) return false;
    if (view.pageType === 'blank') return false; // 空白页由 render/updateTiles 直接铺白底
    if (state.blank) return false;
    state.view = view;
    const plan = this.#plan(view, state);
    let repaired = false;

    // 只读墨迹层也一起校验（浏览模式下的历史笔迹分块）
    this.#syncAnnotationLayer(state, view);
    if (this.#annotator?.validateAndRepair?.(pageNumber, view)) repaired = true;

    // 1) 高清分块层
    if (plan.tiles) {
      if (!state.tiles) {
        const layer = this.#ensureTiles(state);
        if (layer) {
          layer.update(view);
          repaired = true;
        }
      } else if (!state.tiles.isHealthy(view)) {
        state.tiles.repair(view);
        repaired = true;
      }
    } else if (state.tiles) {
      // 分块计划已关闭：走正常冻结/撤除逻辑（底图未就绪时保留旧块过渡）
      this.#syncTiles(state, view, plan);
    }

    // 2) 底图 canvas 自身损坏/丢失：标记为未渲染，让下面的流程按当前 view 重画
    if (
      state.canvas &&
      (!state.canvas.isConnected ||
        Math.abs(state.canvas.width - state.pxWidth) > 1 ||
        Math.abs(state.canvas.height - state.pxHeight) > 1)
    ) {
      state.rendered = false;
      state.pxWidth = 0;
      state.pxHeight = 0;
      state.rotation = -1;
      repaired = true;
    }

    // 3) 整页底图
    const baseOk =
      state.rendered &&
      !!state.canvas &&
      state.canvas.isConnected &&
      state.rotation === view.rotation &&
      state.pxWidth === plan.pxWidth &&
      state.pxHeight === plan.pxHeight;
    if (!baseOk) {
      if (!state.promise) {
        repaired = true;
        void this.render(pageNumber, view);
      } else {
        const pending = state.pendingPlan;
        const pendingStale =
          !pending ||
          pending.pxWidth !== plan.pxWidth ||
          pending.pxHeight !== plan.pxHeight ||
          pending.rotation !== view.rotation;
        if (pendingStale) {
          // 在途任务不是为当前视图服务的（错过取消的竞态）：立即作废并重来
          state.renderToken += 1;
          state.promise = null;
          state.pendingPlan = null;
          this.#engine.cancelPage(pageNumber, 'canvas');
          repaired = true;
          void this.render(pageNumber, view);
        }
      }
    }
    return repaired;
  }

  /** 虚拟列表删除页：释放该页状态 */
  removePage(pageNumber) {
    if (this.#states.has(pageNumber)) {
      this.release(pageNumber);
      this.#states.delete(pageNumber);
    }
  }
  /** 虚拟列表插入页：页号整体后移，不重建 canvas 状态 */
  remapPageNumbers(mapper) {
    if (typeof mapper !== 'function') return;
    const nextStates = new Map();
    for (const [pageNumber, state] of this.#states) {
      const nextPageNumber = mapper(pageNumber);
      state.pageNumber = nextPageNumber;
      nextStates.set(nextPageNumber, state);
    }
    this.#states = nextStates;
  }
  /** 笔迹数据变化（导入/清空）后，同步已挂载页面的只读墨迹层 */
  refreshAnnotations() {
    for (const state of this.#states.values()) {
      if (state.view) this.#syncAnnotationLayer(state, state.view);
    }
  }

  clearTiles(pageNumber) {
    const state = this.#states.get(pageNumber);
    if (state) this.#destroyTiles(state);
  }

  /** 阶段八空白页：纯白底 + 只读批注层，不调用 PDF.js */
  #renderBlank(state, view) {
    if (state.promise) {
      state.renderToken += 1;
      state.promise = null;
      state.pendingPlan = null;
    }
    this.#engine.cancelPage(state.pageNumber);
    this.#destroyTiles(state);
    if (state.canvas) {
      freeCanvas(state.canvas);
      state.canvas = null;
    }
    state.blank = true;
    state.pendingPlan = null;
    state.view = view;
    state.rendered = true;
    state.rotation = view.rotation;
    state.pxWidth = view.width * (view.dpr || 1);
    state.pxHeight = view.height * (view.dpr || 1);
    state.placeholder?.classList.add('is-blank-page');
    state.placeholder?.classList.remove('is-annotate');
    this.#syncAnnotationLayer(state, view);
    // 空白页没有底图任务；不要回调 onPageReady，避免与 viewer.updateTiles 递归
  }

  /** 浏览模式的只读墨迹层：有笔迹才挂载，避免每页白建 canvas */
  #syncAnnotationLayer(state, view) {
    const annotator = this.#annotator;
    if (!annotator || !state.placeholder) return;
    const pageNumber = state.pageNumber;
    const wants = annotator.hasAnnotations(pageNumber - 1);
    if (!wants) {
      if (state.annotationLayer) {
        annotator.detachPage(pageNumber);
        state.annotationLayer.remove();
        state.annotationLayer = null;
      }
      return;
    }
    if (!state.annotationLayer) {
      const layer = document.createElement('div');
      layer.className = 'page-annotation-layer page-annotation-readonly';
      state.placeholder.appendChild(layer);
      state.annotationLayer = layer;
    }
    annotator.attachReadonlyPage(pageNumber, state.annotationLayer, view);
  }
  release(pageNumber) {
    const state = this.#states.get(pageNumber);
    if (!state) return;
    state.renderToken += 1;
    state.promise = null;
    state.pendingPlan = null;
    state.rendered = false;
    this.#engine.cancelPage(pageNumber);
    this.#destroyTiles(state);
    if (state.annotationLayer) {
      this.#annotator?.detachPage(pageNumber);
      state.annotationLayer.remove();
      state.annotationLayer = null;
    }
    state.blank = false;
    state.placeholder?.classList.remove('is-blank-page');
    if (state.canvas) {
      freeCanvas(state.canvas);
      state.canvas = null;
    }
  }

  /** 取消所有整页渲染（位图保留用于缩放过渡；分块有自己的取消标记，不动） */
  cancelPending() {
    for (const state of this.#states.values()) {
      if (!state.promise) continue;
      state.renderToken += 1;
      state.promise = null;
      state.pendingPlan = null;
    }
    this.#engine.cancelAll(['canvas']);
  }

  /**
   * 释放全部位图，但保留占位块挂载状态。
   * 用于「旋转页面」：占位块方向变了，位图/分块作废需要按新方向重画。
   */
  invalidate() {
    this.#engine.cancelAll();
    for (const state of this.#states.values()) {
      state.renderToken += 1;
      state.promise = null;
      state.pendingPlan = null;
      state.rendered = false;
      state.rotation = -1;
      state.pxWidth = 0;
      state.pxHeight = 0;
      this.#destroyTiles(state);
      if (state.annotationLayer) {
        this.#annotator?.detachPage(state.pageNumber);
        state.annotationLayer.remove();
        state.annotationLayer = null;
      }
      state.blank = false;
      state.placeholder?.classList.remove('is-blank-page');
      if (state.canvas) freeCanvas(state.canvas);
      state.canvas = null;
    }
  }

  /** 释放全部资源与状态（切换模式 / 关闭文档时调用） */
  reset() {
    this.invalidate();
    this.#states.clear();
  }

  /** 调试用：当前持有的 canvas / 分块数量 */
  stats() {
    let canvases = 0;
    let pending = 0;
    let tiles = 0;
    let legacyTiles = 0;
    for (const state of this.#states.values()) {
      if (state.canvas) canvases += 1;
      if (state.promise) pending += 1;
      const tileStats = state.tiles?.stats();
      if (tileStats) {
        tiles += tileStats.tiles;
        legacyTiles += tileStats.legacyTiles;
      }
    }
    return { mode: this.mode, pages: this.#states.size, canvases, pending, tiles, legacyTiles };
  }

  /* ---------------- 内部 ---------------- */

  #slot(pageNumber) {
    let state = this.#states.get(pageNumber);
    if (!state) {
      state = {
        pageNumber,
        placeholder: null,
        canvas: null,
        rotation: -1,
        pxWidth: 0,
        pxHeight: 0,
        rendered: false,
        blank: false,
        annotationLayer: null,
        view: null,
        promise: null,
        renderToken: 0,
        pendingPlan: null,
        tilesActive: false,
        tilesFrozen: false,
        tiles: null,
      };
      this.#states.set(pageNumber, state);
    }
    return state;
  }

  /**
   * 规划这一页的「基底像素密度」与「是否需要分块补丁」。
   *
   * - 低倍率：基底 canvas 按 DPR 渲染，整页就是清晰的最终画面；
   * - 高倍率：整页需要的像素超过 canvas 上限，只能降采样 → 基底退化成“底图”
   *   （固定为 BACKDROP_MAX_PIXELS 像素，且与缩放倍率无关），由分块补丁负责清晰度。
   *   这样在分块区间里连续缩放时整页位图不需要重绘，缩放更顺。
   */
  #plan(view, state) {
    const pageArea = Math.max(1, view.width * view.height);
    const dpr = Math.max(1, view.dpr || 1);
    let ratio = Math.min(dpr, MAX_BASE_DPR);
    if (pageArea * ratio * ratio > PAGE_CANVAS_MAX_PIXELS) {
      ratio = Math.sqrt(PAGE_CANVAS_MAX_PIXELS / pageArea);
    }
    const longest = Math.max(view.width, view.height);
    if (longest * ratio > CANVAS_MAX_DIMENSION) {
      ratio = CANVAS_MAX_DIMENSION / longest;
    }
    ratio = Math.max(ratio, 0.05);

    const relative = ratio / dpr;
    const tiles = state.tilesActive ? relative < TILE_EXIT_RATIO : relative < TILE_ENTER_RATIO;

    let baseRatio = ratio;
    if (tiles) {
      // 底图只当垫底：固定像素预算（与缩放无关，缩放时不必重绘）
      baseRatio = Math.min(ratio, Math.sqrt(BACKDROP_MAX_PIXELS / pageArea));
    }
    return {
      dpr,
      tiles,
      ratio: baseRatio,
      pxWidth: Math.max(1, Math.round(view.width * baseRatio)),
      pxHeight: Math.max(1, Math.round(view.height * baseRatio)),
    };
  }

  #syncTiles(state, view, plan) {
    state.tilesActive = plan.tiles;
    if (!plan.tiles) {
      if (!state.tiles) return;
      // 基底已经够清晰：分块直接撤；否则先冻结旧块顶住，等整页位图重绘完再撤，
      // 避免“关掉分块 → 整页位图重绘完成”之间出现几百毫秒的模糊闪烁。
      if (state.tilesFrozen) {
        // 冻结过渡层在继续缩放时必须跟随当前 view 重新缩放，否则旧分块错位；
        // 底图若已与目标一致（不再重绘）则直接撤掉，避免永久残留。
        const layerScale = state.tiles.scale || view.scale;
        if (layerScale > 0) state.tiles.rescaleLegacy(view.scale / layerScale);
        if (this.#isBaseFresh(state, view, plan)) this.#destroyTiles(state);
        return;
      }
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

  /** 整页基底位图是否已经是当前视图需要的清晰度（±1px 抗取整误差） */
  #isBaseFresh(state, view, plan) {
    if (!state.canvas || !state.rendered || state.rotation !== view.rotation) return false;
    return (
      Math.abs(state.pxWidth - plan.pxWidth) <= 1 &&
      Math.abs(state.pxHeight - plan.pxHeight) <= 1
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
}
