# 梧桐 PDF

一个简单的PDF批注软件。

**可在Releases页面下载早期版本体验。**

纯原生 JavaScript（HTML / CSS / ES Modules）+ Tauri v2 的 PDF 批注桌面应用。
同一份 `src/` 既能在浏览器里运行，也能打包成原生桌面应用；窗口标题显示为 **梧桐**。

## 三层目录（平台差异只允许出现在 adapters/）

```
src/js/
├─ core/                 核心：PDF 引擎、虚拟列表、画布绘制、坐标转换、批注算法、PDF 写回
│                        禁止出现 __TAURI__ / Blob / FileReader
├─ ui/                   界面：按钮、面板、目录、批注工具栏；只调用 app / platform 的接口
│  ├─ ui-bindings.js
│  ├─ annotate-toolbar.js
│  └─ legacy-bridge.js
├─ adapters/             中间人：唯一的平台差异层
│  ├─ platform.js        环境判断 + 统一接口
│  ├─ web-adapter.js     Blob 下载 / 文件选择器 / showSaveFilePicker
│  └─ tauri-adapter.js   plugin-fs / plugin-dialog / OS 事件
├─ main.js               应用控制器：打开、保存、关闭、模式切换的业务编排
├─ bootstrap.js          ES Module 入口
└─ platform-adapter.js   兼容 shim，re-export adapters/platform.js
```

UI 上的「保存」最终只调 `platform.savePdf(...)`：

* Web：`web-adapter.js` 用 Blob + `<a download>`，另存为优先 `showSaveFilePicker`；
* Tauri：有 `currentFilePath` 且非另存为时直接 `writeFile` 覆盖，否则弹系统保存对话框。

`core/` 里的引擎完全不知道自己运行在浏览器还是桌面 App 中。

## 多实例 / 多窗口（Windows / Linux）

**不注册 `tauri-plugin-single-instance`。** 每次双击 PDF（或再次启动 exe）都会启动
一个独立进程，各自拥有一个窗口、一份独立的 `documentStore` / `annotator` / 撤销栈，
互不干扰。关闭其中一个窗口不会影响其它窗口。

窗口内的「打开」按钮仍然是**切换当前窗口的文档**（沿用未保存保护）；要并行打开多个
PDF，从资源管理器再次双击即可。这样每份 PDF 始终只归属一个窗口。

### 文件关联

`src-tauri/tauri.conf.json` 的 `bundle.fileAssociations` 注册 `.pdf`：

* `role: "Editor"`：表明可编辑；
* `rank: "Alternate"`：不抢占系统默认，安装后用户可在“打开方式”里选择。

### Rust 端（`src-tauri/src/lib.rs`）

1. **冷启动**：从 `std::env::args()` 解析 `.pdf` 路径，存入 managed state 的 `initial`；
   前端通过 command `get_initial_pdf_path` 取走。每个进程各读各的 argv。
2. **macOS**：文件关联由 LaunchServices 以 `RunEvent::Opened` 形式送到已运行实例，
   Rust 把路径 `emit("open-pdf", { path })` 给当前窗口；前端未就绪时先放 `pending`，
   由 `frontend_ready` 一次性冲刷。macOS 上因此是“当前窗口打开新文件”，
   Windows/Linux 才是真正的多进程多窗口。
3. **fs 路径作用域**：`dialog` 选中的路径会自动加入作用域，但 argv / macOS open 事件 /
   拖拽的路径不会。Rust 对每个 OS 路径调用 `fs_scope().allow_file()` 精确放行，
   前端另存为目标也通过 command `allow_pdf_path` 放行。

### 前端启动顺序（`main.js`）

1. `platform.getInitialFileFromOS()`：有冷启动路径就直接打开，否则加载 `Welcome.pdf`；
2. `platform.onFileOpenFromOS(cb)`：macOS 的 `listen("open-pdf")` + `frontend_ready` 冲刷；
3. `platform.onFileDrop(cb)`：Tauri 默认拦截 WebView 的 HTML5 drop，这里补原生拖放路径；
4. 启动期间收到外部打开请求会跳过示例文档，避免白加载大文件；
5. 所有打开操作进入串行队列，不会两个 PDF 同时加载。

## 保存 / 另存为

* **保存**（按钮 / `Ctrl+S`）
  * Tauri 且 `currentFilePath` 存在：直接 `writeFile` 覆盖，不弹窗；
  * Tauri 且没有路径（例如示例文档、拖入的 File）：走系统保存对话框；
  * Web：保持原有 Blob 下载。
* **另存为**（按钮 / `Ctrl+Shift+S` 或 `Ctrl+Alt+S`）
  * `dialog.save()` → `writeFile()` → 更新 `currentFilePath` 和窗口标题；
  * 文件名缺省或扩展名不是 `.pdf` 时自动纠正。
* 保存成功后才更新未保存基线（标题里的 `*` 消失）；取消或失败不会改动 `currentFilePath`。

## 关闭窗口：三选一

有未保存修改时，点窗口关闭按钮 / `Alt+F4` 会先拦截，弹出三个选择：

| 选择 | 行为 |
| --- | --- |
| **保存并关闭** | 整个窗口进入全屏加载遮罩，先把批注写回 PDF（无路径则弹保存对话框）；成功后自动退出，失败/取消则回到三选一 |
| **舍弃** | 直接 `destroy()` 退出，不保存 |
| **取消** | 隐藏对话框，窗口保持打开，不保存 |

没有未保存修改或正在保存/切换文档时，关闭事件按安全策略放行或提示稍后再试。
实现位于 `main.js` 的 `handleWindowCloseRequest` / `saveAndCloseWindow` /
`closeWindowNow`，窗口关闭拦截在 `adapters/tauri-adapter.js` 的
`onCloseRequested`，真正销毁走 `platform.closeWindow()`。

## 权限（`src-tauri/capabilities/default.json`）

```
fs:allow-read-file, fs:allow-write-file
dialog:allow-open, dialog:allow-save
core:event:allow-listen, core:event:allow-emit, core:event:allow-unlisten
core:window:allow-set-title, core:window:allow-destroy
```

同时配置了 `fs:scope`（`$HOME/**` 等常用目录）作为兜底；真正打开任意位置的文件
依赖 Rust 的 `allow_file()` 精确授权，不依赖宽泛的全局作用域。

## 开发与测试

```bash
npm install

# 浏览器调试
# 用任意静态服务器指向 src/ 即可（需要正确的 .mjs MIME）

# Tauri 开发（前端 dist 直接使用 src/）
npm run tauri dev

# 适配器单元测试（Web 下载、Tauri 覆盖保存/另存为/取消/冷启动/关闭）
npm test

# 打包安装包（文件关联只在安装后生效）
npm run tauri build
```

冷启动可以在开发期直接验证：

```bash
# Windows（debug 后）
src-tauri/target/debug/wutong-pdf.exe "D:\path\带 空格 的文档.pdf"
```

多实例验证：保持第一个窗口运行，再用同一 exe 带另一个 PDF 启动，应当出现两个
`wutong-pdf.exe` 进程和两个独立窗口；关闭其中一个，另一个不受影响。

## 已知限制

* Web 端通过文件选择器打开的文件没有真实磁盘路径（浏览器安全限制），只能下载，不能覆盖原文件；
* 文件关联需要安装包（NSIS/MSI 等），`tauri dev` 不注册系统关联；
* macOS 的 LaunchServices 默认把 open 事件交给已运行实例，所以 macOS 是“当前窗口打开新文件”；
  需要严格多实例时可用 `open -n` 启动多个进程；
* 保存是整份重写（pdf-lib 在 Worker 中处理），超大 PDF 会有可感知的处理时间，
  期间会显示进度浮层；不会出现“读到旧内容”的问题，因为不读旧文件、直接写新字节。
