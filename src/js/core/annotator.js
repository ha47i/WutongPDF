/**
 * annotator.js —— 批注模式的笔迹内核（阶段五/六：全量工具 + 对象橡皮擦 + 撤销重做）。
 *
 * 【墨迹层（每页独立：固定网格分块的历史层 + 按需的实时层）】
 *   <div class="page-annotation-layer">
 *     <div class="annotation-surface annotation-active"> ← 透明指针接收层（始终存在，无像素开销）
 *     <canvas class="annotation-history">     ← 历史笔迹：按 512 CSS px 网格分块，仅视口附近存在
 *     <canvas class="annotation-highlighter"> ← 荧光笔层（按需在普通笔迹上/下）
 *     <canvas class="annotation-active">      ← 实时绘制层（落笔时创建，抬笔即释放）
 *   </div>
 *
 *   为什么历史笔迹不画在一张「整页」或「视口」大画布上：
 *   整页画布在 600% 缩放时一张就是 4763×6735 CSS（×DPR 70M+ 像素），要么爆内存、
 *   要么被迫降采样导致笔迹发糊；而「视口大画布」在滚动时要么跟不上（笔记不显示），
 *   要么每帧搬窗/重绘整张 → 高 DPR 大画布反复上传纹理，掉帧。
 *   这里把历史笔迹按 512 CSS px 的固定网格切块：
 *     - 只为当前 visibleRect 附近的块创建 canvas（滚动只新增新露出的块，旧块复用）；
 *     - 每块 backing = 块 CSS 尺寸 × 完整 DPR；单块很小，绘制/上传成本远小于整屏；
 *     - 缩放/旋转后整批重建一次（块内容只依赖 scale/rotation，与滚动位置无关）；
 *     - 实时绘制层仍是「视口 + 余量」的取景画布，只在落笔那一小段时间存在。
 *   笔迹始终存 PDF 原生坐标，canvas 只是渲染载体。
 *
 * 【坐标系统（最高优先级）】
 *   clientX/Y → 页面 CSS 坐标（画布 rect + 区域偏移）→ viewport.convertToPdfPoint() → 存储；
 *   渲染时 viewport.convertToViewportPoint() → 页面 CSS 坐标 → 通过画布变换落到画布上。
 *
 * 【局部重绘】
 *   每条笔画有 PDF 包围盒；页面维护 CSS 空间的 AABB 网格索引。
 *   删除/撤销/重做只重画与脏矩形相交的块（块内按顺序重画全部相交笔画）；
 *   橡皮擦 ID 画布同样局部更新。
 *
 * 【撤销 / 重做】
 *   命令模式见 annotate-history.js：只存对象引用 + 原下标，绝不深拷贝数组。
 */

import {
  CSS_UNITS,
  ERASER_MODES,
  MULTI_TOUCH_MODES,
  SELECTION_MODES,
  mergeLimits,
  STROKE_MODES,
  STROKE_STYLES,
  TOOL_DEFAULTS,
  TOOLS,
  bboxUnionInto,
  computeStrokeBBox,
  createInkStroke,
  createStrokeId,
  drawInkStroke,
  drawArrowHead,
  strokeScreenWidth,
  strokeHitDistance,
  strokeDashPattern,
} from './annotate-tools.js';
import { splitStrokeByAreaRects } from './annotate-area-eraser.js';
import { PageEraserMap } from './annotate-eraser.js';
import {
  AddStrokeCommand,
  AddStrokesCommand,
  AddImagesCommand,
  CompositeCommand,
  CommandManager,
  EraseStrokesCommand,
  ModifyImagesCommand,
  ModifyStrokesCommand,
  RemoveImagesCommand,
} from './annotate-history.js';
import {
  AnnotateSelection,
  applyStrokeSnapshot,
} from './annotate-selection.js';
import {
  IMAGE_ID_PREFIX,
  IMAGE_CONTENT_FIELDS,
  IMAGE_SNAPSHOT_FIELDS,
  IMAGE_SOURCE_TYPES,
  applyAltTextHook,
  applyImageSnapshot,
  captureImageSnapshot,
  createImageAnnotation,
  deserializeAnnotations,
  imageAnnotationCssFrame,
  imageFrameHitsCircle,
  imageRectForReplacement,
  base64ToBytes,
  normalizeDegrees,
  serializeAnnotations,
} from './image-annotation.js';

const STREAMLINE = 0.65; // 输入流线化系数
const MAX_ANNOTATION_CANVAS_PIXELS = 16_000_000; // 保持完整 DPR，笔迹不能为了性能被降采样变糊
// 4K 全屏高倍率下，DPR 3 的墨迹画布填充成本过高；2 已足够清晰，书写更跟手; 后期：还是3更加合适;
const MAX_ANNOTATION_DPR = 3;
const MIN_POINT_STEP = 1e-4; // PDF 坐标去重阈值
const GRID_CELL_CSS = 160; // AABB 索引网格边长（页面 CSS 像素）
// 取景余量收小：画布面积更小、每帧合成更轻，高分辨率屏幕上书写更稳
const REGION_MARGIN = 0.35;
const REGION_KEEP = 0.2;
// 历史笔迹按 512 CSS px 的固定网格分块绘制（与视口解耦）：
// 滚动时只新增新露出的块，已画好的块原样复用、不重传整张巨型画布。
const HISTORY_TILE_CSS = 512;
// 统一层级的渲染槽位：每个“图片带”预留 256 个 z-index，带内笔迹按连续类型拆成子画布
// （run）；笔迹子层 z = band*256 + 1 + run，图片 z = (rank+1)*256 - 1。
// 这样普通笔迹与荧光笔可以任意交错，同时荧光笔子画布可单独启用 CSS multiply。
const HISTORY_Z_STRIDE = 256;
const HISTORY_Z_STROKE_OFFSET = 1;
// 少量笔迹的撤销/重做（如单笔新增、擦掉几笔）立即局部重画，保证点击当帧就能看到，
// 不等异步分块；批量清空等大操作仍走切片重绘，避免长时间占用主线程。
const IMMEDIATE_REDRAW_STROKES = 12;
// 历史分块按帧切片绘制：每帧最多占用约 6ms 主线程，其余时间留给滚动/缩放/书写。
// 大历史（几千条笔迹）下整块同步重画会直接卡住手势；切片后视觉上只是分一两帧补齐。
const INK_PAINT_FRAME_BUDGET_MS = 6;

/**
 * 所有墨迹页共享的切片绘制调度器。
 * 用 rAF 而不是 setTimeout：绘制发生在帧开始，浏览器能把结果和同一帧的滚动合成在一起；
 * 每帧总预算固定，多个可见页也不会重复占用整帧。
 */
const inkPaintQueue = new Set();
let inkPaintRaf = 0;
function scheduleInkPaint(page) {
  if (!page || typeof requestAnimationFrame !== 'function') return;
  inkPaintQueue.add(page);
  if (inkPaintRaf) return;
  inkPaintRaf = requestAnimationFrame(() => {
    inkPaintRaf = 0;
    const deadline = performance.now() + INK_PAINT_FRAME_BUDGET_MS;
    for (const item of [...inkPaintQueue]) {
      inkPaintQueue.delete(item);
      let more = false;
      try {
        more = item.paintSlice(deadline);
      } catch (error) {
        console.error('[annotate] 历史笔迹分块绘制失败', error);
      }
      if (more) inkPaintQueue.add(item);
      if (performance.now() >= deadline) break;
    }
    if (inkPaintQueue.size) {
      const next = inkPaintQueue.values().next().value;
      inkPaintQueue.delete(next);
      inkPaintQueue.add(next);
      scheduleInkPaint(next);
    }
  });
}

const clamp = (value, min, max) => Math.min(Math.max(value, min), max);

function regionsEqual(a, b, epsilon = 1) {
  return (
    !!a &&
    !!b &&
    Math.abs(a.x - b.x) <= epsilon &&
    Math.abs(a.y - b.y) <= epsilon &&
    Math.abs(a.width - b.width) <= epsilon &&
    Math.abs(a.height - b.height) <= epsilon
  );
}

function regionContains(outer, inner, epsilon = 1) {
  return (
    !!outer &&
    !!inner &&
    inner.x >= outer.x - epsilon &&
    inner.y >= outer.y - epsilon &&
    inner.x + inner.width <= outer.x + outer.width + epsilon &&
    inner.y + inner.height <= outer.y + outer.height + epsilon
  );
}

function intersectRect(a, b) {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  if (right <= x || bottom <= y) return null;
  return { x, y, width: right - x, height: bottom - y };
}

/**
 * 单页墨迹层：固定网格分块的历史笔迹 + 实时取景画布 + PDF↔CSS 坐标转换 + AABB 网格 + 橡皮擦 ID 画布。
 * 由 Annotator 创建和销毁，外部不要直接实例化。
 */
class AnnotationPage {
  #annotator;
  #pageNumber;
  #pageIndex;
  #container;
  /** 透明指针接收层（始终存在，不占显存；真正的墨迹画布按需创建） */
  #surface = null;
  /** 图片批注 DOM 层：位于笔迹分块之上、透明指针层之下，不修改 pdf.js 的底图画布 */
  #imageLayer = null;
  #imageEls = new Map();
  #imageTops = new Map();
  #imageZs = null;
  #activeCanvas = null;
  #activeCtx = null;
  #handlers;
  /** 是否可交互（浏览模式的只读批注叠加层 = false） */
  #interactive = true;

  #destroyed = false;
  #viewport = null;
  #viewportToken = 0;
  #signature = '';
  #cssWidth = 0;
  #cssHeight = 0;

  /** 取景区域（页面 CSS 坐标）{x,y,width,height} */
  #region = null;
  #regionScaleX = 1;
  #regionScaleY = 1;

  /**
   * 历史笔迹分块：key(`col:row`) -> {
   *   key, col, row, rect:{x,y,width,height},
   *   layers: Map<'pen'|'below'|'above',{canvas,ctx}>
   * }
   * 只有当前视口附近需要的块才存在；滚动/惯性时逐块补画，块内内容一旦画好就不再重画。
   */
  #tiles = new Map();
  /** 当前还有待切片绘制的分块集合（每个 tile 上带 paint 进度） */
  #paintQueue = new Set();
  /** 当前分块使用的设备像素比例（= canvas 像素 / CSS 像素） */
  #tileDpr = 0;
  /** 最近一次 setView 的 view（viewport 异步就绪后据此重建分块） */
  #lastView = null;

  /**
   * 历史笔画的 Path2D 缓存：同一缩放/旋转下，滚动搬动取景区域时只换画布位置，
   * 不用把几百条笔画重新走一遍流线化 + 二次曲线路径构建。
   * 主要耗时在 JS 的路径构建（每次几千次 quadraticCurveTo），真正 rasterize 的是 stroke(path)。
   */
  #historyPathCache = new Map();

  /** 实时绘制层：主层 + 多笔同画时按需创建的附加层（每层一个独立绘制状态） */
  #primaryActive = null;
  #extraActive = new Set();
  /** 滚动/缩放改了取景区域但主层空闲：延迟到下一次落笔再改尺寸，避免滚动中反复重建 backing store */
  #activeGeometryDirty = false;

  /** CSS 空间 AABB 网格：cellKey -> Set<strokeId> */
  #grid = new Map();
  /** strokeId -> { stroke, box(CSS) } */
  #indexed = new Map();
  /** strokeId -> 绘制顺序（页面数组下标） */
  #order = new Map();
  /** 删除/撤销后顺序表延迟重建：擦除拖动时每命中一笔都 O(N) 重扫整页会很卡 */
  #orderDirty = false;
  /** @type {PageEraserMap|null} */
  #eraserMap = null;

  constructor(annotator, pageNumber, container, { interactive = true } = {}) {
    this.#annotator = annotator;
    this.#pageNumber = pageNumber;
    this.#pageIndex = pageNumber - 1;
    this.#container = container;
    this.#interactive = !!interactive;

    // 图片批注用 DOM <img> 复用页面叠加层；笔迹仍使用分块 canvas。
    this.#imageLayer = document.createElement('div');
    this.#imageLayer.className = 'annotation-images';
    this.#imageLayer.setAttribute('aria-hidden', 'false');
    // 只放一个透明的指针接收层：没有画布 → 不分配显存、不参与合成。
    // 有历史笔迹时才创建历史画布；落笔时才创建实时画布（见 acquireActiveEntry）。
    this.#surface = document.createElement('div');
    this.#surface.className = 'annotation-surface annotation-active';
    this.#surface.style.position = 'absolute';
    this.#surface.style.inset = '0';
    container.replaceChildren(this.#imageLayer, this.#surface);
    if (this.#annotator.getImages(this.#pageIndex).length) this.syncImages();

    this.#handlers = {
      pointerdown: (event) => annotator.handlePointerDown(this, event),
      pointermove: (event) => annotator.handlePointerMove(this, event),
      pointerup: (event) => annotator.handlePointerUp(this, event),
      pointercancel: (event) => annotator.handlePointerCancel(this, event),
      lostpointercapture: (event) => annotator.handlePointerCancel(this, event),
    };
    if (!this.#interactive) {
      container.classList.add('page-annotation-readonly');
      this.#surface.style.pointerEvents = 'none';
      return;
    }
    for (const [type, handler] of Object.entries(this.#handlers)) {
      this.#surface.addEventListener(type, handler, { passive: false });
    }
  }

  #createCanvas(className) {
    const canvas = document.createElement('canvas');
    canvas.className = className;
    canvas.style.position = 'absolute';
    canvas.style.display = 'block';
    return canvas;
  }

  /* ---------------- 只读属性 ---------------- */

  get pageNumber() {
    return this.#pageNumber;
  }

  get pageIndex() {
    return this.#pageIndex;
  }

  /** 虚拟列表插入页时原地改页号（不销毁/重建画布，保证大量页时插入不卡） */
  remapPageNumber(pageNumber) {
    this.#pageNumber = pageNumber;
    this.#pageIndex = pageNumber - 1;
  }

  get container() {
    return this.#container;
  }

  get historyCanvas() {
    for (const tile of this.#tiles.values()) {
      const layer = tile.layers.values().next().value || null;
      if (layer) return layer.canvas;
    }
    return null;
  }

  get activeCanvas() {
    return this.#activeCanvas;
  }

  /** 透明指针接收层：渲染器/标注逻辑用它做命中与坐标换算 */
  get surface() {
    return this.#surface;
  }

  get cssWidth() {
    return this.#cssWidth;
  }

  get cssHeight() {
    return this.#cssHeight;
  }

  get viewport() {
    return this.#viewport;
  }

  get region() {
    return this.#region;
  }

  /** 100% 缩放下的倍数（screenCss = pdfCss × zoom） */
  get zoom() {
    return this.#viewport ? this.#viewport.scale / CSS_UNITS : 1;
  }

  get ready() {
    return !this.#destroyed && !!this.#viewport && !!this.#region;
  }

  get strokes() {
    return this.#annotator.getStrokes(this.#pageIndex);
  }

  get images() {
    return this.#annotator.getImages(this.#pageIndex);
  }

  /* ---------------- 图片批注：DOM 层与实时预览 ---------------- */

  /**
   * 把当前页的图片批注同步到页面叠加层。
   * 仅创建/复用一个绝对定位的 <img>；位置、尺寸、旋转、透明度、zIndex 都来自数据模型，
   * 因此缩放、滚动、翻页、页面旋转后只要重新 layout 就不会漂移。
   */
  syncImages() {
    if (!this.#imageLayer) return;
    this.#imageZs = null;
    const images = this.#annotator.getImages(this.#pageIndex);
    const alive = new Set(images.map((image) => image.id));
    for (const [id, el] of [...this.#imageEls]) {
      if (alive.has(id)) continue;
      this.#revokeImageElement(el);
      el.remove();
      this.#imageEls.delete(id);
    }
    const rankById = new Map(
      images
        .map((image, index) => ({
          image,
          index,
          z: this.#annotator.imageZIndex(image),
        }))
        .sort((a, b) => a.z - b.z || a.index - b.index)
        .map((item, rank) => [item.image.id, rank])
    );
    for (const image of images) {
      let el = this.#imageEls.get(image.id);
      if (!el) {
        el = document.createElement('img');
        el.className = 'annotation-image';
        el.draggable = false;
        el.decoding = 'async';
        el.style.position = 'absolute';
        el.style.display = 'block';
        el.style.pointerEvents = 'none';
        el.style.userSelect = 'none';
        el.style.transformOrigin = '50% 50%';
        el.dataset.imageId = image.id;
        this.#imageLayer.appendChild(el);
        this.#imageEls.set(image.id, el);
      }
      const base64 = image.imageData?.base64 || '';
      const mimeType = image.imageData?.mimeType || 'image/png';
      const sameImageData =
        el.__imageDataRef === image.imageData ||
        (el.__imageBase64 === base64 && el.__imageMimeType === mimeType);
      if (!sameImageData) {
        // 大图不要长期用多 MB 的 data URL 作为 <img src>：data URL 每次更新/加载都会
        // 重新解析整段 base64，插入大批图片后批注模式会明显发卡。运行时改用 Blob URL，
        // 持久化仍保留 base64，导出/再次打开完全不受影响。
        if (el.__imageObjectUrl) URL.revokeObjectURL(el.__imageObjectUrl);
        const bytes = base64ToBytes(base64);
        el.__imageObjectUrl = URL.createObjectURL(new Blob([bytes], { type: mimeType }));
        el.__imageDataRef = image.imageData;
        el.__imageBase64 = base64;
        el.__imageMimeType = mimeType;
        el.src = el.__imageObjectUrl;
      }
      const alt = image.altText || '';
      if (el.alt !== alt) el.alt = alt;
      el.title = alt;
      el.style.opacity = String(Number.isFinite(Number(image.opacity)) ? Number(image.opacity) : 1);
      // 第 rank 张图片放在第 rank 带笔迹之上、下一带之下。
      el.style.zIndex = String(
        ((rankById.get(image.id) ?? 0) + 1) * HISTORY_Z_STRIDE - 1
      );
      el.classList.toggle('is-selected', this.#annotator.isImageSelected?.(image.id) === true);
      // 批注页刚创建时 viewport 还在异步获取；此时先挂好 <img>，
      // setView 完成后再排版，避免在无 viewport 时调用坐标换算。
      if (this.#viewport) {
        this.#applyImageElementFrame(el, imageAnnotationCssFrame(image, this), image);
      }
    }
  }

  #revokeImageElement(el) {
    if (!el) return;
    if (el.__imageObjectUrl) {
      URL.revokeObjectURL(el.__imageObjectUrl);
      el.__imageObjectUrl = null;
    }
    el.__imageDataRef = null;
    el.__imageBase64 = null;
    el.__imageMimeType = null;
  }

  #layoutImages() {
    if (!this.#viewport) return;
    for (const image of this.#annotator.getImages(this.#pageIndex)) {
      const el = this.#imageEls.get(image.id);
      if (!el) continue;
      this.#applyImageElementFrame(el, imageAnnotationCssFrame(image, this), image);
    }
  }

  #applyImageElementFrame(el, frame, image) {
    el.style.left = `${frame.cx - frame.width / 2}px`;
    el.style.top = `${frame.cy - frame.height / 2}px`;
    el.style.width = `${Math.max(1, frame.width)}px`;
    el.style.height = `${Math.max(1, frame.height)}px`;
    const flip = `${image.flipX ? ' scaleX(-1)' : ''}${image.flipY ? ' scaleY(-1)' : ''}`;
    el.style.transform = `rotate(${frame.rotation || 0}rad)${flip}`;
  }

  /** 选区拖动/缩放/旋转预览：只改 DOM，不写数据，松手提交后 syncImages 恢复真实数据。 */
  previewImageFrame(image, frame) {
    const el = this.#imageEls.get(image.id);
    if (el) this.#applyImageElementFrame(el, frame, image);
  }

  previewImageOpacity(image, opacity) {
    const el = this.#imageEls.get(image.id);
    if (el) el.style.opacity = String(Number(opacity));
  }

  previewImageAltText(image, altText) {
    const el = this.#imageEls.get(image.id);
    if (el) el.alt = String(altText || '');
  }

  /* ---------------- 视图 / 取景区域 ---------------- */

  setView(view) {
    if (this.#destroyed || !view) return;
    this.#cssWidth = Math.max(1, view.width);
    this.#cssHeight = Math.max(1, view.height);
    this.#lastView = view;

    const signature = `${view.scale}|${view.rotation}|${view.width}|${view.height}`;
    if (signature === this.#signature) {
      // 同一缩放/旋转下只是滚动或视口变化：即使 viewport 还在异步获取中，
      // 也绝不要重新发起请求。否则连续滚动每一帧都 `++#viewportToken` 作废在途
      // 请求 → 永远等不到 viewport → 笔迹直到惯性停止才渲染。
      this.#maybeUpdateRegion(view, false);
      // 历史笔迹按固定网格分块：滚动只新增新露出的块，已画好的块原样复用。
      this.#syncHistoryTiles(view);
      this.#layoutImages();
      return;
    }

    this.#signature = signature;
    // 选区预览可能临时隐藏了笔画；视图重建索引前先取消预览并恢复原笔画。
    this.#annotator.handleSelectionBeforeViewChange?.(this.#pageIndex);
    this.#historyPathCache.clear();
    // 视图变了，正在画的笔画/擦除动作坐标已失效 → 收尾并整页重绘
    this.#annotator.finishActiveForLayer(this);

    const token = ++this.#viewportToken;
    this.#viewport = null;
    this.#region = null;
    // 旧倍率的分块不能复用（像素比例/页面尺寸都变了）
    this.#clearHistoryTiles();
    this.#maybeUpdateRegion(view, true);

    this.#annotator.engine
      .getPageViewport(this.#pageNumber, view.scale, view.rotation)
      .then((viewport) => {
        if (this.#destroyed || token !== this.#viewportToken) return;
        this.#viewport = viewport;
        this.#rebuildIndex();
        this.#syncHistoryTiles(this.#lastView ?? view);
        this.#eraserMap?.rebuild();
        this.syncImages();
        this.#annotator.handleSelectionViewChanged?.(this.#pageIndex);
      })
      .catch((error) => {
        console.error(`[annotate] 第 ${this.#pageNumber} 页 viewport 获取失败`, error);
        // 让下一次 setView 能重新尝试（正常流程里这里极少发生）
        if (token === this.#viewportToken) this.#signature = '';
      });
  }

  /**
   * 容错自检：历史墨迹分块的网格/几何/挂载是否与当前 view 一致。
   * 只在确实缺失或损坏时重建，正常缩放完成后不会产生额外重绘。
   * @returns {boolean} 是否执行了修复
   */
  validateAndRepair(view) {
    if (this.#destroyed || !view || !this.#container?.isConnected) return false;
    const signature = `${view.scale}|${view.rotation}|${view.width}|${view.height}`;
    if (signature !== this.#signature) {
      this.setView(view);
      return true;
    }
    // viewport 还在异步获取中：等它回来 .then 里会自行补分块，不算错误
    if (!this.#viewport) return false;

    const expectedDpr = clamp(window.devicePixelRatio || 1, 0.1, MAX_ANNOTATION_DPR);
    if (this.#tileDpr && Math.abs(expectedDpr - this.#tileDpr) > 1e-3) {
      this.#clearHistoryTiles();
      this.#tileDpr = expectedDpr;
      this.#syncHistoryTiles(view);
      return true;
    }

    const keysBefore = [...this.#tiles.keys()];
    // 网格范围/缺失块：与 #syncHistoryTiles 的增删结果对比，若实际发生变化才算修复
    this.#syncHistoryTiles(view);
    let changed =
      keysBefore.length !== this.#tiles.size ||
      keysBefore.some((key) => !this.#tiles.has(key));
    if (!changed) {
      for (const tile of this.#tiles.values()) {
        const rect = tile.rect;
        for (const layer of tile.layers.values()) {
          const canvas = layer.canvas;
          const pixelWidth = Math.max(1, Math.round(rect.width * this.#tileDpr));
          const pixelHeight = Math.max(1, Math.round(rect.height * this.#tileDpr));
          if (
            !canvas.isConnected ||
            canvas.width !== pixelWidth ||
            canvas.height !== pixelHeight ||
            Math.abs(parseFloat(canvas.style.left) - rect.x) > 0.01 ||
            Math.abs(parseFloat(canvas.style.top) - rect.y) > 0.01 ||
            Math.abs(parseFloat(canvas.style.width) - rect.width) > 0.01 ||
            Math.abs(parseFloat(canvas.style.height) - rect.height) > 0.01
          ) {
            changed = true;
            break;
          }
        }
        if (changed) break;
      }
    }
    if (changed) {
      // 分块几何损坏：按当前 view 整批重新生成（仅在异常时发生）
      this.#clearHistoryTiles();
      this.#syncHistoryTiles(view);
      return true;
    }
    return false;
  }

  /** 计算并应用取景区域；返回是否真的搬了画布 */
  #maybeUpdateRegion(view, force) {
    if (!this.#annotator.canChangeRegion(this)) return false;

    const cssWidth = this.#cssWidth;
    const cssHeight = this.#cssHeight;
    const viewportRect = view.viewportRect ?? view.visibleRect ?? null;
    const viewWidth = Math.max(1, view.viewportWidth || cssWidth);
    const viewHeight = Math.max(1, view.viewportHeight || cssHeight);

    // 取景矩形对齐到整数 CSS 像素：canvas 的 left/top/宽高都是整数，
    // Firefox 等浏览器合成时不需要处理小数尺寸的图层（掉帧的常见来源之一）。
    const clampRegion = (left, top, right, bottom) => {
      const x0 = Math.floor(clamp(left, 0, cssWidth));
      const y0 = Math.floor(clamp(top, 0, cssHeight));
      const x1 = Math.ceil(clamp(right, 0, cssWidth));
      const y1 = Math.ceil(clamp(bottom, 0, cssHeight));
      if (x1 - x0 < 1 || y1 - y0 < 1) return null;
      return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
    };

    let next;
    if (!viewportRect) {
      // 页面完全不在视口里：先在页面可见范围内取一小块占位（不浪费大画布）
      const fallback = this.#region ?? { x: 0, y: 0, width: cssWidth, height: cssHeight };
      next = clampRegion(fallback.x, fallback.y, fallback.x + fallback.width, fallback.y + fallback.height);
    } else {
      if (!force && this.#region) {
        const keep = clampRegion(
          viewportRect.x - viewWidth * REGION_KEEP,
          viewportRect.y - viewHeight * REGION_KEEP,
          viewportRect.x + viewportRect.width + viewWidth * REGION_KEEP,
          viewportRect.y + viewportRect.height + viewHeight * REGION_KEEP
        );
        if (keep && regionContains(this.#region, keep)) return false;
      }
      next = clampRegion(
        viewportRect.x - viewWidth * REGION_MARGIN,
        viewportRect.y - viewHeight * REGION_MARGIN,
        viewportRect.x + viewportRect.width + viewWidth * REGION_MARGIN,
        viewportRect.y + viewportRect.height + viewHeight * REGION_MARGIN
      );
    }
    const prev = this.#region;
    if (!next || regionsEqual(next, prev)) return false;

    // 取景区域现在只用于「实时绘制画布」的定位/换算；历史笔迹已经在固定网格
    // 分块里（见 #syncHistoryTiles），滚动/搬窗不需要重分配或重绘任何大画布。
    this.#region = next;
    this.#applyRegionGeometry();
    return true;
  }

  /**
   * 按取景区域重建「实时绘制画布」的尺寸与变换（backing = 区域 CSS × 有效 DPR）。
   * 历史笔迹不在这些画布上：它们由固定网格分块承载（见 #syncHistoryTiles），
   * 所以这里通常没有任何画布需要改尺寸（只有正在落笔时才有 active canvas）。
   */
  #applyRegionGeometry() {
    const region = this.#region;
    if (!region) return;
    const deviceDpr = window.devicePixelRatio || 1;
    const budgetDpr = Math.sqrt(MAX_ANNOTATION_CANVAS_PIXELS / (region.width * region.height));
    const dpr = clamp(Math.min(deviceDpr, MAX_ANNOTATION_DPR, budgetDpr), 0.1, MAX_ANNOTATION_DPR);
    const pixelWidth = Math.max(1, Math.round(region.width * dpr));
    const pixelHeight = Math.max(1, Math.round(region.height * dpr));
    this.#regionScaleX = pixelWidth / region.width;
    this.#regionScaleY = pixelHeight / region.height;

    // 主层在空闲时保留画布、不跟随滚动改尺寸：滚动/缩放期间反复重建几百万像素的
    // backing store 正是之前“写一笔就卡一下”的来源之一。下一次落笔前再统一对齐。
    let deferred = false;
    for (const entry of this.#activeEntries()) {
      if (!entry.owner) {
        deferred = true;
        continue;
      }
      this.#sizeCanvas(entry.canvas, entry.ctx, pixelWidth, pixelHeight);
      // canvas 改尺寸会清空内容，橡皮擦光标的脏矩形也一并失效
      entry.painted = false;
      entry.cursorRect = null;
      entry.strokeId = null;
      entry.drawnCount = 0;
      entry.dirty = null;
      entry.liveBox = null;
      if (entry.arrowCanvas && entry.arrowCtx) {
        this.#sizeCanvas(entry.arrowCanvas, entry.arrowCtx);
        this.#clearCanvas(entry.arrowCtx);
        entry.arrowRect = null;
      }
    }
    this.#activeGeometryDirty = deferred;
  }

  /** 所有实时绘制层（主层 + 多笔同画附加层） */
  #activeEntries() {
    const list = this.#primaryActive ? [this.#primaryActive] : [];
    for (const entry of this.#extraActive) list.push(entry);
    return list;
  }

  /**
   * 申请一张实时绘制层。
   * 单指/单笔用主层；多笔同画时第二条及以后的笔画各拿一张附加层，
   * 这样每条笔画都能复用「增量绘制 / 脏矩形」逻辑，互不干扰。
   */
  acquireActiveEntry() {
    if (!this.#primaryActive) this.#ensurePrimaryActive();
    if (this.#primaryActive && !this.#primaryActive.owner) {
      this.#primaryActive.owner = true;
      // 空闲期间滚动/缩放只更新了区域坐标，没有动 backing store；落笔这一刻才重新对齐。
      if (this.#activeGeometryDirty) this.#applyRegionGeometry();
      return this.#primaryActive;
    }
    const canvas = this.#createCanvas('annotation-active annotation-active-extra');
    canvas.style.pointerEvents = 'none'; // 附加层只负责显示，事件仍由主层接收
    canvas.style.zIndex = '10000000';
    this.#container.appendChild(canvas);
    const ctx = canvas.getContext('2d');
    const entry = {
      canvas,
      ctx,
      primary: false,
      owner: true,
      strokeId: null,
      drawnCount: 0,
      dirty: null,
      painted: false,
      liveBox: null,
      cursorRect: null,
      arrowCanvas: null,
      arrowCtx: null,
      arrowRect: null,
    };
    this.#sizeCanvas(canvas, ctx);
    this.#extraActive.add(entry);
    return entry;
  }

  /** 实时绘制画布也按需创建：没有落笔时页面里只有一张透明指针层 */
  #ensurePrimaryActive() {
    if (this.#primaryActive) return this.#primaryActive;
    const canvas = this.#createCanvas('annotation-active');
    canvas.style.pointerEvents = 'none'; // 事件由透明指针层接收
    canvas.style.zIndex = '10000000';
    this.#container.appendChild(canvas);
    const ctx = canvas.getContext('2d');
    const entry = {
      canvas,
      ctx,
      primary: true,
      owner: false,
      strokeId: null,
      drawnCount: 0,
      dirty: null,
      painted: false,
      liveBox: null,
      cursorRect: null,
      arrowCanvas: null,
      arrowCtx: null,
      arrowRect: null,
    };
    this.#activeCanvas = canvas;
    this.#activeCtx = ctx;
    this.#primaryActive = entry;
    this.#sizeCanvas(canvas, ctx);
    return entry;
  }

  /** 清掉某一实时层上已画的内容（只清脏矩形；没有脏矩形记录时才整块清） */
  #clearActiveEntryContent(entry) {
    if (!entry?.ctx || !this.#region) return;
    let cleared = false;
    if (entry.cursorRect) {
      entry.ctx.clearRect(
        entry.cursorRect.x,
        entry.cursorRect.y,
        entry.cursorRect.width,
        entry.cursorRect.height
      );
      cleared = true;
    }
    if (entry.dirty) {
      const clip = intersectRect(entry.dirty, this.#region);
      if (clip) {
        entry.ctx.clearRect(clip.x, clip.y, clip.width, clip.height);
        cleared = true;
      }
    }
    // 兜底：有内容但没记下脏矩形（异常中断等）时整块清一次，保证下一笔不叠到旧墨迹。
    if (entry.painted && !cleared) this.#clearCanvas(entry.ctx);
    entry.cursorRect = null;
    entry.dirty = null;
    entry.painted = false;
    entry.liveBox = null;
  }

  /**
   * 归还实时层：清掉这一笔画过的区域，但保留主层的 canvas 与 backing store 复用。
   * 之前每笔都 width=0 销毁、下一笔再新建几百万像素画布，快速连写时会造成明显的
   * 内存分配/合成抖动（低端设备上就是“笔不跟手”）。现在只做局部 clearRect。
   */
  releaseActiveEntry(entry) {
    if (!entry) return;
    this.#clearActiveEntryContent(entry);
    entry.owner = false;
    entry.strokeId = null;
    entry.drawnCount = 0;
    if (entry.canvas) {
      entry.canvas.style.mixBlendMode = '';
      entry.canvas.style.opacity = '';
    }
    this.#disposeArrowCanvas(entry);
    if (entry.primary) {
      // 保留主层（透明、无内容），下一笔直接复用，不再重新分配显存。
    } else {
      this.#extraActive.delete(entry);
      entry.canvas.remove();
    }
  }

  /** 给一张画布设置尺寸/位置/变换（页面 CSS 坐标 → 画布像素） */
  #sizeCanvas(canvas, ctx, pixelWidth = null, pixelHeight = null) {
    const region = this.#region;
    if (!region || !canvas) return;
    const width = pixelWidth ?? Math.max(1, Math.round(region.width * this.#regionScaleX));
    const height = pixelHeight ?? Math.max(1, Math.round(region.height * this.#regionScaleY));
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    canvas.style.left = `${region.x}px`;
    canvas.style.top = `${region.y}px`;
    canvas.style.width = `${region.width}px`;
    canvas.style.height = `${region.height}px`;
    // 页面 CSS 坐标 → 画布像素：先平移取景原点，再乘实际比例（取整后仍严格对齐）
    ctx.setTransform(
      this.#regionScaleX,
      0,
      0,
      this.#regionScaleY,
      -region.x * this.#regionScaleX,
      -region.y * this.#regionScaleY
    );
  }

  /**
   * 统一层级渲染：笔迹与图片共用 zIndex。返回“位于本笔迹下方的图片数量”作为 z 带：
   * 第 k 带画布 z-index = 2k，第 j 张图片 z-index = 2j+1，
   * 这样图片可以夹在任意笔迹带之间，且与 PDF Annots 的写入顺序严格一致。
   */
  #groupForStroke(stroke) {
    const z = this.#annotator.strokeZIndex(stroke);
    const values = this.#imageZValues();
    // 二分查找“严格小于 z 的图片数量”，图片本身按 z/数组顺序稳定排序。
    let low = 0;
    let high = values.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (values[mid] < z) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  #imageZValues() {
    if (this.#imageZs) return this.#imageZs;
    this.#imageZs = this.#annotator
      .getImages(this.#pageIndex)
      .map((image) => this.#annotator.imageZIndex(image))
      .sort((a, b) => a - b);
    return this.#imageZs;
  }

  /* ---------------- 历史笔迹：固定网格分块 ----------------
   *
   * 旧实现给每页一张「视口+余量」大的画布，滚动时要么不更新（笔记不显示），
   * 要么每帧搬窗/重绘（高 DPR 大画布每帧重传纹理 → 掉帧）。
   * 现在把整页按 512 CSS px 切成固定网格，只为视口附近的块建 canvas：
   *   - 滚动进入新区域时，只创建并绘制「新露出的块」；已画好的块原样复用；
   *   - 块的内容只依赖缩放（与滚动位置无关），所以缩放后整批重建一次即可；
   *   - 每块很小，单块绘制/上传远小于原来整屏画布，滚动帧里几乎没有重活。
   * 绘制仍走原来的 #drawHistoryStroke / Path2D 缓存（页面 CSS 绝对坐标），
   * 只需把每个块的 ctx 变换成「该块自己的设备像素」。
   */

  #tileKey(col, row) {
    return col + ':' + row;
  }

  #layerKey(band, run) {
    return `${Math.max(0, Number(band) || 0)}:${Math.max(0, Number(run) || 0)}`;
  }

  #strokeLayerKind(stroke) {
    return stroke.tool === 'highlighter' ? 'highlighter' : 'pen';
  }

  /**
   * 把一块内相交的笔迹按统一 z 顺序映射到画布子层：
   * 同一个图片带（band）内连续的同类型（普通笔/荧光笔）为一个 run。
   * 只在整块重建/局部重画计划时计算，局部重画会复用它以保证层 key 一致。
   */
  #tileItems(tile) {
    const strokes = this.orderedStrokesInCssRect(tile.rect);
    const lastKind = new Map();
    const runByBand = new Map();
    const items = [];
    for (const stroke of strokes) {
      const band = Math.max(0, this.#groupForStroke(stroke));
      const kind = this.#strokeLayerKind(stroke);
      let run = runByBand.get(band) ?? 0;
      if (lastKind.has(band) && lastKind.get(band) !== kind) run += 1;
      runByBand.set(band, run);
      lastKind.set(band, kind);
      items.push({
        band,
        run,
        kind,
        key: this.#layerKey(band, run),
        stroke,
      });
    }
    return items;
  }

  #rememberTileLayers(tile, items) {
    const next = new Map();
    for (const item of items) {
      next.set(item.stroke.id, {
        band: item.band,
        run: item.run,
        kind: item.kind,
        key: item.key,
      });
    }
    tile.strokeLayers = next;
  }

  /**
   * 取（必要时创建）一块的子画布。band：位于本层笔迹下方的图片数量；run：带内连续类型段。
   * 荧光笔子层使用 CSS mix-blend-mode: multiply，绘制时自身按 source-over + 每条透明度绘制，
   * 这样能像“画在图片/下层内容上”的荧光笔一样相乘，并且普通笔迹层保持正常覆盖。
   */
  #tileLayer(tile, band, run = 0, kind = 'pen') {
    const safeBand = Math.max(0, Number(band) || 0);
    const safeRun = Math.max(0, Number(run) || 0);
    const key = this.#layerKey(safeBand, safeRun);
    let layer = tile.layers.get(key);
    if (layer) return layer;
    const canvas = this.#createCanvas(
      kind === 'highlighter' ? 'annotation-history annotation-highlighter' : 'annotation-history'
    );
    canvas.style.zIndex = String(safeBand * HISTORY_Z_STRIDE + HISTORY_Z_STROKE_OFFSET + safeRun);
    if (kind === 'highlighter') canvas.style.mixBlendMode = 'multiply';
    const rect = tile.rect;
    const dpr = this.#tileDpr;
    const pixelWidth = Math.max(1, Math.round(rect.width * dpr));
    const pixelHeight = Math.max(1, Math.round(rect.height * dpr));
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
    canvas.style.left = rect.x + 'px';
    canvas.style.top = rect.y + 'px';
    canvas.style.width = rect.width + 'px';
    canvas.style.height = rect.height + 'px';
    this.#container.appendChild(canvas);
    const ctx = canvas.getContext('2d');
    // 页面 CSS 坐标 → 该块像素：只做平移 + 比例（严格贴合块边界）
    const sx = pixelWidth / rect.width;
    const sy = pixelHeight / rect.height;
    ctx.setTransform(sx, 0, 0, sy, -rect.x * sx, -rect.y * sy);
    layer = { canvas, ctx, band: safeBand, run: safeRun, kind, key };
    tile.layers.set(key, layer);
    return layer;
  }

  #topLayerForBand(tile, band) {
    let top = null;
    for (const layer of tile.layers.values()) {
      if (layer.band !== band) continue;
      if (!top || layer.run > top.run) top = layer;
    }
    return top;
  }

  #clearTileLayer(layer) {
    if (!layer?.canvas) return;
    const { canvas, ctx } = layer;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.restore();
  }

  /**
   * 把一块加入「切片绘制」队列：只置待画标记，不在当前调用栈里同步画完整块。
   * 这样滚动/缩放帧不会因为几百上千条历史笔迹一次重画而卡死。
   */
  #queueTilePaint(tile) {
    if (!tile || this.#destroyed) return;
    tile.paint = null;
    this.#paintQueue.add(tile);
    scheduleInkPaint(this);
  }

  /** 历史数据变化：把与矩形相交的当前分块标记为待重画（下一帧切片执行） */
  #invalidateTilesInRect(rect) {
    if (this.#destroyed || !this.#viewport || !this.#tiles.size) return;
    for (const tile of this.#tiles.values()) {
      const tr = tile.rect;
      if (
        rect.x > tr.x + tr.width ||
        rect.x + rect.width < tr.x ||
        rect.y > tr.y + tr.height ||
        rect.y + rect.height < tr.y
      ) {
        continue;
      }
      this.#queueTilePaint(tile);
    }
  }

  /**
   * 为一块建立重画计划：清空现有层，按页面顺序列出相交笔画。
   * 统一层级下 band 是“位于本笔迹下方的图片数量”（z 带）；带内再按连续类型拆成
   * 普通笔/荧光笔子画布，图片 DOM 的 z 由统一槽位公式插入带与带之间。
   */
  #beginTilePaint(tile) {
    const list = this.#tileItems(tile);
    this.#rememberTileLayers(tile, list);
    const keys = new Set(list.map((item) => item.key));
    for (const [key, layer] of [...tile.layers]) {
      if (keys.has(key)) {
        this.#clearTileLayer(layer);
        continue;
      }
      // 这个子层已经没有笔迹（撤销/擦除后）：连同画布一起释放
      layer.canvas.width = 0;
      layer.canvas.height = 0;
      layer.canvas.remove();
      tile.layers.delete(key);
    }
    tile.paint = { list, index: 0 };
  }

  /** 画一小片；返回 true 表示还有剩余。到 deadline 就主动让出主线程。 */
  #advanceTilePaint(tile, deadline) {
    if (this.#destroyed || !this.#viewport || this.#tiles.get(tile.key) !== tile) return false;
    if (!tile.paint) this.#beginTilePaint(tile);
    const plan = tile.paint;
    let drawn = 0;
    while (plan.index < plan.list.length) {
      const item = plan.list[plan.index];
      const layer = this.#tileLayer(tile, item.band, item.run, item.kind);
      this.#drawHistoryStroke(layer.ctx, item.stroke);
      plan.index += 1;
      drawn += 1;
      // 不必每条笔迹都读时钟：每几条检查一次，既准又省
      if (drawn >= 6 && performance.now() >= deadline) break;
    }
    if (plan.index >= plan.list.length) {
      tile.paint = null;
      return false;
    }
    return true;
  }

  /**
   * 切片绘制入口（由模块级 rAF 调度器调用）：每帧只占用很少预算。
   * 视口中心的块优先画；书写/擦除进行中时暂停，保证笔迹永远优先于历史重绘。
   */
  paintSlice(deadline) {
    if (this.#destroyed || !this.#paintQueue.size) return false;
    if (!this.#viewport) return true;
    if (this.#annotator.inkBusy) return true;
    const visible = this.#lastView?.visibleRect;
    const cx = visible ? visible.x + visible.width / 2 : 0;
    const cy = visible ? visible.y + visible.height / 2 : 0;
    while (this.#paintQueue.size) {
      let next = null;
      let best = Infinity;
      for (const tile of this.#paintQueue) {
        if (this.#tiles.get(tile.key) !== tile) {
          this.#paintQueue.delete(tile);
          continue;
        }
        const dx = tile.rect.x + tile.rect.width / 2 - cx;
        const dy = tile.rect.y + tile.rect.height / 2 - cy;
        const distance = dx * dx + dy * dy;
        if (distance < best) {
          best = distance;
          next = tile;
        }
      }
      if (!next) break;
      const more = this.#advanceTilePaint(next, deadline);
      if (!more) this.#paintQueue.delete(next);
      if (performance.now() >= deadline) break;
    }
    return this.#paintQueue.size > 0;
  }

  /**
   * 新笔迹提交：当前分块若已经画完，直接把自己追加画到对应层末尾（O(本笔迹)），
   * 绝不整块重画——否则每写一笔都要把块里几百条旧笔迹重画一遍，越写越卡。
   * 分块若还在排队/绘制中，则把新笔迹追加到它的重画计划末尾即可。
   */
  #appendStrokeToTiles(stroke, box) {
    if (this.#destroyed || !this.#viewport || !this.#tiles.size) return;
    const band = Math.max(0, this.#groupForStroke(stroke));
    const kind = this.#strokeLayerKind(stroke);
    const pushToPlan = (tile) => {
      if (!tile.paint) return;
      const list = tile.paint.list;
      let last = null;
      for (let i = list.length - 1; i >= 0; i -= 1) {
        if (list[i].band !== band) continue;
        last = list[i];
        break;
      }
      const run = last ? (last.kind === kind ? last.run : last.run + 1) : 0;
      const mapping = { band, run, kind, key: this.#layerKey(band, run) };
      list.push({
        ...mapping,
        stroke,
      });
      tile.strokeLayers.set(stroke.id, mapping);
    };
    for (const tile of this.#tiles.values()) {
      const tr = tile.rect;
      if (
        box.x > tr.x + tr.width ||
        box.x + box.width < tr.x ||
        box.y > tr.y + tr.height ||
        box.y + box.height < tr.y
      ) {
        continue;
      }
      if (this.#paintQueue.has(tile)) {
        // 尚未开始画（plan 为空）或正在分片画：新笔迹在页面数组末尾，
        // 追加到计划末尾即可保持正确叠放；若 plan 还没建立，重画时自然包含它。
        pushToPlan(tile);
        continue;
      }
      if (tile.paint) {
        // 理论上分片中的块也在队列里；保险处理
        pushToPlan(tile);
        continue;
      }
      // 已画完：新笔迹是整页最上层，直接追加到该带最后一个同类型子层末尾；
      // 若类型不同则新建一个 run（在带内 Z 槽位更高），无需重画旧笔迹。
      const top = this.#topLayerForBand(tile, band);
      const run = top && top.kind === kind ? top.run : top ? top.run + 1 : 0;
      const layer = top && top.kind === kind ? top : this.#tileLayer(tile, band, run, kind);
      tile.strokeLayers.set(stroke.id, {
        band,
        run,
        kind,
        key: this.#layerKey(band, run),
      });
      this.#drawHistoryStroke(layer.ctx, stroke);
    }
  }

  #disposeHistoryTile(tile) {
    this.#paintQueue.delete(tile);
    tile.paint = null;
    for (const layer of tile.layers.values()) {
      layer.canvas.width = 0;
      layer.canvas.height = 0;
      layer.canvas.remove();
    }
    tile.layers.clear();
  }

  #clearHistoryTiles() {
    this.#paintQueue.clear();
    for (const tile of this.#tiles.values()) this.#disposeHistoryTile(tile);
    this.#tiles.clear();
  }

  /** 按当前视口的 visibleRect 维护固定网格分块：只增删/绘制变化的块 */
  #syncHistoryTiles(view) {
    if (this.#destroyed || !this.#viewport || !view) return;
    const visible = view.visibleRect;
    if (!visible || this.#cssWidth <= 0 || this.#cssHeight <= 0) {
      if (this.#tiles.size) this.#clearHistoryTiles();
      return;
    }
    const dpr = clamp(window.devicePixelRatio || 1, 0.1, MAX_ANNOTATION_DPR);
    if (this.#tileDpr && Math.abs(dpr - this.#tileDpr) > 1e-3) this.#clearHistoryTiles();
    this.#tileDpr = dpr;

    const size = HISTORY_TILE_CSS;
    const cols = Math.max(1, Math.ceil(this.#cssWidth / size));
    const rows = Math.max(1, Math.ceil(this.#cssHeight / size));
    const col0 = clamp(Math.floor(visible.x / size), 0, cols - 1);
    const col1 = clamp(Math.ceil((visible.x + visible.width) / size) - 1, 0, cols - 1);
    const row0 = clamp(Math.floor(visible.y / size), 0, rows - 1);
    const row1 = clamp(Math.ceil((visible.y + visible.height) / size) - 1, 0, rows - 1);

    for (const [key, tile] of [...this.#tiles]) {
      if (tile.col < col0 || tile.col > col1 || tile.row < row0 || tile.row > row1) {
        this.#disposeHistoryTile(tile);
        this.#tiles.delete(key);
      }
    }
    for (let row = row0; row <= row1; row++) {
      for (let col = col0; col <= col1; col++) {
        const key = this.#tileKey(col, row);
        if (this.#tiles.has(key)) continue;
        const x = col * size;
        const y = row * size;
        const tile = {
          key,
          col,
          row,
          rect: {
            x,
            y,
            width: Math.min(size, this.#cssWidth - x),
            height: Math.min(size, this.#cssHeight - y),
      },
      layers: new Map(),
      // strokeId -> { band, run, kind, key }：局部重画沿用整块建立时的子层映射，
      // 删除笔迹时保留旧映射，撤销恢复可直接回到原层；整块重画时才重新计算。
      strokeLayers: new Map(),
    };
        this.#tiles.set(key, tile);
        this.#queueTilePaint(tile);
      }
    }
  }

  /** 重画所有当前存在的块（重置笔迹 / 结构变化后用的兜底全量刷新） */
  #repaintHistory() {
    if (this.#destroyed || !this.#viewport) return;
    for (const tile of this.#tiles.values()) this.#queueTilePaint(tile);
  }

  /* ---------------- 坐标转换 ---------------- */

  /** 事件坐标 → 页面 CSS 坐标（加回取景区域偏移） */
  clientToCss(clientX, clientY, rect) {
    const box = rect ?? this.#surface.getBoundingClientRect();
    // 指针层铺满整页（不随取景区域移动），所以直接用整页矩形换算即可。
    return [clientX - box.left, clientY - box.top];
  }

  /** 页面 CSS 坐标 → PDF 原生坐标 */
  cssToPdfPoint(cssX, cssY) {
    if (!this.#viewport) return null;
    const viewportX = (cssX * this.#viewport.width) / this.#cssWidth;
    const viewportY = (cssY * this.#viewport.height) / this.#cssHeight;
    return this.#viewport.convertToPdfPoint(viewportX, viewportY);
  }

  /** 事件坐标 → PDF 原生坐标（绘制入口用） */
  cssToPdf(clientX, clientY, rect) {
    if (!this.#viewport) return null;
    const [cssX, cssY] = this.clientToCss(clientX, clientY, rect);
    return this.cssToPdfPoint(cssX, cssY);
  }

  /** PDF 原生坐标 → 页面 CSS 坐标（绘制用） */
  toCss(pdfX, pdfY) {
    const viewport = this.#viewport;
    const [viewportX, viewportY] = viewport.convertToViewportPoint(pdfX, pdfY);
    return [(viewportX * this.#cssWidth) / viewport.width, (viewportY * this.#cssHeight) / viewport.height];
  }

  /** PDF 包围盒 → CSS 外接矩形（旋转页也正确），可选外扩 */
  pdfBoxToCssRect(pdfBox, pad = 0) {
    const corners = [
      this.toCss(pdfBox.minX, pdfBox.minY),
      this.toCss(pdfBox.minX, pdfBox.maxY),
      this.toCss(pdfBox.maxX, pdfBox.minY),
      this.toCss(pdfBox.maxX, pdfBox.maxY),
    ];
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const [x, y] of corners) {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
    return {
      x: minX - pad,
      y: minY - pad,
      width: maxX - minX + pad * 2,
      height: maxY - minY + pad * 2,
    };
  }

  /* ---------------- AABB 网格索引（CSS 空间） ---------------- */

  #cellKey(col, row) {
    return `${col}:${row}`;
  }

  #cssBoxOfStroke(stroke) {
    return this.pdfBoxToCssRect(computeStrokeBBox(stroke), 2);
  }

  #indexAdd(stroke) {
    if (!this.#viewport) return;
    const box = this.#cssBoxOfStroke(stroke);
    this.#indexed.set(stroke.id, { stroke, box });
    const c0 = Math.floor(box.x / GRID_CELL_CSS);
    const r0 = Math.floor(box.y / GRID_CELL_CSS);
    const c1 = Math.floor((box.x + box.width) / GRID_CELL_CSS);
    const r1 = Math.floor((box.y + box.height) / GRID_CELL_CSS);
    for (let col = c0; col <= c1; col++) {
      for (let row = r0; row <= r1; row++) {
        const key = this.#cellKey(col, row);
        let set = this.#grid.get(key);
        if (!set) {
          set = new Set();
          this.#grid.set(key, set);
        }
        set.add(stroke.id);
      }
    }
  }

  #indexRemove(stroke) {
    const info = this.#indexed.get(stroke.id);
    if (!info) return;
    this.#indexed.delete(stroke.id);
    this.#order.delete(stroke.id);
    const box = info.box;
    const c0 = Math.floor(box.x / GRID_CELL_CSS);
    const r0 = Math.floor(box.y / GRID_CELL_CSS);
    const c1 = Math.floor((box.x + box.width) / GRID_CELL_CSS);
    const r1 = Math.floor((box.y + box.height) / GRID_CELL_CSS);
    for (let col = c0; col <= c1; col++) {
      for (let row = r0; row <= r1; row++) {
        const key = this.#cellKey(col, row);
        const set = this.#grid.get(key);
        if (!set) continue;
        set.delete(stroke.id);
        if (set.size === 0) this.#grid.delete(key);
      }
    }
  }

  #rebuildIndex() {
    this.#grid.clear();
    this.#indexed.clear();
    this.#order.clear();
    this.#historyPathCache.clear();
    const strokes = this.strokes;
    const sorted = strokes
      .map((stroke, index) => ({ stroke, index, z: this.#annotator.strokeZIndex(stroke) }))
      .sort((a, b) => a.z - b.z || a.index - b.index);
    for (let i = 0; i < sorted.length; i++) {
      this.#order.set(sorted[i].stroke.id, i);
      this.#indexAdd(sorted[i].stroke);
    }
    this.#orderDirty = false;
  }

  /** 笔画数组顺序变了（增删/撤销）后同步绘制顺序 */
  #syncOrder() {
    this.#orderDirty = true;
  }

  /** 真正需要绘制顺序时才重建（同一帧内多次增删只重建一次） */
  #ensureOrder() {
    if (!this.#orderDirty) return;
    const strokes = this.strokes;
    this.#order.clear();
    const sorted = strokes
      .map((stroke, index) => ({ stroke, index, z: this.#annotator.strokeZIndex(stroke) }))
      .sort((a, b) => a.z - b.z || a.index - b.index);
    for (let i = 0; i < sorted.length; i += 1) this.#order.set(sorted[i].stroke.id, i);
    this.#orderDirty = false;
  }

  /** 与给定 CSS 矩形相交的笔画（AABB 粗筛） */
  strokesInCssRect(rect) {
    const result = new Set();
    if (!this.#viewport) return result;
    const c0 = Math.floor(rect.x / GRID_CELL_CSS);
    const r0 = Math.floor(rect.y / GRID_CELL_CSS);
    const c1 = Math.floor((rect.x + rect.width) / GRID_CELL_CSS);
    const r1 = Math.floor((rect.y + rect.height) / GRID_CELL_CSS);
    for (let col = c0; col <= c1; col++) {
      for (let row = r0; row <= r1; row++) {
        const set = this.#grid.get(this.#cellKey(col, row));
        if (!set) continue;
        for (const strokeId of set) {
          const info = this.#indexed.get(strokeId);
          if (!info) continue;
          const box = info.box;
          if (
            box.x <= rect.x + rect.width &&
            box.x + box.width >= rect.x &&
            box.y <= rect.y + rect.height &&
            box.y + box.height >= rect.y
          ) {
            result.add(info.stroke);
          }
        }
      }
    }
    return result;
  }

  /** 与矩形相交的笔画，按页面数组顺序返回（保证叠放次序正确） */
  orderedStrokesInCssRect(rect) {
    this.#ensureOrder();
    const strokes = [...this.strokesInCssRect(rect)];
    const order = this.#order;
    strokes.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    return strokes;
  }

  /**
   * 橡皮擦实时命中：用已有的 CSS 空间 AABB 网格做粗筛，再做精确的点到折线距离校验。
   * 之前首次擦除要先构建并绘制整页 ID 画布（1500 条笔迹时首击约 150ms+），
   * 现在完全复用历史索引，首击也能即时响应；网格粗筛 + 精确距离的命中结果与原来一致。
   */
  hitTestEraser(cssX, cssY, radiusCss) {
    if (this.#destroyed || !this.#viewport) return [];
    const radius = Math.max(1, Number(radiusCss) || 1);
    const candidates = this.strokesInCssRect({
      x: cssX - radius,
      y: cssY - radius,
      width: radius * 2,
      height: radius * 2,
    });
    if (!candidates.size) return [];
    const pdf = this.cssToPdfPoint(cssX, cssY);
    if (!pdf) return [];
    const radiusPdf = radius / Math.max(1e-6, this.#viewport.scale);
    const hits = [];
    for (const stroke of candidates) {
      const box = computeStrokeBBox(stroke);
      if (
        pdf[0] < box.minX - radiusPdf ||
        pdf[0] > box.maxX + radiusPdf ||
        pdf[1] < box.minY - radiusPdf ||
        pdf[1] > box.maxY + radiusPdf
      ) {
        continue;
      }
      const halfWidthPt = ((stroke.width || 1) / CSS_UNITS) / 2;
      if (strokeHitDistance(stroke, pdf[0], pdf[1]) <= radiusPdf + halfWidthPt) {
        hits.push(stroke);
      }
    }
    return hits;
  }

  /* ---------------- 绘制 ---------------- */

  #drawStroke(ctx, stroke) {
    if (!this.#viewport) return;
    drawInkStroke(ctx, stroke, {
      toCss: (x, y) => this.toCss(x, y),
      zoom: this.zoom,
      // 荧光笔由实时层画布的 CSS mix-blend-mode/opacity 统一合成，
      // 否则虚线等非增量样式的实时预览会在抬笔提交时跳变。
      plain: stroke.tool === 'highlighter',
    });
  }

  /** 为一条历史笔画构建（并缓存）按当前视口换算后的 Path2D：线体与箭头分别缓存 */
  #historyPaths(stroke) {
    let cached = this.#historyPathCache.get(stroke);
    if (cached) return cached;
    const points = stroke.points;
    if (!points || points.length < 2) return null;
    const raw = new Array(points.length);
    for (let i = 0; i < points.length; i++) raw[i] = this.toCss(points[i].x, points[i].y);
    const css = new Array(points.length);
    for (let i = 0; i < points.length; i++) css[i] = [raw[i][0], raw[i][1]];

    const line = new Path2D();
    line.moveTo(css[0][0], css[0][1]);
    if (stroke.mode !== 'line' && points.length > 2) {
      const lastIndex = points.length - 1;
      let prev = css[0];
      for (let i = 1; i < lastIndex; i++) {
        const cur = css[i];
        const next = css[i + 1];
        css[i] = [
          (prev[0] + cur[0] * 2 + next[0]) / 4,
          (prev[1] + cur[1] * 2 + next[1]) / 4,
        ];
        prev = cur;
      }
      for (let i = 1; i < lastIndex; i++) {
        const control = css[i];
        const next = css[i + 1];
        line.quadraticCurveTo(
          control[0],
          control[1],
          (control[0] + next[0]) / 2,
          (control[1] + next[1]) / 2
        );
      }
      line.lineTo(css[lastIndex][0], css[lastIndex][1]);
    } else {
      for (let i = 1; i < points.length; i++) line.lineTo(css[i][0], css[i][1]);
    }

    let arrow = null;
    if (stroke.isArrow) {
      const lineWidth = Math.max(0, strokeScreenWidth(stroke, this.zoom));
      const tip = raw[points.length - 1];
      const desired = Math.max(lineWidth * 3, 4);
      const lookback = desired / 0.8;
      let base = null;
      for (let i = points.length - 2; i >= 0; i--) {
        const candidate = raw[i];
        if (Math.hypot(tip[0] - candidate[0], tip[1] - candidate[1]) >= lookback) {
          base = candidate;
          break;
        }
      }
      if (!base) {
        const candidate = raw[0];
        if (Math.hypot(tip[0] - candidate[0], tip[1] - candidate[1]) > 0.5) base = candidate;
      }
      if (base) {
        const dx = tip[0] - base[0];
        const dy = tip[1] - base[1];
        const length = Math.hypot(dx, dy);
        if (length > 0.5) {
          const angle = Math.atan2(dy, dx);
          const back = angle + Math.PI;
          const size = Math.min(desired, length * 0.8);
          const spread = Math.PI / 6;
          const p1 = [tip[0] + Math.cos(back - spread) * size, tip[1] + Math.sin(back - spread) * size];
          const p2 = [tip[0] + Math.cos(back + spread) * size, tip[1] + Math.sin(back + spread) * size];
          arrow = new Path2D();
          arrow.moveTo(tip[0], tip[1]);
          arrow.lineTo(p1[0], p1[1]);
          arrow.moveTo(tip[0], tip[1]);
          arrow.lineTo(p2[0], p2[1]);
        }
      }
    }
    cached = { line, arrow };
    this.#historyPathCache.set(stroke, cached);
    return cached;
  }

  /** 历史层绘制：使用缓存的 Path2D，渲染结果与 drawInkStroke 保持一致 */
  #drawHistoryStroke(ctx, stroke) {
    if (!this.#viewport) return;
    const points = stroke.points;
    if (!points || points.length === 0) return;
    const lineWidth = Math.max(0, strokeScreenWidth(stroke, this.zoom));
    const isHighlighter = stroke.tool === 'highlighter';
    ctx.save();
    ctx.lineWidth = lineWidth;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.strokeStyle = stroke.color;
    ctx.fillStyle = stroke.color;
    if (isHighlighter) {
      // 荧光笔已经画在独立的子画布上，由画布 CSS mix-blend-mode: multiply 负责
      // 与下方图片/批注相乘；画布内部用正常叠加 + 每条笔迹自身透明度即可。
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = Math.min(1, Math.max(0.05, stroke.opacity ?? 0.4));
    }
    if (points.length === 1) {
      const [x, y] = this.toCss(points[0].x, points[0].y);
      ctx.beginPath();
      ctx.arc(x, y, Math.max(0.5, lineWidth / 2), 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      return;
    }
    const cached = this.#historyPaths(stroke);
    if (!cached) {
      ctx.restore();
      return;
    }
    ctx.setLineDash(strokeDashPattern(stroke, lineWidth) ?? []);
    ctx.stroke(cached.line);
    if (cached.arrow) {
      ctx.setLineDash([]);
      ctx.stroke(cached.arrow);
    }
    ctx.restore();
  }

  /** 实时层首帧预览：实心、不画箭头；不改变历史层的最终样式 */
  #drawStrokePreview(ctx, stroke) {
    if (!this.#viewport) return;
    drawInkStroke(ctx, stroke, {
      toCss: (x, y) => this.toCss(x, y),
      zoom: this.zoom,
      plain: true,
      noArrow: true,
    });
  }

  #disposeArrowCanvas(entry) {
    if (!entry?.arrowCanvas) return;
    entry.arrowCanvas.remove();
    entry.arrowCanvas = null;
    entry.arrowCtx = null;
    entry.arrowRect = null;
  }

  #ensureArrowCanvas(entry) {
    if (entry.arrowCanvas?.isConnected && entry.arrowCtx) return;
    const host = entry.canvas?.parentElement;
    if (!host) return;
    const canvas = document.createElement('canvas');
    canvas.className = 'annotation-active-arrow';
    canvas.style.zIndex = '10000001';
    canvas.style.pointerEvents = 'none';
    entry.arrowCanvas = canvas;
    entry.arrowCtx = canvas.getContext('2d');
    entry.arrowRect = null;
    host.appendChild(canvas);
    this.#sizeCanvas(canvas, entry.arrowCtx);
  }

  /**
   * 箭头的实时头部预览：单独一张透明画布，只画箭头并局部清除上一帧，
   * 这样线仍然走增量绘制，不需要每帧重画整条长路径。
   */
  #drawArrowPreview(entry, stroke) {
    if (stroke.tool !== 'pen' || !stroke.isArrow || !stroke.points || stroke.points.length < 2) {
      if (entry.arrowCtx && entry.arrowRect) {
        entry.arrowCtx.clearRect(
          entry.arrowRect.x,
          entry.arrowRect.y,
          entry.arrowRect.width,
          entry.arrowRect.height
        );
        entry.arrowRect = null;
      }
      return;
    }
    this.#ensureArrowCanvas(entry);
    if (!entry.arrowCtx) return;
    const ctx = entry.arrowCtx;
    if (entry.arrowRect) {
      ctx.clearRect(entry.arrowRect.x, entry.arrowRect.y, entry.arrowRect.width, entry.arrowRect.height);
    }
    const lineWidth = Math.max(0, strokeScreenWidth(stroke, this.zoom));
    ctx.save();
    ctx.strokeStyle = stroke.color;
    ctx.fillStyle = stroke.color;
    ctx.lineWidth = lineWidth;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    ctx.setLineDash([]);
    entry.arrowRect = drawArrowHead(ctx, stroke, {
      toCss: (x, y) => this.toCss(x, y),
      zoom: this.zoom,
      minWidth: 0,
    });
    ctx.restore();
  }

  /** 清空实时绘制画布（页面 CSS 坐标；历史笔迹在分块里，不用这个） */
  #clearCanvas(ctx) {
    const region = this.#region;
    if (!ctx || !region) return;
    ctx.clearRect(region.x, region.y, region.width, region.height);
  }

  /** 脏矩形重绘：把与矩形相交的分块标记为待重画（由切片调度器在后续帧完成） */
  #redrawCssRect(rect) {
    this.#invalidateTilesInRect(rect);
  }

  /** 按 PDF 包围盒做脏矩形重绘 */
  #redrawPdfRegion(pdfBox) {
    if (!this.#viewport || !pdfBox) return;
    this.#redrawCssRect(this.pdfBoxToCssRect(pdfBox, 0));
  }

  /** 新增一条（追加在末尾）：只把这一条追加到可见分块，不重画任何旧笔迹 */
  addStrokeRendering(stroke) {
    if (!this.#viewport) return;
    this.#indexAdd(stroke);
    // 追加在末尾：顺序号直接写最后即可，避免每次落笔都 O(N) 重扫整页笔画
    if (!this.#orderDirty) this.#order.set(stroke.id, this.strokes.length - 1);
    const info = this.#indexed.get(stroke.id);
    if (info) this.#appendStrokeToTiles(stroke, info.box);
    this.#eraserMap?.addStroke(stroke);
  }

  /**
   * 橡皮擦实时擦除：只同步重画被擦笔迹的包围盒范围（裁剪到分块内）。
   * 整块重画会把块里几百条旧笔迹一起重画，历史量大时卡；异步分块又会让笔迹
   * 慢半拍甚至分几帧才消失。这里按「被擦笔迹的包围盒」做局部清空 + 剩余笔迹重画，
   * 命中即消失，同时保留其他区域已画好的像素。
   */
  #redrawBoxesImmediately(boxes) {
    if (!boxes.length || !this.#tiles.size) return;
    for (const tile of this.#tiles.values()) {
      let clip = null;
      for (const box of boxes) {
        const inter = intersectRect(box, tile.rect);
        if (!inter) continue;
        clip = clip ? this.#unionDirty(clip, inter) : inter;
      }
      if (!clip) continue;
      // 该块还在异步重画/排队：作废旧计划，避免稍后把已擦掉的笔迹画回来。
      // 当前已画出的部分仍先做局部擦除，保证光标下立即消失。
      if (this.#paintQueue.has(tile) || tile.paint) this.#queueTilePaint(tile);
      const strokes = this.orderedStrokesInCssRect(clip);
      // 新恢复/新插入但尚未归层的笔迹（撤销、克隆、下层插入等）：不要用局部相交集合
      // 重新分段，直接排队整块重画，保证子层映射与整块顺序一致。
      if (strokes.some((stroke) => !tile.strokeLayers.has(stroke.id))) {
        this.#queueTilePaint(tile);
        continue;
      }
      const items = strokes.map((stroke) => ({
        stroke,
        ...tile.strokeLayers.get(stroke.id),
      }));
      for (const item of items) {
        this.#tileLayer(tile, item.band, item.run, item.kind);
      }
      if (!tile.layers.size) continue;
      for (const layer of [...tile.layers.values()]) {
        const ctx = layer.ctx;
        ctx.save();
        ctx.beginPath();
        ctx.rect(clip.x, clip.y, clip.width, clip.height);
        ctx.clip();
        ctx.clearRect(clip.x, clip.y, clip.width, clip.height);
        for (const item of items) {
          const target = tile.layers.get(item.key);
          if (target === layer) this.#drawHistoryStroke(ctx, item.stroke);
        }
        ctx.restore();
      }
    }
  }

  /**
   * 删除若干：从索引移除 + 重画 + 同步橡皮擦 ID 层。
   * @param {{immediate?: boolean}} [options] immediate=true 用于橡皮擦拖动：
   *   只同步重画被删笔迹的包围盒，保证实时擦除；撤销/清空等批量操作走异步分块重画。
   */
  removeStrokesRendering(strokes, { immediate = false, skipPaint = false } = {}) {
    if (!this.#viewport || !strokes.length) return;
    const region = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
    const boxes = [];
    for (const stroke of strokes) {
      const info = this.#indexed.get(stroke.id);
      if (info) boxes.push(info.box);
      bboxUnionInto(region, computeStrokeBBox(stroke));
      this.#indexRemove(stroke);
    }
    this.#syncOrder();
    // immediate=true：橡皮擦命中即擦；否则走切片队列，避免批量删除时卡住整帧。
    if (!skipPaint) {
      if (immediate && boxes.length) this.#redrawBoxesImmediately(boxes);
      else this.#redrawPdfRegion(region);
    }
    this.#eraserMap?.removeStrokes(strokes);
  }

  /** 撤销删除：把笔画插回原位置，做一次脏矩形重绘（要按叠放顺序重画） */
  restoreStrokesRendering(strokes, { immediate = false, extraBoxes = null, skipPaint = false } = {}) {
    if (!this.#viewport || !strokes.length) return;
    const region = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
    const boxes = [];
    if (Array.isArray(extraBoxes)) boxes.push(...extraBoxes);
    for (const stroke of strokes) {
      bboxUnionInto(region, computeStrokeBBox(stroke));
      this.#indexAdd(stroke);
      const info = this.#indexed.get(stroke.id);
      if (info) boxes.push(info.box);
    }
    this.#syncOrder();
    // 撤销擦除 / 重做新增：少量笔迹立即局部重画，避免等异步分块造成“点了没反应”
    if (!skipPaint) {
      if (immediate && boxes.length) this.#redrawBoxesImmediately(boxes);
      else {
        this.#redrawPdfRegion(region);
        if (Array.isArray(extraBoxes)) {
          for (const box of extraBoxes) this.#redrawCssRect(box);
        }
      }
    }
    this.#eraserMap?.restoreStrokes(strokes);
  }

  /**
   * 选区提交后彻底重建当前可见分块：先清空每块的全部分层，再按最新笔画数据重画。
   * 只靠局部 clearRect 在隐藏期间的分块补画/取消队列交错时，可能残留旧位置或旧样式像素；
   * 这里同步重建能保证松手当帧看到的就是最终结果。
   */
  #rebuildTileNow(tile) {
    tile.paint = null;
    this.#paintQueue.delete(tile);
    const items = this.#tileItems(tile);
    this.#rememberTileLayers(tile, items);
    const keys = new Set(items.map((item) => item.key));
    for (const [key, layer] of [...tile.layers]) {
      if (!keys.has(key)) {
        layer.canvas.width = 0;
        layer.canvas.height = 0;
        layer.canvas.remove();
        tile.layers.delete(key);
      }
    }
    // 同一子层会被多个 item 命中，清空一次后统一按顺序绘制。
    const cleared = new Set();
    for (const item of items) {
      const layer = this.#tileLayer(tile, item.band, item.run, item.kind);
      if (!cleared.has(item.key)) {
        this.#clearTileLayer(layer);
        cleared.add(item.key);
      }
      this.#drawHistoryStroke(layer.ctx, item.stroke);
    }
  }

  rebuildVisibleTilesNow() {
    if (this.#destroyed || !this.#viewport) return;
    this.#historyPathCache.clear();
    this.#paintQueue.clear();
    for (const tile of this.#tiles.values()) {
      this.#rebuildTileNow(tile);
    }
  }

  /**
   * 只同步重建与给定 CSS 矩形相交的可见分块。
   * 面积擦除会在拖动中不断拆分笔迹：用局部整块重建替代整页重绘，
   * 既保证新分段与旧像素在同一帧更新（实时预览），又避免每步重画整页。
   */
  rebuildTilesInCssRectsNow(rects) {
    if (this.#destroyed || !this.#viewport) return;
    const list = (Array.isArray(rects) ? rects : [rects]).filter(Boolean);
    if (!list.length) return;
    for (const tile of this.#tiles.values()) {
      let hit = false;
      for (const rect of list) {
        if (intersectRect(rect, tile.rect)) {
          hit = true;
          break;
        }
      }
      if (hit) this.#rebuildTileNow(tile);
    }
  }

  /** 笔画几何/线宽变化后清掉按对象缓存的 Path2D，避免继续用旧路径重画 */
  clearStrokePathCache() {
    this.#historyPathCache.clear();
  }

  /* ---------------- 实时层：增量绘制 / 脏矩形 ----------------
   * 这是火狐掉帧的关键优化点：
   *  - 实线自由笔（最常见）只把“新增的这一段”追加到实时层，不再每帧清空整张画布重画整条笔画；
   *  - 其它样式（虚线/箭头/直线/荧光笔）只清「上一帧包围盒 ∪ 这一帧包围盒」的脏矩形并裁剪重画，
   *    而不是清空整个取景画布。
   */

  /** 实线 + 自由模式（笔 / 荧光笔）：允许增量追加；箭头的箭头头部在抬笔提交时统一绘制 */
  #isIncrementalEligible(stroke) {
    return (
      (stroke.tool === 'pen' || stroke.tool === 'highlighter') &&
      stroke.style === 'solid' &&
      stroke.mode === 'free'
    );
  }

  /** 笔画在页面 CSS 空间的脏矩形（含线宽 / 箭头余量） */
  #strokeDirtyRect(stroke) {
    const lineWidth = strokeScreenWidth(stroke, this.zoom);
    const pad = lineWidth + (stroke.isArrow ? Math.max(lineWidth * 3, 4) : 0) + 3;
    // 实时笔画点集还在增长：不能走包围盒缓存，否则首帧的包围盒会被永久缓存
    return this.pdfBoxToCssRect(computeStrokeBBox(stroke, { cache: false }), pad);
  }

  /**
   * 实时笔画的增量脏矩形：只统计本帧新增的点，不再每帧把整条长笔画重扫一遍。
   * 高频长笔画下（几千个点）每次都全量求包围盒会白白吃掉主线程时间。
   */
  #liveStrokeDirtyRect(entry, stroke) {
    const points = stroke.points;
    let box = entry.liveBox;
    if (!box) {
      box = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity, count: 0 };
      entry.liveBox = box;
    }
    for (let i = box.count; i < points.length; i++) {
      const point = points[i];
      if (point.x < box.minX) box.minX = point.x;
      if (point.y < box.minY) box.minY = point.y;
      if (point.x > box.maxX) box.maxX = point.x;
      if (point.y > box.maxY) box.maxY = point.y;
    }
    box.count = points.length;
    const halfWidthPt = (stroke.width || 1) / CSS_UNITS / 2;
    const arrowPadPt = stroke.isArrow ? Math.max(((stroke.width || 1) / CSS_UNITS) * 3, 12) : 0;
    const pdfPad = halfWidthPt + arrowPadPt + 1;
    const lineWidth = strokeScreenWidth(stroke, this.zoom);
    const pad = lineWidth + (stroke.isArrow ? Math.max(lineWidth * 3, 4) : 0) + 3;
    return this.pdfBoxToCssRect(
      {
        minX: box.minX - pdfPad,
        minY: box.minY - pdfPad,
        maxX: box.maxX + pdfPad,
        maxY: box.maxY + pdfPad,
      },
      pad
    );
  }

  #unionDirty(a, b) {
    if (!a) return b;
    if (!b) return a;
    const x = Math.min(a.x, b.x);
    const y = Math.min(a.y, b.y);
    const right = Math.max(a.x + a.width, b.x + b.width);
    const bottom = Math.max(a.y + a.height, b.y + b.height);
    return { x, y, width: right - x, height: bottom - y };
  }

  /** 只画 from 起的新增部分（实线自由笔专用；用与最终渲染一致的平滑曲线，避免抬手时跳变） */
  #appendIncremental(ctx, stroke, from) {
    if (!this.#viewport) return;
    const points = stroke.points;
    if (from < 1 || points.length <= from) return;
    // 只追加“上一帧最后一点 → 本帧新增点”的折线，完全精确、不重画旧路径。
    // 之前为了平滑而回退重画，会在实时层留下旧尾巴（两条路径）且高倍率下极耗性能。
    // 松笔提交时会用完整平滑算法重绘一次，所以这里用折线预览不影响最终效果。
    const previous = this.toCss(points[from - 1].x, points[from - 1].y);
    if (!previous) return;
    const lineWidth = strokeScreenWidth(stroke, this.zoom);
    ctx.save();
    ctx.lineWidth = lineWidth;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.strokeStyle = stroke.color;
    // 增量预览用不透明笔迹；荧光笔的半透明/正片叠底交给整张 canvas 的 CSS
    // （mix-blend-mode + opacity），避免每段圆头叠加产生深色接缝。
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.moveTo(previous[0], previous[1]);
    for (let i = from; i < points.length; i++) {
      const point = this.toCss(points[i].x, points[i].y);
      if (point) ctx.lineTo(point[0], point[1]);
    }
    ctx.stroke();
    ctx.restore();
  }

  /** 实时层：增量 / 脏矩形重画某条笔画（entry = 该笔画独占的实时层） */
  #applyActiveLayerStyle(entry, stroke) {
    if (!entry?.canvas) return;
    const isHighlighter = stroke.tool === 'highlighter';
    entry.canvas.style.mixBlendMode = isHighlighter ? 'multiply' : '';
    entry.canvas.style.opacity = isHighlighter
      ? String(Math.min(1, Math.max(0.05, stroke.opacity ?? 0.4)))
      : '';
  }

  drawActiveStrokeOn(entry, stroke) {
    if (this.#destroyed || !entry?.ctx || !this.#region || !this.#viewport) return;
    const ctx = entry.ctx;
    if (entry.strokeId !== stroke.id) {
      // 新笔画：清掉上一笔的脏矩形即可（主层是复用的，正常情况下已经清空）
      this.#clearActiveEntryContent(entry);
      entry.strokeId = stroke.id;
      entry.drawnCount = 0;
      this.#applyActiveLayerStyle(entry, stroke);
      const usesArrowLayer =
        stroke.tool === 'pen' && stroke.isArrow && this.#isIncrementalEligible(stroke);
      if (usesArrowLayer) {
        this.#ensureArrowCanvas(entry);
        entry.arrowRect = null;
        if (entry.arrowCtx) this.#clearCanvas(entry.arrowCtx);
      } else {
        this.#disposeArrowCanvas(entry);
      }
    }

    if (this.#isIncrementalEligible(stroke)) {
      if (entry.drawnCount === 0) {
        // 首帧：整条预览一次（不画箭头；荧光笔不逐段叠透明度，交给 canvas 图层合成）
        this.#drawStrokePreview(ctx, stroke);
        entry.drawnCount = stroke.points.length;
        entry.dirty = this.#unionDirty(entry.dirty, this.#liveStrokeDirtyRect(entry, stroke));
        entry.painted = true;
        this.#drawArrowPreview(entry, stroke);
        return;
      }
      if (stroke.points.length > entry.drawnCount) {
        // 回退一个已画点再追加：让新旧两段共享同一段重叠，避免亚像素圆头衔接处出现细缝
        const from = Math.max(1, entry.drawnCount - 1);
        this.#appendIncremental(ctx, stroke, from);
        entry.drawnCount = stroke.points.length;
      }
      entry.dirty = this.#unionDirty(entry.dirty, this.#liveStrokeDirtyRect(entry, stroke));
      entry.painted = true;
      this.#drawArrowPreview(entry, stroke);
      return;
    }

    // 其它样式：只清「上一帧 ∪ 这一帧」的脏矩形，再整条重画。
    // 整条笔画的包围盒一定在脏矩形内，所以不需要 clip（少一次遮罩计算，火狐更友好）。
    const dirty = this.#unionDirty(entry.dirty, this.#strokeDirtyRect(stroke));
    const clip = dirty ? intersectRect(dirty, this.#region) : null;
    if (clip) ctx.clearRect(clip.x, clip.y, clip.width, clip.height);
    this.#drawStroke(ctx, stroke);
    entry.dirty = dirty;
    entry.drawnCount = stroke.points.length;
    entry.painted = true;
  }

  /** 单笔画（主层）的兼容入口 */
  drawActiveStroke(stroke) {
    this.drawActiveStrokeOn(this.#primaryActive, stroke);
  }

  /**
   * 在指定实时层上画橡皮擦光标（多指同擦时每个手指一张实时层）。
   * shape='circle' 为笔画擦除；shape='square' 为面积擦除的轻微圆角方形光标。
   */
  drawEraserCursorOn(entry, cssX, cssY, radiusCss, options = null) {
    if (this.#destroyed || !entry?.ctx || !this.#region) return;
    entry.strokeId = null;
    entry.drawnCount = 0;
    entry.dirty = null;
    const ctx = entry.ctx;
    const radius = Math.max(1, radiusCss);
    const shape = options?.shape === 'square' ? 'square' : 'circle';
    const cornerRadius =
      shape === 'square'
        ? clamp(Number(options?.cornerRadius) || 0, 0, radius)
        : 0;
    // 只清「上一个光标位置 ∪ 新光标位置」，不再每次 pointermove 清空整张实时画布
    // （高倍率下实时画布可达数百万像素，整张 clear 是擦除掉帧的主要来源之一）。
    const pad = 2;
    if (entry.cursorRect) {
      ctx.clearRect(entry.cursorRect.x, entry.cursorRect.y, entry.cursorRect.width, entry.cursorRect.height);
    } else {
      this.#clearCanvas(ctx);
    }
    ctx.save();
    // 实心半透明淡灰色光标（圆形 / 轻微圆角方形）
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    ctx.fillStyle = 'rgba(150, 153, 160, 0.35)';
    ctx.beginPath();
    if (shape === 'square') {
      const left = cssX - radius;
      const top = cssY - radius;
      const right = cssX + radius;
      const bottom = cssY + radius;
      if (cornerRadius > 0.01) {
        ctx.moveTo(left + cornerRadius, top);
        ctx.lineTo(right - cornerRadius, top);
        ctx.quadraticCurveTo(right, top, right, top + cornerRadius);
        ctx.lineTo(right, bottom - cornerRadius);
        ctx.quadraticCurveTo(right, bottom, right - cornerRadius, bottom);
        ctx.lineTo(left + cornerRadius, bottom);
        ctx.quadraticCurveTo(left, bottom, left, bottom - cornerRadius);
        ctx.lineTo(left, top + cornerRadius);
        ctx.quadraticCurveTo(left, top, left + cornerRadius, top);
        ctx.closePath();
      } else {
        ctx.rect(left, top, radius * 2, radius * 2);
      }
    } else {
      ctx.arc(cssX, cssY, radius, 0, Math.PI * 2);
    }
    ctx.fill();
    ctx.restore();
    entry.painted = true;
    entry.cursorRect = {
      x: cssX - radius - pad,
      y: cssY - radius - pad,
      width: radius * 2 + pad * 2,
      height: radius * 2 + pad * 2,
    };
  }

  clearActive() {
    const entry = this.#primaryActive;
    if (!entry) return;
    this.#clearActiveEntryContent(entry);
    entry.strokeId = null;
    entry.drawnCount = 0;
    if (entry.canvas) {
      entry.canvas.style.mixBlendMode = '';
      entry.canvas.style.opacity = '';
    }
    this.#disposeArrowCanvas(entry);
  }

  /** 清空所有笔迹后的重建（换文档时） */
  resetStrokes() {
    this.clearActive();
    this.#grid.clear();
    this.#indexed.clear();
    this.#order.clear();
    this.#orderDirty = false;
    this.#historyPathCache.clear();
    this.#paintQueue.clear();
    for (const tile of this.#tiles.values()) {
      tile.paint = null;
      for (const layer of tile.layers.values()) this.#clearTileLayer(layer);
    }
    this.#eraserMap?.rebuild();
  }

  /** 取得（必要时创建）橡皮擦 ID 画布 */
  getEraserMap() {
    if (!this.#eraserMap) {
      this.#eraserMap = new PageEraserMap({ layer: this });
      this.#eraserMap.rebuild();
    }
    return this.#eraserMap;
  }

  /* ---------------- 指针捕获 ---------------- */

  capturePointer(pointerId) {
    try {
      this.#surface.setPointerCapture(pointerId);
    } catch {
      // 合成事件 / 已释放时忽略
    }
  }

  releasePointer(pointerId) {
    try {
      if (this.#surface.hasPointerCapture(pointerId)) {
        this.#surface.releasePointerCapture(pointerId);
      }
    } catch {
      // 忽略
    }
  }

  /** 释放所有实时绘制画布（主层 + 多笔附加层），不触碰笔迹索引 */
  #disposeActiveCanvases() {
    for (const entry of this.#activeEntries()) {
      if (entry.arrowCanvas) entry.arrowCanvas.remove();
      if (entry.canvas) {
        entry.canvas.width = 0;
        entry.canvas.height = 0;
        entry.canvas.remove();
      }
    }
    this.#activeCanvas = null;
    this.#activeCtx = null;
    this.#extraActive.clear();
    this.#primaryActive = null;
    this.#activeGeometryDirty = false;
  }

  /**
   * 页面暂时离屏：释放分块画布和实时层，但保留 AABB 索引 / 顺序表 / 路径缓存。
   * 之前一离开视口就把墨迹页整个销毁，滚回来时要重新为上千条笔迹算包围盒、
   * 重建索引（低端机上会丢掉一帧）；保留索引后滚回只需重新补可见分块。
   */
  suspend() {
    if (this.#destroyed) return;
    if (this.#annotator.hasActiveGestureFor(this)) return;
    this.#clearHistoryTiles();
    this.#disposeActiveCanvases();
  }

  destroy() {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#viewportToken += 1;
    this.#viewport = null;
    this.#region = null;
    this.#eraserMap?.destroy();
    this.#eraserMap = null;
    this.#grid.clear();
    this.#indexed.clear();
    this.#order.clear();
    this.#orderDirty = false;
    for (const [type, handler] of Object.entries(this.#handlers)) {
      this.#surface?.removeEventListener(type, handler);
    }
    this.#handlers = null;
    this.#surface?.remove();
    this.#surface = null;
    for (const el of this.#imageEls.values()) {
      this.#revokeImageElement(el);
      el.remove();
    }
    this.#imageEls.clear();
    this.#imageLayer?.remove();
    this.#imageLayer = null;
    this.#clearHistoryTiles();
    this.#tileDpr = 0;
    this.#disposeActiveCanvases();
  }

  /** 调试用 */
  debugIndex() {
    return {
      gridKeys: [...this.#grid.keys()],
      boxes: [...this.#indexed.entries()].map(([id, info]) => ({ id, box: info.box })),
      region: this.#region,
    };
  }

  /** 调试用 */
  stats() {
    return {
      pageNumber: this.#pageNumber,
      ready: this.ready,
      css: [Math.round(this.#cssWidth), Math.round(this.#cssHeight)],
      region: this.#region
        ? [
            Math.round(this.#region.x),
            Math.round(this.#region.y),
            Math.round(this.#region.width),
            Math.round(this.#region.height),
          ]
        : null,
      backing: (() => {
        for (const tile of this.#tiles.values()) {
          const layer = tile.layers.values().next().value || null;
          if (layer) return [layer.canvas.width, layer.canvas.height, this.#activeCanvas?.width ?? 0];
        }
        return null;
      })(),
      inkCanvases: [...this.#tiles.values()].flatMap((tile) =>
        [...tile.layers].map(([group, layer]) => ({
          group,
          backing: [layer.canvas.width, layer.canvas.height],
        }))
      ),
      tiles: this.#tiles.size,
      strokes: this.strokes.length,
      indexed: this.#indexed.size,
      pathCache: this.#historyPathCache.size,
      gridCells: this.#grid.size,
      pendingPaint: this.#paintQueue.size,
      activeDraw: {
        strokeId: this.#primaryActive?.strokeId ?? null,
        drawnPoints: this.#primaryActive?.drawnCount ?? 0,
        extraLayers: this.#extraActive.size,
        canvasAttached: !!this.#primaryActive?.canvas?.isConnected,
      },
      eraserMap: this.#eraserMap ? this.#eraserMap.stats() : null,
    };
  }
}

export class Annotator {
  /** @type {import('./pdf-engine.js').PdfEngine} */
  engine;
  #layers = new Map(); // pageNumber -> AnnotationPage
  /** @type {Map<number, Array<object>>} pageIndex(0 基) -> 笔画数组 */
  #strokesByPage = new Map();
  /** @type {Map<number, Array<object>>} pageIndex(0 基) -> ImageAnnotation 数组 */
  #imagesByPage = new Map();
  /** 工具状态（UI 只改这里；笔画在 pointerdown 时快照） */
  #tools = {
    active: 'pen',
    pen: { ...TOOL_DEFAULTS.pen },
    highlighter: { ...TOOL_DEFAULTS.highlighter },
    eraser: { ...TOOL_DEFAULTS.eraser, scope: { ...TOOL_DEFAULTS.eraser.scope } },
    select: { ...TOOL_DEFAULTS.select, scope: { ...TOOL_DEFAULTS.select.scope } },
    hand: { ...TOOL_DEFAULTS.hand },
    image: { ...TOOL_DEFAULTS.image },
  };
  #history;
  #selection;
  #colorPalettes = { pen: [], highlighter: [] };
  /** 绘制会话：pointerId -> { stroke, layer, entry, pointerId, rect, start }（多笔同画时可能有多个） */
  #drawSessions = new Map();
  /** 擦除会话：pointerId -> { layer, entry, pointerId, rect }（多指同擦时可能有多个） */
  #eraseSessions = new Map();
  /** 一次多指擦除动作共享的批次：
   *  { layer, deleted: Map<id,{stroke,index}>, orderSnapshot: Map, active:number } —— 最后一只手指抬起时记成一条撤销命令 */
  #eraseBatch = null;
  #drawRaf = 0;
  #listeners = new Set();
  #onToolChange;
  #onGestureStart;
  #onInteractionChange;
  /** 内容修订号：每次真正改动笔画（增/删/撤销/重做/换文档）就 +1，用于 UI 脏标记 */
  #contentRevision = 0;
  /** 可调参数区间（config.json 可覆盖；默认取 TOOL_LIMITS） */
  #limits = mergeLimits(null);

  constructor({ engine, onToolChange = null, onGestureStart = null, onInteractionChange = null, config = null }) {
    if (!engine) throw new Error('Annotator 需要 engine');
    this.engine = engine;
    this.#onToolChange = onToolChange;
    this.#onGestureStart = onGestureStart;
    this.#onInteractionChange = onInteractionChange;
    this.#history = new CommandManager({ annotator: this });
    const colors = config?.colors || {};
    this.#colorPalettes = {
      pen: Array.isArray(colors.pen) ? [...colors.pen] : [],
      highlighter: Array.isArray(colors.highlighter) ? [...colors.highlighter] : [],
    };
    this.#applyConfig(config?.annotator);
    this.#selection = new AnnotateSelection(this);
    this.#applyToolClasses();
  }

  /** 阶段八 × config.json：把默认设置合并进工具状态（非法值忽略） */
  #applyConfig(annotatorConfig) {
    const input = annotatorConfig && typeof annotatorConfig === 'object' ? annotatorConfig : null;
    if (!input) return;
    // 先应用可调区间（来自 config.json 的 limits），默认值/输入校验都按新区间走
    const limits = input.limits;
    if (limits && typeof limits === 'object') {
      const merged = mergeLimits(limits);
      this.#limits = {
        ...merged,
        penWidth: { ...merged.penWidth },
        highlighterWidth: { ...merged.highlighterWidth },
        opacity: { ...merged.opacity },
        radius: { ...merged.radius },
        areaRadius: { ...merged.areaRadius },
        areaCornerRadius: { ...merged.areaCornerRadius },
      };
    }
    if (TOOLS.includes(input.defaultTool)) this.#tools.active = input.defaultTool;
    const clampBy = (key, value, fallback) =>
      clamp(Number.isFinite(Number(value)) ? Number(value) : fallback, this.#limits[key].min, this.#limits[key].max);
    const widthKey = (tool) => (tool === 'highlighter' ? 'highlighterWidth' : 'penWidth');

    const pen = input.pen;
    if (pen && typeof pen === 'object') {
      const target = this.#tools.pen;
      if (STROKE_STYLES.includes(pen.style)) target.style = pen.style;
      if (STROKE_MODES.includes(pen.mode)) target.mode = pen.mode;
      if (typeof pen.isArrow === 'boolean') target.isArrow = pen.isArrow;
      if (Number.isFinite(Number(pen.width))) {
        target.width = clampBy(widthKey('pen'), pen.width, target.width);
      }
      if (typeof pen.color === 'string' && pen.color) target.color = pen.color;
    }

    const highlighter = input.highlighter;
    if (highlighter && typeof highlighter === 'object') {
      const target = this.#tools.highlighter;
      target.style = 'solid';
      target.mode = 'free';
      target.isArrow = false;
      if (Number.isFinite(Number(highlighter.width))) {
        target.width = clampBy(widthKey('highlighter'), highlighter.width, target.width);
      }
      if (typeof highlighter.color === 'string' && highlighter.color) {
        target.color = highlighter.color;
      }
      if (Number.isFinite(Number(highlighter.opacity))) {
        target.opacity = clampBy('opacity', highlighter.opacity, target.opacity);
      }
      if (highlighter.layerOrder === 'above' || highlighter.layerOrder === 'below') {
        target.layerOrder = highlighter.layerOrder;
      }
    }

    const eraser = input.eraser;
    if (eraser && typeof eraser === 'object') {
      if (ERASER_MODES.includes(eraser.mode)) {
        this.#tools.eraser.mode = eraser.mode;
      }
      if (Number.isFinite(Number(eraser.radius))) {
        this.#tools.eraser.radius = clampBy('radius', eraser.radius, this.#tools.eraser.radius);
      }
      if (Number.isFinite(Number(eraser.areaRadius))) {
        this.#tools.eraser.areaRadius = clampBy(
          'areaRadius',
          eraser.areaRadius,
          this.#tools.eraser.areaRadius
        );
      }
      if (Number.isFinite(Number(eraser.areaCornerRadius))) {
        this.#tools.eraser.areaCornerRadius = clampBy(
          'areaCornerRadius',
          eraser.areaCornerRadius,
          this.#tools.eraser.areaCornerRadius
        );
      }
    }

    const select = input.select;
    if (select && typeof select === 'object' && SELECTION_MODES.includes(select.mode)) {
      this.#tools.select.mode = select.mode;
    }

    const hand = input.hand;
    if (hand && typeof hand === 'object' && MULTI_TOUCH_MODES.includes(hand.multiTouch)) {
      this.#tools.hand.multiTouch = hand.multiTouch;
    }
  }

  /* ---------------- 工具状态 ---------------- */

  get activeTool() {
    return this.#tools.active;
  }

  /** 是否正在落笔/擦除：历史笔迹的切片重绘会主动让路，保证书写永远优先 */
  get inkBusy() {
    return this.#drawSessions.size > 0 || this.#eraseSessions.size > 0;
  }

  /** 工具状态快照（UI 用） */
  getToolState() {
    return {
      active: this.#tools.active,
      pen: { ...this.#tools.pen },
      highlighter: { ...this.#tools.highlighter },
      eraser: { ...this.#tools.eraser, scope: { ...this.#tools.eraser.scope } },
      select: { ...this.#tools.select, scope: { ...this.#tools.select.scope } },
      hand: { ...this.#tools.hand },
      image: { ...this.#tools.image },
    };
  }

  /** 选择/擦除作用域快照。图片默认不参与框选与橡皮擦，但选择模式始终可单击图片选中。 */
  getScope(tool) {
    const scope = this.#tools[tool]?.scope;
    return scope
      ? { pen: scope.pen !== false, highlighter: scope.highlighter !== false, image: !!scope.image }
      : { pen: true, highlighter: true, image: false };
  }

  /** config.json 的颜色预设；选区样式面板与左侧工具面板共用同一份色板 */
  getColorPalettes() {
    return {
      pen: [...this.#colorPalettes.pen],
      highlighter: [...this.#colorPalettes.highlighter],
    };
  }

  /** 可调参数区间（config.json 可覆盖），设置面板用 */
  getLimits() {
    return {
      penWidth: { ...this.#limits.penWidth },
      highlighterWidth: { ...this.#limits.highlighterWidth },
      opacity: { ...this.#limits.opacity },
      radius: { ...this.#limits.radius },
      areaRadius: { ...this.#limits.areaRadius },
      areaCornerRadius: { ...this.#limits.areaCornerRadius },
    };
  }

  /** 某个工具的粗细区间（笔 / 荧光笔分开） */
  getWidthLimits(tool) {
    const key = tool === 'highlighter' ? 'highlighterWidth' : 'penWidth';
    return { ...this.#limits[key] };
  }

  /** 非“手”工具时是否允许多指同时作画 */
  get multiDrawEnabled() {
    return this.#tools.hand.multiTouch === 'multi-draw';
  }

  setTool(tool) {
    if (!TOOLS.includes(tool)) return;
    if (this.#tools.active === tool) return;
    if (this.#tools.active === 'select' && tool !== 'select') {
      this.#selection?.clear();
    } else {
      this.#selection?.cancelPendingInteraction();
    }
    this.finishActiveGesture();
    this.#tools.active = tool;
    this.#applyToolClasses();
    this.#onToolChange?.(tool);
    this.#notify();
  }

  /**
   * 修改某个工具的可调项（样式/模式/粗细/颜色/透明度/叠放/擦除半径）。
   * 只影响之后新建的笔画（pointerdown 时才快照）。
   */
  updateToolSetting(tool, key, value) {
    const settings = this.#tools[tool];
    if (!settings) return;
    switch (key) {
      case 'style':
        // 荧光笔只允许实线
        if (tool !== 'highlighter' && ['solid', 'dashed', 'dashdot'].includes(value)) {
          settings.style = value;
        }
        break;
      case 'mode':
      if (tool === 'select') {
        if (SELECTION_MODES.includes(value)) settings.mode = value;
      } else if (tool === 'eraser') {
        if (ERASER_MODES.includes(value)) settings.mode = value;
      } else if (['free', 'line'].includes(value)) {
        settings.mode = value;
        }
        break;
      case 'isArrow':
        if (tool === 'pen') settings.isArrow = !!value;
        break;
      case 'width': {
        const range = this.getWidthLimits(tool);
        settings.width = clamp(
          Number(value) || range.min,
          range.min,
          range.max
        );
        break;
      }
      case 'opacity':
        settings.opacity = clamp(
          Number(value) || TOOL_DEFAULTS.highlighter.opacity,
          this.#limits.opacity.min,
          this.#limits.opacity.max
        );
        break;
      case 'radius':
        settings.radius = clamp(
          Number(value) || TOOL_DEFAULTS.eraser.radius,
          this.#limits.radius.min,
          this.#limits.radius.max
        );
        break;
      case 'areaRadius':
        if (tool === 'eraser') {
          settings.areaRadius = clamp(
            Number(value) || TOOL_DEFAULTS.eraser.areaRadius,
            this.#limits.areaRadius.min,
            this.#limits.areaRadius.max
          );
        }
        break;
      case 'areaCornerRadius':
        if (tool === 'eraser') {
          settings.areaCornerRadius = clamp(
            Number.isFinite(Number(value))
              ? Number(value)
              : TOOL_DEFAULTS.eraser.areaCornerRadius,
            this.#limits.areaCornerRadius.min,
            this.#limits.areaCornerRadius.max
          );
        }
        break;
      case 'layerOrder':
        if (tool === 'highlighter') {
          // 快照设置：只影响之后新建的荧光笔笔画，不改已有笔画（也不动现有图层）
          settings.layerOrder = value === 'above' ? 'above' : 'below';
        }
        break;
      case 'multiTouch':
        if (tool === 'hand' && MULTI_TOUCH_MODES.includes(value)) {
          settings.multiTouch = value;
        }
        break;
      case 'scope':
        if ((tool === 'select' || tool === 'eraser') && value && typeof value === 'object') {
          settings.scope = {
            pen: 'pen' in value ? !!value.pen : settings.scope?.pen !== false,
            highlighter:
              'highlighter' in value ? !!value.highlighter : settings.scope?.highlighter !== false,
            image: 'image' in value ? !!value.image : !!settings.scope?.image,
          };
        }
        break;
      case 'color':
        if (typeof value === 'string' && value) settings.color = value;
        break;
      default:
        return;
    }
    this.#notify();
  }

  #applyToolClasses() {
    const body = document.body;
    if (!body) return;
    for (const tool of TOOLS) body.classList.toggle(`tool-${tool}`, this.#tools.active === tool);
  }

  /* ---------------- 撤销 / 重做 ---------------- */

  get history() {
    return this.#history;
  }

  get canUndo() {
    return this.#history.canUndo;
  }

  get canRedo() {
    return this.#history.canRedo;
  }

  undo() {
    this.#selection?.cancelPendingInteraction();
    return this.#history.undo();
  }

  redo() {
    this.#selection?.cancelPendingInteraction();
    return this.#history.redo();
  }

  /* ---------------- 选择模式入口 ---------------- */

  /** 当前可见/交互中的页码（0 基）；无则返回 -1 */
  currentPageIndex() {
    const centerX = typeof window !== 'undefined' ? window.innerWidth / 2 : 0;
    const centerY = typeof window !== 'undefined' ? window.innerHeight / 2 : 0;
    for (const [pageNumber, layer] of this.#layers) {
      if (!layer?.ready || !layer.surface?.isConnected) continue;
      const rect = layer.surface.getBoundingClientRect();
      if (centerX >= rect.left && centerX <= rect.right && centerY >= rect.top && centerY <= rect.bottom) {
        return pageNumber - 1;
      }
    }
    for (const [pageNumber, layer] of this.#layers) {
      if (pageNumber && layer?.ready && layer.surface?.isConnected) return pageNumber - 1;
    }
    return -1;
  }

  getLayerForPage(pageIndex) {
    return this.#layers.get(pageIndex + 1) ?? null;
  }

  clearSelection() {
    this.#selection?.clear();
  }

  getSelectionState() {
    return (
      this.#selection?.getSelectionState() ?? {
        count: 0,
        pen: 0,
        highlighter: 0,
        pageIndex: -1,
        transformMode: null,
        rect: null,
        ids: [],
        activeGesture: false,
      }
    );
  }

  handleSelectionBeforeViewChange(pageIndex) {
    this.#selection?.handleBeforeViewChange(pageIndex);
  }

  handleSelectionViewChanged(pageIndex) {
    this.#selection?.handleViewChanged(pageIndex);
  }

  handleSelectionLayerDetached(pageIndex) {
    this.#selection?.handleLayerDetached(pageIndex);
  }

  /** 选区拖拽/样式预览期间暂停后台分块渲染，把主线程留给变换预览 */
  setSelectionInteraction(busy) {
    this.#onInteractionChange?.(!!busy);
  }

  /**
   * 选区控制器已临时隐藏这些笔画；提交时原地改数据、恢复渲染并记入历史栈。
   * imageChanges 与笔迹改动共用一次历史记录，混合选择拖动/缩放/旋转可一步撤销。
   */
  commitHiddenSelectionChanges(pageIndex, changes, hiddenStrokes = null, imageChanges = null) {
    const strokeChanges = Array.isArray(changes) ? changes : [];
    const imageChangesList = Array.isArray(imageChanges) ? imageChanges : [];
    if (strokeChanges.length === 0 && imageChangesList.length === 0) return;
    const layer = this.#layers.get(pageIndex + 1);
    const commands = [];
    if (strokeChanges.length) {
      const restore = Array.isArray(hiddenStrokes)
        ? hiddenStrokes
        : strokeChanges.map((change) => change.stroke);
      // 预览期间原笔画已从索引暂时移除，但底层分块可能仍残留旧位置/旧样式的像素。
      // 提交时把旧几何包围盒和新几何包围盒一起标脏，确保松手后不会继续显示前样式。
      const oldBoxes = layer?.ready
        ? restore.map((stroke) => layer.pdfBoxToCssRect(computeStrokeBBox(stroke), 0))
        : null;
      for (const change of strokeChanges) applyStrokeSnapshot(change.stroke, change.after);
      layer?.restoreStrokesRendering(restore, {
        immediate: restore.length <= 200,
        extraBoxes: oldBoxes,
      });
      layer?.rebuildVisibleTilesNow?.();
      commands.push(new ModifyStrokesCommand({ pageIndex, changes: strokeChanges }));
    }
    if (imageChangesList.length) {
      for (const change of imageChangesList) applyImageSnapshot(change.image, change.after);
      layer?.syncImages?.();
      commands.push(new ModifyImagesCommand({ pageIndex, changes: imageChangesList }));
    }
    this.#contentRevision += 1;
    this.#history.record(
      commands.length === 1 ? commands[0] : new CompositeCommand({ pageIndex, commands })
    );
    this.#notify();
  }

  /* ---------------- 页面挂载 / 视图同步（供 annotate-renderer 调用） ---------------- */

  attachPage(pageNumber, container, view, options = {}) {
    const interactive = options.interactive !== false;
    let layer = this.#layers.get(pageNumber);
    if (layer && layer.container === container) {
      layer.setView(view);
      return layer;
    }
    layer?.destroy();
    layer = new AnnotationPage(this, pageNumber, container, { interactive });
    this.#layers.set(pageNumber, layer);
    layer.setView(view);
    return layer;
  }

  /** 浏览模式只读叠加层（不接收指针事件） */
  attachReadonlyPage(pageNumber, container, view) {
    return this.attachPage(pageNumber, container, view, { interactive: false });
  }

  updatePageView(pageNumber, view) {
    this.#layers.get(pageNumber)?.setView(view);
  }

  /**
   * 容错自检：让已挂载的墨迹页检查并修复分块（缩放后的自动回正）。
   * 没有挂载墨迹层的页面返回 false。
   */
  validateAndRepair(pageNumber, view) {
    const layer = this.#layers.get(pageNumber);
    if (!layer) return false;
    return layer.validateAndRepair(view);
  }

  detachPage(pageNumber) {
    const layer = this.#layers.get(pageNumber);
    if (!layer) return;
    this.handleSelectionLayerDetached(layer.pageIndex);
    this.finishActiveForLayer(layer);
    layer.destroy();
    this.#layers.delete(pageNumber);
  }

  /**
   * 页面暂离视口：释放画布但保留索引（见 AnnotationPage.suspend）。
   * 调用方（渲染器）负责在页面真正离开 IO 缓冲时再 detachPage。
   */
  suspendPage(pageNumber) {
    this.#layers.get(pageNumber)?.suspend();
  }

  /* ---------------- 笔画数据 ---------------- */

  getStrokes(pageIndex) {
    return this.#strokesByPage.get(pageIndex) ?? [];
  }

  getImages(pageIndex) {
    return this.#imagesByPage.get(pageIndex) ?? [];
  }

  hasImages(pageIndex) {
    const list = this.#imagesByPage.get(pageIndex);
    return !!list && list.length > 0;
  }

  /** 浏览模式只读叠加层是否需要挂载（笔迹或图片任一存在） */
  hasAnnotations(pageIndex) {
    return this.hasStrokes(pageIndex) || this.hasImages(pageIndex);
  }

  /** 统一层级读取（供渲染层的 z 带计算与导出排序使用） */
  strokeZIndex(stroke) {
    return this.#strokeZ(stroke);
  }

  imageZIndex(image) {
    return this.#imageZ(image);
  }

  /** 某页所有批注的最大统一层级（跨页移动时用于放到目标页最上方）。 */
  pageMaxZIndex(pageIndex) {
    return this.#maxPageZ(pageIndex);
  }

  hasImageSelected(imageId) {
    return this.#selection?.hasImageId?.(imageId) === true;
  }

  /** 图片批注总数（含还没落盘的） */
  get imageCount() {
    let count = 0;
    for (const list of this.#imagesByPage.values()) count += list.length;
    return count;
  }

  /** 从 UI 侧选中一张图片（上传后自动选中，便于立刻拖动/缩放）。 */
  selectImage(imageId) {
    for (const [pageIndex, list] of this.#imagesByPage) {
      if (list.some((image) => image.id === imageId)) {
        this.#selection?.selectImages?.([imageId], pageIndex);
        return true;
      }
    }
    return false;
  }

  /** 内容修订号：主线程用它判断“是否有未写回 PDF 的改动” */
  get contentRevision() {
    return this.#contentRevision;
  }

  /** 某页是否有笔迹（浏览模式用来决定要不要挂只读墨迹层） */
  hasStrokes(pageIndex) {
    const list = this.#strokesByPage.get(pageIndex);
    return !!list && list.length > 0;
  }

  /**
   * 阶段八：导入外部 PDF 的批注（页号已经是虚拟页索引）。
   * 只接收纯数据；历史栈清空，导入内容作为文档初始状态。
   */
  importAnnotations(annotations) {
    this.finishActiveGesture();
    this.#selection?.clear();
    this.#history.clear();
    this.#strokesByPage.clear();
    this.#imagesByPage.clear();
    for (const entry of Array.isArray(annotations) ? annotations : []) {
      const pageIndex = Number(entry?.pageIndex);
      if (!Number.isInteger(pageIndex) || pageIndex < 0) continue;
      const list = this.#ensureList(pageIndex);
      for (const stroke of entry.strokes || []) {
        if (!Array.isArray(stroke?.points) || stroke.points.length === 0) continue;
        list.push({
          id: String(stroke.id || createStrokeId()),
          pageIndex,
          tool: stroke.tool === 'highlighter' ? 'highlighter' : 'pen',
          style: ['solid', 'dashed', 'dashdot'].includes(stroke.style) ? stroke.style : 'solid',
          mode: stroke.mode === 'line' ? 'line' : 'free',
          isArrow: !!stroke.isArrow,
          points: stroke.points
            .filter((point) => Number.isFinite(point?.x) && Number.isFinite(point?.y))
            .map((point) => ({ x: point.x, y: point.y })),
          color: typeof stroke.color === 'string' ? stroke.color : '#111111',
          width: clamp(Number(stroke.width) || 2, 1, 20),
          opacity: clamp(Number(stroke.opacity) || 1, 0.05, 1),
          zIndex: Number.isFinite(Number(stroke.zIndex)) ? Number(stroke.zIndex) : 0,
          layerOrder: stroke.layerOrder === 'above' ? 'above' : stroke.layerOrder === 'below' ? 'below' : stroke.tool === 'highlighter' ? 'below' : 'pen',
        });
      }
      const images = deserializeAnnotations(
        (Array.isArray(entry.images) ? entry.images : []).map((image) => ({
          ...image,
          pageIndex,
        }))
      );
      if (images.length) {
        const imageList = this.#ensureImageList(pageIndex);
        imageList.push(...images);
        imageList.sort((a, b) => (a.zIndex || 0) - (b.zIndex || 0));
      }
    }
    this.#contentRevision += 1;
    for (const layer of this.#layers.values()) layer.syncImages?.();
    this.#notify();
  }

  /**
   * 阶段八：在虚拟页索引 insertIndex(0 基) 前插入一页后，平移笔迹/历史里的页索引。
   * 插入点之后的页会 +1；当前已挂载的墨迹层全部销毁，由渲染器按新页号重建。
   */
  shiftPageIndexesForInsert(insertIndex) {
    this.finishActiveGesture();
    this.#selection?.clear();
    const next = new Map();
    for (const [pageIndex, list] of this.#strokesByPage) {
      const nextIndex = pageIndex >= insertIndex ? pageIndex + 1 : pageIndex;
      for (const stroke of list) stroke.pageIndex = nextIndex;
      next.set(nextIndex, list);
    }
    this.#strokesByPage = next;
    const nextImages = new Map();
    for (const [pageIndex, list] of this.#imagesByPage) {
      const nextIndex = pageIndex >= insertIndex ? pageIndex + 1 : pageIndex;
      for (const image of list) image.pageIndex = nextIndex;
      nextImages.set(nextIndex, list);
    }
    this.#imagesByPage = nextImages;
    this.#history.remapPageIndexes((pageIndex) => (pageIndex >= insertIndex ? pageIndex + 1 : pageIndex));
    // 墨迹层也原地平移页号：不能销毁重建，否则 950 页文档插一页会卡死
    const nextLayers = new Map();
    for (const [pageNumber, layer] of this.#layers) {
      const nextPageNumber = pageNumber >= insertIndex + 1 ? pageNumber + 1 : pageNumber;
      if (nextPageNumber !== pageNumber) layer.remapPageNumber(nextPageNumber);
      nextLayers.set(nextPageNumber, layer);
    }
    this.#layers = nextLayers;
    for (const layer of this.#layers.values()) layer.syncImages?.();
    this.#notify();
  }

  /**
   * 按橡皮擦当前作用域清空某一页的批注（普通笔迹/荧光笔/图片可分别开关）。
   * 只移除命中作用域的批注，其余保留；混合类型合成为一个可撤销的 CompositeCommand。
   */
  clearPage(pageNumber, scope = null) {
    const pageIndex = Math.max(0, Math.trunc(Number(pageNumber)) - 1);
    let activeScope =
      scope && typeof scope === 'object'
        ? {
            pen: scope.pen !== false,
            highlighter: scope.highlighter !== false,
            image: !!scope.image,
          }
        : this.getScope('eraser');
    // 面积擦除模式不处理图片批注（界面也会禁用图片作用域开关）。
    if (this.#tools.eraser.mode === 'area') {
      activeScope = { ...activeScope, image: false };
    }
    const list = this.#strokesByPage.get(pageIndex) || [];
    const imageList = this.#imagesByPage.get(pageIndex) || [];
    const strokeEntries = [];
    list.forEach((stroke, index) => {
      const included =
        stroke.tool === 'highlighter' ? activeScope.highlighter : activeScope.pen;
      if (included) strokeEntries.push({ stroke, index });
    });
    const imageEntries = activeScope.image
      ? imageList.map((image, index) => ({ image, index }))
      : [];
    if (strokeEntries.length === 0 && imageEntries.length === 0) return false;
    this.finishActiveGesture();
    this.#selection?.clear();
    const commands = [];
    if (strokeEntries.length) {
      commands.push(new EraseStrokesCommand({ pageIndex, entries: strokeEntries }));
    }
    if (imageEntries.length) {
      commands.push(new RemoveImagesCommand({ pageIndex, entries: imageEntries }));
    }
    this.#history.execute(
      commands.length === 1 ? commands[0] : new CompositeCommand({ pageIndex, commands })
    );
    return true;
  }

  /**
   * 阶段八：删除虚拟页（0 基）后，丢弃该页笔迹，并把后续页/历史/墨迹层页号 -1。
   */
  shiftPageIndexesForDelete(pageIndex) {
    this.finishActiveGesture();
    this.#selection?.clear();
    this.#strokesByPage.delete(pageIndex);
    this.#imagesByPage.delete(pageIndex);
    const next = new Map();
    for (const [oldIndex, list] of this.#strokesByPage) {
      const nextIndex = oldIndex > pageIndex ? oldIndex - 1 : oldIndex;
      for (const stroke of list) stroke.pageIndex = nextIndex;
      next.set(nextIndex, list);
    }
    this.#strokesByPage = next;
    const nextImages = new Map();
    for (const [oldIndex, list] of this.#imagesByPage) {
      const nextIndex = oldIndex > pageIndex ? oldIndex - 1 : oldIndex;
      for (const image of list) image.pageIndex = nextIndex;
      nextImages.set(nextIndex, list);
    }
    this.#imagesByPage = nextImages;
    this.#history.removePage(pageIndex);
    const deletedPageNumber = pageIndex + 1;
    this.#layers.get(deletedPageNumber)?.destroy();
    this.#layers.delete(deletedPageNumber);
    const nextLayers = new Map();
    for (const [pageNumber, layer] of this.#layers) {
      const nextPageNumber = pageNumber > deletedPageNumber ? pageNumber - 1 : pageNumber;
      if (nextPageNumber !== pageNumber) layer.remapPageNumber(nextPageNumber);
      nextLayers.set(nextPageNumber, layer);
    }
    this.#layers = nextLayers;
    for (const layer of this.#layers.values()) layer.syncImages?.();
    this.#notify();
  }

  /** 全文档批注总数（含还没落盘的） */
  get strokeCount() {
    let count = 0;
    for (const list of this.#strokesByPage.values()) count += list.length;
    return count;
  }

  /**
   * 导出可结构化克隆的纯数据批注数组，供 Worker 里的 pdf-lib 写回。
   * 只包含渲染/写入需要的字段，points 仍是 PDF 原生坐标（user space）。
   */
  exportAnnotations() {
    const pages = [];
    const pageIndexes = new Set([...this.#strokesByPage.keys(), ...this.#imagesByPage.keys()]);
    for (const pageIndex of pageIndexes) {
      const list = this.#strokesByPage.get(pageIndex) || [];
      const imageList = this.#imagesByPage.get(pageIndex) || [];
      if (!Array.isArray(list) || (list.length === 0 && imageList.length === 0)) continue;
      pages.push({
        pageIndex,
        strokes: list.map((stroke) => ({
          id: stroke.id,
          tool: stroke.tool,
          style: stroke.style,
          mode: stroke.mode,
          isArrow: !!stroke.isArrow,
          color: stroke.color,
          width: stroke.width,
          opacity: stroke.opacity ?? 1,
          zIndex: stroke.zIndex ?? 0,
          layerOrder: stroke.layerOrder ?? 'pen',
          points: stroke.points.map((point) => ({ x: point.x, y: point.y })),
        })),
        images: serializeAnnotations(imageList),
      });
    }
    pages.sort((a, b) => a.pageIndex - b.pageIndex);
    return pages;
  }

  /** 打开新文档时清空全部笔迹与历史 */
  resetDocument() {
    this.finishActiveGesture();
    this.#selection?.clear();
    this.#contentRevision += 1;
    this.#strokesByPage.clear();
    this.#imagesByPage.clear();
    this.#history.clear();
    for (const layer of this.#layers.values()) layer.resetStrokes();
    for (const layer of this.#layers.values()) layer.syncImages?.();
    this.#notify();
  }

  /* ---------------- 命令的原子操作（annotate-history.js 调用） ---------------- */

  applyAddStroke(pageIndex, stroke, index = null) {
    this.#contentRevision += 1;
    const list = this.#ensureList(pageIndex);
    const top = this.#strokeZ(stroke) >= this.#maxPageZ(pageIndex);
    const at = index == null ? list.length : clamp(index, 0, list.length);
    const appended = at >= list.length;
    if (appended) list.push(stroke);
    else list.splice(at, 0, stroke);
    const layer = this.#layers.get(pageIndex + 1);
    if (layer) {
      // 只有真正位于最顶层的新笔迹才能走“追加到分块末尾”的 O(笔迹) 快速路径；
      // 下置荧光笔等较低层级需要重新按统一 zIndex 排序重画。
      if (appended && top) layer.addStrokeRendering(stroke);
      else layer.restoreStrokesRendering([stroke], { immediate: true });
    }
    this.#notify();
  }

  /* ---------------- 图片批注原子操作（历史命令调用） ---------------- */

  /**
   * UI/适配器新增图片批注：自动排到当前页最上层并进入同一个撤销栈。
   * 注意：导入 PDF 时走 importAnnotations，不经过这里。
   */
  addImageAnnotation(imageOrPayload, { autoZIndex = true } = {}) {
    const image = createImageAnnotation(imageOrPayload);
    if (autoZIndex) {
      image.zIndex = this.#allocateZIndex(image.pageIndex, 'image');
    }
    this.#history.execute(new AddImagesCommand({ pageIndex: image.pageIndex, images: [image] }));
    return image;
  }

  applyAddImages(pageIndex, images) {
    if (!Array.isArray(images) || images.length === 0) return;
    this.#contentRevision += 1;
    const list = this.#ensureImageList(pageIndex);
    for (const image of images) {
      image.pageIndex = pageIndex;
      list.push(image);
    }
    this.#layers.get(pageIndex + 1)?.syncImages?.();
    this.#notify();
  }

  applyRemoveImages(pageIndex, imageIds) {
    const list = this.#imagesByPage.get(pageIndex);
    if (!list || !Array.isArray(imageIds) || imageIds.length === 0) return [];
    this.#contentRevision += 1;
    const removed = [];
    for (const imageId of imageIds) {
      const index = list.findIndex((image) => image.id === imageId);
      if (index < 0) continue;
      removed.push({ image: list[index], index });
      list.splice(index, 1);
    }
    if (removed.length) {
      const layer = this.#layers.get(pageIndex + 1);
      layer?.syncImages?.();
      // 图片是笔迹 z-band 的分界：删掉一张图会让它上方的笔迹落到更低带。
      layer?.rebuildVisibleTilesNow?.();
    }
    this.#notify();
    return removed;
  }

  applyRestoreImages(pageIndex, entries) {
    if (!Array.isArray(entries) || entries.length === 0) return;
    this.#contentRevision += 1;
    const list = this.#ensureImageList(pageIndex);
    const sorted = [...entries].sort((a, b) => a.index - b.index);
    for (const entry of sorted) {
      const at = clamp(entry.index, 0, list.length);
      entry.image.pageIndex = pageIndex;
      list.splice(at, 0, entry.image);
    }
    const layer = this.#layers.get(pageIndex + 1);
    layer?.syncImages?.();
    layer?.rebuildVisibleTilesNow?.();
    this.#notify();
  }

  applyImageSnapshots(pageIndex, changes, which = 'after') {
    if (!Array.isArray(changes) || changes.length === 0) return;
    const zChanged = changes.some(
      (change) => change.before?.zIndex !== change.after?.zIndex
    );
    for (const change of changes) {
      const snapshot = which === 'before' ? change.before : change.after;
      applyImageSnapshot(change.image, snapshot);
    }
    const layer = this.#layers.get(pageIndex + 1);
    layer?.syncImages?.();
    if (zChanged) layer?.rebuildVisibleTilesNow?.();
    this.#contentRevision += 1;
    this.#notify();
  }

  /** 样式/Alt Text 等提交：先更新数据并记录历史，再同步页面图片 DOM。 */
  commitImageChanges(pageIndex, changes) {
    if (!Array.isArray(changes) || changes.length === 0) return;
    for (const change of changes) applyImageSnapshot(change.image, change.after);
    this.#layers.get(pageIndex + 1)?.syncImages?.();
    this.#contentRevision += 1;
    this.#history.record(new ModifyImagesCommand({ pageIndex, changes }));
    this.#notify();
  }

  /**
   * 替换图片批注的图片源（菜单“替换图片”）：位置/尺寸/旋转/层级/Alt 等保持不变，
   * 只替换 imageData 与图片元数据；同样进入历史栈，支持撤销/重做。
   */
  replaceImageSource(imageId, prepared) {
    if (!prepared?.imageData || typeof prepared.imageData.base64 !== 'string') return null;
    let pageIndex = -1;
    let image = null;
    for (const [candidatePage, list] of this.#imagesByPage) {
      const found = list.find((item) => item.id === imageId);
      if (!found) continue;
      pageIndex = candidatePage;
      image = found;
      break;
    }
    if (!image) return null;
    // 内容字段（imageData/meta）仅在替换图片命令中按引用快照，避免普通拖拽复制大段 base64；
    // 撤销时依靠引用还原旧图片，不额外复制图片数据。
    const before = captureImageSnapshot(image, [
      ...IMAGE_SNAPSHOT_FIELDS,
      ...IMAGE_CONTENT_FIELDS,
    ]);
    const previousMeta = image.meta && typeof image.meta === 'object' ? image.meta : {};
    const meta = {
      ...previousMeta,
      originalFileName: prepared.fileName || previousMeta.originalFileName || 'image',
      mimeType: prepared.mimeType || prepared.imageData.mimeType,
      originalMimeType: prepared.originalMimeType || prepared.mimeType || previousMeta.originalMimeType,
      naturalWidth: prepared.naturalWidth || previousMeta.naturalWidth,
      naturalHeight: prepared.naturalHeight || previousMeta.naturalHeight,
    };
    delete meta.placeholder;
    const rect = imageRectForReplacement(
      before.rect,
      prepared.naturalWidth || meta.naturalWidth,
      prepared.naturalHeight || meta.naturalHeight
    );
    const after = {
      ...before,
      rect,
      imageData: { ...prepared.imageData },
      meta,
    };
    applyImageSnapshot(image, after);
    this.#layers.get(pageIndex + 1)?.syncImages?.();
    this.#contentRevision += 1;
    this.#history.record(
      new ModifyImagesCommand({ pageIndex, changes: [{ image, before, after }] })
    );
    this.#notify();
    return image;
  }

  /** 批量新增（克隆命令）：一次插入并只触发一次局部重绘/通知 */
  applyAddStrokes(pageIndex, strokes) {
    if (!Array.isArray(strokes) || strokes.length === 0) return;
    this.#contentRevision += 1;
    const list = this.#ensureList(pageIndex);
    list.push(...strokes);
    const layer = this.#layers.get(pageIndex + 1);
    layer?.restoreStrokesRendering(strokes, {
      immediate: strokes.length <= IMMEDIATE_REDRAW_STROKES,
    });
    this.#notify();
  }

  /**
   * 批量把笔画恢复成某个字段快照（移动/缩放/旋转/颜色/粗细/透明度/镜像共用）。
   * 先按旧几何从索引与分块里移除，再原地更新数据并重新按新几何加回，
   * 因此 AABB 索引、橡皮擦映射和可见分块始终与数据一致。
   */
  applyStrokeSnapshots(pageIndex, changes, which = 'after') {
    if (!Array.isArray(changes) || changes.length === 0) return;
    const zChanged = changes.some(
      (change) => change.before?.zIndex !== change.after?.zIndex
    );
    const layer = this.#layers.get(pageIndex + 1);
    const strokes = changes.map((change) => change.stroke);
    layer?.removeStrokesRendering(strokes, {
      immediate: strokes.length <= IMMEDIATE_REDRAW_STROKES,
    });
    for (const change of changes) {
      const snapshot = which === 'before' ? change.before : change.after;
      applyStrokeSnapshot(change.stroke, snapshot);
    }
    layer?.clearStrokePathCache();
    layer?.restoreStrokesRendering(strokes, {
      immediate: strokes.length <= IMMEDIATE_REDRAW_STROKES,
    });
    if (zChanged) layer?.rebuildVisibleTilesNow?.();
    this.#contentRevision += 1;
    this.#notify();
  }

  applyRemoveStrokes(pageIndex, strokeIds) {
    const list = this.#strokesByPage.get(pageIndex);
    if (!list || !strokeIds.length) return [];
    this.#contentRevision += 1;
    const removed = [];
    const removedStrokes = [];
    for (const strokeId of strokeIds) {
      const index = list.findIndex((stroke) => stroke.id === strokeId);
      if (index < 0) continue;
      removed.push({ stroke: list[index], index });
      removedStrokes.push(list[index]);
      list.splice(index, 1);
    }
    if (removedStrokes.length) {
      this.#layers.get(pageIndex + 1)?.removeStrokesRendering(removedStrokes, {
        immediate: removedStrokes.length <= IMMEDIATE_REDRAW_STROKES,
      });
    }
    this.#notify();
    return removed;
  }

  applyRestoreStrokes(pageIndex, entries) {
    if (!entries?.length) return;
    this.#contentRevision += 1;
    const list = this.#ensureList(pageIndex);
    const sorted = [...entries].sort((a, b) => a.index - b.index);
    const strokes = [];
    for (const entry of sorted) {
      const at = clamp(entry.index, 0, list.length);
      list.splice(at, 0, entry.stroke);
      strokes.push(entry.stroke);
    }
    this.#layers
      .get(pageIndex + 1)
      ?.restoreStrokesRendering(strokes, {
        immediate: strokes.length <= IMMEDIATE_REDRAW_STROKES,
      });
    this.#notify();
  }

  /* ---------------- 指针事件（由 AnnotationPage 转发） ---------------- */

  handlePointerDown(layer, event) {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (!layer.ready) return;
    const tool = this.#tools.active;
    if (tool === 'hand') return;
    if (tool === 'select') {
      this.#onGestureStart?.();
      this.#selection.handlePointerDown(layer, event);
      return;
    }
    if (tool === 'image') {
      event.preventDefault();
      const rect = layer.surface.getBoundingClientRect();
      const [cssX, cssY] = layer.clientToCss(event.clientX, event.clientY, rect);
      const pdf = layer.cssToPdfPoint(cssX, cssY);
      if (!pdf) return;
      // 图片来源（默认占位图/后续替换）由 UI 适配器负责；内核只报告落点，
      // 保持模型/渲染/导出与“上传文件”彻底解耦。
      window.dispatchEvent(
        new CustomEvent('wutong:image-place', {
          detail: {
            pageIndex: layer.pageIndex,
            pdfX: pdf[0],
            pdfY: pdf[1],
            clientX: event.clientX,
            clientY: event.clientY,
          },
        })
      );
      return;
    }
    // 落笔前停掉页面惯性滚动，避免边滑边写导致坐标错位
    this.#onGestureStart?.();
    this.#onInteractionChange?.(true);
    if (tool === 'eraser') {
      if (this.#drawSessions.size > 0) return;
      // 非“多笔同画”：第二根手指一落下就作废本次擦除并交给 viewer 缩放/移动，
      // 否则第一根手指在多指手势中继续移动会把笔迹误擦掉。
      if (this.#eraseSessions.size > 0) {
        if (!this.multiDrawEnabled) {
          this.cancelActiveGestureForMultiTouch();
          return;
        }
      }
      this.#beginErase(layer, event);
      return;
    }
    if (tool !== 'pen' && tool !== 'highlighter') return;
    // 非“多笔同画”模式：同一时间只允许一支笔画，第二指交给 viewer 做缩放/移动
    if (this.#drawSessions.size > 0 && !this.multiDrawEnabled) {
      this.cancelActiveGestureForMultiTouch();
      return;
    }

    event.preventDefault();
    const rect = layer.surface.getBoundingClientRect();
    const pdf = layer.cssToPdf(event.clientX, event.clientY, rect);
    if (!pdf) return;

    const settings = this.#tools[tool];
    const stroke = createInkStroke({
      id: createStrokeId(),
      pageIndex: layer.pageIndex,
      tool,
      settings,
      points: [{ x: pdf[0], y: pdf[1] }],
    });
    const entry = layer.acquireActiveEntry();
    this.#drawSessions.set(event.pointerId, {
      stroke,
      layer,
      entry,
      pointerId: event.pointerId,
      rect,
      start: { x: pdf[0], y: pdf[1] },
    });
    layer.capturePointer(event.pointerId);
    layer.drawActiveStrokeOn(entry, stroke);
  }

  handlePointerMove(layer, event) {
    if (this.#selection?.isHandlingPointer(event.pointerId)) {
      this.#selection.handlePointerMove(layer, event);
      return;
    }
    const draw = this.#drawSessions.get(event.pointerId);
    if (draw && draw.layer === layer) {
      event.preventDefault();
      if (draw.stroke.mode === 'line') {
        const target = layer.cssToPdf(event.clientX, event.clientY, draw.rect);
        if (target) {
          draw.stroke.points = [{ ...draw.start }, { x: target[0], y: target[1] }];
          this.#scheduleActiveDraw();
        }
        return;
      }
      const coalesced =
        typeof event.getCoalescedEvents === 'function' ? event.getCoalescedEvents() : null;
      const samples = coalesced && coalesced.length ? coalesced : [event];
      const points = draw.stroke.points;
      for (const sample of samples) {
        const target = layer.cssToPdf(sample.clientX, sample.clientY, draw.rect);
        if (!target) continue;
        const last = points[points.length - 1];
        const nextX = last.x + (target[0] - last.x) * STREAMLINE;
        const nextY = last.y + (target[1] - last.y) * STREAMLINE;
        if (
          Math.abs(nextX - last.x) < MIN_POINT_STEP &&
          Math.abs(nextY - last.y) < MIN_POINT_STEP
        ) {
          continue;
        }
        points.push({ x: nextX, y: nextY });
      }
      this.#scheduleActiveDraw();
      return;
    }

    const erase = this.#eraseSessions.get(event.pointerId);
    if (erase && erase.layer === layer) {
      event.preventDefault();
      const coalesced =
        typeof event.getCoalescedEvents === 'function' ? event.getCoalescedEvents() : null;
      const samples = coalesced && coalesced.length ? [...coalesced] : [];
      const last = samples[samples.length - 1];
      if (
        !last ||
        last.clientX !== event.clientX ||
        last.clientY !== event.clientY
      ) {
        samples.push(event);
      }
      this.#eraseMove(erase, samples, erase.rect);
    }
  }

  handlePointerUp(layer, event) {
    if (this.#selection?.isHandlingPointer(event.pointerId)) {
      this.#selection.handlePointerUp(layer, event);
      return;
    }
    const draw = this.#drawSessions.get(event.pointerId);
    if (draw && draw.layer === layer) {
      const target = layer.cssToPdf(event.clientX, event.clientY, draw.rect);
      const stroke = draw.stroke;
      if (target) {
        if (stroke.mode === 'line') {
          const dx = target[0] - draw.start.x;
          const dy = target[1] - draw.start.y;
          stroke.points =
            Math.hypot(dx, dy) < MIN_POINT_STEP
              ? [{ ...draw.start }]
              : [{ ...draw.start }, { x: target[0], y: target[1] }];
        } else if (stroke.points.length > 0) {
          const last = stroke.points[stroke.points.length - 1];
          if (Math.hypot(target[0] - last.x, target[1] - last.y) > MIN_POINT_STEP) {
            stroke.points.push({ x: target[0], y: target[1] });
          }
        }
      }
      this.#finishDraw(draw, true);
      return;
    }

    const erase = this.#eraseSessions.get(event.pointerId);
    if (erase && erase.layer === layer) {
      this.#finishErase(erase);
    }
  }

  handlePointerCancel(layer, event) {
    if (this.#selection?.isHandlingPointer(event.pointerId)) {
      this.#selection.handlePointerCancel(layer, event);
      return;
    }
    const draw = this.#drawSessions.get(event.pointerId);
    if (draw && draw.layer === layer) {
      this.#finishDraw(draw, false);
      return;
    }
    const erase = this.#eraseSessions.get(event.pointerId);
    if (erase && erase.layer === layer) {
      this.#finishErase(erase);
    }
  }

  /** 中断当前所有手势（捏合缩放 / 视图变化 / 切模式 / 换工具时调用） */
  cancelActiveStroke() {
    this.finishActiveGesture();
  }

  /**
   * 多指手势开始：取消当前绘制，并“回滚”本次尚未提交的擦除批次。
   * 与 cancelActiveStroke 不同：擦除不能提交成撤销命令，否则多指缩放时会把笔迹擦掉。
   */
  cancelActiveGestureForMultiTouch() {
    for (const draw of [...this.#drawSessions.values()]) this.#finishDraw(draw, false);
    this.#abortEraseForMultiTouch();
    this.#selection?.cancelGesture();
    this.#endInteractionIfIdle();
  }

  #abortEraseForMultiTouch() {
    const batch = this.#eraseBatch;
    for (const session of [...this.#eraseSessions.values()]) {
      this.#eraseSessions.delete(session.pointerId);
      session.layer.releasePointer(session.pointerId);
      session.layer.releaseActiveEntry(session.entry);
    }
    this.#eraseBatch = null;
    if (!batch) return;
    if (batch.mode === 'area') {
      const pageIndex = batch.layer.pageIndex;
      const list = this.#ensureList(pageIndex);
      const pieces = list.filter((stroke) => batch.pieces.has(stroke));
      if (pieces.length) {
        for (let i = list.length - 1; i >= 0; i -= 1) {
          if (batch.pieces.has(list[i])) list.splice(i, 1);
        }
        batch.layer.removeStrokesRendering(pieces, { immediate: true });
      }
      const entries = [...batch.originals.values()].sort((a, b) => a.index - b.index);
      const restored = [];
      for (const entry of entries) {
        entry.stroke.pageIndex = pageIndex;
        list.splice(Math.min(entry.index, list.length), 0, entry.stroke);
        restored.push(entry.stroke);
      }
      if (restored.length) batch.layer.restoreStrokesRendering(restored, { immediate: true });
      this.#notify();
      return;
    }
    if (batch.deleted.size > 0 || batch.images.size > 0) {
      const list = this.#ensureList(batch.layer.pageIndex);
      const entries = [...batch.deleted.values()].sort((a, b) => a.index - b.index);
      const restored = [];
      for (const entry of entries) {
        entry.stroke.pageIndex = batch.layer.pageIndex;
        list.splice(Math.min(entry.index, list.length), 0, entry.stroke);
        restored.push(entry.stroke);
      }
      batch.layer.restoreStrokesRendering(restored);
      if (batch.images.size > 0) {
        const imageList = this.#ensureImageList(batch.layer.pageIndex);
        const imageEntries = [...batch.images.values()].sort((a, b) => a.index - b.index);
        for (const entry of imageEntries) {
          entry.image.pageIndex = batch.layer.pageIndex;
          imageList.splice(Math.min(entry.index, imageList.length), 0, entry.image);
        }
        batch.layer.syncImages();
        batch.layer.rebuildVisibleTilesNow();
      }
      this.#notify();
    }
  }

  finishActiveGesture() {
    for (const draw of [...this.#drawSessions.values()]) this.#finishDraw(draw, false);
    for (const session of [...this.#eraseSessions.values()]) this.#finishErase(session);
    this.#selection?.cancelGesture();
    this.#endInteractionIfIdle();
  }

  finishActiveForLayer(layer) {
    for (const draw of [...this.#drawSessions.values()]) {
      if (draw.layer === layer) this.#finishDraw(draw, false);
    }
    for (const session of [...this.#eraseSessions.values()]) {
      if (session.layer === layer) this.#finishErase(session);
    }
    if (this.#selection?.hasActiveGesture) this.#selection.cancelGesture();
  }

  /** 该页当前是否有进行中的绘制/擦除手势（搬取景区域前要检查） */
  hasActiveGestureFor(layer) {
    for (const draw of this.#drawSessions.values()) {
      if (draw.layer === layer) return true;
    }
    for (const session of this.#eraseSessions.values()) {
      if (session.layer === layer) return true;
    }
    if (this.#selection?.hasActiveGesture) return true;
    return false;
  }

  canChangeRegion(layer) {
    return !this.hasActiveGestureFor(layer);
  }
  /* ---------------- 橡皮擦 ---------------- */

  #beginErase(layer, event) {
    event.preventDefault();
    const rect = layer.surface.getBoundingClientRect();
    const mode = this.#tools.eraser.mode === 'area' ? 'area' : 'stroke';
    // 多指同擦时共用同一个批次：所有手指删掉的笔画最后合成一条撤销命令
    if (!this.#eraseBatch || this.#eraseBatch.layer !== layer || this.#eraseBatch.mode !== mode) {
      const list = this.#strokesByPage.get(layer.pageIndex) ?? [];
      const orderSnapshot = new Map();
      for (let i = 0; i < list.length; i++) orderSnapshot.set(list[i].id, i);
      if (mode === 'area') {
        this.#eraseBatch = {
          mode,
          layer,
          orderSnapshot,
          originals: new Map(),
          pieces: new Set(),
          lineage: new Map(),
          active: 0,
        };
      } else {
        const imageList = this.#imagesByPage.get(layer.pageIndex) ?? [];
        const imageOrderSnapshot = new Map();
        for (let i = 0; i < imageList.length; i++) imageOrderSnapshot.set(imageList[i].id, i);
        this.#eraseBatch = {
          mode,
          layer,
          deleted: new Map(),
          orderSnapshot,
          images: new Map(),
          imageOrderSnapshot,
          active: 0,
        };
      }
    }
    this.#eraseBatch.active += 1;
    const session = {
      layer,
      entry: layer.acquireActiveEntry(),
      pointerId: event.pointerId,
      rect,
    };
    this.#eraseSessions.set(event.pointerId, session);
    layer.capturePointer(event.pointerId);
    this.#eraseAt(session, event.clientX, event.clientY, rect);
  }

  #eraseHits(session, cssX, cssY, radius) {
    const batch = this.#eraseBatch;
    if (!batch || batch.layer !== session.layer) return;
    if (batch.mode !== 'stroke') return;
    const layer = session.layer;
    const scope = this.getScope('eraser');
    // 直接复用历史 AABB 索引做命中，不再构建/读取整页 ID 画布：
    // 首次擦除也不必等整页映射绘制完成，低端机上“按下即擦”更跟手。
    const hits = layer
      .hitTestEraser(cssX, cssY, radius)
      .filter((stroke) =>
        stroke.tool === 'highlighter' ? scope.highlighter : scope.pen
      );

    const list = this.#strokesByPage.get(layer.pageIndex) ?? [];
    const removed = [];
    for (const stroke of hits) {
      if (batch.deleted.has(stroke.id)) continue; // 已被另一根手指擦掉
      const index = list.findIndex((item) => item.id === stroke.id);
      if (index < 0) continue;
      batch.deleted.set(stroke.id, {
        stroke,
        index: batch.orderSnapshot.get(stroke.id) ?? index,
      });
      removed.push(stroke);
    }
    if (removed.length) {
      const current = removed
        .map((stroke) => ({ stroke, index: list.findIndex((item) => item.id === stroke.id) }))
        .filter((entry) => entry.index >= 0)
        .sort((a, b) => b.index - a.index);
      for (const entry of current) list.splice(entry.index, 1);
      // 橡皮擦拖动：命中后立即在当前帧内局部重画被擦区域，笔迹不会等异步分块
      layer.removeStrokesRendering(removed, { immediate: true });
    }

    // 图片批注作用域：开启后橡皮擦靠近/划过图片即移除（同样进入撤销栈）。
    let removedImages = 0;
    if (scope.image) {
      const imageList = this.#imagesByPage.get(layer.pageIndex) ?? [];
      for (const image of [...(layer.images || [])]) {
        if (batch.images.has(image.id)) continue;
        const frame = imageAnnotationCssFrame(image, layer);
        if (!imageFrameHitsCircle(frame, cssX, cssY, radius)) continue;
        const index = imageList.findIndex((item) => item.id === image.id);
        if (index < 0) continue;
        batch.images.set(image.id, {
          image,
          index: batch.imageOrderSnapshot.get(image.id) ?? index,
        });
        imageList.splice(index, 1);
        removedImages += 1;
      }
      if (removedImages > 0) {
        layer.syncImages();
        // 图片是笔迹 z-band 的分界，删图后需要把可见分块按新 band 重排。
        layer.rebuildVisibleTilesNow();
      }
    }
    // 拖动擦除过程中不刷新 UI（最后一根手指抬起、命令进栈时统一通知），减少每帧 DOM 写入
  }

  /**
   * 面积擦除单次落点：用方形范围切割命中的笔迹，笔迹被截成多段时拆成多笔。
   * 只处理笔迹（普通笔/荧光笔受作用域控制）；面积模式不擦图片。
   */
  #eraseAreaAt(session, cssX, cssY, radiusCss) {
    const batch = this.#eraseBatch;
    if (!batch || batch.mode !== 'area' || batch.layer !== session.layer) return;
    const layer = session.layer;
    const radius = Math.max(1, Number(radiusCss) || 1);
    const cssRect = {
      x: cssX - radius,
      y: cssY - radius,
      width: radius * 2,
      height: radius * 2,
    };
    const candidates = [...layer.strokesInCssRect(cssRect)];
    if (!candidates.length) return;
    const p1 = layer.cssToPdfPoint(cssRect.x, cssRect.y);
    const p2 = layer.cssToPdfPoint(cssRect.x + cssRect.width, cssRect.y + cssRect.height);
    if (!p1 || !p2) return;
    const pdfRect = {
      minX: Math.min(p1[0], p2[0]),
      minY: Math.min(p1[1], p2[1]),
      maxX: Math.max(p1[0], p2[0]),
      maxY: Math.max(p1[1], p2[1]),
    };
    const scope = this.getScope('eraser');
    const list = this.#strokesByPage.get(layer.pageIndex) ?? [];

    for (const stroke of candidates) {
      const included = stroke.tool === 'highlighter' ? scope.highlighter : scope.pen;
      if (!included) continue;
      const index = list.indexOf(stroke);
      if (index < 0) continue;
      const remaining = splitStrokeByAreaRects(stroke, [pdfRect]);
      if (!remaining) continue;
      const source = batch.lineage.get(stroke.id) || stroke;
      if (!batch.originals.has(source.id)) {
        batch.originals.set(source.id, {
          stroke: source,
          index: batch.orderSnapshot.get(source.id) ?? index,
        });
      }
      batch.pieces.delete(stroke);
      batch.lineage.delete(stroke.id);
      const pieces = remaining.map((piece) => ({
        ...stroke,
        id: createStrokeId(),
        pageIndex: layer.pageIndex,
        points: piece.points,
        isArrow: !!stroke.isArrow && piece.hasEnd,
        zIndex: stroke.zIndex,
      }));
      for (const piece of pieces) {
        batch.pieces.add(piece);
        batch.lineage.set(piece.id, source);
      }
      const dirty = session.areaDirtyBoxes || (session.areaDirtyBoxes = []);
      dirty.push(layer.pdfBoxToCssRect(computeStrokeBBox(stroke), 2));
      for (const piece of pieces) {
        dirty.push(layer.pdfBoxToCssRect(computeStrokeBBox(piece), 2));
      }
      list.splice(index, 1, ...pieces);
      // 只更新索引/顺序，真正的同步局部重建在本次指针事件末尾统一执行。
      layer.removeStrokesRendering([stroke], { skipPaint: true });
      if (pieces.length) layer.restoreStrokesRendering(pieces, { skipPaint: true });
    }
  }

  #flushAreaDirty(session) {
    const boxes = session.areaDirtyBoxes;
    if (!boxes?.length) return;
    session.areaDirtyBoxes = [];
    session.layer.rebuildTilesInCssRectsNow(boxes);
  }

  #eraseAt(session, clientX, clientY, rect) {
    const batch = this.#eraseBatch;
    if (!batch || batch.layer !== session.layer) return;
    const layer = session.layer;
    const [cssX, cssY] = layer.clientToCss(clientX, clientY, rect);
    const isArea = batch.mode === 'area';
    const radius = isArea ? this.#tools.eraser.areaRadius : this.#tools.eraser.radius;
    layer.drawEraserCursorOn(
      session.entry,
      cssX,
      cssY,
      radius,
      isArea
        ? { shape: 'square', cornerRadius: this.#tools.eraser.areaCornerRadius }
        : null
    );
    session.lastCssX = cssX;
    session.lastCssY = cssY;
    if (isArea) {
      this.#eraseAreaAt(session, cssX, cssY, radius);
      this.#flushAreaDirty(session);
    } else {
      this.#eraseHits(session, cssX, cssY, radius);
    }
  }

  /** 橡皮擦移动：沿上一个点到当前点的路径插值命中，快速划过也不会漏擦 */
  #eraseMove(session, samples, rect) {
    const batch = this.#eraseBatch;
    if (!batch || batch.layer !== session.layer) return;
    const layer = session.layer;
    const isArea = batch.mode === 'area';
    const radius = isArea ? this.#tools.eraser.areaRadius : this.#tools.eraser.radius;
    const step = Math.max(isArea ? 4 : 2, radius * (isArea ? 0.5 : 0.75));
    let cursor = null;
    for (const sample of samples) {
      const [cssX, cssY] = layer.clientToCss(sample.clientX, sample.clientY, rect);
      const lastX = session.lastCssX ?? cssX;
      const lastY = session.lastCssY ?? cssY;
      const distance = Math.hypot(cssX - lastX, cssY - lastY);
      const steps = Math.min(80, Math.max(1, Math.ceil(distance / step)));
      for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        const x = lastX + (cssX - lastX) * t;
        const y = lastY + (cssY - lastY) * t;
        if (isArea) this.#eraseAreaAt(session, x, y, radius);
        else this.#eraseHits(session, x, y, radius);
      }
      session.lastCssX = cssX;
      session.lastCssY = cssY;
      cursor = { x: cssX, y: cssY };
    }
    if (isArea) this.#flushAreaDirty(session);
    if (cursor) {
      layer.drawEraserCursorOn(
        session.entry,
        cursor.x,
        cursor.y,
        radius,
        isArea
          ? { shape: 'square', cornerRadius: this.#tools.eraser.areaCornerRadius }
          : null
      );
    }
  }

  #finishErase(session) {
    if (!session) return;
    this.#eraseSessions.delete(session.pointerId);
    session.layer.releasePointer(session.pointerId);
    session.layer.releaseActiveEntry(session.entry);

    const batch = this.#eraseBatch;
    if (!batch) return;
    batch.active -= 1;
    if (batch.active > 0) return; // 还有手指在擦，命令等全部抬起再记
    this.#eraseBatch = null;
    if (batch.mode === 'area') {
      const pageIndex = batch.layer.pageIndex;
      const commands = [];
      if (batch.originals.size > 0) {
        const entries = [...batch.originals.values()].sort((a, b) => a.index - b.index);
        commands.push(new EraseStrokesCommand({ pageIndex, entries }));
      }
      const list = this.#strokesByPage.get(pageIndex) ?? [];
      const added = list.filter((stroke) => batch.pieces.has(stroke));
      if (added.length > 0) {
        commands.push(new AddStrokesCommand({ pageIndex, strokes: added }));
      }
      if (commands.length > 0) {
        this.#history.record(
          commands.length === 1
            ? commands[0]
            : new CompositeCommand({ pageIndex, commands })
        );
        this.#contentRevision += 1;
        this.#notify();
      }
      this.#endInteractionIfIdle();
      return;
    }
    if (batch.deleted.size > 0 || batch.images.size > 0) {
      const commands = [];
      if (batch.deleted.size > 0) {
        const entries = [...batch.deleted.values()].sort((a, b) => a.index - b.index);
        commands.push(new EraseStrokesCommand({ pageIndex: batch.layer.pageIndex, entries }));
      }
      if (batch.images.size > 0) {
        const entries = [...batch.images.values()].sort((a, b) => a.index - b.index);
        commands.push(new RemoveImagesCommand({ pageIndex: batch.layer.pageIndex, entries }));
      }
      this.#history.record(
        commands.length === 1
          ? commands[0]
          : new CompositeCommand({ pageIndex: batch.layer.pageIndex, commands })
      );
      // 拖动过程中不刷 UI；抬笔把命令记入历史后统一通知一次：
      // 导出/未保存状态与撤销按钮都要立刻反映“已经擦除”这一改动。
      this.#contentRevision += 1;
      this.#notify();
    }
    this.#endInteractionIfIdle();
  }

  /* ---------------- 内部 ---------------- */

  #ensureList(pageIndex) {
    let list = this.#strokesByPage.get(pageIndex);
    if (!list) {
      list = [];
      this.#strokesByPage.set(pageIndex, list);
    }
    return list;
  }

  #ensureImageList(pageIndex) {
    let list = this.#imagesByPage.get(pageIndex);
    if (!list) {
      list = [];
      this.#imagesByPage.set(pageIndex, list);
    }
    return list;
  }

  #strokeZ(stroke) {
    const value = Number(stroke?.zIndex);
    return Number.isFinite(value) ? value : 0;
  }

  #imageZ(image) {
    const value = Number(image?.zIndex);
    return Number.isFinite(value) ? value : 0;
  }

  /** 当前页所有批注（笔迹 + 图片）的最大统一层级。 */
  #maxPageZ(pageIndex) {
    let max = -Infinity;
    for (const stroke of this.#strokesByPage.get(pageIndex) || []) {
      max = Math.max(max, this.#strokeZ(stroke));
    }
    for (const image of this.#imagesByPage.get(pageIndex) || []) {
      max = Math.max(max, this.#imageZ(image));
    }
    return max;
  }

  /**
   * 新内容默认追加到最顶层。荧光笔保留“叠放：下方”设置时，按当前实际层级
   * 动态插入：位于所有图片之上、当前位于图片之上的全部笔迹之下；
   * 若图片本身盖在旧笔记上，则新荧光笔落在图片之上，旧笔记仍在图片下方（不移动旧批注）。
   */
  #allocateZIndex(pageIndex, tool) {
    if (tool === 'highlighter' && this.#tools.highlighter.layerOrder === 'below') {
      const strokes = this.#strokesByPage.get(pageIndex) || [];
      const images = this.#imagesByPage.get(pageIndex) || [];
      let maxImageZ = -Infinity;
      for (const image of images) {
        maxImageZ = Math.max(maxImageZ, this.#imageZ(image));
      }
      if (Number.isFinite(maxImageZ)) {
        // 只看“当前确实位于图片上方”的笔迹；位于图片下方的旧笔记保持不动。
        let minAboveImageZ = Infinity;
        for (const stroke of strokes) {
          const z = this.#strokeZ(stroke);
          if (z > maxImageZ && z < minAboveImageZ) minAboveImageZ = z;
        }
        if (Number.isFinite(minAboveImageZ)) {
          return maxImageZ + (minAboveImageZ - maxImageZ) / 2;
        }
        const max = this.#maxPageZ(pageIndex);
        return Number.isFinite(max) ? max + 0.5 : maxImageZ + 0.5;
      }
      // 页面没有图片：下方 = 全部笔迹下方。
      let minStrokeZ = Infinity;
      for (const stroke of strokes) {
        minStrokeZ = Math.min(minStrokeZ, this.#strokeZ(stroke));
      }
      if (Number.isFinite(minStrokeZ)) return minStrokeZ - 0.5;
      return 0;
    }
    const max = this.#maxPageZ(pageIndex);
    return Number.isFinite(max) ? max + 1 : 0;
  }

  #scheduleActiveDraw() {
    if (this.#drawRaf) return;
    this.#drawRaf = requestAnimationFrame(() => {
      this.#drawRaf = 0;
      // 多笔同画时每帧把所有进行中的笔画各画到自己的实时层
      for (const session of this.#drawSessions.values()) {
        session.layer.drawActiveStrokeOn(session.entry, session.stroke);
      }
    });
  }

  #endInteractionIfIdle() {
    if (this.#drawSessions.size === 0 && this.#eraseSessions.size === 0) {
      this.#onInteractionChange?.(false);
    }
  }
  #finishDraw(draw, commit) {
    if (!draw) return;
    this.#drawSessions.delete(draw.pointerId);
    draw.layer.releasePointer(draw.pointerId);
    draw.layer.releaseActiveEntry(draw.entry);

    if (!commit) {
      this.#endInteractionIfIdle();
      return;
    }
    const stroke = draw.stroke;
    if (!stroke.points.length) {
      this.#endInteractionIfIdle();
      return;
    }
    const pageIndex = stroke.pageIndex;
    stroke.zIndex = this.#allocateZIndex(pageIndex, stroke.tool);
    const list = this.#ensureList(pageIndex);
    this.#history.execute(new AddStrokeCommand({ pageIndex, stroke, index: list.length }));
    this.#endInteractionIfIdle();
  }
  /* ---------------- UI 订阅 / 调试 ---------------- */

  /** @param {() => void} listener */
  subscribe(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #notify() {
    try {
      this.#selection?.syncAfterContentChange();
    } catch (error) {
      console.error('[annotate] 同步选区状态失败', error);
    }
    for (const listener of [...this.#listeners]) {
      try {
        listener();
      } catch {
        // UI 异常不影响数据
      }
    }
  }

  stats() {
    let strokes = 0;
    for (const list of this.#strokesByPage.values()) strokes += list.length;
    return {
      activeTool: this.#tools.active,
      tools: this.getToolState(),
      pages: this.#layers.size,
      strokes,
      activeGesture: this.#drawSessions.size > 0 || this.#eraseSessions.size > 0,
      selection: this.#selection?.getSelectionState() ?? null,
      history: { undo: this.#history.undoCount, redo: this.#history.redoCount },
      layers: [...this.#layers.values()].map((layer) => layer.stats()),
    };
  }

  /** 调试：直接对某页做一次橡皮擦命中检测（不修改数据） */
  debugEraserHit(pageNumber, cssX, cssY, radiusCss) {
    const layer = this.#layers.get(pageNumber);
    if (!layer) return null;
    const circleRect = {
      x: cssX - radiusCss,
      y: cssY - radiusCss,
      width: radiusCss * 2,
      height: radiusCss * 2,
    };
    const indexed = [...layer.strokesInCssRect(circleRect)].map((stroke) => ({
      id: stroke.id,
      distPdf: (() => {
        const pdf = layer.cssToPdfPoint(cssX, cssY);
        return pdf ? +strokeHitDistanceJs(stroke, pdf[0], pdf[1]).toFixed(3) : null;
      })(),
    }));
    return {
      ready: layer.ready,
      map: layer.stats().eraserMap,
      index: layer.debugIndex(),
      cssPoint: [cssX, cssY],
      pdfPoint: layer.cssToPdfPoint(cssX, cssY),
      pdfRadius: radiusCss / layer.viewport.scale,
      strokesInRect: indexed,
      hits: layer.hitTestEraser(cssX, cssY, radiusCss).map((stroke) => stroke.id),
      allStrokes: this.getStrokes(pageNumber - 1).map((stroke) => ({ id: stroke.id, tool: stroke.tool, style: stroke.style })),
    };
  }
}

/** 调试辅助：点到折线距离（避免额外 import 名字冲突） */
function strokeHitDistanceJs(stroke, x, y) {
  const points = stroke.points;
  let best = Infinity;
  for (let i = 1; i < points.length; i++) {
    const x1 = points[i - 1].x;
    const y1 = points[i - 1].y;
    const x2 = points[i].x;
    const y2 = points[i].y;
    const dx = x2 - x1;
    const dy = y2 - y1;
    const lengthSq = dx * dx + dy * dy;
    let t = 0;
    if (lengthSq > 0) t = Math.min(1, Math.max(0, ((x - x1) * dx + (y - y1) * dy) / lengthSq));
    const px = x1 + t * dx;
    const py = y1 + t * dy;
    best = Math.min(best, Math.hypot(x - px, y - py));
  }
  if (points.length === 1) best = Math.hypot(points[0].x - x, points[0].y - y);
  return best;
}
