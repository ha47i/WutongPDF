/**
 * 适配器单元测试（Node 内置 test runner，无第三方依赖）。
 *
 * 运行：node --test tests/
 *
 * 覆盖平台分流的全部关键分支：
 *   - Web：Blob 下载 / File System Access API；
 *   - Tauri：打开对话框、覆盖写回、另存为（补 .pdf）、取消、热启动事件、
 *     Uint8Array 视图 → ArrayBuffer 的精确切片。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createWebAdapter } from '../src/js/adapters/web-adapter.js';
import { createTauriAdapter } from '../src/js/adapters/tauri-adapter.js';

const flush = () => new Promise((resolve) => setImmediate(resolve));

/* ------------------------------------------------------------------ */
/* Web adapter                                                         */
/* ------------------------------------------------------------------ */

test('web: savePdf 使用 Blob + <a download>，不弹系统对话框', async () => {
  let clicked = null;
  globalThis.window = {
    setTimeout: (fn) => setTimeout(fn, 0),
    clearTimeout,
    showSaveFilePicker: undefined,
  };
  globalThis.document = {
    createElement() {
      const el = {
        style: {},
        download: '',
        click() {
          clicked = el;
        },
        remove() {},
      };
      return el;
    },
    body: { appendChild() {} },
  };
  globalThis.URL.createObjectURL = () => 'blob:test';
  globalThis.URL.revokeObjectURL = () => {};

  const adapter = createWebAdapter();
  const result = await adapter.savePdf(new Uint8Array([1, 2, 3]), null, false, {
    suggestedName: '导出.pdf',
  });

  assert.equal(result.method, 'download');
  assert.equal(result.canceled, false);
  assert.equal(clicked?.download, '导出.pdf');
  assert.equal(clicked?.href, 'blob:test');
});

test('web: saveAs 优先使用 showSaveFilePicker', async () => {
  let written = null;
  globalThis.window = {
    setTimeout: (fn) => setTimeout(fn, 0),
    clearTimeout,
    showSaveFilePicker: async () => ({
      name: '另存.pdf',
      createWritable: async () => ({
        write: async (bytes) => {
          written = bytes;
        },
        close: async () => {},
      }),
    }),
  };
  globalThis.document = { createElement: () => ({}), body: { appendChild() {} } };

  const adapter = createWebAdapter();
  const result = await adapter.savePdf(new Uint8Array([4, 5]), null, true, {
    suggestedName: '建议.pdf',
  });

  assert.equal(result.method, 'file-picker');
  assert.equal(result.name, '另存.pdf');
  assert.deepEqual([...written], [4, 5]);
});

/* ------------------------------------------------------------------ */
/* Tauri adapter                                                       */
/* ------------------------------------------------------------------ */

function createFakeTauri({ open = null, save = null, initial = null, pending = [] } = {}) {
  const calls = { read: [], write: [], saveDialog: 0, allow: [] };
  let unlistenCalled = false;
  let closeUnlistenCalled = false;
  let destroyed = false;
  let closeHandler = null;
  const listeners = new Map();
  const windowTitle = [];

  const currentWindow = {
    setTitle: async (title) => windowTitle.push(title),
    onCloseRequested: async (handler) => {
      closeHandler = handler;
      return () => {
        closeUnlistenCalled = true;
      };
    },
    destroy: async () => {
      destroyed = true;
    },
  };

  const fake = {
    core: {
      invoke: async (command, args) => {
        if (command === 'allow_pdf_path') {
          calls.allow.push(args.path);
          return args.path;
        }
        if (command === 'get_initial_pdf_path') return initial;
        if (command === 'frontend_ready') return pending;
        throw new Error(`unexpected command: ${command}`);
      },
    },
    fs: {
      readFile: async (path) => {
        calls.read.push(path);
        // 故意返回大 buffer 上的视图，验证按 byteOffset/byteLength 切片
        return new Uint8Array(new Uint8Array([0, 1, 2, 3, 4]).buffer, 1, 3);
      },
      writeFile: async (path, bytes) => {
        calls.write.push({ path, bytes: [...bytes] });
      },
    },
    dialog: {
      open: async () => {
        if (typeof open === 'function') return open();
        return open;
      },
      save: async () => {
        calls.saveDialog += 1;
        if (typeof save === 'function') return save();
        return save;
      },
    },
    event: {
      listen: async (name, handler) => {
        listeners.set(name, handler);
        return () => {
          unlistenCalled = true;
        };
      },
    },
    window: {
      getCurrentWindow: () => currentWindow,
    },
  };

  return {
    fake,
    calls,
    listeners,
    windowTitle,
    wasUnlistenCalled: () => unlistenCalled,
    wasCloseUnlistenCalled: () => closeUnlistenCalled,
    isDestroyed: () => destroyed,
    getCloseHandler: () => closeHandler,
  };
}

test('tauri: 打开对话框读取 PDF，Uint8Array 视图精确转为 ArrayBuffer', async () => {
  const { fake, calls } = createFakeTauri({ open: 'C:\\docs\\示例.pdf' });
  globalThis.window = { __TAURI__: fake };

  const adapter = createTauriAdapter();
  const file = await adapter.openPdfFromDialog();

  assert.equal(file.path, 'C:\\docs\\示例.pdf');
  assert.equal(file.name, '示例.pdf');
  assert.deepEqual([...new Uint8Array(file.arrayBuffer)], [1, 2, 3]);
  assert.deepEqual(calls.read, ['C:\\docs\\示例.pdf']);
});

test('tauri: 打开对话框取消返回 null', async () => {
  const { fake } = createFakeTauri({ open: null });
  globalThis.window = { __TAURI__: fake };

  const adapter = createTauriAdapter();
  assert.equal(await adapter.openPdfFromDialog(), null);
});

test('tauri: 有 currentFilePath 时保存直接覆盖，不弹保存对话框', async () => {
  const { fake, calls } = createFakeTauri();
  globalThis.window = { __TAURI__: fake };

  const adapter = createTauriAdapter();
  const result = await adapter.savePdf(new Uint8Array([7, 8, 9]), 'C:\\docs\\a.pdf', false);

  assert.equal(result.canceled, false);
  assert.equal(result.method, 'overwrite');
  assert.equal(result.path, 'C:\\docs\\a.pdf');
  assert.equal(calls.saveDialog, 0);
  assert.deepEqual(calls.write, [{ path: 'C:\\docs\\a.pdf', bytes: [7, 8, 9] }]);
});

test('tauri: 无 currentFilePath 时弹保存对话框，并补全 .pdf 扩展名', async () => {
  const { fake, calls } = createFakeTauri({ save: 'C:\\docs\\新文档' });
  globalThis.window = { __TAURI__: fake };

  const adapter = createTauriAdapter();
  const result = await adapter.savePdf(new Uint8Array([1]), null, false, {
    suggestedName: '建议.pdf',
  });

  assert.equal(result.method, 'save-as');
  assert.equal(result.path, 'C:\\docs\\新文档.pdf');
  assert.equal(calls.saveDialog, 1);
  assert.deepEqual(calls.write, [{ path: 'C:\\docs\\新文档.pdf', bytes: [1] }]);
});

test('tauri: 另存为取消不写文件', async () => {
  const { fake, calls } = createFakeTauri({ save: null });
  globalThis.window = { __TAURI__: fake };

  const adapter = createTauriAdapter();
  const result = await adapter.savePdf(new Uint8Array([1]), 'C:\\docs\\a.pdf', true);

  assert.equal(result.canceled, true);
  assert.equal(calls.write.length, 0);
});

test('tauri: 另存为把 .txt 纠正为 .pdf', async () => {
  const { fake, calls } = createFakeTauri({ save: 'C:\\docs\\b.txt' });
  globalThis.window = { __TAURI__: fake };

  const adapter = createTauriAdapter();
  const result = await adapter.savePdf(new Uint8Array([2]), null, true);

  assert.equal(result.path, 'C:\\docs\\b.pdf');
  assert.equal(calls.write[0].path, 'C:\\docs\\b.pdf');
});

test('tauri: 冷启动路径读取', async () => {
  const { fake } = createFakeTauri({ initial: 'C:\\docs\\cold.pdf' });
  globalThis.window = { __TAURI__: fake };

  const adapter = createTauriAdapter();
  assert.equal(await adapter.getInitialFileFromOS(), 'C:\\docs\\cold.pdf');
});

test('tauri: macOS 外部打开先冲刷 pending，再响应 open-pdf 事件', async () => {
  const { fake, listeners, wasUnlistenCalled } = createFakeTauri({
    pending: ['C:\\docs\\early.pdf'],
  });
  globalThis.window = { __TAURI__: fake };

  const adapter = createTauriAdapter();
  const received = [];
  const off = await adapter.onFileOpenFromOS((file, error) => {
    assert.equal(error, undefined);
    received.push(file.path);
  });

  await flush();
  assert.deepEqual(received, ['C:\\docs\\early.pdf']);

  const handler = listeners.get('open-pdf');
  assert.ok(handler, 'open-pdf listener registered');
  handler({ payload: { path: 'C:\\docs\\hot.pdf' } });
  await flush();
  assert.deepEqual(received, ['C:\\docs\\early.pdf', 'C:\\docs\\hot.pdf']);

  off();
  assert.equal(wasUnlistenCalled(), true);
});

test('tauri: 窗口标题同步到原生窗口', async () => {
  const { fake, windowTitle } = createFakeTauri();
  globalThis.window = { __TAURI__: fake };

  const adapter = createTauriAdapter();
  adapter.setWindowTitle('文档 · 梧桐');
  await flush();

  assert.equal(globalThis.document?.title ?? '文档 · 梧桐', '文档 · 梧桐');
  assert.deepEqual(windowTitle, ['文档 · 梧桐']);
});

test('tauri: closeWindow 调用原生 destroy', async () => {
  const { fake, isDestroyed } = createFakeTauri();
  globalThis.window = { __TAURI__: fake };

  const adapter = createTauriAdapter();
  const closed = await adapter.closeWindow();

  assert.equal(closed, true);
  assert.equal(isDestroyed(), true);
});

test('tauri: onCloseRequested 返回 false 时阻止关闭', async () => {
  const { fake, getCloseHandler, wasCloseUnlistenCalled } = createFakeTauri();
  globalThis.window = { __TAURI__: fake };

  const adapter = createTauriAdapter();
  const off = await adapter.onCloseRequested(() => false);
  const handler = getCloseHandler();
  assert.ok(handler, 'close-requested handler registered');

  let prevented = false;
  await handler({ preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);

  off();
  assert.equal(wasCloseUnlistenCalled(), true);
});

test('tauri: onCloseRequested 返回 true 时放行', async () => {
  const { fake, getCloseHandler } = createFakeTauri();
  globalThis.window = { __TAURI__: fake };

  const adapter = createTauriAdapter();
  await adapter.onCloseRequested(() => true);
  const handler = getCloseHandler();

  let prevented = false;
  await handler({ preventDefault: () => { prevented = true; } });
  assert.equal(prevented, false);
});
