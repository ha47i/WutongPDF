import { installLegacyBridge } from './ui/legacy-bridge.js';

// Web 端首屏加载层只属于 Web；Tauri 端无论检测时序如何都直接移除，保证原启动体验。
const isTauri =
  !!(window.__TAURI__ || window.__TAURI_INTERNALS__) ||
  location.protocol === 'tauri:' ||
  /(^|\.)tauri\.localhost$/i.test(location.hostname);
if (isTauri) document.getElementById('web-loading')?.remove();

// 兼容桥必须先于 main.js 安装（main 初始化时会查询这些节点）
installLegacyBridge();

const { pdfApp } = await import('./main.js');
const { initUiBindings } = await import('./ui/ui-bindings.js');
initUiBindings(pdfApp);
