/**
 * pdf-writer.worker.js —— 阶段七：在 Worker 中把内存批注写回标准 PDF。
 *
 * 为什么必须放 Worker：
 *   pdf-lib 的解析 / 逐页建字典 / 重新打包都是同步 CPU 活，950 页文档会直接卡死主线程；
 *   主线程只负责收集「纯数据」的批注数组，序列化与二进制写入全部在这里做。
 *
 * 输入（postMessage）：
 *   { type:'build', buffer:ArrayBuffer (种子 PDF 的克隆), annotations:[{pageIndex,strokes:[...]}],
 *     meta:{ fileName, appName, schemaVersion } }
 *
 * 输出：
 *   { type:'progress', phase, percent, detail }  → 主线程显示详细进度
 *   { type:'done', bytes:ArrayBuffer, stats }    → transfer 回主线程纯 ArrayBuffer
 *   { type:'error', message }                    → 失败
 *
 * 坐标系说明（重要）：
 *   我们内存里的 points 是阶段四用 `viewport.convertToPdfPoint()` 得到的
 *   **PDF 页面 user space 坐标**（不含任何视图旋转；页面自带的 /Rotate 由 PDF.js
 *   viewport 处理掉了）。InkList / Rect 必须也写在这个 user space 里：
 *   PDF 阅读器显示时会把「整页（含注释）」一起按 /Rotate 旋转，所以笔迹天然贴合内容。
 *   如果这里再按 /Rotate 做一次“逆向旋转”，反而会让旋转页面上的批注错位。
 *   因此本 Worker 的映射是恒等的（直接写 user space），只把 /Rotate 记进 PieceInfo
 *   指纹里供外部校验；代码中保留 normalizePointsForPage() 这个显式的“坐标空间”
 *   入口，是为了把“为什么恒等”写死在实现里，避免以后有人误加旋转。
 */

/* global importScripts, PDFLib, self, crypto */

// 继承 Worker 入口的版本查询参数，避免 pdf-lib 命中旧缓存。
importScripts('../../libs/pdf-lib.min.js' + (self.location?.search || ''));

const CSS_UNITS = 96 / 72; // 100% 缩放时 1 PDF pt = 96/72 CSS px
const APP_NAME = 'MyPdfAnnotApp';
const CREATED_BY = 'myapp';
const SCHEMA_VERSION = 1;
// 阶段八：批注 /NM 指纹前缀（外部导入时第一优先级识别）
const ANNOTATION_ID_PREFIX = 'iceliuli:';
const IMAGE_ANNOTATION_ID_PREFIX = 'iceliuli:image:';
const IMAGE_ANNOTATION_KEY = 'MyPdfAnnotApp';
const PDF_DATE_PAD = (value) => String(value).padStart(2, '0');

let PDF = null;

self.onmessage = (event) => {
  const data = event.data;
  if (!data) return;
  if (data.type === 'build') void buildPdf(data);
  else if (data.type === 'import') void importPdf(data);
};

let currentRequestId = 0;

function postProgress(phase, percent, detail) {
  self.postMessage({ type: 'progress', requestId: currentRequestId, phase, percent, detail });
}

function yieldTick() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function ensureLib() {
  if (PDF) return PDF;
  if (!self.PDFLib) throw new Error('pdf-lib 未加载');
  PDF = self.PDFLib;
  return PDF;
}

/**
 * 清理 PDF 中不再被任何对象引用的对象（尤其是删除图片批注后的图片 XObject、
 * Appearance 流和整份 base64 元数据）。pdf-lib 的 save() 会序列化 context 里的
 * 所有已注册对象，包括孤儿对象，所以不主动回收的话，删图后文件体积不会变小。
 *
 * 从 trailer 的 Root / Info / Encrypt 出发遍历 PDF 对象图；只保留真正可达的对象。
 */
function pruneUnreachableObjects(pdfDoc, lib) {
  const { PDFRef, PDFDict, PDFArray, PDFStream } = lib;
  const context = pdfDoc.context;
  const reachable = new Set();
  const pending = [];

  const visit = (obj) => {
    if (!obj) return;
    if (obj instanceof PDFRef) {
      if (reachable.has(obj)) return;
      reachable.add(obj);
      pending.push(obj);
      return;
    }
    if (obj instanceof PDFDict) {
      for (const value of obj.values()) visit(value);
      return;
    }
    if (obj instanceof PDFArray) {
      for (const value of obj.asArray()) visit(value);
      return;
    }
    if (obj instanceof PDFStream) {
      visit(obj.dict);
    }
  };

  for (const key of ['Root', 'Info', 'Encrypt']) {
    const root = context.trailerInfo?.[key];
    if (root) visit(root);
  }
  // trailer 也可能直接放 dict；处理这种情况
  for (const key of ['Root', 'Info', 'Encrypt']) {
    const root = context.trailerInfo?.[key];
    if (!root) continue;
    if (!(root instanceof PDFRef)) visit(root);
  }
  while (pending.length) {
    const ref = pending.pop();
    visit(context.lookup(ref));
  }

  let pruned = 0;
  for (const [ref] of context.enumerateIndirectObjects().slice()) {
    if (reachable.has(ref)) continue;
    context.delete(ref);
    pruned += 1;
  }
  return pruned;
}

async function buildPdf({ buffer, annotations, meta, pages = null, requestId }) {
  currentRequestId = Number(requestId) || 0;
  try {
    const lib = ensureLib();
    const {
      PDFDocument,
      PDFName,
      PDFNumber,
      PDFString,
      PDFArray,
      PDFDict,
      PDFRef,
    } = lib;

    if (!(buffer instanceof ArrayBuffer)) throw new Error('缺少 PDF ArrayBuffer');
    postProgress('load', 2, '读取原始 PDF…');
    await yieldTick();

    const pdfDoc = await PDFDocument.load(new Uint8Array(buffer), {
      updateMetadata: false,
      ignoreEncryption: true,
    });
    // 阶段八：按虚拟页面计划重排 PDF：删除被删页 → 在计划位置插入空白页。
    if (Array.isArray(pages) && pages.length) {
      const planPdfPages = pages.filter((page) => page && page.type !== 'blank');
      // 兼容旧调用（没有 originalIndex）：按当前顺序保留全部原页
      const keepOriginalIndexes = planPdfPages.map((page, index) =>
        Number.isInteger(page.originalIndex) ? page.originalIndex : index
      );
      const keepSet = new Set(keepOriginalIndexes);
      if (keepOriginalIndexes.length > pdfDoc.getPageCount()) {
        throw new Error(
          `页面计划与 PDF 页数不一致：计划 PDF 页 ${keepOriginalIndexes.length}，实际 ${pdfDoc.getPageCount()}`
        );
      }
      // 先删除不需要的原始页（从后往前，索引稳定）
      for (let i = pdfDoc.getPageCount() - 1; i >= 0; i--) {
        if (!keepSet.has(i)) pdfDoc.removePage(i);
      }
      if (pdfDoc.getPageCount() !== keepOriginalIndexes.length) {
        throw new Error('页面计划删除后页数不一致');
      }
      for (let i = 0; i < pages.length; i++) {
        const page = pages[i];
        if (!page || page.type !== 'blank') continue;
        const widthPt = Math.max(1, Number(page.widthPt) || 595);
        const heightPt = Math.max(1, Number(page.heightPt) || 842);
        const inserted = pdfDoc.insertPage(i, [widthPt, heightPt]);
        // 给空白页写入一层显式白色底：避免某些阅读器/黑暗脚本把“无内容页”渲染成纯黑
        try {
          inserted.drawRectangle({
            x: 0,
            y: 0,
            width: widthPt,
            height: heightPt,
            color: lib.rgb(1, 1, 1),
            borderWidth: 0,
          });
        } catch (error) {
          console.warn('[writer] 空白页白色底写入失败', error);
        }
      }
    }
    const pdfPages = pdfDoc.getPages();
    const context = pdfDoc.context;

    // 按 pageIndex 分组（保持输入顺序）
    const strokesByPage = new Map();
    const imagesByPage = new Map();
    const input = Array.isArray(annotations) ? annotations : [];
    for (const entry of input) {
      if (!entry) continue;
      const strokes = Array.isArray(entry.strokes) ? entry.strokes : [];
      const images = Array.isArray(entry.images) ? entry.images : [];
      if (strokes.length === 0 && images.length === 0) continue;
      const pageIndex = Number(entry.pageIndex) | 0;
      if (strokes.length) {
        if (!strokesByPage.has(pageIndex)) strokesByPage.set(pageIndex, []);
        strokesByPage.get(pageIndex).push(...strokes);
      }
      if (images.length) {
        if (!imagesByPage.has(pageIndex)) imagesByPage.set(pageIndex, []);
        imagesByPage.get(pageIndex).push(...images);
      }
    }
    const totalStrokes = [...strokesByPage.values()].reduce((sum, list) => sum + list.length, 0);
    const totalImages = [...imagesByPage.values()].reduce((sum, list) => sum + list.length, 0);
    const totalAnnotations = totalStrokes + totalImages;
    postProgress(
      'load',
      8,
      `已解析 ${pdfPages.length} 页 · 待写入 ${totalStrokes} 条笔迹、${totalImages} 张图片`
    );
    await yieldTick();

    const stats = {
      pages: pdfPages.length,
      annotations: 0,
      images: 0,
      extractedImages: 0,
      highlighterCount: 0,
      arrowCount: 0,
      rotatedPages: 0,
      fingerprints: 0,
      prunedObjects: 0,
    };
    let doneAnnotations = 0;
    const stamp = createStamp();
    const appMeta = {
      appName: APP_NAME,
      createdBy: CREATED_BY,
      schemaVersion: SCHEMA_VERSION,
      fileName: meta?.fileName || '',
      stamp,
    };

    for (let pageIndex = 0; pageIndex < pdfPages.length; pageIndex++) {
      const page = pdfPages[pageIndex];
      const pageRotation = getPageRotation(page);
      if (pageRotation !== 0) stats.rotatedPages += 1;
      // PDF 里注释的叠放 = Annots 数组顺序：所有笔迹/荧光笔/图片按同一个 zIndex 排序后
      // 依次写入，因此应用内调整层级会原样反映到 PDF（普通笔迹与荧光笔也在同一序列里）。
      const pageStrokes = strokesByPage.get(pageIndex) || [];
      const pageImages = imagesByPage.get(pageIndex) || [];
      const ordered = orderAnnotationsForWrite(pageStrokes, pageImages);
      const annotationLayers = [];

      for (const item of ordered) {
        if (item.kind === 'stroke') {
          const stroke = item.value;
          const ok = addInkAnnotation({
            pdfDoc,
            context,
            page,
            stroke,
            pageIndex,
            pageRotation,
            stamp,
            stats,
          });
          stats.annotations += ok ? 1 : 0;
          if (ok && stroke.__writtenNm) {
            annotationLayers.push({
              nm: stroke.__writtenNm,
              layerOrder: stroke.tool === 'highlighter' ? (stroke.layerOrder === 'above' ? 'above' : 'below') : 'pen',
            });
          }
        } else {
          const image = item.value;
          const ok = await addImageAnnotation({
            pdfDoc,
            context,
            page,
            image,
            pageIndex,
            pageRotation,
            stamp,
            stats,
          });
          if (!ok) throw new Error(`图片批注写入失败：${image?.id || '(缺少 id)'}`);
          stats.images += 1;
        }
        doneAnnotations += 1;
        if (doneAnnotations % 3 === 0 || doneAnnotations === totalAnnotations) {
          const percent = 8 + Math.round((doneAnnotations / Math.max(1, totalAnnotations)) * 70);
          postProgress('annotate', percent, `写入批注 ${doneAnnotations}/${totalAnnotations} · 第 ${pageIndex + 1} 页`);
          await yieldTick();
        }
      }

      // 每页都写 PieceInfo 指纹（即使该页没有批注，也标记“本文件由 myapp 处理过”）
      writePieceInfo({
        context,
        page,
        pageIndex,
        pageRotation,
        annotationCount: ordered.length,
        annotationLayers,
        appMeta,
        stats,
        PDFName,
        PDFString,
        PDFNumber,
        PDFDict,
        PDFRef,
      });
      if ((pageIndex + 1) % 40 === 0) {
        postProgress('annotate', 8 + Math.round(((pageIndex + 1) / pdfPages.length) * 70), `处理页面 ${pageIndex + 1}/${pdfPages.length}`);
        await yieldTick();
      }
    }

    // 写入自检：任何一条笔迹没被写进去都直接报错，绝不“静默丢几笔”。
    if (stats.annotations !== totalStrokes) {
      throw new Error(`批注写入数量不一致：期望 ${totalStrokes} 条，实际写入 ${stats.annotations} 条`);
    }
    if (stats.images !== totalImages) {
      throw new Error(`图片批注写入数量不一致：期望 ${totalImages} 张，实际写入 ${stats.images} 张`);
    }
    for (const pageIndex of new Set([...strokesByPage.keys(), ...imagesByPage.keys()])) {
      if (pageIndex < 0 || pageIndex >= pdfPages.length) {
        throw new Error(`批注页索引越界：${pageIndex}（文档共 ${pdfPages.length} 页）`);
      }
    }

    // 文档属性（标题/作者/主题/关键词/创建者/生成器/日期）由“文档属性”弹窗编辑后传入。
    // 只在显式给出时写入，避免无故改变原 PDF 的元数据。
    const info = meta?.info;
    if (info && typeof info === 'object') {
      const text = (value) => (value == null ? '' : String(value));
      try {
        if (info.title !== undefined) pdfDoc.setTitle(text(info.title));
        if (info.author !== undefined) pdfDoc.setAuthor(text(info.author));
        if (info.subject !== undefined) pdfDoc.setSubject(text(info.subject));
        if (info.creator !== undefined) pdfDoc.setCreator(text(info.creator));
        if (info.producer !== undefined) pdfDoc.setProducer(text(info.producer));
        if (info.keywords !== undefined) {
          const keywords = text(info.keywords)
            .split(/[,;，；\n]+/)
            .map((item) => item.trim())
            .filter(Boolean);
          pdfDoc.setKeywords(keywords);
        }
        if (info.creationDate) {
          const date = new Date(info.creationDate);
          if (!Number.isNaN(date.getTime())) pdfDoc.setCreationDate(date);
        }
        if (info.modificationDate) {
          const date = new Date(info.modificationDate);
          if (!Number.isNaN(date.getTime())) pdfDoc.setModificationDate(date);
        }
      } catch (error) {
        console.warn('[writer] 写入文档属性失败', error);
      }
    }

    // 删除图片/批注后回收孤儿对象，确保文件真正变小而不是只移除引用。
    stats.prunedObjects = pruneUnreachableObjects(pdfDoc, lib);
    postProgress('save', 82, '重新打包 PDF…');
    await yieldTick();

    // useObjectStreams=false：对象/字典保持明文结构，/NM、/PieceInfo、/InkHighlight
    // 都能被外部工具直接检索，也便于跨阅读器兼容（体积略大，批注场景可接受）。
    const bytes = await pdfDoc.save({ useObjectStreams: false, addDefaultPage: false });

    postProgress('save', 98, '完成');
    await yieldTick();

    const outBuffer =
      bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
        ? bytes.buffer
        : bytes.slice().buffer;

    self.postMessage(
      {
        type: 'done',
        requestId: currentRequestId,
        bytes: outBuffer,
        stats: { ...stats, byteLength: outBuffer.byteLength },
      },
      [outBuffer]
    );
  } catch (error) {
    self.postMessage({
      type: 'error',
      requestId: currentRequestId,
      message: error?.message || String(error),
      stack: error?.stack || '',
    });
  }
}

/* ================= 阶段八：外部批注导入 ================= */

/** 解析 PDF 里的 Ink 批注，并返回「去掉已提取 Ink」的干净底图 */
async function importPdf({ buffer, requestId }) {
  currentRequestId = Number(requestId) || 0;
  try {
    const lib = ensureLib();
    const { PDFDocument, PDFName, PDFArray, PDFDict, PDFRef } = lib;
    if (!(buffer instanceof ArrayBuffer)) throw new Error('缺少 PDF ArrayBuffer');
    postProgress('import', 2, '解析 PDF（Worker）…');
    await yieldTick();

    const pdfDoc = await PDFDocument.load(new Uint8Array(buffer), {
      updateMetadata: false,
      ignoreEncryption: true,
    });
    const context = pdfDoc.context;
    const pages = pdfDoc.getPages();
    const annotations = [];
    const stats = { pages: pages.length, extracted: 0, extractedStrokes: 0, kept: 0, cleanedPages: 0 };
    let processed = 0;

    for (let pageIndex = 0; pageIndex < pages.length; pageIndex++) {
      const page = pages[pageIndex];
      // 先读本页 PieceInfo 里的批注层级表（我们自己的导出文件才有）
      const layerMap = readAnnotationLayers(page, context, lib);
      const annotsKey = PDFName.of('Annots');
      const rawAnnots = page.node.get(annotsKey);
      const annots = rawAnnots instanceof PDFRef ? context.lookup(rawAnnots) : rawAnnots;
      if (annots instanceof PDFArray) {
        // 操作纪律：先快照，再遍历；之后只从 snapshot 决定保留/移除
        const snapshot = annots.asArray().slice();
        const keptEntries = [];
        const pageStrokes = [];
        const pageImages = [];
        // PDF 的 Annots 数组顺序就是最终视觉叠放顺序：按读取顺序写入统一 zIndex，
        // 这样普通笔迹、荧光笔和图片重新导入后仍保持相对层级，也能继续上下移动。
        let pageOrder = 0;
        let removedOnPage = 0;
        for (const entry of snapshot) {
          const dict = entry instanceof PDFRef ? context.lookup(entry) : entry;
          if (!(dict instanceof PDFDict)) {
            keptEntries.push(entry);
            continue;
          }
          const subtype = decodeName(dict.lookup(PDFName.of('Subtype')));
          const nm = decodeText(dict.lookup(PDFName.of('NM')));
          // 本应用导出的图片批注：Stamp + 自定义元数据，优先还原并移除原批注
          const importedImage = parseImportedImage({ lib, context, dict, pageIndex, nm });
          if (importedImage) {
            importedImage.zIndex = pageOrder;
            pageOrder += 1;
            pageImages.push(importedImage);
            stats.extracted += 1;
            stats.extractedImages += 1;
            removedOnPage += 1;
            continue;
          }
          const isPriority = nm.startsWith(ANNOTATION_ID_PREFIX);
          const isInk = subtype === 'Ink';
          if (!isPriority && !isInk) {
            // Widget / Link / Stamp / Highlight 等完全忽略，留在底图上
            keptEntries.push(entry);
            continue;
          }
          const strokes = parseImportedInk({ lib, context, dict, pageIndex, nm, subtype, layerMap });
          if (!strokes.length) {
            // 解析不了的（例如没有 InkList）保留，避免误删外部内容
            keptEntries.push(entry);
            continue;
          }
          for (const stroke of strokes) stroke.zIndex = pageOrder++;
          pageStrokes.push(...strokes);
          stats.extracted += 1;
          stats.extractedStrokes += strokes.length;
          removedOnPage += 1;
        }
        if (removedOnPage > 0) {
          const newArray = context.obj([]);
          for (const entry of keptEntries) newArray.push(entry);
          page.node.set(annotsKey, newArray);
          stats.cleanedPages += 1;
        }
        if (pageStrokes.length || pageImages.length) {
          annotations.push({ pageIndex, strokes: pageStrokes, images: pageImages });
        }
        stats.kept += keptEntries.length;
      }
      processed += 1;
      if (processed % 16 === 0) {
        postProgress('import', 2 + Math.round((processed / pages.length) * 80), `扫描批注 ${processed}/${pages.length} 页`);
        await yieldTick();
      }
    }

    // 没有任何可提取的 Ink：原文件本身就是“干净底图”，直接原样返回，
    // 避免为了复制而 pdf-lib 重写整份大文件（浏览/超大 PDF 的性能关键）。
    if (stats.extracted === 0) {
      postProgress('import', 98, '无需清理，沿用原文件');
      const originalBuffer = buffer;
      self.postMessage(
        {
          type: 'import-done',
          requestId: currentRequestId,
          bytes: originalBuffer,
          annotations: [],
          stats: { ...stats, byteLength: originalBuffer.byteLength, reusedOriginal: true },
        },
        [originalBuffer]
      );
      return;
    }
    // 已移除的图片/Ink 批注对象仍留在 pdf-lib context 中；保存前彻底回收，
    // 否则重新导入一份含大图的文件时，“干净底图”仍然巨大。
    stats.prunedObjects = pruneUnreachableObjects(pdfDoc, lib);
    postProgress('import', 88, '生成干净底图…');
    await yieldTick();
    const bytes = await pdfDoc.save({ useObjectStreams: false, addDefaultPage: false });
    const outBuffer =
      bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
        ? bytes.buffer
        : bytes.slice().buffer;
    postProgress('import', 98, '完成');
    self.postMessage(
      {
        type: 'import-done',
        requestId: currentRequestId,
        bytes: outBuffer,
        annotations,
        stats: { ...stats, byteLength: outBuffer.byteLength },
      },
      [outBuffer]
    );
  } catch (error) {
    self.postMessage({
      type: 'import-error',
      requestId: currentRequestId,
      message: error?.message || String(error),
      stack: error?.stack || '',
    });
  }
}

function resolvePdfObject(obj, context) {
  const PDFRef = PDF.PDFRef;
  return obj instanceof PDFRef ? context.lookup(obj) : obj;
}

function decodeText(obj) {
  if (!obj) return '';
  try {
    if (typeof obj.decodeText === 'function') return obj.decodeText();
    if (typeof obj.asString === 'function') return obj.asString();
  } catch {
    // 忽略
  }
  return '';
}

function decodeName(obj) {
  const text = decodeText(obj);
  return text.startsWith('/') ? text.slice(1) : text;
}

function numberArrayFrom(obj, context) {
  const array = resolvePdfObject(obj, context);
  if (!(array instanceof PDF.PDFArray)) return [];
  return array
    .asArray()
    .map((item) => {
      const resolved = resolvePdfObject(item, context);
      return typeof resolved?.asNumber === 'function' ? resolved.asNumber() : NaN;
    })
    .filter((value) => Number.isFinite(value));
}

function pdfColorToHex(dict, context) {
  const colorArray = resolvePdfObject(dict.lookup(PDF.PDFName.of('C')), context);
  if (!(colorArray instanceof PDF.PDFArray)) return '#111111';
  const values = numberArrayFrom(colorArray, context);
  if (!values.length) return '#111111';
  let r;
  let g;
  let b;
  if (values.length === 1) {
    r = g = b = values[0];
  } else if (values.length >= 3) {
    r = values[0];
    g = values[1];
    b = values[2];
    if (values.length >= 4) {
      const k = values[3];
      r = 1 - Math.min(1, r + k);
      g = 1 - Math.min(1, g + k);
      b = 1 - Math.min(1, b + k);
    }
  } else {
    return '#111111';
  }
  const toHex = (value) => {
    const v = Math.max(0, Math.min(255, Math.round((Number(value) || 0) * 255)));
    return v.toString(16).padStart(2, '0');
  };
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

/** 读取 Ink 的透明度（/CA 或 /Resources/ExtGState 的 CA/ca）；读不到按 1 处理 */
function readInkAlpha(dict, context) {
  const direct = resolvePdfObject(dict.lookup(PDF.PDFName.of('CA')), context);
  const directNumber = typeof direct?.asNumber === 'function' ? direct.asNumber() : NaN;
  if (Number.isFinite(directNumber)) return Math.max(0.05, Math.min(1, directNumber));
  const ca = resolvePdfObject(dict.lookup(PDF.PDFName.of('ca')), context);
  const caNumber = typeof ca?.asNumber === 'function' ? ca.asNumber() : NaN;
  if (Number.isFinite(caNumber)) return Math.max(0.05, Math.min(1, caNumber));
  const resources = resolvePdfObject(dict.lookup(PDF.PDFName.of('Resources')), context);
  if (!(resources instanceof PDF.PDFDict)) return 1;
  const ext = resolvePdfObject(resources.lookup(PDF.PDFName.of('ExtGState')), context);
  if (!(ext instanceof PDF.PDFDict)) return 1;
  for (const key of ext.keys()) {
    const gs = resolvePdfObject(ext.get(key), context);
    if (!(gs instanceof PDF.PDFDict)) continue;
    for (const field of ['CA', 'ca']) {
      const value = resolvePdfObject(gs.lookup(PDF.PDFName.of(field)), context);
      const number = typeof value?.asNumber === 'function' ? value.asNumber() : NaN;
      if (Number.isFinite(number)) return Math.max(0.05, Math.min(1, number));
    }
  }
  return 1;
}

/** 读取页面 PieceInfo/MyPdfAnnotApp/Private/AnnotationLayers: NM -> pen/below/above */
function readAnnotationLayers(page, context, lib) {
  const { PDFName, PDFArray, PDFDict, PDFRef } = lib;
  const pieceInfoRaw = page.node.get(PDFName.of('PieceInfo'));
  const pieceInfo = pieceInfoRaw instanceof PDFRef ? context.lookup(pieceInfoRaw) : pieceInfoRaw;
  if (!(pieceInfo instanceof PDFDict)) return null;
  const app = resolvePdfObject(pieceInfo.lookup(PDFName.of(APP_NAME)), context);
  if (!(app instanceof PDFDict)) return null;
  const priv = resolvePdfObject(app.lookup(PDFName.of('Private')), context);
  if (!(priv instanceof PDFDict)) return null;
  const layersRaw = resolvePdfObject(priv.lookup(PDFName.of('AnnotationLayers')), context);
  if (!(layersRaw instanceof PDFArray)) return null;
  const map = new Map();
  for (const entry of layersRaw.asArray()) {
    const pair = resolvePdfObject(entry, context);
    if (!(pair instanceof PDFArray)) continue;
    const values = pair.asArray();
    if (values.length < 2) continue;
    const nm = decodeText(resolvePdfObject(values[0], context));
    const order = decodeName(resolvePdfObject(values[1], context));
    if (nm) map.set(nm, order);
  }
  return map.size ? map : null;
}

/** 把一条 PDF Ink 批注解析成内部笔画数组（一个子路径一条笔画） */
function parseImportedInk({ lib, context, dict, pageIndex, nm, subtype, layerMap = null }) {
  const { PDFName, PDFArray, PDFDict } = lib;
  const inkListRaw = resolvePdfObject(dict.lookup(PDFName.of('InkList')), context);
  if (!(inkListRaw instanceof PDFArray)) return [];
  const subpaths = inkListRaw.asArray();
  const widthPtRaw = resolvePdfObject(dict.lookup(PDFName.of('BS')), context);
  let widthPt = 1;
  let dashNumbers = [];
  if (widthPtRaw instanceof PDFDict) {
    const w = resolvePdfObject(widthPtRaw.lookup(PDFName.of('W')), context);
    if (typeof w?.asNumber === 'function' && Number.isFinite(w.asNumber())) widthPt = w.asNumber();
    dashNumbers = numberArrayFrom(widthPtRaw.lookup(PDFName.of('D')), context);
  }
  const intent = decodeName(dict.lookup(PDFName.of('Intent')));
  const alpha = readInkAlpha(dict, context);
  const transparent = alpha < 0.99;
  // 外部荧光笔通常没有 /Intent /InkHighlight，只能靠透明度识别；
  // 很细的透明笔仍按普通笔处理（保留透明度），避免把钢笔误判成荧光笔。
  const tool = intent === 'InkHighlight' || (transparent && widthPt >= 3) ? 'highlighter' : 'pen';
  const color = pdfColorToHex(dict, context);
  const widthCss = Math.max(1, Math.min(50, widthPt * CSS_UNITS));
  const style = dashNumbers.length === 2 ? 'dashed' : dashNumbers.length >= 3 ? 'dashdot' : 'solid';
  const opacity = transparent ? alpha : tool === 'highlighter' ? 0.4 : 1;
  const layerFromPiece = layerMap?.get(nm) || null;
  const baseId = nm && nm.startsWith(ANNOTATION_ID_PREFIX) ? nm : `ext-${pageIndex}-${nm || 'ink'}`;
  const strokes = [];
  for (let s = 0; s < subpaths.length; s++) {
    const path = resolvePdfObject(subpaths[s], context);
    if (!(path instanceof PDFArray)) continue;
    const numbers = numberArrayFrom(path, context);
    if (numbers.length < 2) continue;
    const points = [];
    for (let i = 0; i + 1 < numbers.length; i += 2) {
      points.push({ x: numbers[i], y: numbers[i + 1] });
    }
    if (!points.length) continue;
    strokes.push({
      id: `${baseId}#${s}`,
      tool,
      style,
      mode: 'free',
      isArrow: false,
      points,
      color,
      width: widthCss,
      opacity,
      // 我们自己导出的文件从 PieceInfo 还原上下层；外部批注默认压在普通笔迹下方
      layerOrder: tool === 'highlighter' ? (layerFromPiece === 'above' ? 'above' : 'below') : 'pen',
    });
  }
  return strokes;
}

/**
 * 从 Stamp 批注的 /MyPdfAnnotApp 字典还原 ImageAnnotation。
 * 返回 null 表示不是本应用写入的图片批注（调用方应保留原批注，不能误删）。
 */
function parseImportedImage({ lib, context, dict, pageIndex, nm }) {
  const { PDFName, PDFDict } = lib;
  const metadataRaw = resolvePdfObject(dict.lookup(PDFName.of(IMAGE_ANNOTATION_KEY)), context);
  if (!(metadataRaw instanceof PDFDict)) return null;
  const readText = (key) =>
    decodeText(resolvePdfObject(metadataRaw.lookup(PDFName.of(key)), context));
  const readNumber = (key) => {
    const value = resolvePdfObject(metadataRaw.lookup(PDFName.of(key)), context);
    return typeof value?.asNumber === 'function' ? value.asNumber() : NaN;
  };
  // /Type 在 PDF 里是 Name（asString 会带前导斜杠），兼容两种读取结果。
  const metadataType = readText('Type');
  if (metadataType !== 'ImageAnnotation' && metadataType !== '/ImageAnnotation') return null;
  const rect = numberArrayFrom(metadataRaw.lookup(PDFName.of('ImageRect')), context);
  if (rect.length < 4) return null;
  // 大段 base64 不能用 pdf-lib 的 PDFString.decodeText()（内部展开参数会爆栈），
  // 它本身是 ASCII，直接 asString() 即可。
  const imageDataRaw = resolvePdfObject(metadataRaw.lookup(PDFName.of('ImageData')), context);
  let base64 = '';
  try {
    base64 =
      typeof imageDataRaw?.asString === 'function'
        ? imageDataRaw.asString()
        : decodeText(imageDataRaw);
  } catch {
    base64 = '';
  }
  const mimeType = readText('MimeType');
  if (!base64 || !mimeType) return null;
  let meta = {};
  try {
    meta = JSON.parse(readText('Meta') || '{}');
  } catch {
    meta = {};
  }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) meta = {};
  const rotation = Number.isFinite(readNumber('Rotation')) ? readNumber('Rotation') : 0;
  const opacityValue = readNumber('Opacity');
  const opacity = Number.isFinite(opacityValue) ? clamp(opacityValue, 0, 1) : 1;
  const zIndexValue = readNumber('ZIndex');
  return {
    id: readText('Id') || nm || `${IMAGE_ANNOTATION_ID_PREFIX}${createUuid()}`,
    type: 'image',
    pageIndex,
    sourceType: readText('SourceType') || 'uploaded-image',
    imageData: { base64, mimeType },
    rect: { x: rect[0], y: rect[1], width: rect[2], height: rect[3] },
    rotation,
    opacity,
    zIndex: Number.isFinite(zIndexValue) ? Math.trunc(zIndexValue) : 0,
    flipX: readNumber('FlipX') > 0.5,
    flipY: readNumber('FlipY') > 0.5,
    altText: readText('AltText') || '',
    description: readText('Description') || '',
    meta: { ...meta, mimeType: meta.mimeType || mimeType },
  };
}
/* ---------------- 几何 / 样式辅助 ---------------- */

function createUuid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `u-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function createStamp() {
  return { uuid: createUuid(), now: new Date() };
}

function formatPdfDate(date) {
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const abs = Math.abs(offset);
  return `D:${date.getFullYear()}${PDF_DATE_PAD(date.getMonth() + 1)}${PDF_DATE_PAD(date.getDate())}${PDF_DATE_PAD(
    date.getHours()
  )}${PDF_DATE_PAD(date.getMinutes())}${PDF_DATE_PAD(date.getSeconds())}${sign}${PDF_DATE_PAD(
    Math.floor(abs / 60)
  )}'${PDF_DATE_PAD(abs % 60)}'`;
}

/** 把零长度/极短路径扩成极短线段；配合圆头 cap 画成稳定的圆点 */
function ensureNonDegeneratePath(points, widthPt) {
  let length = 0;
  for (let i = 1; i < points.length; i++) {
    length += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
    if (length >= 0.02) return points;
  }
  const point = points[0] || { x: 0, y: 0 };
  const epsilon = Math.max(0.01, widthPt * 0.01);
  return [
    { x: point.x, y: point.y },
    { x: point.x + epsilon, y: point.y },
  ];
}

/** 应用内叠放层级：荧光笔(下方)=0 < 普通笔迹=1 < 荧光笔(上方)=2；同组按原始绘制顺序 */
function strokeLayerRank(stroke) {
  if (stroke?.tool !== 'highlighter') return 1;
  return stroke.layerOrder === 'above' ? 2 : 0;
}

function orderStrokesForWrite(strokes) {
  return strokes
    .map((stroke, index) => ({ stroke, index, rank: strokeLayerRank(stroke) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((item) => item.stroke);
}

/** 图片批注按 zIndex 升序写入；同层保持应用内数组顺序（后写覆盖先写）。 */
function orderImagesForWrite(images) {
  return images
    .map((image, index) => ({ image, index, zIndex: Number(image?.zIndex) || 0 }))
    .sort((a, b) => a.zIndex - b.zIndex || a.index - b.index)
    .map((item) => item.image);
}

/**
 * 统一层级排序：笔迹、荧光笔、图片全部按 zIndex 升序写入同一组 Annots。
 * 相同 zIndex（极少见）时按“笔迹在前、图片在后”的稳定顺序处理，与应用内
 * “图片 z=2j+1、笔迹带 z=2k”的渲染规则一致。后写入的注释覆盖先写入的。
 */
function orderAnnotationsForWrite(strokes, images) {
  return [
    ...strokes.map((stroke, index) => ({
      kind: 'stroke',
      value: stroke,
      index,
      typeOrder: 0,
      zIndex: Number.isFinite(Number(stroke?.zIndex)) ? Number(stroke.zIndex) : 0,
    })),
    ...images.map((image, index) => ({
      kind: 'image',
      value: image,
      index,
      typeOrder: 1,
      zIndex: Number.isFinite(Number(image?.zIndex)) ? Number(image.zIndex) : 0,
    })),
  ].sort((a, b) => a.zIndex - b.zIndex || a.typeOrder - b.typeOrder || a.index - b.index);
}

function normalizeImageRotationDegrees(value) {
  let angle = Number(value) || 0;
  angle %= 360;
  if (angle > 180) angle -= 360;
  if (angle <= -180) angle += 360;
  return angle;
}

function base64ToBytes(base64) {
  const text = String(base64 || '');
  if (!text) return new Uint8Array();
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * pdf-lib 写入图片批注：embedPng / embedJpg 后生成 Appearance Form XObject，
 * 以 Stamp 批注保存完整可编辑元数据（图片 base64、rect、rotation、opacity、zIndex、altText、meta）。
 *
 * 为什么用 Stamp + Appearance 而不直接把 page.drawImage 烘进页面内容：
 *   - 直接烘进页面后无法在下次进入批注模式时“移除图片再编辑”；
 *   - Appearance 中同样是 pdf-lib 图片 XObject + 旋转/透明度矩阵，视觉效果与 drawImage 等价；
 *   - Stamp 可被常规阅读器显示，同时能被本应用无损提取回 ImageAnnotation。
 */
async function addImageAnnotation({
  pdfDoc,
  context,
  page,
  image,
  pageIndex,
  stamp,
  stats,
}) {
  const { PDFName, PDFNumber, PDFString } = PDF;
  const rect = image?.rect;
  if (
    !rect ||
    !Number.isFinite(Number(rect.x)) ||
    !Number.isFinite(Number(rect.y)) ||
    !(Number(rect.width) > 0) ||
    !(Number(rect.height) > 0)
  ) {
    return false;
  }
  let imageData = image.imageData;
  if (typeof imageData === 'string') {
    const match = /^data:([^;,]+)?;base64,([\s\S]*)$/i.exec(imageData);
    if (match) imageData = { mimeType: match[1] || '', base64: match[2] };
  }
  const mimeType = String(imageData?.mimeType || '').trim().toLowerCase() === 'image/jpg'
    ? 'image/jpeg'
    : String(imageData?.mimeType || '').trim().toLowerCase();
  const base64 = String(imageData?.base64 || '');
  if (!base64) return false;
  let bytes;
  try {
    bytes = base64ToBytes(base64);
  } catch (error) {
    throw new Error(`图片 ${image.id || ''} 的 base64 数据无效`);
  }
  if (!bytes.length) return false;
  let embedded;
  if (mimeType === 'image/png') embedded = await pdfDoc.embedPng(bytes);
  else if (mimeType === 'image/jpeg') embedded = await pdfDoc.embedJpg(bytes);
  else throw new Error(`图片 ${image.id || ''} 的格式 ${mimeType || '(未知)'} 不能直接嵌入 PDF，请先转为 PNG/JPEG`);

  const x = Number(rect.x);
  const y = Number(rect.y);
  const width = Number(rect.width);
  const height = Number(rect.height);
  const rotation = normalizeImageRotationDegrees(image.rotation);
  const opacity = clamp(Number.isFinite(Number(image.opacity)) ? Number(image.opacity) : 1, 0, 1);
  const flipX = !!image.flipX;
  const flipY = !!image.flipY;
  const angle = (rotation * Math.PI) / 180;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  // 视觉顺时针 rotation 在 PDF user space（y 向上）里对应 -rotation；
  // 外观流局部坐标以 /Rect 左下角为原点，因此中心在 (ax, ay)。
  const ax = (Math.abs(cos) * width + Math.abs(sin) * height) / 2;
  const ay = (Math.abs(sin) * width + Math.abs(cos) * height) / 2;
  const cx = x + width / 2;
  const cy = y + height / 2;
  let extGStateRef = null;
  if (opacity < 0.999) {
    const extGState = context.obj({
      Type: PDFName.of('ExtGState'),
      ca: PDFNumber.of(round3(opacity)),
      CA: PDFNumber.of(round3(opacity)),
    });
    extGStateRef = context.register(extGState);
  }
  const lines = ['q'];
  if (extGStateRef) lines.push('/GS0 gs');
  lines.push(`1 0 0 1 ${fmt(ax)} ${fmt(ay)} cm`);
  lines.push(`${fmt(cos)} ${fmt(-sin)} ${fmt(sin)} ${fmt(cos)} 0 0 cm`);
  const sx = (flipX ? -1 : 1) * width;
  const sy = (flipY ? -1 : 1) * height;
  const ex = flipX ? width / 2 : -width / 2;
  const ey = flipY ? height / 2 : -height / 2;
  lines.push(`${fmt(sx)} 0 0 ${fmt(sy)} ${fmt(ex)} ${fmt(ey)} cm`);
  lines.push('/Im0 Do', 'Q');
  const resources = { XObject: { Im0: embedded.ref } };
  if (extGStateRef) resources.ExtGState = { GS0: extGStateRef };
  const formStream = context.stream(lines.join('\n'), {
    Type: 'XObject',
    Subtype: 'Form',
    FormType: 1,
    BBox: [0, 0, round3(ax * 2), round3(ay * 2)],
    Resources: resources,
  });
  const appearanceRef = context.register(formStream);
  const nm = String(image.id || `${IMAGE_ANNOTATION_ID_PREFIX}${createUuid()}`);
  const annotationRefNumber = nm.startsWith(IMAGE_ANNOTATION_ID_PREFIX)
    ? nm
    : `${IMAGE_ANNOTATION_ID_PREFIX}${nm}`;
  const altText = image.altText || '';
  const metaJson = JSON.stringify(image.meta || {});
  const annotation = context.obj({});
  annotation.set(PDFName.of('Type'), PDFName.of('Annot'));
  annotation.set(PDFName.of('Subtype'), PDFName.of('Stamp'));
  annotation.set(PDFName.of('Rect'), context.obj([cx - ax, cy - ay, cx + ax, cy + ay]));
  annotation.set(PDFName.of('P'), page.ref);
  annotation.set(PDFName.of('F'), PDFNumber.of(4));
  annotation.set(PDFName.of('NM'), PDFString.of(annotationRefNumber));
  annotation.set(PDFName.of('M'), PDFString.of(formatPdfDate(stamp.now)));
  annotation.set(PDFName.of('Name'), PDFName.of('Image'));
  annotation.set(PDFName.of('Contents'), pdfText(altText));
  annotation.set(PDFName.of('CA'), PDFNumber.of(round3(opacity)));
  annotation.set(PDFName.of('AP'), context.obj({ N: appearanceRef }));

  const metadata = context.obj({});
  metadata.set(PDFName.of('Type'), PDFName.of('ImageAnnotation'));
  metadata.set(PDFName.of('SchemaVersion'), PDFNumber.of(1));
  metadata.set(PDFName.of('Id'), pdfText(annotationRefNumber));
  metadata.set(PDFName.of('SourceType'), pdfText(image.sourceType || 'uploaded-image'));
  metadata.set(PDFName.of('ImageRect'), context.obj([x, y, width, height]));
  metadata.set(PDFName.of('Rotation'), PDFNumber.of(round3(rotation)));
  metadata.set(PDFName.of('Opacity'), PDFNumber.of(round3(opacity)));
  metadata.set(PDFName.of('ZIndex'), PDFNumber.of(Math.trunc(Number(image.zIndex) || 0)));
  metadata.set(PDFName.of('FlipX'), PDFNumber.of(flipX ? 1 : 0));
  metadata.set(PDFName.of('FlipY'), PDFNumber.of(flipY ? 1 : 0));
  metadata.set(PDFName.of('AltText'), pdfText(altText));
  metadata.set(PDFName.of('Description'), pdfText(image.description || ''));
  metadata.set(PDFName.of('MimeType'), PDFString.of(mimeType));
  metadata.set(PDFName.of('ImageData'), PDFString.of(base64));
  metadata.set(PDFName.of('Meta'), pdfText(metaJson));
  annotation.set(PDFName.of(IMAGE_ANNOTATION_KEY), metadata);
  page.node.addAnnot(context.register(annotation));
  return true;
}
/** 文本写入：ASCII 用普通字符串，非 ASCII（如中文文件名）用 UTF-16BE 的 PDFHexString */
function pdfText(value) {
  const text = String(value ?? '');
  if (/^[\x20-\x7E]*$/.test(text)) return PDF.PDFString.of(text);
  return PDF.PDFHexString.fromText(text);
}
function getPageRotation(page) {
  try {
    const rotation = page.getRotation();
    const angle = Number(rotation?.angle) || 0;
    return ((angle % 360) + 360) % 360;
  } catch {
    return 0;
  }
}

/**
 * 坐标空间入口（恒等映射）。
 * 输入 points 是 PDF user space；输出 InkList 坐标也在 user space。
 * 页面 /Rotate 的旋转由阅读器在显示时对整页（含注释）统一施加，这里不能再转。
 */
function normalizePointsForPage(points) {
  return points;
}

function colorToRgb(color) {
  const fallback = [0.07, 0.07, 0.07];
  if (typeof color !== 'string') return fallback;
  let hex = color.trim();
  if (hex.startsWith('#')) hex = hex.slice(1);
  if (hex.length === 3) hex = hex.split('').map((c) => c + c).join('');
  if (!/^[0-9a-fA-F]{6}$/.test(hex)) return fallback;
  return [
    parseInt(hex.slice(0, 2), 16) / 255,
    parseInt(hex.slice(2, 4), 16) / 255,
    parseInt(hex.slice(4, 6), 16) / 255,
  ];
}

function dashPatternOf(stroke, widthPt) {
  if (stroke.style === 'dashed') return [3 * widthPt, 2.6 * widthPt];
  if (stroke.style === 'dashdot') {
    return [4 * widthPt, 2.2 * widthPt, 1 * widthPt, 2.2 * widthPt];
  }
  return null;
}

function arrowPathOf(points, widthPt) {
  if (!Array.isArray(points) || points.length < 2) return [];
  const tip = points[points.length - 1];
  // 与画布渲染保持一致：大小 = max(宽度*3, 4 CSS px) 换算成 pt；不超过方向弦长 80%
  const desiredPt = Math.max(widthPt * 3, 4 / CSS_UNITS);
  const lookback = desiredPt / 0.8;
  let base = null;
  for (let i = points.length - 2; i >= 0; i--) {
    const candidate = points[i];
    if (Math.hypot(tip.x - candidate.x, tip.y - candidate.y) >= lookback) {
      base = candidate;
      break;
    }
  }
  if (!base) {
    const candidate = points[0];
    if (Math.hypot(tip.x - candidate.x, tip.y - candidate.y) > 0.5) base = candidate;
  }
  if (!base) return [];
  const dx = tip.x - base.x;
  const dy = tip.y - base.y;
  const length = Math.hypot(dx, dy);
  if (length <= 0.5) return [];
  const angle = Math.atan2(dy, dx) + Math.PI;
  const size = Math.min(desiredPt, length * 0.8);
  const spread = Math.PI / 6;
  const p1 = {
    x: tip.x + Math.cos(angle - spread) * size,
    y: tip.y + Math.sin(angle - spread) * size,
  };
  const p2 = {
    x: tip.x + Math.cos(angle + spread) * size,
    y: tip.y + Math.sin(angle + spread) * size,
  };
  return [
    [
      { x: tip.x, y: tip.y },
      p1,
    ],
    [
      { x: tip.x, y: tip.y },
      p2,
    ],
  ];
}

/** 计算所有子路径（主路径 + 箭头两撇）的 PDF 包围盒 */
function computeAnnotationBounds(paths, pad) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const path of paths) {
    for (const point of path) {
      if (point.x < minX) minX = point.x;
      if (point.y < minY) minY = point.y;
      if (point.x > maxX) maxX = point.x;
      if (point.y > maxY) maxY = point.y;
    }
  }
  return {
    minX: minX - pad,
    minY: minY - pad,
    maxX: maxX + pad,
    maxY: maxY + pad,
  };
}

/* ---------------- Ink 注释字典 + Appearance ---------------- */

function addInkAnnotation({ pdfDoc, context, page, stroke, pageIndex, pageRotation, stamp, stats }) {
  const { PDFName, PDFNumber, PDFString } = PDF;

  const rawPoints = Array.isArray(stroke?.points) ? stroke.points : [];
  let points = normalizePointsForPage(
    rawPoints
      .filter((p) => Number.isFinite(p?.x) && Number.isFinite(p?.y))
      .map((p) => ({ x: p.x, y: p.y }))
  );
  if (!points.length) return false;

  const widthCss = Number(stroke.width) > 0 ? Number(stroke.width) : 2;
  // 下限与前端一致地放松：0.4 CSS px 的极细笔也要写进去（内部笔画下限再小一点，避免被截断）
  const widthPt = Math.max(0.1, widthCss / CSS_UNITS);
  const sourcePointCount = points.length;
  const isHighlighter = stroke.tool === 'highlighter';
  const isArrow = !!stroke.isArrow && sourcePointCount >= 2;
  // 单点/退化路径：PDF 里零长度或极短子路径有些阅读器（包括 PDF.js 的 canvas 渲染）
  // 会直接跳过，导致“退出批注后偶发少几笔/少几个点”。这里统一扩成一个极短线段，
  // 配合 1J 圆头在视觉上仍然是一个圆点，同时能被所有阅读器稳定画出来。
  const paths = [ensureNonDegeneratePath(points, widthPt)];
  if (isArrow) paths.push(...arrowPathOf(points, widthPt));
  if (isArrow) stats.arrowCount += 1;
  if (isHighlighter) stats.highlighterCount += 1;

  const arrowPadPt = isArrow ? Math.max(widthPt * 3, 4 / CSS_UNITS) : 0;
  const pad = widthPt / 2 + arrowPadPt + 1;
  const bounds = computeAnnotationBounds(paths, pad);
  const rect = [bounds.minX, bounds.minY, bounds.maxX, bounds.maxY];

  const annotation = context.obj({});
  annotation.set(PDFName.of('Type'), PDFName.of('Annot'));
  annotation.set(PDFName.of('Subtype'), PDFName.of('Ink'));
  annotation.set(PDFName.of('Rect'), context.obj(rect));
  annotation.set(PDFName.of('P'), page.ref);
  annotation.set(PDFName.of('F'), PDFNumber.of(4)); // Print
  // /NM 指纹：每条注释一个全局唯一 id（不能共用一条）
  const annotationNm = `${ANNOTATION_ID_PREFIX}${createUuid()}`;
  stroke.__writtenNm = annotationNm;
  annotation.set(PDFName.of('NM'), PDFString.of(annotationNm));
  annotation.set(PDFName.of('M'), PDFString.of(formatPdfDate(stamp.now)));
  annotation.set(PDFName.of('C'), context.obj(colorToRgb(stroke.color)));

  // /InkList：二维数组（每条子路径一个数组）
  const inkList = context.obj([]);
  for (const path of paths) {
    const coordinates = context.obj([]);
    for (const point of path) {
      coordinates.push(PDFNumber.of(round3(point.x)));
      coordinates.push(PDFNumber.of(round3(point.y)));
    }
    inkList.push(coordinates);
  }
  annotation.set(PDFName.of('InkList'), inkList);

  // /BS：线宽 + 虚线
  const borderStyle = context.obj({ W: PDFNumber.of(round3(widthPt)), S: PDFName.of('S') });
  const dash = dashPatternOf(stroke, widthPt);
  if (dash) {
    borderStyle.set(
      PDFName.of('D'),
      context.obj(dash.map((value) => PDFNumber.of(round3(value))))
    );
  }
  annotation.set(PDFName.of('BS'), borderStyle);

  // 荧光笔：/Intent /InkHighlight + 手动注册 ExtGState（BM=Multiply, ca=CA=opacity）
  // 普通笔迹默认不透明；批量调整透明度后再用普通混合模式的 ExtGState 保留 ca/CA。
  let extGStateRef = null;
  let opacity = isHighlighter
    ? clamp(Number(stroke.opacity) || 0.4, 0.05, 1)
    : clamp(Number(stroke.opacity) || 1, 0.05, 1);
  if (isHighlighter) {
    annotation.set(PDFName.of('Intent'), PDFName.of('InkHighlight'));
    const extGState = context.obj({
      Type: PDFName.of('ExtGState'),
      BM: PDFName.of('Multiply'),
      ca: PDFNumber.of(opacity),
      CA: PDFNumber.of(opacity),
    });
    // 这里必须是 Ref：字典里引用同一个 Ref，Appearance 里也引用它
    extGStateRef = context.register(extGState);
    annotation.set(
      PDFName.of('Resources'),
      context.obj({ ExtGState: context.obj({ GA: extGStateRef }) })
    );
  } else if (opacity < 0.999) {
    const extGState = context.obj({
      Type: PDFName.of('ExtGState'),
      ca: PDFNumber.of(opacity),
      CA: PDFNumber.of(opacity),
    });
    extGStateRef = context.register(extGState);
    annotation.set(
      PDFName.of('Resources'),
      context.obj({ ExtGState: context.obj({ GA: extGStateRef }) })
    );
  }

  const appearanceRef = createAppearanceStream({
    context,
    stroke,
    paths,
    bounds,
    widthPt,
    dash,
    isHighlighter,
    opacity,
    extGStateRef,
  });
  if (appearanceRef) {
    annotation.set(PDFName.of('AP'), context.obj({ N: appearanceRef }));
  }

  const annotationRef = context.register(annotation);
  page.node.addAnnot(annotationRef);
  return true;
}

function createAppearanceStream({ context, stroke, paths, bounds, widthPt, dash, isHighlighter, opacity, extGStateRef }) {
  const { PDFName } = PDF;
  const width = Math.max(0.01, bounds.maxX - bounds.minX);
  const height = Math.max(0.01, bounds.maxY - bounds.minY);
  const [r, g, b] = colorToRgb(stroke.color);

  const lines = ['q', `1 0 0 1 ${fmt(-bounds.minX)} ${fmt(-bounds.minY)} cm`];
  if (extGStateRef) lines.push('/GA gs'); // ExtGState：Multiply + 半透明
  lines.push(`${fmt(r)} ${fmt(g)} ${fmt(b)} RG`);
  lines.push(`${fmt(widthPt)} w`);
  lines.push('1 J', '1 j');

  const main = paths[0];
  if (dash) lines.push(`[${dash.map((v) => fmt(v)).join(' ')}] 0 d`);
  else lines.push('[] 0 d');
  emitPath(lines, main, stroke.mode === 'line');
  lines.push('S');

  // 箭头两撇：独立子路径，始终实线
  if (paths.length > 1) {
    lines.push('[] 0 d');
    for (let i = 1; i < paths.length; i++) {
      linePath(lines, paths[i]);
      lines.push('S');
    }
  }
  lines.push('Q');

  const content = lines.join('\n');
  const dict = {
    Type: 'XObject',
    Subtype: 'Form',
    FormType: 1,
    BBox: [0, 0, round3(width), round3(height)],
    Resources: extGStateRef ? { ExtGState: { GA: extGStateRef } } : {},
  };
  const stream = context.stream(content, dict);
  return context.register(stream);
}

/** 主路径：自由笔画做“1-2-1 轻量平滑 + 中点二次曲线转三次”，直线模式直接折线 */
function emitPath(lines, points, straight) {
  if (points.length === 1) {
    // 单点：用零长度线段 + round cap 画一个圆点
    lines.push(`${fmt(points[0].x)} ${fmt(points[0].y)} m`);
    lines.push(`${fmt(points[0].x)} ${fmt(points[0].y)} l`);
    return;
  }
  if (straight) {
    linePath(lines, points);
    return;
  }
  const smooth = smoothPoints(points);
  lines.push(`${fmt(smooth[0].x)} ${fmt(smooth[0].y)} m`);
  for (let i = 1; i < smooth.length - 1; i++) {
    const prev = smooth[i - 1];
    const control = smooth[i];
    const next = smooth[i + 1];
    const mid = { x: (control.x + next.x) / 2, y: (control.y + next.y) / 2 };
    // 二次贝塞尔 Q(prev, control, mid) 转三次：
    // cp1 = prev + 2/3*(control-prev)，cp2 = mid + 2/3*(control-mid)
    const c1 = {
      x: prev.x + (2 / 3) * (control.x - prev.x),
      y: prev.y + (2 / 3) * (control.y - prev.y),
    };
    const c2 = {
      x: mid.x + (2 / 3) * (control.x - mid.x),
      y: mid.y + (2 / 3) * (control.y - mid.y),
    };
    lines.push(`${fmt(c1.x)} ${fmt(c1.y)} ${fmt(c2.x)} ${fmt(c2.y)} ${fmt(mid.x)} ${fmt(mid.y)} c`);
  }
  const last = smooth[smooth.length - 1];
  lines.push(`${fmt(last.x)} ${fmt(last.y)} l`);
}

function smoothPoints(points) {
  const result = new Array(points.length);
  result[0] = points[0];
  result[points.length - 1] = points[points.length - 1];
  for (let i = 1; i < points.length - 1; i++) {
    const prev = points[i - 1];
    const cur = points[i];
    const next = points[i + 1];
    result[i] = {
      x: (prev.x + cur.x * 2 + next.x) / 4,
      y: (prev.y + cur.y * 2 + next.y) / 4,
    };
  }
  return result;
}

function linePath(lines, points) {
  lines.push(`${fmt(points[0].x)} ${fmt(points[0].y)} m`);
  for (let i = 1; i < points.length; i++) {
    lines.push(`${fmt(points[i].x)} ${fmt(points[i].y)} l`);
  }
}

/* ---------------- PieceInfo 指纹 ---------------- */

function writePieceInfo({ context, page, pageIndex, pageRotation, annotationCount, annotationLayers = [], appMeta, stats, PDFName, PDFString, PDFNumber, PDFDict, PDFRef }) {
  const pieceInfoKey = PDFName.of('PieceInfo');
  let pieceInfo = page.node.get(pieceInfoKey);
  if (pieceInfo instanceof PDFRef) pieceInfo = context.lookup(pieceInfo);
  if (!(pieceInfo instanceof PDFDict)) {
    pieceInfo = context.obj({});
    page.node.set(pieceInfoKey, pieceInfo);
  }

  const privateDict = context.obj({});
  privateDict.set(PDFName.of('SchemaVersion'), PDFNumber.of(appMeta.schemaVersion));
  privateDict.set(PDFName.of('CreatedBy'), PDFString.of(appMeta.createdBy));
  privateDict.set(PDFName.of('SavedAt'), PDFString.of(appMeta.stamp.now.toISOString()));
  privateDict.set(PDFName.of('FileName'), pdfText(appMeta.fileName || ''));
  privateDict.set(PDFName.of('PageNumber'), PDFNumber.of(pageIndex + 1));
  privateDict.set(PDFName.of('PageRotation'), PDFNumber.of(pageRotation));
  privateDict.set(PDFName.of('AnnotationCount'), PDFNumber.of(annotationCount));
  // 阶段八：批注层级表（NM → pen/below/above），导入自己的文件时还原荧光笔上下层
  if (annotationLayers.length) {
    const layersArray = context.obj([]);
    for (const item of annotationLayers) {
      layersArray.push(context.obj([pdfText(item.nm), PDFName.of(item.layerOrder || 'pen')]));
    }
    privateDict.set(PDFName.of('AnnotationLayers'), layersArray);
  }
  privateDict.set(PDFName.of('Stamp'), PDFString.of(appMeta.stamp.uuid));

  const appDict = context.obj({});
  appDict.set(PDFName.of('LastModified'), PDFString.of(formatPdfDate(appMeta.stamp.now)));
  appDict.set(PDFName.of('Private'), privateDict);
  pieceInfo.set(PDFName.of(appMeta.appName), appDict);
  stats.fingerprints += 1;
}

/* ---------------- 小工具 ---------------- */

function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(value, min), max);
}

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

function fmt(value) {
  if (!Number.isFinite(value)) return '0';
  const rounded = Math.round(value * 1000) / 1000;
  return String(rounded);
}
