/**
 * image-source-adapter.js —— 图片来源适配器（上传图片）。
 *
 * 这是唯一一处把“本地文件”转换成统一 ImageAnnotation 的地方：
 *   - 核心模型、画布交互、PDF 导出都不知道文件选择器/Blob 的存在；
 *   - WebP / GIF / BMP / SVG 等 pdf-lib 不能直接嵌入的格式，使用浏览器原生 Canvas 转 PNG；
 *   - 超过安全尺寸的图片按比例缩放，保留 PNG 透明背景；JPEG 缩小时重新编码 JPEG；
 *   - 未来“文本转图片”“笔迹转图片”只需实现自己的适配器，产出同样的 ImageAnnotation。
 */

import {
  MAX_IMAGE_BASE64_LENGTH,
  MAX_IMAGE_DIMENSION,
  bytesToImageData,
  createImageAnnotation,
  initialImageRect,
  isDirectlyEmbeddableMimeType,
  normalizeImageMimeType,
} from './image-annotation.js';

const EXTENSION_MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  avif: 'image/avif',
};

export function imageMimeTypeFromName(name = '') {
  const match = /\.([a-z0-9]+)(?:[?#].*)?$/i.exec(String(name));
  return match ? EXTENSION_MIME[match[1].toLowerCase()] || '' : '';
}

export function imageMimeTypeForFile(file) {
  const declared = normalizeImageMimeType(file?.type);
  if (declared.startsWith('image/')) return declared;
  return imageMimeTypeFromName(file?.name || '');
}

export function isSupportedImageFile(file) {
  return !!imageMimeTypeForFile(file) && file.size > 0;
}

function loadImageElement(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const image = new Image();
    image.decoding = 'async';
    image.onload = () => {
      URL.revokeObjectURL(url);
      resolve(image);
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('图片解码失败，文件可能已损坏或格式不受支持'));
    };
    image.src = url;
  });
}

function canvasToBlob(canvas, mimeType, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('图片转码失败'))),
      mimeType,
      quality
    );
  });
}

async function convertImageBlob(sourceBlob, mimeType, naturalWidth, naturalHeight) {
  const image = await loadImageElement(sourceBlob);
  const width = naturalWidth || image.naturalWidth || image.width;
  const height = naturalHeight || image.naturalHeight || image.height;
  const scale = Math.min(1, MAX_IMAGE_DIMENSION / Math.max(width, height));
  const targetWidth = Math.max(1, Math.round(width * scale));
  const targetHeight = Math.max(1, Math.round(height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = targetWidth;
  canvas.height = targetHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('浏览器不支持 Canvas，无法转换图片');
  ctx.imageSmoothingQuality = 'high';
  // 透明背景：不预填任何底色，PNG 导出会保留 alpha。
  ctx.drawImage(image, 0, 0, targetWidth, targetHeight);
  const outputMime = isDirectlyEmbeddableMimeType(mimeType) ? mimeType : 'image/png';
  return canvasToBlob(canvas, outputMime, outputMime === 'image/jpeg' ? 0.9 : undefined);
}

/**
 * 读取本地文件并按需转码/缩放，返回纯数据结果。
 * @param {File|Blob} file
 * @param {{fileName?:string}} options
 */
export async function readImageFile(file, { fileName = '' } = {}) {
  if (!(file instanceof Blob)) throw new Error('请选择图片文件');
  if (!file.size) throw new Error('图片文件为空');
  const declaredMime = imageMimeTypeForFile(file) || normalizeImageMimeType(file.type);
  if (!declaredMime) throw new Error('不支持的图片格式，请选择 PNG、JPEG、WebP、GIF 或 BMP');
  const originalBytes = new Uint8Array(await file.arrayBuffer());
  const originalBlob = new Blob([originalBytes], { type: declaredMime });
  let image;
  try {
    image = await loadImageElement(originalBlob);
  } catch (error) {
    throw new Error(`无法读取图片：${error?.message || error}`);
  }
  const naturalWidth = image.naturalWidth || image.width;
  const naturalHeight = image.naturalHeight || image.height;
  if (!naturalWidth || !naturalHeight) throw new Error('无法获取图片尺寸');

  const directlyEmbeddable = isDirectlyEmbeddableMimeType(declaredMime);
  const needsResize = Math.max(naturalWidth, naturalHeight) > MAX_IMAGE_DIMENSION;
  let outputBlob = originalBlob;
  let outputMime = isDirectlyEmbeddableMimeType(declaredMime) ? declaredMime : 'image/png';

  if (!directlyEmbeddable || needsResize) {
    outputMime = directlyEmbeddable ? declaredMime : 'image/png';
    outputBlob = await convertImageBlob(originalBlob, declaredMime, naturalWidth, naturalHeight);
  }

  let imageData = await blobToData(outputBlob, outputMime);
  // 极端情况下体积仍过大：再缩到 2048 并重新编码，避免把几十 MB 的图片写进 PDF。
  if (imageData.base64.length > MAX_IMAGE_BASE64_LENGTH) {
    const retryMax = 2048;
    const scale = Math.min(1, retryMax / Math.max(naturalWidth, naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(naturalHeight * scale));
    canvas.getContext('2d')?.drawImage(image, 0, 0, canvas.width, canvas.height);
    const retryMime = directlyEmbeddable ? declaredMime : 'image/png';
    const retryBlob = await canvasToBlob(
      canvas,
      retryMime,
      retryMime === 'image/jpeg' ? 0.82 : undefined
    );
    imageData = await blobToData(retryBlob, retryMime);
    outputMime = retryMime;
    if (imageData.base64.length > MAX_IMAGE_BASE64_LENGTH) {
      throw new Error('图片体积过大，请先压缩到更小的尺寸后再添加');
    }
  }

  return {
    imageData,
    mimeType: outputMime,
    originalMimeType: declaredMime,
    naturalWidth,
    naturalHeight,
    fileName: fileName || file.name || 'image',
  };
}

async function blobToData(blob, mimeType) {
  return bytesToImageData(new Uint8Array(await blob.arrayBuffer()), mimeType);
}

/**
 * 上传适配器入口：文件 → 统一 ImageAnnotation。
 * 默认按页面中心放置，保持原始宽高比并限制最大初始尺寸。
 */
export async function createImageAnnotationFromFile(
  file,
  { pageIndex, pageWidth, pageHeight, zIndex = 0, altText = '' } = {}
) {
  const prepared = await readImageFile(file, { fileName: file?.name || '' });
  const rect = initialImageRect({
    naturalWidth: prepared.naturalWidth,
    naturalHeight: prepared.naturalHeight,
    pageWidth,
    pageHeight,
  });
  return createImageAnnotation({
    pageIndex,
    sourceType: 'uploaded-image',
    imageData: prepared.imageData,
    rect,
    rotation: 0,
    opacity: 1,
    zIndex,
    altText,
    meta: {
      originalFileName: prepared.fileName,
      mimeType: prepared.mimeType,
      originalMimeType: prepared.originalMimeType,
      naturalWidth: prepared.naturalWidth,
      naturalHeight: prepared.naturalHeight,
    },
  });
}

/** 支持任意 Blob 的通用入口，便于未来文本/笔迹渲染结果直接接入。 */
export async function createImageAnnotationFromBlob(
  blob,
  { pageIndex, pageWidth, pageHeight, zIndex = 0, altText = '', sourceType = 'uploaded-image', meta = {} } = {}
) {
  const prepared = await readImageFile(blob, { fileName: meta.originalFileName || '' });
  const rect = initialImageRect({
    naturalWidth: prepared.naturalWidth,
    naturalHeight: prepared.naturalHeight,
    pageWidth,
    pageHeight,
  });
  return createImageAnnotation({
    pageIndex,
    sourceType,
    imageData: prepared.imageData,
    rect,
    rotation: 0,
    opacity: 1,
    zIndex,
    altText,
    meta: {
      ...meta,
      originalFileName: prepared.fileName,
      mimeType: prepared.mimeType,
      originalMimeType: prepared.originalMimeType,
      naturalWidth: prepared.naturalWidth,
      naturalHeight: prepared.naturalHeight,
    },
  });
}

/* ---------------- 默认占位图片（主工具栏“图片”模式） ---------------- */

let placeholderPromise = null;

function placeholderAssetUrl() {
  const url = new URL('../../assets/placeholder.jpg', import.meta.url);
  // 继承入口资源版本，避免默认占位图被旧缓存替换
  url.search = new URL(import.meta.url).search;
  return url;
}

async function loadPlaceholderPrepared() {
  if (!placeholderPromise) {
    placeholderPromise = (async () => {
      const response = await fetch(placeholderAssetUrl(), { cache: 'no-store' });
      if (!response.ok) throw new Error('无法加载默认占位图片');
      const blob = await response.blob();
      return readImageFile(blob, { fileName: 'placeholder.jpg' });
    })().catch((error) => {
      placeholderPromise = null;
      throw error;
    });
  }
  return placeholderPromise;
}

/** 预热默认占位图（进入批注模式/初始化时调用，首次点击无需等待磁盘/网络）。 */
export function preloadPlaceholderImage() {
  return loadPlaceholderPrepared().catch(() => null);
}

/**
 * 图片工具落点创建：使用 assets/placeholder.jpg，以用户点击位置为图片中心，
 * 保持原始宽高比和初始最大尺寸，并夹在页面范围内。
 */
export async function createPlaceholderImageAnnotation({
  pageIndex,
  pageWidth,
  pageHeight,
  centerX,
  centerY,
} = {}) {
  const prepared = await loadPlaceholderPrepared();
  // 默认占位图边长减半 → 显示面积为原来的 1/4，避免落点图片过大挡住页面。
  const rect = initialImageRect({
    naturalWidth: prepared.naturalWidth,
    naturalHeight: prepared.naturalHeight,
    pageWidth,
    pageHeight,
    maxWidthRatio: 0.55 * 0.5,
    maxHeightRatio: 0.55 * 0.5,
  });
  const maxX = Math.max(0, Number(pageWidth) - rect.width);
  const maxY = Math.max(0, Number(pageHeight) - rect.height);
  rect.x = Math.min(Math.max(Number(centerX) - rect.width / 2, 0), maxX);
  rect.y = Math.min(Math.max(Number(centerY) - rect.height / 2, 0), maxY);
  return createImageAnnotation({
    pageIndex,
    sourceType: 'uploaded-image',
    imageData: prepared.imageData,
    rect,
    rotation: 0,
    opacity: 1,
    zIndex: 0,
    altText: '',
    meta: {
      originalFileName: 'placeholder.jpg',
      mimeType: prepared.mimeType,
      originalMimeType: prepared.originalMimeType,
      naturalWidth: prepared.naturalWidth,
      naturalHeight: prepared.naturalHeight,
      placeholder: true,
    },
  });
}
