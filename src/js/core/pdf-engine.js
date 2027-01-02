/**
 * pdf-engine.js —— 只负责 PDF.js 的加载 / 渲染 / 目录 / 文字内容，不碰 DOM 布局。
 *
 * 性能要点：
 *   1. 同时配置 `workerSrc` 与 `rendererSrc`：PDF.js 6 支持「渲染 worker」，
 *      光栅化在 OffscreenCanvas 里完成，主线程只做位图合成 → 缩放/翻页不再卡顿。
 *   2. 渲染请求进队列，全局限制并发；取消渲染、销毁文档时统一释放 RenderTask。
 *   3. 每页原始尺寸预读（虚拟列表占位用）、目录（outline）按需解析。
 */

import * as pdfjsLib from '../../libs/pdfjs/legacy/build/pdf.mjs';

// PDF.js 6.x 的 ESM 构建：worker 必须是 module worker，路径用 import.meta.url 解析成绝对地址
const PDFJS_BUILD_URL = new URL('../../libs/pdfjs/legacy/build/', import.meta.url);
// 与入口页 import map 使用同一个版本号；Web 端缓存刷新时 worker 也同步刷新。
const ASSET_QUERY = new URL(import.meta.url).search;
const withAssetQuery = (url) => {
  const next = new URL(url);
  if (ASSET_QUERY) next.search = ASSET_QUERY;
  return next.href;
};
pdfjsLib.GlobalWorkerOptions.workerSrc = withAssetQuery(new URL('pdf.worker.mjs', PDFJS_BUILD_URL));
// 渲染 worker：把 PDF 光栅化挪到 worker 的 OffscreenCanvas，主线程不再被绘制阻塞
pdfjsLib.GlobalWorkerOptions.rendererSrc = withAssetQuery(new URL('pdf.renderer.mjs', PDFJS_BUILD_URL));

// 整页 canvas 的像素面积上限（24M 像素 ≈ 96MB）。高倍缩放时若按满 DPR 渲染整页，
// 600% 下会到数亿像素；超出这个上限后由「分块补丁」负责清晰度，整页位图只当底图。
export const PAGE_CANVAS_MAX_PIXELS = 24_000_000;
// Chrome / Firefox 单边 canvas 上限（超过会直接拿到空白 canvas）
export const CANVAS_MAX_DIMENSION = 16_384;
// 同时进行的「浏览模式整页 canvas」渲染上限
const MAX_CANVAS_RENDERS = 2;
// 「批注模式大图 / 缩略图」的渲染上限：单张可达千万像素，并行会瞬间吃满内存
const MAX_BITMAP_RENDERS = 1;
// 「分块补丁」的渲染上限：块很小，但 PDF.js 每次都要重放绘制指令；
// 2 路并行既不打满主线程，也能让视口块尽快铺满
const MAX_TILE_RENDERS = 2;
// 预读页尺寸时的批大小：避免 950 页文档一次性创建上千个 page proxy
const PAGE_SIZE_BATCH = 16;

export class PdfEngine {
  #loadingTask = null;
  #doc = null;
  #pageCount = 0;
  /** @type {Array<{width:number,height:number}>} 索引 = 页码 - 1，scale=1 时的视口尺寸 */
  #pageSizes = [];
  /** @type {Array<{width:number,height:number}>} 索引 = 原始 PDF 页 - 1，未叠加 /Rotate 的用户空间尺寸 */
  #pageRawSizes = [];

  /**
   * 阶段八：虚拟页面模型（UI/渲染/批注全部以这里的下标为准）。
   * { id, type:'pdf'|'blank', originalIndex:number|null, widthPt, heightPt }
   * widthPt/heightPt = scale:1 的页面视口尺寸（已含页面自身 /Rotate）。
   * @type {Array<{id:string,type:'pdf'|'blank',originalIndex:number|null,widthPt:number,heightPt:number}>}
   */
  #pages = [];
  /** 原始 PDF 页索引(0 基) -> 虚拟页索引(0 基) */
  #originalToVirtual = new Map();
  /** 虚拟页索引(0 基) -> 原始 PDF 页索引(0 基)；空白页为 null */
  #virtualToOriginal = new Map();
  #blankSeq = 0;

  /** @type {Map<number, object>} 正在执行的渲染任务（id -> item）；同一页可能有多个分块任务 */
  #running = new Map();
  #nextId = 1;
  /** 等待队列（canvas / bitmap / tile 三类任务共用，按类型分别限流） */
  #waiting = [];
  #busyCanvas = 0;
  #busyBitmap = 0;
  #busyTile = 0;

  #outlineCache = undefined; // undefined = 未加载，null 表示没有目录
  #textContentCache = new Map(); // pageNumber -> Promise<textContent>
  /** pageNumber|scale|rotation -> Promise<PageViewport>（批注坐标换算用） */
  #viewportCache = new Map();

  get pageCount() {
    return this.#pageCount;
  }

  /** 虚拟页面模型快照（供导出/保存写入空白页计划） */
  getPagePlan() {
    return this.#pages.map((page) => ({ ...page }));
  }

  /** 页面是 pdf 还是 blank */
  getPageType(pageNumber) {
    return this.#pages[pageNumber - 1]?.type ?? 'pdf';
  }

  getPageId(pageNumber) {
    return this.#pages[pageNumber - 1]?.id ?? `p-${pageNumber - 1}`;
  }

  getOriginalToVirtualMap() {
    return this.#originalToVirtual;
  }

  getVirtualToOriginalMap() {
    return this.#virtualToOriginal;
  }

  /** 原始 PDF 页索引(0 基) → 虚拟页索引(0 基)，找不到返回 null */
  originalToVirtual(originalIndex) {
    const value = this.#originalToVirtual.get(originalIndex);
    return value === undefined ? null : value;
  }

  /** 虚拟页索引(0 基) → 原始 PDF 页索引(0 基)，空白页返回 null */
  virtualToOriginal(virtualIndex) {
    const value = this.#virtualToOriginal.get(virtualIndex);
    return value === undefined ? null : value;
  }

  /** PDF 原始逻辑尺寸（scale=1）；rotationDelta 为额外顺时针旋转（0/90/180/270） */
  getPageSize(pageNumber, rotationDelta = 0) {
    const page = this.#pages[pageNumber - 1];
    if (!page) return { width: 0, height: 0 };
    const delta = ((rotationDelta % 360) + 360) % 360;
    if (delta % 180 === 90) return { width: page.heightPt, height: page.widthPt };
    return { width: page.widthPt, height: page.heightPt };
  }

  /**
   * 页面在 PDF user space 的未旋转尺寸（不叠加页面 /Rotate）。
   * 图片批注的 rect 存在 user space，初始居中必须用这个尺寸；
   * 否则 /Rotate 90/270 的页面会按显示尺寸居中，导致图片偏离页面中心。
   */
  getRawPageSize(pageNumber) {
    const page = this.#pages[pageNumber - 1];
    if (!page) return { width: 0, height: 0 };
    if (page.type === 'blank') return { width: page.widthPt, height: page.heightPt };
    const raw = Number.isInteger(page.originalIndex)
      ? this.#pageRawSizes[page.originalIndex]
      : null;
    if (raw) return { width: raw.width, height: raw.height };
    return { width: page.widthPt, height: page.heightPt };
  }

  /**
   * 在当前虚拟页后面插入一页空白页。
   * @param {number} afterPageNumber 当前页（1 基虚拟页号）
   * @param {{widthPt:number,heightPt:number}} size 空白页尺寸（scale:1 原始宽高）
   * @returns {number} 新空白页的虚拟页号（1 基）
   */
  insertBlankPageAfter(afterPageNumber, size) {
    const afterIndex = Math.min(Math.max(1, Math.trunc(afterPageNumber) || 1), this.#pages.length);
    const widthPt = Math.max(1, Number(size?.widthPt) || 595);
    const heightPt = Math.max(1, Number(size?.heightPt) || 842);
    const page = {
      id: `blank-${Date.now().toString(36)}-${++this.#blankSeq}`,
      type: 'blank',
      originalIndex: null,
      widthPt,
      heightPt,
    };
    this.#pages.splice(afterIndex, 0, page);
    this.#reindexPages();
    this.#viewportCache.clear();
    this.#textContentCache.clear();
    this.#outlineCache = undefined;
    return afterIndex + 1;
  }

  /**
   * 删除虚拟页（结构改动；真正从 PDF 移除发生在 Worker 写回时）。
   * 至少保留 1 页，删除最后一页返回 false。
   */
  removePage(pageNumber) {
    if (this.#pages.length <= 1) return false;
    const raw = Math.trunc(pageNumber) || 1;
    const index = Math.min(Math.max(raw, 1), this.#pages.length) - 1;
    this.#pages.splice(index, 1);
    this.#reindexPages();
    this.#viewportCache.clear();
    this.#textContentCache.clear();
    this.#outlineCache = undefined;
    return true;
  }

  #reindexPages() {
    this.#pageCount = this.#pages.length;
    this.#virtualToOriginal.clear();
    this.#originalToVirtual.clear();
    for (let i = 0; i < this.#pages.length; i++) {
      const page = this.#pages[i];
      page.originalIndex = page.type === 'blank' ? null : page.originalIndex;
      this.#virtualToOriginal.set(i, page.originalIndex);
      if (page.originalIndex !== null) this.#originalToVirtual.set(page.originalIndex, i);
    }
  }

  /** 虚拟页号 → PDF.js 原始页号（1 基）；空白页返回 null */
  #sourcePageNumber(pageNumber) {
    const page = this.#pages[pageNumber - 1];
    if (!page || page.type !== 'pdf' || page.originalIndex === null) return null;
    return page.originalIndex + 1;
  }

  /**
   * 加载 PDF 并预读所有页的原始宽高。
   * @param {{url:string}|{data:Uint8Array}} source
   * @returns {Promise<number>} 总页数
   */
  async load(source) {
    await this.destroy();

    // PDF.js 6.x 的 getDocument 只接受对象参数：{url} / {data} / {range}
    const sourceParam = typeof source === 'string' ? { url: source } : source;
    const loadingTask = pdfjsLib.getDocument(sourceParam);
    this.#loadingTask = loadingTask;
    const doc = await loadingTask.promise;
    this.#doc = doc;
    this.#pageCount = doc.numPages;

    // 虚拟列表必须提前知道每一页的宽高。用 getViewport({scale:1}) 会自动处理 /Rotate。
    // 分批次读取，避免 950 页文档一次性创建大量 page proxy 造成内存抖动。
    const sizes = new Array(this.#pageCount);
    const rawSizes = new Array(this.#pageCount);
    for (let start = 1; start <= this.#pageCount; start += PAGE_SIZE_BATCH) {
      const end = Math.min(start + PAGE_SIZE_BATCH - 1, this.#pageCount);
      await Promise.all(
        Array.from({ length: end - start + 1 }, async (_, index) => {
          const pageNumber = start + index;
          const page = await doc.getPage(pageNumber);
          const viewport = page.getViewport({ scale: 1 });
          sizes[pageNumber - 1] = { width: viewport.width, height: viewport.height };
          const rawViewport = page.getViewport({ scale: 1, rotation: 0 });
          rawSizes[pageNumber - 1] = { width: rawViewport.width, height: rawViewport.height };
        })
      );
    }
    this.#pageSizes = sizes;
    this.#pageRawSizes = rawSizes;
    // 阶段八：建立虚拟页面模型（初始 1:1 映射，后续插入空白页只改这里）
    this.#pages = sizes.map((size, index) => ({
      id: `p-${index}`,
      type: 'pdf',
      originalIndex: index,
      widthPt: size.width,
      heightPt: size.height,
    }));
    this.#reindexPages();
    this.#viewportCache.clear();
    this.#textContentCache.clear();
    this.#outlineCache = undefined;
    return this.#pageCount;
  }

  /** 首屏页的原始尺寸（适应宽度/高度用），可带旋转 */
  getFirstPageSize(rotationDelta = 0) {
    return this.getPageSize(1, rotationDelta);
  }

  /**
   * 请求把某一页整页渲染到指定 canvas（浏览模式）。
   *
   * 注意：传 `canvas` 而不是 `canvasContext`，PDF.js 才会启用 renderer worker
   * （worker 里用 OffscreenCanvas 光栅化，主线程只做位图合成）。
   *
   * @param {number} pageNumber
   * @param {HTMLCanvasElement} canvas
   * @param {number} scale CSS 尺寸对应的视口 scale
   * @param {number} rotationDelta 额外顺时针旋转角度（0/90/180/270）
   * @param {{pixelRatio?: number}} options
   *   pixelRatio = canvas 像素 / CSS 像素。不传则由这里按 DPR 与面积上限自适应；
   *   渲染器需要据此判断“整页是否够清晰、要不要上分块补丁”时自己算好传进来。
   * @returns {Promise<boolean>} true = 渲染完成，false = 被取消 / 放弃
   */
  renderPage(pageNumber, canvas, scale, rotationDelta = 0, options = {}) {
    this.cancelPage(pageNumber, 'canvas');
    if (this.#pages[pageNumber - 1]?.type === 'blank') {
      // 空白页：不经过 PDF.js，直接把 backing store 填白
      try {
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.save();
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.restore();
        }
      } catch {
        // 忽略
      }
      return Promise.resolve(true);
    }
    return this.#enqueue({
      kind: 'canvas',
      pageNumber,
      canvas,
      scale,
      rotationDelta,
      pixelRatio: options.pixelRatio ?? null,
    });
  }

  /**
   * 离屏渲染一页为 ImageBitmap（批注模式「大图作底」/ 低清缩略图）。
   *
   * 与 renderPage 的区别：
   *   1. 输出像素比例完全由调用方给定（不再乘 DPR，调用方已经算好 targetScale）；
   *   2. 光栅化依旧走 PDF.js 的 renderer worker，主线程只做最后的位图交接；
   *   3. 优先 OffscreenCanvas + `transferToImageBitmap()`（零拷贝），不支持时回退到
   *      普通 canvas + `createImageBitmap()`。
   *
   * @param {number} pageNumber
   * @param {number} scale 像素 / PDF 点
   * @param {number} rotationDelta 额外顺时针旋转（0/90/180/270）
   * @returns {Promise<{bitmap: ImageBitmap, width: number, height: number}|null>}
   *          null = 被取消（调用方不需要当成错误）
   */
  renderPageBitmap(pageNumber, scale, rotationDelta = 0) {
    this.cancelPage(pageNumber, 'bitmap');
    const page = this.#pages[pageNumber - 1];
    if (page?.type === 'blank') {
      return this.#makeBlankBitmap(page, scale, rotationDelta);
    }
    return this.#enqueue({ kind: 'bitmap', pageNumber, scale, rotationDelta });
  }

  /** 空白页的纯白 ImageBitmap（不调用 PDF.js） */
  async #makeBlankBitmap(page, scale, rotationDelta = 0) {
    const swap = (((rotationDelta % 360) + 360) % 360) % 180 === 90;
    const width = Math.max(1, Math.round((swap ? page.heightPt : page.widthPt) * scale));
    const height = Math.max(1, Math.round((swap ? page.widthPt : page.heightPt) * scale));
    try {
      if (typeof OffscreenCanvas !== 'undefined') {
        const canvas = new OffscreenCanvas(width, height);
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
        return { bitmap: canvas.transferToImageBitmap(), width, height };
      }
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, width, height);
      const bitmap = await createImageBitmap(canvas);
      return { bitmap, width, height };
    } catch {
      return null;
    }
  }

  /**
   * 把页面的一个矩形区域渲染到指定 canvas —— 超高倍缩放的「分块补丁」。
   *
   * PDF.js 会先把整页映射到 `scale` 对应的设备像素，再整体平移 transform：
   * 平移到位的块正好落在 canvas 里，其余部分被 canvas 边界裁掉。
   * 于是每块只需要重放一次绘制指令，得到的是屏幕 1:1 的清晰像素。
   *
   * @param {number} pageNumber
   * @param {HTMLCanvasElement} canvas
   * @param {{
   *   scale: number,          // 设备像素 / PDF 点（= 布局 scale × 分块 DPR）
   *   rotationDelta?: number,
   *   pixelWidth: number,     // 该块 canvas 的像素宽
   *   pixelHeight: number,
   *   offsetX: number,        // 该块左上角在整页设备像素坐标里的位置
   *   offsetY: number,
   * }} region
   * @param {{cancelled?: boolean}|null} token 调用方的取消标记（缩放/滚出视口时置位）
   * @returns {Promise<boolean>} false = 取消 / 放弃
   */
  renderPageTile(pageNumber, canvas, region, token = null) {
    if (this.#pages[pageNumber - 1]?.type === 'blank') {
      try {
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.save();
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.restore();
        }
      } catch {
        // 忽略
      }
      return Promise.resolve(true);
    }
    return this.#enqueue({ kind: 'tile', pageNumber, canvas, token, ...region });
  }

  /**
   * 取消某一页的渲染。
   * @param {number} pageNumber
   * @param {'canvas'|'bitmap'|'tile'|null} kind 只取消某一类任务；null = 全部
   */
  cancelPage(pageNumber, kind = null) {
    for (let i = this.#waiting.length - 1; i >= 0; i--) {
      const item = this.#waiting[i];
      if (item.pageNumber !== pageNumber) continue;
      if (kind && item.kind !== kind) continue;
      item.cancelled = true;
      this.#waiting.splice(i, 1);
      this.#settle(item);
    }
    for (const item of this.#running.values()) {
      if (item.pageNumber !== pageNumber) continue;
      if (kind && item.kind !== kind) continue;
      item.cancelled = true;
      this.#cancelRunning(item);
    }
  }

  /**
   * 取消渲染（重排 / 关闭文档时调用）。
   * @param {Array<'canvas'|'bitmap'|'tile'>|null} kinds 只取消这几类；null = 全部
   */
  cancelAll(kinds = null) {
    const waiting = this.#waiting;
    this.#waiting = [];
    for (const item of waiting) {
      if (kinds && !kinds.includes(item.kind)) {
        this.#waiting.push(item);
        continue;
      }
      item.cancelled = true;
      this.#settle(item);
    }
    for (const item of [...this.#running.values()]) {
      if (kinds && !kinds.includes(item.kind)) continue;
      item.cancelled = true;
      this.#cancelRunning(item);
    }
  }

  /** 读取 PDF 文档信息（标题、作者、主题、关键词、创建者、生成器、日期） */
  async getMetadata() {
    if (!this.#doc) return {};
    try {
      const meta = await this.#doc.getMetadata();
      const info = meta?.info || {};
      return {
        title: typeof info.Title === 'string' ? info.Title : '',
        author: typeof info.Author === 'string' ? info.Author : '',
        subject: typeof info.Subject === 'string' ? info.Subject : '',
        keywords: Array.isArray(info.Keywords)
          ? info.Keywords.join(', ')
          : typeof info.Keywords === 'string'
            ? info.Keywords
            : '',
        creator: typeof info.Creator === 'string' ? info.Creator : '',
        producer: typeof info.Producer === 'string' ? info.Producer : '',
        creationDate: typeof info.CreationDate === 'string' ? info.CreationDate : '',
        modificationDate: typeof info.ModDate === 'string' ? info.ModDate : '',
      };
    } catch (error) {
      console.warn('[pdf] 读取文档属性失败', error);
      return {};
    }
  }

  /**
   * 读取目录并解析成可直接使用的树：
   * [{ title, pageIndex(0 基，可能为 null), items: [...] }]
   */
  async getOutline() {
    if (!this.#doc) return [];
    if (this.#outlineCache !== undefined) return this.#outlineCache;

    const doc = this.#doc;
    const outline = await doc.getOutline().catch(() => null);
    if (!outline || outline.length === 0) {
      this.#outlineCache = [];
      return this.#outlineCache;
    }

    // 目录项里的 dest 可能是命名目标（字符串）或显式目标（数组），统一换成页码
    const resolvePageIndex = async (dest) => {
      try {
        const explicit = typeof dest === 'string' ? await doc.getDestination(dest) : dest;
        if (!Array.isArray(explicit) || explicit.length === 0) return null;
        const ref = explicit[0];
        if (typeof ref === 'number') return ref; // 直接就是 0 基页码
        if (ref && typeof ref === 'object' && typeof ref.num === 'number') {
          return await doc.getPageIndex(ref);
        }
        return null;
      } catch {
        return null;
      }
    };

    const build = async (items) =>
      Promise.all(
        items.map(async (item) => {
          const originalPageIndex = await resolvePageIndex(item.dest);
          // 目录目标在 PDF 里是原始页索引；UI 统一使用虚拟页索引（阶段八映射）
          const virtualPageIndex =
            originalPageIndex === null ? null : this.#originalToVirtual.get(originalPageIndex) ?? null;
          return {
            title: item.title || '(未命名)',
            pageIndex: virtualPageIndex,
            originalPageIndex,
            items: item.items?.length ? await build(item.items) : [],
          };
        })
      );

    this.#outlineCache = await build(outline);
    return this.#outlineCache;
  }

  /** 读取某页的文字内容（用于文字层选择/复制），按页缓存；空白页返回空内容 */
  async getTextContent(pageNumber) {
    if (!this.#doc) throw new Error('PDF 尚未加载');
    const sourcePage = this.#sourcePageNumber(pageNumber);
    if (sourcePage === null) return { items: [], styles: {}, lang: null };
    let promise = this.#textContentCache.get(pageNumber);
    if (!promise) {
      promise = this.#doc
        .getPage(sourcePage)
        .then((page) => page.getTextContent())
        .catch((error) => {
          this.#textContentCache.delete(pageNumber);
          throw error;
        });
      this.#textContentCache.set(pageNumber, promise);
    }
    return promise;
  }

  /** 文字层构建所需数据：视口（含旋转/缩放）+ 文字内容 */
  async getTextLayerData(pageNumber, scale, rotationDelta = 0) {
    if (!this.#doc) throw new Error('PDF 尚未加载');
    const page = this.#pages[pageNumber - 1];
    if (page?.type === 'blank') {
      return {
        viewport: this.#blankViewport(page, scale, rotationDelta),
        textContent: { items: [], styles: {}, lang: null },
      };
    }
    const sourcePage = this.#sourcePageNumber(pageNumber);
    const pdfPage = await this.#doc.getPage(sourcePage);
    const totalRotation = (pdfPage.rotate + rotationDelta) % 360;
    const viewport = pdfPage.getViewport({ scale, rotation: totalRotation });
    const textContent = await this.getTextContent(pageNumber);
    return { viewport, textContent };
  }

  /**
   * 取某页在指定缩放/旋转下的 PageViewport（批注坐标转换的唯一依据）。
   * 与 viewer 的布局一一对应：scale = CSS 像素 / PDF 点，rotationDelta = 额外旋转。
   * 空白页使用等价的合成 viewport（不需要 PDF.js 页面）。
   * @returns {Promise<object>} PDF.js PageViewport 或同接口对象
   */
  getPageViewport(pageNumber, scale, rotationDelta = 0) {
    if (!this.#doc) return Promise.reject(new Error('PDF 尚未加载'));
    const key = `${pageNumber}|${Number(scale).toFixed(5)}|${((rotationDelta % 360) + 360) % 360}`;
    const cached = this.#viewportCache.get(key);
    if (cached) return cached;
    const page = this.#pages[pageNumber - 1];
    if (page?.type === 'blank') {
      const promise = Promise.resolve(this.#blankViewport(page, scale, rotationDelta));
      this.#viewportCache.set(key, promise);
      return promise;
    }
    const sourcePage = this.#sourcePageNumber(pageNumber);
    const promise = this.#doc
      .getPage(sourcePage)
      .then((pdfPage) => {
        const totalRotation = (pdfPage.rotate + rotationDelta) % 360;
        return pdfPage.getViewport({ scale, rotation: totalRotation });
      })
      .catch((error) => {
        this.#viewportCache.delete(key);
        throw error;
      });
    this.#viewportCache.set(key, promise);
    if (this.#viewportCache.size > 64) {
      const oldest = this.#viewportCache.keys().next().value;
      this.#viewportCache.delete(oldest);
    }
    return promise;
  }

  /** 空白页的合成 viewport：与 PDF.js PageViewport 接口/旋转方向保持一致 */
  #blankViewport(page, scale, rotationDelta = 0) {
    const widthPt = page.widthPt;
    const heightPt = page.heightPt;
    const rotation = ((rotationDelta % 360) + 360) % 360;
    const swap = rotation % 180 === 90;
    const width = (swap ? heightPt : widthPt) * scale;
    const height = (swap ? widthPt : heightPt) * scale;
    return {
      width,
      height,
      scale,
      rotation,
      viewBox: [0, 0, widthPt, heightPt],
      convertToViewportPoint(pdfX, pdfY) {
        const u = pdfX / widthPt;
        const v = pdfY / heightPt;
        let x;
        let y;
        switch (rotation) {
          case 90:
            x = v;
            y = u;
            break;
          case 180:
            x = 1 - u;
            y = v;
            break;
          case 270:
            x = 1 - v;
            y = 1 - u;
            break;
          default:
            x = u;
            y = 1 - v;
        }
        return [x * width, y * height];
      },
      convertToPdfPoint(vx, vy) {
        const x = vx / width;
        const y = vy / height;
        let u;
        let v;
        switch (rotation) {
          case 90:
            u = y;
            v = x;
            break;
          case 180:
            u = 1 - x;
            v = y;
            break;
          case 270:
            u = 1 - y;
            v = 1 - x;
            break;
          default:
            u = x;
            v = 1 - y;
        }
        return [u * widthPt, v * heightPt];
      },
    };
  }

  /** 调试用：渲染队列/任务统计（验证取消与释放是否干净） */
  debugStats() {
    return {
      pages: this.#pageCount,
      waiting: this.#waiting.length,
      running: this.#running.size,
      busyCanvas: this.#busyCanvas,
      busyBitmap: this.#busyBitmap,
      busyTile: this.#busyTile,
    };
  }

  async destroy() {
    this.cancelAll();
    this.#textContentCache.clear();
    this.#viewportCache.clear();
    this.#outlineCache = undefined;
    const loadingTask = this.#loadingTask;
    this.#loadingTask = null;
    this.#doc = null;
    this.#pageCount = 0;
    this.#pageSizes = [];
    this.#pageRawSizes = [];
    this.#pages = [];
    this.#originalToVirtual.clear();
    this.#virtualToOriginal.clear();
    this.#blankSeq = 0;
    this.#textContentCache.clear();
    this.#viewportCache.clear();
    this.#outlineCache = undefined;
    if (loadingTask) {
      // v6 中 PDFDocumentProxy 不再暴露 destroy()，统一通过 loadingTask 释放 worker/传输层
      try {
        await loadingTask.destroy();
      } catch {
        // 已经销毁过则忽略
      }
    }
  }

  /* ---------------- 内部实现 ---------------- */

  #enqueue(fields) {
    return new Promise((resolve, reject) => {
      this.#waiting.push({ id: this.#nextId++, cancelled: false, resolve, reject, ...fields });
      this.#pump();
    });
  }

  /** 统一结算被取消的任务：bitmap 类返回 null，其余返回 false */
  #settle(item) {
    item.resolve(item.kind === 'bitmap' ? null : false);
  }

  #cancelRunning(item) {
    try {
      item.task?.cancel();
    } catch {
      // 任务可能已经自然结束
    }
  }

  #pump() {
    // 三类任务各自限流：整页 canvas / 大图 bitmap / 小分块 tile
    for (;;) {
      let index = -1;
      for (let i = 0; i < this.#waiting.length; i++) {
        const item = this.#waiting[i];
        const roomy =
          item.kind === 'bitmap'
            ? this.#busyBitmap < MAX_BITMAP_RENDERS
            : item.kind === 'tile'
              ? this.#busyTile < MAX_TILE_RENDERS
              : this.#busyCanvas < MAX_CANVAS_RENDERS;
        if (roomy) {
          index = i;
          break;
        }
      }
      if (index < 0) return;
      const item = this.#waiting.splice(index, 1)[0];
      if (item.cancelled || item.token?.cancelled) {
        this.#settle(item);
        continue;
      }
      void this.#run(item);
    }
  }

  async #run(item) {
    const isBitmap = item.kind === 'bitmap';
    const isTile = item.kind === 'tile';
    if (isBitmap) this.#busyBitmap += 1;
    else if (isTile) this.#busyTile += 1;
    else this.#busyCanvas += 1;
    this.#running.set(item.id, item);
    try {
      if (item.cancelled || item.token?.cancelled || !this.#doc) {
        this.#settle(item);
        return;
      }
      if (isBitmap) await this.#runBitmap(item);
      else if (isTile) await this.#runTile(item);
      else await this.#runPage(item);
    } catch (error) {
      if (item.cancelled) this.#settle(item);
      else item.reject(error);
    } finally {
      if (isBitmap) this.#busyBitmap -= 1;
      else if (isTile) this.#busyTile -= 1;
      else this.#busyCanvas -= 1;
      this.#running.delete(item.id);
      this.#pump();
    }
  }

  /** 浏览模式：把整页画进页面里的 canvas（像素密度可由调用方指定） */
  async #runPage(item) {
    const sourcePageNumber = this.#sourcePageNumber(item.pageNumber);
    const page = sourcePageNumber === null ? null : await this.#doc.getPage(sourcePageNumber);
    if (item.cancelled) {
      this.#settle(item);
      return;
    }

    const viewport = page.getViewport({
      scale: item.scale,
      rotation: (page.rotate + (item.rotationDelta || 0)) % 360,
    });

    // pixelRatio = canvas 像素 / CSS 像素。调用方算好就照用；否则按 DPR + 面积上限自适应。
    let pixelRatio = item.pixelRatio;
    if (!pixelRatio) {
      const dpr = window.devicePixelRatio || 1;
      pixelRatio = Math.min(dpr, 2);
      const area = viewport.width * viewport.height;
      if (area * pixelRatio * pixelRatio > PAGE_CANVAS_MAX_PIXELS) {
        pixelRatio = Math.sqrt(PAGE_CANVAS_MAX_PIXELS / area);
      }
      pixelRatio = Math.max(pixelRatio, 0.05);
    }
    // 安全兜底：无论谁算的密度都不许超过浏览器单边 canvas 上限
    const longestSide = Math.max(viewport.width, viewport.height);
    if (longestSide * pixelRatio > CANVAS_MAX_DIMENSION) {
      pixelRatio = CANVAS_MAX_DIMENSION / longestSide;
    }

    const canvas = item.canvas;
    canvas.width = Math.max(1, Math.floor(viewport.width * pixelRatio));
    canvas.height = Math.max(1, Math.floor(viewport.height * pixelRatio));

    // 传 canvas（不是 canvasContext）→ 走 renderer worker 的离屏渲染；
    // 如果浏览器不支持 OffscreenCanvas，PDF.js 会自动回退到主线程渲染。
    const task = page.render({
      canvas,
      viewport,
      transform: Math.abs(pixelRatio - 1) < 1e-6 ? null : [pixelRatio, 0, 0, pixelRatio, 0, 0],
    });
    item.task = task;
    try {
      await task.promise;
      if (item.cancelled) this.#settle(item);
      else item.resolve(true);
    } catch (error) {
      if (error?.name === 'RenderingCancelledException' || item.cancelled) {
        this.#settle(item); // 主动取消属于正常流程
      } else {
        throw error;
      }
    } finally {
      item.task = null;
    }
  }

  /** 批注模式：把一页离屏渲染成指定像素尺寸的 ImageBitmap */
  async #runBitmap(item) {
    const sourcePageNumber = this.#sourcePageNumber(item.pageNumber);
    const page = sourcePageNumber === null ? null : await this.#doc.getPage(sourcePageNumber);
    if (item.cancelled) {
      this.#settle(item);
      return;
    }

    const viewport = page.getViewport({
      scale: item.scale,
      rotation: (page.rotate + (item.rotationDelta || 0)) % 360,
    });
    // 硬上限：调用方算错也不能超过浏览器单边 canvas 限制
    const width = Math.min(CANVAS_MAX_DIMENSION, Math.max(1, Math.round(viewport.width)));
    const height = Math.min(CANVAS_MAX_DIMENSION, Math.max(1, Math.round(viewport.height)));

    const useOffscreen = typeof OffscreenCanvas !== 'undefined';
    const canvas = useOffscreen ? new OffscreenCanvas(width, height) : document.createElement('canvas');
    if (!useOffscreen) {
      canvas.width = width;
      canvas.height = height;
    }

    const task = page.render({ canvas, viewport });
    item.task = task;
    try {
      await task.promise;
    } catch (error) {
      if (error?.name === 'RenderingCancelledException' || item.cancelled) {
        this.#settle(item);
        return;
      }
      throw error;
    } finally {
      item.task = null;
    }
    if (item.cancelled) {
      this.#settle(item);
      return;
    }

    // 优先把 OffscreenCanvas 的内容直接转移成 ImageBitmap（零拷贝）；
    // 不支持时退回 createImageBitmap 拷贝，拷贝完立刻把渲染用 canvas 置空。
    let bitmap;
    if (useOffscreen && typeof canvas.transferToImageBitmap === 'function') {
      try {
        bitmap = canvas.transferToImageBitmap();
      } catch {
        bitmap = await createImageBitmap(canvas);
      }
    } else {
      bitmap = await createImageBitmap(canvas);
      canvas.width = 0;
      canvas.height = 0;
    }
    item.resolve({ bitmap, width, height });
  }

  /** 分块补丁：只把页面的一块区域画进一个小 canvas（屏幕 1:1 像素） */
  async #runTile(item) {
    const sourcePageNumber = this.#sourcePageNumber(item.pageNumber);
    const page = sourcePageNumber === null ? null : await this.#doc.getPage(sourcePageNumber);
    if (item.cancelled || item.token?.cancelled) {
      this.#settle(item);
      return;
    }

    const viewport = page.getViewport({
      scale: item.scale,
      rotation: (page.rotate + (item.rotationDelta || 0)) % 360,
    });
    const canvas = item.canvas;
    const width = Math.max(1, Math.round(item.pixelWidth));
    const height = Math.max(1, Math.round(item.pixelHeight));
    // 分块直接交给 PDF.js 画进页面内的 canvas。
    // 这里不再走 OffscreenCanvas + bitmaprenderer 中转：在部分 WebView2 环境中
    // transferFromImageBitmap 会把分块内容画到错误的区域，出现“页面内容错位/重叠”。
    // 性能方面，滚动期间的缩略图与延迟分块同步已把这段绘制挪到手势结束后。
    canvas.width = width;
    canvas.height = height;

    const task = page.render({
      canvas,
      viewport,
      transform: [1, 0, 0, 1, -Math.round(item.offsetX), -Math.round(item.offsetY)],
    });
    item.task = task;
    try {
      await task.promise;
      if (item.cancelled || item.token?.cancelled) this.#settle(item);
      else item.resolve(true);
    } catch (error) {
      if (error?.name === 'RenderingCancelledException' || item.cancelled || item.token?.cancelled) {
        this.#settle(item);
      } else {
        throw error;
      }
    } finally {
      item.task = null;
    }
  }
}
