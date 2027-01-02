/**
 * annotate-area-eraser.js — 面积擦除的纯几何算法。
 *
 * 面积擦除把橡皮擦扫过的区域视为轴对齐方形（视觉上轻微圆角），
 * 只剪掉落入方形范围内的笔迹中心线，未扫到的部分保留；
 * 一条笔迹被剪成多段时返回多段折线，由调用方拆成多笔。
 * 所有坐标均为 PDF 用户空间，不涉及 DOM/Canvas。
 */

import { CSS_UNITS } from './annotate-tools.js';

const EPS = 1e-9;

function pointInRect(point, rect) {
  return (
    point.x >= rect.minX &&
    point.x <= rect.maxX &&
    point.y >= rect.minY &&
    point.y <= rect.maxY
  );
}

function lerpPoint(a, b, t) {
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

function samePoint(a, b) {
  return !!a && !!b && Math.abs(a.x - b.x) <= EPS && Math.abs(a.y - b.y) <= EPS;
}

/** 线段与闭矩形相交的参数区间 [t0,t1]；不相交或只是点接触时返回 null。 */
export function segmentRectInterval(a, b, rect) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const p = [-dx, dx, -dy, dy];
  const q = [a.x - rect.minX, rect.maxX - a.x, a.y - rect.minY, rect.maxY - a.y];
  let t0 = 0;
  let t1 = 1;
  for (let i = 0; i < 4; i += 1) {
    if (Math.abs(p[i]) <= EPS) {
      if (q[i] < 0) return null;
      continue;
    }
    const r = q[i] / p[i];
    if (p[i] < 0) {
      if (r > t1) return null;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return null;
      if (r < t1) t1 = r;
    }
  }
  if (t0 > t1) return null;
  // 只是切到矩形一个角/边界点，不认为需要擦除，避免把笔迹无意义地拆开。
  if (t1 - t0 <= EPS) return null;
  return [t0, t1];
}

/**
 * 从一条折线中减去一个矩形，返回保留的若干段。
 * pieces 中每段带 hasStart/hasEnd：标识是否仍包含原笔迹的首/尾点，
 * 供调用方决定箭头只保留在真正包含尾点的段上。
 */
export function clipPolylineOutsideRect(points, rect, { hasStart = true, hasEnd = true } = {}) {
  if (!Array.isArray(points) || points.length === 0) {
    return { changed: false, pieces: [] };
  }
  if (points.length === 1) {
    return pointInRect(points[0], rect)
      ? { changed: true, pieces: [] }
      : { changed: false, pieces: [{ points, hasStart, hasEnd }] };
  }

  const pieces = [];
  let current = null;
  let changed = false;

  const addPoint = (run, point) => {
    const last = run.points[run.points.length - 1];
    if (!samePoint(last, point)) run.points.push(point);
  };
  const startRun = (point, startFlag) => ({
    points: [point],
    hasStart: startFlag,
    hasEnd: false,
  });

  if (!pointInRect(points[0], rect)) current = startRun(points[0], hasStart);

  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i];
    const b = points[i + 1];
    const interval = segmentRectInterval(a, b, rect);
    if (!interval) {
      if (!current) current = startRun(a, i === 0 ? hasStart : false);
      else addPoint(current, a);
      addPoint(current, b);
      continue;
    }
    changed = true;
    const [t0, t1] = interval;

    // 入矩形前仍在外面的部分
    if (t0 > EPS) {
      if (!current) current = startRun(a, i === 0 ? hasStart : false);
      else addPoint(current, a);
      addPoint(current, lerpPoint(a, b, t0));
      current.hasEnd = false;
      if (current.points.length) pieces.push(current);
      current = null;
    } else if (current) {
      current.hasEnd = false;
      if (current.points.length) pieces.push(current);
      current = null;
    }

    // 出矩形后仍在外面的一段（属于后面保留的笔迹）
    if (t1 < 1 - EPS) {
      current = { points: [lerpPoint(a, b, t1)], hasStart: false, hasEnd: false };
      addPoint(current, b);
    }
  }

  if (current) {
    current.hasEnd = hasEnd;
    if (current.points.length) pieces.push(current);
  }
  return { changed, pieces };
}

/** 从折线中依次减去一组矩形（并集）。 */
export function subtractRectsFromPolyline(points, rects, { hasStart = true, hasEnd = true } = {}) {
  let pieces = [{ points, hasStart, hasEnd }];
  let changed = false;
  for (const rect of Array.isArray(rects) ? rects : []) {
    if (!rect || !pieces.length) continue;
    const next = [];
    for (const piece of pieces) {
      const result = clipPolylineOutsideRect(piece.points, rect, {
        hasStart: piece.hasStart,
        hasEnd: piece.hasEnd,
      });
      if (!result.changed) {
        next.push(piece);
        continue;
      }
      changed = true;
      for (const kept of result.pieces) {
        if (kept.points.length) next.push(kept);
      }
    }
    pieces = next;
  }
  return { changed, pieces };
}

/**
 * 用面积橡皮擦的若干方形（PDF 矩形）切割一条笔迹。
 * 矩形按笔迹半线宽向外扩一点：这样在中心线切点处留下的圆头线帽刚好停在
 * 方形边界附近，使方形内的墨水被擦掉、方形外的笔画保持完整。
 * 返回 null 表示完全没有命中；否则返回保留的若干段（可能为空数组=整条擦除）。
 */
export function splitStrokeByAreaRects(stroke, rects) {
  if (!stroke || !Array.isArray(stroke.points) || !rects?.length) return null;
  const halfWidth = ((Number(stroke.width) || 1) / CSS_UNITS) / 2;
  const expanded = rects.map((rect) => ({
    minX: rect.minX - halfWidth,
    minY: rect.minY - halfWidth,
    maxX: rect.maxX + halfWidth,
    maxY: rect.maxY + halfWidth,
  }));
  const result = subtractRectsFromPolyline(stroke.points, expanded, {
    hasStart: true,
    hasEnd: true,
  });
  if (!result.changed) return null;
  return result.pieces;
}
