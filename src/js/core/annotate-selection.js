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
  AddStrokesCommand,
  EraseStrokesCommand,
  ModifyStrokesCommand,
} from './annotate-history.js';
import {
  appendPathPoint,
  normalizeRect,
  polygonBounds,
  strokeHitsPolygon,
  strokeHitsRect,
} from './annotate-selection-geometry.js';

const SELECTION_PAD_CSS = 6;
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

const SNAPSHOT_FIELDS = ['color', 'width', 'opacity', 'style', 'mode', 'isArrow'];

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

const MENU_ITEMS = [
  { action: 'resize-ratio', label: '调整大小（定比例）', title: '拖拽四角等比例缩放' },
  { action: 'resize-free', label: '调整大小（不定比例）', title: '拖拽四角或四边中点自由缩放' },
  { action: 'rotate', label: '旋转', title: '拖动右下角调整点旋转' },
  { action: 'clone', label: '克隆', title: '复制选中笔画并向右下方偏移' },
  { action: 'toggle-dash', label: '切换虚线/实线', title: '切换选中笔迹的线型' },
  { action: 'color', label: '更改颜色', title: '分别调整选中笔迹与荧光笔的颜色' },
  { action: 'width', label: '更改粗细', title: '分别调整选中笔迹与荧光笔的粗细' },
  { action: 'opacity', label: '更改透明度', title: '分别调整选中笔迹与荧光笔的透明度' },
  { action: 'mirror-horizontal', label: '水平镜像', title: '以选区中心水平镜像' },
  { action: 'mirror-vertical', label: '垂直镜像', title: '以选区中心垂直镜像' },
  { action: 'delete', label: '删除', title: '删除选中笔画', danger: true },
];

export class AnnotateSelection {
  #annotator;
  /** @type {Set<object>} 选中的笔画对象；始终保持页面中的叠放顺序 */
  #selected = new Set();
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
    return this.#selected.size;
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

  getSelectionState() {
    const layer = this.#resolveLayer(false);
    const rect = layer ? this.#getSelectionRect() : null;
    const counts = { pen: 0, highlighter: 0 };
    for (const stroke of this.#selected) counts[stroke.tool === 'highlighter' ? 'highlighter' : 'pen'] += 1;
    return {
      count: this.#selected.size,
      pen: counts.pen,
      highlighter: counts.highlighter,
      pageIndex: this.#pageIndex,
      transformMode: this.#transformMode,
      rect: rect ? { ...rect } : null,
      ids: [...this.#selected].map((stroke) => stroke.id),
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
    this.#pageIndex = -1;
    this.#layer = null;
    this.#transformMode = null;
    if (this.#menu) this.#menu.hidden = true;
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
      this.#resetBoxTransform(gesture.originalRect);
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
    if (this.#pageIndex === pageIndex) this.cancelPendingInteraction();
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
    if (this.#menu) this.#menu.hidden = true;
  }

  handleViewChanged(pageIndex) {
    if (this.#pageIndex !== pageIndex) return;
    if (!this.#selected.size) return;
    this.#refreshVisual();
  }

  /** Annotator 在内容/历史变化后调用：剔除已经不存在于页面的笔画 */
  syncAfterContentChange() {
    if (this.#internal || this.#destroyed || !this.#selected.size) return;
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
    if (!this.#selected.size) {
      this.#selected.clear();
      this.#pageIndex = -1;
      this.#layer = null;
      this.#transformMode = null;
      if (this.#root) this.#root.classList.add('is-empty');
      if (this.#menu) this.#menu.hidden = true;
      this.#closeStylePopover();
      this.#updateMenuState();
      return;
    }
    if (removed) this.#sortSelectedByPageOrder();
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
    event.preventDefault();
    const rect = layer.surface.getBoundingClientRect();
    const [cssX, cssY] = layer.clientToCss(event.clientX, event.clientY, rect);
    this.#layer = layer;
    if (this.#selected.size && this.#pageIndex === layer.pageIndex) {
      const box = this.#getSelectionRect();
      if (box) {
        const handle = this.#hitTestHandle(cssX, cssY, box);
        if (handle && this.#transformMode) {
          this.#beginTransform(layer, event, cssX, cssY, box, handle);
          return true;
        }
        if (this.#isPointInBox(cssX, cssY, box)) {
          this.#beginTransform(layer, event, cssX, cssY, box, 'move');
          return true;
        }
      }
      // 在选区外重新拉框前先收起菜单，旧选区在新选区确定前暂时隐藏
      this.#layoutMenu();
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
    if (!this.#marqueeSvg) this.#ensureOverlay(gesture.layer);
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
    if (!region) {
      this.#clearSelectionOnly();
      this.#syncInteractionBusy();
      return;
    }
    const layer = gesture.layer;
    const candidates = layer.strokesInCssRect(region.bbox);
    if (!candidates.size) {
      this.#clearSelectionOnly();
      this.#syncInteractionBusy();
      return;
    }
    const list = layer.strokes;
    const selected = new Set();
    for (const stroke of list) {
      if (!candidates.has(stroke)) continue;
      if (this.#strokeHitsSelection(layer, stroke, region)) selected.add(stroke);
    }
    if (!selected.size) {
      this.#clearSelectionOnly();
      this.#syncInteractionBusy();
      return;
    }
    this.#selected = selected;
    this.#pageIndex = layer.pageIndex;
    this.#layer = layer;
    this.#transformMode = null;
    this.#sortSelectedByPageOrder();
    this.#refreshVisual();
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
    this.#pageIndex = -1;
    this.#layer = null;
    this.#transformMode = null;
    if (this.#root) this.#root.classList.add('is-empty');
    if (this.#menu) this.#menu.hidden = true;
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
  }

  /* ---------------- 变换会话 ---------------- */

  #hitTestHandle(cssX, cssY, box) {
    if (!this.#transformMode) return null;
    if (this.#transformMode === 'rotate') {
      const rotate = { x: box.x + box.width, y: box.y + box.height };
      return Math.hypot(cssX - rotate.x, cssY - rotate.y) <= HANDLE_HIT_RADIUS + 2 ? 'rotate' : null;
    }
    const points = {
      nw: [box.x, box.y],
      n: [box.x + box.width / 2, box.y],
      ne: [box.x + box.width, box.y],
      e: [box.x + box.width, box.y + box.height / 2],
      se: [box.x + box.width, box.y + box.height],
      s: [box.x + box.width / 2, box.y + box.height],
      sw: [box.x, box.y + box.height],
      w: [box.x, box.y + box.height / 2],
    };
    const names =
      this.#transformMode === 'resize-ratio' ? ['nw', 'ne', 'se', 'sw'] : ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
    let nearest = null;
    let nearestDistance = HANDLE_HIT_RADIUS;
    for (const name of names) {
      const [hx, hy] = points[name];
      const distance = Math.hypot(cssX - hx, cssY - hy);
      if (distance <= nearestDistance) {
        nearest = name;
        nearestDistance = distance;
      }
    }
    return nearest;
  }

  #isPointInBox(cssX, cssY, box) {
    return (
      cssX >= box.x - 2 &&
      cssX <= box.x + box.width + 2 &&
      cssY >= box.y - 2 &&
      cssY <= box.y + box.height + 2
    );
  }

  #beginTransform(layer, event, cssX, cssY, box, handle) {
    const strokes = [...this.#selected];
    if (!strokes.length) return;
    this.#closeStylePopover({ commit: true });
    const snapshots = new Map(strokes.map((stroke) => [stroke.id, captureStrokeSnapshot(stroke)]));
    // 临时从历史分块/索引里隐藏原笔画；覆盖层继续显示它们，拖动时只改覆盖层的 CSS 变换
    layer.removeStrokesRendering(strokes, { immediate: strokes.length <= IMMEDIATE_HIDE_LIMIT });
    const mode = handle === 'move' ? 'move' : handle === 'rotate' ? 'rotate' : this.#transformMode;
    this.#gesture = {
      kind: 'transform',
      mode,
      handle,
      layer,
      pointerId: event.pointerId,
      strokes,
      snapshots,
      originalRect: { ...box },
      startX: cssX,
      startY: cssY,
      currentX: cssX,
      currentY: cssY,
      preview: null,
      startAngle: Math.atan2(cssY - (box.y + box.height / 2), cssX - (box.x + box.width / 2)),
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
    const original = gesture.originalRect;
    if (gesture.mode === 'move') {
      const dx = cssX - gesture.startX;
      const dy = cssY - gesture.startY;
      return {
        kind: 'move',
        dx,
        dy,
        rect: { x: original.x + dx, y: original.y + dy, width: original.width, height: original.height },
      };
    }
    if (gesture.mode === 'rotate') {
      const cx = original.x + original.width / 2;
      const cy = original.y + original.height / 2;
      const angle = Math.atan2(cssY - cy, cssX - cx) - gesture.startAngle;
      return { kind: 'rotate', angle, cx, cy, rect: { ...original } };
    }
    const handle = gesture.handle;
    const signX = handle.includes('w') ? -1 : handle.includes('e') ? 1 : 0;
    const signY = handle.includes('n') ? -1 : handle.includes('s') ? 1 : 0;
    if (gesture.mode === 'resize-ratio') {
      const anchorX = signX > 0 ? original.x : original.x + original.width;
      const anchorY = signY > 0 ? original.y : original.y + original.height;
      const diagX = signX * original.width;
      const diagY = signY * original.height;
      const denom = diagX * diagX + diagY * diagY || 1;
      let scale = ((cssX - anchorX) * diagX + (cssY - anchorY) * diagY) / denom;
      const minScale = Math.max(MIN_RESIZE_CSS / original.width, MIN_RESIZE_CSS / original.height, 0.02);
      scale = clamp(scale, minScale, 32);
      const width = original.width * scale;
      const height = original.height * scale;
      return {
        kind: 'resize',
        sx: width / original.width,
        sy: height / original.height,
        rect: {
          x: signX > 0 ? anchorX : anchorX - width,
          y: signY > 0 ? anchorY : anchorY - height,
          width,
          height,
        },
      };
    }
    let x = original.x;
    let y = original.y;
    let width = original.width;
    let height = original.height;
    if (signX !== 0) {
      const anchorX = signX > 0 ? original.x : original.x + original.width;
      width = Math.max(MIN_RESIZE_CSS, signX > 0 ? cssX - anchorX : anchorX - cssX);
      x = signX > 0 ? anchorX : anchorX - width;
    }
    if (signY !== 0) {
      const anchorY = signY > 0 ? original.y : original.y + original.height;
      height = Math.max(MIN_RESIZE_CSS, signY > 0 ? cssY - anchorY : anchorY - cssY);
      y = signY > 0 ? anchorY : anchorY - height;
    }
    return {
      kind: 'resize',
      sx: width / original.width,
      sy: height / original.height,
      rect: { x, y, width, height },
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
      this.#applyPreviewToBox(preview, gesture.originalRect);
    });
  }

  #applyPreviewToBox(preview, original) {
    const box = this.#box;
    if (!box) return;
    // 预览阶段不改 left/top/width/height（避免每帧触发布局与重绘）；
    // 只写 transform，让浏览器直接把已栅格化的覆盖层交给合成器移动/缩放。
    if (preview.kind === 'rotate') {
      box.style.transformOrigin = `${preview.cx - original.x}px ${preview.cy - original.y}px`;
      box.style.transform = `rotate(${preview.angle}rad)`;
      return;
    }
    box.style.transformOrigin = '0 0';
    if (preview.kind === 'move') {
      box.style.transform = `translate(${preview.dx}px, ${preview.dy}px)`;
    } else {
      const translateX = preview.rect.x - original.x;
      const translateY = preview.rect.y - original.y;
      box.style.transform = `translate(${translateX}px, ${translateY}px) scale(${preview.sx}, ${preview.sy})`;
    }
  }

  #resetBoxTransform(rect) {
    if (!this.#box || !rect) return;
    this.#box.style.left = `${rect.x}px`;
    this.#box.style.top = `${rect.y}px`;
    this.#box.style.width = `${rect.width}px`;
    this.#box.style.height = `${rect.height}px`;
    this.#box.style.transform = 'none';
    this.#box.style.transformOrigin = '';
  }

  #finishTransform(gesture) {
    if (this.#previewRaf) {
      cancelAnimationFrame(this.#previewRaf);
      this.#previewRaf = 0;
    }
    const preview =
      gesture.preview || this.#computeTransformPreview(gesture, gesture.currentX, gesture.currentY);
    const original = gesture.originalRect;
    let changed = false;
    if (preview.kind === 'move') changed = Math.hypot(preview.dx, preview.dy) > 0.75;
    else if (preview.kind === 'rotate') changed = Math.abs(preview.angle) > 0.002;
    else
      changed =
        Math.abs(preview.rect.width - original.width) > 0.5 ||
        Math.abs(preview.rect.height - original.height) > 0.5;

    this.#gesture = null;
    try {
      gesture.layer.releasePointer(gesture.pointerId);
    } catch {
      // ignore
    }
    if (this.#root) this.#root.classList.remove('is-dragging');
    if (!changed) {
      gesture.layer.restoreStrokesRendering(gesture.strokes, {
        immediate: gesture.strokes.length <= IMMEDIATE_HIDE_LIMIT,
      });
      this.#resetBoxTransform(original);
      this.#refreshVisual();
      this.#syncInteractionBusy();
      return;
    }

    const changes = [];
    const layer = gesture.layer;
    for (const stroke of gesture.strokes) {
      const before = gesture.snapshots.get(stroke.id);
      if (!before) continue;
      const mapped = this.#transformPdfPoints(before.points, layer, preview, original);
      const after = { ...before, points: mapped };
      changes.push({ stroke, before, after });
    }
    if (!changes.length) {
      layer.restoreStrokesRendering(gesture.strokes, {
        immediate: gesture.strokes.length <= IMMEDIATE_HIDE_LIMIT,
      });
      this.#resetBoxTransform(original);
      this.#refreshVisual();
      this.#syncInteractionBusy();
      return;
    }
    this.#internal = true;
    try {
      this.#annotator.commitHiddenSelectionChanges(this.#pageIndex, changes, gesture.strokes);
    } finally {
      this.#internal = false;
    }
    this.#box && this.#resetBoxTransform(original);
    this.#refreshVisual();
    this.#syncInteractionBusy();
  }

  #transformPdfPoints(pdfPoints, layer, preview, baseRect = null) {
    return pdfPoints.map((point) => {
      const [cssX, cssY] = layer.toCss(point.x, point.y);
      let x = cssX;
      let y = cssY;
      if (preview.kind === 'move') {
        x += preview.dx;
        y += preview.dy;
      } else if (preview.kind === 'resize') {
        const rect = preview.rect;
        const base = baseRect;
        if (base) {
          x = rect.x + (cssX - base.x) * preview.sx;
          y = rect.y + (cssY - base.y) * preview.sy;
        }
      } else if (preview.kind === 'rotate') {
        const dx = x - preview.cx;
        const dy = y - preview.cy;
        const cos = Math.cos(preview.angle);
        const sin = Math.sin(preview.angle);
        x = preview.cx + dx * cos - dy * sin;
        y = preview.cy + dx * sin + dy * cos;
      }
      const next = layer.cssToPdfPoint(x, y);
      return next ? { x: next[0], y: next[1] } : { x: point.x, y: point.y };
    });
  }

  /* ---------------- 样式预览与提交 ---------------- */

  #getGroupTargets(group) {
    return [...this.#selected].filter((stroke) =>
      group === 'highlighter' ? stroke.tool === 'highlighter' : stroke.tool !== 'highlighter'
    );
  }

  /** 普通笔迹的透明度支持 0.05~1；荧光笔继续遵循 config.json 的 opacity 区间 */
  #getOpacityLimits(group) {
    return group === 'pen'
      ? { min: 0.05, max: 1, step: 0.05 }
      : this.#annotator.getLimits().opacity;
  }

  #normalizeStyleValue(group, prop, value) {
    if (prop === 'color') {
      return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value : null;
    }
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return null;
    if (prop === 'width') {
      const limits = this.#annotator.getWidthLimits(group);
      return clamp(numeric, limits.min, limits.max);
    }
    if (prop === 'opacity') {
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
        this.#syncStylePopoverValues();
        this.#redrawSelectionOverlay();
        return;
      }
    }
    const layer = this.#resolveLayer();
    if (!layer) return;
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
    this.#refreshVisual();
  }

  #cancelStylePreview() {
    const preview = this.#stylePreview;
    if (!preview) return;
    this.#stylePreview = null;
    this.#syncInteractionBusy();
    const layer = this.#resolveLayer(false) || this.#layer;
    if (layer?.ready) {
      layer.restoreStrokesRendering(preview.hidden, {
        immediate: preview.hidden.length <= IMMEDIATE_HIDE_LIMIT,
      });
    }
    this.#redrawSelectionOverlay();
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
    if (!this.#selected.size) return;
    const styleActions = { color: 'color', width: 'width', opacity: 'opacity' };
    if (styleActions[action]) {
      this.#openStylePopover(styleActions[action]);
      return;
    }
    this.#closeStylePopover({ commit: true });
    if (this.#gesture) this.cancelGesture();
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
    const strokes = [...this.#selected];
    const offsetCss = 16;
    const clones = strokes.map((stroke) => ({
      ...stroke,
      id: createStrokeId(),
      points: this.#transformPdfPoints(stroke.points, layer, {
        kind: 'move',
        dx: offsetCss,
        dy: offsetCss,
      }),
    }));
    const command = new AddStrokesCommand({ pageIndex: this.#pageIndex, strokes: clones });
    this.#internal = true;
    try {
      this.#annotator.history.execute(command);
    } finally {
      this.#internal = false;
    }
    this.#selected = new Set(clones);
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
    if (!entries.length) {
      this.#clearSelectionOnly();
      return;
    }
    const command = new EraseStrokesCommand({ pageIndex: this.#pageIndex, entries });
    this.#selected.clear();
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
    const box = this.#getSelectionRect();
    if (!box) return;
    const centerX = box.x + box.width / 2;
    const centerY = box.y + box.height / 2;
    const targets = [...this.#selected];
    const beforeById = new Map(targets.map((stroke) => [stroke.id, captureStrokeSnapshot(stroke)]));
    const changes = [];
    for (const stroke of targets) {
      const before = beforeById.get(stroke.id);
      const after = {
        ...before,
        points: before.points.map((point) => {
          let [cssX, cssY] = layer.toCss(point.x, point.y);
          if (axis === 'horizontal') cssX = centerX * 2 - cssX;
          else cssY = centerY * 2 - cssY;
          const pdf = layer.cssToPdfPoint(cssX, cssY);
          return pdf ? { x: pdf[0], y: pdf[1] } : { ...point };
        }),
      };
      if (!sameSnapshot(before, after)) changes.push({ stroke, before, after });
    }
    if (!changes.length) return;
    this.#internal = true;
    try {
      this.#annotator.history.execute(
        new ModifyStrokesCommand({ pageIndex: this.#pageIndex, changes })
      );
    } finally {
      this.#internal = false;
    }
    this.#refreshVisual();
  }

  /* ---------------- 覆盖层 / 描边 / 外接框 ---------------- */

  #resolveLayer(mount = true) {
    if (this.#pageIndex < 0) return null;
    const layer = this.#annotator.getLayerForPage(this.#pageIndex);
    if (!layer || !layer.ready) return null;
    if (mount && (!this.#root || !this.#root.isConnected || this.#layer !== layer)) {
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
    if (!this.#selected.size) {
      if (this.#root) this.#root.classList.add('is-empty');
      this.#hideMenu();
      return;
    }
    const layer = this.#resolveLayer();
    if (!layer) {
      this.#hideMenu();
      return;
    }
    const rect = this.#getSelectionRect();
    if (!rect) return;
    this.#root.classList.remove('is-empty');
    this.#resetBoxTransform(rect);
    this.#renderHandles();
    this.#redrawSelectionOverlay();
    this.#updateMenuState();
    this.#layoutMenu();
  }

  #getSelectionRect() {
    const layer = this.#layer || this.#annotator.getLayerForPage(this.#pageIndex);
    if (!layer?.ready || !this.#selected.size) return null;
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
    if (!Number.isFinite(minX)) return null;
    return {
      x: minX - SELECTION_PAD_CSS,
      y: minY - SELECTION_PAD_CSS,
      width: maxX - minX + SELECTION_PAD_CSS * 2,
      height: maxY - minY + SELECTION_PAD_CSS * 2,
    };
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
    const isHighlighter = stroke.tool === 'highlighter';
    if ((preview.group === 'highlighter') !== isHighlighter) return stroke;
    return { ...stroke, [preview.prop]: preview.value };
  }

  #redrawSelectionOverlay() {
    const layer = this.#layer;
    const canvas = this.#canvas;
    const ctx = this.#ctx || (canvas ? canvas.getContext('2d') : null);
    if (!layer?.viewport || !canvas || !ctx) return;
    const rect = this.#getSelectionRect();
    if (!rect) return;
    const deviceDpr = window.devicePixelRatio || 1;
    const budgetDpr = Math.sqrt(MAX_OVERLAY_PIXELS / Math.max(1, rect.width * rect.height));
    const dpr = clamp(Math.min(deviceDpr, 2.5, budgetDpr), 0.25, 2.5);
    const pixelWidth = Math.max(1, Math.round(rect.width * dpr));
    const pixelHeight = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
    if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
    this.#ctx = ctx;
    const zoom = layer.zoom;
    const toCss = (x, y) => layer.toCss(x, y);
    ctx.setTransform(pixelWidth / rect.width, 0, 0, pixelHeight / rect.height, -rect.x * (pixelWidth / rect.width), -rect.y * (pixelHeight / rect.height));
    ctx.clearRect(rect.x, rect.y, rect.width, rect.height);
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
    const previewing = this.#gesture?.kind === 'transform' || !!this.#stylePreview;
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
  }

  #updateMenuState() {
    if (!this.#menu) return;
    const hasSelection = this.#selected.size > 0;
    if (!hasSelection) {
      this.#menu.hidden = true;
      return;
    }
    const penCount = this.#getGroupTargets('pen').length;
    for (const button of this.#menu.querySelectorAll('.selection-menu-item')) {
      const action = button.dataset.action;
      button.classList.toggle(
        'is-active',
        action === this.#transformMode ||
          (action === 'resize-ratio' && this.#transformMode === 'resize-ratio') ||
          (action === 'resize-free' && this.#transformMode === 'resize-free') ||
          (action === 'rotate' && this.#transformMode === 'rotate')
      );
      button.setAttribute('aria-pressed', button.classList.contains('is-active') ? 'true' : 'false');
      if (action === 'toggle-dash') button.disabled = penCount === 0;
    }
    this.#syncStylePopoverAvailability();
  }

  #hideMenu() {
    if (this.#menu) this.#menu.hidden = true;
  }

  #layoutMenu() {
    if (!this.#menu || !this.#selected.size || !this.#box || !this.#layer) return;
    if (this.#gesture) {
      this.#menu.hidden = true;
      return;
    }
    this.#menu.hidden = false;
    this.#menu.style.visibility = 'hidden';
    const menu = this.#menu;
    const maxWidth = Math.max(200, Math.min(780, window.innerWidth - MENU_MARGIN * 2));
    menu.style.maxWidth = `${maxWidth}px`;
    // 先触发一次布局测量，再决定放在选区下方/上方/左右，以及是否需要夹回视口。
    const width = Math.max(1, menu.offsetWidth || Math.min(menu.scrollWidth, maxWidth));
    const height = menu.offsetHeight;
    const layerRect = this.#layer.surface.getBoundingClientRect();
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
        chosen = { left: clampX(box.left + box.width / 2 - width / 2), top: clamp(belowTop, safeTop, Math.max(safeTop, safeBottom - height)) };
      } else {
        chosen = { left: clampX(box.left + box.width / 2 - width / 2), top: clamp(aboveTop, safeTop, Math.max(safeTop, safeBottom - height)) };
      }
    }
    menu.style.left = `${Math.round(chosen.left)}px`;
    menu.style.top = `${Math.round(chosen.top)}px`;
    menu.style.visibility = 'visible';
    // 多行换行后，行首不显示竖线分隔符。
    const items = [...menu.querySelectorAll('.selection-menu-item')];
    const rowTops = new Map();
    let previousTop = null;
    for (const item of items) {
      item.classList.remove('is-row-start');
      const top = Math.round(item.offsetTop);
      if (previousTop !== null && top !== previousTop) item.classList.add('is-row-start');
      rowTops.set(top, true);
      previousTop = top;
    }
    // 保留选区与 layer 局部引用，防止未使用告警与后续需要时复用
    void layerRect;
  }

  #scheduleMenuLayout() {
    if (this.#layoutRaf) return;
    this.#layoutRaf = requestAnimationFrame(() => {
      this.#layoutRaf = 0;
      if (this.#selected.size && !this.#gesture) this.#layoutMenu();
    });
  }

  /* ---------------- 菜单 DOM / 样式浮层 ---------------- */

  #buildMenu() {
    const menu = document.createElement('div');
    menu.className = 'selection-menu';
    menu.setAttribute('role', 'toolbar');
    menu.setAttribute('aria-label', '选区操作');
    menu.hidden = true;
    for (const item of MENU_ITEMS) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `selection-menu-item${item.danger ? ' is-danger' : ''}`;
      button.dataset.action = item.action;
      button.textContent = item.label;
      button.title = item.title;
      button.setAttribute('aria-pressed', 'false');
      button.addEventListener('pointerdown', (event) => event.stopPropagation());
      button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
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
    popover.className = 'selection-style-popover';
    popover.hidden = true;
    popover.setAttribute('role', 'dialog');
    popover.setAttribute('aria-label', '批量调整选中笔画样式');

    popover.addEventListener('pointerdown', (event) => event.stopPropagation());
    popover.addEventListener('click', (event) => event.stopPropagation());
    popover.addEventListener('input', (event) => {
      const target = event.target;
      if (!(target instanceof HTMLInputElement)) return;
      const group = target.dataset.group;
      const prop = target.dataset.prop;
      if (!group || !prop) return;
      this.#handleStyleInput(group, prop, target.value, false);
    });
    popover.addEventListener('change', (event) => {
      const target = event.target;
      if (!(target instanceof HTMLInputElement)) return;
      const group = target.dataset.group;
      const prop = target.dataset.prop;
      if (!group || !prop) return;
      this.#handleStyleInput(group, prop, target.value, true);
    });
    document.body.appendChild(popover);
    this.#popover = popover;
  }

  /** 每种样式使用独立菜单；笔迹/荧光笔通过标签页切换，只显示当前标签页的控件 */
  #renderStylePopoverContent() {
    const popover = this.#popover;
    if (!popover) return;
    const prop = this.#popoverTarget;
    const labels = { color: '更改颜色', width: '更改粗细', opacity: '更改透明度' };
    const group = this.#popoverGroup;
    popover.dataset.target = prop;

    const head = document.createElement('div');
    head.className = 'selection-style-head';
    const title = document.createElement('span');
    title.textContent = labels[prop] || '批量样式';
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'selection-style-close';
    close.textContent = '×';
    close.setAttribute('aria-label', '关闭样式菜单');
    close.addEventListener('click', () => this.#closeStylePopover({ commit: true }));
    head.append(title, close);

    const tabs = document.createElement('div');
    tabs.className = 'selection-style-tabs';
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', '笔画类型');
    for (const tabGroup of ['pen', 'highlighter']) {
      const targets = this.#getGroupTargets(tabGroup);
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.className = `selection-style-tab${tabGroup === group ? ' is-active' : ''}`;
      tab.dataset.styleTab = tabGroup;
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-selected', tabGroup === group ? 'true' : 'false');
      const name = document.createElement('span');
      name.textContent = tabGroup === 'pen' ? '笔迹' : '荧光笔';
      const count = document.createElement('span');
      count.className = 'selection-style-count';
      count.dataset.tabCount = tabGroup;
      count.textContent = String(targets.length);
      tab.append(name, count);
      tab.addEventListener('click', () => {
        if (this.#popoverGroup === tabGroup) return;
        if (this.#stylePreview) this.#commitStylePreview();
        this.#popoverGroup = tabGroup;
        this.#renderStylePopoverContent();
        this.#syncStylePopoverAvailability();
        this.#syncStylePopoverValues();
        const anchor = this.#menu?.querySelector(
          `.selection-menu-item[data-action="${this.#popoverTarget}"]`
        );
        if (anchor) this.#layoutStylePopover(anchor);
      });
      tabs.appendChild(tab);
    }

    const content = document.createElement('div');
    content.className = 'selection-style-content';
    const targets = this.#getGroupTargets(group);
    if (!targets.length) {
      const empty = document.createElement('div');
      empty.className = 'selection-style-empty';
      empty.textContent = group === 'pen' ? '当前选区没有普通笔迹' : '当前选区没有荧光笔';
      content.appendChild(empty);
    } else if (prop === 'color') {
      const row = document.createElement('div');
      row.className = 'selection-style-row selection-style-color-row';
      const paletteLabel = document.createElement('span');
      paletteLabel.textContent = '预设';
      const swatches = document.createElement('div');
      swatches.className = 'selection-color-swatches';
      const palette = this.#annotator.getColorPalettes?.()?.[group] || [];
      for (const color of palette) {
        const swatch = document.createElement('button');
        swatch.type = 'button';
        swatch.className = 'selection-swatch';
        swatch.dataset.group = group;
        swatch.dataset.color = color;
        swatch.style.background = color;
        swatch.title = color;
        swatch.setAttribute('aria-label', `${group === 'pen' ? '笔迹' : '荧光笔'}颜色 ${color}`);
        swatch.addEventListener('click', () => {
          this.#previewStyleValue(group, 'color', color);
          this.#commitStylePreview();
          this.#syncStylePopoverValues();
        });
        swatches.appendChild(swatch);
      }
      const customRow = document.createElement('label');
      customRow.className = 'selection-color-custom';
      const customLabel = document.createElement('span');
      customLabel.textContent = '自定义';
      const custom = document.createElement('input');
      custom.type = 'color';
      custom.className = 'selection-color-input';
      custom.dataset.group = group;
      custom.dataset.prop = 'color';
      custom.title = '自定义颜色';
      customRow.append(customLabel, custom);
      row.append(paletteLabel, swatches, customRow);
      content.appendChild(row);
    } else {
      const row = document.createElement('label');
      row.className = 'selection-style-row';
      row.dataset.prop = prop;
      row.dataset.group = group;
      const label = document.createElement('span');
      label.textContent = prop === 'width' ? '粗细' : '透明度';
      const input = document.createElement('input');
      input.type = 'range';
      input.dataset.group = group;
      input.dataset.prop = prop;
      const limits =
        prop === 'width' ? this.#annotator.getWidthLimits(group) : this.#getOpacityLimits(group);
      input.min = String(limits.min);
      input.max = String(limits.max);
      input.step = String(limits.step);
      const output = document.createElement('output');
      output.dataset.output = `${group}:${prop}`;
      row.append(label, input, output);
      content.appendChild(row);
    }
    popover.replaceChildren(head, tabs, content);
  }

  #openStylePopover(prop) {
    if (this.#stylePreview) this.#commitStylePreview();
    this.#popoverTarget = prop;
    const popover = this.#popover;
    const anchor = this.#menu?.querySelector(`.selection-menu-item[data-action="${prop}"]`);
    if (!popover || !anchor) return;
    const penCount = this.#getGroupTargets('pen').length;
    const highlighterCount = this.#getGroupTargets('highlighter').length;
    this.#popoverGroup =
      this.#popoverGroup === 'highlighter' && highlighterCount
        ? 'highlighter'
        : penCount
          ? 'pen'
          : highlighterCount
            ? 'highlighter'
            : 'pen';
    popover.hidden = false;
    this.#renderStylePopoverContent();
    this.#syncStylePopoverAvailability();
    this.#syncStylePopoverValues();
    this.#layoutStylePopover(anchor);
  }

  #closeStylePopover({ commit = false } = {}) {
    if (!this.#popover || this.#popover.hidden) {
      if (commit) this.#commitStylePreview();
      return;
    }
    if (commit) this.#commitStylePreview();
    this.#popover.hidden = true;
  }

  #layoutStylePopover(anchor) {
    const popover = this.#popover;
    if (!popover || popover.hidden) return;
    popover.style.visibility = 'hidden';
    const width = popover.offsetWidth;
    const height = popover.offsetHeight;
    const rect = anchor.getBoundingClientRect();
    let left = rect.left + rect.width / 2 - width / 2;
    left = clamp(left, MENU_MARGIN, window.innerWidth - width - MENU_MARGIN);
    let top = rect.bottom + 8;
    if (top + height > window.innerHeight - MENU_MARGIN) top = rect.top - height - 8;
    top = Math.max(MENU_MARGIN, top);
    popover.style.left = `${Math.round(left)}px`;
    popover.style.top = `${Math.round(top)}px`;
    popover.style.visibility = 'visible';
  }

  #syncStylePopoverAvailability() {
    if (!this.#popover) return;
    for (const group of ['pen', 'highlighter']) {
      const targets = this.#getGroupTargets(group);
      const count = this.#popover.querySelector(`[data-tab-count="${group}"]`);
      if (count) count.textContent = String(targets.length);
    }
  }

  #syncStylePopoverValues() {
    const popover = this.#popover;
    if (!popover) return;
    const group = this.#popoverGroup;
    const prop = this.#popoverTarget;
    const targets = this.#getGroupTargets(group);
    if (!targets.length) return;
    const first = targets[0];
    const preview =
      this.#stylePreview && this.#stylePreview.group === group && this.#stylePreview.prop === prop
        ? this.#stylePreview
        : null;
    const value =
      preview?.value ??
      first[prop] ??
      (prop === 'opacity' ? 1 : prop === 'color' ? '#111111' : 2);
    for (const input of popover.querySelectorAll(`input[data-group="${group}"]`)) {
      if (prop === 'color') {
        if (document.activeElement !== input) input.value = String(value).toLowerCase();
      } else if (document.activeElement !== input) {
        input.value = String(value);
      }
    }
    const output = popover.querySelector(`output[data-output="${group}:${prop}"]`);
    if (output) {
      output.textContent =
        prop === 'opacity' ? Number(value).toFixed(2) : formatNumber(Number(value));
    }
    if (prop === 'color') {
      const activeColor = String(value).toLowerCase();
      for (const swatch of popover.querySelectorAll(`.selection-swatch[data-group="${group}"]`)) {
        swatch.classList.toggle(
          'is-active',
          String(swatch.dataset.color).toLowerCase() === activeColor
        );
      }
    }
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
    if (this.#popover && !this.#popover.hidden) this.#closeStylePopover({ commit: true });
  };

  #onViewportChange = () => {
    if (!this.#selected.size) return;
    this.#scheduleMenuLayout();
    if (this.#popover && !this.#popover.hidden) {
      const anchor = this.#menu?.querySelector(
        `.selection-menu-item[data-action="${this.#popoverTarget}"]`
      );
      if (anchor) this.#schedulePopupReposition(anchor);
    }
  };

  #schedulePopupReposition(anchor) {
    if (this.#layoutRaf) return;
    this.#layoutRaf = requestAnimationFrame(() => {
      this.#layoutRaf = 0;
      if (this.#selected.size && !this.#gesture) {
        this.#layoutMenu();
        this.#layoutStylePopover(anchor);
      }
    });
  }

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
      if (this.#stylePreview || (this.#popover && !this.#popover.hidden)) {
        event.preventDefault();
        this.#cancelStylePreview();
        this.#closeStylePopover({ commit: false });
        return;
      }
      if (this.#selected.size) {
        event.preventDefault();
        this.#clearSelectionOnly();
      }
      return;
    }
    if (event.key === 'Delete' || event.key === 'Backspace') {
      if (this.#selected.size && !this.#gesture) {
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
    if (!list.length) return;
    this.#closeStylePopover({ commit: true });
    this.#selected = new Set(list);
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
