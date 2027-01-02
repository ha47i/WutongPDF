import test from 'node:test';
import assert from 'node:assert/strict';

import {
  appendPathPoint,
  normalizeRect,
  pointInPolygon,
  polygonBounds,
  strokeHitsPolygon,
  strokeHitsRect,
} from '../src/js/core/annotate-selection-geometry.js';
import {
  AddStrokesCommand,
  ModifyStrokesCommand,
  MoveAnnotationsCommand,
} from '../src/js/core/annotate-history.js';
import {
  captureStrokeSnapshot,
  applyStrokeSnapshot,
  scaledStrokeWidth,
} from '../src/js/core/annotate-selection.js';
import {
  SELECTION_MODES,
  TOOL_DEFAULTS,
  TOOLS,
  computeStrokeBBox,
  drawInkStroke,
} from '../src/js/core/annotate-tools.js';
import {
  clipPolylineOutsideRect,
  splitStrokeByAreaRects,
  subtractRectsFromPolyline,
} from '../src/js/core/annotate-area-eraser.js';

test('selection tools: 选择模式与矩形/画圈方式已注册', () => {
  assert.ok(TOOLS.includes('select'));
  assert.ok(TOOLS.includes('image'));
  assert.deepEqual(SELECTION_MODES, ['rect', 'lasso']);
  assert.equal(TOOL_DEFAULTS.select.mode, 'rect');
});

test('selection tools: 选择/擦除作用域默认普通笔迹与荧光笔开启、图片关闭', () => {
  for (const tool of ['select', 'eraser']) {
    assert.deepEqual(TOOL_DEFAULTS[tool].scope, {
      pen: true,
      highlighter: true,
      image: false,
    });
  }
});

test('geometry: normalizeRect 支持反向拖拽并始终返回正向矩形', () => {
  assert.deepEqual(normalizeRect(20, 30, 5, 10), { x: 5, y: 10, width: 15, height: 20 });
});

test('geometry: 矩形选区只用候选笔画即可检出穿过区域的线段', () => {
  const rect = { x: 0, y: 0, width: 20, height: 20 };
  assert.equal(strokeHitsRect([{ x: -10, y: 10 }, { x: 40, y: 10 }], rect), true);
  assert.equal(strokeHitsRect([{ x: 5, y: 5 }, { x: 10, y: 10 }], rect), true);
  assert.equal(strokeHitsRect([{ x: 30, y: 30 }, { x: 40, y: 40 }], rect), false);
  assert.equal(strokeHitsRect([{ x: 10, y: 10 }], rect), true);
  assert.equal(strokeHitsRect([{ x: 21, y: 10 }], rect), false);
});

test('geometry: 画圈选择命中圈内点与穿越圈边的笔画，不误选圈外笔画', () => {
  const polygon = [
    { x: 0, y: 0 },
    { x: 40, y: 0 },
    { x: 40, y: 40 },
    { x: 0, y: 40 },
  ];
  assert.equal(pointInPolygon(20, 20, polygon), true);
  assert.equal(pointInPolygon(60, 20, polygon), false);
  assert.equal(strokeHitsPolygon([{ x: 20, y: 10 }, { x: 20, y: 30 }], polygon), true);
  assert.equal(strokeHitsPolygon([{ x: -20, y: 20 }, { x: 60, y: 20 }], polygon), true);
  assert.equal(strokeHitsPolygon([{ x: 50, y: 50 }, { x: 60, y: 60 }], polygon), false);
  assert.deepEqual(polygonBounds(polygon), { x: 0, y: 0, width: 40, height: 40 });
});

test('geometry: 画圈路径点会过滤过密采样', () => {
  const points = [];
  assert.equal(appendPathPoint(points, 0, 0, 2), true);
  assert.equal(appendPathPoint(points, 1, 0, 2), false);
  assert.equal(appendPathPoint(points, 3, 0, 2), true);
  assert.equal(points.length, 2);
});

test('snapshot: 变换快照应用后包围盒缓存同步失效', () => {
  const stroke = {
    id: 's1',
    tool: 'pen',
    style: 'solid',
    mode: 'free',
    isArrow: false,
    width: 2,
    color: '#111111',
    opacity: 1,
    points: [
      { x: 10, y: 10 },
      { x: 20, y: 20 },
    ],
  };
  const before = computeStrokeBBox(stroke);
  const snapshot = captureStrokeSnapshot(stroke);
  assert.notEqual(before.minX, computeStrokeBBox({ ...stroke, points: [{ x: 100, y: 100 }, { x: 110, y: 110 }] }).minX);
  applyStrokeSnapshot(stroke, { ...snapshot, points: snapshot.points.map((p) => ({ x: p.x + 50, y: p.y })) });
  const after = computeStrokeBBox(stroke);
  assert.equal(Math.round(after.minX - before.minX), 50);
  assert.equal(stroke.points[0].x, 60);
});

test('history: ModifyStrokesCommand 往返修改字段与点集', () => {
  const stroke = {
    id: 's1',
    color: '#111111',
    width: 2,
    opacity: 1,
    style: 'solid',
    points: [{ x: 0, y: 0 }, { x: 10, y: 10 }],
  };
  const before = captureStrokeSnapshot(stroke);
  const after = { ...before, color: '#2563eb', width: 5, points: [{ x: 20, y: 20 }, { x: 30, y: 30 }] };
  const commands = [];
  const annotator = {
    applyStrokeSnapshots(_pageIndex, changes, which) {
      commands.push(which);
      for (const change of changes) applyStrokeSnapshot(change.stroke, change[`${which}`]);
    },
  };
  const command = new ModifyStrokesCommand({ pageIndex: 0, changes: [{ stroke, before, after }] });
  command.do(annotator);
  assert.deepEqual(commands, ['after']);
  assert.equal(stroke.color, '#2563eb');
  assert.equal(stroke.width, 5);
  assert.equal(stroke.points[0].x, 20);
  command.undo(annotator);
  assert.deepEqual(commands, ['after', 'before']);
  assert.equal(stroke.color, '#111111');
  assert.equal(stroke.width, 2);
  assert.equal(stroke.points[0].x, 0);
});

test('history: AddStrokesCommand 批量新增/撤销调用对应原子操作', () => {
  const calls = [];
  const strokes = [{ id: 'a' }, { id: 'b' }];
  const annotator = {
    applyAddStrokes(pageIndex, list) {
      calls.push(['add', pageIndex, list.map((item) => item.id)]);
    },
    applyRemoveStrokes(pageIndex, ids) {
      calls.push(['remove', pageIndex, ids]);
    },
  };
  const command = new AddStrokesCommand({ pageIndex: 2, strokes });
  command.do(annotator);
  command.undo(annotator);
  assert.deepEqual(calls, [
    ['add', 2, ['a', 'b']],
    ['remove', 2, ['a', 'b']],
  ]);
});

test('history: MoveAnnotationsCommand 跨页保留相对层级并精确撤销/重做', () => {
  const pages = {
    0: {
      strokes: [
        { id: 's0', pageIndex: 0, zIndex: 0 },
        { id: 's1', pageIndex: 0, zIndex: 1, tool: 'highlighter' },
      ],
      images: [{ id: 'i0', pageIndex: 0, zIndex: 0.5 }],
    },
    1: {
      strokes: [{ id: 't0', pageIndex: 1, zIndex: 5 }],
      images: [],
    },
  };
  const annotator = {
    strokeZIndex: (stroke) => Number(stroke.zIndex) || 0,
    imageZIndex: (image) => Number(image.zIndex) || 0,
    pageMaxZIndex(pageIndex) {
      const zs = [
        ...pages[pageIndex].strokes.map((item) => Number(item.zIndex) || 0),
        ...pages[pageIndex].images.map((item) => Number(item.zIndex) || 0),
      ];
      return zs.length ? Math.max(...zs) : -Infinity;
    },
    applyRemoveStrokes(pageIndex, ids) {
      const removed = [];
      pages[pageIndex].strokes = pages[pageIndex].strokes.filter((item) => {
        if (!ids.includes(item.id)) return true;
        removed.push(item);
        return false;
      });
      return removed;
    },
    applyRestoreStrokes(pageIndex, entries) {
      for (const entry of [...entries].sort((a, b) => a.index - b.index)) {
        pages[pageIndex].strokes.splice(entry.index, 0, entry.stroke);
      }
    },
    applyAddStrokes(pageIndex, list) {
      pages[pageIndex].strokes.push(...list);
    },
    applyRemoveImages(pageIndex, ids) {
      const removed = [];
      pages[pageIndex].images = pages[pageIndex].images.filter((item) => {
        if (!ids.includes(item.id)) return true;
        removed.push(item);
        return false;
      });
      return removed;
    },
    applyRestoreImages(pageIndex, entries) {
      for (const entry of [...entries].sort((a, b) => a.index - b.index)) {
        pages[pageIndex].images.splice(entry.index, 0, entry.image);
      }
    },
    applyAddImages(pageIndex, list) {
      pages[pageIndex].images.push(...list);
    },
  };
  const [s0, s1] = pages[0].strokes;
  const [i0] = pages[0].images;
  const command = new MoveAnnotationsCommand({
    fromPageIndex: 0,
    toPageIndex: 1,
    strokeEntries: [
      { stroke: s0, index: 0, zIndex: 0 },
      { stroke: s1, index: 1, zIndex: 1 },
    ],
    imageEntries: [{ image: i0, index: 0, zIndex: 0.5 }],
  });

  command.do(annotator);
  assert.equal(pages[0].strokes.length, 0);
  assert.equal(pages[0].images.length, 0);
  assert.equal(pages[1].strokes.length, 3);
  assert.deepEqual(
    pages[1].strokes.map((item) => [item.id, item.zIndex]),
    [['t0', 5], ['s0', 6], ['s1', 8]]
  );
  assert.deepEqual(pages[1].images.map((item) => [item.id, item.zIndex]), [['i0', 7]]);
  assert.equal(i0.pageIndex, 1);

  command.undo(annotator);
  assert.deepEqual(
    pages[0].strokes.map((item) => [item.id, item.zIndex, item.pageIndex]),
    [['s0', 0, 0], ['s1', 1, 0]]
  );
  assert.deepEqual(
    pages[0].images.map((item) => [item.id, item.zIndex, item.pageIndex]),
    [['i0', 0.5, 0]]
  );
  assert.deepEqual(pages[1].strokes.map((item) => [item.id, item.zIndex]), [['t0', 5]]);
  assert.equal(pages[1].images.length, 0);

  command.do(annotator);
  assert.deepEqual(
    pages[1].strokes.map((item) => [item.id, item.zIndex]),
    [['t0', 5], ['s0', 6], ['s1', 8]]
  );
  assert.deepEqual(pages[1].images.map((item) => [item.id, item.zIndex]), [['i0', 7]]);
});

test('render: 普通笔迹与荧光笔分别使用自己的透明度', () => {
  const makeContext = () => {
    const ctx = {
      globalAlpha: 1,
      globalCompositeOperation: 'source-over',
      strokeStyle: '',
      fillStyle: '',
      lineWidth: 1,
      lineJoin: 'miter',
      lineCap: 'butt',
      save() {},
      restore() {},
      setLineDash() {},
      beginPath() {},
      moveTo() {},
      lineTo() {},
      quadraticCurveTo() {},
      stroke() {
        this.strokeAlpha = this.globalAlpha;
        this.strokeComposite = this.globalCompositeOperation;
      },
      arc() {},
      fill() {},
    };
    return ctx;
  };
  const base = {
    tool: 'pen',
    style: 'solid',
    mode: 'free',
    isArrow: false,
    width: 2,
    color: '#111111',
    opacity: 0.35,
    points: [{ x: 0, y: 0 }, { x: 10, y: 0 }],
  };
  const penCtx = makeContext();
  drawInkStroke(penCtx, base, { toCss: (x, y) => [x, y], zoom: 1 });
  assert.equal(penCtx.strokeAlpha, 0.35);
  assert.equal(penCtx.strokeComposite, 'source-over');

  const highlighterCtx = makeContext();
  drawInkStroke(highlighterCtx, { ...base, tool: 'highlighter', opacity: 0.5 }, { toCss: (x, y) => [x, y], zoom: 1 });
  assert.equal(highlighterCtx.strokeAlpha, 0.5);
  assert.equal(highlighterCtx.strokeComposite, 'multiply');
});

test('resize: 线宽按拖拽比例缩放，并吸附到现有粗细滑块的最小分度', () => {
  const limits = { min: 0.5, max: 10, step: 0.5 };
  assert.equal(scaledStrokeWidth(2, 'pen', 1.5, limits), 3);
  assert.equal(scaledStrokeWidth(3.2, 'pen', 1.1, limits), 3.5);
  assert.equal(scaledStrokeWidth(9, 'pen', 2, limits), 10);
  assert.equal(scaledStrokeWidth(1, 'pen', 0.01, limits), 0.5);
  assert.equal(scaledStrokeWidth(2, 'highlighter', 1.25, { min: 1, max: 40, step: 0.5 }), 2.5);
});

test('area eraser: 横穿方形的笔迹被截成两段，未命中的笔迹保持原样', () => {
  const rect = { minX: -1, minY: -1, maxX: 1, maxY: 1 };
  const line = [{ x: -5, y: 0 }, { x: 5, y: 0 }];
  const result = clipPolylineOutsideRect(line, rect);
  assert.equal(result.changed, true);
  assert.equal(result.pieces.length, 2);
  assert.deepEqual(result.pieces[0].points, [{ x: -5, y: 0 }, { x: -1, y: 0 }]);
  assert.deepEqual(result.pieces[1].points, [{ x: 1, y: 0 }, { x: 5, y: 0 }]);
  assert.equal(result.pieces[0].hasStart, true);
  assert.equal(result.pieces[0].hasEnd, false);
  assert.equal(result.pieces[1].hasStart, false);
  assert.equal(result.pieces[1].hasEnd, true);

  const untouched = clipPolylineOutsideRect(
    [{ x: -5, y: 3 }, { x: 5, y: 3 }],
    rect
  );
  assert.equal(untouched.changed, false);
});

test('area eraser: 连续两个方形命中后中间未擦除的段被保留', () => {
  const rects = [
    { minX: -2, minY: -1, maxX: -0.5, maxY: 1 },
    { minX: 0.5, minY: -1, maxX: 2, maxY: 1 },
  ];
  const result = subtractRectsFromPolyline(
    [{ x: -5, y: 0 }, { x: 5, y: 0 }],
    rects
  );
  assert.equal(result.changed, true);
  assert.equal(result.pieces.length, 3);
  assert.deepEqual(result.pieces.map((piece) => piece.points), [
    [{ x: -5, y: 0 }, { x: -2, y: 0 }],
    [{ x: -0.5, y: 0 }, { x: 0.5, y: 0 }],
    [{ x: 2, y: 0 }, { x: 5, y: 0 }],
  ]);
  assert.deepEqual(
    result.pieces.map((piece) => [piece.hasStart, piece.hasEnd]),
    [[true, false], [false, false], [false, true]]
  );
});

test('area eraser: 线宽会扩大中心线的切除范围，箭头只保留在含尾点的段', () => {
  const stroke = {
    width: 10,
    points: [{ x: -5, y: 0 }, { x: 5, y: 0 }],
  };
  const pieces = splitStrokeByAreaRects(stroke, [
    { minX: -1, minY: -1, maxX: 1, maxY: 1 },
  ]);
  assert.equal(pieces.length, 2);
  assert.equal(pieces[0].hasEnd, false);
  assert.equal(pieces[1].hasEnd, true);
  // 10 CSS px 线宽对应 PDF 半线宽 10/(96/72)/2=3.75，切点应略超出方形边界
  assert.ok(pieces[0].points[1].x < -1);
  assert.ok(pieces[1].points[0].x > 1);
  assert.equal(
    splitStrokeByAreaRects(stroke, [{ minX: -1, minY: 6, maxX: 1, maxY: 8 }]),
    null
  );
});
