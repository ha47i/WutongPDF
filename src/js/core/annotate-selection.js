/**
 * annotate-selection.js —— 选择模式：区域选择、描边/外接框、变换预览与批量操作菜单。
 *
 * 性能约定：
 *   - 区域命中先走页面的 AABB 网格粗筛，再对少量候选逐段精确检测；
 *   - 描边/外接框只在选区、视图或批量样式变化时重绘；
 *   - 拖动/缩放/旋转时先在页面索引里临时隐藏原笔画，再用 CSS 变换预览覆盖层，
 *     每帧只更新位置/尺寸，不重画整页历史分块；
 *   - 菜单是挂到 body 的 fixed 浮层，只在选区/视口变化时定位，拖动期间不参与布局；
 *   - 所有真正的数据改动都通过命令对象进入历史栈，支持撤销/重做。
 */

import {
  computeStrokeBBox,
  createStrokeId,
  drawInkStroke,
  invalidateStrokeBBox,
} from './annotate-tools.js';
import {
  AddImagesCommand,
  AddStrokesCommand,
  CompositeCommand,
  EraseStrokesCommand,
  MoveAnnotationsCommand,
  ModifyImagesCommand,
  ModifyStrokesCommand,
  RemoveImagesCommand,
} from './annotate-history.js';
import {
  appendPathPoint,
  normalizeRect,
  polygonBounds,
  strokeHitsPolygon,
  strokeHitsRect,
} from './annotate-selection-geometry.js';
import {
  applyImageSnapshot,
  captureImageSnapshot,
  createImageId,
  imageAnnotationContainsPoint,
  imageAnnotationCssFrame,
  imageAnnotationHitsRegion,
  imageFrameAabb,
  imageFrameCorners,
  imageFrameToPdf,
  imageFrameHitsPolygon,
  imageFrameHitsRect,
  mapImageFrameThroughSelection,
  sameImageSnapshot,
} from './image-annotation.js';

const SELECTION_PAD_CSS = 2;
const HALO_EXTRA_CSS = 4;
const MENU_MARGIN = 8;
const MENU_GAP = 8;
const HANDLE_HIT_RADIUS = 11;
const MIN_SELECTION_DRAG = 4;
const MIN_RESIZE_CSS = 8;
const MIN_LASSO_POINTS = 3;
const MAX_OVERLAY_PIXELS = 8_000_000;
// 选区很大时，开始拖动只把旧笔画标脏交给切片队列，避免 pointerdown 时一次性同步重画很多分块。
const IMMEDIATE_HIDE_LIMIT = 200;

const SNAPSHOT_FIELDS = ['color', 'width', 'opacity', 'style', 'mode', 'isArrow', 'zIndex'];

/** 供命令、预览与历史栈共用的可修改字段快照 */
export function captureStrokeSnapshot(stroke, keys = null) {
  const fields = keys || ['points', ...SNAPSHOT_FIELDS];
  const snapshot = {};
  for (const key of fields) {
    if (key === 'points') {
      snapshot.points = stroke.points.map((point) => ({ x: point.x, y: point.y }));
    } else {
      snapshot[key] = stroke[key];
    }
  }
  return snapshot;
}

export function applyStrokeSnapshot(stroke, snapshot) {
  if (!stroke || !snapshot) return;
  invalidateStrokeBBox(stroke);
  if (Array.isArray(snapshot.points)) {
    stroke.points = snapshot.points.map((point) => ({ x: point.x, y: point.y }));
  }
  for (const key of SNAPSHOT_FIELDS) {
    if (key in snapshot) stroke[key] = snapshot[key];
  }
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function formatNumber(value, digits = 2) {
  return Number(value).toFixed(digits).replace(/\.?0+$/, '');
}

function sameSnapshot(a, b) {
  if (!a || !b) return false;
  for (const key of SNAPSHOT_FIELDS) {
    if (a[key] !== b[key]) return false;
  }
  if (a.points.length !== b.points.length) return false;
  for (let i = 0; i < a.points.length; i++) {
    if (a.points[i].x !== b.points[i].x || a.points[i].y !== b.points[i].y) return false;
  }
  return true;
}

function translateSnapshot(snapshot, dx, dy) {
  return {
    ...snapshot,
    points: snapshot.points.map((point) => ({ x: point.x + dx, y: point.y + dy })),
  };
}

function rectContains(outer, inner) {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  );
}

function frameFromAxisRect(rect, rotation = 0) {
  return {
    cx: rect.x + rect.width / 2,
    cy: rect.y + rect.height / 2,
    width: rect.width,
    height: rect.height,
    rotation,
  };
}

function axisRectOfFrame(frame) {
  if (!frame) return null;
  const cos = Math.cos(frame.rotation || 0);
  const sin = Math.sin(frame.rotation || 0);
  const hw = frame.width / 2;
  const hh = frame.height / 2;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
    const x = frame.cx + cos * hw * sx - sin * hh * sy;
    const y = frame.cy + sin * hw * sx + cos * hh * sy;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/**
 * 缩放后笔迹粗细重新按拖拽比例计算，并对齐现有粗细滑块的最小分度。
 * 非等比缩放时使用几何平均倍率，保证同一笔画的线宽在任意方向都一致。
 */
export function scaledStrokeWidth(baseWidth, tool, scale, limits) {
  const width = Number(baseWidth) || 1;
  const factor = Number.isFinite(Number(scale)) && Number(scale) > 0 ? Number(scale) : 1;
  const min = Number.isFinite(Number(limits?.min)) ? Number(limits.min) : 0.5;
  const max = Number.isFinite(Number(limits?.max)) ? Number(limits.max) : 20;
  const step = Number.isFinite(Number(limits?.step)) && Number(limits.step) > 0 ? Number(limits.step) : 0.5;
  const quantized = Math.round((width * factor) / step) * step;
  return clamp(Number(quantized.toFixed(4)), min, max);
}

const MENU_ITEMS = [
  { action: 'resize-ratio', label: '定比缩放', title: '拖拽四角等比例缩放' },
  { action: 'resize-free', label: '自由缩放', title: '拖拽四角或四边中点自由缩放' },
  { action: 'rotate', label: '旋转', title: '拖动右下角调整点旋转' },
  { action: 'clone', label: '克隆', title: '复制选中批注并向右下方偏移' },
  { action: 'toggle-dash', label: '虚/实线', title: '切换选中笔迹的线型' },
  { action: 'color', label: '颜色', title: '分别调整选中笔迹与荧光笔的颜色' },
  { action: 'width', label: '粗细', title: '分别调整选中笔迹与荧光笔的粗细' },
  { action: 'opacity', label: '透明度', title: '调整选中荧光笔或图片的透明度' },
  { action: 'layer-up', label: '上移', title: '将选中批注上移一层（跨笔迹/图片统一层级）' },
  { action: 'layer-down', label: '下移', title: '将选中批注下移一层（跨笔迹/图片统一层级）' },
  { action: 'move-prev', label: '移到上页', title: '把选中批注移动到上一页（保持位置）' },
  { action: 'move-next', label: '移到下页', title: '把选中批注移动到下一页（保持位置）' },
  { action: 'move-page', label: '指定页', title: '把选中批注移动到指定页（保持位置）' },
  { action: 'replace-image', label: '替换图片', title: '选择本地图片替换选中图片的图片内容' },
  { action: 'alt-text', label: '替换文字', title: '编辑选中图片的 Alt Text / 替换文字' },
  { action: 'mirror-horizontal', label: '水平镜像', title: '以选区中心水平镜像' },
  { action: 'mirror-vertical', label: '垂直镜像', title: '以选区中心垂直镜像' },
  { action: 'delete', label: '删除', title: '删除选中批注', danger: true },
  { action: 'hide-menu', label: '隐藏菜单', title: '收起选区操作菜单' },
];

export class AnnotateSelection {
  #annotator;
  /** @type {Set<object>} 选中的笔画对象；始终保持页面中的叠放顺序 */
  #selected = new Set();
  /** @type {Set<object>} 选中的图片批注 */
  #selectedImages = new Set();
  /** 当前选区的定向外接框 {cx,cy,width,height,rotation}；旋转提交后保持方向直到重新选区 */
  #frame = null;
  #menuVisible = false;
  #expandHintShown = false;
  #pageIndex = -1;
  #layer = null;
  #root = null;
  #box = null;
  #canvas = null;
  #ctx = null;
  #handles = null;
  #marqueeSvg = null;
  #marqueeRect = null;
  #marqueePath = null;
  #menu = null;
  #popover = null;
  #popoverTarget = 'color';
  #popoverGroup = 'pen';
  #transformMode = null;
  #gesture = null;
  #stylePreview = null;
  #previewRaf = 0;
  #layoutRaf = 0;
  #menuShowTimer = 0;
  #internal = false;
  #interactionBusy = false;
  #destroyed = false;

  constructor(annotator) {
    if (!annotator) throw new Error('AnnotateSelection 需要 annotator');
    this.#annotator = annotator;
    if (typeof document !== 'undefined') {
      this.#buildMenu();
      this.#buildStylePopover();
      this.#bindGlobalEvents();
    }
  }

  /* ---------------- 只读状态 ---------------- */

  get count() {
    return this.#selected.size + this.#selectedImages.size;
  }

  get pageIndex() {
    return this.#pageIndex;
  }

  get transformMode() {
    return this.#transformMode;
  }

  get hasActiveGesture() {
    return !!this.#gesture;
  }

  get selectedStrokes() {
    return [...this.#selected];
  }

  get selectedImages() {
    return [...this.#selectedImages];
  }

  hasImageId(imageId) {
    for (const image of this.#selectedImages) {
      if (image.id === imageId) return true;
    }
    return false;
  }

  #hasSelection() {
    return this.#selected.size > 0 || this.#selectedImages.size > 0;
  }

  #selectScope() {
    return (
      this.#annotator.getScope?.('select') ?? { pen: true, highlighter: true, image: false }
    );
  }

  getSelectionState() {
    const layer = this.#resolveLayer(false);
    const frame = layer ? this.#getSelectionFrame() : null;
    const rect = frame ? { ...axisRectOfFrame(frame), rotation: frame.rotation } : null;
    const counts = { pen: 0, highlighter: 0 };
    for (const stroke of this.#selected) counts[stroke.tool === 'highlighter' ? 'highlighter' : 'pen'] += 1;
    return {
      count: this.#selected.size + this.#selectedImages.size,
      pen: counts.pen,
      highlighter: counts.highlighter,
      images: this.#selectedImages.size,
      pageIndex: this.#pageIndex,
      transformMode: this.#transformMode,
      rect: rect ? { ...rect } : null,
      ids: [
        ...[...this.#selected].map((stroke) => stroke.id),
        ...[...this.#selectedImages].map((image) => image.id),
      ],
      activeGesture: this.hasActiveGesture,
    };
  }

  /** 选区手势/样式预览期间通知内核暂停后台渲染；状态未变化不重复通知 */
  #syncInteractionBusy() {
    const busy = !!this.#gesture || !!this.#stylePreview;
    if (busy === this.#interactionBusy) return;
    this.#interactionBusy = busy;
    this.#annotator.setSelectionInteraction?.(busy);
  }

  /* ---------------- 外部生命周期 ---------------- */

  /** 切线工具/退出批注/换文档时调用 */
  clear() {
    this.cancelGesture();
    this.#cancelStylePreview();
    this.#closeStylePopover();
    this.#selected.clear();
    this.#selectedImages.clear();
    this.#frame = null;
    this.#pageIndex = -1;
    this.#layer = null;
    this.#transformMode = null;
    this.#expandHintShown = false;
    this.#hideMenu();
    if (this.#root) this.#root.classList.add('is-empty');
    this.#updateMenuState();
    this.#syncInteractionBusy();
  }

  /** 取消当前拖拽或样式预览（撤销/重做、视图变化、换工具前调用） */
  cancelPendingInteraction() {
    this.cancelGesture();
    this.#cancelStylePreview();
    this.#closeStylePopover();
    this.#syncInteractionBusy();
  }

  cancelGesture() {
    if (this.#previewRaf) {
      cancelAnimationFrame(this.#previewRaf);
      this.#previewRaf = 0;
    }
    const gesture = this.#gesture;
    if (!gesture) return;
    this.#gesture = null;
    try {
      gesture.layer?.releasePointer?.(gesture.pointerId);
    } catch {
      // 指针捕获可能已释放
    }
    if (gesture.kind === 'transform') {
      if (gesture.layer?.ready) {
        gesture.layer.restoreStrokesRendering(gesture.strokes, {
          immediate: gesture.strokes.length <= IMMEDIATE_HIDE_LIMIT,
        });
      }
      gesture.layer?.syncImages?.();
      this.#resetBoxTransform(gesture.originalFrame);
      if (this.#root) {
        this.#root.classList.remove('is-marquee', 'is-dragging');
      }
      this.#refreshVisual();
    } else {
      this.#clearMarquee();
      if (this.#root) this.#root.classList.remove('is-marquee');
      this.#refreshVisual();
    }
    this.#updateMenuState();
    this.#syncInteractionBusy();
  }

  handleBeforeViewChange(pageIndex) {
    if (this.#pageIndex !== pageIndex) return;
    this.cancelPendingInteraction();
    // 图片的旋转来自数据模型，视图变化后重新按最新 viewport 计算选框即可；
    // 不能让旧 CSS 坐标里的 #frame 残留，否则缩放后选框与图片错位。
    if (this.#selectedImages.size) this.#frame = null;
  }

  handleLayerDetached(pageIndex) {
    if (this.#pageIndex !== pageIndex) return;
    this.cancelPendingInteraction();
    this.#root = null;
    this.#box = null;
    this.#canvas = null;
    this.#ctx = null;
    this.#handles = null;
    this.#marqueeSvg = null;
    this.#marqueeRect = null;
    this.#marqueePath = null;
    this.#layer = null;
    this.#hideMenu();
  }

  handleViewChanged(pageIndex) {
    if (this.#pageIndex !== pageIndex) return;
    if (!this.#hasSelection()) return;
    this.#refreshVisual();
  }

  /** Annotator 在内容/历史变化后调用：剔除已经不存在于页面的笔画 */
  syncAfterContentChange() {
    if (this.#internal || this.#destroyed || !this.#hasSelection()) return;
    if (this.#gesture) this.cancelGesture();
    if (this.#stylePreview) this.#cancelStylePreview();
    const list = this.#annotator.getStrokes(this.#pageIndex);
    const alive = new Set(list.map((stroke) => stroke.id));
    let removed = false;
    for (const stroke of [...this.#selected]) {
      if (stroke.pageIndex !== this.#pageIndex || !alive.has(stroke.id)) {
        this.#selected.delete(stroke);
        removed = true;
      }
    }
    const imageList = this.#annotator.getImages(this.#pageIndex);
    const aliveImages = new Set(imageList.map((image) => image.id));
    for (const image of [...this.#selectedImages]) {
      if (image.pageIndex !== this.#pageIndex || !aliveImages.has(image.id)) {
        this.#selectedImages.delete(image);
        removed = true;
      }
    }
    if (!this.#hasSelection()) {
      this.#selected.clear();
      this.#selectedImages.clear();
      this.#frame = null;
      this.#pageIndex = -1;
      this.#layer = null;
      this.#transformMode = null;
      if (this.#root) this.#root.classList.add('is-empty');
      this.#hideMenu();
      this.#closeStylePopover();
      this.#updateMenuState();
      return;
    }
    if (removed) this.#sortSelectedByPageOrder();
    this.#tightenSelectionFrame();
    this.#refreshVisual();
  }

  /* ---------------- 指针入口（由 Annotator 转发） ---------------- */

  isHandlingPointer(pointerId) {
    return !!this.#gesture && this.#gesture.pointerId === pointerId;
  }

  handlePointerDown(layer, event) {
    if (this.#destroyed || !layer?.ready) return false;
    if (event.pointerType === 'mouse' && event.button !== 0) return false;
    if (this.#gesture) return true;
    this.#cancelMenuShow();
    event.preventDefault();
    const rect = layer.surface.getBoundingClientRect();
    const [cssX, cssY] = layer.clientToCss(event.clientX, event.clientY, rect);
    this.#layer = layer;
    if (this.#hasSelection() && this.#pageIndex === layer.pageIndex) {
      const frame = this.#getSelectionFrame();
      if (frame) {
        const handle = this.#hitTestHandle(cssX, cssY, frame);
        if (handle && this.#transformMode) {
          this.#beginTransform(layer, event, cssX, cssY, frame, handle);
          return true;
        }
        if (this.#isPointInBox(cssX, cssY, frame)) {
          this.#beginBoxPress(layer, event, cssX, cssY, frame);
          return true;
        }
      }
      // 在选区外重新拉框前先收起菜单，旧选区在新选区确定前暂时隐藏
      this.#hideMenu();
    }
    this.#beginMarquee(layer, event, cssX, cssY);
    return true;
  }

  handlePointerMove(layer, event) {
    const gesture = this.#gesture;
    if (!gesture || gesture.layer !== layer || gesture.pointerId !== event.pointerId) return false;
    event.preventDefault();
    const rect = layer.surface.getBoundingClientRect();
    const [cssX, cssY] = layer.clientToCss(event.clientX, event.clientY, rect);
    if (gesture.kind === 'marquee') {
      if (gesture.mode === 'lasso') {
        appendPathPoint(gesture.points, cssX, cssY, 2);
      } else {
        gesture.currentX = cssX;
        gesture.currentY = cssY;
      }
      this.#scheduleMarqueeFrame();
      return true;
    }
    if (gesture.kind === 'box-press') {
      gesture.currentX = cssX;
      gesture.currentY = cssY;
      if (
        !gesture.moved &&
        Math.hypot(cssX - gesture.startX, cssY - gesture.startY) > 4
      ) {
        gesture.moved = true;
        this.#promoteBoxPressToMove(gesture);
        this.#schedulePreviewFrame();
      }
      return true;
    }
    gesture.currentX = cssX;
    gesture.currentY = cssY;
    this.#schedulePreviewFrame();
    return true;
  }

  handlePointerUp(layer, event) {
    const gesture = this.#gesture;
    if (!gesture || gesture.layer !== layer || gesture.pointerId !== event.pointerId) return false;
    event.preventDefault();
    const rect = layer.surface.getBoundingClientRect();
    const [cssX, cssY] = layer.clientToCss(event.clientX, event.clientY, rect);
    if (gesture.kind === 'marquee') {
      this.#finishMarquee(gesture, cssX, cssY);
    } else if (gesture.kind === 'box-press') {
      this.#gesture = null;
      try {
        gesture.layer.releasePointer(gesture.pointerId);
      } catch {
        // ignore
      }
      // 延迟到本次点击事件派发完成后再显示菜单：否则菜单若正好盖在选框上，
      // 浏览器可能把同一次点击命中到刚出现的菜单按钮，造成“菜单未出现却执行功能”。
      this.#scheduleShowMenu();
    } else {
      gesture.currentX = cssX;
      gesture.currentY = cssY;
      this.#finishTransform(gesture);
    }
    return true;
  }

  handlePointerCancel(layer, event) {
    const gesture = this.#gesture;
    if (!gesture || gesture.layer !== layer || gesture.pointerId !== event.pointerId) return false;
    this.cancelGesture();
    return true;
  }

  /* ---------------- 选区创建 ---------------- */

  #beginMarquee(layer, event, cssX, cssY) {
    this.#closeStylePopover({ commit: true });
    const mode = this.#annotator.getToolState().select?.mode === 'lasso' ? 'lasso' : 'rect';
    const gesture = {
      kind: 'marquee',
      mode,
      layer,
      pointerId: event.pointerId,
      startX: cssX,
      startY: cssY,
      currentX: cssX,
      currentY: cssY,
      points: [{ x: cssX, y: cssY }],
    };
    this.#gesture = gesture;
    this.#syncInteractionBusy();
    layer.capturePointer(event.pointerId);
    this.#hideMenu();
    // 选框/蓝色描边必须挂在“本次拉框所在的页面层”上；只创建一次 overlay 后
    // 复用根节点，否则滚动到下一页再拉框时蓝色选框仍留在上一页。
    this.#ensureOverlay(layer);
    if (this.#root) {
      this.#root.classList.remove('is-empty');
      this.#root.classList.add('is-marquee');
    }
    this.#updateMarqueeFrame(gesture);
  }

  #scheduleMarqueeFrame() {
    if (this.#previewRaf) return;
    this.#previewRaf = requestAnimationFrame(() => {
      this.#previewRaf = 0;
      const gesture = this.#gesture;
      if (!gesture || gesture.kind !== 'marquee') return;
      this.#updateMarqueeFrame(gesture);
    });
  }

  #updateMarqueeFrame(gesture) {
    this.#ensureOverlay(gesture.layer);
    if (!this.#marqueeSvg) return;
    this.#root?.classList.remove('is-empty');
    this.#root?.classList.add('is-marquee');
    this.#marqueeSvg.classList.add('is-visible');
    if (gesture.mode === 'lasso') {
      const points = gesture.points.map((point) => `${point.x},${point.y}`).join(' ');
      this.#marqueeRect.style.display = 'none';
      this.#marqueePath.style.display = '';
      this.#marqueePath.setAttribute('points', points);
    } else {
      const box = normalizeRect(gesture.startX, gesture.startY, gesture.currentX, gesture.currentY);
      this.#marqueePath.style.display = 'none';
      this.#marqueeRect.style.display = '';
      this.#marqueeRect.setAttribute('x', String(box.x));
      this.#marqueeRect.setAttribute('y', String(box.y));
      this.#marqueeRect.setAttribute('width', String(box.width));
      this.#marqueeRect.setAttribute('height', String(box.height));
    }
  }

  #clearMarquee() {
    this.#marqueeSvg?.classList.remove('is-visible');
    this.#marqueeRect?.setAttribute('width', '0');
    this.#marqueeRect?.setAttribute('height', '0');
    this.#marqueePath?.setAttribute('points', '');
  }

  #finishMarquee(gesture, endX, endY) {
    this.#gesture = null;
    try {
      gesture.layer.releasePointer(gesture.pointerId);
    } catch {
      // ignore
    }
    this.#clearMarquee();
    if (this.#root) this.#root.classList.remove('is-marquee');
    if (gesture.mode === 'lasso') {
      appendPathPoint(gesture.points, endX, endY, 1);
    }
    let region = null;
    if (gesture.mode === 'lasso') {
      if (gesture.points.length >= MIN_LASSO_POINTS) {
        region = { kind: 'lasso', polygon: gesture.points, bbox: polygonBounds(gesture.points) };
      }
    } else {
      const rect = normalizeRect(gesture.startX, gesture.startY, endX, endY);
      if (rect.width >= MIN_SELECTION_DRAG && rect.height >= MIN_SELECTION_DRAG) {
        region = { kind: 'rect', rect, bbox: rect };
      }
    }
    const layer = gesture.layer;
    const selected = new Set();
    const selectedImages = new Set();
    if (!region) {
      // 单击图片（没有拉出选区框）直接选中这张图片；多张重叠时取 zIndex 最高的。
      const images = layer.images || [];
      let top = null;
      for (const image of images) {
        if (!imageAnnotationContainsPoint(image, layer, endX, endY)) continue;
        if (!top || (Number(image.zIndex) || 0) >= (Number(top.zIndex) || 0)) top = image;
      }
      if (top) selectedImages.add(top);
    } else {
      const candidates = layer.strokesInCssRect(region.bbox);
      const scope = this.#selectScope();
      if (candidates.size) {
        for (const stroke of layer.strokes) {
          if (!candidates.has(stroke)) continue;
          if (stroke.tool === 'highlighter' ? !scope.highlighter : !scope.pen) continue;
          if (this.#strokeHitsSelection(layer, stroke, region)) selected.add(stroke);
        }
      }
      if (scope.image) {
        for (const image of layer.images || []) {
          if (imageAnnotationHitsRegion(image, layer, region)) selectedImages.add(image);
        }
      }
    }
    if (!selected.size && !selectedImages.size) {
      this.#clearSelectionOnly();
      this.#syncInteractionBusy();
      return;
    }
    this.#selected = selected;
    this.#selectedImages = selectedImages;
    this.#frame = null;
    this.#pageIndex = layer.pageIndex;
    this.#layer = layer;
    this.#transformMode = null;
    this.#hideMenu();
    this.#sortSelectedByPageOrder();
    this.#refreshVisual();
    if (!this.#expandHintShown) {
      this.#expandHintShown = true;
      window.dispatchEvent(
        new CustomEvent('wutong:selection-hint', {
          detail: { text: '点击蓝色选框可展开操作菜单' },
        })
      );
    }
    this.#syncInteractionBusy();
  }

  #strokeHitsSelection(layer, stroke, region) {
    const box = layer.pdfBoxToCssRect(computeStrokeBBox(stroke), 0);
    if (region.kind === 'rect') {
      // 完全落在矩形内的笔画无需逐点换算
      if (rectContains(region.rect, box)) return true;
      const cssPoints = stroke.points.map((point) => {
        const [x, y] = layer.toCss(point.x, point.y);
        return { x, y };
      });
      return strokeHitsRect(cssPoints, region.rect);
    }
    const cssPoints = stroke.points.map((point) => {
      const [x, y] = layer.toCss(point.x, point.y);
      return { x, y };
    });
    return strokeHitsPolygon(cssPoints, region.polygon);
  }

  #clearSelectionOnly() {
    this.#selected.clear();
    this.#selectedImages.clear();
    this.#frame = null;
    this.#pageIndex = -1;
    this.#layer = null;
    this.#transformMode = null;
    if (this.#root) this.#root.classList.add('is-empty');
    this.#hideMenu();
    this.#closeStylePopover({ commit: false });
    this.#updateMenuState();
  }

  #sortSelectedByPageOrder() {
    const order = new Map();
    const list = this.#annotator.getStrokes(this.#pageIndex);
    for (let i = 0; i < list.length; i++) order.set(list[i].id, i);
    this.#selected = new Set(
      [...this.#selected].sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
    );
    const imageOrder = new Map();
    const images = this.#annotator.getImages(this.#pageIndex);
    for (let i = 0; i < images.length; i += 1) imageOrder.set(images[i].id, i);
    this.#selectedImages = new Set(
      [...this.#selectedImages].sort(
        (a, b) => (imageOrder.get(a.id) ?? 0) - (imageOrder.get(b.id) ?? 0)
      )
    );
  }

  /* ---------------- 变换会话 ---------------- */

  #hitTestHandle(cssX, cssY, frame) {
    if (!this.#transformMode) return null;
    const local = this.#toFrameLocal(cssX, cssY, frame);
    const hw = frame.width / 2;
    const hh = frame.height / 2;
    if (this.#transformMode === 'rotate') {
      return Math.hypot(local.x - hw, local.y - hh) <= HANDLE_HIT_RADIUS + 2 ? 'rotate' : null;
    }
    const points = {
      nw: [-hw, -hh],
      n: [0, -hh],
      ne: [hw, -hh],
      e: [hw, 0],
      se: [hw, hh],
      s: [0, hh],
      sw: [-hw, hh],
      w: [-hw, 0],
    };
    const names =
      this.#transformMode === 'resize-ratio' ? ['nw', 'ne', 'se', 'sw'] : ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
    let nearest = null;
    let nearestDistance = HANDLE_HIT_RADIUS;
    for (const name of names) {
      const [hx, hy] = points[name];
      const distance = Math.hypot(local.x - hx, local.y - hy);
      if (distance <= nearestDistance) {
        nearest = name;
        nearestDistance = distance;
      }
    }
    return nearest;
  }

  #isPointInBox(cssX, cssY, frame) {
    const local = this.#toFrameLocal(cssX, cssY, frame);
    return (
      Math.abs(local.x) <= frame.width / 2 + 2 &&
      Math.abs(local.y) <= frame.height / 2 + 2
    );
  }

  #beginBoxPress(layer, event, cssX, cssY, frame) {
    this.#closeStylePopover({ commit: true });
    this.#gesture = {
      kind: 'box-press',
      layer,
      pointerId: event.pointerId,
      originalFrame: { ...frame },
      startX: cssX,
      startY: cssY,
      currentX: cssX,
      currentY: cssY,
      moved: false,
    };
    layer.capturePointer(event.pointerId);
  }

  /** 点击选框后拖动超过阈值：把“点击/拖动”手势升级为移动选区 */
  #promoteBoxPressToMove(press) {
    const strokes = [...this.#selected];
    const images = [...this.#selectedImages];
    if (!strokes.length && !images.length) return;
    const layer = press.layer;
    const snapshots = new Map(strokes.map((stroke) => [stroke.id, captureStrokeSnapshot(stroke)]));
    const imageSnapshots = new Map(images.map((image) => [image.id, captureImageSnapshot(image)]));
    const imageFrames = new Map(
      images.map((image) => [image.id, imageAnnotationCssFrame(image, layer)])
    );
    if (strokes.length) {
      layer.removeStrokesRendering(strokes, { immediate: strokes.length <= IMMEDIATE_HIDE_LIMIT });
    }
    Object.assign(press, {
      kind: 'transform',
      mode: 'move',
      handle: 'move',
      strokes,
      snapshots,
      images,
      imageSnapshots,
      imageFrames,
      preview: null,
      startAngle: 0,
    });
    this.#syncInteractionBusy();
    this.#redrawSelectionOverlay();
    this.#hideMenu();
    if (this.#root) this.#root.classList.add('is-dragging');
  }

  #beginTransform(layer, event, cssX, cssY, frame, handle) {
    const strokes = [...this.#selected];
    const images = [...this.#selectedImages];
    if (!strokes.length && !images.length) return;
    this.#closeStylePopover({ commit: true });
    const startLocal = this.#toFrameLocal(cssX, cssY, frame);
    const snapshots = new Map(strokes.map((stroke) => [stroke.id, captureStrokeSnapshot(stroke)]));
    const imageSnapshots = new Map(images.map((image) => [image.id, captureImageSnapshot(image)]));
    const imageFrames = new Map(
      images.map((image) => [image.id, imageAnnotationCssFrame(image, layer)])
    );
    // 临时从历史分块/索引里隐藏原笔画；覆盖层继续显示它们，拖动时只改覆盖层的 CSS 变换
    if (strokes.length) {
      layer.removeStrokesRendering(strokes, { immediate: strokes.length <= IMMEDIATE_HIDE_LIMIT });
    }
    const mode = handle === 'move' ? 'move' : handle === 'rotate' ? 'rotate' : this.#transformMode;
    this.#gesture = {
      kind: 'transform',
      mode,
      handle,
      layer,
      pointerId: event.pointerId,
      strokes,
      snapshots,
      images,
      imageSnapshots,
      imageFrames,
      originalFrame: { ...frame },
      startX: cssX,
      startY: cssY,
      currentX: cssX,
      currentY: cssY,
      preview: null,
      startAngle: Math.atan2(startLocal.y, startLocal.x),
    };
    this.#syncInteractionBusy();
    // 原笔画已经被临时隐藏：立刻把覆盖层从“仅描边环”切到“完整笔迹预览”，
    // 否则拖动/旋转/缩放过程中只会移动一圈空心蓝线。
    this.#redrawSelectionOverlay();
    layer.capturePointer(event.pointerId);
    this.#hideMenu();
    if (this.#root) this.#root.classList.add('is-dragging');
  }

  #computeTransformPreview(gesture, cssX, cssY) {
    const frame = gesture.originalFrame;
    if (gesture.mode === 'move') {
      const dx = cssX - gesture.startX;
      const dy = cssY - gesture.startY;
      return {
        kind: 'move',
        dx,
        dy,
        sx: 1,
        sy: 1,
        target: { ...frame, cx: frame.cx + dx, cy: frame.cy + dy },
      };
    }
    const local = this.#toFrameLocal(cssX, cssY, frame);
    if (gesture.mode === 'rotate') {
      const angle = Math.atan2(local.y, local.x) - gesture.startAngle;
      return {
        kind: 'rotate',
        angle,
        sx: 1,
        sy: 1,
        target: { ...frame, rotation: frame.rotation + angle },
      };
    }
    const handle = gesture.handle;
    const signX = handle.includes('w') ? -1 : handle.includes('e') ? 1 : 0;
    const signY = handle.includes('n') ? -1 : handle.includes('s') ? 1 : 0;
    const halfW = frame.width / 2;
    const halfH = frame.height / 2;
    const cos = Math.cos(frame.rotation);
    const sin = Math.sin(frame.rotation);
    const centerFromLocal = (offsetX, offsetY) => ({
      cx: frame.cx + cos * offsetX - sin * offsetY,
      cy: frame.cy + sin * offsetX + cos * offsetY,
    });
    if (gesture.mode === 'resize-ratio') {
      const anchorX = signX > 0 ? -halfW : halfW;
      const anchorY = signY > 0 ? -halfH : halfH;
      const diagX = signX * frame.width;
      const diagY = signY * frame.height;
      const denom = diagX * diagX + diagY * diagY || 1;
      let scale = ((local.x - anchorX) * diagX + (local.y - anchorY) * diagY) / denom;
      const minScale = Math.max(MIN_RESIZE_CSS / frame.width, MIN_RESIZE_CSS / frame.height, 0.02);
      scale = clamp(scale, minScale, 32);
      const width = frame.width * scale;
      const height = frame.height * scale;
      const offsetX = signX > 0 ? anchorX + width / 2 : anchorX - width / 2;
      const offsetY = signY > 0 ? anchorY + height / 2 : anchorY - height / 2;
      return {
        kind: 'resize',
        sx: width / frame.width,
        sy: height / frame.height,
        target: { ...centerFromLocal(offsetX, offsetY), width, height, rotation: frame.rotation },
      };
    }
    let left = -halfW;
    let right = halfW;
    let top = -halfH;
    let bottom = halfH;
    if (signX !== 0) {
      const anchorX = signX > 0 ? left : right;
      const width = Math.max(MIN_RESIZE_CSS, signX > 0 ? local.x - anchorX : anchorX - local.x);
      if (signX > 0) right = anchorX + width;
      else left = anchorX - width;
    }
    if (signY !== 0) {
      const anchorY = signY > 0 ? top : bottom;
      const height = Math.max(MIN_RESIZE_CSS, signY > 0 ? local.y - anchorY : anchorY - local.y);
      if (signY > 0) bottom = anchorY + height;
      else top = anchorY - height;
    }
    const width = right - left;
    const height = bottom - top;
    const offsetX = (left + right) / 2;
    const offsetY = (top + bottom) / 2;
    return {
      kind: 'resize',
      sx: width / frame.width,
      sy: height / frame.height,
      target: { ...centerFromLocal(offsetX, offsetY), width, height, rotation: frame.rotation },
    };
  }

  #schedulePreviewFrame() {
    if (this.#previewRaf) return;
    this.#previewRaf = requestAnimationFrame(() => {
      this.#previewRaf = 0;
      const gesture = this.#gesture;
      if (!gesture || gesture.kind !== 'transform' || !this.#box) return;
      const preview = this.#computeTransformPreview(gesture, gesture.currentX, gesture.currentY);
      gesture.preview = preview;
      this.#applyPreviewToBox(preview, gesture.originalFrame);
      this.#applyPreviewToImages(gesture, preview);
    });
  }

  #applyPreviewToBox(preview, baseFrame) {
    const box = this.#box;
    if (!box) return;
    // 预览阶段不改 left/top/width/height（避免每帧触发布局与重绘）；
    // 用统一的矩阵把旋转后的定向框映射到目标框，避免变换顺序随旋转状态出错。
    const target = preview.target;
    const angle = target.rotation;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const a = cos * preview.sx;
    const b = sin * preview.sx;
    const c = -sin * preview.sy;
    const d = cos * preview.sy;
    const bcx = baseFrame.width / 2;
    const bcy = baseFrame.height / 2;
    const baseOriginX = baseFrame.cx - bcx;
    const baseOriginY = baseFrame.cy - bcy;
    const absTx = target.cx - (a * bcx + c * bcy);
    const absTy = target.cy - (b * bcx + d * bcy);
    box.style.transformOrigin = '0 0';
    box.style.transform = `matrix(${a}, ${b}, ${c}, ${d}, ${absTx - baseOriginX}, ${absTy - baseOriginY})`;
  }

  #applyPreviewToImages(gesture, preview) {
    if (!gesture.images?.length) return;
    const layer = gesture.layer;
    for (const image of gesture.images) {
      const base = gesture.imageFrames?.get(image.id);
      if (!base) continue;
      const targetFrame = mapImageFrameThroughSelection(base, gesture.originalFrame, preview);
      layer.previewImageFrame?.(image, targetFrame);
    }
  }

  #resetBoxTransform(frame) {
    if (!this.#box || !frame) return;
    const left = frame.cx - frame.width / 2;
    const top = frame.cy - frame.height / 2;
    this.#box.style.left = `${left}px`;
    this.#box.style.top = `${top}px`;
    this.#box.style.width = `${frame.width}px`;
    this.#box.style.height = `${frame.height}px`;
    this.#box.style.transformOrigin = '50% 50%';
    this.#box.style.transform = `rotate(${frame.rotation || 0}rad)`;
  }

  #finishTransform(gesture) {
    if (this.#previewRaf) {
      cancelAnimationFrame(this.#previewRaf);
      this.#previewRaf = 0;
    }
    const preview =
      gesture.preview || this.#computeTransformPreview(gesture, gesture.currentX, gesture.currentY);
    const original = gesture.originalFrame;
    let changed = false;
    if (preview.kind === 'move') {
      changed = Math.hypot(preview.target.cx - original.cx, preview.target.cy - original.cy) > 0.75;
    }
    else if (preview.kind === 'rotate') changed = Math.abs(preview.angle) > 0.002;
    else
      changed =
        Math.abs(preview.target.width - original.width) > 0.5 ||
        Math.abs(preview.target.height - original.height) > 0.5;

    this.#gesture = null;
    try {
      gesture.layer.releasePointer(gesture.pointerId);
    } catch {
      // ignore
    }
    if (this.#root) this.#root.classList.remove('is-dragging');
    if (!changed) {
      if (gesture.strokes.length) {
        gesture.layer.restoreStrokesRendering(gesture.strokes, {
          immediate: gesture.strokes.length <= IMMEDIATE_HIDE_LIMIT,
        });
      }
      gesture.layer.syncImages?.();
      this.#resetBoxTransform(original);
      this.#refreshVisual();
      this.#syncInteractionBusy();
      return;
    }

    const changes = [];
    const layer = gesture.layer;
    const isResize = preview.kind === 'resize';
    const widthScale = isResize
      ? gesture.mode === 'resize-ratio'
        ? preview.sx
        : Math.sqrt(Math.max(0.0001, preview.sx * preview.sy))
      : 1;
    for (const stroke of gesture.strokes) {
      const before = gesture.snapshots.get(stroke.id);
      if (!before) continue;
      const mapped = this.#transformPdfPoints(before.points, layer, preview, original);
      const after = { ...before, points: mapped };
      if (isResize) {
        const tool = stroke.tool === 'highlighter' ? 'highlighter' : 'pen';
        after.width = scaledStrokeWidth(
          before.width,
          tool,
          widthScale,
          this.#annotator.getWidthLimits(tool)
        );
      }
      changes.push({ stroke, before, after });
    }
    const imageChanges = [];
    for (const image of gesture.images || []) {
      const before = gesture.imageSnapshots?.get(image.id);
      const base = gesture.imageFrames?.get(image.id);
      if (!before || !base) continue;
      const targetFrame = mapImageFrameThroughSelection(base, original, preview);
      const afterPdf = imageFrameToPdf(targetFrame, layer);
      const after = { ...before, rect: afterPdf.rect, rotation: afterPdf.rotation };
      if (!sameImageSnapshot(before, after)) imageChanges.push({ image, before, after });
    }
    if (!changes.length && !imageChanges.length) {
      if (gesture.strokes.length) {
        layer.restoreStrokesRendering(gesture.strokes, {
          immediate: gesture.strokes.length <= IMMEDIATE_HIDE_LIMIT,
        });
      }
      layer.syncImages?.();
      this.#resetBoxTransform(original);
      this.#refreshVisual();
      this.#syncInteractionBusy();
      return;
    }
    this.#internal = true;
    try {
      this.#annotator.commitHiddenSelectionChanges(
        this.#pageIndex,
        changes,
        gesture.strokes,
        imageChanges
      );
    } finally {
      this.#internal = false;
    }
    this.#frame = { ...preview.target };
    this.#tightenSelectionFrame();
    this.#refreshVisual();
    this.#syncInteractionBusy();
  }

  #transformPdfPoints(pdfPoints, layer, preview, baseFrame) {
    const baseAngle = baseFrame.rotation || 0;
    const baseCos = Math.cos(baseAngle);
    const baseSin = Math.sin(baseAngle);
    const target = preview.target;
    const targetAngle = target.rotation || 0;
    const targetCos = Math.cos(targetAngle);
    const targetSin = Math.sin(targetAngle);
    return pdfPoints.map((point) => {
      const [cssX, cssY] = layer.toCss(point.x, point.y);
      const dx = cssX - baseFrame.cx;
      const dy = cssY - baseFrame.cy;
      // 转换到“以选区中心为原点、去除当前旋转”的局部坐标
      const localX = baseCos * dx + baseSin * dy;
      const localY = -baseSin * dx + baseCos * dy;
      const scaledX = localX * preview.sx;
      const scaledY = localY * preview.sy;
      const x = target.cx + targetCos * scaledX - targetSin * scaledY;
      const y = target.cy + targetSin * scaledX + targetCos * scaledY;
      const next = layer.cssToPdfPoint(x, y);
      return next ? { x: next[0], y: next[1] } : { x: point.x, y: point.y };
    });
  }

  /* ---------------- 样式预览与提交 ---------------- */

  #getGroupTargets(group) {
    if (group === 'image') return [...this.#selectedImages];
    return [...this.#selected].filter((stroke) =>
      group === 'highlighter' ? stroke.tool === 'highlighter' : stroke.tool !== 'highlighter'
    );
  }

  /** 荧光笔透明度沿用 config；图片透明度固定 0~1、步长 0.05。 */
  #getOpacityLimits(group = 'highlighter') {
    if (group === 'image') return { min: 0, max: 1, step: 0.05 };
    return this.#annotator.getLimits().opacity;
  }

  #normalizeStyleValue(group, prop, value) {
    if (prop === 'altText') return value == null ? '' : String(value).slice(0, 2000);
    if (prop === 'color') {
      if (group === 'image') return null;
      return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value : null;
    }
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return null;
    if (prop === 'width') {
      if (group === 'image') return null;
      const limits = this.#annotator.getWidthLimits(group);
      return clamp(numeric, limits.min, limits.max);
    }
    if (prop === 'opacity') {
      if (group !== 'highlighter' && group !== 'image') return null;
      const limits = this.#getOpacityLimits(group);
      return clamp(numeric, limits.min, limits.max);
    }
    return null;
  }

  #previewStyleValue(group, prop, rawValue) {
    const value = this.#normalizeStyleValue(group, prop, rawValue);
    if (value == null) return;
    const targets = this.#getGroupTargets(group);
    if (!targets.length) return;
    if (this.#gesture) this.cancelGesture();
    if (this.#stylePreview) {
      if (this.#stylePreview.group !== group || this.#stylePreview.prop !== prop) {
        this.#commitStylePreview();
      } else {
        this.#stylePreview.value = value;
        if (group === 'image') this.#applyImageStylePreview(prop, value);
        this.#syncStylePopoverValues();
        this.#redrawSelectionOverlay();
        return;
      }
    }
    const layer = this.#resolveLayer();
    if (!layer) return;
    if (group === 'image') {
      const beforeById = new Map(
        targets.map((image) => [image.id, captureImageSnapshot(image)])
      );
      this.#stylePreview = { group, prop, value, beforeById };
      this.#applyImageStylePreview(prop, value);
      this.#syncInteractionBusy();
      this.#syncStylePopoverValues();
      this.#redrawSelectionOverlay();
      return;
    }
    const hidden = [...this.#selected];
    const beforeById = new Map(targets.map((stroke) => [stroke.id, captureStrokeSnapshot(stroke)]));
    layer.removeStrokesRendering(hidden, { immediate: hidden.length <= IMMEDIATE_HIDE_LIMIT });
    this.#stylePreview = { group, prop, value, hidden, beforeById };
    this.#syncInteractionBusy();
    this.#syncStylePopoverValues();
    this.#redrawSelectionOverlay();
  }

  #commitStylePreview() {
    const preview = this.#stylePreview;
    if (!preview) return;
    this.#stylePreview = null;
    this.#syncInteractionBusy();
    const layer = this.#resolveLayer(false) || this.#layer;
    if (preview.group === 'image') {
      const changes = [];
      for (const image of this.#selectedImages) {
        const before = preview.beforeById.get(image.id);
        if (!before) continue;
        const after = { ...before, [preview.prop]: preview.value };
        if (!sameImageSnapshot(before, after)) changes.push({ image, before, after });
      }
      if (!changes.length) {
        layer?.syncImages?.();
        this.#redrawSelectionOverlay();
        return;
      }
      this.#internal = true;
      try {
        this.#annotator.commitImageChanges(this.#pageIndex, changes);
      } finally {
        this.#internal = false;
      }
      this.#tightenSelectionFrame();
      this.#refreshVisual();
      return;
    }
    const changes = [];
    for (const stroke of preview.hidden) {
      const before = preview.beforeById.get(stroke.id);
      if (!before) continue;
      const after = { ...before, [preview.prop]: preview.value };
      if (!sameSnapshot(before, after)) changes.push({ stroke, before, after });
    }
    if (!changes.length) {
      if (layer?.ready) {
        layer.restoreStrokesRendering(preview.hidden, {
          immediate: preview.hidden.length <= IMMEDIATE_HIDE_LIMIT,
        });
      }
      this.#redrawSelectionOverlay();
      return;
    }
    const hidden = preview.hidden.filter((stroke) => this.#selected.has(stroke));
    this.#internal = true;
    try {
      this.#annotator.commitHiddenSelectionChanges(this.#pageIndex, changes, hidden);
    } finally {
      this.#internal = false;
    }
    this.#tightenSelectionFrame();
    this.#refreshVisual();
  }

  #cancelStylePreview() {
    const preview = this.#stylePreview;
    if (!preview) return;
    this.#stylePreview = null;
    this.#syncInteractionBusy();
    const layer = this.#resolveLayer(false) || this.#layer;
    if (preview.group === 'image') {
      layer?.syncImages?.();
      this.#redrawSelectionOverlay();
      return;
    }
    if (layer?.ready) {
      layer.restoreStrokesRendering(preview.hidden, {
        immediate: preview.hidden.length <= IMMEDIATE_HIDE_LIMIT,
      });
    }
    this.#redrawSelectionOverlay();
  }

  #applyImageStylePreview(prop, value) {
    const layer = this.#layer || this.#resolveLayer(false);
    if (!layer) return;
    for (const image of this.#selectedImages) {
      if (prop === 'opacity') layer.previewImageOpacity?.(image, value);
      else if (prop === 'altText') layer.previewImageAltText?.(image, value);
    }
  }

  #handleStyleInput(group, prop, rawValue, commit) {
    if (commit) {
      // range/color 的 change 事件：确保预览存在再提交，避免只触发 change 的设备丢失修改
      if (
        !this.#stylePreview ||
        this.#stylePreview.group !== group ||
        this.#stylePreview.prop !== prop
      ) {
        this.#previewStyleValue(group, prop, rawValue);
      } else {
        const normalized = this.#normalizeStyleValue(group, prop, rawValue);
        if (normalized != null) this.#stylePreview.value = normalized;
      }
      this.#commitStylePreview();
      this.#syncStylePopoverValues();
      return;
    }
    this.#previewStyleValue(group, prop, rawValue);
  }

  /* ---------------- 菜单动作 ---------------- */

  #handleMenuAction(action) {
    if (!this.#hasSelection()) return;
    if (action === 'hide-menu') {
      this.#hideMenu();
      return;
    }
    const styleActions = {
      color: 'color',
      width: 'width',
      opacity: 'opacity',
      'alt-text': 'alt',
    };
    if (styleActions[action]) {
      this.#hideMenu();
      this.#openStylePopover(styleActions[action]);
      return;
    }
    this.#hideMenu();
    this.#closeStylePopover({ commit: true });
    if (this.#gesture) this.cancelGesture();
    if (action === 'layer-up' || action === 'layer-down') {
      this.#changeLayer(action === 'layer-up' ? 1 : -1);
      return;
    }
    if (action === 'replace-image') {
      window.dispatchEvent(
        new CustomEvent('wutong:selection-replace-image', {
          detail: {
            pageIndex: this.#pageIndex,
            ids: [...this.#selectedImages].map((image) => image.id),
          },
        })
      );
      return;
    }
    if (action === 'move-prev' || action === 'move-next') {
      this.#moveSelectionToPage(this.#pageIndex + (action === 'move-next' ? 1 : -1));
      return;
    }
    if (action === 'move-page') {
      this.#openMovePagePopover();
      return;
    }
    if (action === 'resize-ratio' || action === 'resize-free' || action === 'rotate') {
      this.#transformMode = this.#transformMode === action ? null : action;
      this.#refreshVisual();
      return;
    }
    if (action === 'clone') {
      this.#cloneSelection();
      return;
    }
    if (action === 'toggle-dash') {
      this.#toggleDash();
      return;
    }
    if (action === 'delete') {
      this.#deleteSelection();
      return;
    }
    if (action === 'mirror-horizontal' || action === 'mirror-vertical') {
      this.#mirrorSelection(action === 'mirror-horizontal' ? 'horizontal' : 'vertical');
    }
  }

  #cloneSelection() {
    const layer = this.#resolveLayer();
    if (!layer) return;
    const frame = this.#getSelectionFrame();
    if (!frame) return;
    const strokes = [...this.#selected];
    const images = [...this.#selectedImages];
    const offsetCss = 16;
    const target = { ...frame, cx: frame.cx + offsetCss, cy: frame.cy + offsetCss };
    const preview = { kind: 'move', dx: offsetCss, dy: offsetCss, sx: 1, sy: 1, target };
    let nextZ =
      Math.max(
        -Infinity,
        ...this.#annotator.getStrokes(this.#pageIndex).map((stroke) => this.#annotator.strokeZIndex(stroke)),
        ...this.#annotator.getImages(this.#pageIndex).map((image) => this.#annotator.imageZIndex(image))
      ) + 1;
    if (!Number.isFinite(nextZ)) nextZ = 0;
    const clones = strokes.map((stroke) => ({
      ...stroke,
      id: createStrokeId(),
      points: this.#transformPdfPoints(stroke.points, layer, preview, frame),
      zIndex: nextZ++,
    }));
    const imageClones = images.map((image, index) => {
      const baseFrame = imageAnnotationCssFrame(image, layer);
      const mapped = imageFrameToPdf(
        { ...baseFrame, cx: baseFrame.cx + offsetCss, cy: baseFrame.cy + offsetCss },
        layer
      );
      return {
        ...image,
        id: createImageId(),
        pageIndex: this.#pageIndex,
        imageData: { ...image.imageData },
        meta: { ...(image.meta || {}) },
        rect: mapped.rect,
        rotation: mapped.rotation,
        zIndex: nextZ++,
      };
    });
    const commands = [];
    if (clones.length) commands.push(new AddStrokesCommand({ pageIndex: this.#pageIndex, strokes: clones }));
    if (imageClones.length) {
      commands.push(new AddImagesCommand({ pageIndex: this.#pageIndex, images: imageClones }));
    }
    if (!commands.length) return;
    const command = commands.length === 1 ? commands[0] : new CompositeCommand({ pageIndex: this.#pageIndex, commands });
    this.#internal = true;
    try {
      this.#annotator.history.execute(command);
    } finally {
      this.#internal = false;
    }
    this.#selected = new Set(clones);
    this.#selectedImages = new Set(imageClones);
    this.#frame = { ...target };
    this.#transformMode = null;
    this.#sortSelectedByPageOrder();
    this.#refreshVisual();
  }

  #buildChangedCommand(targets, mutator) {
    const changes = [];
    for (const stroke of targets) {
      const before = captureStrokeSnapshot(stroke);
      const after = mutator({ ...before, points: before.points.map((p) => ({ ...p })) });
      if (after && !sameSnapshot(before, after)) changes.push({ stroke, before, after });
    }
    if (!changes.length) return false;
    this.#internal = true;
    try {
      this.#annotator.history.execute(
        new ModifyStrokesCommand({ pageIndex: this.#pageIndex, changes })
      );
    } finally {
      this.#internal = false;
    }
    return true;
  }

  #toggleDash() {
    const penStrokes = [...this.#selected].filter((stroke) => stroke.tool !== 'highlighter');
    if (!penStrokes.length) return;
    const allDashed = penStrokes.every((stroke) => stroke.style === 'dashed');
    const nextStyle = allDashed ? 'solid' : 'dashed';
    this.#buildChangedCommand(penStrokes, (snapshot) => ({ ...snapshot, style: nextStyle }));
    this.#refreshVisual();
  }

  #deleteSelection() {
    const list = this.#annotator.getStrokes(this.#pageIndex);
    const entries = [];
    const indexById = new Map(list.map((stroke, index) => [stroke.id, index]));
    for (const stroke of this.#selected) {
      const index = indexById.get(stroke.id);
      if (Number.isInteger(index)) entries.push({ stroke, index });
    }
    const imageList = this.#annotator.getImages(this.#pageIndex);
    const imageEntries = [];
    const imageIndexById = new Map(imageList.map((image, index) => [image.id, index]));
    for (const image of this.#selectedImages) {
      const index = imageIndexById.get(image.id);
      if (Number.isInteger(index)) imageEntries.push({ image, index });
    }
    if (!entries.length && !imageEntries.length) {
      this.#clearSelectionOnly();
      return;
    }
    const commands = [];
    if (entries.length) commands.push(new EraseStrokesCommand({ pageIndex: this.#pageIndex, entries }));
    if (imageEntries.length) commands.push(new RemoveImagesCommand({ pageIndex: this.#pageIndex, entries: imageEntries }));
    const command = commands.length === 1 ? commands[0] : new CompositeCommand({ pageIndex: this.#pageIndex, commands });
    this.#selected.clear();
    this.#selectedImages.clear();
    this.#frame = null;
    this.#pageIndex = -1;
    this.#layer = null;
    this.#transformMode = null;
    if (this.#root) this.#root.classList.add('is-empty');
    this.#hideMenu();
    this.#closeStylePopover({ commit: false });
    this.#internal = true;
    try {
      this.#annotator.history.execute(command);
    } finally {
      this.#internal = false;
    }
    this.#updateMenuState();
  }

  #mirrorSelection(axis) {
    const layer = this.#resolveLayer();
    if (!layer) return;
    const frame = this.#getSelectionFrame();
    if (!frame) return;
    const cos = Math.cos(frame.rotation || 0);
    const sin = Math.sin(frame.rotation || 0);
    const targets = [...this.#selected];
    const beforeById = new Map(targets.map((stroke) => [stroke.id, captureStrokeSnapshot(stroke)]));
    const changes = [];
    for (const stroke of targets) {
      const before = beforeById.get(stroke.id);
      const after = {
        ...before,
        points: before.points.map((point) => {
          const [cssX, cssY] = layer.toCss(point.x, point.y);
          const dx = cssX - frame.cx;
          const dy = cssY - frame.cy;
          let localX = cos * dx + sin * dy;
          let localY = -sin * dx + cos * dy;
          if (axis === 'horizontal') localX = -localX;
          else localY = -localY;
          const cssNextX = frame.cx + cos * localX - sin * localY;
          const cssNextY = frame.cy + sin * localX + cos * localY;
          const pdf = layer.cssToPdfPoint(cssNextX, cssNextY);
          return pdf ? { x: pdf[0], y: pdf[1] } : { ...point };
        }),
      };
      if (!sameSnapshot(before, after)) changes.push({ stroke, before, after });
    }
    const imageChanges = [];
    for (const image of this.#selectedImages) {
      const before = captureImageSnapshot(image);
      const baseFrame = imageAnnotationCssFrame(image, layer);
      const dx = baseFrame.cx - frame.cx;
      const dy = baseFrame.cy - frame.cy;
      let localX = cos * dx + sin * dy;
      let localY = -sin * dx + cos * dy;
      if (axis === 'horizontal') localX = -localX;
      else localY = -localY;
      const nextCx = frame.cx + cos * localX - sin * localY;
      const nextCy = frame.cy + sin * localX + cos * localY;
      // 镜像后的旋转方向相对选区轴反转；同时切换图片自身的翻转位。
      const nextRotation = 2 * (frame.rotation || 0) - baseFrame.rotation;
      const mapped = imageFrameToPdf(
        { cx: nextCx, cy: nextCy, width: baseFrame.width, height: baseFrame.height, rotation: nextRotation },
        layer
      );
      const after = {
        ...before,
        rect: mapped.rect,
        rotation: mapped.rotation,
        flipX: axis === 'horizontal' ? !before.flipX : before.flipX,
        flipY: axis === 'vertical' ? !before.flipY : before.flipY,
      };
      if (!sameImageSnapshot(before, after)) imageChanges.push({ image, before, after });
    }
    if (!changes.length && !imageChanges.length) return;
    const commands = [];
    if (changes.length) commands.push(new ModifyStrokesCommand({ pageIndex: this.#pageIndex, changes }));
    if (imageChanges.length) commands.push(new ModifyImagesCommand({ pageIndex: this.#pageIndex, changes: imageChanges }));
    this.#internal = true;
    try {
      this.#annotator.history.execute(
        commands.length === 1 ? commands[0] : new CompositeCommand({ pageIndex: this.#pageIndex, commands })
      );
    } finally {
      this.#internal = false;
    }
    this.#tightenSelectionFrame();
    this.#refreshVisual();
  }

  /**
   * 统一调整选中批注（普通笔迹 / 荧光笔 / 图片）的叠放顺序。
   * 新内容默认在顶层；这里按统一 zIndex 序列把选中项与相邻未选中项交换一步，
   * 全部笔迹与图片都走同一个顺序，PDF 导出按该顺序写入 Annots。
   */
  #changeLayer(direction) {
    const strokes = this.#annotator.getStrokes(this.#pageIndex);
    const images = this.#annotator.getImages(this.#pageIndex);
    if (!strokes.length && !images.length) return;
    const ordered = [
      ...strokes.map((stroke, index) => ({
        kind: 'stroke',
        value: stroke,
        index,
        typeOrder: 0,
        zIndex: this.#annotator.strokeZIndex(stroke),
        selected: this.#selected.has(stroke),
      })),
      ...images.map((image, index) => ({
        kind: 'image',
        value: image,
        index,
        typeOrder: 1,
        zIndex: this.#annotator.imageZIndex(image),
        selected: this.#selectedImages.has(image),
      })),
    ].sort(
      (a, b) =>
        a.zIndex - b.zIndex || a.typeOrder - b.typeOrder || a.index - b.index
    );
    if (!ordered.some((item) => item.selected)) return;
    // 以当前实际叠放顺序为基准，让选中项整体与相邻的未选中项交换一步。
    // 直接改 zIndex 数值在“1 与 0 相差 1”时无法越过同值项，这里用稳定顺序交换更可靠。
    if (direction > 0) {
      for (let i = ordered.length - 2; i >= 0; i -= 1) {
        if (ordered[i].selected && !ordered[i + 1].selected) {
          [ordered[i], ordered[i + 1]] = [ordered[i + 1], ordered[i]];
        }
      }
    } else {
      for (let i = 1; i < ordered.length; i += 1) {
        if (ordered[i].selected && !ordered[i - 1].selected) {
          [ordered[i], ordered[i - 1]] = [ordered[i - 1], ordered[i]];
        }
      }
    }
    const strokeChanges = [];
    const imageChanges = [];
    ordered.forEach((item, rank) => {
      if (item.zIndex === rank) return;
      if (item.kind === 'stroke') {
        strokeChanges.push({
          stroke: item.value,
          before: { zIndex: item.zIndex },
          after: { zIndex: rank },
        });
      } else {
        imageChanges.push({
          image: item.value,
          before: { zIndex: item.zIndex },
          after: { zIndex: rank },
        });
      }
    });
    const commands = [];
    if (strokeChanges.length) {
      commands.push(new ModifyStrokesCommand({ pageIndex: this.#pageIndex, changes: strokeChanges }));
    }
    if (imageChanges.length) {
      commands.push(new ModifyImagesCommand({ pageIndex: this.#pageIndex, changes: imageChanges }));
    }
    if (!commands.length) return;
    this.#internal = true;
    try {
      this.#annotator.history.execute(
        commands.length === 1 ? commands[0] : new CompositeCommand({ pageIndex: this.#pageIndex, commands })
      );
    } finally {
      this.#internal = false;
    }
    this.#sortSelectedByPageOrder();
    this.#refreshVisual();
  }

  /**
   * 把选中的全部批注（笔迹/荧光笔/图片）移动到目标页。
   * 保持原来的 PDF 坐标与选中项之间的相对叠放顺序，在目标页统一落到最上层。
   */
  #moveSelectionToPage(targetPageIndex) {
    const pageCount = this.#annotator.engine?.pageCount || 0;
    const fromPageIndex = this.#pageIndex;
    if (!this.#hasSelection() || !Number.isInteger(targetPageIndex)) return;
    if (
      targetPageIndex < 0 ||
      targetPageIndex >= pageCount ||
      targetPageIndex === fromPageIndex
    ) {
      return;
    }
    if (this.#stylePreview) this.#cancelStylePreview();
    this.#closeStylePopover();
    if (this.#gesture) this.cancelGesture();

    const strokeList = this.#annotator.getStrokes(fromPageIndex) || [];
    const imageList = this.#annotator.getImages(fromPageIndex) || [];
    const strokeEntries = [];
    for (const stroke of this.#selected) {
      const index = strokeList.indexOf(stroke);
      if (index < 0) continue;
      strokeEntries.push({
        stroke,
        index,
        zIndex: this.#annotator.strokeZIndex(stroke),
      });
    }
    const imageEntries = [];
    for (const image of this.#selectedImages) {
      const index = imageList.indexOf(image);
      if (index < 0) continue;
      imageEntries.push({
        image,
        index,
        zIndex: this.#annotator.imageZIndex(image),
      });
    }
    if (!strokeEntries.length && !imageEntries.length) return;

    const command = new MoveAnnotationsCommand({
      fromPageIndex,
      toPageIndex: targetPageIndex,
      strokeEntries,
      imageEntries,
    });
    this.#internal = true;
    try {
      this.#annotator.history.execute(command);
    } finally {
      this.#internal = false;
    }
    // 选区跟随内容：后续拖动/菜单继续作用在目标页；页面尚未挂载时等待视图就绪。
    this.#pageIndex = targetPageIndex;
    this.#frame = null;
    this.#layer = this.#annotator.getLayerForPage(targetPageIndex);
    this.#transformMode = null;
    this.#hideMenu();
    this.#refreshVisual();
    this.#syncInteractionBusy();
    window.dispatchEvent(
      new CustomEvent('wutong:goto-page', {
        detail: {
          pageIndex: targetPageIndex,
          source: 'selection-move',
          count: strokeEntries.length + imageEntries.length,
        },
      })
    );
    this.#scheduleMovePageRefresh(targetPageIndex);
  }

  #scheduleMovePageRefresh(targetPageIndex) {
    if (typeof requestAnimationFrame !== 'function') return;
    let frames = 0;
    const tick = () => {
      if (this.#destroyed) return;
      if (this.#pageIndex !== targetPageIndex || !this.#hasSelection()) return;
      const layer = this.#annotator.getLayerForPage(targetPageIndex);
      if (layer?.ready) {
        this.#refreshVisual();
        return;
      }
      if (frames++ < 180) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  /** 供上传/调试接口从外部直接选中图片（例如上传完成后自动选中）。 */
  selectImages(ids, pageIndex = null) {
    if (!Array.isArray(ids) || !ids.length) return false;
    const foundPage = Number.isInteger(pageIndex) ? pageIndex : this.#pageIndex;
    const images = this.#annotator.getImages(foundPage);
    const wanted = new Set(ids);
    const selected = new Set(images.filter((image) => wanted.has(image.id)));
    if (!selected.size) return false;
    this.cancelGesture();
    this.#cancelStylePreview();
    this.#closeStylePopover({ commit: true });
    this.#selected.clear();
    this.#selectedImages = selected;
    this.#frame = null;
    this.#pageIndex = foundPage;
    this.#layer = this.#annotator.getLayerForPage(foundPage);
    this.#transformMode = null;
    this.#hideMenu();
    this.#sortSelectedByPageOrder();
    this.#refreshVisual();
    this.#syncInteractionBusy();
    return true;
  }

  /* ---------------- 覆盖层 / 描边 / 外接框 ---------------- */

  #resolveLayer(mount = true) {
    if (this.#pageIndex < 0) return null;
    const layer = this.#annotator.getLayerForPage(this.#pageIndex);
    if (!layer || !layer.ready) return null;
    // 不能只看 #layer：部分入口（全选/点击选中/跨页移动）会先把 #layer 设为当前页，
    // 但 overlay 根节点仍挂在上一页的容器里；必须检查父节点，否则蓝色选框会画在上一页。
    if (
      mount &&
      (!this.#root ||
        !this.#root.isConnected ||
        this.#layer !== layer ||
        this.#root.parentElement !== layer.container)
    ) {
      this.#layer = layer;
      this.#ensureOverlay(layer);
    }
    return layer;
  }

  #ensureOverlay(layer) {
    if (!layer?.container) return;
    if (!this.#root) {
      const root = document.createElement('div');
      root.className = 'annotation-selection-overlay is-empty';
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('class', 'selection-marquee');
      svg.setAttribute('aria-hidden', 'true');
      const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
      svg.append(rect, path);

      const box = document.createElement('div');
      box.className = 'selection-box';
      const canvas = document.createElement('canvas');
      canvas.className = 'selection-ink-canvas';
      const handles = document.createElement('div');
      handles.className = 'selection-handles';
      box.append(canvas, handles);
      root.append(svg, box);
      this.#root = root;
      this.#box = box;
      this.#canvas = canvas;
      this.#handles = handles;
      this.#marqueeSvg = svg;
      this.#marqueeRect = rect;
      this.#marqueePath = path;
    }
    if (this.#root.parentElement !== layer.container) layer.container.appendChild(this.#root);
    this.#layer = layer;
  }

  #refreshVisual() {
    if (this.#destroyed) return;
    if (!this.#hasSelection()) {
      if (this.#root) this.#root.classList.add('is-empty');
      this.#hideMenu();
      return;
    }
    const layer = this.#resolveLayer();
    if (!layer) {
      this.#root?.classList.add('is-empty');
      this.#hideMenu();
      return;
    }
    const frame = this.#getSelectionFrame();
    if (!frame) return;
    this.#root.classList.remove('is-empty');
    this.#resetBoxTransform(frame);
    this.#renderHandles();
    this.#redrawSelectionOverlay();
    this.#updateMenuState();
    this.#layoutMenu();
    this.#layoutStylePanel();
  }

  #getSelectionFrame() {
    if (this.#frame) return this.#frame;
    const layer = this.#layer || this.#annotator.getLayerForPage(this.#pageIndex);
    if (!layer?.ready || !this.#hasSelection()) return null;
    const imageFrames = [...this.#selectedImages].map((image) =>
      imageAnnotationCssFrame(image, layer)
    );
    if (!this.#selected.size && imageFrames.length === 1) {
      const imageFrame = imageFrames[0];
      this.#frame = {
        cx: imageFrame.cx,
        cy: imageFrame.cy,
        width: imageFrame.width + SELECTION_PAD_CSS * 2,
        height: imageFrame.height + SELECTION_PAD_CSS * 2,
        rotation: imageFrame.rotation || 0,
      };
      return this.#frame;
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const stroke of this.#selected) {
      const box = layer.pdfBoxToCssRect(computeStrokeBBox(stroke), 0);
      if (box.x < minX) minX = box.x;
      if (box.y < minY) minY = box.y;
      if (box.x + box.width > maxX) maxX = box.x + box.width;
      if (box.y + box.height > maxY) maxY = box.y + box.height;
    }
    for (const imageFrame of imageFrames) {
      const box = imageFrameAabb(imageFrame);
      if (box.x < minX) minX = box.x;
      if (box.y < minY) minY = box.y;
      if (box.x + box.width > maxX) maxX = box.x + box.width;
      if (box.y + box.height > maxY) maxY = box.y + box.height;
    }
    if (!Number.isFinite(minX)) return null;
    this.#frame = frameFromAxisRect({
      x: minX - SELECTION_PAD_CSS,
      y: minY - SELECTION_PAD_CSS,
      width: maxX - minX + SELECTION_PAD_CSS * 2,
      height: maxY - minY + SELECTION_PAD_CSS * 2,
    });
    return this.#frame;
  }

  /** 实际页面 CSS 坐标 → 当前选区局部坐标（以选区中心为原点，去除选区旋转） */
  #toFrameLocal(cssX, cssY, frame) {
    const cos = Math.cos(frame.rotation || 0);
    const sin = Math.sin(frame.rotation || 0);
    const dx = cssX - frame.cx;
    const dy = cssY - frame.cy;
    return { x: cos * dx + sin * dy, y: -sin * dx + cos * dy };
  }

  /**
   * 按当前选区方向重新计算贴合笔迹的外接框。
   * 位置、缩放、样式变化后都调用它；rotation 保持不变，因此旋转后的选框不会跳回横平竖直。
   */
  #tightenSelectionFrame() {
    if (!this.#frame || !this.#hasSelection()) return;
    const layer = this.#layer || this.#annotator.getLayerForPage(this.#pageIndex);
    if (!layer?.ready) return;
    const frame = this.#frame;
    const rotation = frame.rotation || 0;
    const cos = Math.cos(rotation);
    const sin = Math.sin(rotation);
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const stroke of this.#selected) {
      const box = layer.pdfBoxToCssRect(computeStrokeBBox(stroke), 0);
      for (const [px, py] of [
        [box.x, box.y],
        [box.x + box.width, box.y],
        [box.x + box.width, box.y + box.height],
        [box.x, box.y + box.height],
      ]) {
        const dx = px - frame.cx;
        const dy = py - frame.cy;
        const localX = cos * dx + sin * dy;
        const localY = -sin * dx + cos * dy;
        if (localX < minX) minX = localX;
        if (localY < minY) minY = localY;
        if (localX > maxX) maxX = localX;
        if (localY > maxY) maxY = localY;
      }
    }
    for (const image of this.#selectedImages) {
      for (const point of imageFrameCorners(imageAnnotationCssFrame(image, layer))) {
        const dx = point.x - frame.cx;
        const dy = point.y - frame.cy;
        const localX = cos * dx + sin * dy;
        const localY = -sin * dx + cos * dy;
        if (localX < minX) minX = localX;
        if (localY < minY) minY = localY;
        if (localX > maxX) maxX = localX;
        if (localY > maxY) maxY = localY;
      }
    }
    if (!Number.isFinite(minX)) return;
    const offsetX = (minX + maxX) / 2;
    const offsetY = (minY + maxY) / 2;
    this.#frame = {
      cx: frame.cx + cos * offsetX - sin * offsetY,
      cy: frame.cy + sin * offsetX + cos * offsetY,
      width: maxX - minX + SELECTION_PAD_CSS * 2,
      height: maxY - minY + SELECTION_PAD_CSS * 2,
      rotation,
    };
  }

  /** 当前定向框的轴对齐外接矩形（用于浮层避让 / 调试状态） */
  #getSelectionRect() {
    const frame = this.#getSelectionFrame();
    return frame ? axisRectOfFrame(frame) : null;
  }

  #renderHandles() {
    if (!this.#handles) return;
    const mode = this.#transformMode;
    let names = [];
    if (mode === 'resize-ratio') names = ['nw', 'ne', 'se', 'sw'];
    else if (mode === 'resize-free') names = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
    else if (mode === 'rotate') names = ['rotate'];
    const signature = `${mode || ''}:${names.join(',')}`;
    if (this.#handles.dataset.signature === signature) return;
    this.#handles.dataset.signature = signature;
    this.#handles.replaceChildren();
    for (const name of names) {
      const handle = document.createElement('span');
      handle.className = `selection-handle selection-handle-${name}`;
      handle.dataset.handle = name;
      if (name === 'rotate') handle.textContent = '↻';
      this.#handles.appendChild(handle);
    }
  }

  #previewStrokeFor(stroke) {
    const preview = this.#stylePreview;
    if (!preview) return stroke;
    if (preview.group === 'image') return stroke;
    const isHighlighter = stroke.tool === 'highlighter';
    if ((preview.group === 'highlighter') !== isHighlighter) return stroke;
    return { ...stroke, [preview.prop]: preview.value };
  }

  #redrawSelectionOverlay() {
    const layer = this.#layer;
    const canvas = this.#canvas;
    const ctx = this.#ctx || (canvas ? canvas.getContext('2d') : null);
    if (!layer?.viewport || !canvas || !ctx) return;
    const frame = this.#getSelectionFrame();
    if (!frame) return;
    const totalSelected = this.#selected.size + this.#selectedImages.size;
    // 只选中一张图片时，选框边框本身就是蓝色描边；覆盖层 canvas 无事可做。
    // 隐藏它可避免为大图白建/合成一张整幅透明画布（插入大图后操作发卡的重要来源）。
    if (this.#selected.size === 0 && totalSelected <= 1) {
      canvas.style.display = 'none';
      if (canvas.width !== 1 || canvas.height !== 1) {
        canvas.width = 1;
        canvas.height = 1;
      }
      return;
    }
    canvas.style.display = '';
    const deviceDpr = window.devicePixelRatio || 1;
    const budgetDpr = Math.sqrt(MAX_OVERLAY_PIXELS / Math.max(1, frame.width * frame.height));
    const dpr = clamp(Math.min(deviceDpr, 2.5, budgetDpr), 0.25, 2.5);
    const pixelWidth = Math.max(1, Math.round(frame.width * dpr));
    const pixelHeight = Math.max(1, Math.round(frame.height * dpr));
    if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
    if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
    this.#ctx = ctx;
    const zoom = layer.zoom;
    const toCss = (x, y) => layer.toCss(x, y);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, pixelWidth, pixelHeight);
    ctx.setTransform(pixelWidth / frame.width, 0, 0, pixelHeight / frame.height, 0, 0);
    ctx.translate(frame.width / 2, frame.height / 2);
    ctx.rotate(-(frame.rotation || 0));
    ctx.translate(-frame.cx, -frame.cy);
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    const strokes = [...this.#selected].map((stroke) => this.#previewStrokeFor(stroke));
    // 先在覆盖层画一圈加粗蓝色，再用 destination-out 挖掉原线宽的中心，
    // 静置时只留下描边环，原笔迹/荧光笔仍由下方真实图层显示（不会因叠加而变色）。
    for (const stroke of strokes) {
      const halo = {
        ...stroke,
        width: stroke.width + HALO_EXTRA_CSS / Math.max(0.1, zoom),
        color: '#3b82f6',
        opacity: 1,
      };
      drawInkStroke(ctx, halo, { toCss, zoom, plain: true });
    }
    ctx.save();
    ctx.globalCompositeOperation = 'destination-out';
    for (const stroke of strokes) {
      drawInkStroke(ctx, { ...stroke, opacity: 1, color: '#000000' }, { toCss, zoom, plain: true });
    }
    ctx.restore();
    // 拖动变换或拖滑块预览时，真实笔画已从历史分块临时隐藏；
    // 此时覆盖层需要把笔画本体也画出来，让预览完整可见。
    const previewing =
      this.#gesture?.kind === 'transform' ||
      (!!this.#stylePreview && this.#stylePreview.group !== 'image');
    if (previewing) {
      for (const stroke of strokes) {
        // 预览层是透明离屏画布：用 source-over + 原始透明度绘制，
        // 避免荧光笔的 multiply 在透明底上丢失/变黑。提交后仍由真实渲染管线合成。
        ctx.save();
        ctx.globalAlpha = clamp(Number(stroke.opacity ?? 1), 0.05, 1);
        drawInkStroke(ctx, stroke, { toCss, zoom, plain: true });
        ctx.restore();
      }
    }
    // 多选/混合选择时，普通笔迹有蓝色描边环，图片也必须逐个描蓝边；
    // 否则混合选择里只有整组的选框边框，图片看起来像“没被选中”。
    if (totalSelected > 1) {
      ctx.save();
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = 1;
      ctx.lineJoin = 'round';
      for (const image of this.#selectedImages) {
        const imageFrame = this.#currentImageFrame(image, layer);
        const corners = imageFrameCorners(imageFrame);
        const trace = () => {
          ctx.beginPath();
          ctx.moveTo(corners[0].x, corners[0].y);
          for (let i = 1; i < corners.length; i += 1) ctx.lineTo(corners[i].x, corners[i].y);
          ctx.closePath();
        };
        // 先画一圈白底描边，深色图片上也能看清蓝边
        trace();
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.92)';
        ctx.lineWidth = 4;
        ctx.stroke();
        trace();
        ctx.strokeStyle = '#3b82f6';
        ctx.lineWidth = 2;
        ctx.stroke();
      }
      ctx.restore();
    }
  }

  #updateMenuState() {
    if (!this.#menu) return;
    const hasSelection = this.#hasSelection();
    if (!hasSelection) {
      this.#hideMenu();
      return;
    }
    const penCount = this.#getGroupTargets('pen').length;
    const highlighterCount = this.#getGroupTargets('highlighter').length;
    const imageCount = this.#selectedImages.size;
    for (const button of this.#menu.querySelectorAll('.m-item')) {
      const action = button.dataset.action;
      const active =
        (action === 'resize-ratio' ||
          action === 'resize-free' ||
          action === 'rotate') &&
        action === this.#transformMode;
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
      button.classList.toggle('pressed', active);
      if (action === 'toggle-dash') button.disabled = penCount === 0;
      if (action === 'color' || action === 'width') {
        button.disabled = penCount + highlighterCount === 0;
      }
      if (action === 'opacity') button.disabled = highlighterCount === 0 && imageCount === 0;
      if (action === 'alt-text' || action === 'replace-image') {
        button.disabled = imageCount === 0;
      }
      const pageCount = this.#annotator.engine?.pageCount || 0;
      if (action === 'move-prev') button.disabled = this.#pageIndex <= 0;
      if (action === 'move-next') {
        button.disabled = pageCount > 0 && this.#pageIndex >= pageCount - 1;
      }
      if (action === 'move-page') button.disabled = pageCount <= 1;
    }
    this.#syncStylePopoverAvailability();
  }

  #hideMenu() {
    this.#cancelMenuShow();
    this.#menuVisible = false;
    const menu = this.#menu;
    if (!menu) return;
    menu.classList.remove('open');
    // 不可见的菜单绝不允许再接收点击：显式同步 visibility / pointer-events，
    // 避免“看不到菜单但还能凭空点到按钮”的幽灵点击。
    menu.style.visibility = 'hidden';
    menu.style.pointerEvents = 'none';
    menu.setAttribute('aria-hidden', 'true');
  }

  #showMenu() {
    if (!this.#hasSelection()) return;
    this.#menuVisible = true;
    this.#layoutMenu();
  }

  #cancelMenuShow() {
    if (!this.#menuShowTimer) return;
    clearTimeout(this.#menuShowTimer);
    this.#menuShowTimer = 0;
  }

  #scheduleShowMenu() {
    this.#cancelMenuShow();
    this.#menuShowTimer = window.setTimeout(() => {
      this.#menuShowTimer = 0;
      if (this.#destroyed || this.#gesture || !this.#hasSelection()) return;
      this.#showMenu();
    }, 0);
  }

  #layoutMenu() {
    const menu = this.#menu;
    if (!menu) return;
    if (!this.#menuVisible || !this.#hasSelection() || !this.#box || !this.#layer || this.#gesture) {
      menu.classList.remove('open');
      menu.style.visibility = 'hidden';
      menu.style.pointerEvents = 'none';
      menu.setAttribute('aria-hidden', 'true');
      return;
    }
    const maxWidth = Math.max(220, Math.min(300, window.innerWidth - MENU_MARGIN * 2));
    menu.style.boxSizing = 'border-box';
    menu.style.display = 'flex';
    menu.style.flexDirection = 'row';
    menu.style.flexWrap = 'wrap';
    menu.style.justifyContent = 'flex-start';
    menu.style.alignContent = 'center';
    menu.style.width = 'max-content';
    menu.style.maxWidth = `${maxWidth}px`;
    menu.style.gridTemplateColumns = 'none';
    menu.style.right = 'auto';
    menu.style.bottom = 'auto';
    menu.style.left = '0px';
    menu.style.top = '0px';
    menu.style.visibility = 'hidden';
    menu.style.pointerEvents = 'none';
    menu.classList.add('open');
    const width = Math.min(menu.offsetWidth || maxWidth, maxWidth);
    const height = menu.offsetHeight;
    const selectionRect = this.#box.getBoundingClientRect();
    const box = {
      left: selectionRect.left,
      right: selectionRect.right,
      top: selectionRect.top,
      bottom: selectionRect.bottom,
      width: selectionRect.width,
      height: selectionRect.height,
    };
    // 底部模式 dock 是主要操作区；菜单优先避开它。顶部也保留安全边距。
    const dock = document.getElementById('dockMain');
    const dockVisible = dock && dock.getClientRects().length > 0;
    const dockTop = dockVisible ? dock.getBoundingClientRect().top - MENU_GAP : window.innerHeight - MENU_MARGIN;
    const safeTop = MENU_MARGIN;
    const safeBottom = Math.max(safeTop + height, Math.min(window.innerHeight - MENU_MARGIN, dockTop));
    const safeLeft = MENU_MARGIN;
    const safeRight = window.innerWidth - MENU_MARGIN;
    const clampX = (left) => Math.round(clamp(left, safeLeft, Math.max(safeLeft, safeRight - width)));
    const candidates = [
      {
        // 首选：蓝色边框正下方
        left: box.left + box.width / 2 - width / 2,
        top: box.bottom + MENU_GAP,
      },
      { left: box.left + box.width / 2 - width / 2, top: box.top - height - MENU_GAP },
      { left: box.right + MENU_GAP, top: box.top + box.height / 2 - height / 2 },
      { left: box.left - width - MENU_GAP, top: box.top + box.height / 2 - height / 2 },
    ];
    let chosen = null;
    for (const candidate of candidates) {
      if (
        candidate.left >= safeLeft &&
        candidate.left + width <= safeRight &&
        candidate.top >= safeTop &&
        candidate.top + height <= safeBottom
      ) {
        chosen = candidate;
        break;
      }
    }
    if (!chosen) {
      const belowTop = box.bottom + MENU_GAP;
      const aboveTop = box.top - height - MENU_GAP;
      const belowFits = belowTop + height <= safeBottom;
      const aboveFits = aboveTop >= safeTop;
      if (belowFits || (!aboveFits && box.bottom <= (safeTop + safeBottom) / 2)) {
        chosen = {
          left: clampX(box.left + box.width / 2 - width / 2),
          top: clamp(belowTop, safeTop, Math.max(safeTop, safeBottom - height)),
        };
      } else {
        chosen = {
          left: clampX(box.left + box.width / 2 - width / 2),
          top: clamp(aboveTop, safeTop, Math.max(safeTop, safeBottom - height)),
        };
      }
    }
    menu.style.left = `${Math.round(chosen.left)}px`;
    menu.style.top = `${Math.round(chosen.top)}px`;
    menu.style.visibility = 'visible';
    menu.style.pointerEvents = 'auto';
    menu.setAttribute('aria-hidden', 'false');
  }

  #scheduleMenuLayout() {
    if (this.#layoutRaf) return;
    this.#layoutRaf = requestAnimationFrame(() => {
      this.#layoutRaf = 0;
      if (!this.#hasSelection() || this.#gesture) return;
      this.#layoutMenu();
      this.#layoutStylePanel();
    });
  }

  /* ---------------- 菜单 DOM / 样式浮层 ---------------- */

  #buildMenu() {
    const menu = document.createElement('div');
    // 直接复用现有“更多”菜单的外观、悬停/按压动画与深浅主题变量。
    menu.className = 'more-menu top-menu';
    menu.id = 'selectionActionMenu';
    // 选区菜单必须瞬间达到可见态：淡入期间若已可点击，会出现“菜单还没出现却点到按钮”。
    menu.style.transition = 'none';
    menu.setAttribute('role', 'toolbar');
    menu.setAttribute('aria-label', '选区操作');
    for (const item of MENU_ITEMS) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'm-item';
      if (item.danger) button.style.color = '#ff453a';
      button.dataset.action = item.action;
      button.title = item.title;
      button.setAttribute('aria-pressed', 'false');
      button.textContent = item.label;
      // 菜单项按文字宽度自适应排列，不固定每行两项
      button.style.flex = '0 0 auto';
      button.addEventListener('pointerdown', (event) => {
        event.stopPropagation();
        // 记录真实落在按钮上的按压开始时间；用来区分触摸屏兼容事件产生的延迟 click。
        button.__pressStartedAt = performance.now();
        button.classList.add('pressed');
      });
      const release = () => {
        window.setTimeout(() => {
          if (button.getAttribute('aria-pressed') !== 'true') button.classList.remove('pressed');
        }, 100);
      };
      button.addEventListener('pointerup', (event) => {
        const startedAt = Number(button.__pressStartedAt) || 0;
        release();
        if (event.pointerType === 'mouse' && event.button !== 0) return;
        if (!startedAt || performance.now() - startedAt > 2000) return;
        button.__pressStartedAt = 0;
        event.preventDefault();
        event.stopPropagation();
        // 指针点击在 pointerup 直接执行；click 仅保留给键盘/辅助技术，避免触摸屏
        // 补发的兼容 click 命中刚出现的菜单按钮。
        this.#handleMenuAction(item.action);
      });
      button.addEventListener('pointercancel', release);
      button.addEventListener('pointercancel', () => {
        button.__pressStartedAt = 0;
      });
      button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (event.detail !== 0) return;
        this.#handleMenuAction(item.action);
      });
      menu.appendChild(button);
    }
    menu.addEventListener('pointerdown', (event) => event.stopPropagation());
    menu.addEventListener('click', (event) => event.stopPropagation());
    document.body.appendChild(menu);
    this.#menu = menu;
  }

  #buildStylePopover() {
    const popover = document.createElement('div');
    // 样式菜单直接复用现有底部设置面板的 .panel / .p-head / .row / .seg / .swatches 样式
    popover.className = 'panel selection-style-panel';
    popover.id = 'selectionStylePanel';
    popover.setAttribute('role', 'dialog');
    popover.setAttribute('aria-label', '批量调整选中笔画样式');

    popover.addEventListener('pointerdown', (event) => event.stopPropagation());
    popover.addEventListener('click', (event) => event.stopPropagation());
    popover.addEventListener('input', (event) => {
      const target = event.target;
      if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) return;
      const group = target.dataset.group;
      const prop = target.dataset.prop;
      if (!group || !prop) return;
      this.#handleStyleInput(group, prop, target.value, false);
    });
    popover.addEventListener('change', (event) => {
      const target = event.target;
      if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) return;
      const group = target.dataset.group;
      const prop = target.dataset.prop;
      if (!group || !prop) return;
      this.#handleStyleInput(group, prop, target.value, true);
    });
    document.body.appendChild(popover);
    this.#popover = popover;
  }

  /** 每种样式使用独立菜单；笔迹/荧光笔通过标签页切换，只显示当前标签页的控件 */
  /** 每种样式使用独立菜单；笔迹/荧光笔用标签页切换，直接复用现有 .panel/.seg/.swatches 样式 */
  #renderStylePopoverContent() {
    const popover = this.#popover;
    if (!popover) return;
    const prop = this.#popoverTarget;
    const labels = {
      color: '更改颜色',
      width: '更改粗细',
      opacity: '更改透明度',
      alt: '替换文字',
      'move-page': '移动到指定页',
    };
    const group = prop === 'alt' ? 'image' : this.#popoverGroup;
    this.#popoverGroup = group;
    popover.dataset.target = prop;
    // “移动到指定页”沿用“跳至”弹窗的 top-popover 外观变量（定位仍由选区面板布局接管）。
    popover.classList.toggle('top-panel', prop === 'move-page');
    popover.classList.toggle('top-popover', prop === 'move-page');

    const head = document.createElement('div');
    head.className = 'p-head';
    const title = document.createElement('span');
    title.className = 'p-title';
    title.textContent = labels[prop] || '批量样式';
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'p-close';
    close.setAttribute('aria-label', '关闭样式菜单');
    close.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg>';
    close.addEventListener('click', () => this.#closeStylePopover({ commit: true }));
    head.append(title, close);

    const body = document.createElement('div');
    body.className = 'p-body show';
    if (prop === 'move-page') {
      const pageCount = Math.max(1, this.#annotator.engine?.pageCount || 1);
      const currentPage = this.#pageIndex + 1;
      const defaultPage = currentPage < pageCount ? currentPage + 1 : Math.max(1, currentPage - 1);
      // 与“跳至”面板保持同一套控件与交互：文本输入 + 按钮 + 滑块 + 提示。
      const row = document.createElement('div');
      row.className = 'row';
      row.style.marginTop = '0';
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'top-input selection-move-page-input';
      input.inputMode = 'numeric';
      input.placeholder = `页码 1 - ${pageCount}`;
      input.value = String(defaultPage);
      input.setAttribute('aria-label', '目标页码');
      const apply = document.createElement('button');
      apply.type = 'button';
      apply.className = 'btn-primary selection-move-page-apply';
      apply.textContent = '移动';
      row.append(input, apply);
      const sliderRow = document.createElement('div');
      sliderRow.className = 'row jump-slider-row';
      const slider = document.createElement('input');
      slider.type = 'range';
      slider.className = 'selection-move-page-slider';
      slider.min = '1';
      slider.max = String(pageCount);
      slider.step = '1';
      slider.value = String(defaultPage);
      slider.setAttribute('aria-label', '快速选择目标页码');
      const sliderVal = document.createElement('span');
      sliderVal.className = 'val selection-move-page-val';
      sliderVal.textContent = String(defaultPage);
      sliderRow.append(slider, sliderVal);
      const hint = document.createElement('p');
      hint.className = 'hint';
      hint.textContent = `只支持输入页码，回车快捷移动（当前第 ${currentPage} 页）。`;
      const submit = () => {
        const value = Number.parseInt(input.value, 10);
        if (!Number.isInteger(value) || value < 1 || value > pageCount) {
          hint.textContent = `请输入 1–${pageCount} 之间的页码`;
          input.focus();
          return;
        }
        if (value === currentPage) {
          hint.textContent = '批注已在当前页，请选择其他页';
          input.focus();
          return;
        }
        this.#closeStylePopover();
        this.#moveSelectionToPage(value - 1);
      };
      apply.addEventListener('click', submit);
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          submit();
        }
      });
      slider.addEventListener('input', () => {
        const page = Math.max(1, Math.min(pageCount, Number(slider.value) || 1));
        input.value = String(page);
        sliderVal.textContent = String(page);
        // 与“跳至”面板一致：滑块只更新输入框，等点击“移动”或回车后才执行。
      });
      input.addEventListener('input', () => {
        const page = Number.parseInt(input.value, 10);
        if (!Number.isFinite(page)) return;
        slider.value = String(Math.min(pageCount, Math.max(1, page)));
        sliderVal.textContent = slider.value;
      });
      body.append(row, sliderRow, hint);
      popover.replaceChildren(head, body);
      return;
    }
    if (prop === 'alt') {
      const targets = this.#getGroupTargets('image');
      const row = document.createElement('label');
      row.className = 'row';
      row.style.alignItems = 'flex-start';
      const label = document.createElement('span');
      label.className = 'lbl';
      label.style.paddingTop = '7px';
      label.textContent = 'Alt';
      const wrap = document.createElement('div');
      wrap.style.flex = '1';
      wrap.style.minWidth = '0';
      const area = document.createElement('textarea');
      area.className = 'selection-alt-input';
      area.dataset.group = 'image';
      area.dataset.prop = 'altText';
      area.rows = 3;
      area.maxLength = 2000;
      area.placeholder = '填写图片替换文字（Alt Text）';
      area.setAttribute('aria-label', '图片替换文字（Alt Text）');
      area.value = targets[0]?.altText || '';
      area.addEventListener('input', () => {
        this.#handleStyleInput('image', 'altText', area.value, false);
      });
      area.addEventListener('change', () => {
        this.#handleStyleInput('image', 'altText', area.value, true);
      });
      const hint = document.createElement('p');
      hint.className = 'hint';
      hint.textContent = '用于无障碍与导出元数据，最多 2000 字；Ctrl/⌘ + Enter 应用。';
      const actions = document.createElement('div');
      actions.className = 'row';
      actions.style.justifyContent = 'flex-end';
      actions.style.margin = '8px 0 0';
      const apply = document.createElement('button');
      apply.type = 'button';
      apply.className = 'btn-primary selection-alt-apply';
      apply.textContent = '应用';
      apply.addEventListener('click', () => {
        this.#handleStyleInput('image', 'altText', area.value, true);
        this.#syncStylePopoverValues();
      });
      area.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
          event.preventDefault();
          apply.click();
        }
      });
      actions.appendChild(apply);
      wrap.append(area, hint, actions);
      row.append(label, wrap);
      body.appendChild(row);
      popover.replaceChildren(head, body);
      this.#syncStylePopoverValues();
      this.#layoutStylePanel();
      return;
    }
    const tabsRow = document.createElement('div');
    tabsRow.className = 'row';
    tabsRow.style.marginTop = '0';
    const seg = document.createElement('div');
    seg.className = 'seg';
    seg.setAttribute('role', 'tablist');
    seg.setAttribute('aria-label', '笔画类型');
    const indicator = document.createElement('div');
    indicator.className = 'seg-ind';
    seg.appendChild(indicator);
    const tabGroups =
      prop === 'opacity' && this.#selectedImages.size
        ? ['pen', 'highlighter', 'image']
        : ['pen', 'highlighter'];
    for (const tabGroup of tabGroups) {
      const targets = this.#getGroupTargets(tabGroup);
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.dataset.tabGroup = tabGroup;
      tab.textContent = `${tabGroup === 'pen' ? '笔迹' : tabGroup === 'image' ? '图片' : '荧光笔'} ${targets.length}`;
      tab.classList.toggle('on', tabGroup === group);
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-selected', tabGroup === group ? 'true' : 'false');
      if (prop === 'opacity' && tabGroup === 'pen') {
        tab.disabled = true;
        tab.title = '透明度仅支持荧光笔';
      }
      tab.addEventListener('click', () => {
        if (tab.disabled || this.#popoverGroup === tabGroup) return;
        if (this.#stylePreview) this.#commitStylePreview();
        this.#popoverGroup = tabGroup;
        this.#renderStylePopoverContent();
        this.#syncStylePopoverAvailability();
        this.#syncStylePopoverValues();
      });
      seg.appendChild(tab);
    }
    tabsRow.appendChild(seg);
    body.appendChild(tabsRow);

    const targets = this.#getGroupTargets(group);
    if (!targets.length) {
      const hint = document.createElement('p');
      hint.className = 'hint';
      hint.textContent =
        group === 'pen'
          ? '当前选区没有普通笔迹'
          : group === 'image'
            ? '当前选区没有图片'
            : '当前选区没有荧光笔';
      body.appendChild(hint);
    } else if (prop === 'color') {
      const row = document.createElement('div');
      row.className = 'row';
      const label = document.createElement('span');
      label.className = 'lbl';
      label.textContent = '颜色';
      const swatches = document.createElement('div');
      swatches.className = 'swatches';
      const palette = this.#annotator.getColorPalettes?.()?.[group] || [];
      for (const color of palette) {
        const swatch = document.createElement('button');
        swatch.type = 'button';
        swatch.className = 'sw';
        swatch.dataset.group = group;
        swatch.dataset.color = color;
        swatch.style.background = color;
        swatch.style.setProperty('--sw-color', color);
        swatch.title = color;
        swatch.setAttribute('aria-label', `${group === 'pen' ? '笔迹' : '荧光笔'}颜色 ${color}`);
        swatch.addEventListener('click', () => {
          this.#previewStyleValue(group, 'color', color);
          this.#commitStylePreview();
          this.#syncStylePopoverValues();
        });
        swatches.appendChild(swatch);
      }
      const custom = document.createElement('button');
      custom.type = 'button';
      custom.className = 'sw sw-custom';
      custom.dataset.customColor = group;
      custom.title = '自定义颜色';
      custom.setAttribute('aria-label', '自定义颜色');
      custom.innerHTML = '<span class="sw-glyph" aria-hidden="true"></span>';
      custom.addEventListener('click', () => {
        const current = this.#currentStyleValue(group, 'color') || (group === 'highlighter' ? '#facc15' : '#111111');
        this.#closeStylePopover({ commit: true });
        this.#requestColorPicker(group, current);
      });
      swatches.appendChild(custom);
      row.append(label, swatches);
      body.appendChild(row);
    } else {
      const row = document.createElement('label');
      row.className = 'row';
      const label = document.createElement('span');
      label.className = 'lbl';
      label.textContent = prop === 'width' ? '粗细' : '透明度';
      const input = document.createElement('input');
      input.type = 'range';
      input.dataset.group = group;
      input.dataset.prop = prop;
      const limits =
        prop === 'width'
          ? this.#annotator.getWidthLimits(group)
          : this.#getOpacityLimits(group);
      input.min = String(limits.min);
      input.max = String(limits.max);
      input.step = String(limits.step);
      const val = document.createElement('span');
      val.className = 'val';
      val.dataset.value = `${group}:${prop}`;
      row.append(label, input, val);
      body.appendChild(row);
    }
    popover.replaceChildren(head, body);
    this.#syncStylePopoverValues();
    this.#layoutStyleSegment();
  }

  #currentStyleValue(group, prop) {
    const targets = this.#getGroupTargets(group);
    if (!targets.length) return null;
    const preview =
      this.#stylePreview && this.#stylePreview.group === group && this.#stylePreview.prop === prop
        ? this.#stylePreview
        : null;
    return (
      preview?.value ??
      targets[0][prop] ??
      (prop === 'opacity'
        ? 0.4
        : prop === 'color'
          ? '#111111'
          : prop === 'altText'
            ? ''
            : 2)
    );
  }

  #layoutStyleSegment() {
    const popover = this.#popover;
    const seg = popover?.querySelector('.seg');
    if (!seg) return;
    const indicator = seg.querySelector('.seg-ind');
    const buttons = [...seg.querySelectorAll('button')];
    const index = Math.max(0, buttons.findIndex((button) => button.classList.contains('on')));
    const width = (seg.clientWidth - 4) / Math.max(1, buttons.length);
    if (width <= 0 || !indicator) return;
    indicator.style.width = `${width}px`;
    indicator.style.transform = `translateX(${index * width}px)`;
  }

  #requestColorPicker(group, color) {
    // 复用现有自定义颜色选择器（#color-picker-dialog），选完后回调只作用于当前选中类型的笔画
    window.dispatchEvent(
      new CustomEvent('wutong:selection-pick-color', {
        detail: {
          group,
          color,
          onPick: (hex) => {
            this.#previewStyleValue(group, 'color', hex);
            this.#commitStylePreview();
          },
        },
      })
    );
  }

  #openStylePopover(prop) {
    if (this.#stylePreview) this.#commitStylePreview();
    this.#popoverTarget = prop;
    const popover = this.#popover;
    if (!popover) return;
    const penCount = this.#getGroupTargets('pen').length;
    const highlighterCount = this.#getGroupTargets('highlighter').length;
    const imageCount = this.#selectedImages.size;
    if (prop === 'alt') {
      this.#popoverGroup = 'image';
    } else if (prop === 'opacity') {
      if (this.#popoverGroup === 'image' && imageCount) this.#popoverGroup = 'image';
      else if (highlighterCount) this.#popoverGroup = 'highlighter';
      else if (imageCount) this.#popoverGroup = 'image';
      else this.#popoverGroup = 'highlighter';
    } else if (this.#popoverGroup === 'highlighter' && highlighterCount) {
      this.#popoverGroup = 'highlighter';
    } else if (penCount) {
      this.#popoverGroup = 'pen';
    } else if (highlighterCount) {
      this.#popoverGroup = 'highlighter';
    } else {
      this.#popoverGroup = 'pen';
    }
    this.#hideMenu();
    popover.classList.add('open');
    this.#renderStylePopoverContent();
    this.#syncStylePopoverAvailability();
    this.#syncStylePopoverValues();
    this.#layoutStylePanel();
  }

  /** “指定页”移动面板：复用样式面板的位置/外观，校验页码后执行跨页移动。 */
  #openMovePagePopover() {
    if (this.#stylePreview) this.#commitStylePreview();
    const popover = this.#popover;
    if (!popover) return;
    this.#popoverTarget = 'move-page';
    this.#hideMenu();
    popover.classList.add('open');
    this.#renderStylePopoverContent();
    this.#layoutStylePanel();
  }

  #closeStylePopover({ commit = false } = {}) {
    const popover = this.#popover;
    if (!popover || !popover.classList.contains('open')) {
      if (commit) this.#commitStylePreview();
      return;
    }
    if (commit) this.#commitStylePreview();
    popover.classList.remove('open');
  }

  /** 样式面板复用 .panel 外观，但定位在选框旁边（优先右侧 / 左侧） */
  #layoutStylePanel() {
    const panel = this.#popover;
    if (!panel || !panel.classList.contains('open') || !this.#box) return;
    const width = panel.offsetWidth;
    const height = panel.offsetHeight;
    if (!width || !height) return;
    const rect = this.#box.getBoundingClientRect();
    const gap = 12;
    const margin = MENU_MARGIN;
    const dock = document.getElementById('dockMain');
    const dockVisible = dock && dock.getClientRects().length > 0;
    const safeBottom = Math.max(
      margin + height,
      Math.min(
        window.innerHeight - margin,
        dockVisible ? dock.getBoundingClientRect().top - MENU_GAP : window.innerHeight - margin
      )
    );
    const maxLeft = Math.max(margin, window.innerWidth - margin - width);
    const maxTop = Math.max(margin, safeBottom - height);
    const clampX = (left) => Math.round(clamp(left, margin, maxLeft));
    const clampY = (top) => Math.round(clamp(top, margin, maxTop));
    const candidates = [
      { left: rect.right + gap, top: rect.top + rect.height / 2 - height / 2 },
      { left: rect.left - width - gap, top: rect.top + rect.height / 2 - height / 2 },
      { left: rect.left + rect.width / 2 - width / 2, top: rect.bottom + gap },
      { left: rect.left + rect.width / 2 - width / 2, top: rect.top - height - gap },
    ];
    let chosen = candidates.find(
      (candidate) =>
        candidate.left >= margin &&
        candidate.left + width <= window.innerWidth - margin &&
        candidate.top >= margin &&
        candidate.top + height <= safeBottom
    );
    if (!chosen) {
      // 四周都放不下时不能在屏幕底部“兜底”：按可用空间比例选择最宽敞的一侧，
      // 优先停在选框旁边（右侧 / 左侧 / 上方 / 下方），允许紧贴视口边缘少量重叠。
      const rightSpace = window.innerWidth - margin - (rect.right + gap);
      const leftSpace = rect.left - gap - margin;
      const topSpace = rect.top - gap - margin;
      const bottomSpace = safeBottom - (rect.bottom + gap);
      const options = [
        { index: 0, score: rightSpace / width },
        { index: 1, score: leftSpace / width },
        { index: 2, score: bottomSpace / height },
        { index: 3, score: topSpace / height },
      ].sort((a, b) => b.score - a.score);
      const side = candidates[options[0].index];
      chosen = { left: side.left, top: side.top };
    }
    panel.style.transform = 'none';
    panel.style.left = `${clampX(chosen.left)}px`;
    panel.style.top = `${clampY(chosen.top)}px`;
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';
  }

  #syncStylePopoverAvailability() {
    const popover = this.#popover;
    if (!popover) return;
    for (const group of ['pen', 'highlighter', 'image']) {
      const targets = this.#getGroupTargets(group);
      const tab = popover.querySelector(`[data-tab-group="${group}"]`);
      if (tab) {
        tab.textContent = `${group === 'pen' ? '笔迹' : group === 'image' ? '图片' : '荧光笔'} ${targets.length}`;
      }
    }
    this.#layoutStyleSegment();
  }

  #syncStylePopoverValues() {
    const popover = this.#popover;
    if (!popover) return;
    const group = this.#popoverGroup;
    const prop = this.#popoverTarget;
    const valueProp = prop === 'alt' ? 'altText' : prop;
    const targets = this.#getGroupTargets(group);
    if (!targets.length) return;
    const value = this.#currentStyleValue(group, valueProp);
    const textarea = popover.querySelector(`textarea[data-group="${group}"]`);
    if (textarea && document.activeElement !== textarea) {
      textarea.value = String(value ?? '');
    }
    for (const input of popover.querySelectorAll(`input[data-group="${group}"]`)) {
      if (document.activeElement !== input) input.value = String(value);
    }
    const output = popover.querySelector(`[data-value="${group}:${prop}"]`);
    if (output) {
      output.textContent =
        prop === 'opacity' ? Number(value).toFixed(2) : formatNumber(Number(value));
    }
    if (prop === 'color') {
      const activeColor = String(value).toLowerCase();
      const palette = this.#annotator.getColorPalettes?.()?.[group] || [];
      let matchedPreset = false;
      for (const swatch of popover.querySelectorAll(`.sw[data-color]`)) {
        if (swatch.dataset.group !== group) continue;
        const active = String(swatch.dataset.color).toLowerCase() === activeColor;
        if (active) matchedPreset = true;
        swatch.classList.toggle('on', active);
      }
      const custom = popover.querySelector(`.sw-custom[data-custom-color="${group}"]`);
      if (custom) {
        custom.style.setProperty('--sw-fill', activeColor);
        custom.classList.toggle('on', !matchedPreset || !palette.length);
      }
    }
  }

  /** 当前渲染（或手势预览）中的图片定向框，供选框与蓝色描边使用 */
  #currentImageFrame(image, layer) {
    const gesture = this.#gesture;
    if (gesture?.kind === 'transform' && gesture.images?.includes(image)) {
      const base = gesture.imageFrames?.get(image.id);
      if (base && gesture.preview) {
        return mapImageFrameThroughSelection(base, gesture.originalFrame, gesture.preview);
      }
    }
    return imageAnnotationCssFrame(image, layer);
  }

  /* ---------------- 全局事件 ---------------- */

  #bindGlobalEvents() {
    window.addEventListener('keydown', this.#onKeyDown, true);
    window.addEventListener('resize', this.#onViewportChange, { passive: true });
    document.addEventListener('pointerdown', this.#onDocumentPointerDown, true);
    const scroller = document.getElementById('viewer');
    scroller?.addEventListener('scroll', this.#onViewportChange, { passive: true });
  }

  #onDocumentPointerDown = (event) => {
    const target = event.target;
    if (!(target instanceof Node)) return;
    if (this.#menu?.contains(target) || this.#popover?.contains(target)) return;
    if (this.#popover?.classList.contains('open')) this.#closeStylePopover({ commit: true });
  };

  #onViewportChange = () => {
    if (!this.#hasSelection()) return;
    this.#scheduleMenuLayout();
  };

  #onKeyDown = (event) => {
    if (this.#destroyed || this.#annotator.activeTool !== 'select') return;
    const target = event.target;
    if (target instanceof HTMLElement) {
      const tag = target.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) {
        if (event.key === 'Escape') {
          this.#cancelStylePreview();
          this.#closeStylePopover({ commit: false });
        }
        return;
      }
    }
    if (event.key === 'Escape') {
      if (this.#gesture) {
        event.preventDefault();
        this.cancelGesture();
        return;
      }
      if (this.#stylePreview || this.#popover?.classList.contains('open')) {
        event.preventDefault();
        this.#cancelStylePreview();
        this.#closeStylePopover({ commit: false });
        return;
      }
      if (this.#hasSelection()) {
        event.preventDefault();
        this.#clearSelectionOnly();
      }
      return;
    }
    if (event.key === 'Delete' || event.key === 'Backspace') {
      if (this.#hasSelection() && !this.#gesture) {
        event.preventDefault();
        this.#closeStylePopover({ commit: true });
        this.#deleteSelection();
      }
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
      if (this.#gesture) return;
      event.preventDefault();
      this.#selectAllOnVisiblePage();
    }
  };

  #selectAllOnVisiblePage() {
    const pageIndex = this.#annotator.currentPageIndex?.();
    if (!Number.isInteger(pageIndex)) return;
    const layer = this.#annotator.getLayerForPage(pageIndex);
    if (!layer?.ready) return;
    const list = layer.strokes;
    const images = layer.images || [];
    const scope = this.#selectScope();
    const selectedStrokes = list.filter((stroke) =>
      stroke.tool === 'highlighter' ? scope.highlighter : scope.pen
    );
    const selectedImages = scope.image ? images : [];
    if (!selectedStrokes.length && !selectedImages.length) {
      this.#clearSelectionOnly();
      return;
    }
    this.#closeStylePopover({ commit: true });
    this.#selected = new Set(selectedStrokes);
    this.#selectedImages = new Set(selectedImages);
    this.#frame = null;
    this.#pageIndex = pageIndex;
    this.#layer = layer;
    this.#transformMode = null;
    this.#refreshVisual();
  }

  /* ---------------- 调试 ---------------- */

  destroy() {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.cancelPendingInteraction();
    window.removeEventListener('keydown', this.#onKeyDown, true);
    window.removeEventListener('resize', this.#onViewportChange);
    document.removeEventListener('pointerdown', this.#onDocumentPointerDown, true);
    document.getElementById('viewer')?.removeEventListener('scroll', this.#onViewportChange);
    if (this.#layoutRaf) cancelAnimationFrame(this.#layoutRaf);
    this.#menu?.remove();
    this.#popover?.remove();
    this.#root?.remove();
    this.#menu = null;
    this.#popover = null;
    this.#root = null;
  }
}
