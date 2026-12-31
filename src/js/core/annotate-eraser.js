/**
 * annotate-eraser.js —— 对象级橡皮擦的「极速命中检测」。
 *
 * 【核心思路】
 * 1. 每页在内存里维护一张**离屏 ID 画布**（透明，尺寸 = 页面 CSS 尺寸 × 有限缩放）：
 *    把该页所有历史笔迹用“唯一颜色 ID”画上去（#000001、#000002…）。
 *    笔画新增/删除时只做**局部更新**，绝不每次全量重画。
 * 2. 橡皮擦移动时，只读光标周围那一小块像素（getImageData），
 *    解析出颜色 ID 就知道命中了哪些笔画 —— 命中耗时只和橡皮擦面积有关，
 *    **和该页笔迹数量无关**（一万条笔迹也不会变慢）。
 * 3. 像素命中后，再用笔画的 AABB（包围盒）+ 折线距离做一次精确校验，
 *    避免抗锯齿边缘/宽线边缘造成的误判；如果像素扫描因为极细线抗锯齿而漏掉，
 *    还会用页面的 AABB 索引做一次兜底查询（uniform grid 粗筛，O(附近格子)）。
 * 4. 删除后由 AnnotationPage 负责脏矩形重绘（本文件只负责命中 + ID 画布同步）。
 *
 * ID 画布的内存也有像素预算（4M），高倍缩放下按比例降采样；
 * 它是“命中地图”，不需要像素级锐度（橡皮擦半径提供了容差）。
 */

import {
  computeStrokeBBox,
  drawInkStroke,
  strokeHitDistance,
  CSS_UNITS,
} from './annotate-tools.js';

/** 单页 ID 画布的像素预算（约 16MB） */
const MAX_MAP_PIXELS = 4_000_000;
/** ID 画布最小缩放：再小就影响命中精度了 */
const MIN_MAP_SCALE = 0.1;

export class PageEraserMap {
  #layer;
  #canvas = null;
  #ctx = null;
  #scale = 1;
  #destroyed = false;

  /** strokeId -> 颜色 ID（1 起，最大 0xFFFFFF） */
  #idByStrokeId = new Map();
  /** 颜色 ID -> stroke */
  #strokeById = new Map();
  #nextId = 1;

  constructor({ layer }) {
    if (!layer) throw new Error('PageEraserMap 需要 layer');
    this.#layer = layer;
  }

  get layer() {
    return this.#layer;
  }

  get ready() {
    return !this.#destroyed && !!this.#ctx;
  }

  /** 调试用 */
  stats() {
    return {
      ready: this.ready,
      scale: this.#scale,
      ids: this.#idByStrokeId.size,
      size: this.#canvas ? [this.#canvas.width, this.#canvas.height] : null,
    };
  }

  /** 视图变化 / 首次使用：全量重建（只在“视图变了”时发生，不是每次绘制） */
  rebuild() {
    if (this.#destroyed) return;
    const layer = this.#layer;
    if (!layer.ready || layer.cssWidth <= 0) return;

    const cssWidth = layer.cssWidth;
    const cssHeight = layer.cssHeight;
    const scale = Math.max(
      MIN_MAP_SCALE,
      Math.min(1, Math.sqrt(MAX_MAP_PIXELS / (cssWidth * cssHeight)))
    );
    const pixelWidth = Math.max(1, Math.round(cssWidth * scale));
    const pixelHeight = Math.max(1, Math.round(cssHeight * scale));

    if (!this.#canvas) this.#canvas = document.createElement('canvas');
    if (this.#canvas.width !== pixelWidth) this.#canvas.width = pixelWidth;
    if (this.#canvas.height !== pixelHeight) this.#canvas.height = pixelHeight;
    // 这张画布每次 pointermove 都要 getImageData 做命中检测：强制 CPU 后备存储，
    // 避免 GPU 读回（readback）造成的偶发几十毫秒卡顿。
    this.#ctx = this.#canvas.getContext('2d', { willReadFrequently: true });
    // 这里用真实比例（backing / CSS），ID 画布和页面 CSS 坐标一一对应
    this.#ctx.setTransform(pixelWidth / cssWidth, 0, 0, pixelHeight / cssHeight, 0, 0);
    this.#scale = pixelWidth / cssWidth;
    this.#ctx.clearRect(0, 0, cssWidth, cssHeight);

    // 同步 id 映射：删掉已不存在的笔画，再按顺序重画所有现存笔画
    const strokes = layer.strokes;
    const alive = new Set(strokes.map((stroke) => stroke.id));
    for (const [strokeId, id] of this.#idByStrokeId) {
      if (alive.has(strokeId)) continue;
      this.#idByStrokeId.delete(strokeId);
      this.#strokeById.delete(id);
    }
    for (const stroke of strokes) {
      this.#paintStroke(stroke, this.#idFor(stroke));
    }
  }

  /** 新增一条笔画：只画这一条（增量） */
  addStroke(stroke) {
    if (!this.ready) return;
    this.#paintStroke(stroke, this.#idFor(stroke));
  }

  /** 删除若干笔画：清掉它们包围盒后，只重画区域内其它笔迹（局部） */
  removeStrokes(strokes) {
    if (!this.ready || !strokes.length) return;
    const region = this.#unionCssBox(strokes);
    for (const stroke of strokes) {
      const id = this.#idByStrokeId.get(stroke.id);
      if (id == null) continue;
      this.#idByStrokeId.delete(stroke.id);
      this.#strokeById.delete(id);
    }
    this.#redrawRegion(region);
  }

  /** 撤销删除：把笔画加回 ID 层（按叠放顺序局部重画） */
  restoreStrokes(strokes) {
    if (!this.ready || !strokes.length) return;
    for (const stroke of strokes) this.#idFor(stroke);
    this.#redrawRegion(this.#unionCssBox(strokes));
  }

  /** 撤销/重做等批量变化后：按包围盒局部重画 ID 画布 */
  redrawRegion(cssRect) {
    if (!this.ready || !cssRect) return;
    this.#redrawRegion(cssRect);
  }

  /**
   * 命中检测：返回光标附近被命中的笔画数组（已按“上层的先删”排序）。
   * @param {number} cssX 页面 CSS 坐标
   * @param {number} cssY
   * @param {number} radiusCss 橡皮擦半径（CSS px）
   * @returns {Array<object>} stroke 列表
   */
  hitTest(cssX, cssY, radiusCss) {
    if (!this.ready) return [];
    const layer = this.#layer;
    const viewport = layer.viewport;
    if (!viewport) return [];

    const scale = this.#scale;
    const width = this.#canvas.width;
    const height = this.#canvas.height;
    const centerX = cssX * scale;
    const centerY = cssY * scale;
    const radiusPx = Math.max(1, radiusCss * scale);
    const left = Math.max(0, Math.floor(centerX - radiusPx));
    const top = Math.max(0, Math.floor(centerY - radiusPx));
    const right = Math.min(width, Math.ceil(centerX + radiusPx) + 1);
    const bottom = Math.min(height, Math.ceil(centerY + radiusPx) + 1);
    if (right <= left || bottom <= top) return [];

    const candidates = new Map(); // strokeId -> stroke
    let data = null;
    try {
      data = this.#ctx.getImageData(left, top, right - left, bottom - top).data;
    } catch {
      data = null; // 画布被回收 / 跨域等极端情况：走下面的兜底查询
    }
    if (data) {
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] < 8) continue; // 完全透明
        const id = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
        if (!id) continue;
        const stroke = this.#strokeById.get(id);
        if (stroke && !candidates.has(stroke.id)) candidates.set(stroke.id, stroke);
      }
    }

    // AABB 粗筛兜底：把橡皮擦圆外接矩形内的笔画并进候选。
    // 离屏 ID 画布是降采样 + 抗锯齿的，极细线可能出现颜色混合导致解码不到；
    // 这里用页面索引补一次候选，再统一做精确距离校验，保证“点一下必定命中附近笔画”。
    const circleRect = {
      x: cssX - radiusCss,
      y: cssY - radiusCss,
      width: radiusCss * 2,
      height: radiusCss * 2,
    };
    for (const stroke of layer.strokesInCssRect(circleRect)) {
      candidates.set(stroke.id, stroke);
    }
    if (candidates.size === 0) return [];

    // 精确校验：橡皮擦圆 + 线的半宽 vs 点到折线距离
    const pdf = layer.cssToPdfPoint(cssX, cssY);
    if (!pdf) return [];
    const radiusPdf = radiusCss / Math.max(1e-6, viewport.scale);
    const hits = [];
    for (const stroke of candidates.values()) {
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

  destroy() {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#idByStrokeId.clear();
    this.#strokeById.clear();
    if (this.#canvas) {
      this.#canvas.width = 0;
      this.#canvas.height = 0;
      this.#canvas = null;
    }
    this.#ctx = null;
  }

  /* ---------------- 内部 ---------------- */

  #idFor(stroke) {
    let id = this.#idByStrokeId.get(stroke.id);
    if (id == null) {
      id = this.#nextId++;
      // ID 用 24 位颜色表示，超出后从头循环（重画时会重新分配，正常用不到）
      if (id > 0xffffff) id = ((id - 1) % 0xfffffe) + 1;
      this.#idByStrokeId.set(stroke.id, id);
      this.#strokeById.set(id, stroke);
    }
    return id;
  }

  #colorFor(id) {
    const r = (id >> 16) & 0xff;
    const g = (id >> 8) & 0xff;
    const b = id & 0xff;
    return `rgb(${r},${g},${b})`;
  }

  #paintStroke(stroke, id) {
    if (!this.#ctx || !this.#layer.viewport) return;
    drawInkStroke(this.#ctx, stroke, {
      toCss: (x, y) => this.#layer.toCss(x, y),
      zoom: this.#layer.zoom,
      plain: true, // 忽略荧光笔的合成/透明度
      solid: true, // ID 层按实线画，虚线间隙也要能命中
      color: this.#colorFor(id),
      // 保证 ID 线至少 3 个设备像素宽：细线抗锯齿后中心像素仍近似纯色，颜色 ID 才能稳定解码
      minWidth: 3 / Math.max(0.1, this.#scale),
    });
  }

  #unionCssBox(strokes) {
    const layer = this.#layer;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const stroke of strokes) {
      const box = computeStrokeBBox(stroke);
      // PDF 包围盒的四个角转 CSS（旋转也正确），取外接矩形
      const corners = [
        layer.toCss(box.minX, box.minY),
        layer.toCss(box.minX, box.maxY),
        layer.toCss(box.maxX, box.minY),
        layer.toCss(box.maxX, box.maxY),
      ];
      for (const [x, y] of corners) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
    if (!Number.isFinite(minX)) return null;
    const pad = 4;
    return { x: minX - pad, y: minY - pad, width: maxX - minX + pad * 2, height: maxY - minY + pad * 2 };
  }

  #redrawRegion(cssRect) {
    if (!this.#ctx || !this.#layer.viewport) return;
    const x = Math.max(0, cssRect.x);
    const y = Math.max(0, cssRect.y);
    const width = Math.min(this.#layer.cssWidth - x, cssRect.x + cssRect.width - x);
    const height = Math.min(this.#layer.cssHeight - y, cssRect.y + cssRect.height - y);
    if (width <= 0 || height <= 0) return;
    this.#ctx.clearRect(x, y, width, height);
    // 只重画与这块区域相交的笔迹（AABB 索引粗筛），并按绘制顺序排好
    for (const stroke of this.#layer.orderedStrokesInCssRect({ x, y, width, height })) {
      this.#paintStroke(stroke, this.#idFor(stroke));
    }
  }
}
