/**
 * ui-bindings.js — 新 UI 与底层业务/引擎之间唯一的 DOM 适配层。
 * 新 UI 的 DOM 查询、事件绑定、状态同步只在这个文件里处理。
 * 底层引擎不感知新 UI 的选择器；旧节点仅通过 legacy-bridge 兼容。
 */

import { getLanguageOptions, getLocale, setLanguage } from '../core/i18n.js';
import {
  createPlaceholderImageAnnotation,
  isSupportedImageFile,
  preloadPlaceholderImage,
  readImageFile,
} from '../core/image-source-adapter.js';

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

function safeOn(el, type, handler, options) {
  if (el) el.addEventListener(type, handler, options);
}

export function initUiBindings(app) {
  const legacy = $('#legacy-ui');
  const legacyEl = (id) => document.getElementById(id);
  const clickLegacy = (id) => legacyEl(id)?.click();
  const body = document.body;

  /* ---------------- 新 UI 关键节点 ---------------- */
  const ui = {
    pageTxt: $('#pageTxt'),
    zoomTxt: $('#zoomTxt'),
    menuZoomVal: $('#menuZoomVal'),
    annotLong: $('#annotLong'),
    annotShort: $('#annotShort'),
    btnAnnot: $('#btnAnnot'),
    btnOpen: $('#btnOpen'),
    btnToc: $('#btnToc'),
    btnPrev: $('#btnPrev'),
    btnNext: $('#btnNext'),
    btnPageNum: $('#btnPageNum'),
    btnView: $('#btnView'),
    viewTxt: $('#viewTxt'),
    viewMenu: $('#viewMenu'),
    zoomMenu: $('#zoomMenu'),
    zoomSlider: $('#zoomSlider'),
    zoomSliderVal: $('#zoomSliderVal'),
    menuViewMode: $('#menuViewMode'),
    btnZoomIn: $('#btnZoomIn'),
    btnZoomOut: $('#btnZoomOut'),
    btnZoomVal: $('#btnZoomVal'),
    btnRotate: $('#btnRotate'),
    btnSave: $('#btnSave'),
    btnFullscreen: $('#btnFullscreen'),
    btnMore: $('#btnMore'),
    topMoreMenu: $('#topMoreMenu'),
    jumpPanel: $('#jumpPanel'),
    jumpInput: $('#jumpInput'),
    jumpSlider: $('#jumpSlider'),
    jumpSliderVal: $('#jumpSliderVal'),
    btnJumpGo: $('#btnJumpGo'),
    newDocPanel: $('#newDocPanel'),
    searchPanel: $('#searchPanel'),
    searchInput: $('#searchInput'),
    btnSearchGo: $('#btnSearchGo'),
    swCase: $('#swCase'),
    btnPrevHit: $('#btnPrevHit'),
    btnNextHit: $('#btnNextHit'),
    hitInfo: $('#hitInfo'),
    toast: $('#toast'),
    panel: $('#panel'),
    pTitle: $('#pTitle'),
    tocDrawer: $('#tocDrawer'),
    tocScrim: $('#tocScrim'),
    tocBody: $('#tocDrawer .toc-body'),
    dockMain: $('#dockMain'),
    dockItems: $$('#dockMain .item'),
    indWrap: $('#indWrap'),
    moreMenu: $('#moreMenu'),
    moreBtn: $('#moreBtn'),
    moreItems: $$('#moreMenu .more-item'),
    bottomActs: $$('.bottom > .dock.side .act'),
    imageInput: $('#imageInput'),
  };

  const state = {
    searchCase: false,
    toastTimer: 0,
    lastStatus: '',
    tocLoaded: false,
    outline: [],
    panelTool: null,
    syncing: false,
    lastSyncSignature: '',
    initialScrollDone: false,
    lastTotal: 0,
    dockDragging: false,
    lastDockIndex: -1,
    lastDockWidth: 0,
    dockWidth: 0,
    dockMoveTimer: 0,
    viewMenuAnchor: null,
    zoomMenuAnchor: null,
    jumpAnchor: null,
    searchAnchor: null,
    lastTool: null,
    colorSources: { pen: null, highlighter: null },
    customColors: { pen: null, highlighter: null },
    eyedropColors: { pen: null, highlighter: null },
    lastDocName: '',
    docResetTimer: 0,
    forceTopUntil: 0,
    clearConfirmTimer: 0,
  };

  const DOCK_ITEM_COUNT = Math.max(1, ui.dockItems.length || 5);
  function dockItemWidth() {
    if (!ui.dockMain) return 0;
    return (ui.dockMain.clientWidth - 16) / DOCK_ITEM_COUNT;
  }
  let dockController = null;
  function setDockIndicator(index, animate = true, force = false) {
    // 由 Four-mode Dock 控制器接管（1:1 移植 dock.html 的 --tx/--pl/--pr 胶囊动效）
    if (dockController) dockController.sync(index, animate, force);
  }

  function showToast(text, ms = 2200, color = null) {
    if (!ui.toast) return;
    layoutFloats();
    clearTimeout(state.toastTimer);
    state.toastTimer = 0;
    if (color) {
      ui.toast.replaceChildren();
      const chip = document.createElement('span');
      chip.className = 'toast-color';
      chip.style.background = color;
      const label = document.createElement('span');
      label.textContent = text;
      ui.toast.append(chip, label);
    } else {
      ui.toast.textContent = text;
    }
    ui.toast.classList.add('show');
    if (ms > 0) {
      state.toastTimer = window.setTimeout(() => ui.toast.classList.remove('show'), ms);
    }
  }

  function hideToast() {
    clearTimeout(state.toastTimer);
    state.toastTimer = 0;
    ui.toast?.classList.remove('show');
  }

  function clampNumber(value, min, max) {
    return Math.min(Math.max(value, min), max);
  }

  function isVisibleElement(element) {
    if (!element || !element.isConnected) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 1 && rect.height > 1;
  }

  function resolveAnchor(anchor, fallback = ui.btnMore) {
    if (isVisibleElement(anchor)) return anchor;
    if (isVisibleElement(fallback)) return fallback;
    return null;
  }

  /**
   * 顶部二级菜单统一位置规则：水平中心对齐触发按钮的水平中心；窄屏回退到“更多”按钮。
   * translateX=true 用于本身带 translateX(-50%) 的 .panel；菜单类则直接计算 left。
   */
  function positionCentered(menu, anchor, { setTop = true, offset = 8, translateX = false } = {}) {
    if (!menu || !anchor) return;
    const width = menu.offsetWidth || 0;
    const height = menu.offsetHeight || 0;
    if (!width) return;
    const rect = anchor.getBoundingClientRect();
    const center = rect.left + rect.width / 2;
    const margin = 8;
    if (translateX) {
      menu.style.left = `${Math.round(
        clampNumber(center, width / 2 + margin, window.innerWidth - width / 2 - margin)
      )}px`;
    } else {
      menu.style.left = `${Math.round(
        clampNumber(center - width / 2, margin, window.innerWidth - width - margin)
      )}px`;
    }
    menu.style.right = 'auto';
    if (setTop) {
      let top = rect.bottom + offset;
      if (height) top = Math.min(top, window.innerHeight - margin - height);
      menu.style.top = `${Math.round(Math.max(margin, top))}px`;
    }
  }

  /** 让所有浮层跟随各自触发按钮；窗口尺寸/菜单内容变化时也会重算 */
  function layoutFloats() {
    const topArea = document.querySelector('.top-area');
    if (!topArea) return;
    state.dockWidth = dockItemWidth();
    const topRect = topArea.getBoundingClientRect();
    if (ui.topMoreMenu?.classList.contains('open')) {
      positionCentered(ui.topMoreMenu, resolveAnchor(ui.btnMore), { offset: 8 });
    }
    if (ui.toast) ui.toast.style.top = `${topRect.bottom + 14}px`;
    if (ui.viewMenu?.classList.contains('open')) {
      positionCentered(ui.viewMenu, resolveAnchor(state.viewMenuAnchor, ui.btnMore), { offset: 8 });
    }
    if (ui.zoomMenu?.classList.contains('open')) {
      positionCentered(ui.zoomMenu, resolveAnchor(state.zoomMenuAnchor, ui.btnMore), { offset: 8 });
    }
    if (ui.jumpPanel?.classList.contains('open')) {
      positionCentered(ui.jumpPanel, resolveAnchor(state.jumpAnchor, ui.btnMore), {
        offset: 10,
        translateX: true,
      });
    }
    if (ui.newDocPanel?.classList.contains('open')) {
      positionCentered(ui.newDocPanel, ui.btnAnnot, { offset: 10, translateX: true });
    }
    if (ui.searchPanel?.classList.contains('open')) {
      positionCentered(ui.searchPanel, resolveAnchor(state.searchAnchor, ui.btnMore), {
        offset: 10,
        translateX: true,
      });
    }
    if (ui.moreMenu?.classList.contains('open')) {
      positionCentered(ui.moreMenu, resolveAnchor(ui.moreBtn, null), { setTop: false });
    }
  }

  function positionViewMenu() {
    positionCentered(ui.viewMenu, resolveAnchor(state.viewMenuAnchor, ui.btnMore), { offset: 8 });
  }

  function openViewMenu(anchor = ui.btnView) {
    closePanels();
    state.viewMenuAnchor = anchor;
    ui.viewMenu?.classList.add('open');
    ui.btnView?.classList.add('on');
    requestAnimationFrame(() => layoutFloats());
  }

  function closeViewMenu() {
    ui.viewMenu?.classList.remove('open');
    ui.btnView?.classList.remove('on');
  }

  function syncZoomSlider() {
    if (!ui.zoomSlider) return;
    const percent = Math.round(app.viewer.zoomPercent || 100);
    if (document.activeElement !== ui.zoomSlider) ui.zoomSlider.value = String(percent);
    if (ui.zoomSliderVal) ui.zoomSliderVal.textContent = `${percent}%`;
  }

  function openZoomMenu(anchor = ui.btnZoomVal) {
    closePanels();
    state.zoomMenuAnchor = anchor;
    syncZoomSlider();
    ui.zoomMenu?.classList.add('open');
    ui.btnZoomVal?.classList.add('on');
    requestAnimationFrame(() => layoutFloats());
  }

  function closeZoomMenu() {
    ui.zoomMenu?.classList.remove('open');
    ui.btnZoomVal?.classList.remove('on');
  }

  /* ---------------- 全屏 / 关于 / 文档属性 ---------------- */

  async function toggleFullscreen() {
    const active = !!(await app.platform?.isFullscreen?.());
    const ok = await app.platform?.setFullscreen?.(!active);
    if (!ok) {
      showToast('无法切换全屏');
      return;
    }
    syncFullscreenUi(!active);
  }

  function syncFullscreenUi(active) {
    const on = !!active;
    ui.btnFullscreen?.classList.toggle('on', on);
    if (ui.btnFullscreen) ui.btnFullscreen.title = on ? '退出全屏' : '全屏';
    const label = document.querySelector('#topMoreMenu [data-act="fullscreen"] span');
    if (label) label.textContent = on ? '退出全屏' : '全屏';
  }

  document.addEventListener('fullscreenchange', () => {
    syncFullscreenUi(!!document.fullscreenElement);
  });
  Promise.resolve(app.platform?.isFullscreen?.()).then((value) => syncFullscreenUi(!!value)).catch(() => {});

  function renderAboutFromConfig() {
    const about = app.config?.about || {};
    const title = document.getElementById('about-title');
    if (title) title.textContent = about.title || '关于';
    const name = document.getElementById('aboutName');
    if (name) name.textContent = about.name || '梧桐 PDF';
    const logo = document.getElementById('aboutLogo');
    if (logo) {
      logo.src = about.icon || 'icon.webp';
      logo.alt = about.iconAlt || '';
    }
    const version = document.getElementById('aboutVersion');
    if (version) {
      version.textContent = `${about.versionLabel || '版本'} ${about.version || app.version || '0.1.0'}`;
    }
    const linksEl = document.getElementById('aboutLinks');
    if (linksEl) {
      const links = Array.isArray(about.links) ? about.links : [];
      linksEl.setAttribute('aria-label', about.linksLabel || '相关链接');
      linksEl.replaceChildren();
      for (const link of links) {
        if (!link || typeof link.label !== 'string' || typeof link.url !== 'string') continue;
        const anchor = document.createElement('a');
        anchor.className = 'about-link';
        anchor.href = link.url;
        anchor.target = '_blank';
        anchor.rel = 'noopener noreferrer';
        anchor.textContent = link.label;
        linksEl.appendChild(anchor);
      }
      const hasLinks = linksEl.childElementCount > 0;
      linksEl.hidden = !hasLinks;
      linksEl.style.display = hasLinks ? '' : 'none';
    }
    const close = document.getElementById('about-close');
    if (close) close.textContent = about.closeLabel || '关闭';
    const menuLabel = document.querySelector('#topMoreMenu [data-act="about"] span');
    if (menuLabel) menuLabel.textContent = about.menuLabel || '关于';
  }

  renderAboutFromConfig();
  syncLanguageValue();
  window.addEventListener('wutong:languagechange', syncLanguageValue);

  function openAboutDialog() {
    renderAboutFromConfig();
    const dialog = document.getElementById('about-dialog');
    if (dialog) dialog.hidden = false;
  }

  function closeDialogById(id) {
    const dialog = document.getElementById(id);
    if (dialog) dialog.hidden = true;
  }

  function pdfDateToInput(raw) {
    if (!raw) return '';
    const match = String(raw).match(/^D:(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?/);
    if (match) {
      const [, year, month = '01', day = '01', hour = '00', minute = '00'] = match;
      return `${year}-${month}-${day}T${hour}:${minute}`;
    }
    const date = new Date(raw);
    if (Number.isNaN(date.getTime())) return '';
    const pad = (value) => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
      date.getHours()
    )}:${pad(date.getMinutes())}`;
  }

  function inputToIso(value) {
    if (!value) return '';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '' : date.toISOString();
  }

  async function openDocumentProperties() {
    const dialog = document.getElementById('properties-dialog');
    if (!dialog) return;
    let info = app.getDocumentMetadata?.() || {};
    if (!info || !Object.keys(info).length) {
      try {
        info = (await app.engine.getMetadata?.()) || {};
      } catch (error) {
        console.warn('[properties] 读取文档属性失败', error);
      }
    }
    const set = (id, value) => {
      const input = document.getElementById(id);
      if (input) input.value = value == null ? '' : String(value);
    };
    set('propTitle', info.title);
    set('propAuthor', info.author);
    set('propSubject', info.subject);
    set('propKeywords', info.keywords);
    set('propCreator', info.creator);
    set('propProducer', info.producer);
    set('propCreation', pdfDateToInput(info.creationDate));
    set('propModification', pdfDateToInput(info.modificationDate));
    dialog.hidden = false;
  }

  function saveDocumentProperties() {
    const value = (id) => document.getElementById(id)?.value ?? '';
    app.setDocumentMetadata?.({
      title: value('propTitle'),
      author: value('propAuthor'),
      subject: value('propSubject'),
      keywords: value('propKeywords'),
      creator: value('propCreator'),
      producer: value('propProducer'),
      creationDate: inputToIso(value('propCreation')),
      modificationDate: inputToIso(value('propModification')),
    });
    closeDialogById('properties-dialog');
    showToast('文档属性已更新，将在保存时写入 PDF');
  }

  /* ---------------- 参考线 ---------------- */

  const GUIDE_KEY = 'wutong-guides';
  const GUIDE_COLORS = ['#8a8f98', '#ff3b30', '#ff9500', '#34c759', '#007aff', '#af52de'];
  let guideSyncRaf = 0;
  const EYEDROPPER_SVG =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15.2 5.2 18.8 8.8"/><path d="M17 3.4a2.4 2.4 0 0 1 3.4 3.4l-1.5 1.5-3.4-3.4 1.5-1.5Z"/><path d="M15.5 6.7 6.3 15.9 4 20l4.1-2.3 9.2-9.2"/><circle cx="5.6" cy="18.4" r=".7" fill="currentColor" stroke="none"/></svg>';
  const guideState = {
    enabled: false,
    thickness: 1,
    spacing: 32,
    color: '#8a8f98',
    colorSource: 'preset',
    customColor: null,
    eyedropColor: null,
    opacity: 0.25,
    density: 1,
  };
  try {
    const saved = JSON.parse(localStorage.getItem(GUIDE_KEY) || 'null');
    if (saved && typeof saved === 'object') {
      Object.assign(guideState, saved);
      // 旧版本默认是红色且没有 colorSource；迁移到新的默认灰色内置色。
      if (!saved.colorSource && saved.color === '#ff3b30') guideState.color = '#8a8f98';
    }
    if (guideState.colorSource !== 'custom' && guideState.colorSource !== 'eyedropper') {
      guideState.colorSource = GUIDE_COLORS.includes(String(guideState.color).toLowerCase()) ? 'preset' : 'custom';
    }
  } catch {
    // 忽略损坏的本地记录
  }

  /**
   * 参考线几何缓存（#pages 坐标系，页面几何只在真正重排后读取一次）：
   *   layers[i] = { layer, page: {left, top, width, height}, applied: {near, key} }
   * origin 是 #pages 左上角在滚动内容坐标（scrollLeft/scrollTop 的基准）里的位置。
   * 滚动时只读 scrollTop/Left 与 clientWidth/Height，就能得到视口在 #pages 坐标系
   * 里的窗口，不再对每个页面/图层调用 getBoundingClientRect，也不读写交错。
   */
  const guideCache = {
    ready: false,
    layers: [],
    origin: { x: 0, y: 0 },
    count: -1,
    layout: '',
    mode: null,
    scale: 0,
    lastWindow: '',
  };

  const invalidateGuideLayout = () => {
    guideCache.ready = false;
    guideCache.lastWindow = '';
  };

  /** 当前 viewer.scale（下限兜底与 100% 实际尺寸的 CSS_UNITS 一致） */
  const guideScale = () => Math.max(0.02, Number(app?.viewer?.scale) || 96 / 72);

  /**
   * 参考线是「相对 PDF」的：间距/粗细以 100% 实际尺寸的 CSS 像素保存，
   * 实际渲染值 = 设定值 × (viewer.scale / 96dpi)。缩放时重新换算。
   * CSS 变量会被所有参考线图层继承，所以只在换算结果变化时才写——
   * 否则每次滚动/尺寸回调都写一遍，会让整棵 #pages 子树白白做样式失效。
   */
  const guideMetrics = { scale: 0, thickness: '', step: '', color: '', opacity: '' };
  function updateGuideMetrics() {
    const pages = document.getElementById('pages');
    if (!pages) return;
    const baseScale = 96 / 72; // CSS_UNITS：100% 实际大小时的 scale
    const scale = guideScale();
    const factor = scale / baseScale;
    const thickness = Math.max(0.35, (Number(guideState.thickness) || 1) * factor);
    const baseStep = Math.max(4, Number(guideState.spacing) || 32) / Math.max(1, Number(guideState.density) || 1);
    const step = Math.max(2.5, baseStep * factor);
    const next = {
      thickness: `${thickness.toFixed(3)}px`,
      step: `${step.toFixed(3)}px`,
      color: guideState.color || '#8a8f98',
      opacity: String(Number.isFinite(Number(guideState.opacity)) ? Number(guideState.opacity) : 0.25),
    };
    if (next.thickness !== guideMetrics.thickness) pages.style.setProperty('--guide-thickness', next.thickness);
    if (next.step !== guideMetrics.step) pages.style.setProperty('--guide-step', next.step);
    if (next.color !== guideMetrics.color) pages.style.setProperty('--guide-color', next.color);
    if (next.opacity !== guideMetrics.opacity) pages.style.setProperty('--guide-opacity', next.opacity);
    guideMetrics.scale = scale;
    guideMetrics.thickness = next.thickness;
    guideMetrics.step = next.step;
    guideMetrics.color = next.color;
    guideMetrics.opacity = next.opacity;
  }

  function applyGuides() {
    const wasEnabled = document.body.classList.contains('guides-on');
    updateGuideMetrics();
    document.body.classList.toggle('guides-on', !!guideState.enabled);
    if (guideState.enabled && !wasEnabled) {
      // 关闭期间图层可能随模式切换/换文档换过；重新开启时从头计算一遍
      invalidateGuideLayout();
    }
    scheduleGuideSync();
    try {
      localStorage.setItem(GUIDE_KEY, JSON.stringify(guideState));
    } catch {
      // 忽略
    }
  }
  applyGuides();

  /**
   * 重建参考线几何缓存：只在页面重排/换页/换模式后执行（低频）。
   * 页面几何用 offset* 整批读取（与 viewer.#cacheRects 同一套坐标），只触发一次布局，
   * 且不受橡皮筋 translate 影响；之后每帧滚动都不再碰页面元素。
   */
  function rebuildGuideLayout() {
    const pagesEl = document.getElementById('pages');
    const scroller = document.getElementById('viewer');
    guideCache.ready = false;
    guideCache.lastWindow = '';
    if (!pagesEl || !scroller) return false;
    const layers = pagesEl.querySelectorAll('.page-guide-layer');
    if (!layers.length) {
      guideCache.layers = [];
      guideCache.count = pagesEl.childElementCount;
      guideCache.layout = `${app?.viewer?.layout || ''}|${app?.viewer?.rotation ?? ''}`;
      guideCache.mode = document.body.classList.contains('mode-annotate');
      guideCache.scale = guideScale();
      guideCache.ready = true;
      return false;
    }
    const pagesRect = pagesEl.getBoundingClientRect();
    const scrollerRect = scroller.getBoundingClientRect();
    guideCache.origin.x = pagesRect.left - scrollerRect.left + scroller.scrollLeft;
    guideCache.origin.y = pagesRect.top - scrollerRect.top + scroller.scrollTop;
    void pagesEl.offsetWidth; // 触发一次布局，后面全是缓存读取
    const entries = [];
    for (const layer of layers) {
      const host = layer.closest('.page-placeholder');
      if (!host) continue;
      entries.push({
        layer,
        page: {
          left: host.offsetLeft,
          top: host.offsetTop,
          width: host.offsetWidth,
          height: host.offsetHeight,
        },
        // 重建后旧样式可能已过期：is-near 以 DOM 现状为准，key 清空以强制重写几何
        applied: { near: layer.classList.contains('is-near'), key: '' },
      });
    }
    guideCache.layers = entries;
    guideCache.count = pagesEl.childElementCount;
    guideCache.layout = `${app?.viewer?.layout || ''}|${app?.viewer?.rotation ?? ''}`;
    guideCache.mode = document.body.classList.contains('mode-annotate');
    guideCache.scale = guideScale();
    guideCache.ready = true;
    return entries.length > 0;
  }

  function syncGuideLayerWindows() {
    if (!document.body.classList.contains('guides-on')) return;
    const pagesEl = document.getElementById('pages');
    const scroller = document.getElementById('viewer');
    if (!pagesEl || !scroller) return;
    // 捏合缩放期间 #pages 整体走 transform，参考线随之缩放；提交后再重算窗口
    if (pagesEl.classList.contains('is-zooming')) return;
    const scale = guideScale();
    if (guideMetrics.scale !== scale) updateGuideMetrics();
    const layoutSig = `${app?.viewer?.layout || ''}|${app?.viewer?.rotation ?? ''}`;
    const annotating = document.body.classList.contains('mode-annotate');
    // 兜底：批注模式下缓存里却没有任何图层（例如同步恰好抢在图层挂载之前跑完），
    // 再确认一次 DOM，避免空缓存一直不重算。
    const missingLayers = annotating && guideCache.layers.length === 0 && !!pagesEl.querySelector('.page-guide-layer');
    if (
      !guideCache.ready ||
      guideCache.count !== pagesEl.childElementCount ||
      guideCache.layout !== layoutSig ||
      guideCache.mode !== annotating ||
      guideCache.scale !== scale ||
      missingLayers
    ) {
      if (!rebuildGuideLayout()) return;
    }
    const viewWidth = scroller.clientWidth;
    const viewHeight = scroller.clientHeight;
    if (viewWidth <= 0 || viewHeight <= 0) return;
    const viewLeft = scroller.scrollLeft - guideCache.origin.x;
    const viewTop = scroller.scrollTop - guideCache.origin.y;
    // 窗口没变（滚动已停、只是别处样式变化触发了同步）→ 不必再扫页面。
    const windowKey = `${viewLeft}|${viewTop}|${viewWidth}|${viewHeight}`;
    if (windowKey === guideCache.lastWindow) return;
    guideCache.lastWindow = windowKey;
    const marginX = Math.round(viewWidth * 0.25);
    const marginY = Math.round(viewHeight * 0.25);
    const winLeft = viewLeft - marginX;
    const winTop = viewTop - marginY;
    const winRight = viewLeft + viewWidth + marginX;
    const winBottom = viewTop + viewHeight + marginY;
    // 只遍历缓存数字（不触达 DOM）；只有视口附近且窗口真正变化的 1~3 页才写样式。
    for (const entry of guideCache.layers) {
      const page = entry.page;
      const near =
        page.left + page.width >= winLeft &&
        page.left <= winRight &&
        page.top + page.height >= winTop &&
        page.top <= winBottom;
      const applied = entry.applied;
      if (!near) {
        if (applied.near) {
          entry.layer.classList.remove('is-near');
          applied.near = false;
        }
        continue;
      }
      const x0 = Math.max(0, winLeft - page.left);
      const y0 = Math.max(0, winTop - page.top);
      const x1 = Math.min(page.width, winRight - page.left);
      const y1 = Math.min(page.height, winBottom - page.top);
      if (x1 - x0 < 1 || y1 - y0 < 1) {
        if (applied.near) {
          entry.layer.classList.remove('is-near');
          applied.near = false;
        }
        continue;
      }
      const left = Math.floor(x0);
      const top = Math.floor(y0);
      const width = Math.ceil(x1) - left;
      const height = Math.ceil(y1) - top;
      if (!applied.near) {
        entry.layer.classList.add('is-near');
        applied.near = true;
      }
      const key = `${left},${top},${width},${height}`;
      if (key === applied.key) continue;
      applied.key = key;
      // 参考线只铺「附近视口」这一小块，并用 background-position 保持整页坐标系基准，
      // 不再把整页大小的重复图案层交给合成器。
      const layer = entry.layer;
      layer.style.inset = 'auto';
      layer.style.left = `${left}px`;
      layer.style.top = `${top}px`;
      layer.style.width = `${width}px`;
      layer.style.height = `${height}px`;
      layer.style.backgroundPosition = `${-left}px ${-top}px`;
    }
  }
  function scheduleGuideSync() {
    if (!document.body.classList.contains('guides-on')) return;
    if (guideSyncRaf) return;
    guideSyncRaf = requestAnimationFrame(() => {
      guideSyncRaf = 0;
      syncGuideLayerWindows();
    });
  }

  {
    const pages = document.getElementById('pages');
    const scroller = document.getElementById('viewer');
    if (pages && typeof ResizeObserver !== 'undefined') {
      // 缩放提交、布局切换、页面重排都会改变 #pages 的尺寸：只在这里重建几何缓存。
      // 在观察器回调里直接对齐窗口（此时布局已定），避免缩放提交后先用旧窗口画一帧。
      new ResizeObserver(() => {
        invalidateGuideLayout();
        updateGuideMetrics();
        syncGuideLayerWindows();
      }).observe(pages);
      if (scroller) {
        // 视口尺寸/滚动条变化只影响换算基准（origin 与窗口），不必重读页面几何
        new ResizeObserver(() => {
          invalidateGuideLayout();
          scheduleGuideSync();
        }).observe(scroller);
      }
    }
    if (pages && scroller) {
      // class 只监听 #pages 自身（布局/缩放态切换）。
      new MutationObserver(() => {
        invalidateGuideLayout();
        scheduleGuideSync();
      }).observe(pages, { attributes: true, attributeFilter: ['class'] });
      // 节点增删需要 subtree 才能看到占位块内部的 .page-guide-layer 挂载/卸载
      // （进入/退出批注、换文档、页面重建）；但只对「参考线图层/页面占位块」相关的
      // 变化失效，墨迹 canvas、底图、加载转圈等增删一律忽略——书写不再触发参考线重算。
      const isGuideStructure = (node) =>
        node.nodeType === 1 &&
        (node.classList.contains('page-guide-layer') ||
          node.classList.contains('page-placeholder') ||
          !!node.querySelector('.page-guide-layer'));
      new MutationObserver((records) => {
        let relevant = false;
        for (const record of records) {
          if (record.type !== 'childList') continue;
          for (const node of record.addedNodes) {
            if (isGuideStructure(node)) { relevant = true; break; }
          }
          if (!relevant) {
            for (const node of record.removedNodes) {
              if (isGuideStructure(node)) { relevant = true; break; }
            }
          }
          if (relevant) break;
        }
        if (!relevant) return;
        invalidateGuideLayout();
        scheduleGuideSync();
      }).observe(pages, { childList: true, subtree: true });
      // 进入/退出批注模式会整体换掉页内内容层（.page-guide-layer 随之挂载/卸载）
      let annotating = document.body.classList.contains('mode-annotate');
      new MutationObserver(() => {
        const next = document.body.classList.contains('mode-annotate');
        if (next === annotating) return; // guides-on / annotating 等其它 body 类不关心
        annotating = next;
        invalidateGuideLayout();
        scheduleGuideSync();
      }).observe(document.body, { attributes: true, attributeFilter: ['class'] });
      scroller.addEventListener('scroll', scheduleGuideSync, { passive: true });
      window.addEventListener('resize', () => {
        invalidateGuideLayout();
        scheduleGuideSync();
      }, { passive: true });
    }
  }

  function makeSubmenuHeader(title) {
    const head = document.createElement('div');
    head.className = 'more-submenu-head';
    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'more-submenu-back';
    back.title = '返回';
    back.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>';
    back.addEventListener('click', () => resetMoreSubmenu());
    const label = document.createElement('span');
    label.className = 'more-submenu-title';
    label.textContent = title;
    head.append(back, label);
    return head;
  }

  let menuSwitchTimer = 0;
  function playMenuSwitchAnimation(menu) {
    if (!menu) return;
    menu.classList.add('is-switching');
    clearTimeout(menuSwitchTimer);
    menuSwitchTimer = window.setTimeout(() => menu.classList.remove('is-switching'), 230);
  }

  function resetMoreSubmenu() {
    const host = document.getElementById('moreSubmenu');
    const menu = ui.topMoreMenu;
    const wasSubmenu = !!menu?.classList.contains('submenu-open');
    menu?.classList.remove('submenu-open');
    if (host) {
      host.hidden = true;
      host.replaceChildren();
      if ('dataset' in host) delete host.dataset.kind;
    }
    if (wasSubmenu) playMenuSwitchAnimation(menu);
  }

      function openMoreSubmenu(kind) {
    const menu = ui.topMoreMenu;
    const host = document.getElementById('moreSubmenu');
    if (!menu || !host) return;
        host.replaceChildren();
        if (kind === 'guides') buildGuidesSubmenu(host);
        else if (kind === 'language') buildLanguageSubmenu(host);
        else buildDebugSubmenu(host);
    host.dataset.kind = kind;
    menu.classList.add('submenu-open');
    host.hidden = false;
    playMenuSwitchAnimation(menu);
    layoutFloats();
        requestAnimationFrame(() => layoutFloats());
      }

      function syncLanguageValue() {
        const label = document.getElementById('languageVal');
        if (!label) return;
        const current = getLocale();
        const option = getLanguageOptions().find((item) => item.code === current);
        label.textContent = option ? option.label : current;
      }

      function buildLanguageSubmenu(host) {
        host.appendChild(makeSubmenuHeader('Language'));
        const current = getLocale();
        for (const option of getLanguageOptions()) {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'submenu-action language-option';
          if (option.code === current) button.classList.add('is-active');
          button.dataset.lang = option.code;
          const text = document.createElement('span');
          text.textContent = option.label;
          button.appendChild(text);
          if (option.code === current) {
            const check = document.createElement('span');
            check.className = 'language-check';
            check.textContent = '✓';
            button.appendChild(check);
          }
          button.addEventListener('click', async () => {
            if (option.code === current) return;
            const ok = await setLanguage(option.code);
            if (!ok) {
              showToast('无法加载语言包');
              return;
            }
            syncLanguageValue();
            // 菜单本身不关闭，把子菜单里的当前语言标记刷新一下
            openMoreSubmenu('language');
          });
          bindPress(button);
          host.appendChild(button);
        }
      }

  function appendGuideRange(host, label, key, min, max, step, formatter) {
    const row = document.createElement('div');
    row.className = 'submenu-row';
    const name = document.createElement('span');
    name.className = 'lbl';
    name.textContent = label;
    const input = document.createElement('input');
    input.type = 'range';
    input.min = String(min);
    input.max = String(max);
    input.step = String(step);
    input.value = String(guideState[key]);
    const value = document.createElement('span');
    value.className = 'val';
    value.textContent = formatter(guideState[key]);
    input.addEventListener('input', () => {
      guideState[key] = Number(input.value);
      value.textContent = formatter(guideState[key]);
      applyGuides();
    });
    row.append(name, input, value);
    host.appendChild(row);
  }

  function syncGuideSwatches() {
    const box = document.querySelector('#moreSubmenu .guide-swatches');
    if (!box) return;
    const color = String(guideState.color || '').toLowerCase();
    const source = guideState.colorSource || (GUIDE_COLORS.includes(color) ? 'preset' : 'custom');
    box.querySelectorAll('.guide-swatch').forEach((swatch) => {
      swatch.classList.toggle('on', source === 'preset' && String(swatch.dataset.color || '').toLowerCase() === color);
    });
    const custom = box.querySelector('.sw-custom');
    const eyedrop = box.querySelector('.sw-eyedrop');
    if (!guideState.customColor) guideState.customColor = guideState.color || '#8a8f98';
    if (!guideState.eyedropColor) guideState.eyedropColor = guideState.color || '#8a8f98';
    custom?.style.setProperty('--sw-fill', guideState.customColor);
    eyedrop?.style.setProperty('--sw-fill', guideState.eyedropColor);
    custom?.style.setProperty('--sw-color', guideState.customColor || 'transparent');
    eyedrop?.style.setProperty('--sw-color', guideState.eyedropColor || 'transparent');
    custom?.classList.toggle('on', source === 'custom');
    eyedrop?.classList.toggle('on', source === 'eyedropper');
  }

  function setGuideColor(color, source = 'custom') {
    guideState.color = /^#[0-9a-f]{6}$/i.test(String(color || '')) ? color : '#8a8f98';
    guideState.colorSource = source;
    if (source === 'custom') guideState.customColor = guideState.color;
    else if (source === 'eyedropper') guideState.eyedropColor = guideState.color;
    applyGuides();
    syncGuideSwatches();
  }

  function buildGuidesSubmenu(host) {
    host.appendChild(makeSubmenuHeader('参考线'));
    const switchRow = document.createElement('div');
    switchRow.className = 'submenu-row';
    const switchLabel = document.createElement('span');
    switchLabel.className = 'lbl';
    switchLabel.textContent = '总开关';
    const switchButton = document.createElement('button');
    switchButton.type = 'button';
    switchButton.className = `switch${guideState.enabled ? ' on' : ''}`;
    switchButton.title = '显示/隐藏参考线';
    switchButton.addEventListener('click', () => {
      guideState.enabled = !guideState.enabled;
      switchButton.classList.toggle('on', guideState.enabled);
      applyGuides();
    });
    switchRow.append(switchLabel, switchButton);
    host.appendChild(switchRow);
    appendGuideRange(host, '粗细', 'thickness', 1, 6, 1, (v) => `${Math.round(v)}px`);
    appendGuideRange(host, '间距', 'spacing', 8, 128, 4, (v) => `${Math.round(v)}px`);
    appendGuideRange(host, '密度', 'density', 1, 5, 1, (v) => `${Math.round(v)}×`);
    appendGuideRange(host, '不透明度', 'opacity', 0.05, 1, 0.05, (v) => `${Math.round(v * 100)}%`);
    const colorRow = document.createElement('div');
    colorRow.className = 'submenu-row';
    const colorLabel = document.createElement('span');
    colorLabel.className = 'lbl';
    colorLabel.textContent = '颜色';
    const colorBox = document.createElement('div');
    colorBox.className = 'swatches guide-swatches';
    GUIDE_COLORS.forEach((color) => {
      const swatch = document.createElement('button');
      swatch.type = 'button';
      swatch.className = 'sw guide-swatch';
      swatch.dataset.color = color;
      swatch.style.background = color;
      swatch.style.setProperty('--sw-color', color);
      swatch.title = color;
      swatch.setAttribute('aria-label', `参考线颜色 ${color}`);
      swatch.addEventListener('click', () => setGuideColor(color, 'preset'));
      colorBox.appendChild(swatch);
    });
    const custom = document.createElement('button');
    custom.type = 'button';
    custom.className = 'sw sw-custom guide-custom';
    custom.title = '自定义参考线颜色';
    custom.setAttribute('aria-label', '自定义参考线颜色');
    custom.innerHTML = '<span class="sw-glyph" aria-hidden="true"></span>';
    custom.addEventListener('click', () => showColorPicker('guide', guideState.color));
    const eyedrop = document.createElement('button');
    eyedrop.type = 'button';
    eyedrop.className = 'sw sw-eyedrop guide-eyedrop';
    eyedrop.title = '参考线取色器';
    eyedrop.setAttribute('aria-label', '参考线取色器');
    eyedrop.innerHTML = '<span class="sw-glyph" aria-hidden="true"></span>';
    eyedrop.addEventListener('click', () => startEyedropper('guide'));
    colorBox.append(custom, eyedrop);
    colorRow.append(colorLabel, colorBox);
    host.appendChild(colorRow);
    syncGuideSwatches();
  }

  function closeTopMoreMenu() {
    ui.topMoreMenu?.classList.remove('open');
    ui.btnMore?.classList.remove('on');
    resetMoreSubmenu();
  }

  function addDebugAction(host, label, action, closeAfter = true) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'submenu-action';
    button.textContent = label;
    button.addEventListener('click', () => {
      if (closeAfter) closeTopMoreMenu();
      action();
    });
    bindPress(button);
    host.appendChild(button);
  }

  function debugOpenToolPanel(index) {
    const show = () => {
      if (!document.body.classList.contains('mode-annotate')) return;
      ui.panel?.classList.remove('open');
      state.panelTool = null;
      const tool = TOOL_BY_INDEX[index];
      if (!tool) return;
      state.lastTool = tool;
      app.annotator.setTool(tool);
      ui.dockItems.forEach((item, i) => item.classList.toggle('selected', i === index));
      setDockIndicator(index, true, true);
      openToolPanel(index);
    };
    if (document.body.classList.contains('mode-annotate')) {
      show();
      return;
    }
    document.getElementById('btnAnnot')?.click();
    const started = performance.now();
    const timer = window.setInterval(() => {
      if (document.body.classList.contains('mode-annotate') && !app.mode?.busy) {
        clearInterval(timer);
        show();
      } else if (performance.now() - started > 25000) {
        clearInterval(timer);
        showToast('进入批注模式超时');
      }
    }, 160);
  }

  function debugShowOverlay(id, text, detail, duration = 1500) {
    const el = document.getElementById(id);
    if (!el) return;
    el.hidden = false;
    if (text && id === 'mode-overlay') {
      const title = document.getElementById('mode-overlay-text');
      const sub = document.getElementById('mode-overlay-detail');
      if (title) title.textContent = text;
      if (sub) sub.textContent = detail || '';
    } else if (text && id === 'export-toast') {
      const title = document.getElementById('export-toast-text');
      const sub = document.getElementById('export-toast-detail');
      if (title) title.textContent = text;
      if (sub) sub.textContent = detail || '';
    }
    window.setTimeout(() => {
      if (id === 'web-loading') el.classList.add('is-hiding');
      else el.hidden = true;
      if (id === 'web-loading') window.setTimeout(() => { el.hidden = true; el.classList.remove('is-hiding'); }, 240);
    }, duration);
  }

  function buildDebugSubmenu(host) {
    host.appendChild(makeSubmenuHeader('调试'));
    addDebugAction(host, '进入 / 退出批注模式', () => document.getElementById('btnAnnot')?.click());
    addDebugAction(host, '切换外观（系统 / 浅色 / 深色）', () => cycleTheme(), false);
    addDebugAction(host, '显示 Toast', () => showToast('调试 Toast · 界面渲染正常'), false);
    addDebugAction(host, '显示 Web 加载层（1.5 秒）', () => {
      if (!document.getElementById('web-loading')) return showToast('当前环境没有 Web 加载层');
      const loading = document.getElementById('web-loading');
      loading.classList.remove('is-hiding');
      debugShowOverlay('web-loading', null, null, 1500);
    });
    addDebugAction(host, '显示未保存打开弹窗', () => {
      const dialog = document.getElementById('unsaved-dialog');
      if (dialog) dialog.hidden = false;
    });
    addDebugAction(host, '显示关闭窗口三选一', () => {
      const dialog = document.getElementById('close-dialog');
      if (dialog) dialog.hidden = false;
    });
    addDebugAction(host, '打开“关于”', () => openAboutDialog());
    addDebugAction(host, '打开文档属性', () => void openDocumentProperties());
    addDebugAction(host, '打开自定义颜色选择器', () => {
      const tool = app.annotator?.activeTool === 'highlighter' ? 'highlighter' : 'pen';
      const color = app.annotator?.getToolState?.()[tool]?.color || '#111111';
      showColorPicker(tool, color);
    });
    addDebugAction(host, '切换参考线开关', () => {
      guideState.enabled = !guideState.enabled;
      applyGuides();
      showToast(guideState.enabled ? '参考线已开启' : '参考线已关闭');
    });
    addDebugAction(host, '切换全屏', () => void toggleFullscreen());
    addDebugAction(host, '输出性能统计到控制台', () => {
      console.log('[debug] viewer', app.viewer.debugStats?.());
      console.log('[debug] annotator', app.annotator.stats?.());
      showToast('性能统计已输出到控制台');
    }, false);
    addDebugAction(host, '显示目录', () => document.getElementById('btnToc')?.click());
    addDebugAction(host, '显示视图菜单', () => openViewMenu(ui.btnMore));
    addDebugAction(host, '显示缩放菜单', () => openZoomMenu(ui.btnMore));
    addDebugAction(host, '显示跳至面板', () => openJumpPanel(ui.btnMore));
    addDebugAction(host, '显示搜索面板', () => openSearchPanel(ui.btnMore));
    addDebugAction(host, '显示参考线设置', () => {
      ui.topMoreMenu?.classList.add('open');
      ui.btnMore?.classList.add('on');
      openMoreSubmenu('guides');
    });
    addDebugAction(host, '显示“拖移”设置', () => debugOpenToolPanel(0));
    addDebugAction(host, '显示“书写”设置', () => debugOpenToolPanel(1));
    addDebugAction(host, '显示“荧光”设置', () => debugOpenToolPanel(2));
    addDebugAction(host, '显示“擦除”设置', () => debugOpenToolPanel(3));
    addDebugAction(host, '显示删除页确认弹窗', () => {
      const dialog = document.getElementById('delete-page-dialog');
      if (dialog) dialog.hidden = false;
    });
    addDebugAction(host, '显示保存进度遮罩', () => {
      debugShowOverlay('export-toast', '正在导出 PDF…', '调试预览 · 后台渲染中', 1800);
    });
    addDebugAction(host, '显示模式切换遮罩', () => {
      debugShowOverlay('mode-overlay', '正在切换…', '调试预览 · 准备批注模式', 1600);
    });
    addDebugAction(host, '显示文件拖放提示', () => {
      document.body.classList.add('is-file-dragging');
      window.setTimeout(() => document.body.classList.remove('is-file-dragging'), 1600);
    });
    addDebugAction(host, '显示彩色 Toast', () => {
      showToast('取色 #FF9500', 1800, '#ff9500');
    });
  }

  /* ---------------- 自定义颜色选择器 / 取色器 ---------------- */

  function hexToRgb(hex) {
    const match = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
    if (!match) return null;
    const number = Number.parseInt(match[1], 16);
    return [(number >> 16) & 255, (number >> 8) & 255, number & 255];
  }

  function rgbToHex(r, g, b) {
    return `#${[r, g, b].map((value) => Math.round(value).toString(16).padStart(2, '0')).join('')}`;
  }

  function rgbToHsv(r, g, b) {
    const red = r / 255;
    const green = g / 255;
    const blue = b / 255;
    const max = Math.max(red, green, blue);
    const min = Math.min(red, green, blue);
    const delta = max - min;
    let hue = 0;
    if (delta !== 0) {
      if (max === red) hue = ((green - blue) / delta) % 6;
      else if (max === green) hue = (blue - red) / delta + 2;
      else hue = (red - green) / delta + 4;
      hue *= 60;
      if (hue < 0) hue += 360;
    }
    return { h: hue, s: max === 0 ? 0 : delta / max, v: max };
  }

  function hsvToRgb(h, s, v) {
    const c = v * s;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = v - c;
    let rr = 0;
    let gg = 0;
    let bb = 0;
    if (h < 60) [rr, gg, bb] = [c, x, 0];
    else if (h < 120) [rr, gg, bb] = [x, c, 0];
    else if (h < 180) [rr, gg, bb] = [0, c, x];
    else if (h < 240) [rr, gg, bb] = [0, x, c];
    else if (h < 300) [rr, gg, bb] = [x, 0, c];
    else [rr, gg, bb] = [c, 0, x];
    return [(rr + m) * 255, (gg + m) * 255, (bb + m) * 255];
  }

  const cpState = { h: 0, s: 0, v: 0, tool: 'pen', dragging: 0, onApply: null };
  const cpCanvas = document.getElementById('cpCanvas');
  const cpHue = document.getElementById('cpHue');
  const cpHex = document.getElementById('cpHex');
  const cpPreview = document.getElementById('cpPreview');
  const cpCtx = cpCanvas ? cpCanvas.getContext('2d') : null;

  function cpCurrentHex() {
    const [r, g, b] = hsvToRgb(cpState.h, cpState.s, cpState.v);
    return rgbToHex(r, g, b);
  }

  function drawColorPicker() {
    if (!cpCtx || !cpCanvas) return;
    const width = cpCanvas.width;
    const height = cpCanvas.height;
    cpCtx.fillStyle = `hsl(${cpState.h}, 100%, 50%)`;
    cpCtx.fillRect(0, 0, width, height);
    const white = cpCtx.createLinearGradient(0, 0, width, 0);
    white.addColorStop(0, 'rgba(255,255,255,1)');
    white.addColorStop(1, 'rgba(255,255,255,0)');
    cpCtx.fillStyle = white;
    cpCtx.fillRect(0, 0, width, height);
    const black = cpCtx.createLinearGradient(0, 0, 0, height);
    black.addColorStop(0, 'rgba(0,0,0,0)');
    black.addColorStop(1, 'rgba(0,0,0,1)');
    cpCtx.fillStyle = black;
    cpCtx.fillRect(0, 0, width, height);
    const x = cpState.s * width;
    const y = (1 - cpState.v) * height;
    cpCtx.beginPath();
    cpCtx.arc(x, y, 7, 0, Math.PI * 2);
    cpCtx.lineWidth = 2;
    cpCtx.strokeStyle = 'rgba(255,255,255,0.95)';
    cpCtx.stroke();
    cpCtx.beginPath();
    cpCtx.arc(x, y, 8.5, 0, Math.PI * 2);
    cpCtx.lineWidth = 1;
    cpCtx.strokeStyle = 'rgba(0,0,0,0.45)';
    cpCtx.stroke();
  }

  function syncColorPickerUi() {
    const hex = cpCurrentHex();
    if (cpHue) cpHue.value = String(Math.round(cpState.h));
    if (cpHex) cpHex.value = hex;
    if (cpPreview) cpPreview.style.background = hex;
    drawColorPicker();
  }

  function showColorPicker(tool, color, onApply = null) {
    const dialog = document.getElementById('color-picker-dialog');
    if (!dialog) return;
    cpState.tool =
      tool === 'highlighter'
        ? 'highlighter'
        : tool === 'guide'
          ? 'guide'
          : typeof tool === 'string' && tool.startsWith('selection-')
            ? tool
            : 'pen';
    cpState.onApply = typeof onApply === 'function' ? onApply : null;
    const rgb = hexToRgb(color) || [17, 17, 17];
    const hsv = rgbToHsv(...rgb);
    cpState.h = hsv.h;
    cpState.s = hsv.s;
    cpState.v = hsv.v;
    syncColorPickerUi();
    dialog.hidden = false;
  }

  function setupColorPicker() {
    if (!cpCanvas || !cpCtx) return;
    const paintAt = (event) => {
      const rect = cpCanvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      cpState.s = clampNumber((event.clientX - rect.left) / rect.width, 0, 1);
      cpState.v = 1 - clampNumber((event.clientY - rect.top) / rect.height, 0, 1);
      syncColorPickerUi();
    };
    cpCanvas.addEventListener('pointerdown', (event) => {
      event.preventDefault();
      cpState.dragging = event.pointerId;
      try { cpCanvas.setPointerCapture(event.pointerId); } catch { /* ignore */ }
      paintAt(event);
    });
    cpCanvas.addEventListener('pointermove', (event) => {
      if (cpState.dragging !== event.pointerId) return;
      event.preventDefault();
      paintAt(event);
    });
    const endDrag = () => { cpState.dragging = 0; };
    cpCanvas.addEventListener('pointerup', endDrag);
    cpCanvas.addEventListener('pointercancel', endDrag);
    cpHue?.addEventListener('input', () => {
      cpState.h = Number(cpHue.value) || 0;
      syncColorPickerUi();
    });
    cpHex?.addEventListener('input', () => {
      const rgb = hexToRgb(cpHex.value);
      if (!rgb) return;
      const hsv = rgbToHsv(...rgb);
      cpState.h = hsv.h;
      cpState.s = hsv.s;
      cpState.v = hsv.v;
      if (cpHue) cpHue.value = String(Math.round(cpState.h));
      if (cpPreview) cpPreview.style.background = rgbToHex(...rgb);
      drawColorPicker();
    });
    document.getElementById('cpApply')?.addEventListener('click', () => {
      const hex = cpCurrentHex();
      if (cpState.onApply) {
        const apply = cpState.onApply;
        cpState.onApply = null;
        apply(hex);
      } else if (cpState.tool === 'guide') {
        setGuideColor(hex, 'custom');
      } else {
        app.annotator.updateToolSetting(cpState.tool, 'color', hex);
        state.colorSources[cpState.tool] = 'custom';
        state.customColors[cpState.tool] = hex;
        syncPanelValues();
      }
      closeDialogById('color-picker-dialog');
      showToast(`已设置颜色 ${hex.toUpperCase()}`, 1800, hex);
    });
    document.getElementById('cpCancel')?.addEventListener('click', () => {
      cpState.onApply = null;
      closeDialogById('color-picker-dialog');
    });
  }

  // 选区样式面板复用同一个自定义颜色选择器；通过回调只修改当前选中类型的笔画颜色。
  window.addEventListener('wutong:selection-pick-color', (event) => {
    const detail = event.detail;
    if (!detail || typeof detail.onPick !== 'function') return;
    showColorPicker(`selection-${detail.group === 'highlighter' ? 'highlighter' : 'pen'}`, detail.color, detail.onPick);
  });

  // 选区操作菜单默认收起；首次框选只提示一次如何展开，沿用现有 toast。
  window.addEventListener('wutong:selection-hint', (event) => {
    const text = event.detail?.text;
    if (text) showToast(text, 2400);
  });

  let eyedropperTool = null;
  let eyedropperCleanup = null;
  let sampleCanvas = null;
  let sampleContext = null;

  function stopEyedropper(hideMessage = true) {
    document.body.classList.remove('eyedropper-mode');
    eyedropperTool = null;
    eyedropperCleanup?.();
    eyedropperCleanup = null;
    if (hideMessage) hideToast();
  }

  function sampleCanvasColor(canvas, clientX, clientY, minAlpha = 8) {
    if (!canvas || !canvas.width || !canvas.height) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    if (
      clientX < rect.left || clientX > rect.right ||
      clientY < rect.top || clientY > rect.bottom
    ) {
      return null;
    }
    const px = clampNumber(Math.floor(((clientX - rect.left) / rect.width) * canvas.width), 0, canvas.width - 1);
    const py = clampNumber(Math.floor(((clientY - rect.top) / rect.height) * canvas.height), 0, canvas.height - 1);
    try {
      if (!sampleContext) {
        sampleCanvas = document.createElement('canvas');
        sampleCanvas.width = 1;
        sampleCanvas.height = 1;
        sampleContext = sampleCanvas.getContext('2d', { willReadFrequently: true });
      }
      if (!sampleContext) return null;
      sampleContext.clearRect(0, 0, 1, 1);
      sampleContext.drawImage(canvas, px, py, 1, 1, 0, 0, 1, 1);
      const data = sampleContext.getImageData(0, 0, 1, 1).data;
      if (data[3] < minAlpha) return null;
      return rgbToHex(data[0], data[1], data[2]);
    } catch {
      return null;
    }
  }

  function samplePageColor(clientX, clientY) {
    // 1) 先取已经画在页面上的墨迹层（按 z-index 从上到下），再回退到 PDF 页面底图。
    // 历史笔迹层 pointer-events:none，elementsFromPoint 看不到它们，必须直接遍历 canvas。
    try {
      const top = document.elementFromPoint(clientX, clientY);
      let placeholder = top?.closest?.('.page-placeholder') || null;
      if (!placeholder) {
        placeholder =
          [...document.querySelectorAll('.page-placeholder')].find((el) => {
            const rect = el.getBoundingClientRect();
            return clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom;
          }) || null;
      }
      if (placeholder) {
        const inkCanvases = [...placeholder.querySelectorAll('.page-annotation-layer canvas')].sort(
          (a, b) => (Number(getComputedStyle(b).zIndex) || 0) - (Number(getComputedStyle(a).zIndex) || 0)
        );
        for (const canvas of inkCanvases) {
          const color = sampleCanvasColor(canvas, clientX, clientY, 24);
          if (color) return color;
        }
      }
    } catch {
      // 忽略墨迹层采样异常，继续取页面底图颜色
    }

    const selectors = [
      'canvas.page-image-big',
      'canvas.page-canvas',
      'canvas.page-image-thumb',
      'canvas.blank-page-canvas',
    ];
    let canvas = null;
    try {
      const stack = document.elementsFromPoint(clientX, clientY);
      for (const selector of selectors) {
        canvas = stack.find((element) => element instanceof HTMLCanvasElement && element.matches(selector));
        if (canvas) break;
      }
      if (!canvas) {
        const top = document.elementFromPoint(clientX, clientY);
        const placeholder = top?.closest?.('.page-placeholder');
        canvas = placeholder?.querySelector(selectors.join(',')) || null;
      }
    } catch {
      canvas = null;
    }
    return sampleCanvasColor(canvas, clientX, clientY, 8);
  }

  function startEyedropper(tool) {
    stopEyedropper(false);
    closeToolPanel();
    eyedropperTool = tool === 'guide' ? 'guide' : tool === 'highlighter' ? 'highlighter' : 'pen';
    document.body.classList.add('eyedropper-mode');
    showToast('按住画面拖动取色，松开确认…', 0);
    let active = false;
    let activeId = null;
    let liveColor = null;
    let lastPaint = 0;
    let liveRaf = 0;
    const insideViewer = (target) => target instanceof Element && !!target.closest('#viewer');
    const paintLive = (color, force = false) => {
      if (!color) return;
      liveColor = color;
      const now = performance.now();
      if (!force && now - lastPaint < 40) return;
      lastPaint = now;
      showToast(`取色 ${color.toUpperCase()}（松开确认）`, 0, color);
    };
    const sampleAt = (x, y, force = false) => {
      const color = samplePageColor(x, y);
      if (color) paintLive(color, force);
      else if (force) showToast('正在取色：移动到 PDF 画面上…', 0);
      return color;
    };
    const onPointerDown = (event) => {
      if (event.button !== 0) return;
      const target = event.target;
      if (!insideViewer(target)) {
        stopEyedropper(true);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      active = true;
      activeId = event.pointerId;
      liveColor = null;
      lastPaint = 0;
      try { target.setPointerCapture?.(event.pointerId); } catch { /* 合成事件/个别目标不可捕获 */ }
      sampleAt(event.clientX, event.clientY, true);
    };
    const onPointerMove = (event) => {
      if (!active || (activeId !== null && event.pointerId !== activeId)) return;
      event.preventDefault();
      event.stopPropagation();
      const x = event.clientX;
      const y = event.clientY;
      if (liveRaf) return;
      liveRaf = requestAnimationFrame(() => {
        liveRaf = 0;
        if (active) sampleAt(x, y, false);
      });
    };
    const finish = (event, cancelled = false) => {
      if (!active || (activeId !== null && event.pointerId !== activeId)) return;
      event.preventDefault();
      event.stopPropagation();
      active = false;
      if (liveRaf) cancelAnimationFrame(liveRaf);
      liveRaf = 0;
      if (cancelled) {
        stopEyedropper(true);
        return;
      }
      const color = samplePageColor(event.clientX, event.clientY) || liveColor;
      if (!color) {
        stopEyedropper(false);
        showToast('没有取到颜色，请再试一次', 1600);
        return;
      }
      const targetTool = eyedropperTool;
      if (targetTool === 'guide') {
        setGuideColor(color, 'eyedropper');
      } else {
        app.annotator.updateToolSetting(targetTool, 'color', color);
        state.colorSources[targetTool] = 'eyedropper';
        state.eyedropColors[targetTool] = color;
        syncPanelValues();
      }
      stopEyedropper(false);
      showToast(`取色 ${color.toUpperCase()}`, 2000, color);
    };
    const onPointerUp = (event) => finish(event);
    const onPointerCancel = (event) => finish(event, true);
    const onKeyDown = (event) => {
      if (event.key === 'Escape') stopEyedropper(true);
    };
    const blockTouch = (event) => {
      if (!insideViewer(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('pointermove', onPointerMove, true);
    window.addEventListener('pointerup', onPointerUp, true);
    window.addEventListener('pointercancel', onPointerCancel, true);
    window.addEventListener('touchstart', blockTouch, { capture: true, passive: false });
    window.addEventListener('touchmove', blockTouch, { capture: true, passive: false });
    window.addEventListener('keydown', onKeyDown, true);
    eyedropperCleanup = () => {
      if (liveRaf) cancelAnimationFrame(liveRaf);
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('pointermove', onPointerMove, true);
      window.removeEventListener('pointerup', onPointerUp, true);
      window.removeEventListener('pointercancel', onPointerCancel, true);
      window.removeEventListener('touchstart', blockTouch, true);
      window.removeEventListener('touchmove', blockTouch, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }

  // 关于 / 文档属性 / 自定义颜色弹窗的关闭按钮与 Esc
  document.getElementById('about-close')?.addEventListener('click', () => closeDialogById('about-dialog'));
  document.getElementById('aboutLinks')?.addEventListener('click', async (event) => {
    const link = event.target instanceof Element ? event.target.closest('a.about-link') : null;
    if (!link) return;
    if (!app.platform?.isTauri) return; // Web 端继续走原生 target=_blank
    event.preventDefault();
    const url = link.getAttribute('href');
    if (!url) return;
    const ok = await app.platform.openExternalUrl(url);
    if (!ok) showToast('无法打开外部链接');
  });
  document.getElementById('props-save')?.addEventListener('click', saveDocumentProperties);
  document.getElementById('props-cancel')?.addEventListener('click', () => closeDialogById('properties-dialog'));
  window.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    for (const id of ['color-picker-dialog', 'properties-dialog', 'about-dialog']) {
      const dialog = document.getElementById(id);
      if (dialog && !dialog.hidden) {
        dialog.hidden = true;
        event.stopPropagation();
        return;
      }
    }
  }, true);
  if (app.config?.debug?.enabled) document.body.classList.add('debug-enabled');
  setupColorPicker();

  /* ---------------- 旧桥状态 → 新 UI 状态同步 ---------------- */
  function syncUiState() {
    if (state.syncing) return;
    state.syncing = true;
    try {
      if (!state.initialScrollDone && app.viewer.pageCount > 0) {
        state.initialScrollDone = true;
        const scroller = document.getElementById('viewer');
        if (scroller) scroller.scrollTop = 0;
      }
      // 新文档打开后的几秒内，等 viewer 完成异步 relayout 再压回顶部；
      // 只在第 1 页时生效，用户一旦滚到其他页就不再干预。
      if (state.forceTopUntil && performance.now() < state.forceTopUntil && app.viewer.currentPage <= 1) {
        const scroller = document.getElementById('viewer');
        if (scroller && scroller.scrollTop !== 0) scroller.scrollTop = 0;
      }
      const current = Number(legacyEl('page-current')?.textContent) || app.viewer.currentPage || 1;
      const total = Number(legacyEl('page-total')?.textContent) || app.viewer.pageCount || 0;
      const zoom = (legacyEl('zoom-label')?.textContent || `${app.viewer.zoomPercent}%`).trim();
      const annotating = body.classList.contains('mode-annotate');
      const welcome = !annotating && app.isWelcomeDocument === true;
      const activeTool = app.annotator?.activeTool || 'pen';
      const dirty = (legacyEl('export-btn')?.textContent || '').includes('*');
      const saving = document.documentElement.classList.contains('is-saving');
      const canUndo = !!app.annotator?.canUndo;
      const canRedo = !!app.annotator?.canRedo;
      const layout = app.viewer.layout;

      const status = legacyEl('status')?.textContent || '';
      if (status && status !== state.lastStatus) {
        state.lastStatus = status;
        if (!/^共\s*\d+\s*页$/.test(status) && !status.includes('加载中')) {
          showToast(status);
        }
      }

      // 500ms 兜底轮询里绝大多数调用都没有状态变化：签名相同就直接跳过所有 DOM 写入，
      // 避免无谓的样式失效/重绘（尤其是批注模式下的大画布）。
      const signature = [
        current,
        total,
        app.viewer.pageCount,
        app.viewer.pageCount > 0 ? Math.round(app.viewer.zoomPercent) : 100,
        zoom,
        annotating,
        welcome,
        activeTool,
        dirty,
        saving,
        canUndo,
        canRedo,
        layout,
      ].join('|');
      if (signature === state.lastSyncSignature) return;
      state.lastSyncSignature = signature;

      if (total !== state.lastTotal) {
        state.lastTotal = total;
        state.tocLoaded = false;
      }
      if (ui.pageTxt && ui.pageTxt.textContent !== `${current} / ${total || '-'}`) {
        ui.pageTxt.textContent = `${current} / ${total || '-'}`;
      }
      $$('#tocDrawer .toc-row[data-page]').forEach((row) => {
        row.classList.toggle('on', Number(row.dataset.page) === current);
      });

      if (ui.zoomTxt) ui.zoomTxt.textContent = zoom;
      if (ui.menuZoomVal) ui.menuZoomVal.textContent = zoom;
      if (ui.zoomMenu?.classList.contains('open')) syncZoomSlider();

      body.classList.toggle('annotating', annotating);
      body.classList.toggle('browse-mode', !annotating);
      ui.btnAnnot?.classList.toggle('on', annotating);
      if (ui.annotLong) {
        ui.annotLong.textContent = annotating
          ? '退出批注'
          : welcome
            ? '新建批注文档'
            : '批注模式';
      }
      if (ui.annotShort) ui.annotShort.textContent = annotating ? '退出' : welcome ? '新建' : '批注';
      if (ui.btnAnnot) {
        ui.btnAnnot.title = annotating
          ? '退出批注模式'
          : welcome
            ? '新建批注文档'
            : '批注模式';
      }

      if (state.lastTool !== activeTool) {
        state.lastTool = activeTool;
        if (ui.panel?.classList.contains('open')) closeToolPanel();
      }
      const toolIndex = { select: 0, hand: 1, pen: 2, highlighter: 3, eraser: 4, image: 5 }[activeTool] ?? 2;
      ui.dockItems.forEach((item, index) => {
        item.classList.toggle('selected', index === toolIndex);
        item.classList.remove('active');
      });
      if (!state.dockDragging) setDockIndicator(toolIndex, true);

      ui.btnSave?.classList.toggle('has-unsaved', dirty);
      if (ui.btnSave) ui.btnSave.disabled = saving;
      document
        .querySelectorAll('#topMoreMenu [data-act="save"], #topMoreMenu [data-act="saveas"]')
        .forEach((button) => { button.disabled = saving; });
      document.querySelector('#topMoreMenu .m-item[data-act="save"]')?.classList.toggle('has-unsaved', dirty);
      document.querySelector('#topMoreMenu .m-item[data-act="saveas"]')?.classList.toggle('has-unsaved', dirty);
      if (ui.btnSave) ui.btnSave.title = dirty ? '保存当前文档（有未存修改）' : '保存当前文档';
      if (ui.bottomActs[0]) ui.bottomActs[0].disabled = !canUndo;
      if (ui.bottomActs[1]) ui.bottomActs[1].disabled = !canRedo;
      if (ui.moreItems[2]) ui.moreItems[2].disabled = !canUndo;
      if (ui.moreItems[3]) ui.moreItems[3].disabled = !canRedo;
      const canDeletePage = annotating && app.viewer.pageCount > 1;
      if (ui.bottomActs[3]) ui.bottomActs[3].disabled = !canDeletePage;
      if (ui.moreItems[1]) ui.moreItems[1].disabled = !canDeletePage;

      // 批注模式禁止文本搜索
      const searchTrigger = document.querySelector('.flat[data-p="search"]');
      if (searchTrigger) {
        searchTrigger.disabled = annotating;
        searchTrigger.classList.toggle('is-disabled', annotating);
      }
      const searchMore = document.querySelector('#topMoreMenu .m-item[data-act="search"]');
      if (searchMore) {
        searchMore.disabled = annotating;
        searchMore.classList.toggle('is-disabled', annotating);
      }
      if (annotating && ui.searchPanel?.classList.contains('open')) {
        ui.searchPanel.classList.remove('open');
      }
      if (ui.btnSearchGo) {
        ui.btnSearchGo.disabled = annotating;
        if (ui.searchInput) ui.searchInput.disabled = annotating;
      }
      syncViewLayout();
    } finally {
      state.syncing = false;
    }
  }

  // 保存 / 另存为期间立即禁用对应按钮，结束后恢复
  window.addEventListener('wutong:saving', () => syncUiState());

  function observeLegacy() {
    if (!legacy) return;
    // 一次状态变更往往伴随多次 DOM 变更：合并到同一帧，只同步一次。
    let scheduled = false;
    const schedule = () => {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(() => {
        scheduled = false;
        syncUiState();
      });
    };
    const observer = new MutationObserver(schedule);
    observer.observe(legacy, {
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'disabled', 'hidden'],
      characterData: true,
      childList: true,
    });
  }

  /* ---------------- 顶部 Dock ---------------- */
  safeOn(ui.btnOpen, 'click', () => {
    if (typeof app.openFileDialog === 'function') app.openFileDialog();
    else clickLegacy('open-btn');
  });
  safeOn(ui.btnAnnot, 'click', () => clickLegacy('annotate-btn'));
  safeOn(ui.btnPrev, 'click', () => app.viewer.goToPage(app.viewer.currentPage - 1));
  safeOn(ui.btnNext, 'click', () => app.viewer.goToPage(app.viewer.currentPage + 1));
  safeOn(ui.btnPageNum, 'click', () => {
        if (ui.jumpPanel?.classList.contains('open')) {
          closeJumpPanel();
          return;
        }
        openJumpPanel(ui.btnPageNum);
      });
  safeOn(ui.btnView, 'click', (event) => {
    event.stopPropagation();
    const willOpen = !ui.viewMenu?.classList.contains('open');
    if (willOpen) openViewMenu();
    else closeViewMenu();
  });
  safeOn(ui.btnZoomOut, 'click', () => app.viewer.zoomOut());
  safeOn(ui.btnZoomIn, 'click', () => app.viewer.zoomIn());
  safeOn(ui.btnZoomVal, 'click', (event) => {
    event.stopPropagation();
    if (ui.zoomMenu?.classList.contains('open')) closeZoomMenu();
    else openZoomMenu(ui.btnZoomVal);
  });
  safeOn(ui.btnRotate, 'click', () => app.viewer.rotateClockwise());
  safeOn(ui.btnSave, 'click', () => {
    if (typeof app.saveFile === 'function') void app.saveFile();
    else void app.exportPdf?.();
  });
  safeOn(ui.btnFullscreen, 'click', () => {
    void toggleFullscreen();
  });
  safeOn(ui.btnMore, 'click', (event) => {
    event.stopPropagation();
    const willOpen = !ui.topMoreMenu?.classList.contains('open');
    ui.topMoreMenu?.classList.toggle('open', willOpen);
    ui.btnMore?.classList.toggle('on', willOpen);
    if (willOpen) {
      resetMoreSubmenu();
      layoutFloats();
    } else {
      resetMoreSubmenu();
    }
  });
  safeOn(ui.btnToc, 'click', () => openToc());

  $$('#zoomMenu [data-zoom]').forEach((item) => {
    safeOn(item, 'click', async () => {
      const mode = item.dataset.zoom;
      if (mode === 'height') await app.viewer.fitHeight();
      else await app.viewer.fitWidth();
      syncZoomSlider();
      closeZoomMenu();
      showToast(mode === 'height' ? '适应高度' : '适应宽度');
    });
  });
  safeOn(ui.zoomSlider, 'input', () => {
    const percent = Number(ui.zoomSlider.value);
    if (!Number.isFinite(percent)) return;
    if (ui.zoomSliderVal) ui.zoomSliderVal.textContent = `${Math.round(percent)}%`;
    if (ui.zoomTxt) ui.zoomTxt.textContent = `${Math.round(percent)}%`;
    if (ui.menuZoomVal) ui.menuZoomVal.textContent = `${Math.round(percent)}%`;
    void app.viewer.setZoomPercent?.(percent);
  });

  /* 视图菜单里的布局选择：单页 / 双页 / 横向 */
  function setupLayoutMenuItems() {
    if (!ui.viewMenu || ui.viewMenu.querySelector('[data-layout]')) return;
    const layouts = [
      { id: 'single', label: '单页', icon: '<rect x="7" y="4" width="10" height="16" rx="1.5"/>' },
      { id: 'double', label: '双页', icon: '<rect x="3" y="5" width="7.5" height="14" rx="1.2"/><rect x="13.5" y="5" width="7.5" height="14" rx="1.2"/>' },
      { id: 'horizontal', label: '横向', icon: '<rect x="3" y="7" width="8" height="10" rx="1.2"/><rect x="13" y="7" width="8" height="10" rx="1.2"/>' },
    ];
        for (const layout of layouts) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'v-item';
      button.dataset.layout = layout.id;
      button.innerHTML = `
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${layout.icon}</svg>
        <span>${layout.label}</span>
        <svg class="v-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`;
      button.addEventListener('click', async () => {
        await app.viewer.setLayout(layout.id);
        syncViewLayout();
        closeViewMenu();
        showToast(`${layout.label}视图`);
      });
          ui.viewMenu.appendChild(button);
        }
        const sep = document.createElement('div');
        sep.className = 'v-sep';
        ui.viewMenu.appendChild(sep);
        const fits = [
          {
            id: 'width',
            label: '适应宽度',
            icon: '<rect x="3" y="6" width="18" height="12" rx="2"/><line x1="7.5" y1="12" x2="16.5" y2="12"/><polyline points="10 9.8 7.6 12 10 14.2"/><polyline points="14 9.8 16.4 12 14 14.2"/>',
          },
          {
            id: 'height',
            label: '适应高度',
            icon: '<rect x="3" y="6" width="18" height="12" rx="2"/><line x1="12" y1="8.5" x2="12" y2="15.5"/><polyline points="9.8 10.9 12 8.6 14.2 10.9"/><polyline points="9.8 13.1 12 15.4 14.2 13.1"/>',
          },
        ];
        for (const fit of fits) {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'v-item';
          button.dataset.fit = fit.id;
          button.innerHTML = `
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${fit.icon}</svg>
            <span>${fit.label}</span>`;
          button.addEventListener('click', async () => {
            if (fit.id === 'width') await app.viewer.fitWidth();
            else await app.viewer.fitHeight();
            closeViewMenu();
          });
          ui.viewMenu.appendChild(button);
        }
        syncViewLayout();
      }

  function syncViewLayout() {
    if (!ui.viewMenu) return;
    const layout = app.viewer.layout;
    $$('#viewMenu .v-item[data-layout]').forEach((item) => {
      item.classList.toggle('on', item.dataset.layout === layout);
    });
  }
  setupLayoutMenuItems();

  async function openNewInstance() {
    try {
      const opened = await app.platform?.newWindow?.();
      if (!opened) {
        showToast('无法创建新实例，请检查浏览器的弹出窗口拦截设置', 3200);
      }
    } catch (error) {
      console.error('[app] 创建新实例失败', error);
      showToast(`创建新实例失败：${error?.message || error}`, 3600);
    }
  }

  function runTopMore(action) {
    // 切换颜色模式时保持更多菜单打开，方便连续切换
        if (!['theme', 'guides', 'debug', 'language', 'rotate', 'zoomin', 'zoomout'].includes(action)) {
      ui.topMoreMenu?.classList.remove('open');
      ui.btnMore?.classList.remove('on');
    }
    switch (action) {
      case 'toc': openToc(); break;
      case 'save': void (app.saveFile ? app.saveFile() : app.exportPdf?.()); break;
      case 'saveas': void (app.saveFileAs ? app.saveFileAs() : app.savePdfAs?.()); break;
      case 'newinstance': void openNewInstance(); break;
      case 'jump': openJumpPanel(); break;
      case 'search': openSearchPanel(); break;
      case 'zoomin': app.viewer.zoomIn(); break;
      case 'zoomout': app.viewer.zoomOut(); break;
      case 'zoomval': openZoomMenu(ui.btnMore); return;
      case 'rotate': app.viewer.rotateClockwise(); break;
      case 'viewmode': openViewMenu(ui.btnMore); return;
      case 'theme': cycleTheme(); break;
      case 'fullscreen': void toggleFullscreen(); break;
      case 'properties': void openDocumentProperties(); break;
      case 'about': openAboutDialog(); break;
          case 'guides': openMoreSubmenu('guides'); return;
          case 'debug': openMoreSubmenu('debug'); return;
          case 'language': openMoreSubmenu('language'); return;
      default: break;
    }
  }
  $$('#topMoreMenu .m-item').forEach((item) => {
    safeOn(item, 'click', () => runTopMore(item.dataset.act));
  });

  /* ---------------- 面板通用 ---------------- */
  function closePanels() {
    ui.jumpPanel?.classList.remove('open');
    ui.newDocPanel?.classList.remove('open');
    ui.btnPageNum?.classList.remove('on');
    $$('.flat[data-p]').forEach((b) => b.classList.remove('on'));
    ui.btnToc?.classList.remove('on');
    ui.btnMore?.classList.remove('on');
    ui.searchPanel?.classList.remove('open');
    ui.topMoreMenu?.classList.remove('open');
    ui.viewMenu?.classList.remove('open');
    ui.zoomMenu?.classList.remove('open');
    ui.btnView?.classList.remove('on');
    ui.btnZoomVal?.classList.remove('on');
    ui.panel?.classList.remove('open');
    ui.dockItems.forEach((item) => item.classList.remove('expanded'));
    resetMoreSubmenu();
    closeToc();
  }

  /** 关闭“跳至”面板，并同步清掉所有能打开它的按钮的激活态 */
  function closeJumpPanel() {
    ui.jumpPanel?.classList.remove('open');
    ui.btnPageNum?.classList.remove('on');
    document.querySelector('.flat[data-p="jump"]')?.classList.remove('on');
  }

  function openJumpPanel(anchor = ui.btnMore) {
    closePanels();
    state.jumpAnchor = anchor;
    if (ui.jumpInput) {
      ui.jumpInput.value = String(app.viewer.currentPage || 1);
      ui.jumpInput.placeholder = `页码 1 - ${app.viewer.pageCount || 1}`;
    }
    if (ui.jumpSlider) {
      ui.jumpSlider.min = '1';
      ui.jumpSlider.max = String(Math.max(1, app.viewer.pageCount || 1));
      ui.jumpSlider.value = String(Math.max(1, app.viewer.currentPage || 1));
    }
    if (ui.jumpSliderVal) ui.jumpSliderVal.textContent = String(Math.max(1, app.viewer.currentPage || 1));
    ui.jumpPanel?.classList.add('open');
    document.querySelector('.flat[data-p="jump"]')?.classList.add('on');
    if (anchor === ui.btnPageNum) ui.btnPageNum?.classList.add('on');
    layoutFloats();
    ui.jumpInput?.focus();
  }

  function openNewDocPanel() {
    if (!ui.newDocPanel) return;
    if (ui.newDocPanel.classList.contains('open')) {
      ui.newDocPanel.classList.remove('open');
      return;
    }
    closePanels();
    ui.newDocPanel.classList.add('open');
    layoutFloats();
    requestAnimationFrame(() => layoutFloats());
  }

  window.addEventListener('wutong:new-document-request', () => openNewDocPanel());
  $$('#newDocPanel [data-newdoc-ratio]').forEach((button) => {
    safeOn(button, 'click', async () => {
      const ratio = button.dataset.newdocRatio;
      if (!ratio || typeof app.createNewAnnotationDocument !== 'function') return;
      const buttons = $$('#newDocPanel [data-newdoc-ratio]');
      buttons.forEach((item) => { item.disabled = true; });
      ui.newDocPanel?.classList.remove('open');
      try {
        await app.createNewAnnotationDocument(ratio);
      } catch (error) {
        console.error('[new-doc] 新建批注文档失败', error);
        showToast(`新建批注文档失败：${error?.message || error}`, 3600);
      } finally {
        buttons.forEach((item) => { item.disabled = false; });
      }
    });
  });

  function openSearchPanel(anchor = ui.btnMore) {
    if (document.body.classList.contains('mode-annotate')) {
      showToast('批注模式禁用文本搜索');
      return;
    }
    closePanels();
    state.searchAnchor = anchor;
    ui.searchPanel?.classList.add('open');
    document.querySelector('.flat[data-p="search"]')?.classList.add('on');
    layoutFloats();
    ui.searchInput?.focus();
  }

      $$('.flat[data-p]').forEach((button) => {
        safeOn(button, 'click', () => {
      if (button.dataset.p === 'jump') {
        if (ui.jumpPanel?.classList.contains('open')) {
          closeJumpPanel();
        } else {
          openJumpPanel(button);
        }
          } else if (button.dataset.p === 'search') openSearchPanel(button);
        });
      });
  $$('.panel .p-close').forEach((button) => {
    safeOn(button, 'click', (event) => {
      event.stopPropagation();
      const panel = button.closest('.panel');
      if (!panel) return;
      if (panel === ui.panel) {
        // 工具设置面板：同时清掉 expanded（文字旁的小三角要转回去）与 panelTool 状态
        closeToolPanel();
        return;
      }
      panel.classList.remove('open');
      if (panel === ui.jumpPanel) closeJumpPanel();
      if (panel === ui.searchPanel) document.querySelector('.flat[data-p="search"]')?.classList.remove('on');
    });
  });

  function openDebugMenu() {
    // 隐式入口会临时/持续点亮 debug-enabled，让“更多”里也能看到调试入口
    document.body.classList.add('debug-enabled');
    closePanels();
    ui.topMoreMenu?.classList.add('open');
    ui.btnMore?.classList.add('on');
    openMoreSubmenu('debug');
    layoutFloats();
    requestAnimationFrame(() => layoutFloats());
  }

  function submitJump() {
    const raw = (ui.jumpInput?.value || '').trim();
    const debugConfig = app.config?.debug || {};
    const keyword = String(debugConfig.implicitKeyword || '--debug--').trim();
    if (
      debugConfig.implicitEnabled !== false &&
      keyword &&
      raw.toLowerCase() === keyword.toLowerCase()
    ) {
      openDebugMenu();
      return;
    }
    const page = Number.parseInt(raw, 10);
    if (!Number.isFinite(page)) return;
    app.viewer.goToPage(page);
    closeJumpPanel();
  }

  safeOn(ui.btnJumpGo, 'click', submitJump);
  safeOn(ui.jumpInput, 'keydown', (event) => {
    if (event.key === 'Enter') submitJump();
  });
  safeOn(ui.jumpSlider, 'input', () => {
    const page = Math.max(1, Number(ui.jumpSlider.value) || 1);
    if (ui.jumpInput) ui.jumpInput.value = String(page);
    if (ui.jumpSliderVal) ui.jumpSliderVal.textContent = String(page);
    // 只更新输入框，等用户点“跳转”或回车后再真正切页
  });
  safeOn(ui.jumpInput, 'input', () => {
    const page = Number.parseInt(ui.jumpInput.value, 10);
    if (!Number.isFinite(page) || !ui.jumpSlider) return;
    const max = Math.max(1, Number(ui.jumpSlider.max) || app.viewer.pageCount || 1);
    ui.jumpSlider.value = String(Math.min(max, Math.max(1, page)));
    if (ui.jumpSliderVal) ui.jumpSliderVal.textContent = ui.jumpSlider.value;
  });

  /* ---------------- 搜索 ---------------- */
  async function updateSearchInfo() {
    const search = app.search;
    if (!search) return;
    const count = search.count || 0;
    const current = search.currentIndex >= 0 ? search.currentIndex + 1 : 0;
    if (ui.hitInfo) ui.hitInfo.textContent = `${current} / ${count}`;
  }
  safeOn(ui.btnSearchGo, 'click', async () => {
    if (document.body.classList.contains('mode-annotate')) {
      showToast('批注模式禁用文本搜索');
      return;
    }
    const query = (ui.searchInput?.value || '').trim();
    if (!app.search) return;
    await app.search.search(query, state.searchCase);
    await updateSearchInfo();
  });
  safeOn(ui.searchInput, 'keydown', (event) => {
    if (event.key === 'Enter') ui.btnSearchGo?.click();
  });
  safeOn(ui.swCase, 'click', () => {
    state.searchCase = !state.searchCase;
    ui.swCase?.classList.toggle('on', state.searchCase);
  });
  safeOn(ui.btnPrevHit, 'click', async () => {
    await app.search?.prev();
    await updateSearchInfo();
  });
  safeOn(ui.btnNextHit, 'click', async () => {
    await app.search?.next();
    await updateSearchInfo();
  });

  /* ---------------- 主题 ---------------- */
  const THEME_KEY = 'mtui-theme';
  let themeMode = 'system';
  try { themeMode = localStorage.getItem(THEME_KEY) || 'system'; } catch { /* ignore */ }
  const themeVal = $('#themeVal');
  const mql = window.matchMedia('(prefers-color-scheme: dark)');
  function applyTheme() {
    const resolved = themeMode === 'system' ? (mql.matches ? 'dark' : 'light') : themeMode;
    document.documentElement.setAttribute('data-theme', resolved);
    if (themeVal) themeVal.textContent = themeMode === 'system' ? '系统' : themeMode === 'dark' ? '深色' : '浅色';
  }
  function cycleTheme() {
    themeMode = themeMode === 'system' ? 'light' : themeMode === 'light' ? 'dark' : 'system';
    try { localStorage.setItem(THEME_KEY, themeMode); } catch { /* ignore */ }
    applyTheme();
    showToast(`外观：${themeVal?.textContent || ''}`);
  }
  mql.addEventListener?.('change', () => { if (themeMode === 'system') applyTheme(); });
  applyTheme();

  /* ---------------- 目录 ---------------- */
  function buildTocNode(items, depth = 0) {
    const fragment = document.createDocumentFragment();
    for (const item of items) {
      const group = document.createElement('div');
      group.className = 'toc-group';
      const row = document.createElement('div');
      row.className = 'toc-chapter-row';
      const hasChildren = !!item.items?.length;
      if (hasChildren) {
        const caret = document.createElement('button');
        caret.className = 'toc-caret-btn';
        caret.type = 'button';
        caret.title = '展开 / 折叠';
        caret.innerHTML = '<svg class="toc-caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"></polyline></svg>';
        caret.addEventListener('click', (event) => {
          event.stopPropagation();
          const open = group.classList.toggle('open');
          caret.classList.toggle('open', open);
        });
        row.appendChild(caret);
      } else {
        const spacer = document.createElement('span');
        spacer.className = 'toc-caret-btn';
        spacer.style.visibility = 'hidden';
        row.appendChild(spacer);
      }
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `toc-row ${hasChildren ? 'toc-parent' : 'toc-leaf'}`;
      if (item.pageIndex != null) button.dataset.page = String(item.pageIndex + 1);
      const name = document.createElement('span');
      name.className = 'toc-name';
      name.textContent = item.title;
      button.appendChild(name);
      if (item.pageIndex != null) {
        button.addEventListener('click', () => {
          app.viewer.goToPage(item.pageIndex + 1);
          closeToc();
        });
      }
      row.appendChild(button);
      group.appendChild(row);
      if (hasChildren) {
        const sub = document.createElement('div');
        sub.className = 'toc-sub';
        const inner = document.createElement('div');
        inner.className = 'toc-sub-in';
        inner.appendChild(buildTocNode(item.items, depth + 1));
        sub.appendChild(inner);
        group.appendChild(sub);
        group.classList.add('open');
        group.querySelector('.toc-caret-btn')?.classList.add('open');
      }
      fragment.appendChild(group);
    }
    return fragment;
  }

  async function loadToc() {
    if (!ui.tocBody) return;
    ui.tocBody.replaceChildren();
    const loading = document.createElement('p');
    loading.className = 'hint';
    loading.textContent = '加载中…';
    ui.tocBody.appendChild(loading);
    try {
      const outline = await app.engine.getOutline();
      state.outline = outline || [];
      ui.tocBody.replaceChildren();
      if (!state.outline.length) {
        const empty = document.createElement('p');
        empty.className = 'hint';
        empty.textContent = '此 PDF 没有目录';
        ui.tocBody.appendChild(empty);
      } else {
        ui.tocBody.appendChild(buildTocNode(state.outline));
      }
      state.tocLoaded = true;
    } catch (error) {
      console.error('[ui] 目录读取失败', error);
      ui.tocBody.textContent = '目录读取失败';
    }
  }

  async function openToc() {
    closePanels();
    ui.tocDrawer?.classList.add('open');
    ui.tocScrim?.classList.add('show');
    ui.btnToc?.classList.add('on');
    if (!state.tocLoaded) await loadToc();
  }
  function closeToc() {
    ui.tocDrawer?.classList.remove('open');
    ui.tocScrim?.classList.remove('show');
    ui.btnToc?.classList.remove('on');
  }
  safeOn(ui.tocScrim, 'click', closeToc);
  safeOn($('#tocClose'), 'click', closeToc);
  safeOn($('#tocExpandAll'), 'click', () => {
    $$('#tocDrawer .toc-group').forEach((group) => {
      group.classList.add('open');
      group.querySelector('.toc-caret-btn')?.classList.add('open');
    });
  });
  safeOn($('#tocCollapseAll'), 'click', () => {
    $$('#tocDrawer .toc-group').forEach((group) => {
      group.classList.remove('open');
      group.querySelector('.toc-caret-btn')?.classList.remove('open');
    });
  });

  /* ---------------- 底部批注工具栏 ---------------- */
  const PANEL_TITLES = ['选择设置', '多指操作', '笔设置', '荧光笔设置', '擦除设置', '图片设置'];
  const TOOL_BY_INDEX = ['select', 'hand', 'pen', 'highlighter', 'eraser', 'image'];

  function toolState() {
    return app.annotator.getToolState();
  }

  /* ---------------- 当前颜色提示（切到笔 / 荧光笔时，Dock 正上方短暂出现） ---------------- */
  const toolColorHint = document.createElement('button');
  toolColorHint.type = 'button';
  toolColorHint.id = 'toolColorHint';
  toolColorHint.className = 'tool-color-hint';
  toolColorHint.setAttribute('aria-label', '当前颜色（点击打开设置）');
  document.body.appendChild(toolColorHint);
  let toolColorHintTimer = 0;

  function hideToolColorHint() {
    if (toolColorHintTimer) {
      clearTimeout(toolColorHintTimer);
      toolColorHintTimer = 0;
    }
    toolColorHint.classList.remove('is-visible');
  }

  function showToolColorHint(index) {
    const tool = TOOL_BY_INDEX[index];
    if (tool !== 'pen' && tool !== 'highlighter') return;
    const color = toolState()[tool]?.color || (tool === 'highlighter' ? '#facc15' : '#111111');
    toolColorHint.dataset.tool = tool;
    toolColorHint.style.setProperty('--tool-hint-color', color);
    toolColorHint.style.background = color;
    if (ui.dockMain) {
      const rect = ui.dockMain.getBoundingClientRect();
      toolColorHint.style.bottom = `${Math.max(8, window.innerHeight - rect.top + 8)}px`;
    }
    if (toolColorHintTimer) clearTimeout(toolColorHintTimer);
    toolColorHint.classList.add('is-visible');
    toolColorHintTimer = window.setTimeout(() => {
      toolColorHintTimer = 0;
      toolColorHint.classList.remove('is-visible');
    }, 1000);
  }

  toolColorHint.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    const index = TOOL_BY_INDEX.indexOf(toolColorHint.dataset.tool);
    hideToolColorHint();
    const tool = TOOL_BY_INDEX[index];
    if (tool === 'pen' || tool === 'highlighter') openToolPanel(index);
  });
  // 其他操作（点画面、滚动、滚轮、按键）立即收起提示；点击提示自身除外
  window.addEventListener('pointerdown', (event) => {
    if (event.target instanceof Node && toolColorHint.contains(event.target)) return;
    hideToolColorHint();
  }, true);
  window.addEventListener('wheel', hideToolColorHint, { capture: true, passive: true });
  window.addEventListener('keydown', hideToolColorHint, true);
  document.getElementById('viewer')?.addEventListener('scroll', () => {
    // 松手后的惯性滚动只是余速，不算新的用户操作，不能把刚出现的颜色提示灭掉；
    // 主动拖动 / 滚轮等用户操作仍会立即收起提示。
    if (app.viewer?.momentumActive) return;
    hideToolColorHint();
  }, { passive: true });

  function closeToolPanel() {
    state.resetClearConfirm?.();
    ui.panel?.classList.remove('open');
    ui.dockItems.forEach((item) => item.classList.remove('expanded'));
    state.panelTool = -1;
  }

  /** 工具选择：只有再次点击“已选中”的工具，才展开/收起二级菜单 */
  function selectDockTool(index, allowToggle = false) {
    const selectedIndex = ui.dockItems.findIndex((item) => item.classList.contains('selected'));
    if (allowToggle && selectedIndex === index) {
      openToolPanel(index);
      return;
    }
    const tool = TOOL_BY_INDEX[index];
    state.lastTool = tool;
    app.annotator.setTool(tool);
    closeToolPanel();
    ui.dockItems.forEach((item, i) => item.classList.toggle('selected', i === index));
    setDockIndicator(index, true);
  }

  function openToolPanel(index) {
    state.resetClearConfirm?.();
    hideToolColorHint();
    const tool = TOOL_BY_INDEX[index];
    // 图片是“点击画布落点创建”的主工具栏模式，没有二级设置面板。
    if (tool === 'image') {
      closeToolPanel();
      if (ui.dockItems[index]) {
        ui.dockItems.forEach((item, i) => item.classList.toggle('selected', i === index));
        setDockIndicator(index, true);
      }
      return;
    }
    if (state.panelTool === index && ui.panel?.classList.contains('open')) {
      ui.panel.classList.remove('open');
      ui.dockItems.forEach((item) => item.classList.remove('expanded'));
      return;
    }
    state.panelTool = index;
    state.lastTool = tool;
    app.annotator.setTool(tool);
    closePanels();
    if (ui.pTitle) ui.pTitle.textContent = PANEL_TITLES[index];
    $$('#panel .p-body').forEach((el) => el.classList.toggle('show', Number(el.dataset.p) === index));
    ui.panel?.classList.add('open');
    ui.dockItems.forEach((item, i) => item.classList.toggle('expanded', i === index));
    syncPanelValues();
  }

﻿  /* ---------------- 底部四模式 Dock：1:1 移植 dock.html 的胶囊动效 ---------------- */
  if (ui.dockMain) {
    const dock = ui.dockMain;
    const indWrap = ui.indWrap;
    const items = ui.dockItems;
    const N = items.length;
    const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const REST_CLICK = 150;
    const REST_DRAG = 180;
    const SPRING = 'transform 0.45s cubic-bezier(0.34,1.6,0.64,1)';
    const EDGE_SPRING = 'transform 0.45s cubic-bezier(0.32,1.2,0.55,1)';

    let cur = Math.max(0, TOOL_BY_INDEX.indexOf(app.annotator?.activeTool));
    if (cur >= N) cur = 0;
    let startX = 0;
    let currentTranslate = 0;
    let isDragging = false;
    let hasMoved = false;
    let downIdx = 0;
    let itemWidth = 0;
    let wasSelectedBefore = false;
    let activePointer = null;
    let settleTimer = 0;
    let pulseTimer = 0;
    let litRaf = 0;
    let litUntil = 0;

    function updateMetrics() {
      // 浏览模式下 .bottom 整个 display:none，dock.clientWidth 为 0 → 不能把负宽度写进布局。
      itemWidth = Math.max(0, (dock.clientWidth - 16) / N);
      if (itemWidth > 0) dock.style.setProperty('--iw', itemWidth + 'px');
      state.dockWidth = itemWidth;
    }

    function readLen(name) {
      return parseFloat(getComputedStyle(dock).getPropertyValue(name)) || 0;
    }

    function updateLit() {
      const cl = readLen('--tx') + readLen('--pl');
      const cr = readLen('--tx') + itemWidth - readLen('--pr');
      items.forEach((el, k) => {
        const center = (k + 0.5) * itemWidth;
        el.classList.toggle('lit', center >= cl && center <= cr);
      });
    }

    function litLoop() {
      updateLit();
      if (performance.now() < litUntil) {
        litRaf = requestAnimationFrame(litLoop);
      } else {
        litRaf = 0;
        updateLit();
      }
    }

    function kickLit(duration) {
      litUntil = Math.max(litUntil, performance.now() + duration);
      if (!litRaf) litRaf = requestAnimationFrame(litLoop);
    }

    function enterMotion() {
      clearTimeout(settleTimer);
      dock.classList.add('moving');
      kickLit(700);
    }

    function setTravel(on) {
      dock.classList.toggle('travel', on);
      kickLit(700);
    }

    function scheduleRest(delay) {
      clearTimeout(settleTimer);
      settleTimer = setTimeout(() => {
        dock.classList.remove('moving', 'dragging', 'travel');
        kickLit(700);
      }, delay);
    }

    function setPosition(targetX, animate = true, isDrag = false, atEdge = false) {
      if (!animate) {
        dock.classList.add('noanim');
        indWrap.style.transition = 'none';
      } else if (isDrag) {
        indWrap.style.transition = 'transform 0.1s linear';
      } else {
        indWrap.style.transition = atEdge ? EDGE_SPRING : SPRING;
      }

      const minX = 0;
      const maxX = (N - 1) * itemWidth;
      let finalX = targetX;

      if (finalX < minX) {
        finalX = minX - Math.pow(minX - finalX, 0.8);
      }
      if (finalX > maxX) {
        finalX = maxX + Math.pow(finalX - maxX, 0.8);
      }

      indWrap.style.transform = `translateX(${finalX}px)`;
      dock.style.setProperty('--tx', finalX + 'px');
      currentTranslate = finalX;

      if (!animate) {
        void dock.offsetWidth;
        dock.classList.remove('noanim');
        updateLit();
      } else {
        kickLit(700);
      }
    }

    function setPositionByIndex(i, animate = true) {
      dock.classList.toggle('edge', i === 0 || i === N - 1);
      setPosition(i * itemWidth, animate, false, i === 0 || i === N - 1);
    }

    function updateSelection(i) {
      const changed = i !== cur;
      if (changed) {
        // 与既有业务保持一致：切换工具时收起二级面板
        closeToolPanel();
      }
      cur = i;
      items.forEach((el, k) => {
        el.classList.toggle('selected', k === i);
        el.setAttribute('aria-pressed', k === i ? 'true' : 'false');
      });
      if (changed) {
        const tool = TOOL_BY_INDEX[i];
        if (tool) {
          state.lastTool = tool;
          app.annotator.setTool(tool);
        }
        // 从别的模式切到笔 / 荧光笔：短暂显示当前颜色小圆（其他切换则收起）
        hideToolColorHint();
        if (tool === 'pen' || tool === 'highlighter') showToolColorHint(i);
      }
    }

    function idxFromClientX(x) {
      const rect = dock.getBoundingClientRect();
      const rel = x - rect.left - dock.clientLeft - 8;
      return Math.max(0, Math.min(N - 1, Math.floor(rel / itemWidth)));
    }

    dock.addEventListener('pointerdown', (e) => {
      if (activePointer !== null) return;
      activePointer = e.pointerId;
      clearTimeout(pulseTimer);
      updateMetrics();

      const idx = idxFromClientX(e.clientX);
      wasSelectedBefore = cur === idx;
      downIdx = idx;
      isDragging = true;
      hasMoved = false;
      startX = e.clientX;
      try { dock.setPointerCapture(e.pointerId); } catch { /* ignore */ }

      enterMotion();
      setTravel(!wasSelectedBefore);
      updateSelection(idx);
      setPositionByIndex(idx, true);
    });

    dock.addEventListener('pointermove', (e) => {
      if (!isDragging || e.pointerId !== activePointer) return;

      if (Math.abs(e.clientX - startX) > 2) {
        if (!hasMoved) {
          hasMoved = true;
          dock.classList.add('dragging');
          setTravel(true);
        }

        const rect = dock.getBoundingClientRect();
        setPosition(e.clientX - rect.left - dock.clientLeft - 8 - itemWidth / 2, true, true);
      }
    });

    function finishDrag(e, cancelled) {
      if (!isDragging || e.pointerId !== activePointer) return;

      isDragging = false;
      activePointer = null;
      dock.classList.remove('dragging');

      try {
        dock.releasePointerCapture(e.pointerId);
      } catch { /* ignore */ }

      // 以松手时指针下面的按钮为准（轻滑中途离开再回到同一按钮，也能正确展开菜单）
      let releaseIdx = -1;
      if (!cancelled && typeof document.elementFromPoint === 'function') {
        const releaseItem = document.elementFromPoint(e.clientX, e.clientY)?.closest?.('#dockMain .item');
        if (releaseItem) releaseIdx = items.indexOf(releaseItem);
      }
      let idx = cancelled
        ? cur
        : releaseIdx >= 0
          ? releaseIdx
          : Math.round(currentTranslate / itemWidth);
      idx = Math.max(0, Math.min(N - 1, idx));

      updateSelection(idx);
      setPositionByIndex(idx, true);
      scheduleRest(hasMoved ? REST_DRAG : REST_CLICK);

      // 恢复原来的「轻滑也能打开菜单」：按下前就是已选中的按钮、松手时仍在它上面即可，
      // 不要求 hasMoved === false（轻滑期间胶囊的 travel / dragging 动效照常播放）。
      const releasedOnSelected =
        !cancelled &&
        wasSelectedBefore &&
        (releaseIdx >= 0 ? releaseIdx === downIdx : idx === downIdx);
      if (releasedOnSelected) {
        // 与 dock.html 的 expandedIdx 同义：再点一次已选中的按钮 → 展开/收起设置面板
        openToolPanel(idx);
      } else if (hasMoved && ui.panel?.classList.contains('open')) {
        closeToolPanel();
      }
    }

    dock.addEventListener('pointerup', (e) => finishDrag(e, false));
    dock.addEventListener('pointercancel', (e) => finishDrag(e, true));

    dock.addEventListener('click', (e) => {
      if (e.detail !== 0) return;
      const btn = e.target.closest('.item');
      if (!btn) return;

      clearTimeout(pulseTimer);
      updateMetrics();

      const i = +btn.dataset.i;
      const was = cur === i;

      enterMotion();
      setTravel(!was);
      updateSelection(i);
      setPositionByIndex(i, true);
      scheduleRest(REST_CLICK);

      if (was) openToolPanel(i);
    });

    dock.addEventListener('contextmenu', (e) => e.preventDefault());
    dock.addEventListener('dragstart', (e) => e.preventDefault());

    window.addEventListener('resize', () => {
      updateMetrics();
      setPositionByIndex(cur, false);
    });
    // 浏览模式下 .bottom 是 display:none：监听 Dock 自己的尺寸变化，
    // 切到批注模式真正可见时再测量并定位胶囊（避免在每次状态同步时读 clientWidth 强制布局）。
    if (typeof ResizeObserver !== 'undefined') {
      const dockResizeObserver = new ResizeObserver(() => {
        const before = itemWidth;
        updateMetrics();
        if (itemWidth > 0 && Math.abs(itemWidth - before) > 0.05) {
          setPositionByIndex(cur, false);
        }
      });
      dockResizeObserver.observe(dock);
    }

    items.forEach((el, k) => {
      el.classList.toggle('selected', k === cur);
      el.setAttribute('aria-pressed', k === cur ? 'true' : 'false');
    });
    updateMetrics();
    if (itemWidth > 0) setPositionByIndex(cur, false);
    setTimeout(() => {
      updateMetrics();
      if (itemWidth > 0) setPositionByIndex(cur, false);
    }, 50);

    if (!reduceMotion) {
      pulseTimer = setTimeout(() => {
        enterMotion();
        scheduleRest(180);
      }, 700);
    }

    dockController = {
      sync(index, animate = true) {
        if (!(index >= 0 && index < N)) return;
        if (itemWidth <= 0) {
          // Dock 还不可见（浏览模式）：只同步选中态，等可见后的 sync 再定位胶囊。
          updateSelection(index);
          return;
        }
        if (index === cur) {
          items.forEach((el, k) => {
            el.classList.toggle('selected', k === index);
            el.setAttribute('aria-pressed', k === index ? 'true' : 'false');
          });
          return;
        }
        updateSelection(index);
        if (animate === false) {
          setPositionByIndex(index, false);
          return;
        }
        enterMotion();
        setTravel(true);
        setPositionByIndex(index, true);
        scheduleRest(REST_CLICK);
      },
      isBusy: () => isDragging,
    };
  }

  safeOn(ui.moreBtn, 'click', (event) => {
    event.stopPropagation();
    const willOpen = !ui.moreMenu?.classList.contains('open');
    ui.moreMenu?.classList.toggle('open', willOpen);
    ui.moreBtn?.classList.toggle('on', willOpen);
    if (willOpen) layoutFloats();
  });

  // 轻划触发：手指/鼠标在按钮上按下后轻微滑动，pointerup 常常落在按钮外，
  // 浏览器就不会派发 click（用户会感觉“点了没反应”）。这里按“按下→松手”的位移
  // 和实际落点来判定一次意图点击：原地轻划也触发；原生 click 随后到达时只放行一次，
  // 避免同一手势撤销/重做两次。键盘回车/空格和脚本 .click() 仍走普通 click。
  const bindLightSlideActivation = (() => {
    /** @type {Map<number, { el: HTMLElement, action: () => void, x: number, y: number, slop: number }>} */
    const presses = new Map();
    let suppressEl = null;
    let suppressUntil = 0;
    const finish = (event, cancelled) => {
      const press = presses.get(event.pointerId);
      if (!press) return;
      presses.delete(event.pointerId);
      if (cancelled || press.el.disabled) return;
      if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > press.slop) return;
      // 松手落在另一个可交互控件（例如从撤销滑到重做）上时不抢那个控件；
      // 落点在原按钮上、按钮边缘附近或空白处，才算这次轻划。
      const under = document.elementFromPoint?.(event.clientX, event.clientY);
      const other = under?.closest?.('button, a, input, select, textarea, [role="button"]');
      if (other && other !== press.el && !press.el.contains(other)) return;
      suppressEl = press.el;
      suppressUntil = performance.now() + 600;
      press.action();
    };
    window.addEventListener('pointerup', (event) => finish(event, false), true);
    window.addEventListener('pointercancel', (event) => finish(event, true), true);
    return (el, action) => {
      if (!el) return;
      el.addEventListener('pointerdown', (event) => {
        if (el.disabled) return;
        if (event.pointerType === 'mouse' && event.button !== 0) return;
        if (event.isPrimary === false) return;
        presses.set(event.pointerId, {
          el,
          action,
          x: event.clientX,
          y: event.clientY,
          // 触摸/手写笔的轻微滑动更常见，容差稍大；鼠标收紧一些，避免真正的拖拽误触。
          slop: event.pointerType === 'mouse' ? 10 : 18,
        });
      });
      el.addEventListener('click', (event) => {
        if (event.detail > 0 && suppressEl === el && performance.now() <= suppressUntil) {
          suppressEl = null;
          suppressUntil = 0;
          return;
        }
        action();
      });
    };
  })();

  ui.moreItems.forEach((item, index) => {
    bindLightSlideActivation(item, () => {
      ui.moreMenu?.classList.remove('open');
      ui.moreBtn?.classList.remove('on');
      if (index === 0) clickLegacy('insert-blank-btn');
      else if (index === 1) clickLegacy('delete-page-btn');
      else if (index === 2) app.annotator.undo();
      else if (index === 3) app.annotator.redo();
    });
  });
  // 底部左右两组 act：0/1 撤销重做，2/3 添加/删除页
  ui.bottomActs.forEach((button, index) => {
    bindLightSlideActivation(button, () => {
      if (index === 0) app.annotator.undo();
      else if (index === 1) app.annotator.redo();
      else if (index === 2) clickLegacy('insert-blank-btn');
      else if (index === 3) clickLegacy('delete-page-btn');
    });
  });

  /* ---------------- 图片批注：主工具栏落点创建 + 菜单替换图片 ---------------- */
  // 图片工具选中后单击画布：使用内置占位图，以落点为中心创建，随后切到选择工具便于调整。
  async function addPlaceholderAt(detail) {
    if (!app.mode?.isAnnotating) return;
    const pageIndex = Number.isInteger(detail?.pageIndex)
      ? detail.pageIndex
      : Math.max(0, (app.viewer.currentPage || 1) - 1);
    const pageNumber = pageIndex + 1;
    // rect 使用 PDF user space：必须取未叠加 /Rotate 的原始页面尺寸
    const size = app.engine.getRawPageSize?.(pageNumber) || app.engine.getPageSize(pageNumber, 0);
    try {
      const annotation = await createPlaceholderImageAnnotation({
        pageIndex,
        pageWidth: size.width,
        pageHeight: size.height,
        centerX: Number(detail?.pdfX),
        centerY: Number(detail?.pdfY),
      });
      app.annotator.addImageAnnotation(annotation);
      if (app.annotator.activeTool !== 'select') app.annotator.setTool('select');
      app.annotator.selectImage(annotation.id);
      showToast('已添加图片批注，可在菜单中“替换图片”', 2600);
    } catch (error) {
      console.error('[image] 创建占位图片批注失败', error);
      showToast(`添加图片失败：${error?.message || error}`, 3600);
    }
  }
  window.addEventListener('wutong:image-place', (event) => {
    void addPlaceholderAt(event.detail || {});
  });

  // “替换图片”菜单：把选择的本地图片替换到当前选中的图片批注上（保留位置/层级等）
  let pendingReplaceIds = [];
  window.addEventListener('wutong:selection-replace-image', (event) => {
    const ids = Array.isArray(event.detail?.ids)
      ? event.detail.ids.filter((id) => typeof id === 'string' && id)
      : [];
    if (!ids.length) return;
    if (!app.mode?.isAnnotating) {
      showToast('请先进入批注模式');
      return;
    }
    pendingReplaceIds = ids;
    ui.imageInput?.click();
  });
  safeOn(ui.imageInput, 'change', async () => {
    const files = [...(ui.imageInput.files || [])];
    ui.imageInput.value = '';
    const ids = pendingReplaceIds;
    pendingReplaceIds = [];
    if (!files.length || !ids.length) return;
    const file = files[0];
    if (!isSupportedImageFile(file)) {
      showToast('不支持的图片格式，请选择 PNG、JPEG、WebP、GIF 或 BMP', 3600);
      return;
    }
    try {
      const prepared = await readImageFile(file, { fileName: file.name || '' });
      let replaced = 0;
      for (const id of ids) {
        if (app.annotator.replaceImageSource(id, prepared)) replaced += 1;
      }
      if (replaced > 0) showToast(`已替换 ${replaced} 张图片`, 2400);
      else showToast('选中的图片已不存在', 3000);
    } catch (error) {
      console.error('[image] 替换图片失败', error);
      showToast(`替换图片失败：${error?.message || error}`, 3600);
    }
  });
  // 预热默认占位图，首次点击“图片”工具落点时无需等待加载
  void preloadPlaceholderImage();

  // 选择模式跨页移动后请求视图跳转（选区由 AnnotateSelection 跟随）
  window.addEventListener('wutong:goto-page', (event) => {
    const detail = event.detail || {};
    const pageIndex = Number(detail.pageIndex);
    if (!Number.isInteger(pageIndex) || pageIndex < 0) return;
    const targetPage = pageIndex + 1;
    app.viewer?.goToPage?.(targetPage);
    if (detail.source === 'selection-move' && detail.count) {
      showToast(`已移动 ${detail.count} 个批注到第 ${targetPage} 页`, 2400);
    }
  });

  /* ---------------- 设置面板控制 ---------------- */
  const swatchContainers = $$('#panel .swatches');
  function buildSwatches() {
    swatchContainers.forEach((box) => {
      box.replaceChildren();
      const panelIndex = Number(box.closest('.p-body')?.dataset.p);
      const tool = TOOL_BY_INDEX[panelIndex];
      const palette = tool === 'highlighter'
        ? (app.config?.colors?.highlighter || [])
        : (app.config?.colors?.pen || []);
      if (!palette.length) return;
      palette.forEach((color) => {
        const swatch = document.createElement('button');
        swatch.type = 'button';
        swatch.className = 'sw';
        swatch.dataset.color = color;
            swatch.style.background = color;
            swatch.style.setProperty('--sw-color', color);
            swatch.addEventListener('click', () => {
              app.annotator.updateToolSetting(tool, 'color', color);
              state.colorSources[tool] = 'preset';
              syncPanelValues();
            });
        box.appendChild(swatch);
      });
      const custom = document.createElement('button');
      custom.type = 'button';
      custom.className = 'sw sw-custom';
      custom.title = '自定义颜色';
      custom.setAttribute('aria-label', '自定义颜色');
          custom.innerHTML = '<span class="sw-glyph" aria-hidden="true"></span>';
      custom.addEventListener('click', () => {
        const color = app.annotator?.getToolState?.()[tool]?.color || (tool === 'highlighter' ? '#facc15' : '#111111');
        closeToolPanel();
        showColorPicker(tool, color);
      });
      const eyedrop = document.createElement('button');
      eyedrop.type = 'button';
      eyedrop.className = 'sw sw-eyedrop';
          eyedrop.title = '取色器';
          eyedrop.setAttribute('aria-label', '取色器');
          eyedrop.innerHTML = '<span class="sw-glyph" aria-hidden="true"></span>';
      eyedrop.addEventListener('click', () => startEyedropper(tool));
      box.append(custom, eyedrop);
    });
  }

  const rangeBindings = [
    { panel: 2, selector: 'input[type=range]', key: 'width', digits: 1 },
    { panel: 3, selector: 'input[type=range]', key: 'width', digits: 1 },
    { panel: 3, selector: 'input[type=range][data-dec="2"]', key: 'opacity', digits: 2 },
    { panel: 4, selector: 'input[type=range]', key: 'radius', digits: 0 },
  ];

  function bindRange(panelIndex, input, key, digits) {
    if (!input) return;
    const tool = TOOL_BY_INDEX[panelIndex];
    input.addEventListener('input', () => {
      app.annotator.updateToolSetting(tool, key, Number(input.value));
      const out = input.closest('.row')?.querySelector('.val');
      if (out) out.textContent = Number(input.value).toFixed(digits);
    });
  }

  function configureRange(input, limits, digits) {
    if (!input || !limits) return;
    input.min = String(limits.min);
    input.max = String(limits.max);
    input.step = String(limits.step);
    const out = input.closest('.row')?.querySelector('.val');
    if (out) out.textContent = Number(input.value || 0).toFixed(digits);
  }

  const segmentedGroups = $$('#panel .seg');
  function layoutSegmentIndicator(seg, animate = true) {
    const indicator = seg.querySelector('.seg-ind');
    if (!indicator) return;
    const buttons = [...seg.querySelectorAll('button')];
    const index = Math.max(0, buttons.findIndex((button) => button.classList.contains('on')));
    const width = (seg.clientWidth - 4) / Math.max(1, buttons.length);
    if (width <= 0) return;
    indicator.style.width = `${width}px`;
    if (animate) {
      indicator.style.transform = `translateX(${index * width}px)`;
    } else {
      indicator.style.transition = 'none';
      indicator.style.transform = `translateX(${index * width}px)`;
      void indicator.offsetWidth;
      indicator.style.transition = '';
    }
  }

  function setupSegmentIndicators() {
    segmentedGroups.forEach((seg) => {
      const indicator = document.createElement('div');
      indicator.className = 'seg-ind';
      seg.insertBefore(indicator, seg.firstChild);
      seg.addEventListener('click', (event) => {
        const button = event.target instanceof Element ? event.target.closest('button') : null;
        if (!button) return;
        [...seg.querySelectorAll('button')].forEach((item) => item.classList.toggle('on', item === button));
        layoutSegmentIndicator(seg, true);
      });
      layoutSegmentIndicator(seg, false);
      if (window.ResizeObserver) new ResizeObserver(() => layoutSegmentIndicator(seg, false)).observe(seg);
    });
  }

  function setupPanelControls() {
    const bodyOf = (index) => $(`#panel .p-body[data-p="${index}"]`);

    // 手：多指模式
    const handSeg = $$('.seg button', bodyOf(1));
    const multiModes = ['multi-draw', 'zoom-pan', 'pan', 'zoom'];
    handSeg.forEach((button, index) => {
      safeOn(button, 'click', () => {
        app.annotator.updateToolSetting('hand', 'multiTouch', multiModes[index]);
        syncPanelValues();
      });
    });

    // 笔：样式 / 模式 / 箭头
    const penBody = bodyOf(2);
    const penSegs = $$('.seg', penBody);
    const styles = ['solid', 'dashed', 'dashdot'];
    $$('button', penSegs[0]).forEach((button, index) => {
      safeOn(button, 'click', () => {
        app.annotator.updateToolSetting('pen', 'style', styles[index]);
        syncPanelValues();
      });
    });
    $$('button', penSegs[1]).forEach((button, index) => {
      safeOn(button, 'click', () => {
        app.annotator.updateToolSetting('pen', 'mode', index === 0 ? 'free' : 'line');
        syncPanelValues();
      });
    });
    const penArrow = $('.switch', penBody);
    safeOn(penArrow, 'click', () => {
      const current = !!toolState().pen.isArrow;
      app.annotator.updateToolSetting('pen', 'isArrow', !current);
      syncPanelValues();
    });
    bindRange(2, $('input[type=range]', penBody), 'width', 1);

    // 荧光笔：模式 / 叠放 / 粗细 / 透明度
    const hiBody = bodyOf(3);
    const hiSegs = $$('.seg', hiBody);
    $$('button', hiSegs[0]).forEach((button, index) => {
      safeOn(button, 'click', () => {
        app.annotator.updateToolSetting('highlighter', 'mode', index === 0 ? 'free' : 'line');
        syncPanelValues();
      });
    });
    $$('button', hiSegs[1]).forEach((button, index) => {
      safeOn(button, 'click', () => {
        app.annotator.updateToolSetting('highlighter', 'layerOrder', index === 0 ? 'below' : 'above');
        syncPanelValues();
      });
    });
    const hiRanges = $$('input[type=range]', hiBody);
    bindRange(3, hiRanges[0], 'width', 1);
    bindRange(3, hiRanges[1], 'opacity', 2);

    // 选择：矩形 / 画圈
    const selectBody = bodyOf(0);
    const selectButtons = $$('.selection-mode-seg button', selectBody);
    selectButtons.forEach((button) => {
      safeOn(button, 'click', () => {
        app.annotator.updateToolSetting('select', 'mode', button.dataset.selectMode === 'lasso' ? 'lasso' : 'rect');
        syncPanelValues();
      });
    });

    // 擦除：模式 / 半径 + 清除整页
    const eraserBody = bodyOf(4);
    $$('.eraser-mode-seg button', eraserBody).forEach((button) => {
      safeOn(button, 'click', () => {
        app.annotator.updateToolSetting(
          'eraser',
          'mode',
          button.dataset.eraserMode === 'area' ? 'area' : 'stroke'
        );
        syncPanelValues();
      });
    });
    const eraserRange = $('input[type=range]', eraserBody);
    safeOn(eraserRange, 'input', () => {
      const mode = toolState().eraser?.mode === 'area' ? 'area' : 'stroke';
      app.annotator.updateToolSetting(
        'eraser',
        mode === 'area' ? 'areaRadius' : 'radius',
        Number(eraserRange.value)
      );
      const out = eraserRange.closest('.row')?.querySelector('.val');
      if (out) out.textContent = Number(eraserRange.value).toFixed(0);
    });
    const danger = $('.danger', eraserBody);
    if (danger) {
      const idleText = danger.textContent;
      let armed = false;
      const reset = () => {
        armed = false;
        clearTimeout(state.clearConfirmTimer);
        danger.classList.remove('confirm');
        danger.textContent = idleText;
      };
      state.resetClearConfirm = reset;
      safeOn(danger, 'click', () => {
        if (!armed) {
          armed = true;
          danger.classList.add('confirm');
          danger.textContent = '再次点击清除整页';
          clearTimeout(state.clearConfirmTimer);
          state.clearConfirmTimer = window.setTimeout(reset, 2800);
          showToast('再次点击「清除整页」确认');
          return;
        }
        reset();
        const page = app.viewer.currentPage;
        if (app.annotator.clearPage(page)) showToast('已按作用域清除本页批注（可撤销）');
        else showToast('当前作用域内没有可清除的批注');
      });
    }

    // 选择 / 擦除作用域：复用现有 switch 样式与行为
    $$('.switch[data-scope-tool][data-scope]').forEach((toggle) => {
      safeOn(toggle, 'click', () => {
        const tool = toggle.dataset.scopeTool;
        const key = toggle.dataset.scope;
        if ((tool !== 'select' && tool !== 'eraser') || !key) return;
        if (toggle.disabled) return;
        if (tool === 'eraser' && key === 'image' && toolState().eraser?.mode === 'area') return;
        const scope = app.annotator.getScope(tool);
        scope[key] = !scope[key];
        app.annotator.updateToolSetting(tool, 'scope', scope);
        syncPanelValues();
      });
    });
  }

  function syncPanelValues() {
    if (!ui.panel?.classList.contains('open')) return;
    const toolValues = app.annotator.getToolState();
    const current = toolValues.active;
    const index = TOOL_BY_INDEX.indexOf(current);
    if (index >= 0 && state.panelTool !== index) {
      state.panelTool = index;
      if (ui.pTitle) ui.pTitle.textContent = PANEL_TITLES[index];
      $$('#panel .p-body').forEach((el) => el.classList.toggle('show', Number(el.dataset.p) === index));
    }
    const panelIndex = index >= 0 ? index : 2;
    const bodyOf = (i) => $(`#panel .p-body[data-p="${i}"]`);

    // segmented 选中态
    const setSeg = (container, labels) => {
      if (!container) return;
      const buttons = [...container.querySelectorAll('button')];
      labels.forEach((active, i) => buttons[i]?.classList.toggle('on', !!active));
    };
    setSeg(bodyOf(1)?.querySelector('.seg'), [
      toolValues.hand.multiTouch === 'multi-draw',
      toolValues.hand.multiTouch === 'zoom-pan',
      toolValues.hand.multiTouch === 'pan',
      toolValues.hand.multiTouch === 'zoom',
    ]);
    const penSegs = $$('.seg', bodyOf(2));
    setSeg(penSegs[0], ['solid', 'dashed', 'dashdot'].map((s) => toolValues.pen.style === s));
    setSeg(penSegs[1], [toolValues.pen.mode === 'free', toolValues.pen.mode === 'line']);
    bodyOf(2)?.querySelector('.switch')?.classList.toggle('on', !!toolValues.pen.isArrow);
    const hiSegs = $$('.seg', bodyOf(3));
    setSeg(hiSegs[0], [toolValues.highlighter.mode === 'free', toolValues.highlighter.mode === 'line']);
    setSeg(hiSegs[1], [toolValues.highlighter.layerOrder === 'below', toolValues.highlighter.layerOrder === 'above']);
    setSeg(bodyOf(0)?.querySelector('.selection-mode-seg'), [
      toolValues.select?.mode !== 'lasso',
      toolValues.select?.mode === 'lasso',
    ]);
    const eraserAreaMode = toolValues.eraser?.mode === 'area';
    setSeg(bodyOf(4)?.querySelector('.eraser-mode-seg'), [
      !eraserAreaMode,
      eraserAreaMode,
    ]);
    for (const toggle of $$('.switch[data-scope-tool][data-scope]')) {
      const tool = toggle.dataset.scopeTool;
      const key = toggle.dataset.scope;
      const scope = app.annotator.getScope(tool);
      const blockedAreaImage =
        tool === 'eraser' && key === 'image' && eraserAreaMode;
      const on = blockedAreaImage ? false : !!scope[key];
      toggle.classList.toggle('on', on);
      toggle.setAttribute('aria-pressed', on ? 'true' : 'false');
      toggle.disabled = blockedAreaImage;
      toggle.setAttribute('aria-disabled', blockedAreaImage ? 'true' : 'false');
    }

    // 区间来自 config / annotator limits
    const limits = app.annotator.getLimits();
    const widthLimits = app.annotator.getWidthLimits('pen');
    const hiWidthLimits = app.annotator.getWidthLimits('highlighter');
    configureRange($('input[type=range]', bodyOf(2)), widthLimits, 1);
    const hiInputs = $$('input[type=range]', bodyOf(3));
    configureRange(hiInputs[0], hiWidthLimits, 1);
    configureRange(hiInputs[1], limits.opacity, 2);
    configureRange(
      $('input[type=range]', bodyOf(4)),
      eraserAreaMode ? limits.areaRadius : limits.radius,
      0
    );
    // range 值
    const setRange = (input, value, digits) => {
      if (!input) return;
      if (document.activeElement !== input) input.value = String(value);
      const out = input.closest('.row')?.querySelector('.val');
      if (out) out.textContent = Number(value).toFixed(digits);
    };
    setRange($('input[type=range]', bodyOf(2)), toolValues.pen.width, 1);
    const hiRanges = $$('input[type=range]', bodyOf(3));
    setRange(hiRanges[0], toolValues.highlighter.width, 1);
    setRange(hiRanges[1], toolValues.highlighter.opacity, 2);
    setRange(
      $('input[type=range]', bodyOf(4)),
      eraserAreaMode ? toolValues.eraser.areaRadius : toolValues.eraser.radius,
      0
    );
    const eraserHint = bodyOf(4)?.querySelector('.hint');
    if (eraserHint) {
      eraserHint.textContent = eraserAreaMode
        ? '方形范围擦除：只擦除划过的面积，未滑到的笔迹保留（图片批注不受影响）'
        : '按作用域擦除对应批注，不影响页面内容';
    }

    // 颜色选中态
    swatchContainers.forEach((box) => {
      const panelIndex = Number(box.closest('.p-body')?.dataset.p);
      const tool = TOOL_BY_INDEX[panelIndex];
      const activeColor = String(toolState()[tool]?.color || '').toLowerCase();
      const palette = (tool === 'highlighter'
        ? (app.config?.colors?.highlighter || [])
        : (app.config?.colors?.pen || [])).map((color) => String(color).toLowerCase());
      let source = state.colorSources[tool];
      if (source !== 'custom' && source !== 'eyedropper' && source !== 'preset') {
        source = palette.includes(activeColor) ? 'preset' : 'custom';
      }
      state.colorSources[tool] = source;
      // 自定义颜色 / 取色器默认不显示工具默认色：未设定过就是透明，图标仍可见。
      if (source === 'custom' && !state.customColors[tool]) state.customColors[tool] = activeColor || null;
      if (source === 'eyedropper' && !state.eyedropColors[tool]) state.eyedropColors[tool] = activeColor || null;
      const customFill = state.customColors[tool] || 'transparent';
      const eyedropFill = state.eyedropColors[tool] || 'transparent';
      $$('.sw', box).forEach((swatch) => {
        if (swatch.classList.contains('sw-custom')) {
          const filled = !!state.customColors[tool];
          swatch.classList.toggle('on', source === 'custom' && filled);
          swatch.classList.toggle('is-empty', !filled);
          swatch.style.setProperty('--sw-fill', customFill);
          swatch.style.setProperty('--sw-color', filled ? customFill : 'transparent');
        } else if (swatch.classList.contains('sw-eyedrop')) {
          const filled = !!state.eyedropColors[tool];
          swatch.classList.toggle('on', source === 'eyedropper' && filled);
          swatch.classList.toggle('is-empty', !filled);
          swatch.style.setProperty('--sw-fill', eyedropFill);
          swatch.style.setProperty('--sw-color', filled ? eyedropFill : 'transparent');
        } else {
          swatch.classList.toggle(
            'on',
            source === 'preset' && String(swatch.dataset.color || '').toLowerCase() === activeColor
          );
        }
      });
    });
    // 当前工具 dock 高亮
    ui.dockItems.forEach((item, i) => item.classList.toggle('selected', i === panelIndex));
    segmentedGroups.forEach((seg) => layoutSegmentIndicator(seg, true));
  }

  buildSwatches();
  setupPanelControls();
  setupSegmentIndicators();
  window.addEventListener('resize', () => segmentedGroups.forEach((seg) => layoutSegmentIndicator(seg, false)));

  /* ---------------- 触感/按压反馈（来自原 UI 的动效细节） ---------------- */
  function bindPress(el) {
    el.addEventListener('pointerdown', (event) => {
      el.classList.add('pressed');
      try { el.setPointerCapture?.(event.pointerId); } catch { /* ignore */ }
    });
    const release = () => window.setTimeout(() => el.classList.remove('pressed'), 100);
    el.addEventListener('pointerup', release);
    el.addEventListener('pointercancel', release);
    el.addEventListener('contextmenu', (event) => event.preventDefault());
  }
  $$('.act, .more-btn, .more-item, .flat, .m-item, .v-item').forEach(bindPress);

  /* ---------------- 鼠标 hover 能力检测：触屏设备不产生粘滞 hover ---------------- */
  const markTouchHover = () => {
    document.documentElement.classList.add('is-touch');
    document.documentElement.classList.remove('has-mouse');
  };
  window.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'touch') markTouchHover();
  }, { capture: true, passive: true });
  window.addEventListener('touchstart', markTouchHover, { capture: true, passive: true });
  window.addEventListener(
    'pointermove',
    (event) => {
      if (event.pointerType === 'touch') {
        markTouchHover();
        return;
      }
      if (event.pointerType === 'mouse') {
        // Tauri/WebView2 在手指抬起后可能补发 pointerType=mouse 的兼容事件；
        // 只有真实鼠标移动才重新启用 hover，避免触摸后 hover 粘住。
        if (
          document.documentElement.classList.contains('is-touch') &&
          Math.abs(event.movementX || 0) + Math.abs(event.movementY || 0) === 0
        ) {
          return;
        }
        document.documentElement.classList.remove('is-touch');
        document.documentElement.classList.add('has-mouse');
      }
    },
    { passive: true }
  );

  /* ---------------- 全局关闭浮层 ---------------- */
  document.addEventListener('pointerdown', (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (ui.viewMenu?.classList.contains('open') && !ui.viewMenu.contains(target) && !ui.btnView?.contains(target)) {
      closeViewMenu();
    }
    if (ui.zoomMenu?.classList.contains('open') && !ui.zoomMenu.contains(target) && !ui.btnZoomVal?.contains(target)) {
      closeZoomMenu();
    }
    if (ui.topMoreMenu?.classList.contains('open') && !ui.topMoreMenu.contains(target) && !ui.btnMore?.contains(target)) {
      closeTopMoreMenu();
    }
    if (ui.moreMenu?.classList.contains('open') && !ui.moreMenu.contains(target) && !ui.moreBtn?.contains(target)) {
      ui.moreMenu.classList.remove('open');
      ui.moreBtn?.classList.remove('on');
    }
    if (ui.panel?.classList.contains('open') && !ui.panel.contains(target) && !target.closest('.bottom')) {
      closeToolPanel();
    }
    if (
      ui.jumpPanel?.classList.contains('open') &&
      !ui.jumpPanel.contains(target) &&
      !target.closest('[data-p="jump"], #btnPageNum')
    ) {
      closeJumpPanel();
    }
    if (ui.searchPanel?.classList.contains('open') && !ui.searchPanel.contains(target) && !target.closest('[data-p="search"]')) {
      ui.searchPanel.classList.remove('open');
      document.querySelector('.flat[data-p="search"]')?.classList.remove('on');
    }
    if (
      ui.newDocPanel?.classList.contains('open') &&
      !ui.newDocPanel.contains(target) &&
      !ui.btnAnnot?.contains(target)
    ) {
      ui.newDocPanel.classList.remove('open');
    }
  });

  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closePanels();
  });

  /* ---------------- 页面/缩放状态同步 ---------------- */
  observeLegacy();
  syncUiState();

  // 撤销/重做按钮立即跟随历史栈：不能再等 500ms 兜底轮询或旧节点变化通知。
  // 否则刚写完/刚撤销/刚擦除后的第一次点击会落在 disabled 按钮上（“要点两次”）。
  {
    const setDisabled = (el, disabled) => {
      if (el && el.disabled !== disabled) el.disabled = disabled;
    };
    const syncHistoryButtons = () => {
      const canUndo = !!app.annotator?.canUndo;
      const canRedo = !!app.annotator?.canRedo;
      setDisabled(ui.bottomActs[0], !canUndo);
      setDisabled(ui.bottomActs[1], !canRedo);
      setDisabled(ui.moreItems[2], !canUndo);
      setDisabled(ui.moreItems[3], !canRedo);
    };
    app.annotator?.subscribe(syncHistoryButtons);
    app.annotator?.history?.subscribe(syncHistoryButtons);
    syncHistoryButtons();
  }

  // 新文档打开后重置滚动位置：文档种子换名时，把 PDF 第一页放到顶部工具栏留白下方。
  state.lastDocName = app.documentStore?.name || '';
  app.documentStore?.subscribe((_bytes, name) => {
    if (!name || name === state.lastDocName) return;
    state.lastDocName = name;
    state.lastSyncSignature = '';
    state.tocLoaded = false;
    state.forceTopUntil = performance.now() + 2600;
    clearTimeout(state.docResetTimer);
    const reset = () => {
      const scroller = document.getElementById('viewer');
      if (scroller) scroller.scrollTop = 0;
    };
    state.docResetTimer = window.setTimeout(reset, 80);
    window.setTimeout(reset, 320);
  });
  const scrollerEl = document.getElementById('viewer');
  if (scrollerEl) {
    for (const type of ['wheel', 'touchstart', 'pointerdown']) {
      scrollerEl.addEventListener(type, () => { state.forceTopUntil = 0; }, { passive: true });
    }
    // 滚动/缩放手势期间给 html 加 is-scrolling：CSS 只会在这段时间暂停 dock 的
    // backdrop-filter 实时模糊（静态画面仍保持原样），停止 160ms 后自动恢复。
    let scrollIdleTimer = 0;
    const markScrolling = () => {
      document.documentElement.classList.add('is-scrolling');
      scheduleGuideSync();
      clearTimeout(scrollIdleTimer);
      scrollIdleTimer = window.setTimeout(() => {
        document.documentElement.classList.remove('is-scrolling');
        scheduleGuideSync();
      }, 160);
    };
    scrollerEl.addEventListener('scroll', markScrolling, { passive: true });
    window.addEventListener('wheel', markScrolling, { passive: true, capture: true });
    window.addEventListener('resize', markScrolling, { passive: true });
    // 双指捏合不会产生 scroll 事件；单指书写不应该触发（避免书写时玻璃背景闪动）
    window.addEventListener(
      'touchstart',
      (event) => { if (event.touches.length >= 2) markScrolling(); },
      { passive: true, capture: true }
    );
    window.addEventListener(
      'touchmove',
      (event) => { if (event.touches.length >= 2) markScrolling(); },
      { passive: true, capture: true }
    );
  }
  layoutFloats();
  window.addEventListener('resize', layoutFloats);
  // 低频兜底：main.js 的异步流程更新隐藏状态；滚动中跳过，避免周期性样式/布局
  // 与滚动抢同一帧（页面切换仍由 MutationObserver 实时同步）。
  setInterval(() => {
    if (!document.documentElement.classList.contains('is-scrolling')) syncUiState();
  }, 500);
  // 搜索状态变化时刷新结果计数（main.js 的搜索回调仍会更新隐藏节点，这里主动拉取）
  const searchTick = setInterval(async () => {
    if (ui.searchPanel?.classList.contains('open')) await updateSearchInfo();
  }, 600);
  window.addEventListener('beforeunload', () => clearInterval(searchTick));
}
