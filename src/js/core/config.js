/**
 * config.js —— 应用默认配置（config.json 可覆盖）。
 *
 * 设计目标：
 * - 所有默认值集中在一处，方便自定义；config.json 里用 _ 开头的键只作注释，会被忽略；
 * - 配置读取失败/字段非法时静默回退到内置默认值，应用永远能启动；
 * - 数组（颜色预设）整体替换，对象递归合并；范围（min/max/step）会做合法性校验。
 */

export const DEFAULT_CONFIG = {
  viewer: {
    layout: 'single',
    fit: 'width',
  },
  annotator: {
    defaultTool: 'pen',
    pen: {
      style: 'solid',
      mode: 'free',
      isArrow: false,
      width: 2,
      color: '#111111',
    },
    highlighter: {
      style: 'solid',
      mode: 'free',
      isArrow: false,
      width: 14,
      color: '#facc15',
      opacity: 0.4,
      layerOrder: 'below',
    },
    eraser: { radius: 12 },
    hand: { multiTouch: 'zoom-pan' },
    limits: {
      // 笔与荧光笔的粗细区间分开：笔可以很细（0.5），荧光笔本身要粗一些
      penWidth: { min: 0.5, max: 20, step: 0.5 },
      highlighterWidth: { min: 1, max: 40, step: 0.5 },
      opacity: { min: 0.1, max: 1, step: 0.05 },
      radius: { min: 2, max: 40, step: 1 },
    },
  },
  colors: {
    pen: [
      '#111111',
      '#374151',
      '#6b7280',
      '#ffffff',
      '#dc2626',
      '#ef4444',
      '#f97316',
      '#f59e0b',
      '#facc15',
      '#84cc16',
      '#22c55e',
      '#10b981',
      '#14b8a6',
      '#06b6d4',
      '#3b82f6',
      '#2563eb',
      '#6366f1',
      '#8b5cf6',
      '#a855f7',
      '#d946ef',
      '#ec4899',
      '#f43f5e',
      '#92400e',
      '#78350f',
    ],
    highlighter: [
      '#fff066',
      '#facc15',
      '#fde68a',
      '#fca5a5',
      '#f87171',
      '#f9a8d4',
      '#f0abfc',
      '#c4b5fd',
      '#93c5fd',
      '#67e8f9',
      '#86efac',
      '#bef264',
      '#fdba74',
      '#e5e7eb',
    ],
  },
  outline: {
    defaultCollapsed: true,
  },
  export: {
    fileNamePrefix: '已编辑-',
  },
  about: {
    title: '关于',
    icon: 'icon.webp',
    iconAlt: '梧桐 PDF 图标',
    name: '梧桐 PDF',
    shortName: '',
    version: '0.1.0',
    versionLabel: '版本',
    documentTitle: '梧桐 · PDF 批注',
    menuLabel: '关于',
    linksLabel: '相关链接',
    links: [
      { label: '项目主页', url: 'https://example.com/' },
      { label: '使用文档', url: 'https://example.com/docs' },
      { label: '问题反馈', url: 'https://example.com/feedback' },
    ],
    closeLabel: '关闭',
  },
  i18n: {
    language: 'zh-CN',
    packs: {
      'zh-CN': 'locales/zh-CN.json',
      en: 'locales/en.json',
    },
  },
  tuning: {
    viewer: {
      minZoomRatio: 0.1,
      maxZoomRatio: 10,
      absMinScale: 0.0001,
      absMaxScale: 500,
      zoomStep: 1.2,
      gapPt: 8,
      paddingPt: 12,
      gapRange: [6, 64],
      paddingRange: [12, 96],
      firstPaintTimeoutMs: 1500,
      renderHoldMs: 300,
      textLayerDelayMs: 250,
      textLayerChunk: 120,
      maxTextLayers: 6,
      maxRefreshPages: 6,
      momentumGain: 1.6,
      momentumDecay: 0.965,
      pageSyncHoldMs: 140,
      edgeBounceLimit: 56,
      edgeBounceFactor: 0.35,
      edgeReturnMs: 300,
      wheelZoomSensitivity: 0.0025,
      wheelCommitDelayMs: 180,
      scrollIdleMs: 200,
    },
    ui: {
      dockMoveMs: 450,
      dockScaleMs: 180,
      dockColorMs: 160,
      dockMovingColorLight: 'rgba(59, 59, 59, 0.24)',
      dockMovingColorDark: 'rgba(255, 255, 255, 0.27)',
      interactionBlurHoldMs: 500,
      scrollbarTrackInset: 24,
    },
    image: {
      maxWidth: 4000,
      maxHeight: 5000,
      maxPixels: 12000000,
      maxDpr: 3,
      sharpenRatio: 1.15,
      shrinkRatio: 1.8,
      minShrinkWidth: 640,
      thumbWidth: 192,
      thumbCacheLimit: 32,
    },
    tiles: {
      prefetchRatio: 0.2,
      backdropMaxPixels: 2500000,
      enterRatio: 0.85,
      exitRatio: 0.95,
      sizes: [512, 640, 768, 1024],
      maxPerPage: 12,
      maxPixels: 16000000,
      maxDpr: 3,
      fadeMs: 150,
      retryDelayMs: 120,
      maxRetries: 3,
    },
  },
  debug: {
    enabled: false,
    implicitEnabled: true,
    implicitKeyword: '--debug--',
  },
};

const HEX_COLOR = /^#[0-9a-f]{6}$/i;
const LAYOUTS = ['single', 'double', 'horizontal'];
const FIT_MODES = ['width', 'height'];
const DEFAULT_TOOLS = ['hand', 'pen', 'highlighter', 'eraser'];

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** 递归合并；跳过以 _ 开头的键（config.json 里的注释） */
function mergeConfig(base, override) {
  if (!isPlainObject(override)) return base;
  const result = Array.isArray(base) ? [...base] : { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (key.startsWith('_')) continue;
    if (isPlainObject(value) && isPlainObject(result[key])) {
      result[key] = mergeConfig(result[key], value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

/** 颜色表允许写成数组，或 { _values: [...] } 的带注释形式 */
function readColorList(value) {
  if (Array.isArray(value)) return value;
  if (isPlainObject(value) && Array.isArray(value._values)) return value._values;
  return null;
}

function sanitizeColors(value, fallback) {
  const list = readColorList(value);
  if (!list) return [...fallback];
  const colors = list.filter((color) => typeof color === 'string' && HEX_COLOR.test(color));
  return colors.length ? [...new Set(colors.map((color) => color.toLowerCase()))] : [...fallback];
}

/** 校验 min/max/step 区间；非法时整组回退默认值 */
function sanitizeRange(range, fallback) {
  const candidate = isPlainObject(range) ? range : null;
  if (!candidate) return { ...fallback };
  const min = Number(candidate.min);
  const max = Number(candidate.max);
  const step = Number(candidate.step);
  const stepFallback = fallback.step;
  const finalStep = Number.isFinite(step) && step > 0 ? step : stepFallback;
  if (!Number.isFinite(min) || !Number.isFinite(max) || min > max) return { ...fallback };
  return { min, max, step: finalStep };
}

function sanitizeText(value, fallback) {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function sanitizeAboutLinks(value, fallback) {
  if (!Array.isArray(value)) return fallback.map((link) => ({ ...link }));
  const links = [];
  const seen = new Set();
  for (const item of value) {
    if (!isPlainObject(item)) continue;
    const label = typeof item.label === 'string' ? item.label.trim() : '';
    const rawUrl = typeof item.url === 'string' ? item.url.trim() : '';
    if (!label || !rawUrl) continue;
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      continue;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
    const key = `${label}\n${parsed.href}`;
    if (seen.has(key)) continue;
    seen.add(key);
    links.push({ label, url: parsed.href });
  }
  return links;
}

function sanitizeAbout(input) {
  const base = DEFAULT_CONFIG.about;
  const raw = isPlainObject(input) ? input : {};
  return {
    title: sanitizeText(raw.title, base.title),
    icon: sanitizeText(raw.icon, base.icon),
    iconAlt: sanitizeText(raw.iconAlt, base.iconAlt),
    name: sanitizeText(raw.name, base.name),
    shortName: sanitizeText(raw.shortName, base.shortName),
    version: sanitizeText(raw.version, base.version),
    versionLabel: sanitizeText(raw.versionLabel, base.versionLabel),
    documentTitle: sanitizeText(raw.documentTitle, base.documentTitle),
    menuLabel: sanitizeText(raw.menuLabel, base.menuLabel),
    linksLabel: sanitizeText(raw.linksLabel, base.linksLabel),
    links: sanitizeAboutLinks(raw.links, base.links),
    closeLabel: sanitizeText(raw.closeLabel, base.closeLabel),
  };
}

function sanitizeI18n(input) {
  const base = DEFAULT_CONFIG.i18n;
  const raw = isPlainObject(input) ? input : {};
  const rawPacks = isPlainObject(raw.packs) ? raw.packs : base.packs;
  const packs = {};
  for (const [code, url] of Object.entries(rawPacks)) {
    if (typeof code === 'string' && code.trim() && typeof url === 'string' && url.trim()) {
      packs[code.trim()] = url.trim();
    }
  }
  if (!Object.keys(packs).length) Object.assign(packs, base.packs);
  return {
    language: sanitizeText(raw.language, base.language),
    packs,
  };
}

function sanitizeTuning(input) {
  const base = DEFAULT_CONFIG.tuning;
  const raw = isPlainObject(input) ? input : {};
  const rawViewer = isPlainObject(raw.viewer) ? raw.viewer : {};
  const viewer = { ...base.viewer };
  for (const key of Object.keys(base.viewer)) {
    if (Array.isArray(base.viewer[key])) {
      const candidate = rawViewer[key];
      if (
        Array.isArray(candidate) &&
        candidate.length === 2 &&
        candidate.every((value) => Number.isFinite(Number(value))) &&
        Number(candidate[0]) <= Number(candidate[1])
      ) {
        viewer[key] = candidate.map(Number);
      }
    } else if (Number.isFinite(Number(rawViewer[key])) && rawViewer[key] !== null && rawViewer[key] !== '') {
      viewer[key] = Number(rawViewer[key]);
    }
  }
  const rawUi = isPlainObject(raw.ui) ? raw.ui : {};
  const ui = { ...base.ui };
  for (const key of Object.keys(base.ui)) {
    if (typeof base.ui[key] === 'number') {
      if (Number.isFinite(Number(rawUi[key])) && rawUi[key] !== null && rawUi[key] !== '') {
        ui[key] = Number(rawUi[key]);
      }
    } else if (typeof rawUi[key] === 'string' && rawUi[key].trim()) {
      ui[key] = rawUi[key].trim();
    }
  }
  const rawImage = isPlainObject(raw.image) ? raw.image : {};
  const image = { ...base.image };
  for (const key of Object.keys(base.image)) {
    if (Number.isFinite(Number(rawImage[key])) && rawImage[key] !== null && rawImage[key] !== '') {
      image[key] = Number(rawImage[key]);
    }
  }
  const rawTiles = isPlainObject(raw.tiles) ? raw.tiles : {};
  const tiles = { ...base.tiles };
  for (const key of Object.keys(base.tiles)) {
    if (Array.isArray(base.tiles[key])) {
      const candidate = rawTiles[key];
      if (Array.isArray(candidate) && candidate.length && candidate.every((value) => Number.isFinite(Number(value)) && Number(value) > 0)) {
        tiles[key] = candidate.map(Number);
      }
    } else if (Number.isFinite(Number(rawTiles[key])) && rawTiles[key] !== null && rawTiles[key] !== '') {
      tiles[key] = Number(rawTiles[key]);
    }
  }
  return { viewer, ui, image, tiles };
}

function sanitizeConfig(input) {
  const config = mergeConfig(DEFAULT_CONFIG, input);
  if (!LAYOUTS.includes(config.viewer?.layout)) config.viewer.layout = DEFAULT_CONFIG.viewer.layout;
  if (!FIT_MODES.includes(config.viewer?.fit)) config.viewer.fit = DEFAULT_CONFIG.viewer.fit;
  if (!DEFAULT_TOOLS.includes(config.annotator?.defaultTool)) {
    config.annotator.defaultTool = DEFAULT_CONFIG.annotator.defaultTool;
  }
  const limits = isPlainObject(config.annotator?.limits) ? config.annotator.limits : {};
  config.annotator.limits = {
    penWidth: sanitizeRange(limits.penWidth, DEFAULT_CONFIG.annotator.limits.penWidth),
    highlighterWidth: sanitizeRange(
      limits.highlighterWidth,
      DEFAULT_CONFIG.annotator.limits.highlighterWidth
    ),
    opacity: sanitizeRange(limits.opacity, DEFAULT_CONFIG.annotator.limits.opacity),
    radius: sanitizeRange(limits.radius, DEFAULT_CONFIG.annotator.limits.radius),
  };
  config.colors = {
    pen: sanitizeColors(config.colors?.pen, DEFAULT_CONFIG.colors.pen),
    highlighter: sanitizeColors(config.colors?.highlighter, DEFAULT_CONFIG.colors.highlighter),
  };
  if (typeof config.outline?.defaultCollapsed !== 'boolean') {
    config.outline = { defaultCollapsed: DEFAULT_CONFIG.outline.defaultCollapsed };
  }
  if (typeof config.export?.fileNamePrefix !== 'string' || !config.export.fileNamePrefix) {
    config.export.fileNamePrefix = DEFAULT_CONFIG.export.fileNamePrefix;
  }
  config.debug = {
    enabled: config.debug?.enabled === true,
    implicitEnabled: config.debug?.implicitEnabled !== false,
    implicitKeyword: sanitizeText(config.debug?.implicitKeyword, DEFAULT_CONFIG.debug.implicitKeyword),
  };
  config.about = sanitizeAbout(config.about);
  config.i18n = sanitizeI18n(config.i18n);
  config.tuning = sanitizeTuning(config.tuning);
  return config;
}

/** 读取 config.json；失败时返回内置默认配置 */
export async function loadConfig(url = 'config.json') {
  let userConfig = null;
  try {
    const response = await fetch(url, { cache: 'no-store' });
    if (response.ok) userConfig = await response.json();
  } catch (error) {
    console.warn('[config] config.json 读取失败，使用内置默认配置', error);
  }
  return sanitizeConfig(userConfig);
}
