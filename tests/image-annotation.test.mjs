import test from 'node:test';
import assert from 'node:assert/strict';

import {
  IMAGE_ID_PREFIX,
  IMAGE_CONTENT_FIELDS,
  IMAGE_SNAPSHOT_FIELDS,
  MAX_IMAGE_DIMENSION,
  applyAltTextHook,
  applyImageSnapshot,
  buildExportMetadata,
  bytesToBase64,
  bytesToImageData,
  captureImageSnapshot,
  createImageAnnotation,
  deserializeAnnotation,
  imageAnnotationCssFrame,
  imageAnnotationContainsPoint,
  imageDataToBlob,
  imageDataToBytes,
  imageFrameHitsRect,
  imageFrameToPdf,
  imageRectForReplacement,
  prepareImageData,
  serializeAnnotation,
  serializeAnnotations,
  sameImageSnapshot,
} from '../src/js/core/image-annotation.js';

const sampleBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
const sampleImageData = bytesToImageData(sampleBytes, 'image/png');

function makeAnnotation(overrides = {}) {
  return createImageAnnotation({
    pageIndex: 0,
    imageData: sampleImageData,
    rect: { x: 100, y: 200, width: 300, height: 160 },
    rotation: 15,
    opacity: 0.8,
    zIndex: 2,
    altText: '示例图片',
    description: '用于测试',
    sourceType: 'text-render',
    meta: {
      text: '你好，梧桐',
      textStyle: { fontSize: 24, color: '#111111', fontWeight: 600, lineHeight: 1.4 },
      mimeType: 'image/png',
      originalFileName: 'hello.png',
      naturalWidth: 600,
      naturalHeight: 320,
      blobUrl: 'blob:should-not-persist',
      element: { nodeType: 1 },
    },
    ...overrides,
  });
}

test('image model: 工厂补齐默认值并绑定页码', () => {
  const annotation = makeAnnotation();
  assert.equal(annotation.type, 'image');
  assert.equal(annotation.sourceType, 'text-render');
  assert.ok(annotation.id.startsWith(IMAGE_ID_PREFIX));
  assert.deepEqual(annotation.rect, { x: 100, y: 200, width: 300, height: 160 });
  assert.equal(annotation.rotation, 15);
  assert.equal(annotation.opacity, 0.8);
  assert.equal(annotation.zIndex, 2);
  assert.equal(annotation.altText, '示例图片');
  assert.equal(annotation.flipX, false);
  assert.equal(annotation.flipY, false);
  assert.equal(annotation.meta.text, '你好，梧桐');
  assert.equal(annotation.meta.textStyle.fontSize, 24);
  assert.throws(() => makeAnnotation({ pageIndex: -1 }), /pageIndex/);
  assert.throws(() => makeAnnotation({ pageIndex: 1.5 }), /pageIndex/);
  const clamped = makeAnnotation({ opacity: 3, rotation: 370 });
  assert.equal(clamped.opacity, 1);
  assert.equal(clamped.rotation, 10);
  // 默认保持未来扩展字段
  const defaults = createImageAnnotation({ pageIndex: 0, imageData: sampleImageData, rect: { x: 0, y: 0, width: 1, height: 1 } });
  assert.equal(defaults.sourceType, 'uploaded-image');
  assert.equal(defaults.altText, '');
  assert.deepEqual(defaults.meta, { mimeType: 'image/png' });
});

test('image model: 序列化不包含运行时字段，并可无损重新编辑', () => {
  const annotation = makeAnnotation();
  const raw = serializeAnnotation(annotation);
  assert.deepEqual(Object.keys(raw).sort(), [
    'altText', 'description', 'flipX', 'flipY', 'id', 'imageData', 'meta', 'opacity',
    'pageIndex', 'rect', 'rotation', 'sourceType', 'type', 'zIndex',
  ].sort());
  assert.equal(raw.imageData.base64, bytesToBase64(sampleBytes));
  assert.equal(raw.imageData.mimeType, 'image/png');
  assert.equal('blobUrl' in raw.meta, false);
  assert.equal('element' in raw.meta, false);
  assert.equal(raw.meta.text, '你好，梧桐');
  const roundtrip = deserializeAnnotation(JSON.parse(JSON.stringify(raw)));
  assert.deepEqual(roundtrip.rect, annotation.rect);
  assert.equal(roundtrip.id, annotation.id);
  assert.equal(roundtrip.rotation, annotation.rotation);
  assert.equal(roundtrip.altText, annotation.altText);
  assert.equal(roundtrip.sourceType, annotation.sourceType);
  assert.deepEqual(roundtrip.meta, raw.meta);
  assert.deepEqual(serializeAnnotations([roundtrip]), [raw]);
});

test('image model: Blob/Uint8Array/base64 转换与 prepareImageData', async () => {
  assert.deepEqual(Array.from(imageDataToBytes(sampleImageData)), Array.from(sampleBytes));
  const blob = await imageDataToBlob(sampleImageData);
  assert.equal(blob.type, 'image/png');
  assert.deepEqual(Array.from(new Uint8Array(await blob.arrayBuffer())), Array.from(sampleBytes));
  const prepared = await prepareImageData(new Blob([sampleBytes], { type: 'image/png' }));
  assert.deepEqual(prepared, sampleImageData);
  const fromBytes = await prepareImageData(sampleBytes);
  assert.equal(fromBytes.mimeType, 'image/png');
  await assert.rejects(prepareImageData({ base64: '', mimeType: 'image/png' }), /base64/);
  assert.throws(() => createImageAnnotation({ pageIndex: 0, imageData: 'not-a-data-url', rect: { x: 0, y: 0, width: 1, height: 1 } }), /data URL/);
});

test('image model: 快照只保存几何/样式字段，不复制 base64', () => {
  const annotation = makeAnnotation();
  const snapshot = captureImageSnapshot(annotation);
  assert.equal('imageData' in snapshot, false);
  assert.notEqual(snapshot.rect, annotation.rect);
  assert.equal(sameImageSnapshot(snapshot, captureImageSnapshot(annotation)), true);
  snapshot.rect.x += 10;
  assert.equal(sameImageSnapshot(snapshot, captureImageSnapshot(annotation)), false);
});

test('image model: 替换图片只在内容快照中按引用保存 imageData/meta 并可还原', () => {
  const annotation = makeAnnotation();
  const before = annotation.imageData;
  const contentSnapshot = captureImageSnapshot(annotation, [
    ...IMAGE_SNAPSHOT_FIELDS,
    ...IMAGE_CONTENT_FIELDS,
  ]);
  assert.equal(contentSnapshot.imageData, before);
  assert.equal(contentSnapshot.meta, annotation.meta);
  annotation.imageData = { base64: 'bmV3', mimeType: 'image/png' };
  annotation.meta = { ...annotation.meta, originalFileName: 'replacement.png' };
  applyImageSnapshot(annotation, contentSnapshot);
  assert.equal(annotation.imageData, before);
  assert.equal(annotation.meta.originalFileName, 'hello.png');
});

test('image model: 替换图片保持宽度和中心，按新图片宽高比重算高度', () => {
  const rect = { x: 100, y: 200, width: 200, height: 100 };
  const portrait = imageRectForReplacement(rect, 600, 1200);
  assert.deepEqual(portrait, { x: 100, y: 50, width: 200, height: 400 });
  const landscape = imageRectForReplacement(rect, 1200, 600);
  assert.deepEqual(landscape, { x: 100, y: 200, width: 200, height: 100 });
  assert.deepEqual(imageRectForReplacement(rect, 0, 0), rect);
});

test('image model: 导出元数据钩子和 Alt Text 钩子', () => {
  const annotation = makeAnnotation();
  const metadata = buildExportMetadata([annotation]);
  assert.equal(metadata.schemaVersion, 1);
  assert.equal(metadata.annotations.length, 1);
  assert.equal('imageData' in metadata.annotations[0], false);
  assert.equal(metadata.annotations[0].altText, '示例图片');
  assert.equal(metadata.annotations[0].meta.text, '你好，梧桐');
  const calls = [];
  const alt = applyAltTextHook(annotation, (target, text) => {
    calls.push([target.id, text]);
    return text;
  });
  assert.equal(alt, '示例图片');
  assert.deepEqual(calls, [[annotation.id, '示例图片']]);
  assert.equal(MAX_IMAGE_DIMENSION > 0, true);
});

const PAGE = { width: 595, height: 842 };
const SCALE = 1.25;

function makeLayer(rotation = 0) {
  const w = PAGE.width;
  const h = PAGE.height;
  const r = ((rotation % 360) + 360) % 360;
  const toCss = (x, y) => {
    if (r === 90) return [y * SCALE, x * SCALE];
    if (r === 180) return [(w - x) * SCALE, y * SCALE];
    if (r === 270) return [(h - y) * SCALE, (w - x) * SCALE];
    return [x * SCALE, (h - y) * SCALE];
  };
  const cssToPdfPoint = (cssX, cssY) => {
    const x = cssX / SCALE;
    const y = cssY / SCALE;
    if (r === 90) return [y, x];
    if (r === 180) return [w - x, y];
    if (r === 270) return [w - y, h - x];
    return [x, h - y];
  };
  return { toCss, cssToPdfPoint, viewport: { scale: SCALE, rotation: r } };
}

function approx(actual, expected, epsilon = 1e-6) {
  assert.ok(Math.abs(actual - expected) <= epsilon, `${actual} ≈ ${expected}`);
}

test('geometry: 图片 CSS 框与 PDF rect/rotation 在页面旋转 0/90/180/270 下往返一致', () => {
  const base = makeAnnotation({ rotation: 24, rect: { x: 80, y: 140, width: 220, height: 120 } });
  for (const rotation of [0, 90, 180, 270]) {
    const layer = makeLayer(rotation);
    const frame = imageAnnotationCssFrame(base, layer);
    assert.ok(frame.width > 0 && frame.height > 0);
    const back = imageFrameToPdf(frame, layer);
    approx(back.rect.x, base.rect.x, 1e-4);
    approx(back.rect.y, base.rect.y, 1e-4);
    approx(back.rect.width, base.rect.width, 1e-4);
    approx(back.rect.height, base.rect.height, 1e-4);
    // 角度按页面旋转抵消后应还原用户角度（允许 ±180 等价）
    let diff = back.rotation - base.rotation;
    while (diff > 180) diff -= 360;
    while (diff < -180) diff += 360;
    approx(diff, 0, 1e-4);
  }
});

test('geometry: 旋转图片的点击/框选命中与镜像翻转无关', () => {
  const image = makeAnnotation({ rotation: 35, rect: { x: 100, y: 220, width: 240, height: 140 } });
  const layer = makeLayer(0);
  const frame = imageAnnotationCssFrame(image, layer);
  assert.equal(imageAnnotationContainsPoint(image, layer, frame.cx, frame.cy), true);
  const outside = imageFrameToPdf(
    { ...frame, cx: frame.cx + frame.width * 2, cy: frame.cy + frame.height * 2 },
    layer
  );
  assert.equal(imageAnnotationContainsPoint(image, layer, outside.rect.x, outside.rect.y), false);
  // 一个包住整张图片的选择框必须命中
  const huge = { x: 0, y: 0, width: 5000, height: 5000 };
  assert.equal(imageFrameHitsRect(frame, huge), true);
  // 位于图片内部的空选择框也应命中
  const tiny = { x: frame.cx - 2, y: frame.cy - 2, width: 4, height: 4 };
  assert.equal(imageFrameHitsRect(frame, tiny), true);
});
