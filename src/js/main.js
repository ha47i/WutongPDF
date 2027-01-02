/**
 * main.js —— 入口：只负责工具栏事件绑定与界面状态同步。
 * PDF 的加载/渲染/目录在 pdf-engine.js，虚拟列表/缩放/文字层在 viewer.js，
 * 浏览/批注双模式切换在 mode-controller.js，批注笔迹在 annotator.js，
 * 原文件种子在 document-store.js。
 */

import { PdfEngine } from './core/pdf-engine.js';
import { PdfViewer } from './core/viewer.js';
import { PdfTextSearch } from './core/search.js';
import { ModeController } from './core/mode-controller.js';
import { Annotator } from './core/annotator.js';
import { AnnotateToolbar } from './ui/annotate-toolbar.js';
import { documentStore } from './core/document-store.js';
import { pdfWriter } from './core/pdf-writer.js';
import { QuickScrollbar } from './core/quick-scrollbar.js';
import { loadConfig } from './core/config.js';
import { initI18n, translate } from './core/i18n.js';
import { platform } from './adapters/platform.js';

// 顶层 await：先读 config.json，再按配置创建应用（读取失败自动回退内置默认值）
const CONFIG = await loadConfig();
await initI18n(CONFIG);
if (CONFIG.about?.documentTitle) document.title = translate(CONFIG.about.documentTitle);
const uiTuning = CONFIG.tuning?.ui || {};
const rootStyle = document.documentElement.style;
if (Number.isFinite(uiTuning.dockScaleMs)) rootStyle.setProperty('--dock-scale-duration', `${uiTuning.dockScaleMs}ms`);
if (Number.isFinite(uiTuning.dockColorMs)) rootStyle.setProperty('--dock-color-duration', `${uiTuning.dockColorMs}ms`);
if (uiTuning.dockMovingColorLight) rootStyle.setProperty('--dock-moving-light', uiTuning.dockMovingColorLight);
if (uiTuning.dockMovingColorDark) rootStyle.setProperty('--dock-moving-dark', uiTuning.dockMovingColorDark);

const TEST_PDF_URL = encodeURI('./Welcome.pdf');
/** “新建批注文档”可选的纸张比例模板（与 assets 下的空白 PDF 对应） */
const NEW_DOCUMENT_TEMPLATES = {
  a4: { label: 'A4纸', file: 'a4.pdf' },
  '1:1': { label: '1:1', file: '1-1.pdf' },
  '4:3': { label: '4:3', file: '4-3.pdf' },
  '16:9': { label: '16:9', file: '16-9.pdf' },
};

function pad2(value) {
  return String(value).padStart(2, '0');
}

/** 新批注文档文件名：新批注文档-[年月日时分].pdf，示例 270101-2359 */
function newAnnotationDocumentName(date = new Date()) {
  const stamp = `${pad2(date.getFullYear() % 100)}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}-${pad2(date.getHours())}${pad2(date.getMinutes())}`;
  return `新批注文档-${stamp}.pdf`;
}

const $ = (id) => document.getElementById(id);

const els = {
  viewer: $('viewer'),
  pages: $('pages'),
  openBtn: $('open-btn'),
  fileInput: $('file-input'),
  outlineBtn: $('outline-btn'),
  outlinePanel: $('outline-panel'),
  outlineList: $('outline-list'),
  outlineClose: $('outline-close'),
  outlineCollapseAll: $('outline-collapse-all'),
  outlineExpandAll: $('outline-expand-all'),
  prevBtn: $('prev-btn'),
  nextBtn: $('next-btn'),
  pageCurrent: $('page-current'),
  pageTotal: $('page-total'),
  pageInput: $('page-input'),
  jumpBtn: $('jump-btn'),
  zoomInBtn: $('zoom-in-btn'),
  zoomOutBtn: $('zoom-out-btn'),
  zoomLabel: $('zoom-label'),
  fitWidthBtn: $('fit-width-btn'),
  fitHeightBtn: $('fit-height-btn'),
  layoutMode: $('layout-mode'),
  rotateBtn: $('rotate-btn'),
  exportBtn: $('export-btn'),
  searchInput: $('search-input'),
  searchCase: $('search-case'),
  searchPrev: $('search-prev'),
  searchNext: $('search-next'),
  searchCount: $('search-count'),
  annotateBtn: $('annotate-btn'),
  insertBlankBtn: $('insert-blank-btn'),
  deletePageBtn: $('delete-page-btn'),
  unsavedDialog: $('unsaved-dialog'),
  unsavedNewTab: $('unsaved-new-tab'),
  unsavedSaveOpen: $('unsaved-save-open'),
  unsavedDiscardOpen: $('unsaved-discard-open'),
  unsavedCancel: $('unsaved-cancel'),
  closeDialog: $('close-dialog'),
  closeSave: $('close-save'),
  closeDiscard: $('close-discard'),
  closeCancel: $('close-cancel'),
  deletePageDialog: $('delete-page-dialog'),
  deletePageText: $('delete-page-text'),
  deletePageConfirm: $('delete-page-confirm'),
  deletePageCancel: $('delete-page-cancel'),
  annotateToolbar: $('annotate-toolbar'),
  modeOverlay: $('mode-overlay'),
  modeOverlayText: $('mode-overlay-text'),
  modeOverlayDetail: $('mode-overlay-detail'),
  exportToast: $('export-toast'),
  exportToastText: $('export-toast-text'),
  exportToastDetail: $('export-toast-detail'),
  status: $('status'),
};

const engine = new PdfEngine();
let search = null;
/** @type {Annotator | null} 批注笔迹内核（需要 engine，稍后创建） */
let annotator = null;
/** 悬浮快速滚动条（viewer 初始化回调里可能被同步调用，先声明） */
let quickScrollbar = null;
/** 书写结束后短暂保持低模糊，避免每一笔都触发一次模糊过渡 */
let interactionBlurTimer = 0;
/** 抬笔后延迟恢复后台渲染：连续书写时合并多次 busy 切换，避免每笔都和重页面渲染抢主线程 */
let viewerBusyResumeTimer = 0;
/** PDF 静默写回（退出批注模式）期间置 true：显示全屏遮罩、禁用入口 */
let pdfBusy = false;
/** 导出期间置 true：只显示右上角非阻塞浮窗，不禁用页面其它操作 */
let exportInFlight = false;
/** 上次写回 PDF 时的内容修订号：用于给导出按钮加未保存标记 * */
let savedContentRevision = 0;
/** 文档结构修订号（插入空白页等）；与内容修订号一起参与 * 判定 */
let structureRevision = 0;
let savedStructureRevision = 0;
/** 结构有“尚未写回 PDF”的改动（控制退出批注时是否需要保存） */
let structureDirty = false;
/** 插入/删除页正在执行（串行化，避免连续点击导致页号错乱） */
let pageStructureBusy = false;
/** 忙时用户连续点击“插入空白页”的排队次数 */
let queuedInsertPages = 0;
/** 阶段八是否已为“当前文档”准备好干净底图 + 外部批注（只在进入批注模式时准备一次） */
let stage8Prepared = false;
/** 真正写回 PDF 的修订号基线：用于“退出时是否还需要保存”，与视觉 * 基线分开 */
let persistedContentRevision = 0;
let persistedStructureRevision = 0;
/** 当前文档属性（标题/作者/主题/关键词/创建者/生成器/日期）；随保存写入 PDF */
let documentInfo = {};
/** 用户是否改过文档属性（没改过时保存不重写原 PDF 元数据，避免无谓变动） */
let documentMetadataTouched = false;
/** 当前文档在磁盘上的绝对路径；Web 端恒为 null。覆盖保存必须依赖它 */
let currentFilePath = null;
/** 当前是否仍是启动时自动加载的 Welcome 示例（尚未打开任何用户 PDF） */
let isWelcomeDocument = false;
/** 当前是否由“新建批注文档”创建；用于保留原始文件名，不用“已编辑-”前缀 */
let isNewDocument = false;

/* ---------- 多窗口“同一文档只保留一个窗口”的跨实例探测 ----------
 * Tauri 多实例共享同一 WebView2 数据目录，BroadcastChannel 可在窗口进程间通信。
 * 新窗口在打开路径前先 probe；已持有该路径的窗口回复 found 并自行聚焦 + toast。
 */
const INSTANCE_ID =
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `instance-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const pendingDocumentProbes = new Map();
let documentChannel = null;

function documentPathKey(path) {
  if (!path) return '';
  return String(path).replace(/\\/g, '/').toLowerCase();
}

function probeOtherInstance(path) {
  if (!platform.isTauri || !documentChannel || !path) return Promise.resolve(false);
  const key = documentPathKey(path);
  return new Promise((resolve) => {
    const id = `${INSTANCE_ID}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const timer = window.setTimeout(() => {
      pendingDocumentProbes.delete(id);
      resolve(false);
    }, 450);
    pendingDocumentProbes.set(id, {
      resolve: () => {
        clearTimeout(timer);
        pendingDocumentProbes.delete(id);
        resolve(true);
      },
    });
    try {
      documentChannel.postMessage({ type: 'probe', id, path: key });
    } catch {
      clearTimeout(timer);
      pendingDocumentProbes.delete(id);
      resolve(false);
    }
  });
}

function setupDocumentChannel() {
  if (!platform.isTauri || typeof BroadcastChannel === 'undefined') return;
  try {
    documentChannel = new BroadcastChannel('wutong-pdf-documents');
    documentChannel.addEventListener('message', (event) => {
      const message = event.data;
      if (!message || typeof message !== 'object') return;
      if (message.type === 'probe' && message.path) {
        if (documentPathKey(currentFilePath) !== message.path) return;
        try {
          documentChannel.postMessage({ type: 'found', to: message.id, path: message.path });
        } catch {
          // ignore
        }
        void platform.focusWindow();
        setStatus('该文档已打开');
        return;
      }
      if (message.type === 'found' && message.to) {
        pendingDocumentProbes.get(message.to)?.resolve();
      }
    });
  } catch (error) {
    console.warn('[instance] 无法初始化跨窗口文档探测', error);
    documentChannel = null;
  }
}
setupDocumentChannel();
/** 冷启动/外部打开串行化，避免示例文档与 OS 文件同时加载 */
let openQueue = Promise.resolve();
/** 启动流程是否结束（用于判断外部打开请求要不要插队跳过示例文档） */
let startupDone = false;
/** 启动期间是否收到外部打开请求 */
let externalOpenDuringStartup = false;
/** 上次写入窗口标题的内容（避免每支笔都走一次 IPC） */
let lastWindowTitle = '';
/** 正在执行“关闭窗口”：避免 destroy 再次触发 close-requested 时重复弹窗 */
let windowClosing = false;
const viewer = new PdfViewer({
  engine,
  scroller: els.viewer,
  pagesEl: els.pages,
  initialLayout: CONFIG.viewer.layout,
  initialFit: CONFIG.viewer.fit,
  tuning: CONFIG.tuning?.viewer,
  onPageChange: (page) => syncToolbar(page),
  onZoomChange: (percent) => {
    els.zoomLabel.textContent = `${percent}%`;
    quickScrollbar?.refresh();
  },
  // 文字层重建后通知搜索模块重建高亮
  onTextLayerBuilt: (pageNumber, el) => search?.handleTextLayerBuilt(pageNumber, el),
  // 双指捏合开始：批注模式下正在书写的笔画要作废，让位给缩放
  onPinchStart: () => annotator?.cancelActiveGestureForMultiTouch(),
});

/** 悬浮快速滚动条（不占布局、自动隐藏；内容尺寸变化时自己更新） */
quickScrollbar = new QuickScrollbar({
  scroller: els.viewer,
  contentEl: els.pages,
  getLayout: () => viewer.layout,
  trackInset: CONFIG.tuning?.ui?.scrollbarTrackInset,
});

search = new PdfTextSearch({
  engine,
  viewer,
  onStateChange: (state) => {
    if (state.searching) {
      els.searchCount.textContent = state.count > 0 ? `搜索中 ${state.count}` : '搜索中…';
    } else if (state.count === 0) {
      els.searchCount.textContent = '0/0';
    } else {
      els.searchCount.textContent = `${state.index >= 0 ? state.index + 1 : 0}/${state.count}`;
    }
  },
});

/* ---------- 批注笔迹（三层 Canvas + PDF 原生坐标 + 工具/橡皮擦/撤销） ---------- */

annotator = new Annotator({
  engine,
  config: CONFIG,
  // 落笔即停止惯性滚动，避免页面移动中书写错位
  onGestureStart: () => viewer.stopMotion(),
  // 书写期间暂停后台渲染，把主线程留给笔迹
  onInteractionChange: (busy) => {
    // 书写/擦除期间同样降低 dock 的实时背景模糊，把 GPU 留给笔迹跟手
    if (busy) {
      clearTimeout(interactionBlurTimer);
      clearTimeout(viewerBusyResumeTimer);
      viewerBusyResumeTimer = 0;
      document.documentElement.classList.add('is-interacting');
      viewer.setInteractionBusy(true);
    } else {
      // 短暂保持低模糊：连续书写时不要每次抬笔都触发一次模糊过渡
      clearTimeout(interactionBlurTimer);
      interactionBlurTimer = window.setTimeout(() => {
        document.documentElement.classList.remove('is-interacting');
      }, CONFIG.tuning?.ui?.interactionBlurHoldMs ?? 500);
      // 快速连写时每笔抬笔都会走到这里；若立刻恢复后台渲染，下一笔又把它取消，
      // 反复触发 syncTiles / scheduleRefresh 会拖慢笔迹。等笔真正停下再恢复。
      if (!viewerBusyResumeTimer) {
        viewerBusyResumeTimer = window.setTimeout(() => {
          viewerBusyResumeTimer = 0;
          viewer.setInteractionBusy(false);
        }, 140);
      }
    }
  },
  // 切换工具时同步“手”平移开关 + 多指操作设置
  onToolChange: () => {
    syncPanMode();
    syncGestureMode();
  },
});

/* ---------- 浏览 / 批注双模式 ---------- */

const modeController = new ModeController({
  engine,
  viewer,
  annotator,
  overlay: els.modeOverlay,
  overlayText: els.modeOverlayText,
  overlayDetail: els.modeOverlayDetail,
  button: els.annotateBtn,
  tuning: CONFIG.tuning,
  onChange: (mode, error) => {
    const annotate = mode === 'annotate';
    els.annotateBtn.disabled = viewer.pageCount === 0;
    // 批注模式禁用文本功能：文本选择 / 复制 / 搜索都不可用（控件整组隐藏）
    els.searchInput.disabled = annotate;
    els.searchCase.disabled = annotate;
    els.searchPrev.disabled = annotate;
    els.searchNext.disabled = annotate;
    els.searchInput.placeholder = annotate ? '批注模式禁用文本搜索' : '搜索文本';
    if (annotate && document.activeElement === els.searchInput) els.searchInput.blur();
    // 批注模式也允许打开新 PDF；未存模式会先弹三选一对话框
    els.openBtn.disabled = pdfBusy;
    // 底部批注工具栏只在批注模式出现
    annotateToolbar.setEnabled(annotate);
    if (!annotate) {
      annotator.cancelActiveStroke();
      annotator.clearSelection();
    }
    if (els.deletePageBtn) {
      els.deletePageBtn.disabled = !annotate || viewer.pageCount <= 1;
    }
    syncPanMode();
    quickScrollbar?.refresh();
    if (error) {
      setStatus(`模式切换失败：${error?.message || error}`);
      return;
    }
    setStatus(
      annotate
        ? `批注模式（${viewer.pageCount} 页） · 画笔/荧光笔/擦除/选择 · Ctrl+Z 撤销`
        : `共 ${viewer.pageCount} 页`
    );
  },
});

/** 批注模式 + “手”工具才允许整块区域拖拽平移；其它情况下只有墨迹画布外按“手”处理 */
function syncPanMode() {
  viewer.setPanEnabled(!!modeController?.isAnnotating && annotator?.activeTool === 'hand');
}

/** 把“手设置 → 非手工具时的多指操作”同步给 viewer（触摸手势归 viewer 管） */
function syncGestureMode() {
  viewer.setAnnotateMultiTouch(annotator?.getToolState().hand.multiTouch ?? 'zoom-pan');
}

annotator.subscribe(() => {
  syncGestureMode();
  updateExportButton();
});
syncGestureMode();

const annotateToolbar = new AnnotateToolbar({
  annotator,
  colors: CONFIG.colors,
  getCurrentPage: () => viewer.currentPage,
});
annotateToolbar.setEnabled(false);

// 打开文档前先装上浏览模式渲染器
modeController.init();

/* ---------- 界面状态 ---------- */

function setStatus(text) {
  els.status.textContent = text;
}

/**
 * 同步 document.title + 原生窗口标题。
 * 标题里带 * 表示有未写回磁盘（或未导出）的修改；currentFilePath 变化后也要调用。
 */
function syncDocumentTitle(label) {
  const base = label || documentStore.name || 'PDF';
  const brand = translate(CONFIG.about?.shortName || CONFIG.about?.name || '梧桐');
  const title = `${hasUnsavedChanges() ? '*' : ''}${base} · ${brand}`;
  if (title === lastWindowTitle) return;
  lastWindowTitle = title;
  document.title = title;
  // Web 端只改 document.title；Tauri 端同时调用原生 setTitle
  void platform.setWindowTitle(title);
}

window.addEventListener('wutong:languagechange', () => {
  lastWindowTitle = '';
  if (CONFIG.about?.documentTitle) document.title = translate(CONFIG.about.documentTitle);
  syncDocumentTitle();
});

/** PDF 日期字符串（D:YYYYMMDD...）或普通日期字符串 → ISO；无法解析返回空串 */
function pdfDateToIso(value) {
  if (!value) return '';
  const text = String(value).trim();
  const match = text.match(/^D:(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?/);
  if (match) {
    const [, year, month = '01', day = '01', hour = '00', minute = '00', second = '00'] = match;
    const date = new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}`);
    return Number.isNaN(date.getTime()) ? '' : date.toISOString();
  }
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

function normalizeDocumentInfo(raw) {
  const info = raw && typeof raw === 'object' ? raw : {};
  const text = (value) => (value == null ? '' : String(value));
  return {
    title: text(info.title),
    author: text(info.author),
    subject: text(info.subject),
    keywords: Array.isArray(info.keywords) ? info.keywords.join(', ') : text(info.keywords),
    creator: text(info.creator),
    producer: text(info.producer),
    creationDate: pdfDateToIso(info.creationDate),
    modificationDate: pdfDateToIso(info.modificationDate),
  };
}

async function loadDocumentInfoFromEngine() {
  try {
    documentInfo = normalizeDocumentInfo(await engine.getMetadata());
  } catch (error) {
    console.warn('[pdf] 读取文档属性失败', error);
    documentInfo = {};
  }
}

/** 双页布局显示「3-4 / 51」这样的页码范围，其余布局显示单个页码 */
function formatPageLabel(page) {
  if (viewer.layout !== 'double' || viewer.pageCount <= 1) return String(page);
  const first = page % 2 === 1 ? page : Math.max(1, page - 1);
  const last = Math.min(first + 1, viewer.pageCount);
  return first === last ? String(first) : `${first}-${last}`;
}

function syncToolbar(page = viewer.currentPage) {
  const total = viewer.pageCount;
  const current = page || 1;
  els.pageCurrent.textContent = formatPageLabel(current);
  els.pageTotal.textContent = total || '-';
  els.prevBtn.disabled = total === 0 || current <= 1;
  els.nextBtn.disabled = total === 0 || current >= total;
  els.jumpBtn.disabled = total === 0;
  els.annotateBtn.disabled = total === 0 || modeController.busy || pdfBusy;
  els.exportBtn.disabled = total === 0 || pdfBusy || exportInFlight;
  els.openBtn.disabled = pdfBusy;
  if (els.deletePageBtn) {
    els.deletePageBtn.disabled = !modeController.isAnnotating || total <= 1 || pageStructureBusy;
  }
  els.pageInput.max = total || 1;
  els.zoomLabel.textContent = `${viewer.zoomPercent}%`;
  updateExportButton();
}

/**
 * 打开文档：后台静默加载，只在状态栏显示文字。
 * @returns {Promise<boolean>} 是否成功（失败时调用方负责清理种子等状态）
 */
async function openSource(source, label, { keepAnnotations = false } = {}) {
  setStatus('加载中…');
  try {
    // 新文档默认回浏览模式：大图属于旧文档，必须全部释放
    await modeController.forceBrowse();
    const total = await viewer.open(source);
    await loadDocumentInfoFromEngine();
    documentMetadataTouched = false;
    syncDocumentTitle(label);
    setStatus(`共 ${total} 页`);
    syncToolbar(1);
    quickScrollbar?.refresh({ show: true });
    // 换文档后目录需要重新读取，搜索状态清空
    outlineLoaded = false;
    if (!els.outlinePanel.hidden) await loadOutline();
    search.reset();
    els.searchInput.value = '';
    // 新文档：清空所有批注笔迹（导入流程会把外部批注预先写入，需保留）
    if (!keepAnnotations) annotator.resetDocument();
    structureRevision = 0;
    structureDirty = false;
    stage8Prepared = false;
    markContentClean();
    persistedContentRevision = annotator.contentRevision;
    persistedStructureRevision = structureRevision;
    return true;
  } catch (error) {
    console.error('[pdf] 打开失败', error);
    setStatus(`打开失败：${error?.message || error}`);
    return false;
  }
}

/**
 * 读取文件字节并打开。
 *
 * 阶段八的“外部批注提取 + 干净底图”只在进入批注模式时做：
 * 普通打开/浏览保持原 PDF（含所有批注），不产生 Worker 解析与文件重写成本。
 */
async function openBuffer(
  buffer,
  label,
  { path = null, isWelcome = false, isNewDocument: newDocument = false } = {}
) {
  const seed = buffer.slice(0);
  documentStore.set(seed, label);
  // 保留原始磁盘路径：覆盖保存、窗口标题、另存为的默认目录都靠它
  currentFilePath = path || null;
  isWelcomeDocument = isWelcome;
  isNewDocument = newDocument;
  stage8Prepared = false;
  const ok = await openSource({ data: new Uint8Array(buffer) }, label);
  if (!ok) {
    documentStore.clear();
    currentFilePath = null;
    isWelcomeDocument = false;
    isNewDocument = false;
    syncDocumentTitle();
  }
  return ok;
}

/** 从 URL 取字节再走 openBuffer：示例文件也保留种子，便于后续保存流程调试 */
async function openUrl(url, label, options = {}) {
  const response = await fetch(url, { cache: 'no-store' });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  await openBuffer(await response.arrayBuffer(), label, options);
}

/**
 * 从默认 Welcome 文档创建新的空白批注文档：
 * 读取 assets 中对应比例的模板 → 打开为“新批注文档-YYMMDD-HHmm.pdf” → 自动进入批注模式。
 * 新文档没有磁盘路径，第一次保存由各平台走“另存为/下载”，之后沿用返回路径覆盖保存。
 */
async function createNewAnnotationDocument(ratioKey) {
  if (pdfBusy || modeController.busy) return false;
  // Welcome.pdf：行为与旧版相同，直接在 Welcome 文档上进入批注模式。
  if (ratioKey === 'welcome') {
    if (!isWelcomeDocument) {
      setStatus('当前不是默认 Welcome 文档，无法直接批注 Welcome.pdf');
      return false;
    }
    try {
      if (!modeController.isAnnotating) {
        await modeController.enter({ beforeSwitch: prepareStage8ForAnnotate });
      }
      return true;
    } catch (error) {
      console.error('[new-doc] 批注 Welcome.pdf 失败', error);
      setStatus(`进入批注模式失败：${error?.message || error}`);
      return false;
    }
  }
  const template = NEW_DOCUMENT_TEMPLATES[ratioKey];
  if (!template) return false;
  if (!isWelcomeDocument) {
    setStatus('当前不是默认 Welcome 文档，无需新建批注文档');
    return false;
  }
  try {
    setStatus(`正在创建新批注文档（${template.label}）…`);
    const url = new URL(`../assets/${template.file}`, import.meta.url);
    url.search = new URL(import.meta.url).search;
    const response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const label = newAnnotationDocumentName();
    const opened = await openBuffer(await response.arrayBuffer(), label, {
      isNewDocument: true,
    });
    if (!opened) return false;
    if (!modeController.isAnnotating) {
      await modeController.enter({ beforeSwitch: prepareStage8ForAnnotate });
    }
    setStatus(`已新建批注文档：${label}`);
    return true;
  } catch (error) {
    console.error('[new-doc] 新建批注文档失败', error);
    setStatus(`新建批注文档失败：${error?.message || error}`);
    return false;
  }
}

/**
 * 阶段八：进入批注模式前，一次性准备“干净底图 + 外部批注”。
 * - 普通浏览/打开文件完全不触发；
 * - 每个打开的文档只做一次，后续进出批注模式直接复用，避免重复 Worker 解析大文件。
 */
async function prepareStage8ForAnnotate() {
  if (stage8Prepared) return;
  if (!documentStore.hasSource) return;
  const wasDirtyBeforePrepare = hasUnsavedChanges();
  // 复用 mode-controller 切换批注模式时的那一次全屏遮罩：
  // 导入底图与生成大图共用同一个遮罩，视觉上只加载一次。
  try {
    let imported = null;
    let cleanBytes = null;
    try {
      imported = await pdfWriter.importPdf({
        seedBytes: documentStore.bytes.slice(),
        onProgress: (progress) => modeController.setOverlayDetail(progressText(progress)),
      });
      cleanBytes = imported.bytes;
      modeController.setOverlayDetail('正在打开干净底图…');
      await waitForPaint(80);
    } catch (error) {
      console.warn('[import] 外部批注解析失败，直接使用原底图进入批注模式', error);
      stage8Prepared = true;
      setStatus(`批注解析失败，按原底图进入批注模式：${error?.message || error}`);
      return;
    }

    // 没有可提取 Ink 时 Worker 直接复用原文件：底图无需重载（超大 PDF 省掉整份重开）
    if (imported.stats?.reusedOriginal) {
      stage8Prepared = true;
      // 注意：这里不能 markContentClean()。进入批注模式不是一次导出，
      // 之前未导出的 * 必须保留，否则用户会莫名丢失“未存模式”提示。
      return;
    }

    const previousSeed = documentStore.bytes;
    const docName = documentStore.name;
    const viewState = viewer.captureViewState();
    documentStore.set(cleanBytes, docName);
    try {
      await viewer.open({ data: cleanBytes.slice() });
      viewer.restoreDocumentState(viewState);
    } catch (error) {
      // 干净底图打不开：恢复原文档，保证浏览不崩
      documentStore.set(previousSeed, docName);
      await viewer.open({ data: previousSeed.slice() }).catch(() => undefined);
      viewer.restoreDocumentState(viewState);
      throw error;
    }

    annotator.resetDocument();
    if (imported.annotations?.length) annotator.importAnnotations(imported.annotations);
    viewer.refreshAnnotations();
    outlineLoaded = false;
    if (!els.outlinePanel.hidden) await loadOutline();
    search.reset();
    els.searchInput.value = '';
    // 进入批注模式的导入只是“准备底图”，不能改变视觉 * 基线；
    // 但要让“退出时是否需要静默保存”的持久化基线对齐到导入后的状态。
    // 如果进入前是干净的，导入外部批注也不能凭空变成未保存状态。
    persistedContentRevision = annotator.contentRevision;
    persistedStructureRevision = structureRevision;
    if (!wasDirtyBeforePrepare) markContentClean(annotator.contentRevision, structureRevision);
    quickScrollbar?.refresh();
    stage8Prepared = true;
  } catch (error) {
    console.error('[stage8] 准备批注底图失败', error);
    setStatus(`准备批注底图失败：${error?.message || error}`);
    stage8Prepared = true;
  }
}

/* ---------- 阶段七：批注写回 PDF（pdf-lib，全程在 Worker 中） ---------- */

const nextFrames = () =>
  new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));

/** 等浮层画出来，但后台标签页 rAF 可能不触发，用定时器兜底避免流程卡死 */
const waitForPaint = (maxMs = 120) =>
  Promise.race([nextFrames(), new Promise((resolve) => setTimeout(resolve, maxMs))]);

function exportFileName(name = documentStore.name) {
  const baseName = name || '文档.pdf';
  const base = baseName.replace(/\.pdf$/i, '').trim() || '文档';
  return `${CONFIG.export.fileNamePrefix || '已编辑-'}${base}.pdf`;
}

function progressText(progress) {
  const percent = Number.isFinite(progress?.percent) ? progress.percent : 0;
  return `${progress?.detail || '处理中…'}（${percent}%）`;
}

/** 进入“PDF 写回”忙碌态：全屏遮罩 + 入口按钮禁用 */
function beginPdfBusy(text, detail) {
  pdfBusy = true;
  els.annotateBtn.disabled = true;
  els.exportBtn.disabled = true;
  els.openBtn.disabled = true;
  modeController.showBusyOverlay(text, detail || '');
}

async function endPdfBusy() {
  pdfBusy = false;
  els.openBtn.disabled = false;
  els.exportBtn.disabled = viewer.pageCount === 0 || exportInFlight;
  els.annotateBtn.disabled = viewer.pageCount === 0 || modeController.busy;
  await modeController.hideBusyOverlay();
}

/** 把 Worker 产出的新 PDF 换进浏览模式：销毁旧 PDF.js 实例 → 重载 → 恢复视图 */
async function renderSavedDocument(bytes, viewState) {
  // 先切回浏览渲染器（会释放批注模式的大图/墨迹层）
  await modeController.forceBrowse();
  // viewer.open 内部会 engine.destroy() 旧的 loadingTask/文档并重建全部页面 DOM
  await viewer.open({ data: bytes.slice() });
  if (viewState) await viewer.restoreDocumentState(viewState);
  // 笔迹已经写进 PDF：清空内存批注，避免下次保存重复写入
  annotator.resetDocument();
  syncDocumentTitle();
  outlineLoaded = false;  if (!els.outlinePanel.hidden) await loadOutline();
  search.reset();
  els.searchInput.value = '';
  syncToolbar(viewer.currentPage);
  quickScrollbar?.refresh({ show: false });
}

/** 退出批注模式：静默保存 → 用新 PDF 重载浏览模式（失败则留在批注模式，不丢笔迹） */
async function exitAnnotateWithSilentSave() {
  if (pdfBusy || !modeController.isAnnotating) return false;
  const needsSave =
    annotator.contentRevision !== persistedContentRevision ||
    structureRevision !== persistedStructureRevision;
  if (!documentStore.hasSource || !needsSave) {
    // 没有真正需要写回 PDF 的改动（例如刚导入外部批注、只是进来看一眼）：
    // 直接切回浏览模式，干净底图与内存批注继续复用，下次进入批注不再解析。
    await modeController.exit();
    return true;
  }

  const strokeCount = annotator.strokeCount;
  const imageCount = annotator.imageCount;

  const viewState = viewer.captureViewState();
  const docName = documentStore.name;
  // 退出批注的静默保存不算“导出”：如果之前有未导出改动，保持 * 不变；
  // 只有本来就干净时才继续干净（内部 reset 会 +1 修订号，需要把它重新对齐）。
  const wasDirty =
    annotator.contentRevision !== savedContentRevision || structureRevision !== savedStructureRevision;
  // 回滚只需要旧字节的“引用”：documentStore.set() 是替换引用，旧 Uint8Array 仍然有效，
  // 不必在这里再整文件拷贝一份（大 PDF 能省一次明显的主线程拷贝）。
  const previousSeed = documentStore.bytes;
  beginPdfBusy('正在保存并应用批注…', '准备批注数据…');
  try {
    await waitForPaint(200); // 让遮罩先画出来
    annotator.cancelActiveStroke(); // 丢弃尚未抬笔的笔画，避免半成品进入 PDF
    const annotations = annotator.exportAnnotations();
    const seedBytes = documentStore.snapshot();
    const pagesPlan = engine.getPagePlan();
    const bytes = await pdfWriter.build({
      seedBytes,
      annotations,
      pages: pagesPlan,
      meta: { fileName: docName, info: documentMetadataTouched ? documentInfo : undefined },
      transferSeed: true,
      onProgress: (progress) => modeController.setOverlayDetail(progressText(progress)),
    });
    modeController.setOverlayDetail('正在替换文档并重载浏览模式…');
    await waitForPaint(120);
    // 新 PDF 成为后续保存/导出的底稿（要求：替换全局保存的原始 ArrayBuffer）
    documentStore.set(bytes, docName);
    await renderSavedDocument(bytes, viewState);
    structureDirty = false;
    // 已写回的 PDF 里批注变成了“底图的一部分”；下次进入批注要重新导入，
    // 否则内存里没有笔迹，旧批注无法擦除。
    stage8Prepared = false;
    persistedContentRevision = annotator.contentRevision;
    persistedStructureRevision = structureRevision;
    if (!wasDirty) markContentClean(annotator.contentRevision, structureRevision);
    setStatus(
      `批注已写入 PDF（${strokeCount} 条笔迹、${imageCount} 张图片） · 共 ${viewer.pageCount} 页`
    );
    return true;
  } catch (error) {
    console.error('[save] 静默保存失败', error);
    // 回滚底稿，避免后续保存建立在半成品上
    if (previousSeed) documentStore.set(previousSeed, docName);
    setStatus(`保存失败：${error?.message || error}`);
    // 如果已经切到了浏览模式，尽量切回批注模式（保留现场笔迹）
    if (!modeController.isAnnotating && (annotator.strokeCount > 0 || annotator.imageCount > 0)) {
      try {
        await modeController.enter();
      } catch (restoreError) {
        console.error('[save] 恢复批注模式失败', restoreError);
      }
    }
    return false;
  } finally {
    await endPdfBusy();
  }
}

/* ---------- 导出进度浮窗 / 未保存标记 ---------- */

let exportToastTimer = 0;

function showExportToast(text, detail) {
  if (!els.exportToast) return;
  clearTimeout(exportToastTimer);
  // 放在顶部工具栏下方，避免遮挡按钮（浮窗本身 pointer-events:none，不挡操作）
  const header = document.querySelector('.top-area') || document.querySelector('header.toolbar');
  if (header) {
    const rect = header.getBoundingClientRect();
    els.exportToast.style.top = `${rect.bottom + 18}px`;
  }
  els.exportToast.hidden = false;
  if (els.exportToastText) els.exportToastText.textContent = text || '正在导出 PDF…';
  if (els.exportToastDetail) els.exportToastDetail.textContent = detail || '';
}

function setExportToast(text, detail) {
  if (!els.exportToast) return;
  if (text && els.exportToastText) els.exportToastText.textContent = text;
  if (els.exportToastDetail) els.exportToastDetail.textContent = detail || '';
}

function hideExportToast(delayMs = 0) {
  clearTimeout(exportToastTimer);
  const hide = () => {
    if (els.exportToast) els.exportToast.hidden = true;
  };
  if (delayMs > 0) exportToastTimer = window.setTimeout(hide, delayMs);
  else hide();
}

/** 有未写回 PDF 的改动时，给导出按钮文字前加 * */
function hasUnsavedChanges() {
  if (!annotator) return false;
  return (
    annotator.contentRevision !== savedContentRevision ||
    structureRevision !== savedStructureRevision
  );
}

function updateExportButton() {
  if (!els.exportBtn || !annotator) return;
  const dirty = hasUnsavedChanges();
  const label = dirty ? '*导出' : '导出';
  if (els.exportBtn.textContent !== label) els.exportBtn.textContent = label;
  els.exportBtn.title = dirty
    ? '导出包含未保存批注的 PDF（不会退出当前模式）'
    : '导出 PDF（不会退出当前模式）';
  syncDocumentTitle();
}

function markContentClean(revision = annotator.contentRevision, structure = structureRevision) {
  savedContentRevision = revision;
  savedStructureRevision = structure;
  updateExportButton();
}

/* ---------- 保存（平台差异全部走 adapters/platform.js） ---------- */

/**
 * 统一保存入口。
 *
 * - Tauri + currentFilePath + !saveAs → 直接覆盖原文件，不弹窗；
 * - Tauri 没有路径或 saveAs=true     → 系统保存对话框；
 * - Web                              → 保持原有 Blob 下载 / 另存为选择器行为。
 *
 * 成功后更新 currentFilePath、窗口标题和未保存基线；取消时不动任何状态。
 */
async function saveCurrentDocument({ saveAs = false, fullScreen = false } = {}) {
  if (pdfBusy || exportInFlight) return false;
  if (!documentStore.hasSource) {
    setStatus('当前文档没有原始文件种子，无法保存');
    return false;
  }

  // 关键：点击这一瞬间同步取快照。之后用户继续书写/擦除也不会进入本次保存。
  const annotations = annotator.exportAnnotations();
  const snapshotRevision = annotator.contentRevision;
  const snapshotStructureRevision = structureRevision;
  const pagesPlan = engine.getPagePlan();
  // 种子先只拿“引用”：整文件字节拷贝放到浮窗绘制之后，避免大 PDF 在点击瞬间卡一下。
  const seedRef = documentStore.bytes;
  const exportDocName = documentStore.name;
  const strokeCount = annotations.reduce((sum, page) => sum + page.strokes.length, 0);
  const imageCount = annotations.reduce((sum, page) => sum + (page.images?.length || 0), 0);
  // 新建批注文档保留自身文件名；普通打开的原文档导出时才加“已编辑-”前缀。
  const filename = isNewDocument
    ? exportDocName || '新批注文档.pdf'
    : exportFileName(exportDocName);

  const overwriting = platform.isTauri && !!currentFilePath && !saveAs;
  const willAskPath = platform.isTauri && !overwriting;
  const busyTitle = overwriting ? '正在保存…' : willAskPath ? '正在另存为…' : '正在导出 PDF…';
  const toastTitle = overwriting ? '正在保存到原文件…' : willAskPath ? '正在生成 PDF…' : '正在导出 PDF…';

  exportInFlight = true;
  els.exportBtn.disabled = true;
  document.documentElement.classList.add('is-saving');
  window.dispatchEvent(new CustomEvent('wutong:saving', { detail: true }));
  setStatus(fullScreen ? '正在保存并关闭…' : busyTitle);
  if (fullScreen) {
    // 关闭窗口前的保存：整个窗口进入全屏加载态，成功后直接 destroy 窗口
    hideExportToast(0);
    modeController.showBusyOverlay('正在保存并关闭…', '准备批注数据…');
  } else {
    showExportToast(
      toastTitle,
      strokeCount > 0 || imageCount > 0
        ? `准备写入 ${strokeCount} 条笔迹${imageCount ? `、${imageCount} 张图片` : ''}…`
        : '准备当前文档…'
    );
  }

  let succeeded = false;
  let canceled = false;
  try {
    // 让浮窗先绘制；后台标签页 rAF 可能不触发，用定时器兜底
    await waitForPaint(50);
    if (!seedRef) throw new Error('当前文档没有原始文件种子，无法保存');
    const bytes = await pdfWriter.build({
      seedBytes: seedRef.slice(),
      annotations,
      pages: pagesPlan,
      meta: { fileName: exportDocName, info: documentMetadataTouched ? documentInfo : undefined },
      transferSeed: true,
      onProgress: (progress) => {
        const detail = progressText(progress);
        if (fullScreen) modeController.setOverlayDetail(detail);
        else setExportToast(toastTitle, detail);
      },
    });

    const result = await platform.savePdf(bytes, currentFilePath, saveAs, {
      suggestedName: filename,
      defaultPath: currentFilePath || filename,
    });

    if (result?.canceled) {
      canceled = true;
      setStatus('已取消保存');
      if (fullScreen) modeController.setOverlayDetail('已取消保存');
      else setExportToast('已取消保存', '');
      return false;
    }

    // 另存为成功后，后续“保存”默认写回新文件；同时更新文档名与标题
    if (result?.path) {
      currentFilePath = result.path;
      const nextName = platform.getBaseName(result.path);
      if (nextName && nextName !== documentStore.name) documentStore.rename(nextName);
    }
    markContentClean(snapshotRevision, snapshotStructureRevision);
    // 手动保存/另存为成功后，退出批注时不必再次静默写回同一批修改
    persistedContentRevision = snapshotRevision;
    persistedStructureRevision = snapshotStructureRevision;
    structureDirty = false;
    syncDocumentTitle();

    const displayName =
      result?.name || platform.getBaseName(currentFilePath) || documentStore.name || filename;
    if (fullScreen) {
      setStatus(`已保存 ${displayName}`);
      modeController.setOverlayDetail('保存完成，正在关闭窗口…');
    } else if (result?.method === 'download') {
      setStatus(`已下载 ${displayName}`);
      setExportToast('已导出 PDF', displayName);
    } else {
      setStatus(`已保存 ${displayName}`);
      setExportToast('已保存 PDF', displayName);
    }
    succeeded = true;
  } catch (error) {
    if (error?.name === 'AbortError') {
      canceled = true;
      setStatus('已取消另存为');
      if (fullScreen) modeController.setOverlayDetail('已取消另存为');
      else setExportToast('已取消另存为', '');
    } else {
      console.error('[save] 保存失败', error);
      setStatus(`保存失败：${error?.message || error}`);
      if (fullScreen) modeController.setOverlayDetail(`保存失败：${error?.message || error}`);
      else setExportToast('保存失败', error?.message || String(error));
    }
  } finally {
    exportInFlight = false;
    document.documentElement.classList.remove('is-saving');
    window.dispatchEvent(new CustomEvent('wutong:saving', { detail: false }));
    syncToolbar();
    // fullScreen 的遮罩由 saveAndCloseWindow 在关闭失败/取消时负责隐藏，
    // 成功时保持到窗口销毁，避免“先闪回界面再退出”。
    if (!fullScreen) hideExportToast(succeeded || canceled ? 1600 : 4200);
  }
  return succeeded;
}

/** 兼容旧命名：导出 = 保存（Web 端即下载，Tauri 端有路径时写回原文件）。 */
function exportEditedPdf() {
  return saveCurrentDocument({ saveAs: false });
}

/** 兼容旧命名：另存为。 */
function saveEditedPdfAs() {
  return saveCurrentDocument({ saveAs: true });
}

/** 阶段八：在当前页（或视口中心页）后插入一张同尺寸空白页 */
async function insertBlankPageAfterCurrent() {
  if (!modeController.isAnnotating || pdfBusy || modeController.busy || pageStructureBusy) return;
  if (!viewer.pageCount) return;
  const currentPage = viewer.currentPage;
  // 空白页尺寸 = 当前页 scale:1 的原始宽高（与文档比例一致，含该页 /Rotate）
  const size = engine.getPageSize(currentPage, 0);
  if (!size.width || !size.height) return;
  pageStructureBusy = true;
  try {
    annotator.cancelActiveStroke();
    // 先取消在途渲染：否则旧页号的任务会在插入后读到新页内容，贴错图
    viewer.preparePageInsertionInPlace();
    const insertedPage = engine.insertBlankPageAfter(currentPage, {
      widthPt: size.width,
      heightPt: size.height,
    });
    // 笔迹/历史/已挂墨迹层的页号整体后移（原地改号，不重建，超多页也不卡）
    annotator.shiftPageIndexesForInsert(insertedPage - 1);
    structureRevision += 1;
    structureDirty = true;
    updateExportButton();
    outlineLoaded = false;
    // 关键性能点：只插入一个页面块/状态，不重建全部页面
    await viewer.applyPageInsertion(insertedPage);
    quickScrollbar?.refresh();
    search.reset();
    els.searchInput.value = '';
    if (!els.outlinePanel.hidden) await loadOutline();
    setStatus(`已插入空白页（第 ${insertedPage} 页） · 共 ${viewer.pageCount} 页`);
  } catch (error) {
    console.error('[page] 插入空白页失败', error);
    setStatus(`插入空白页失败：${error?.message || error}`);
  } finally {
    pageStructureBusy = false;
    syncToolbar();
    if (queuedInsertPages > 0 && modeController.isAnnotating) {
      queuedInsertPages -= 1;
      setTimeout(() => void insertBlankPageAfterCurrent(), 0);
    } else if (!modeController.isAnnotating) {
      queuedInsertPages = 0;
    }
  }
}

let pendingDeletePage = 0;

/** 弹出页内自定义确认框（不再使用 window.confirm，避免 Tauri 下先删后弹） */
function requestDeleteCurrentPage() {
  if (!modeController.isAnnotating || pdfBusy || modeController.busy || pageStructureBusy) return;
  const page = viewer.currentPage;
  if (!viewer.pageCount) return;
  if (viewer.pageCount <= 1) {
    setStatus('至少需要保留一页，无法删除');
    return;
  }
  pendingDeletePage = page;
  if (els.deletePageText) {
    els.deletePageText.textContent = `确定删除第 ${page} 页吗？该页上的批注会一并删除，此操作不能撤销。`;
  }
  if (els.deletePageDialog) els.deletePageDialog.hidden = false;
}

function hideDeletePageDialog() {
  pendingDeletePage = 0;
  if (els.deletePageDialog) els.deletePageDialog.hidden = true;
}

/** 删除当前页（批注模式；性能上原地移除，不重建全部页面） */
async function deleteCurrentPage(pageNumber = viewer.currentPage) {
  if (!modeController.isAnnotating || pdfBusy || modeController.busy || pageStructureBusy) return;
  const page = Math.max(1, Math.min(viewer.pageCount, Math.trunc(Number(pageNumber)) || 1));
  if (!viewer.pageCount) return;
  if (viewer.pageCount <= 1) {
    setStatus('至少需要保留一页，无法删除');
    return;
  }
  pageStructureBusy = true;
  try {
    annotator.cancelActiveStroke();
    viewer.preparePageInsertionInPlace();
    if (!engine.removePage(page)) return;
    annotator.shiftPageIndexesForDelete(page - 1);
    structureRevision += 1;
    structureDirty = true;
    updateExportButton();
    outlineLoaded = false;
    await viewer.applyPageRemoval(page);
    quickScrollbar?.refresh();
    search.reset();
    els.searchInput.value = '';
    if (!els.outlinePanel.hidden) await loadOutline();
    setStatus(`已删除第 ${page} 页 · 共 ${viewer.pageCount} 页`);
  } catch (error) {
    console.error('[page] 删除当前页失败', error);
    setStatus(`删除当前页失败：${error?.message || error}`);
  } finally {
    pageStructureBusy = false;
    syncToolbar();
  }
}

/* ---------- 搜索 ---------- */

let searchTimer = 0;

function runSearchSoon() {
  if (modeController.isAnnotating) return; // 批注模式禁用文本搜索
  clearTimeout(searchTimer);
  const query = els.searchInput.value;
  if (!query.trim()) {
    search.reset();
    return;
  }
  searchTimer = window.setTimeout(() => {
    if (modeController.isAnnotating) return;
    void search.search(query, els.searchCase.checked);
  }, 300);
}

els.searchInput.addEventListener('input', runSearchSoon);

els.searchInput.addEventListener('keydown', (event) => {
  if (modeController.isAnnotating) return;
  if (event.key === 'Enter') {
    event.preventDefault();
    void search.next();
  } else if (event.key === 'Escape') {
    els.searchInput.value = '';
    search.reset();
  }
});

els.searchCase.addEventListener('change', () => {
  if (modeController.isAnnotating) return;
  if (els.searchInput.value.trim()) {
    void search.search(els.searchInput.value, els.searchCase.checked);
  }
});

els.searchPrev.addEventListener('click', () => {
  if (modeController.isAnnotating) return;
  void search.prev();
});

els.searchNext.addEventListener('click', () => {
  if (modeController.isAnnotating) return;
  void search.next();
});

/* ---------- 旋转 ---------- */

function syncRotateTitle() {
  els.rotateBtn.title = `顺时针旋转（当前 ${viewer.rotation}°）`;
}

els.rotateBtn.addEventListener('click', async () => {
  await viewer.rotateClockwise();
  syncRotateTitle();
});

/* ---------- 目录面板 ---------- */

let outlineLoaded = false;
let outlineLoading = false;

function createOutlineMessage(text) {
  const div = document.createElement('div');
  div.className = 'outline-empty';
  div.textContent = text;
  return div;
}

function createOutlineButton(item, depth) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'outline-item';
  button.style.setProperty('--depth', String(depth));
  button.textContent = item.title;
  button.title = item.title;
  if (item.pageIndex != null) {
    button.addEventListener('click', () => {
      viewer.goToPage(item.pageIndex + 1);
      if (window.innerWidth < 900) els.outlinePanel.hidden = true;
    });
  } else {
    button.disabled = true;
  }
  return button;
}

function renderOutlineItems(items, depth) {
  const fragment = document.createDocumentFragment();
  for (const item of items) {
    const row = document.createElement('div');
    row.className = 'outline-row';
    row.style.setProperty('--depth', String(depth));
    const hasChildren = !!item.items?.length;
    if (hasChildren) {
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'outline-toggle';
      toggle.title = '折叠 / 展开';
      toggle.setAttribute('aria-expanded', 'true');
      row.appendChild(toggle);
      row.appendChild(createOutlineButton(item, depth));
      fragment.appendChild(row);
      const children = document.createElement('div');
      children.className = 'outline-children';
      children.appendChild(renderOutlineItems(item.items, depth + 1));
      toggle.addEventListener('click', (event) => {
        event.stopPropagation();
        setOutlineChildrenVisible(toggle, children, children.hidden);
      });
      fragment.appendChild(children);
      // 默认折叠（config.json: outline.defaultCollapsed）
      if (CONFIG.outline.defaultCollapsed) setOutlineChildrenVisible(toggle, children, false);
    } else {
      const spacer = document.createElement('span');
      spacer.className = 'outline-toggle-spacer';
      row.appendChild(spacer);
      row.appendChild(createOutlineButton(item, depth));
      fragment.appendChild(row);
    }
  }
  return fragment;
}

/** 设置某一组折叠状态（visible=true 展开） */
function setOutlineChildrenVisible(toggle, children, visible) {
  children.hidden = !visible;
  toggle.textContent = visible ? '▾' : '▸';
  toggle.setAttribute('aria-expanded', String(visible));
  toggle.classList.toggle('is-collapsed', !visible);
}

/** 一键折叠 / 一键展开；同时折叠后滚回顶部，方便从第一项开始看的层级 */
function setAllOutlineExpanded(expanded) {
  const toggles = [...els.outlineList.querySelectorAll('.outline-toggle')];
  for (const toggle of toggles) {
    const children = toggle.closest('.outline-row')?.nextElementSibling;
    if (children?.classList.contains('outline-children')) {
      setOutlineChildrenVisible(toggle, children, expanded);
    } else {
      toggle.textContent = expanded ? '▾' : '▸';
      toggle.setAttribute('aria-expanded', String(expanded));
      toggle.classList.toggle('is-collapsed', !expanded);
    }
  }
  if (!expanded) els.outlineList.scrollTop = 0;
}

async function loadOutline() {
  if (outlineLoading) return;
  outlineLoading = true;
  els.outlineList.replaceChildren(createOutlineMessage('加载中…'));
  try {
    const items = await engine.getOutline();
    outlineLoaded = true;
    if (!items.length) {
      els.outlineList.replaceChildren(createOutlineMessage('此 PDF 没有目录'));
      return;
    }
    els.outlineList.replaceChildren(renderOutlineItems(items, 0));
  } catch (error) {
    console.error('[pdf] 读取目录失败', error);
    els.outlineList.replaceChildren(
      createOutlineMessage(`读取目录失败：${error?.message || error}`)
    );
  } finally {
    outlineLoading = false;
  }
}

async function toggleOutline() {
  if (els.outlinePanel.hidden) {
    els.outlinePanel.hidden = false;
    if (!outlineLoaded) await loadOutline();
  } else {
    els.outlinePanel.hidden = true;
  }
}

/* ---------- 工具栏事件 ---------- */

els.outlineBtn.addEventListener('click', () => {
  void toggleOutline();
});
els.outlineClose.addEventListener('click', () => {
  els.outlinePanel.hidden = true;
});
els.outlineCollapseAll?.addEventListener('click', () => setAllOutlineExpanded(false));
els.outlineExpandAll?.addEventListener('click', () => setAllOutlineExpanded(true));
window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !els.outlinePanel.hidden) els.outlinePanel.hidden = true;
});

els.prevBtn.addEventListener('click', () => viewer.goToPage(viewer.currentPage - 1));
els.nextBtn.addEventListener('click', () => viewer.goToPage(viewer.currentPage + 1));

els.jumpBtn.addEventListener('click', () => {
  const value = Number.parseInt(els.pageInput.value, 10);
  if (Number.isNaN(value)) return;
  viewer.goToPage(value);
  els.pageInput.value = '';
});

els.pageInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    els.jumpBtn.click();
  }
});

els.zoomInBtn.addEventListener('click', () => {
  void viewer.zoomIn();
});
els.zoomOutBtn.addEventListener('click', () => {
  void viewer.zoomOut();
});
els.fitWidthBtn.addEventListener('click', () => {
  void viewer.fitWidth();
});
els.fitHeightBtn.addEventListener('click', () => {
  void viewer.fitHeight();
});

els.layoutMode.addEventListener('change', async () => {
  await viewer.setLayout(els.layoutMode.value);
  quickScrollbar?.refresh();
  syncToolbar();
});

/* ---------- 打开 PDF（对话框 / 操作系统 / 拖拽 统一入口） ---------- */

/** 未存模式下待执行的打开请求：{kind:'dialog'} | {kind:'path', path} | {kind:'file', file} */
let pendingOpenRequest = null;

function showUnsavedDialog(request) {
  pendingOpenRequest = request;
  if (els.unsavedDialog) els.unsavedDialog.hidden = false;
}

function hideUnsavedDialog() {
  if (els.unsavedDialog) els.unsavedDialog.hidden = true;
}

async function waitForIdle() {
  while (pdfBusy || modeController.busy || exportInFlight) {
    await new Promise((resolve) => window.setTimeout(resolve, 80));
  }
}

/** 打开队列：启动示例文档、对话框打开、外部打开都串行执行，避免互相踩状态 */
function enqueueOpen(task) {
  const job = () => waitForIdle().then(task);
  const run = openQueue.then(job, job);
  openQueue = run.catch(() => undefined);
  return run;
}

async function openFileFromPlatform(file, { skipProbe = false } = {}) {
  if (!file?.arrayBuffer) throw new Error('没有读到 PDF 数据');
  if (file.path && currentFilePath && documentPathKey(file.path) === documentPathKey(currentFilePath)) {
    setStatus('该文档已经打开');
    return false;
  }
  if (!skipProbe && file.path && platform.isTauri && (await probeOtherInstance(file.path))) {
    setStatus('该文档已打开');
    return false;
  }
  const name = file.name || platform.getBaseName(file.path) || '文档.pdf';
  return openBuffer(file.arrayBuffer, name, { path: file.path || null });
}

async function openFromDialog() {
  try {
    const file = await platform.openPdfFromDialog();
    if (!file) {
      setStatus('已取消打开');
      return false;
    }
    return await openFileFromPlatform(file);
  } catch (error) {
    console.error('[open] 打开文件失败', error);
    setStatus(`打开失败：${error?.message || error}`);
    return false;
  }
}

async function openFromPath(path, options = {}) {
  try {
    const file = await platform.openPdfFromPath(path);
    if (!file) {
      setStatus('没有读到文件内容');
      return false;
    }
    return await openFileFromPlatform(file, options);
  } catch (error) {
    console.error('[open] 读取文件失败', error);
    setStatus(`打开失败：${error?.message || error}`);
    return false;
  }
}

async function runOpenRequest(request) {
  if (!request) return false;
  if (request.kind === 'file') {
    try {
      return await openFileFromPlatform(request.file);
    } catch (error) {
      console.error('[open] 读取外部文件失败', error);
      setStatus(`打开失败：${error?.message || error}`);
      return false;
    }
  }
  if (request.kind === 'path') return openFromPath(request.path);
  return openFromDialog();
}

/** 所有“打开”入口先经过这里：有未存修改就先让用户决定 */
function requestOpen(request) {
  if (hasUnsavedChanges()) {
    showUnsavedDialog(request);
    return;
  }
  // 文件选择器需要用户手势：保存/切换模式期间直接提示；OS/拖拽请求已经拿到字节，排队即可
  if ((pdfBusy || modeController.busy || exportInFlight) && request?.kind === 'dialog') {
    setStatus('正在处理当前文档，请稍候再打开新文件');
    return;
  }
  void enqueueOpen(() => runOpenRequest(request));
}

async function handleUnsavedChoice(choice) {
  const request = pendingOpenRequest;
  pendingOpenRequest = null;
  hideUnsavedDialog();
  if (!request || choice === 'cancel') return;

  if (choice === 'save') {
    setStatus('正在保存当前文档…');
    const saved = await saveCurrentDocument();
    if (!saved) {
      setStatus('保存当前文档失败，已取消打开新文件');
      return;
    }
    setStatus('当前文档已保存，正在打开新文件…');
  }
  await enqueueOpen(() => runOpenRequest(request));
}

/* ---------- 关闭窗口：保存并关闭 / 舍弃 / 取消 ---------- */

function showCloseDialog() {
  if (els.closeDialog) els.closeDialog.hidden = false;
}

function hideCloseDialog() {
  if (els.closeDialog) els.closeDialog.hidden = true;
}

/**
 * 原生关闭事件（点窗口 X / Alt+F4）先经过这里。
 * 返回 true 才会真正关闭；有未保存修改时拦截并弹出三选一。
 */
function handleWindowCloseRequest() {
  // destroy() 自身可能再次触发 close-requested，必须放行，否则永远关不掉
  if (windowClosing) return true;

  if (pdfBusy || exportInFlight) {
    setStatus('正在处理当前文档，请稍候再关闭');
    return false;
  }
  if (!hasUnsavedChanges()) return true;

  showCloseDialog();
  return false;
}

/** 舍弃：直接退出，不保存 */
async function closeWindowNow() {
  windowClosing = true;
  hideCloseDialog();
  const closed = await platform.closeWindow();
  if (!closed) {
    windowClosing = false;
    setStatus('无法自动关闭窗口，请手动关闭');
    showCloseDialog();
  }
}

/** 保存并关闭：全屏遮罩 → 写回 PDF → 成功后自动退出；失败/取消则留在窗口 */
async function saveAndCloseWindow() {
  if (pdfBusy || exportInFlight) return;
  hideCloseDialog();

  try {
    const saved = await saveCurrentDocument({ fullScreen: true });
    if (!saved) {
      await modeController.hideBusyOverlay();
      setStatus('保存未完成，窗口保持打开');
      showCloseDialog();
      return;
    }

    windowClosing = true;
    const closed = await platform.closeWindow();
    if (!closed) {
      windowClosing = false;
      await modeController.hideBusyOverlay();
      setStatus('已保存，但无法自动关闭窗口');
      showCloseDialog();
    }
  } catch (error) {
    console.error('[close] 保存并关闭失败', error);
    windowClosing = false;
    await modeController.hideBusyOverlay();
    setStatus(`保存失败：${error?.message || error}`);
    showCloseDialog();
  }
}

/** 来自 Rust `open-pdf` 事件（macOS）/ 原生拖放的文件（已由适配器读成 ArrayBuffer） */
function handleExternalOpen(file, error) {
  if (error) {
    console.error('[open] 操作系统打开文件失败', error);
    setStatus(`打开文件失败：${error?.message || error}`);
    return;
  }
  if (!file) return;
  // 重复双击同一个文件时只聚焦窗口，不重新加载（避免丢掉当前视图/未保存状态判断）
  if (file.path && currentFilePath && file.path === currentFilePath && !hasUnsavedChanges()) {
    setStatus('该文档已经打开');
    return;
  }
  if (!startupDone) externalOpenDuringStartup = true;
  requestOpen({ kind: 'file', file });
}

// 从外部拖入 PDF 打开（Web 端；Tauri 的原生拖放走 platform.onFileDrop）
let dragDepth = 0;
window.addEventListener('dragenter', (event) => {
  if (platform.isTauri) return;
  if (!event.dataTransfer?.types?.includes('Files')) return;
  dragDepth += 1;
  document.body.classList.add('is-file-dragging');
});
window.addEventListener('dragover', (event) => {
  if (platform.isTauri) return;
  if (!event.dataTransfer?.types?.includes('Files')) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = hasUnsavedChanges() ? 'none' : 'copy';
});
window.addEventListener('dragleave', (event) => {
  if (platform.isTauri) return;
  if (!event.dataTransfer?.types?.includes('Files')) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) document.body.classList.remove('is-file-dragging');
});
window.addEventListener('drop', async (event) => {
  if (platform.isTauri) return;
  if (!event.dataTransfer?.files?.length) return;
  event.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('is-file-dragging');
  const file = [...event.dataTransfer.files].find(
    (candidate) => candidate.type === 'application/pdf' || /\.pdf$/i.test(candidate.name)
  );
  if (!file) {
    setStatus('仅支持拖入 PDF 文件');
    return;
  }
  if (hasUnsavedChanges()) {
    setStatus('当前文档有未存修改，已拒绝拖入打开。请先保存或使用“打开 PDF”处理。');
    return;
  }
  try {
    const buffer = await file.arrayBuffer();
    await openBuffer(buffer, file.name, { path: null });
  } catch (error) {
    console.error('[pdf] 拖入文件读取失败', error);
    setStatus(`读取文件失败：${error?.message || error}`);
  }
});

els.openBtn.addEventListener('click', () => {
  if (pdfBusy || modeController.busy) return;
  requestOpen({ kind: 'dialog' });
});

els.unsavedNewTab?.addEventListener('click', async () => {
  hideUnsavedDialog();
  pendingOpenRequest = null;
  if (platform.isTauri) {
    const opened = await platform.newWindow();
    if (!opened) setStatus('无法打开新窗口');
    return;
  }
  // 新标签页沿用当前窗口 URL；当前页面的未存内容保持不动
  const opened = await platform.newWindow();
  if (!opened) setStatus('浏览器阻止了新标签页，请允许弹出窗口后重试');
});
els.unsavedSaveOpen?.addEventListener('click', () => {
  void handleUnsavedChoice('save');
});
els.unsavedDiscardOpen?.addEventListener('click', () => {
  void handleUnsavedChoice('discard');
});
els.unsavedCancel?.addEventListener('click', () => {
  void handleUnsavedChoice('cancel');
});
els.closeSave?.addEventListener('click', () => {
  void saveAndCloseWindow();
});
els.closeDiscard?.addEventListener('click', () => {
  void closeWindowNow();
});
els.closeCancel?.addEventListener('click', () => {
  hideCloseDialog();
});
els.deletePageCancel?.addEventListener('click', () => {
  hideDeletePageDialog();
});
els.deletePageConfirm?.addEventListener('click', () => {
  const page = pendingDeletePage;
  hideDeletePageDialog();
  if (page > 0) void deleteCurrentPage(page);
});
window.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if (els.deletePageDialog && !els.deletePageDialog.hidden) {
    hideDeletePageDialog();
    return;
  }
  // 关闭确认优先于“打开新文件”的确认
  if (els.closeDialog && !els.closeDialog.hidden) {
    hideCloseDialog();
    return;
  }
  if (els.unsavedDialog && !els.unsavedDialog.hidden) {
    void handleUnsavedChoice('cancel');
  }
});

// 批注模式下画布/页面区域禁用浏览器右键菜单（设置面板等输入框不在此范围）
els.viewer.addEventListener('contextmenu', (event) => {
  if (modeController.isAnnotating) event.preventDefault();
});

// 未存模式下重载/关闭浏览器/关闭标签页：交给浏览器原生“离开此页面？”提示
window.addEventListener('beforeunload', (event) => {
  // 已经通过三选一确认关闭（含舍弃/保存并关闭）时，不再让 beforeunload 二次拦截
  if (windowClosing || !hasUnsavedChanges()) return;
  event.preventDefault();
  // 旧版 Chrome 需要 returnValue；现代浏览器显示通用确认框
  event.returnValue = '';
});

// 快捷键：Ctrl/Cmd+S 保存，Ctrl/Cmd+Shift+S 或 Ctrl/Cmd+Alt+S 另存为，Ctrl/Cmd+O 打开
window.addEventListener('keydown', (event) => {
  if (!(event.ctrlKey || event.metaKey)) return;
  const key = event.key.toLowerCase();
  if (key === 's') {
    event.preventDefault();
    // 某些 WebView2 会把 Ctrl+Shift+S 当成浏览器“另存为网页”吞掉，Alt 组合作为兜底
    void saveCurrentDocument({ saveAs: event.shiftKey || event.altKey });
  } else if (!event.altKey && key === 'o') {
    event.preventDefault();
    requestOpen({ kind: 'dialog' });
  }
});

// 浏览 / 批注模式切换（遮罩、状态恢复、大图资源释放都在 mode-controller.js 里）
// 阶段七：从批注模式退出时先静默保存批注，再用新 PDF 重载浏览模式。
els.annotateBtn.addEventListener('click', () => {
  if (pdfBusy || modeController.busy) return;
  if (!modeController.isAnnotating && isWelcomeDocument) {
    // 默认 Welcome 文档不是用户 PDF：改为选择比例新建批注文档。
    window.dispatchEvent(new CustomEvent('wutong:new-document-request'));
    return;
  }
  if (modeController.isAnnotating) {
    void exitAnnotateWithSilentSave();
  } else {
    // 阶段八：导入外部批注/干净底图与模式切换共用同一个遮罩（只加载一次）
    void modeController.enter({ beforeSwitch: prepareStage8ForAnnotate });
  }
});

// 阶段八：批注模式插入空白页 / 删除当前页
els.insertBlankBtn?.addEventListener('click', () => {
  // 插入期间连续点击排队，不丢用户操作，也不并发改页号
  if (pageStructureBusy) {
    queuedInsertPages += 1;
    return;
  }
  void insertBlankPageAfterCurrent();
});
els.deletePageBtn?.addEventListener('click', () => {
  requestDeleteCurrentPage();
});

// 导出：写回 PDF 并下载（保持当前模式与内存笔迹不变）
els.exportBtn.addEventListener('click', () => {
  void exportEditedPdf();
});

/* ---------- 窗口尺寸变化：防抖 300ms 后静默重排 ---------- */
let resizeTimer = 0;

function scheduleRelayout() {
  if (viewer.pageCount === 0) return;
  clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(() => {
    // 窗口变化只重排尺寸；先记录当前滚动位置，避免锚点落到页面顶部后
    // 把 PDF 强行拉到窗口顶端（顶部避让工具栏的留白会失效）
    const viewState = viewer.captureViewState();
    void viewer.relayout().then(() => viewer.restoreViewState(viewState));
  }, 300);
}

window.addEventListener('resize', scheduleRelayout);

if (typeof ResizeObserver !== 'undefined') {
  let isFirstCallback = true;
  const observer = new ResizeObserver(() => {
    if (isFirstCallback) {
      isFirstCallback = false;
      return;
    }
    scheduleRelayout();
  });
  observer.observe(els.viewer);
}

/* ---------- 启动 ---------- */
if (els.layoutMode) els.layoutMode.value = CONFIG.viewer.layout;
// 桌面端多实例：未保存弹窗里的“新开一个标签页”对应“打开新窗口”
if (platform.isTauri && els.unsavedNewTab) {
  els.unsavedNewTab.hidden = false;
  els.unsavedNewTab.textContent = '打开新窗口';
}
syncToolbar();
syncRotateTitle();
startApplication();

/**
 * 启动顺序：
 * 1. 先建立打开队列（冷启动文件优先，其次示例文档）；
 * 2. 注册外部打开监听（macOS open 事件 / 拖拽）并通知 Rust 前端已就绪；
 * 3. 启动期间收到外部打开请求时跳过示例文档，避免白加载一份大 PDF。
 */
function startApplication() {
  openQueue = (async () => {
    const initialPath = await platform.getInitialFileFromOS();
    if (initialPath) {
      // 同一文件已经开在别的窗口：直接聚焦那个窗口并退出本次新窗口
      if (platform.isTauri && (await probeOtherInstance(initialPath))) {
        setStatus('该文档已打开');
        await platform.closeWindow();
        return false;
      }
      const opened = await openFromPath(initialPath, { skipProbe: true });
      if (opened) return true;
    }
    if (externalOpenDuringStartup) return false;
    try {
      await openUrl(TEST_PDF_URL, 'Welcome.pdf', { isWelcome: true });
    } catch (error) {
      console.warn('[pdf] 示例文件读取失败，退回 URL 直连（此路径不保留文件种子）', error);
      isWelcomeDocument = true;
      isNewDocument = false;
      await openSource(TEST_PDF_URL, 'Welcome.pdf');
    }
    return true;
  })();

  const finishStartup = () => {
    startupDone = true;
    // Web 端首屏加载层等这个事件；Tauri 端没有监听者，不影响原有流程
    try {
      window.dispatchEvent(new Event('wutong:app-ready'));
    } catch {
      // 忽略环境不支持 Event 的极端情况
    }
  };
  openQueue.then(finishStartup, finishStartup);

  // 先 listen 再 frontend_ready 的时序由适配器保证；这里不 await，避免阻塞启动文档
  registerPlatformLifecycle();
  return openQueue;
}

/** 注册平台生命周期事件：外部打开（macOS）、拖拽、关闭确认。Web 端都是无副作用的空实现。 */
function registerPlatformLifecycle() {
  Promise.resolve(platform.onFileOpenFromOS(handleExternalOpen)).catch((error) => {
    console.warn('[open] 注册外部打开监听失败', error);
  });
  Promise.resolve(platform.onFileDrop(handleExternalOpen)).catch((error) => {
    console.warn('[open] 注册拖拽监听失败', error);
  });
  Promise.resolve(platform.onCloseRequested(handleWindowCloseRequest)).catch((error) => {
    console.warn('[app] 注册关闭确认失败', error);
  });
}

// 对外应用接口：新 UI 只依赖这个对象，不直接摸引擎内部状态
export const pdfApp = {
  engine,
  viewer,
  mode: modeController,
  annotator,
  toolbar: annotateToolbar,
  documentStore,
  pdfWriter,
  config: CONFIG,
  version: CONFIG.about?.version || '0.1.0',
  platform,
  get currentFilePath() {
    return currentFilePath;
  },
  get isWelcomeDocument() {
    return isWelcomeDocument;
  },
  createNewAnnotationDocument,
  /** UI 统一入口：打开 / 保存 / 另存为。平台差异在 adapters 内分流。 */
  openFileDialog: () => requestOpen({ kind: 'dialog' }),
  saveFile: () => saveCurrentDocument({ saveAs: false }),
  saveFileAs: () => saveCurrentDocument({ saveAs: true }),
  savePdf: saveCurrentDocument,
  openFile: openFromPath,
  savePdfAs: saveEditedPdfAs,
  exportPdf: exportEditedPdf,
  get search() {
    return search;
  },
  getDocumentMetadata: () => ({ ...documentInfo }),
  setDocumentMetadata: (info = {}) => {
    documentInfo = normalizeDocumentInfo({ ...documentInfo, ...info });
    documentMetadataTouched = true;
    // 属性修改属于未保存内容，关闭/打开新文件时同样需要提示
    structureRevision += 1;
    structureDirty = true;
    updateExportButton();
  },
};

// 调试出口：保留给控制台/自动化测试
window.__pdfApp = pdfApp;
