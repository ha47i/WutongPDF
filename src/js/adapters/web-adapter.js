/**
 * web-adapter.js —— 浏览器环境实现。
 *
 * 这里是整个项目里唯一允许出现 Blob / <a download> / showSaveFilePicker 的地方。
 * 对外保持与 tauri-adapter 完全相同的接口，platform.js 只按环境二选一。
 */

/** 用一次性的隐藏 input 打开系统文件选择器，返回 File（取消时返回 null）。 */
function pickFileFromInput({ accept = 'application/pdf,.pdf' } = {}) {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.style.display = 'none';
    document.body.appendChild(input);

    let settled = false;
    let focusTimer = 0;

    const cleanup = () => {
      settled = true;
      window.clearTimeout(focusTimer);
      window.removeEventListener('focus', onWindowFocus);
      input.remove();
    };
    const finish = (file) => {
      if (settled) return;
      cleanup();
      resolve(file || null);
    };

    // 用户取消时不会触发 change：窗口重新获得焦点后稍等一下再判定取消。
    const onWindowFocus = () => {
      window.clearTimeout(focusTimer);
      focusTimer = window.setTimeout(() => {
        if (!input.files?.length) finish(null);
      }, 400);
    };

    input.addEventListener('change', () => finish(input.files?.[0] || null));
    // Chrome 113+ 支持 input 的 cancel 事件，能更准确地识别取消
    input.addEventListener('cancel', () => finish(null));
    window.addEventListener('focus', onWindowFocus);

    input.click();
  });
}

/** Blob + <a download>：Web 端原有的下载逻辑，行为保持不变。 */
function downloadBlob(bytes, filename) {
  const blob = new Blob([bytes], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Safari 需要等下载真正开始后再释放
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function toUint8Array(source) {
  if (source instanceof Uint8Array) return source;
  if (source instanceof ArrayBuffer) return new Uint8Array(source);
  if (ArrayBuffer.isView(source)) {
    return new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
  }
  return new Uint8Array(source);
}

export function createWebAdapter() {
  return {
    kind: 'web',

    /**
     * 打开 PDF。Web 端没有真实路径，path 恒为 null。
     * @returns {Promise<{path: null, name: string, arrayBuffer: ArrayBuffer}|null>}
     */
    async openPdfFromDialog() {
      const file = await pickFileFromInput();
      if (!file) return null;
      return {
        path: null,
        name: file.name || '文档.pdf',
        arrayBuffer: await file.arrayBuffer(),
      };
    },

    /** Web 端没有可由操作系统直接打开的路径。 */
    async openPdfFromPath() {
      return null;
    },

    /**
     * 保存 PDF。
     * - saveAs=true：优先使用 File System Access API（与原“另存为”一致），
     *   不支持时回退下载；
     * - saveAs=false：保持原有“导出/下载”行为。
     * @returns {Promise<{canceled: boolean, path: null, name?: string, method: string}>}
     */
    async savePdf(source, _currentFilePath, saveAs, options = {}) {
      const bytes = toUint8Array(source);
      const filename = options.suggestedName || '文档.pdf';

      if (saveAs && typeof window.showSaveFilePicker === 'function') {
        try {
          const handle = await window.showSaveFilePicker({
            suggestedName: filename,
            types: [{ description: 'PDF 文档', accept: { 'application/pdf': ['.pdf'] } }],
          });
          const writable = await handle.createWritable();
          await writable.write(bytes);
          await writable.close();
          return {
            canceled: false,
            path: null,
            name: handle.name || filename,
            method: 'file-picker',
          };
        } catch (error) {
          if (error?.name === 'AbortError') {
            return { canceled: true, path: null, method: 'canceled' };
          }
          throw error;
        }
      }

      downloadBlob(bytes, filename);
      return { canceled: false, path: null, name: filename, method: 'download' };
    },

    /** Web 端没有来自操作系统的“打开文件”事件。 */
    async onFileOpenFromOS() {
      return () => {};
    },

    /** Web 端没有冷启动文件。 */
    async getInitialFileFromOS() {
      return null;
    },

    /** Web 端由 main.js 现有的 HTML5 drag & drop 处理。 */
    async onFileDrop() {
      return () => {};
    },

    /** Web 端没有原生窗口关闭事件。 */
    async onCloseRequested() {
      return () => {};
    },

    /** 尝试关闭浏览器标签页（通常会被浏览器拦截，仅作兼容）。 */
    async closeWindow() {
      try {
        window.close();
        return true;
      } catch {
        return false;
      }
    },

    /** 新开一个浏览器标签页；当前页面的未保存文档保持不动。 */
    async newWindow() {
      const opened = window.open(window.location.href, '_blank');
      if (opened) opened.opener = null;
      return !!opened;
    },

    async openExternalUrl(url) {
      const safe = String(url || '').trim();
      if (!/^https?:\/\//i.test(safe)) return false;
      try {
        const opened = window.open(safe, '_blank', 'noopener,noreferrer');
        if (opened) opened.opener = null;
        return !!opened;
      } catch {
        return false;
      }
    },

    isFullscreen() {
      return !!document.fullscreenElement;
    },

    async setFullscreen(value) {
      try {
        if (value) {
          if (!document.fullscreenElement) await document.documentElement.requestFullscreen();
        } else if (document.fullscreenElement) {
          await document.exitFullscreen();
        }
        return true;
      } catch (error) {
        console.warn('[web] 切换全屏失败', error);
        return false;
      }
    },

    focusWindow() {
      try { window.focus(); } catch { /* ignore */ }
      return true;
    },

    setWindowTitle(title) {
      document.title = title;
    },
  };
}
