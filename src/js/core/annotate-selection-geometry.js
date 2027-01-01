/**
 * annotate-selection-geometry.js —— 选择模式的纯几何层（不碰 DOM，方便单测与复用）。
 *
 * 选择命中分两步：
 *   1. 页面 AABB 网格粗筛（AnnotationPage.strokesInCssRect）—— 不遍历整页所有笔画；
 *   2. 这里的精确检测 —— 只对粗筛候选逐段判断是否与矩形/画圈区域相交。
 *
 * 坐标都是页面 CSS 坐标。变换函数返回新点数组，不改调用方传入的数据；
 * 提交到历史栈前由选区控制器统一生成 before/after 快照。
 */

const EPS = 1e-9;

export function normalizeRect(x1, y1, x2, y2) {
  return {
    x: Math.min(x1, x2),
    y: Math.min(y1, y2),
    width: Math.abs(x2 - x1),
    height: Math.abs(y2 - y1),
  };
}

export function rectsIntersect(a, b) {
  return (
    a.x <= b.x + b.width &&
    a.x + a.width >= b.x &&
    a.y <= b.y + b.height &&
    a.y + a.height >= b.y
  );
}

export function pointInRect(x, y, rect) {
  return x >= rect.x && x <= rect.x + rect.width && y >= rect.y && y <= rect.y + rect.height;
}

/** 射线法；落在边界上的点由线段相交检测一并覆盖 */
export function pointInPolygon(x, y, polygon) {
  if (!Array.isArray(polygon) || polygon.length < 3) return false;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i].x;
    const yi = polygon[i].y;
    const xj = polygon[j].x;
    const yj = polygon[j].y;
    const crosses = yi > y !== yj > y;
    if (crosses && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function orientation(ax, ay, bx, by, cx, cy) {
  const value = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  if (Math.abs(value) <= EPS) return 0;
  return value > 0 ? 1 : -1;
}

function pointOnSegment(ax, ay, bx, by, px, py) {
  return (
    Math.min(ax, bx) - EPS <= px &&
    px <= Math.max(ax, bx) + EPS &&
    Math.min(ay, by) - EPS <= py &&
    py <= Math.max(ay, by) + EPS
  );
}

export function segmentsIntersect(ax, ay, bx, by, cx, cy, dx, dy) {
  const o1 = orientation(ax, ay, bx, by, cx, cy);
  const o2 = orientation(ax, ay, bx, by, dx, dy);
  const o3 = orientation(cx, cy, dx, dy, ax, ay);
  const o4 = orientation(cx, cy, dx, dy, bx, by);
  if (o1 !== o2 && o3 !== o4) return true;
  if (o1 === 0 && pointOnSegment(ax, ay, bx, by, cx, cy)) return true;
  if (o2 === 0 && pointOnSegment(ax, ay, bx, by, dx, dy)) return true;
  if (o3 === 0 && pointOnSegment(cx, cy, dx, dy, ax, ay)) return true;
  if (o4 === 0 && pointOnSegment(cx, cy, dx, dy, bx, by)) return true;
  return false;
}

/** Liang-Barsky：线段是否与轴对齐矩形相交（含边界） */
export function segmentIntersectsRect(x1, y1, x2, y2, rect) {
  if (pointInRect(x1, y1, rect) || pointInRect(x2, y2, rect)) return true;
  const dx = x2 - x1;
  const dy = y2 - y1;
  const p = [-dx, dx, -dy, dy];
  const q = [x1 - rect.x, rect.x + rect.width - x1, y1 - rect.y, rect.y + rect.height - y1];
  let t0 = 0;
  let t1 = 1;
  for (let i = 0; i < 4; i++) {
    if (Math.abs(p[i]) <= EPS) {
      if (q[i] < 0) return false;
      continue;
    }
    const r = q[i] / p[i];
    if (p[i] < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
  }
  return t0 <= t1;
}

/** 点集（页面 CSS 坐标）是否与矩形选择区域相交 */
export function strokeHitsRect(points, rect) {
  if (!Array.isArray(points) || points.length === 0) return false;
  if (points.length === 1) return pointInRect(points[0].x, points[0].y, rect);
  for (let i = 0; i < points.length; i++) {
    if (pointInRect(points[i].x, points[i].y, rect)) return true;
  }
  for (let i = 1; i < points.length; i++) {
    if (segmentIntersectsRect(points[i - 1].x, points[i - 1].y, points[i].x, points[i].y, rect)) {
      return true;
    }
  }
  return false;
}

/** 点集是否与画圈多边形相交：点落在圈内，或任一线段与圈的边相交 */
export function strokeHitsPolygon(points, polygon) {
  if (!Array.isArray(points) || points.length === 0) return false;
  if (!Array.isArray(polygon) || polygon.length < 3) return false;
  for (let i = 0; i < points.length; i++) {
    if (pointInPolygon(points[i].x, points[i].y, polygon)) return true;
  }
  const lastPolygonIndex = polygon.length - 1;
  const segmentCount = points.length === 1 ? 1 : points.length - 1;
  for (let s = 0; s < segmentCount; s++) {
    const a = points[Math.min(s, points.length - 1)];
    const b = points[Math.min(s + 1, points.length - 1)];
    for (let i = 0; i <= lastPolygonIndex; i++) {
      const c = polygon[i];
      const d = polygon[(i + 1) % polygon.length];
      if (segmentsIntersect(a.x, a.y, b.x, b.y, c.x, c.y, d.x, d.y)) return true;
    }
  }
  return false;
}

export function polygonBounds(polygon) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const point of polygon) {
    if (point.x < minX) minX = point.x;
    if (point.y < minY) minY = point.y;
    if (point.x > maxX) maxX = point.x;
    if (point.y > maxY) maxY = point.y;
  }
  if (!Number.isFinite(minX)) return { x: 0, y: 0, width: 0, height: 0 };
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/** 追加路径点，过滤过密采样，控制画圈选择的顶点数量 */
export function appendPathPoint(points, x, y, minDistance = 2) {
  const last = points[points.length - 1];
  if (last && Math.hypot(x - last.x, y - last.y) < minDistance) return false;
  points.push({ x, y });
  return true;
}

/** 以页面 CSS 坐标为输入，映射后返回新点数组 */
export function mapStrokePoints(points, mapper) {
  return points.map((point) => {
    const next = mapper(point.x, point.y);
    return { x: next[0], y: next[1] };
  });
}
