/**
 * tauri-adapter.js —— Tauri 桌面环境实现。
 *
 * 这里集中所有 __TAURI__ 相关代码：
 *   - 文件读写走 @tauri-apps/plugin-fs（全局 API 等价于 npm 包的 readFile/writeFile）；
 *   - 打开/另存为走 @tauri-apps/plugin-dialog；
 *   - macOS 的外部打开走 Rust 端 emit 的 "open-pdf" 事件；Windows/Linux 每次启动是独立进程；
 *   - 冷启动路径由 Rust command "get_initial_pdf_path" 返回。
 *
 * 说明：项目没有打包器（frontendDist 直接指向 src），所以不能 `import '@tauri-apps/plugin-fs'`。
 * tauri.conf.json 已开启 withGlobalTauri，官方插件的 api-iife.js 会把 API 注入
 * window.__TAURI__.fs / window.__TAURI__.dialog / window.__TAURI__.event。
 * 这些函数与 npm 包同名同参数，只是取用方式不同。
 */

const OPEN_PDF_EVENT = 'open-pdf';
const OPEN_PDF_COMMAND = 'get_initial_pdf_path';
const FRONTEND_READY_COMMAND = 'frontend_ready';
const ALLOW_PATH_COMMAND = 'allow_pdf_path';
const NEW_WINDOW_COMMAND = 'open_new_window';
const OPEN_EXTERNAL_COMMAND = 'open_external_url';

function tauriApi() {
  const api = typeof window !== 'undefined' ? window.__TAURI__ : null;
  if (!api) {
    throw new Error('Tauri API 不可用（window.__TAURI__ 不存在）');
  }
  return api;
}

function plugin(name) {
  const api = tauriApi();
  const module = api[name];
  if (!module) {
    throw new Error(`Tauri 插件 ${name} 未注入，请检查 withGlobalTauri 与插件注册顺序`);
  }
  return module;
}

function toUint8Array(source) {
  if (source instanceof Uint8Array) return source;
  if (source instanceof ArrayBuffer) return new Uint8Array(source);
  if (ArrayBuffer.isView(source)) {
    return new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
  }
  return new Uint8Array(source);
}

/**
 * Uint8Array → ArrayBuffer。
 * 必须按 byteOffset/byteLength 精确切片：IPC 返回的可能是大 buffer 上的视图，
 * 直接 .buffer 会把无关字节一起交给 PDF.js。
 */
function toArrayBuffer(source) {
  const view = toUint8Array(source);
  return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength);
}

function getBaseName(path) {
  if (!path) return '';
  const normalized = String(path).replace(/\\/g, '/');
  return normalized.slice(normalized.lastIndexOf('/') + 1) || String(path);
}

/** 保存对话框里用户可能漏写扩展名，甚至写成 .txt；统一纠正为 .pdf */
function ensurePdfExtension(path) {
  const value = String(path);
  if (/\.pdf$/i.test(value)) return value;
  const normalized = value.replace(/\\/g, '/');
  const slash = normalized.lastIndexOf('/');
  const base = normalized.slice(slash + 1);
  if (base.includes('.')) {
    return `${value.slice(0, value.length - (base.length - base.lastIndexOf('.')))}.pdf`;
  }
  return `${value}.pdf`;
}

/**
 * 确保路径在 fs 插件作用域内。
 * dialog 选中的路径会自动授权；来自 argv / macOS open 事件 / 拖拽的路径没有授权，
 * 因此统一通过 Rust command 调用 fs_scope().allow_file() 精确放行。
 */
async function allowPath(path) {
  try {
    const resolved = await tauriApi().core.invoke(ALLOW_PATH_COMMAND, { path });
    return typeof resolved === 'string' && resolved ? resolved : path;
  } catch (error) {
    console.warn('[tauri] 路径加入文件作用域失败，将尝试直接访问', path, error);
    return path;
  }
}

/** 读取磁盘上的 PDF，返回统一的文件对象。 */
async function readPdfFile(path) {
  const fs = plugin('fs');
  const resolved = await allowPath(path);
  const bytes = await fs.readFile(resolved);
  return {
    path: resolved,
    name: getBaseName(resolved) || '文档.pdf',
    arrayBuffer: toArrayBuffer(bytes),
  };
}

/** 统一把“打开/读取失败”交给调用方，避免事件回调里出现未捕获的 Promise。 */
function deliver(callback, promise) {
  promise.then(
    (file) => {
      try {
        callback(file);
      } catch (error) {
        console.error('[tauri] open-pdf 回调失败', error);
      }
    },
    (error) => {
      try {
        callback(null, error);
      } catch (callbackError) {
        console.error('[tauri] open-pdf 错误回调失败', callbackError);
      }
    }
  );
}

export function createTauriAdapter() {
  return {
    kind: 'tauri',

    async openPdfFromDialog() {
      const dialog = plugin('dialog');
      const selected = await dialog.open({
        title: '打开 PDF',
        multiple: false,
        directory: false,
        filters: [{ name: 'PDF 文档', extensions: ['pdf'] }],
      });
      if (!selected) return null;
      const path = typeof selected === 'string' ? selected : selected?.path;
      if (!path) return null;
      return readPdfFile(path);
    },

    async openPdfFromPath(path) {
      if (!path) return null;
      return readPdfFile(path);
    },

    /**
     * 保存 PDF。
     * - currentFilePath 存在且 saveAs=false → 直接覆盖，不弹窗；
     * - 否则弹出系统保存对话框，成功后返回新路径供调用方更新 currentFilePath。
     * @returns {Promise<{canceled: boolean, path: string|null, method: string}>}
     */
    async savePdf(source, currentFilePath, saveAs, options = {}) {
      const fs = plugin('fs');
      const dialog = plugin('dialog');
      const bytes = toUint8Array(source);
      if (!bytes.byteLength) throw new Error('没有可保存的 PDF 数据');

      const suggestedName = ensurePdfExtension(
        options.suggestedName || getBaseName(currentFilePath) || '文档.pdf'
      );

      let target = !saveAs && currentFilePath ? currentFilePath : null;
      let method = target ? 'overwrite' : 'save-as';

      if (!target) {
        const picked = await dialog.save({
          title: saveAs ? '另存为 PDF' : '保存 PDF',
          defaultPath: options.defaultPath || currentFilePath || suggestedName,
          filters: [{ name: 'PDF 文档', extensions: ['pdf'] }],
        });
        if (!picked) return { canceled: true, path: null, method: 'canceled' };
        target = typeof picked === 'string' ? picked : picked?.path;
        if (!target) return { canceled: true, path: null, method: 'canceled' };
        target = ensurePdfExtension(target);
        method = 'save-as';
      }

      const resolved = await allowPath(target);
      await fs.writeFile(resolved, bytes);
      return { canceled: false, path: resolved, method };
    },

    /**
     * 注册 macOS 外部打开回调。
     * 必须先 listen 再调用 frontend_ready：Rust 端在前端未就绪时会把路径放进 pending 队列，
     * frontend_ready 返回时一次性冲刷，避免“窗口还没准备好导致事件丢失”。
     * @param {(file: object|null, error?: Error) => void} callback
     * @returns {Promise<() => void>} 取消监听的函数
     */
    async onFileOpenFromOS(callback) {
      const api = tauriApi();
      const event = plugin('event');

      const unlisten = await event.listen(OPEN_PDF_EVENT, (eventPayload) => {
        const payload = eventPayload?.payload;
        const path = typeof payload === 'string' ? payload : payload?.path;
        if (!path) return;
        deliver(callback, readPdfFile(path));
      });

      try {
        const pending = await api.core.invoke(FRONTEND_READY_COMMAND);
        for (const path of Array.isArray(pending) ? pending : []) {
          deliver(callback, readPdfFile(path));
        }
      } catch (error) {
        console.warn('[tauri] frontend_ready 调用失败，外部打开文件可能无法恢复', error);
      }

      return () => {
        try {
          unlisten();
        } catch (error) {
          console.warn('[tauri] 取消 open-pdf 监听失败', error);
        }
      };
    },

    /** 冷启动：Rust 端在应用启动参数里解析出的 .pdf 路径。 */
    async getInitialFileFromOS() {
      try {
        const path = await tauriApi().core.invoke(OPEN_PDF_COMMAND);
        return typeof path === 'string' && path ? path : null;
      } catch (error) {
        console.warn('[tauri] 读取冷启动文件失败', error);
        return null;
      }
    },

    /**
     * 拖拽文件到窗口。
     * Tauri 默认拦截 WebView 的原生拖放并发出 drag-drop 事件，所以这里补一条路径通道，
     * 拖入后依然保留 currentFilePath，可以直接覆盖保存。
     */
    async onFileDrop(callback) {
      try {
        const api = tauriApi();
        const current =
          api.webviewWindow?.getCurrentWebviewWindow?.() || api.webview?.getCurrentWebview?.();
        if (!current?.onDragDropEvent) return () => {};

        const unlisten = await current.onDragDropEvent((event) => {
          if (event?.payload?.type !== 'drop') return;
          const paths = event.payload.paths || [];
          const pdfPaths = paths.filter((path) => /\.pdf$/i.test(String(path)));
          for (const path of pdfPaths) {
            deliver(callback, readPdfFile(path));
          }
        });
        return () => {
          try {
            unlisten();
          } catch (error) {
            console.warn('[tauri] 取消 drag-drop 监听失败', error);
          }
        };
      } catch (error) {
        console.warn('[tauri] 注册拖拽事件失败', error);
        return () => {};
      }
    },

    setWindowTitle(title) {
      document.title = title;
      try {
        const current = tauriApi().window?.getCurrentWindow?.();
        const pending = current?.setTitle?.(title);
        // setTitle 失败（例如权限缺失）不能变成未处理的 Promise rejection
        if (pending && typeof pending.catch === 'function') {
          pending.catch((error) => console.warn('[tauri] 设置原生窗口标题失败', error));
        }
      } catch (error) {
        console.warn('[tauri] 设置窗口标题失败', error);
      }
    },

    /** 拦截原生关闭；callback 返回 false 时阻止关闭（用于弹三选一）。 */
    async onCloseRequested(shouldClose) {
      try {
        const current = tauriApi().window?.getCurrentWindow?.();
        if (!current?.onCloseRequested) return () => {};
        const unlisten = await current.onCloseRequested(async (event) => {
          let allow = false;
          try {
            allow = (await shouldClose()) !== false;
          } catch (error) {
            console.warn('[tauri] 关闭确认回调失败，保持窗口打开', error);
            allow = false;
          }
          if (!allow) event.preventDefault();
        });
        return () => {
          try {
            unlisten();
          } catch (error) {
            console.warn('[tauri] 取消关闭监听失败', error);
          }
        };
      } catch (error) {
        console.warn('[tauri] 注册关闭事件失败', error);
        return () => {};
      }
    },

    /** 关闭当前窗口（用于“舍弃”或“保存并关闭”）。 */
    async closeWindow() {
      try {
        const current = tauriApi().window?.getCurrentWindow?.();
        if (!current?.destroy) return false;
        await current.destroy();
        return true;
      } catch (error) {
        console.warn('[tauri] 关闭窗口失败', error);
        return false;
      }
    },

    /** 新开一个独立的 Tauri 应用进程/窗口；当前窗口的未保存文档保持不动。 */
    async newWindow() {
      try {
        await tauriApi().core.invoke(NEW_WINDOW_COMMAND);
        return true;
      } catch (error) {
        console.warn('[tauri] 打开新窗口失败', error);
        return false;
      }
    },

    async openExternalUrl(url) {
      const safe = String(url || '').trim();
      if (!/^https?:\/\//i.test(safe)) return false;
      try {
        await tauriApi().core.invoke(OPEN_EXTERNAL_COMMAND, { url: safe });
        return true;
      } catch (error) {
        console.warn('[tauri] 打开外部网页失败', error);
        return false;
      }
    },

    async isFullscreen() {
      try {
        const current = tauriApi().window?.getCurrentWindow?.();
        return !!(await current?.isFullscreen?.());
      } catch (error) {
        console.warn('[tauri] 读取全屏状态失败', error);
        return false;
      }
    },

    async setFullscreen(value) {
      try {
        const current = tauriApi().window?.getCurrentWindow?.();
        await current?.setFullscreen?.(!!value);
        return true;
      } catch (error) {
        console.warn('[tauri] 切换全屏失败', error);
        return false;
      }
    },

    async focusWindow() {
      try {
        const current = tauriApi().window?.getCurrentWindow?.();
        await current?.unminimize?.();
        await current?.show?.();
        await current?.setFocus?.();
        return true;
      } catch (error) {
        console.warn('[tauri] 聚焦窗口失败', error);
        return false;
      }
    },
  };
}
