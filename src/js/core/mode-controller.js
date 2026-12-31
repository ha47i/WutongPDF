/**
 * mode-controller.js —— 浏览模式 / 批注模式 的切换器（阶段三的架构入口）。
 *
 * 职责（只做编排，不碰具体渲染细节）：
 * 1. 切换时先显示全屏遮罩，等遮罩真正绘制出来再做重活，避免大任务把过渡吞掉；
 * 2. 记录并恢复滚动位置、页码、布局、缩放、旋转（两种模式共用虚拟列表，状态不丢）；
 * 3. 创建对应的内容渲染器（browse-renderer / annotate-renderer）；
 * 4. 切出批注模式时由渲染器 reset() 释放全部大图资源；
 * 5. 切换期间禁用按钮、忽略重复调用，失败时回退到浏览模式保证还能看 PDF。
 *
 * 设计说明：模式切换不是「重建页面列表」，而是「换掉占位块里的内容层」。
 * 占位块尺寸不变 → 滚动容器高度不变 → 滚动位置天然连续，遮罩只是遮住大图生成的那几百毫秒。
 */

import { BrowseRenderer } from './browse-renderer.js';
import { AnnotateRenderer } from './annotate-renderer.js';

const OVERLAY_FADE_MS = 180;
const FRAME_TIMEOUT_MS = 120;
// 打开新文档前等上一次切换收尾的最长时间
const SETTLE_TIMEOUT_MS = 3000;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class ModeController {
  #engine;
  #viewer;
  /** @type {import('./annotator.js').Annotator | null} */
  #annotator;
  #overlay;
  #overlayText;
  #overlayDetail;
  #button;
  #onChange;
  #tuning;
  /** @type {'browse'|'annotate'} */
  #mode = 'browse';
  #busy = false;

  constructor({
    engine,
    viewer,
    annotator = null,
    overlay = null,
    overlayText = null,
    overlayDetail = null,
    button = null,
    onChange = null,
    tuning = null,
  }) {
    if (!engine || !viewer) throw new Error('ModeController 需要 engine / viewer');
    this.#engine = engine;
    this.#viewer = viewer;
    this.#annotator = annotator;
    this.#overlay = overlay;
    this.#overlayText = overlayText;
    this.#overlayDetail = overlayDetail;
    this.#button = button;
    this.#onChange = onChange;
    this.#tuning = tuning;
  }

  get mode() {
    return this.#mode;
  }

  get isAnnotating() {
    return this.#mode === 'annotate';
  }

  get busy() {
    return this.#busy;
  }

  /** 启动时安装浏览模式渲染器（必须在打开文档之前调用） */
  init() {
    void this.#viewer.useRenderer(this.#createRenderer('browse'));
    this.#applyUi();
  }

  async toggle() {
    return this.isAnnotating ? this.exit() : this.enter();
  }

  async enter({ beforeSwitch = null } = {}) {
    return this.#switchTo('annotate', { beforeSwitch });
  }

  async exit() {
    return this.#switchTo('browse');
  }

  /** 阶段七：静默保存 / 导出时复用同一个全屏遮罩（不改变模式状态机） */
  showBusyOverlay(text, detail = '') {
    this.#showOverlay(text, detail);
  }

  setOverlayDetail(detail) {
    if (this.#overlayDetail) this.#overlayDetail.textContent = detail || '';
  }

  async hideBusyOverlay() {
    await this.#hideOverlay();
  }

  /**
   * 打开新文档前强制回到浏览模式：不显示遮罩、不等待首屏内容，
   * 因为紧接着 viewer.open() 会把页面全部重建。
   */
  async forceBrowse() {
    const deadline = performance.now() + SETTLE_TIMEOUT_MS;
    while (this.#busy && performance.now() < deadline) await delay(30);
    if (this.#busy) return; // 切换迟迟没结束：这次打开文档先不动模式，避免渲染器打架
    if (this.#mode === 'browse') return;
    this.#mode = 'browse';
    await this.#viewer.useRenderer(this.#createRenderer('browse'), { awaitContent: false });
    this.#applyUi();
    this.#onChange?.(this.#mode);
  }

  /* ---------------- 内部实现 ---------------- */

  async #switchTo(next, { beforeSwitch = null } = {}) {
    if (this.#busy || next === this.#mode) return;
    if (!this.#viewer.pageCount) return;

    this.#busy = true;
    this.#setButtonBusy(true);
    const state = this.#viewer.captureViewState();
    this.#showOverlay(
      next === 'annotate'
        ? beforeSwitch
          ? '正在准备批注底图…'
          : '正在生成页面大图…'
        : '正在恢复实时渲染…'
    );

    let failed = null;
    try {
      // 先让遮罩完成一次绘制：否则同步大任务会让「显示遮罩」和「切换完成」挤在同一帧
      await this.#nextFrame();
      // 阶段八：外部批注导入/干净底图准备也在这唯一一次遮罩内完成，视觉上只加载一次
      if (next === 'annotate' && beforeSwitch) {
        await beforeSwitch();
        this.#showOverlay('正在生成页面大图…');
        await this.#nextFrame();
      }
      await this.#viewer.useRenderer(this.#createRenderer(next));
      this.#mode = next;
      // 占位块尺寸没变，这里主要是兜底：确保滚动位置/页码与切换前完全一致
      this.#viewer.restoreViewState(state);
      this.#applyUi();
      this.#onChange?.(this.#mode);
    } catch (error) {
      failed = error;
      console.error('[mode] 切换失败', error);
      // 回退到浏览模式：大图生成失败也要保证还能正常看 PDF
      try {
        await this.#viewer.useRenderer(this.#createRenderer('browse'));
        this.#mode = 'browse';
        this.#viewer.restoreViewState(state);
        this.#applyUi();
        this.#onChange?.(this.#mode);
      } catch (fallbackError) {
        console.error('[mode] 回退浏览模式失败', fallbackError);
      }
    } finally {
      this.#busy = false;
      this.#setButtonBusy(false);
      await this.#hideOverlay();
      if (failed) this.#onChange?.(this.#mode, failed);
    }
  }

  #createRenderer(mode) {
    if (mode === 'annotate') {
      return new AnnotateRenderer({ engine: this.#engine, annotator: this.#annotator, tuning: this.#tuning });
    }
    return new BrowseRenderer({ engine: this.#engine, annotator: this.#annotator });
  }

  #applyUi() {
    const annotate = this.#mode === 'annotate';
    document.body.classList.toggle('mode-annotate', annotate);
    if (!this.#button) return;
    this.#button.textContent = annotate ? '退出批注模式' : '进入批注模式';
    this.#button.title = annotate
      ? '退出批注模式（释放大图，回到 PDF.js 实时渲染）'
      : '进入批注模式（大图作底 + 批注层，主线程更轻）';
    this.#button.classList.toggle('is-active', annotate);
    this.#button.setAttribute('aria-pressed', annotate ? 'true' : 'false');
  }

  #setButtonBusy(busy) {
    if (!this.#button) return;
    this.#button.disabled = busy;
    this.#button.setAttribute('aria-busy', busy ? 'true' : 'false');
  }

  #showOverlay(text, detail = '') {
    if (!this.#overlay) return;
    if (this.#overlayText) this.#overlayText.textContent = text;
    if (this.#overlayDetail) this.#overlayDetail.textContent = detail || '';
    this.#overlay.hidden = false;
    // 强制一次布局：否则「移除 hidden」和「加 is-visible」会被浏览器合并，淡入动画消失
    void this.#overlay.offsetWidth;
    this.#overlay.classList.add('is-visible');
  }

  async #hideOverlay() {
    if (!this.#overlay || this.#overlay.hidden) return;
    this.#overlay.classList.remove('is-visible');
    await delay(OVERLAY_FADE_MS);
    // 淡出期间若又被显示（极端情况），不要把遮罩藏掉
    if (!this.#overlay.classList.contains('is-visible')) {
      this.#overlay.hidden = true;
      if (this.#overlayDetail) this.#overlayDetail.textContent = '';
    }
  }

  /** 等两帧（保证遮罩完成一次绘制）；后台标签页 rAF 不触发，用定时器兜底 */
  #nextFrame() {
    return Promise.race([
      new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
      delay(FRAME_TIMEOUT_MS),
    ]);
  }
}
