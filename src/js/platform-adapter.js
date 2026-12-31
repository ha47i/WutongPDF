/**
 * platform-adapter.js —— 兼容入口。
 *
 * 真正的平台适配实现已经按职责拆到 adapters/：
 *   - adapters/platform.js   统一接口 + 环境判断
 *   - adapters/web-adapter.js   Blob 下载 / 文件选择器
 *   - adapters/tauri-adapter.js 原生文件读写 / 对话框 / OS 事件
 *
 * 这个文件只做 re-export，方便按任务书里的旧路径 import；新代码请直接用
 * `import { platform, isTauri } from './adapters/platform.js'`。
 */

export { platform, isTauri, getBaseName } from './adapters/platform.js';
export { default } from './adapters/platform.js';
