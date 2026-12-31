/**
 * 轻量运行时多语言：
 * - 每个语言包是独立 JSON：{ meta, messages, patterns }
 * - messages 以界面原文为 key，现有大量动态生成的中文界面无需逐一改写；
 * - 记录每个文本节点/属性的原文，因此可以在运行时切回中文或切换到其它语言包而无需 reload；
 * - MutationObserver 会翻译之后由 JS 动态生成的 Toast、状态、菜单文字。
 * PDF 内容区域（#viewer、文字层、目录条目等）不会被翻译。
 */

let messages = new Map();
let patterns = [];
let localeCode = 'zh-CN';
let configuredPacks = {};
let configDefaultLanguage = 'zh-CN';
let observer = null;
let scheduled = 0;
const pendingNodes = new Set();
const pendingAttributes = new Set();

const originalTexts = new WeakMap();
const lastTranslatedTexts = new WeakMap();
const originalAttrs = new WeakMap();
const lastTranslatedAttrs = new WeakMap();

const LANGUAGE_NAMES = { 'zh-CN': '简体中文', en: 'English' };

const TEXT_SKIP = [
  'script', 'style', 'noscript', 'textarea', 'input', 'select', 'option',
  '#viewer', '.text-layer', '.toc-row', '[data-i18n-skip]',
].join(',');
const ATTR_SKIP = [
  'script', 'style', 'noscript', '#viewer', '.text-layer', '.toc-row', '[data-i18n-skip]',
].join(',');
const TRANSLATE_ATTRS = ['title', 'placeholder', 'aria-label', 'alt'];

function normalize(value) {
  return value.replace(/\s+/g, ' ').trim();
}

function translateCore(core) {
  if (localeCode === 'zh-CN') return null;
  const exact = messages.get(core);
  if (typeof exact === 'string') return exact;
  for (const entry of patterns) {
    if (entry.regex.test(core)) return core.replace(entry.regex, entry.replacement);
  }
  return null;
}

/** 翻译整段字符串（保留首尾空白）；找不到翻译时原样返回。 */
export function translate(value) {
  if (typeof value !== 'string' || !value) return value;
  if (localeCode === 'zh-CN') return value;
  const match = /^(\s*)([\s\S]*?)(\s*)$/.exec(value);
  if (!match) return value;
  const core = normalize(match[2]);
  if (!core) return value;
  const translated = translateCore(core);
  return translated == null ? value : `${match[1]}${translated}${match[3]}`;
}

export function getLocale() {
  return localeCode;
}

export function getLanguageOptions() {
  return Object.keys(configuredPacks).map((code) => ({
    code,
    label: LANGUAGE_NAMES[code] || code,
  }));
}

function translateTextNode(node) {
  if (!node || node.nodeType !== 3) return;
  const current = node.nodeValue;
  if (current == null) return;
  if (!current.trim()) return;
  const previousOriginal = originalTexts.get(node);
  if (previousOriginal === undefined) {
    originalTexts.set(node, current);
  } else if (current !== previousOriginal && current !== lastTranslatedTexts.get(node)) {
    // JS rewrote the text after the last translation: this is a fresh source string.
    originalTexts.set(node, current);
  }
  const source = originalTexts.get(node) ?? current;
  const next = translate(source);
  if (next !== current) node.nodeValue = next;
  lastTranslatedTexts.set(node, next);
}

function translateAttributes(element) {
  if (!element || element.nodeType !== 1) return;
  if (element.closest?.(ATTR_SKIP)) return;
  let originals = originalAttrs.get(element);
  if (!originals) {
    originals = new Map();
    originalAttrs.set(element, originals);
  }
  let last = lastTranslatedAttrs.get(element);
  if (!last) {
    last = new Map();
    lastTranslatedAttrs.set(element, last);
  }
  for (const attr of TRANSLATE_ATTRS) {
    const current = element.getAttribute(attr);
    if (current === null) {
      originals.delete(attr);
      last.delete(attr);
      continue;
    }
    const previousOriginal = originals.get(attr);
    if (previousOriginal === undefined) originals.set(attr, current);
    else if (current !== previousOriginal && current !== last.get(attr)) originals.set(attr, current);
    const source = originals.get(attr) ?? current;
    const next = translate(source);
    if (next !== current) element.setAttribute(attr, next);
    last.set(attr, next);
  }
}

function translateSubtree(root) {
  if (!root || typeof document === 'undefined') return;
  if (root.nodeType === 3) {
    if (!root.parentElement?.closest?.(TEXT_SKIP)) translateTextNode(root);
    return;
  }
  if (root.nodeType !== 1 && root.nodeType !== 9 && root.nodeType !== 11) return;
  const walkerRoot = root.nodeType === 1 ? root : document.body;
  if (!walkerRoot) return;
  if (root.nodeType === 1) translateAttributes(root);
  const walker = document.createTreeWalker(walkerRoot, NodeFilter.SHOW_TEXT);
  const textNodes = [];
  let node;
  while ((node = walker.nextNode())) {
    const parent = node.parentElement;
    if (!parent || parent.closest?.(TEXT_SKIP)) continue;
    textNodes.push(node);
  }
  for (const text of textNodes) translateTextNode(text);
  if (root.nodeType === 1) {
    for (const element of root.querySelectorAll('*')) translateAttributes(element);
  }
}

export function applyTranslations(root = document.body) {
  if (!root) return;
  translateSubtree(root);
}

function flushMutations() {
  scheduled = 0;
  const nodes = [...pendingNodes];
  const attributes = [...pendingAttributes];
  pendingNodes.clear();
  pendingAttributes.clear();
  for (const node of nodes) {
    if (node.nodeType === 3) {
      if (!node.parentElement?.closest?.(TEXT_SKIP)) translateTextNode(node);
    } else {
      translateSubtree(node);
    }
  }
  for (const element of attributes) translateAttributes(element);
}

function scheduleMutationFlush(mutations) {
  for (const mutation of mutations) {
    if (mutation.type === 'childList') {
      for (const node of mutation.addedNodes) pendingNodes.add(node);
    } else if (mutation.type === 'characterData') {
      pendingNodes.add(mutation.target);
    } else if (mutation.type === 'attributes') {
      pendingAttributes.add(mutation.target);
    }
  }
  if (scheduled) return;
  scheduled = requestAnimationFrame(flushMutations);
}

function installObserver() {
  if (observer || typeof MutationObserver === 'undefined') return;
  observer = new MutationObserver((mutations) => scheduleMutationFlush(mutations));
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: TRANSLATE_ATTRS,
  });
}

function resolveLanguage(config) {
  const i18n = config?.i18n || {};
  const packs = i18n.packs && typeof i18n.packs === 'object' ? i18n.packs : {};
  configDefaultLanguage = typeof i18n.language === 'string' ? i18n.language.trim() : 'zh-CN';
  let wanted = configDefaultLanguage;
  if (!wanted || wanted === 'system' || wanted === 'auto') {
    wanted = /^zh\b/i.test(navigator.language || '') ? 'zh-CN' : 'en';
  }
  // 语言菜单的选择保存在本机；config.json 的默认语言被修改后自动以新配置为准。
  try {
    const stored = JSON.parse(localStorage.getItem('wutongpdf-language') || 'null');
    if (
      stored &&
      stored.default === configDefaultLanguage &&
      typeof stored.code === 'string' &&
      Object.prototype.hasOwnProperty.call(packs, stored.code)
    ) {
      wanted = stored.code;
    }
  } catch {
    // localStorage 不可用时保持 config 默认值
  }
  if (!Object.prototype.hasOwnProperty.call(packs, wanted)) {
    wanted = Object.prototype.hasOwnProperty.call(packs, 'zh-CN') ? 'zh-CN' : Object.keys(packs)[0];
  }
  return { code: wanted || 'zh-CN', url: packs[wanted] || `locales/${wanted || 'zh-CN'}.json` };
}

async function loadPack(url) {
  const response = await fetch(url, { cache: 'no-store' });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const pack = await response.json();
  const table = pack?.messages && typeof pack.messages === 'object' ? pack.messages : {};
  const loadedMessages = new Map(Object.entries(table).filter(([, value]) => typeof value === 'string'));
  const loadedPatterns = Array.isArray(pack?.patterns)
    ? pack.patterns
        .map((entry) => {
          const pattern = entry?.pattern ?? entry?.[0];
          const replacement = entry?.replacement ?? entry?.[1];
          if (typeof pattern !== 'string' || typeof replacement !== 'string') return null;
          try {
            return { regex: new RegExp(pattern), replacement };
          } catch {
            return null;
          }
        })
        .filter(Boolean)
    : [];
  return { messages: loadedMessages, patterns: loadedPatterns };
}

/**
 * 读取 config.i18n.language 对应的语言包并翻译当前页面。
 * 失败时保留原文（简体中文本来就是界面原文），不会阻止应用启动。
 */
export async function initI18n(config) {
  const i18n = config?.i18n || {};
  configuredPacks = i18n.packs && typeof i18n.packs === 'object' ? { ...i18n.packs } : {};
  const { code, url } = resolveLanguage(config);
  localeCode = code;
  try {
    const pack = await loadPack(url);
    messages = pack.messages;
    patterns = pack.patterns;
  } catch (error) {
    console.warn('[i18n] 语言包读取失败，保留界面原文', error);
    messages = new Map();
    patterns = [];
  }
  if (typeof document !== 'undefined') {
    document.documentElement.lang = code;
    applyTranslations(document.body);
    installObserver();
  }
  return { code, loaded: messages.size > 0 };
}

/** 运行时切换语言：保留所有原文映射，无需 reload，也不会丢失批注。 */
export async function setLanguage(code) {
  const url = configuredPacks[code];
  if (!url) return false;
  try {
    const pack = await loadPack(url);
    messages = pack.messages;
    patterns = pack.patterns;
    localeCode = code;
    document.documentElement.lang = code;
    try {
      localStorage.setItem(
        'wutongpdf-language',
        JSON.stringify({ code, default: configDefaultLanguage })
      );
    } catch {
      // 忽略存储失败
    }
    applyTranslations(document.body);
    window.dispatchEvent(new CustomEvent('wutong:languagechange', { detail: { code } }));
    return true;
  } catch (error) {
    console.warn('[i18n] 切换语言失败', error);
    return false;
  }
}
