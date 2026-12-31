/**
 * platform.js —— 平台适配层唯一入口（中间人）。
 *
 * 铁律：
 *   - UI / 业务层只 import 这个文件，永远不直接摸 __TAURI__、Blob、FileReader；
 *   - core/ 里的引擎、画布、坐标、批注算法完全不知道运行在浏览器还是桌面 App；
 *   - 平台差异只在 web-adapter.js / tauri-adapter.js 里。
 *
 * 环境判断在模块加载时完成一次：Tauri 的 withGlobalTauri 会在页面脚本执行前注入
 * window.__TAURI__，所以这里拿到的是稳定结果。
 */

import { createWebAdapter } from './web-adapter.js';
import { createTauriAdapter } from './tauri-adapter.js';

export const isTauri = typeof window !== 'undefined' && !!window.__TAURI__;

const adapter = isTauri ? createTauriAdapter() : createWebAdapter();

/** 跨平台路径取文件名（Windows / POSIX 都支持） */
export function getBaseName(path) {
  if (!path) return '';
  const normalized = String(path).replace(/\\/g, '/');
  return normalized.slice(normalized.lastIndexOf('/') + 1) || String(path);
}

export const platform = {
  kind: adapter.kind,
  isTauri,

  /**
   * 弹出“打开”对话框并读取 PDF。
   * @returns {Promise<{path: string|null, name: string, arrayBuffer: ArrayBuffer}|null>}
   */
  openPdfFromDialog() {
    return adapter.openPdfFromDialog();
  },

  /**
   * 读取指定路径的 PDF（冷启动、macOS open 事件、拖拽都走这里）。
   * @returns {Promise<{path: string|null, name: string, arrayBuffer: ArrayBuffer}|null>}
   */
  openPdfFromPath(path) {
    return adapter.openPdfFromPath(path);
  },

  /**
   * 保存 PDF。调用方只需给出“是否另存为”，具体覆盖/弹窗/下载由适配器决定。
   * @param {ArrayBuffer|Uint8Array} arrayBuffer
   * @param {string|null} currentFilePath
   * @param {boolean} saveAs
   * @param {{suggestedName?: string, defaultPath?: string}} [options]
   * @returns {Promise<{canceled: boolean, path: string|null, name?: string, method: string}>}
   */
  savePdf(arrayBuffer, currentFilePath, saveAs, options) {
    return adapter.savePdf(arrayBuffer, currentFilePath, saveAs, options);
  },

  /**
   * 监听来自操作系统的“打开 PDF”。
   * Windows/Linux 每次双击都是独立进程，不会再走这里；该通道主要给 macOS 的
   * RunEvent::Opened 用。返回取消监听的函数；在 Web 端是空实现。
   * @param {(file: object|null, error?: Error) => void} callback
   */
  onFileOpenFromOS(callback) {
    return adapter.onFileOpenFromOS(callback);
  },

  /** 冷启动传入的 .pdf 路径；没有则返回 null。 */
  getInitialFileFromOS() {
    return adapter.getInitialFileFromOS();
  },

  /** 拖拽 PDF 到窗口（Tauri 原生拖放在 WebView 里会拦掉 HTML5 drop）。 */
  onFileDrop(callback) {
    return adapter.onFileDrop(callback);
  },

  /** 原生窗口关闭拦截；callback 返回 false 时阻止关闭。 */
  onCloseRequested(callback) {
    return adapter.onCloseRequested(callback);
  },

  /** 真正关闭当前窗口（Tauri destroy / Web window.close）。 */
  closeWindow() {
    return adapter.closeWindow();
  },

  /** 打开一个全新的应用窗口/浏览器标签页（不继承当前未保存文档） */
  newWindow() {
    return adapter.newWindow();
  },

  /** 打开外部网页：Web 新标签页，Tauri 调用系统默认浏览器 */
  openExternalUrl(url) {
    return adapter.openExternalUrl(url);
  },

  isFullscreen() {
    return adapter.isFullscreen();
  },

  setFullscreen(value) {
    return adapter.setFullscreen(value);
  },

  focusWindow() {
    return adapter.focusWindow();
  },

  /** 同步 document.title，并在 Tauri 下同步原生窗口标题。 */
  setWindowTitle(title) {
    return adapter.setWindowTitle(title);
  },

  getBaseName,
};

export default platform;
