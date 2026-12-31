/**
 * search.js —— PDF 全文搜索 + 高亮
 *
 * 性能设计（大量命中时也不卡）：
 * 1. 高亮增量更新：`Highlight` 对象只创建一次，命中 Range 按页缓存；
 *    翻上/下一处时只改「当前命中」那一层（O(1)），不再重建全部高亮。
 * 2. 命中项按页索引（matchesByPage），文字层重建时只重建该页的 Range。
 * 3. 同一页内翻结果不做平滑滚动（直接精确定位），避免连续点击时滚动动画互相打断。
 * 4. 连续快速点击时用导航代际号合并：旧的一次导航在 await 后自动作废。
 * 5. 全文搜索每批 6 页并发取文本、逐批让出主线程；页文本与其小写形式按页缓存，
 *    换关键词再搜不用重复转换。
 * 6. 命中的字符区间 → 文本项映射用二分查找，避免 O(命中数 × 文本项数)。
 *
 * 高亮使用 CSS Custom Highlight API（Chrome 105+），不修改文字层 DOM，
 * 因此选择、复制、缩放后文字层重建都不受影响。
 */

const MAX_MATCHES = 2000;
const PAGE_BATCH = 6; // 每次并发取多少页文字
const HIGHLIGHT_ALL = 'pdf-search-all';
const HIGHLIGHT_CURRENT = 'pdf-search-current';

export class PdfTextSearch {
  #engine;
  #viewer;
  #onStateChange;

  /** @type {Array<{page:number,segments:Array<{item:number,start:number,end:number}>}>} */
  #matches = [];
  /** page -> 命中项在 #matches 里的下标列表 */
  #matchesByPage = new Map();
  /** page -> { text, lowerText, itemRanges } */
  #pageTexts = new Map();
  /** page -> Map(itemIndex, span) */
  #spanMaps = new Map();
  /** page -> 构建 span 映射时使用的文字层元素（用于判断文字层是否已重建） */
  #spanMapEls = new Map();
  /** matchIndex -> Range[] */
  #rangeCache = new Map();
  /** page -> 该页 Range 已按哪一代搜索构建过 */
  #builtPages = new Map();

  #current = -1;
  #token = 0; // 搜索代际（新搜索作废旧搜索）
  #navToken = 0; // 导航代际（新导航作废旧导航）
  #generation = 0; // 命中集合代际（用于判断每页 Range 是否已构建）
  #navTimer = 0; // 跨页导航合并计时器
  #query = '';
  #searching = false;

  #allHighlight = null;
  #currentHighlight = null;
  #highlightsSupported =
    typeof CSS !== 'undefined' &&
    typeof Highlight !== 'undefined' &&
    typeof CSS.highlights !== 'undefined';

  constructor({ engine, viewer, onStateChange }) {
    this.#engine = engine;
    this.#viewer = viewer;
    this.#onStateChange = onStateChange ?? null;

    if (this.#highlightsSupported) {
      // 高亮对象只创建一次，之后全部增量增删，避免每次翻页重建大集合
      this.#allHighlight = new Highlight();
      this.#currentHighlight = new Highlight();
      CSS.highlights.set(HIGHLIGHT_ALL, this.#allHighlight);
      CSS.highlights.set(HIGHLIGHT_CURRENT, this.#currentHighlight);
    }
  }

  get count() {
    return this.#matches.length;
  }

  get currentIndex() {
    return this.#current;
  }

  /** 清空搜索状态（打开新文档时调用） */
  reset() {
    this.#cancelNav();
    this.#token += 1;
    this.#navToken += 1;
    this.#generation += 1;
    this.#matches = [];
    this.#matchesByPage.clear();
    this.#pageTexts.clear();
    this.#spanMaps.clear();
    this.#spanMapEls.clear();
    this.#rangeCache.clear();
    this.#builtPages.clear();
    this.#current = -1;
    this.#searching = false;
    this.#query = '';
    this.#clearHighlights();
    this.#emit();
  }

  /**
   * 全文搜索（可取消：新的搜索会让旧的立即作废）
   * @param {string} query
   * @param {boolean} caseSensitive
   */
  async search(query, caseSensitive) {
    const token = ++this.#token;
    this.#cancelNav();
    this.#navToken += 1;
    this.#generation += 1;
    const raw = (query ?? '').trim();
    this.#query = raw;
    this.#matches = [];
    this.#matchesByPage.clear();
    this.#rangeCache.clear();
    this.#builtPages.clear();
    this.#current = -1;
    this.#searching = raw.length > 0;
    this.#clearHighlights();
    this.#emit();
    if (!raw) return;

    const needle = caseSensitive ? raw : raw.toLowerCase();
    const pageCount = this.#viewer.pageCount;

    for (let start = 1; start <= pageCount; start += PAGE_BATCH) {
      if (token !== this.#token) return;
      const end = Math.min(start + PAGE_BATCH - 1, pageCount);
      const pages = [];
      for (let page = start; page <= end; page++) pages.push(page);

      // 并发取几页文字（文字内容在 engine 里缓存），比逐页串行快得多
      const infos = await Promise.all(
        pages.map((page) =>
          this.#getPageText(page).catch(() => {
            this.#pageTexts.delete(page);
            return null;
          })
        )
      );
      if (token !== this.#token) return;

      for (let i = 0; i < pages.length; i++) {
        if (infos[i]?.text) this.#scanPage(pages[i], infos[i], needle, caseSensitive);
        if (this.#matches.length >= MAX_MATCHES) break;
      }
      this.#emit();
      if (this.#matches.length >= MAX_MATCHES) break;
      // 每批让出主线程：长文档搜索期间界面不卡
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (token !== this.#token) return;
    }

    if (token !== this.#token) return;
    this.#searching = false;
    this.#emit();
    if (this.#matches.length > 0) await this.goTo(0, { immediate: true });
  }

  /** 下一处 */
  async next() {
    if (!this.#matches.length) return;
    await this.goTo(this.#current + 1);
  }

  /** 上一处 */
  async prev() {
    if (!this.#matches.length) return;
    await this.goTo(this.#current - 1);
  }

  /**
   * 跳到第 index 处（循环）。
   * 跨页且目标页还没构建文字层时，把连续快速点击合并成一次导航（120ms 内只跳最终那个），
   * 避免每点一下都触发一次跳页 + 重渲染。
   * @param {number} index
   * @param {{immediate?: boolean}} options
   */
  async goTo(index, { immediate = false } = {}) {
    const count = this.#matches.length;
    if (!count) return;
    const target = ((index % count) + count) % count;
    const match = this.#matches[target];
    this.#current = target;
    this.#emit(); // 计数器立即更新，不等跳页

    const token = this.#token;
    const navToken = ++this.#navToken;
    const hasLayer = !!this.#viewer.getTextLayer(match.page);
    const pageChanged = this.#viewer.currentPage !== match.page;

    if (immediate || hasLayer || !pageChanged) {
      await this.#navigate(target, token, navToken);
      return;
    }

    // 合并连续跨页点击：停手后再真正跳页
    this.#cancelNav();
    this.#navTimer = window.setTimeout(() => {
      this.#navTimer = 0;
      void this.#navigate(target, token, navToken);
    }, 120);
  }

  async #navigate(target, token, navToken) {
    if (token !== this.#token || navToken !== this.#navToken) return;
    const match = this.#matches[target];
    if (!match) return;

    if (this.#viewer.currentPage !== match.page) this.#viewer.goToPage(match.page);

    let el = this.#viewer.getTextLayer(match.page);
    if (!el) {
      await this.#viewer.ensureTextLayer(match.page);
      if (token !== this.#token || navToken !== this.#navToken) return;
      el = this.#viewer.getTextLayer(match.page);
    }
    if (token !== this.#token || navToken !== this.#navToken) return;

    // 文字层若已重建，这里会重建该页的 span 映射与 Range（开销只落在一页上）
    this.#syncPage(match.page, el);
    this.#buildPageRanges(match.page);
    this.#updateCurrentHighlight();
    this.#revealCurrent();
    this.#emit();
  }

  #cancelNav() {
    if (this.#navTimer) {
      clearTimeout(this.#navTimer);
      this.#navTimer = 0;
    }
  }

  /** 文字层（重新）构建后调用：只处理这一页 */
  handleTextLayerBuilt(pageNumber, el) {
    if (!this.#matchesByPage.size) return;
    if (!el) {
      this.#spanMaps.delete(pageNumber);
      this.#spanMapEls.delete(pageNumber);
      return;
    }
    this.#syncPage(pageNumber, el);
    this.#buildPageRanges(pageNumber);
    if (this.#current >= 0 && this.#matches[this.#current]?.page === pageNumber) {
      this.#updateCurrentHighlight();
    }
  }

  /* ---------------- 扫描 / 索引 ---------------- */

  #scanPage(page, info, needle, caseSensitive) {
    const haystack = caseSensitive ? info.text : info.lowerText;
    if (!haystack) return;
    let from = 0;
    while (from <= haystack.length - needle.length) {
      const index = haystack.indexOf(needle, from);
      if (index < 0) break;
      const matchIndex = this.#matches.length;
      this.#matches.push(this.#toMatch(page, info, index, needle.length));
      let list = this.#matchesByPage.get(page);
      if (!list) {
        list = [];
        this.#matchesByPage.set(page, list);
      }
      list.push(matchIndex);
      from = index + Math.max(1, needle.length);
      if (this.#matches.length >= MAX_MATCHES) return;
    }
  }

  /** 命中区间 → 文字项片段；用二分查找定位第一个相交文本项 */
  #toMatch(page, info, start, length) {
    const end = start + length;
    const ranges = info.itemRanges;
    let lo = 0;
    let hi = ranges.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ranges[mid].end <= start) lo = mid + 1;
      else hi = mid;
    }
    const segments = [];
    for (let i = lo; i < ranges.length && ranges[i].start < end; i++) {
      const range = ranges[i];
      const localStart = Math.max(0, start - range.start);
      const localEnd = Math.min(range.end - range.start, end - range.start);
      if (localStart < localEnd) {
        segments.push({ item: range.index, start: localStart, end: localEnd });
      }
    }
    return { page, segments };
  }

  #getPageText(page) {
    const cached = this.#pageTexts.get(page);
    if (cached) return Promise.resolve(cached);
    return this.#engine.getTextContent(page).then((textContent) => {
      const items = textContent.items || [];
      const parts = [];
      const itemRanges = [];
      let offset = 0;
      for (let i = 0; i < items.length; i++) {
        const str = items[i].str;
        if (typeof str !== 'string' || str.length === 0) continue;
        itemRanges.push({ index: i, start: offset, end: offset + str.length });
        parts.push(str);
        offset += str.length;
      }
      const text = parts.join('');
      const info = { text, lowerText: text.toLowerCase(), itemRanges };
      this.#pageTexts.set(page, info);
      return info;
    });
  }

  /* ---------------- 高亮（增量） ---------------- */

  /** 文字层元素变了才重建 span 映射，并作废该页的 Range 缓存 */
  #syncPage(page, el) {
    if (this.#spanMapEls.get(page) === el) return;
    const map = new Map();
    if (el) {
      for (const span of el.querySelectorAll('span[data-item]')) {
        map.set(Number(span.dataset.item), span);
      }
    }
    this.#spanMaps.set(page, map);
    this.#spanMapEls.set(page, el);
    this.#invalidatePageRanges(page);
    this.#builtPages.delete(page);
  }

  /** 把该页已缓存的 Range 从「全部命中」里移除 */
  #invalidatePageRanges(page) {
    if (!this.#highlightsSupported) return;
    const indexes = this.#matchesByPage.get(page);
    if (!indexes) return;
    for (const matchIndex of indexes) {
      const ranges = this.#rangeCache.get(matchIndex);
      if (!ranges) continue;
      for (const range of ranges) this.#allHighlight.delete(range);
      this.#rangeCache.delete(matchIndex);
    }
  }

  /** 按需为该页创建 Range（同一次搜索只做一次） */
  #buildPageRanges(page) {
    if (!this.#highlightsSupported) return;
    if (this.#builtPages.get(page) === this.#generation) return;
    const indexes = this.#matchesByPage.get(page);
    if (!indexes) return;
    for (const matchIndex of indexes) {
      if (this.#rangeCache.has(matchIndex)) continue;
      const ranges = this.#createRanges(this.#matches[matchIndex]);
      if (!ranges.length) continue;
      this.#rangeCache.set(matchIndex, ranges);
      for (const range of ranges) this.#allHighlight.add(range);
    }
    this.#builtPages.set(page, this.#generation);
  }

  #createRanges(match) {
    const spanMap = this.#spanMaps.get(match.page);
    if (!spanMap) return [];
    const ranges = [];
    for (const segment of match.segments) {
      const span = spanMap.get(segment.item);
      const textNode = span?.firstChild;
      if (!textNode || textNode.nodeType !== Node.TEXT_NODE) continue;
      const length = textNode.length;
      const start = Math.min(segment.start, length);
      const end = Math.min(segment.end, length);
      if (start >= end) continue;
      const range = document.createRange();
      range.setStart(textNode, start);
      range.setEnd(textNode, end);
      ranges.push(range);
    }
    return ranges;
  }

  /** 当前命中层：O(1) 清空 + 加几条 Range，不碰全部命中层 */
  #updateCurrentHighlight() {
    if (!this.#highlightsSupported) return;
    this.#currentHighlight.clear();
    const ranges = this.#current >= 0 ? this.#rangeCache.get(this.#current) : null;
    if (ranges) for (const range of ranges) this.#currentHighlight.add(range);
  }

  #clearHighlights() {
    if (!this.#highlightsSupported) return;
    this.#allHighlight.clear();
    this.#currentHighlight.clear();
  }

  #revealCurrent() {
    const match = this.#matches[this.#current];
    if (!match) return;
    const span = this.#spanMaps.get(match.page)?.get(match.segments[0].item);
    if (span) this.#viewer.revealPageOffset(match.page, span.offsetTop);
  }

  #emit() {
    this.#onStateChange?.({
      query: this.#query,
      searching: this.#searching,
      index: this.#current,
      count: this.#matches.length,
    });
  }
}
