/**
 * image-annotation.js —— 图片批注的统一数据模型与纯函数工具层。
 *
 * 设计目标：
 *   1. 上传图片、未来的“文本转图片”“笔迹转图片”最终都生成同一种 ImageAnnotation；
 *   2. 持久化数据只包含 JSON / base64 友好字段，运行时 DOM / Blob / Image 不进入序列化结果；
 *   3. 图片坐标存 PDF user space（与现有笔迹一致），旋转角存“画布顺时针角度”，
 *      所有 PDF ↔ 页面 CSS 的换向都集中在本文件，避免交互层和导出层各写一套公式。
 *
 * ImageAnnotation（持久化字段）：
 *   id, type:'image', pageIndex, sourceType, imageData:{base64,mimeType},
 *   rect:{x,y,width,height}（PDF user space，未旋转矩形）,
 *   rotation（顺时针角度）, opacity（0~1）, zIndex,
 *   flipX, flipY, altText, description, meta
 */

import {
  pointInPolygon,
  pointInRect,
  segmentIntersectsRect,
  segmentsIntersect,
} from './annotate-selection-geometry.js';

export const IMAGE_ANNOTATION_TYPE = 'image';
export const IMAGE_ID_PREFIX = 'iceliuli:image:';
export const IMAGE_SOURCE_TYPES = ['uploaded-image', 'text-render', 'ink-render'];
export const IMAGE_META_SCHEMA_VERSION = 1;
/** 上传适配器会把超长边缩到该值，避免原图过大导致 PDF/画布内存异常。 */
export const MAX_IMAGE_DIMENSION = 4096;
/** 单张图片 base64 后的安全上限（约 32MB 原始字节），超过时由适配器缩放或报错。 */
export const MAX_IMAGE_BASE64_LENGTH = 48 * 1024 * 1024;

const DATA_URL_RE = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/i;
const SUPPORTED_EMBED_MIME = new Set(['image/png', 'image/jpeg']);

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function toFiniteNumber(value, fallback = NaN) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

export function normalizeImageMimeType(mimeType) {
  const value = String(mimeType || '').trim().toLowerCase();
  if (!value) return '';
  if (value === 'image/jpg' || value === 'image/pjpeg') return 'image/jpeg';
  return value;
}

export function isDirectlyEmbeddableMimeType(mimeType) {
  return SUPPORTED_EMBED_MIME.has(normalizeImageMimeType(mimeType));
}

export function createImageId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${IMAGE_ID_PREFIX}${crypto.randomUUID()}`;
  }
  return `${IMAGE_ID_PREFIX}${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 把角度规范到 (-180, 180]；避免旋转多圈后数值无限增长。 */
export function normalizeDegrees(value) {
  let angle = toFiniteNumber(value, 0) % 360;
  if (angle <= -180) angle += 360;
  if (angle > 180) angle -= 360;
  return angle;
}

export function normalizeRadians(value) {
  const twoPi = Math.PI * 2;
  let angle = toFiniteNumber(value, 0) % twoPi;
  if (angle <= -Math.PI) angle += twoPi;
  if (angle > Math.PI) angle -= twoPi;
  return angle;
}

/* ---------------- base64 / Blob / Uint8Array / Image ---------------- */

export function bytesToBase64(bytes) {
  if (bytes instanceof ArrayBuffer) bytes = new Uint8Array(bytes);
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError('bytesToBase64 需要 Uint8Array 或 ArrayBuffer');
  }
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(base64) {
  const text = String(base64 || '').trim();
  if (!text) return new Uint8Array();
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(text, 'base64'));
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function bytesToImageData(bytes, mimeType) {
  const mime = normalizeImageMimeType(mimeType);
  if (!mime) throw new Error('缺少图片 MIME 类型');
  return { base64: bytesToBase64(bytes), mimeType: mime };
}

export function imageDataToBytes(imageData) {
  const normalized = normalizeImageData(imageData);
  return base64ToBytes(normalized.base64);
}

export function imageDataToDataUrl(imageData) {
  const normalized = normalizeImageData(imageData);
  return `data:${normalized.mimeType};base64,${normalized.base64}`;
}

export function parseDataUrl(dataUrl) {
  const match = DATA_URL_RE.exec(String(dataUrl || ''));
  if (!match) return null;
  const mimeType = normalizeImageMimeType(match[1] || '');
  const isBase64 = !!match[2];
  const payload = match[3] || '';
  if (isBase64) return { base64: payload.replace(/\s+/g, ''), mimeType };
  // 非 base64 的 data URL（很少见）：转成 UTF-8 字节再 base64
  const bytes = new TextEncoder().encode(decodeURIComponent(payload));
  return { base64: bytesToBase64(bytes), mimeType };
}

/** 把各种可序列化图片输入规范成 { base64, mimeType }；不接受 Blob/Image 等运行时对象。 */
export function normalizeImageData(imageData) {
  if (!imageData) throw new Error('图片批注缺少 imageData');
  if (typeof imageData === 'string') {
    if (/^data:/i.test(imageData)) {
      const parsed = parseDataUrl(imageData);
      if (!parsed || !parsed.base64) throw new Error('图片 data URL 无效');
      if (!parsed.mimeType) throw new Error('图片 data URL 缺少 MIME 类型');
      return parsed;
    }
    throw new Error('图片数据必须为 data URL 或 { base64, mimeType }');
  }
  if (typeof imageData === 'object') {
    let base64 = imageData.base64;
    let mimeType = normalizeImageMimeType(imageData.mimeType || imageData.mime);
    if (!base64 && typeof imageData.dataUrl === 'string') {
      const parsed = parseDataUrl(imageData.dataUrl);
      if (parsed) {
        base64 = parsed.base64;
        mimeType = mimeType || parsed.mimeType;
      }
    }
    if (typeof base64 !== 'string' || !base64.trim()) throw new Error('图片 base64 数据不能为空');
    if (!mimeType) throw new Error('图片 imageData 缺少 mimeType');
    base64 = base64.replace(/\s+/g, '');
    if (base64.length > MAX_IMAGE_BASE64_LENGTH) {
      throw new Error('图片体积过大，请先压缩后再添加');
    }
    return { base64, mimeType };
  }
  throw new Error('不支持的图片数据格式');
}

/** 异步处理浏览器运行时对象：Blob / Uint8Array / Image / ImageBitmap / canvas。 */
export async function prepareImageData(input) {
  if (input == null) throw new Error('缺少图片数据');
  if (typeof input === 'string' || (typeof input === 'object' && !(input instanceof Blob) && !(input instanceof Uint8Array) && !(input instanceof ArrayBuffer) && !(typeof HTMLImageElement !== 'undefined' && input instanceof HTMLImageElement) && !(typeof HTMLCanvasElement !== 'undefined' && input instanceof HTMLCanvasElement))) {
    return normalizeImageData(input);
  }
  if (input instanceof Blob) {
    const buffer = await input.arrayBuffer();
    return bytesToImageData(new Uint8Array(buffer), input.type || 'image/png');
  }
  if (input instanceof ArrayBuffer || input instanceof Uint8Array) {
    return bytesToImageData(input, 'image/png');
  }
  const canvas =
    typeof HTMLCanvasElement !== 'undefined' && input instanceof HTMLCanvasElement
      ? input
      : typeof OffscreenCanvas !== 'undefined' && input instanceof OffscreenCanvas
        ? input
        : null;
  if (canvas) {
    const blob = await canvas.convertToBlob?.({ type: 'image/png' }) ??
      (await new Promise((resolve) => canvas.toBlob?.(resolve, 'image/png')));
    return blobToImageData(blob);
  }
  const source = typeof HTMLImageElement !== 'undefined' && input instanceof HTMLImageElement ? input : null;
  if (source) {
    const width = source.naturalWidth || source.width;
    const height = source.naturalHeight || source.height;
    const target = document.createElement('canvas');
    target.width = Math.max(1, Math.round(width));
    target.height = Math.max(1, Math.round(height));
    target.getContext('2d')?.drawImage(source, 0, 0);
    const blob = await new Promise((resolve) => target.toBlob?.(resolve, 'image/png'));
    return blobToImageData(blob);
  }
  throw new Error('不支持的图片运行时对象');
}

export async function blobToImageData(blob, mimeType = '') {
  if (!(blob instanceof Blob)) throw new TypeError('blobToImageData 需要 Blob');
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return bytesToImageData(bytes, mimeType || blob.type || 'image/png');
}

export async function imageDataToBlob(imageData) {
  return new Blob([imageDataToBytes(imageData)], { type: normalizeImageData(imageData).mimeType });
}

/* ---------------- 模型工厂 / 序列化 ---------------- */

export function normalizeImageRect(rect) {
  if (!rect || typeof rect !== 'object') throw new Error('图片批注缺少 rect');
  const x = toFiniteNumber(rect.x);
  const y = toFiniteNumber(rect.y);
  const width = toFiniteNumber(rect.width);
  const height = toFiniteNumber(rect.height);
  if (![x, y, width, height].every(Number.isFinite)) throw new Error('图片批注 rect 必须是有限数字');
  if (width <= 0 || height <= 0) throw new Error('图片批注 rect 宽高必须大于 0');
  return { x, y, width, height };
}

function sanitizeMeta(meta) {
  if (!meta || typeof meta !== 'object') return {};
  try {
    const clean = JSON.parse(
      JSON.stringify(meta, (key, value) => {
        if (key === 'blobUrl' || key === 'element' || key === 'image' || key === 'bitmap') return undefined;
        if (typeof value === 'object' && value) {
          if (
            (typeof Blob !== 'undefined' && value instanceof Blob) ||
            value instanceof Uint8Array ||
            value instanceof ArrayBuffer ||
            value.nodeType
          ) {
            return undefined;
          }
        }
        return value;
      })
    );
    return clean && typeof clean === 'object' && !Array.isArray(clean) ? clean : {};
  } catch {
    return {};
  }
}

/**
 * 统一工厂：补齐默认值、生成 id、校验 pageIndex/rect/opacity，并保证 imageData 可序列化。
 * Blob/Uint8Array/Image 请先用 prepareImageData() 转成 { base64, mimeType } 再传入。
 */
export function createImageAnnotation(payload = {}) {
  const pageIndex = Number(payload.pageIndex);
  if (!Number.isInteger(pageIndex) || pageIndex < 0) {
    throw new Error('图片批注必须绑定有效的 pageIndex（0 基整数）');
  }
  const id = typeof payload.id === 'string' && payload.id ? payload.id : createImageId();
  const sourceType = IMAGE_SOURCE_TYPES.includes(payload.sourceType)
    ? payload.sourceType
    : 'uploaded-image';
  const imageData = normalizeImageData(payload.imageData);
  const rect = normalizeImageRect(payload.rect);
  const rotation = normalizeDegrees(payload.rotation);
  const opacity = clamp(toFiniteNumber(payload.opacity, 1), 0, 1);
  const zIndex = Number.isFinite(Number(payload.zIndex)) ? Math.trunc(Number(payload.zIndex)) : 0;
  const altText = typeof payload.altText === 'string' ? payload.altText : '';
  const description = typeof payload.description === 'string' ? payload.description : '';
  const meta = sanitizeMeta(payload.meta);
  if (!meta.mimeType) meta.mimeType = imageData.mimeType;

  return {
    id: id.startsWith(IMAGE_ID_PREFIX) ? id : `${IMAGE_ID_PREFIX}${id}`,
    type: IMAGE_ANNOTATION_TYPE,
    pageIndex,
    sourceType,
    imageData,
    rect,
    rotation,
    opacity,
    zIndex,
    flipX: !!payload.flipX,
    flipY: !!payload.flipY,
    altText,
    description,
    meta,
  };
}

/** 只输出可持久化字段；运行时 DOM / Blob / objectURL 一律不会进入结果。 */
export function serializeAnnotation(annotation) {
  if (!annotation || annotation.type !== IMAGE_ANNOTATION_TYPE) {
    throw new Error('serializeAnnotation 仅接收 ImageAnnotation');
  }
  return {
    id: annotation.id,
    type: IMAGE_ANNOTATION_TYPE,
    pageIndex: annotation.pageIndex,
    sourceType: annotation.sourceType,
    imageData: {
      base64: annotation.imageData.base64,
      mimeType: annotation.imageData.mimeType,
    },
    rect: { ...annotation.rect },
    rotation: annotation.rotation,
    opacity: annotation.opacity,
    zIndex: annotation.zIndex,
    flipX: !!annotation.flipX,
    flipY: !!annotation.flipY,
    altText: annotation.altText || '',
    description: annotation.description || '',
    meta: sanitizeMeta(annotation.meta),
  };
}

export function deserializeAnnotation(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('图片批注数据无效');
  if (raw.type && raw.type !== IMAGE_ANNOTATION_TYPE) {
    throw new Error(`不支持的批注类型：${raw.type}`);
  }
  return createImageAnnotation(raw);
}

export function serializeAnnotations(list) {
  return (Array.isArray(list) ? list : []).map(serializeAnnotation);
}

export function deserializeAnnotations(rawList) {
  const result = [];
  for (const raw of Array.isArray(rawList) ? rawList : []) {
    try {
      result.push(deserializeAnnotation(raw));
    } catch (error) {
      console.warn('[image-annotation] 跳过无法解析的图片批注', error);
    }
  }
  return result;
}

/* 语义更直观的别名，便于未来文本/笔迹转图片适配器直接使用 */
export const serializeImageAnnotation = serializeAnnotation;
export const deserializeImageAnnotation = deserializeAnnotation;
export const serializeImageAnnotations = serializeAnnotations;
export const deserializeImageAnnotations = deserializeAnnotations;

/* ---------------- 导出元数据 / Alt Text 预留钩子 ---------------- */

/**
 * 导出元数据钩子：只含可序列化描述，不含 base64 图片本体（图片本体由 PDF 导出适配器写入）。
 * 未来可把返回值写入 Tagged PDF、外部附件或应用级 sidecar。
 */
export function buildExportMetadata(annotations) {
  return {
    schemaVersion: IMAGE_META_SCHEMA_VERSION,
    annotations: (Array.isArray(annotations) ? annotations : []).map((annotation) => ({
      id: annotation.id,
      type: IMAGE_ANNOTATION_TYPE,
      pageIndex: annotation.pageIndex,
      sourceType: annotation.sourceType,
      rect: { ...annotation.rect },
      rotation: annotation.rotation,
      opacity: annotation.opacity,
      zIndex: annotation.zIndex,
      altText: annotation.altText || '',
      description: annotation.description || '',
      meta: sanitizeMeta(annotation.meta),
    })),
  };
}

/**
 * 替换文字写入钩子。pdf-lib 没有高层 Tagged PDF /Figure /Alt API：
 * 当前导出会把 altText 写到批注 /Contents 及自定义元数据；未来接入结构树时传入
 * applyAltTextHook(annotation, (target, alt) => …) 即可，无需改业务调用方。
 */
export function applyAltTextHook(annotation, hook = null) {
  const altText = annotation?.altText || '';
  if (typeof hook !== 'function') return altText;
  try {
    return hook(annotation, altText) ?? altText;
  } catch (error) {
    console.warn('[image-annotation] Alt Text 导出钩子失败', error);
    return altText;
  }
}

/* ---------------- 坐标 / 几何工具（纯函数） ---------------- */

export function imageCenterPdf(image) {
  return {
    x: image.rect.x + image.rect.width / 2,
    y: image.rect.y + image.rect.height / 2,
  };
}

/**
 * 图片在页面 CSS 空间的定向框。
 * 存的是“相对页面内容”的顺时针角度；页面自身 /Rotate 由 layer.toCss() 自动叠加。
 */
export function imageAnnotationCssFrame(image, layer) {
  if (!layer?.toCss) throw new Error('imageAnnotationCssFrame 需要带 toCss 的批注页');
  const center = imageCenterPdf(image);
  const angle = (normalizeDegrees(image.rotation) * Math.PI) / 180;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  // 在 PDF user space（y 向上）中，视觉顺时针 θ 对应旋转 -θ：
  // 右中点向量 = (cosθ*w/2, -sinθ*w/2)，上中点向量 = (sinθ*h/2, cosθ*h/2)。
  const [cx, cy] = layer.toCss(center.x, center.y);
  const [rx, ry] = layer.toCss(
    center.x + (cos * image.rect.width) / 2,
    center.y - (sin * image.rect.width) / 2
  );
  const [tx, ty] = layer.toCss(
    center.x + (sin * image.rect.height) / 2,
    center.y + (cos * image.rect.height) / 2
  );
  const width = 2 * Math.hypot(rx - cx, ry - cy);
  const height = 2 * Math.hypot(tx - cx, ty - cy);
  const rotation = normalizeRadians(Math.atan2(ty - cy, tx - cx) + Math.PI / 2);
  return { cx, cy, width, height, rotation };
}

export function imageFrameCorners(frame) {
  const angle = frame.rotation || 0;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const hw = frame.width / 2;
  const hh = frame.height / 2;
  return [
    { x: frame.cx + cos * -hw - sin * -hh, y: frame.cy + sin * -hw + cos * -hh },
    { x: frame.cx + cos * hw - sin * -hh, y: frame.cy + sin * hw + cos * -hh },
    { x: frame.cx + cos * hw - sin * hh, y: frame.cy + sin * hw + cos * hh },
    { x: frame.cx + cos * -hw - sin * hh, y: frame.cy + sin * -hw + cos * hh },
  ];
}

export function imageFrameAabb(frame) {
  const corners = imageFrameCorners(frame);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const point of corners) {
    minX = Math.min(minX, point.x);
    minY = Math.min(minY, point.y);
    maxX = Math.max(maxX, point.x);
    maxY = Math.max(maxY, point.y);
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

export function imageAnnotationContainsPoint(image, layer, x, y) {
  const frame = imageAnnotationCssFrame(image, layer);
  return pointInPolygon(x, y, imageFrameCorners(frame));
}

export function imageFrameHitsRect(frame, rect) {
  const corners = imageFrameCorners(frame);
  for (const point of corners) {
    if (pointInRect(point.x, point.y, rect)) return true;
  }
  // 选择框完全落在图片内部：矩形角点落在图片内，或中心点落在图片内。
  if (pointInPolygon(rect.x, rect.y, corners)) return true;
  if (pointInPolygon(rect.x + rect.width / 2, rect.y + rect.height / 2, corners)) return true;
  for (let i = 0; i < 4; i += 1) {
    const a = corners[i];
    const b = corners[(i + 1) % 4];
    if (segmentIntersectsRect(a.x, a.y, b.x, b.y, rect)) return true;
  }
  return false;
}

export function imageFrameHitsPolygon(frame, polygon) {
  if (!Array.isArray(polygon) || polygon.length < 3) return false;
  const corners = imageFrameCorners(frame);
  for (const point of corners) {
    if (pointInPolygon(point.x, point.y, polygon)) return true;
  }
  if (pointInPolygon(frame.cx, frame.cy, polygon)) return true;
  if (pointInPolygon(polygon[0].x, polygon[0].y, corners)) return true;
  for (let i = 0; i < 4; i += 1) {
    const a = corners[i];
    const b = corners[(i + 1) % 4];
    for (let j = 0; j < polygon.length; j += 1) {
      const c = polygon[j];
      const d = polygon[(j + 1) % polygon.length];
      if (segmentsIntersect(a.x, a.y, b.x, b.y, c.x, c.y, d.x, d.y)) return true;
    }
  }
  return false;
}

/** 点（带橡皮擦半径）是否命中图片定向框：内部或距任一边 <= radius。 */
export function imageFrameHitsCircle(frame, x, y, radius) {
  const corners = imageFrameCorners(frame);
  if (pointInPolygon(x, y, corners)) return true;
  let minDistance = Infinity;
  for (let i = 0; i < 4; i += 1) {
    const a = corners[i];
    const b = corners[(i + 1) % 4];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lengthSq = dx * dx + dy * dy;
    let t = lengthSq > 0 ? ((x - a.x) * dx + (y - a.y) * dy) / lengthSq : 0;
    t = Math.max(0, Math.min(1, t));
    const px = a.x + dx * t;
    const py = a.y + dy * t;
    minDistance = Math.min(minDistance, Math.hypot(x - px, y - py));
  }
  return minDistance <= radius;
}

/** region: {kind:'rect', rect} 或 {kind:'lasso', polygon} */
export function imageAnnotationHitsRegion(image, layer, region) {
  const frame = imageAnnotationCssFrame(image, layer);
  return region.kind === 'lasso'
    ? imageFrameHitsPolygon(frame, region.polygon)
    : imageFrameHitsRect(frame, region.rect);
}

/** 把图片自身的定向框按选区变换映射到目标位置（移动/缩放/旋转共用）。 */
export function mapImageFrameThroughSelection(imageFrame, selectionFrame, preview) {
  const target = preview.target;
  const baseAngle = selectionFrame.rotation || 0;
  const baseCos = Math.cos(baseAngle);
  const baseSin = Math.sin(baseAngle);
  const dx = imageFrame.cx - selectionFrame.cx;
  const dy = imageFrame.cy - selectionFrame.cy;
  const localX = baseCos * dx + baseSin * dy;
  const localY = -baseSin * dx + baseCos * dy;
  const sx = Number.isFinite(preview.sx) ? preview.sx : 1;
  const sy = Number.isFinite(preview.sy) ? preview.sy : 1;
  const scaledX = localX * sx;
  const scaledY = localY * sy;
  const targetAngle = target.rotation || 0;
  const targetCos = Math.cos(targetAngle);
  const targetSin = Math.sin(targetAngle);
  return {
    cx: target.cx + targetCos * scaledX - targetSin * scaledY,
    cy: target.cy + targetSin * scaledX + targetCos * scaledY,
    width: imageFrame.width * sx,
    height: imageFrame.height * sy,
    rotation: normalizeRadians(imageFrame.rotation + (targetAngle - baseAngle)),
  };
}

/**
 * 页面 CSS 定向框 → ImageAnnotation 的 PDF rect + 顺时针角度。
 * 用页面 viewport 的旋转抵消 /Rotate，保证旋转页面导出后与编辑器位置一致。
 */
export function imageFrameToPdf(frame, layer) {
  if (!layer?.cssToPdfPoint || !layer?.viewport) throw new Error('imageFrameToPdf 需要已就绪的批注页');
  const center = layer.cssToPdfPoint(frame.cx, frame.cy);
  if (!center) throw new Error('无法把图片中心换算到 PDF 坐标');
  const scale = layer.viewport.scale || 1;
  const width = frame.width / scale;
  const height = frame.height / scale;
  const rotation = normalizeDegrees(
    (frame.rotation * 180) / Math.PI - (layer.viewport.rotation || 0)
  );
  return {
    rect: {
      x: center[0] - width / 2,
      y: center[1] - height / 2,
      width,
      height,
    },
    rotation,
  };
}

/** 把 CSS 像素尺寸按 96dpi 换算成 PDF 点，并限制最大初始尺寸（保持宽高比、页面内居中）。 */
export function initialImageRect({
  naturalWidth,
  naturalHeight,
  pageWidth,
  pageHeight,
  maxWidthRatio = 0.55,
  maxHeightRatio = 0.55,
}) {
  const nw = Math.max(1, Number(naturalWidth) || 1);
  const nh = Math.max(1, Number(naturalHeight) || 1);
  const pw = Math.max(1, Number(pageWidth) || 595);
  const ph = Math.max(1, Number(pageHeight) || 842);
  let width = nw * (72 / 96);
  let height = nh * (72 / 96);
  const maxWidth = pw * maxWidthRatio;
  const maxHeight = ph * maxHeightRatio;
  const scale = Math.min(1, maxWidth / width, maxHeight / height);
  width *= scale;
  height *= scale;
  return {
    x: (pw - width) / 2,
    y: (ph - height) / 2,
    width,
    height,
  };
}

/**
 * 替换图片时只修正长宽比：保持当前显示宽度与中心点，按新图片的宽高比重算高度。
 * 位置/旋转/层级等由调用方保留；无法取得新图片尺寸时原样返回。
 */
export function imageRectForReplacement(rect, naturalWidth, naturalHeight) {
  if (!rect || !(Number(rect.width) > 0) || !(Number(rect.height) > 0)) {
    return rect ? { ...rect } : rect;
  }
  const nw = Number(naturalWidth);
  const nh = Number(naturalHeight);
  if (!Number.isFinite(nw) || !Number.isFinite(nh) || nw <= 0 || nh <= 0) {
    return { ...rect };
  }
  const nextHeight = rect.width * (nh / nw);
  const centerY = rect.y + rect.height / 2;
  return { ...rect, y: centerY - nextHeight / 2, height: nextHeight };
}

/** 用于缩略/元数据的图片自然尺寸，来自 meta；未知时返回 null。 */
export function imageNaturalSize(annotation) {
  const width = Number(annotation?.meta?.naturalWidth);
  const height = Number(annotation?.meta?.naturalHeight);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  return { width, height };
}

/* ---------------- 交互/历史快照（不含图片二进制，避免每次拖拽复制 base64） ---------------- */

export const IMAGE_SNAPSHOT_FIELDS = [
  'rect',
  'rotation',
  'opacity',
  'zIndex',
  'altText',
  'description',
  'flipX',
  'flipY',
];

/** 图片内容字段：只在“替换图片”命令中按引用快照，普通拖拽/样式快照不包含。 */
export const IMAGE_CONTENT_FIELDS = ['imageData', 'meta'];

export function captureImageSnapshot(image, keys = null) {
  const fields = keys || IMAGE_SNAPSHOT_FIELDS;
  const snapshot = {};
  for (const key of fields) {
    if (key === 'rect') {
      snapshot.rect = image.rect ? { ...image.rect } : image.rect;
    } else {
      snapshot[key] = image[key];
    }
  }
  return snapshot;
}

export function applyImageSnapshot(image, snapshot) {
  if (!image || !snapshot) return;
  for (const key of IMAGE_SNAPSHOT_FIELDS) {
    if (!(key in snapshot)) continue;
    if (key === 'rect') image.rect = snapshot.rect ? { ...snapshot.rect } : snapshot.rect;
    else image[key] = snapshot[key];
  }
  for (const key of IMAGE_CONTENT_FIELDS) {
    if (key in snapshot) image[key] = snapshot[key];
  }
}

export function sameImageSnapshot(a, b) {
  if (!a || !b) return false;
  for (const key of IMAGE_SNAPSHOT_FIELDS) {
    if (key === 'rect') {
      if (!a.rect || !b.rect) {
        if (a.rect !== b.rect) return false;
        continue;
      }
      for (const part of ['x', 'y', 'width', 'height']) {
        if (a.rect[part] !== b.rect[part]) return false;
      }
      continue;
    }
    if (a[key] !== b[key]) return false;
  }
  return true;
}

export function translateImageSnapshot(snapshot, dx, dy) {
  return {
    ...snapshot,
    rect: snapshot.rect
      ? {
          ...snapshot.rect,
          x: snapshot.rect.x + dx,
          y: snapshot.rect.y + dy,
        }
      : snapshot.rect,
  };
}
