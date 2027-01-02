/**
 * annotate-tools.js —— 批注工具的「纯算法层」：笔迹样式定义 + 渲染 + 几何计算。
 *
 * 本文件不碰 DOM、不持状态，只被 annotator.js / annotate-eraser.js / annotate-toolbar.js 调用：
 *   - TOOL_DEFAULTS / 样式取值的默认值与范围
 *   - createInkStroke()   按当前工具设置生成笔画对象（编辑器内部用）
 *   - drawInkStroke()     把一条笔画画到任意 2D 上下文（历史层 / 实时层 / 橡皮擦离屏 ID 层共用）
 *   - computeStrokeBBox() 笔画在 PDF 坐标里的包围盒（脏矩形 / 命中粗筛 / 索引都用它）
 *   - strokeHitDistance() 点到笔画折线的最短距离（橡皮擦精确命中的最后一步）
 *
 * 【坐标系约定】
 *   points 永远是 PDF 原生坐标；drawInkStroke 通过外部传入的 toCss(pdfX, pdfY)
 *   换算成「页面 CSS 坐标」后绘制。线宽、虚线、箭头尺寸都以 CSS 像素为单位，
 *   由调用方传入 zoom（= viewport.scale / CSS_UNITS，即 100% 缩放下的倍数）。
 *
 * 【宽度单位】
 *   stroke.width 的单位 = “100% 缩放下的 CSS 像素”；屏幕线宽 = width × zoom。
 *   虚线数组、箭头尺寸都按同一比例换算，保证缩放时样式与物理尺寸严格等比。
 */

export const CSS_UNITS = 96 / 72; // 100% 缩放时 1pt = 96/72 CSS px

/** 可绘制工具（手/擦除不是“笔迹”） */
export const INK_TOOLS = ['pen', 'highlighter'];
/** 线型 */
export const STROKE_STYLES = ['solid', 'dashed', 'dashdot'];
/** 绘制模式 */
export const STROKE_MODES = ['free', 'line'];
/** 选择方式 */
export const SELECTION_MODES = ['rect', 'lasso'];
/** 橡皮擦模式：笔画擦除 / 面积擦除 */
export const ERASER_MODES = ['stroke', 'area'];

export const SELECTION_MODE_LABELS = {
  rect: '矩形选择',
  lasso: '画圈选择',
};

export const TOOL_LABELS = {
  hand: '手',
  pen: '笔',
  highlighter: '荧光笔',
  eraser: '擦除',
  select: '选择',
};

export const STYLE_LABELS = {
  solid: '实线',
  dashed: '虚线',
  dashdot: '点划线',
};

export const MODE_LABELS = {
  free: '自由',
  line: '直线',
};

/** 荧光笔的叠放位置：在普通笔迹下方 / 上方 */
export const HIGHLIGHTER_ORDERS = ['below', 'above'];

export const HIGHLIGHTER_ORDER_LABELS = {
  below: '下方',
  above: '上方',
};

/** 非“手”模式下，多指操作的行为 */
export const MULTI_TOUCH_MODES = ['multi-draw', 'zoom-pan', 'pan', 'zoom'];

export const MULTI_TOUCH_LABELS = {
  'multi-draw': '多笔同画',
  'zoom-pan': '缩放与移动',
  pan: '仅移动',
  zoom: '仅缩放',
};

/** 各工具默认设置（进入批注模式后的初始值） */
export const TOOL_DEFAULTS = {
  pen: { style: 'solid', mode: 'free', isArrow: false, width: 2, color: '#111111' },
  highlighter: {
    style: 'solid', // 荧光笔只允许实线
    mode: 'free',
    isArrow: false, // 荧光笔不画箭头
    width: 14,
    color: '#facc15',
    opacity: 0.4,
    layerOrder: 'below', // 默认压在普通笔迹下面
  },
  // 作用域：只控制框选/擦除命中；选择模式下图片批注始终可以单击选中。
  eraser: {
    mode: 'stroke',
    radius: 12,
    // 面积擦除方形半边长（CSS 像素）与光标的轻微圆角；两者都可在 config.json 调整
    areaRadius: 30,
    areaCornerRadius: 4,
    scope: { pen: true, highlighter: true, image: false },
  },
  select: { mode: 'rect', scope: { pen: true, highlighter: true, image: false } },
  image: {},
  // 手工具的设置：只描述“当前是笔/荧光笔/擦除时，多指怎么操作”
  hand: { multiTouch: 'zoom-pan' },
};

/** 各个可调项的范围（滑动条/合法性校验共用；config.json 的 annotator.limits 可覆盖） */
export const TOOL_LIMITS = {
  // 笔与荧光笔的粗细区间分开配置（荧光笔本来就粗，最小/最大都不同）
  penWidth: { min: 0.5, max: 20, step: 0.5 },
  highlighterWidth: { min: 1, max: 40, step: 0.5 },
  opacity: { min: 0.1, max: 1, step: 0.05 },
  radius: { min: 2, max: 40, step: 1 },
  areaRadius: { min: 4, max: 80, step: 1 },
  areaCornerRadius: { min: 0, max: 20, step: 1 },
};

/** 合并外部区间配置（config.json），非法项回退默认；返回新对象 */
export function mergeLimits(input) {
  const result = {
    penWidth: { ...TOOL_LIMITS.penWidth },
    highlighterWidth: { ...TOOL_LIMITS.highlighterWidth },
    opacity: { ...TOOL_LIMITS.opacity },
    radius: { ...TOOL_LIMITS.radius },
    areaRadius: { ...TOOL_LIMITS.areaRadius },
    areaCornerRadius: { ...TOOL_LIMITS.areaCornerRadius },
  };
  if (!input || typeof input !== 'object') return result;
  for (const key of Object.keys(result)) {
    const range = input[key];
    if (!range || typeof range !== 'object') continue;
    const min = Number(range.min);
    const max = Number(range.max);
    if (!Number.isFinite(min) || !Number.isFinite(max) || min > max) continue;
    const step = Number(range.step);
    result[key] = {
      min,
      max,
      step: Number.isFinite(step) && step > 0 ? step : TOOL_LIMITS[key].step,
    };
  }
  return result;
}

/** 所有工具模式（批注工具栏） */
export const TOOLS = ['hand', 'pen', 'highlighter', 'eraser', 'select', 'image'];

/** 生成笔画 id（浏览器支持 randomUUID 就用它） */
export function createStrokeId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `stroke-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 用指定工具设置把点集包装成规范笔画对象（快照发生在 pointerdown） */
export function createInkStroke({ id, pageIndex, tool, settings, points }) {
  const isHighlighter = tool === 'highlighter';
  return {
    id,
    pageIndex,
    tool: isHighlighter ? 'highlighter' : 'pen',
    // 荧光笔只允许实线（UI 也不再提供线型选择）
    style: isHighlighter
      ? 'solid'
      : STROKE_STYLES.includes(settings.style)
        ? settings.style
        : 'solid',
    mode: STROKE_MODES.includes(settings.mode) ? settings.mode : 'free',
    // 箭头：笔的“自由 / 直线”两种模式都可以加（荧光笔不加）
    isArrow: !isHighlighter && !!settings.isArrow,
    // 荧光笔的“叠放”也是快照设置：只影响这一条（以及之后新建的），不改已有笔画
    layerOrder: isHighlighter ? (settings.layerOrder === 'above' ? 'above' : 'below') : 'pen',
    points,
    color: settings.color,
    width: settings.width,
    opacity: isHighlighter ? settings.opacity : 1,
    // 统一层级：笔迹与图片共用 zIndex；真正的序号由 Annotator 新建时分配。
    zIndex: 0,
  };
}

/** 屏幕线宽（CSS px）：100% 缩放下的宽度 × 当前缩放倍数 */
export function strokeScreenWidth(stroke, zoom) {
  // 下限放到 0.3：config 允许的极细线（最小 0.5 × 缩放）也要真的画得出来
  return Math.max(0.3, (stroke.width || 1) * zoom);
}

/**
 * 虚线数组（CSS px，与线宽等比，保证缩放时物理尺寸严格一致）。
 * 实线返回 null；返回数组直接交给 ctx.setLineDash。
 * 注意：线端统一用 round，圆头会各向外延伸半个线宽，所以间隔略放大，保证虚线段清晰可辨。
 */
export function strokeDashPattern(stroke, lineWidth) {
  if (stroke.style === 'dashed') return [lineWidth * 3, lineWidth * 2.6];
  if (stroke.style === 'dashdot') {
    return [lineWidth * 4, lineWidth * 2.2, lineWidth * 1, lineWidth * 2.2];
  }
  return null;
}

/** 笔画包围盒缓存（笔画对象创建后不再变化，WeakMap 不占内存泄漏风险） */
const bboxCache = new WeakMap();

/**
 * 选区变换会原地修改笔画（移动/缩放/旋转/颜色/粗细/透明度），
 * 因此改动几何或线宽前必须清掉这一笔的包围盒缓存，避免索引与重绘继续使用旧范围。
 */
export function invalidateStrokeBBox(stroke) {
  if (stroke) bboxCache.delete(stroke);
}

/**
 * 笔画在 PDF 坐标里的包围盒（已按线宽/箭头放宽）。
 * 用途：脏矩形范围、橡皮擦候选粗筛、页面索引。
 *
 * @param {object} stroke
 * @param {{cache?: boolean}} [options] cache=false 用于“过程中还在长”的实时笔画：
 *   实时层每帧算脏矩形时笔画点集还在增长，绝不能把中途结果写进 WeakMap 缓存。
 */
export function computeStrokeBBox(stroke, { cache = true } = {}) {
  if (cache) {
    const cached = bboxCache.get(stroke);
    if (cached) return cached;
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const point of stroke.points) {
    if (point.x < minX) minX = point.x;
    if (point.y < minY) minY = point.y;
    if (point.x > maxX) maxX = point.x;
    if (point.y > maxY) maxY = point.y;
  }
  // 线宽按 PDF 点换算；箭头额外留出（箭头最小 4 CSS px，低倍率下对应 PDF 尺度更大）
  const halfWidthPt = (stroke.width || 1) / CSS_UNITS / 2;
  const arrowPadPt = stroke.isArrow ? Math.max(((stroke.width || 1) / CSS_UNITS) * 3, 12) : 0;
  const pad = halfWidthPt + arrowPadPt + 1;
  const box = {
    minX: minX - pad,
    minY: minY - pad,
    maxX: maxX + pad,
    maxY: maxY + pad,
  };
  if (cache) bboxCache.set(stroke, box);
  return box;
}

/** 两个包围盒是否相交 */
export function bboxIntersects(a, b) {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;
}

/** 合并包围盒（原地合并到 target） */
export function bboxUnionInto(target, box) {
  if (box.minX < target.minX) target.minX = box.minX;
  if (box.minY < target.minY) target.minY = box.minY;
  if (box.maxX > target.maxX) target.maxX = box.maxX;
  if (box.maxY > target.maxY) target.maxY = box.maxY;
  return target;
}

/** 点到线段距离的平方 */
function distanceSqToSegment(x, y, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lengthSq = dx * dx + dy * dy;
  let t = 0;
  if (lengthSq > 0) {
    t = ((x - x1) * dx + (y - y1) * dy) / lengthSq;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
  }
  const px = x1 + t * dx;
  const py = y1 + t * dy;
  const ddx = x - px;
  const ddy = y - py;
  return ddx * ddx + ddy * ddy;
}

/** 点到笔画折线的最短距离（PDF 坐标单位） */
export function strokeHitDistance(stroke, x, y) {
  const points = stroke.points;
  if (!points.length) return Infinity;
  if (points.length === 1) {
    return Math.hypot(points[0].x - x, points[0].y - y);
  }
  let best = Infinity;
  for (let i = 1; i < points.length; i++) {
    const d = distanceSqToSegment(x, y, points[i - 1].x, points[i - 1].y, points[i].x, points[i].y);
    if (d < best) best = d;
  }
  return Math.sqrt(best);
}

/**
 * 把一条笔画画到 2D 上下文。
 *
 * @param {CanvasRenderingContext2D} ctx
 * @param {object} stroke
 * @param {{
 *   toCss: (x:number, y:number) => [number, number],
 *   zoom: number,            // 100% 缩放下的倍数（screenCss = pdfCss * zoom）
 *   plain?: boolean,         // true：忽略荧光笔合成模式/透明度（橡皮擦 ID 层用）
 *   solid?: boolean,         // true：忽略线型（橡皮擦 ID 层用，保证整条线都可命中）
 *   color?: string|null,     // 覆盖颜色（ID 层用唯一色）
 *   noArrow?: boolean,       // true：不画箭头（实时增量预览用，提交时再画完整箭头）
 * }} options
 */
export function drawInkStroke(ctx, stroke, options) {
  const { toCss, zoom, plain = false, solid = false, color = null, minWidth = 0, noArrow = false } = options;
  const points = stroke.points;
  if (!points || points.length === 0) return;

  const lineWidth = Math.max(minWidth || 0, strokeScreenWidth(stroke, zoom));
  const style = solid ? 'solid' : stroke.style || 'solid';
  const isHighlighter = stroke.tool === 'highlighter';
  const paint = color || stroke.color;

  ctx.save();
  ctx.lineWidth = lineWidth;
  ctx.lineJoin = 'round';
  // 所有线型统一圆头（用户要求与实线一致）；虚线靠调大的间隔保持分段感
  ctx.lineCap = 'round';
  ctx.strokeStyle = paint;
  ctx.fillStyle = paint;
  if (!plain) {
    if (isHighlighter) {
      // 荧光笔：相乘混色 + 半透明（画完由 ctx.restore() 还原，不会污染后续绘制）
      ctx.globalCompositeOperation = 'multiply';
      ctx.globalAlpha = Math.min(1, Math.max(0.05, stroke.opacity ?? 0.4));
    } else {
      // 普通笔迹默认完全不透明；批量调整透明度后也按 stroke.opacity 渲染。
      ctx.globalAlpha = Math.min(1, Math.max(0.05, stroke.opacity ?? 1));
    }
  }

  const dash = solid ? null : strokeDashPattern(stroke, lineWidth);
  ctx.setLineDash(dash ?? []);

  if (points.length === 1) {
    const [x, y] = toCss(points[0].x, points[0].y);
    ctx.beginPath();
    ctx.arc(x, y, Math.max(0.5, lineWidth / 2), 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    return;
  }

  // 一次性把 PDF 点转成页面 CSS 点（箭头也复用，避免重复换算）
  const cssPoints = new Array(points.length);
  for (let i = 0; i < points.length; i++) cssPoints[i] = toCss(points[i].x, points[i].y);

  ctx.beginPath();
  ctx.moveTo(cssPoints[0][0], cssPoints[0][1]);
  if (stroke.mode !== 'line' && points.length > 2) {
    const lastIndex = points.length - 1;
    // 1) 渲染前的轻量 1-2-1 平滑（只用于显示，不改存储的 PDF 坐标；原地改写避免额外分配）：
    //    低缩放下鼠标坐标只有 1px 量化精度，放大后会变成台阶/锯齿；平滑一次立刻圆润。
    let prev = cssPoints[0];
    for (let i = 1; i < lastIndex; i++) {
      const cur = cssPoints[i];
      const next = cssPoints[i + 1];
      cssPoints[i] = [
        (prev[0] + cur[0] * 2 + next[0]) / 4,
        (prev[1] + cur[1] * 2 + next[1]) / 4,
      ];
      prev = cur;
    }
    // 2) 中点二次曲线：过每个平滑点的圆滑折线，拐角处不再出现折线尖角
    for (let i = 1; i < lastIndex; i++) {
      const control = cssPoints[i];
      const next = cssPoints[i + 1];
      ctx.quadraticCurveTo(control[0], control[1], (control[0] + next[0]) / 2, (control[1] + next[1]) / 2);
    }
    const last = cssPoints[lastIndex];
    ctx.lineTo(last[0], last[1]);
  } else {
    for (let i = 1; i < points.length; i++) {
      ctx.lineTo(cssPoints[i][0], cssPoints[i][1]);
    }
  }
  ctx.stroke();

  // 箭头：自由 / 直线模式都可以加。具体几何抽到 drawArrowHead，实时预览的
  // 独立箭头层也会复用同一套算法，保证预览与最终写回一致。
  if (stroke.isArrow && !noArrow) {
    drawArrowHead(ctx, stroke, { toCss, zoom, minWidth });
  }

  ctx.restore();
}

/**
 * 只画箭头头部；返回它的页面 CSS 包围盒（用于实时箭头层的局部清除）。
 * 调用方需先设置好 lineWidth / strokeStyle；本函数会清空 lineDash。
 */
export function drawArrowHead(ctx, stroke, { toCss, zoom, minWidth = 0 }) {
  const points = stroke.points;
  if (!stroke.isArrow || !points || points.length < 2) return null;
  const lineWidth = Math.max(minWidth || 0, strokeScreenWidth(stroke, zoom));
  // 大小统一为 max(线宽*3, 4)（与直线模式完全一致）；方向用末端一段固定长度的弦，
  // 不随流线化后最后两点间距忽长忽短而抖动。
  const tip = toCss(points[points.length - 1].x, points[points.length - 1].y);
  const desired = Math.max(lineWidth * 3, 4);
  const lookback = desired / 0.8;
  let base = null;
  for (let i = points.length - 2; i >= 0; i--) {
    const candidate = toCss(points[i].x, points[i].y);
    if (Math.hypot(tip[0] - candidate[0], tip[1] - candidate[1]) >= lookback) {
      base = candidate;
      break;
    }
  }
  if (!base) {
    const candidate = toCss(points[0].x, points[0].y);
    if (Math.hypot(tip[0] - candidate[0], tip[1] - candidate[1]) > 0.5) base = candidate;
  }
  if (!base) return null;
  const dx = tip[0] - base[0];
  const dy = tip[1] - base[1];
  const length = Math.hypot(dx, dy);
  if (length <= 0.5) return null;
  const angle = Math.atan2(dy, dx);
  const back = angle + Math.PI;
  const size = Math.min(desired, length * 0.8);
  const spread = Math.PI / 6;
  const p1 = [tip[0] + Math.cos(back - spread) * size, tip[1] + Math.sin(back - spread) * size];
  const p2 = [tip[0] + Math.cos(back + spread) * size, tip[1] + Math.sin(back + spread) * size];
  const previousLineWidth = ctx.lineWidth;
  const previousDash = typeof ctx.getLineDash === 'function' ? ctx.getLineDash() : null;
  ctx.lineWidth = lineWidth;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.setLineDash([]);
  ctx.beginPath();
  ctx.moveTo(tip[0], tip[1]);
  ctx.lineTo(p1[0], p1[1]);
  ctx.moveTo(tip[0], tip[1]);
  ctx.lineTo(p2[0], p2[1]);
  ctx.stroke();
  ctx.lineWidth = previousLineWidth;
  if (previousDash) ctx.setLineDash(previousDash);

  const pad = Math.max(2, lineWidth / 2 + 2);
  const minX = Math.min(tip[0], p1[0], p2[0]) - pad;
  const maxX = Math.max(tip[0], p1[0], p2[0]) + pad;
  const minY = Math.min(tip[1], p1[1], p2[1]) - pad;
  const maxY = Math.max(tip[1], p1[1], p2[1]) + pad;
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}
