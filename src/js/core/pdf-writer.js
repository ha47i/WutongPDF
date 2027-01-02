/**
 * pdf-writer.js —— 主线程侧的 pdf-lib 写回客户端。
 *
 * 只做三件事：
 *   1. 懒创建 Worker（js/pdf-writer.worker.js，经典 Worker，内部 importScripts pdf-lib）；
 *   2. 把「种子 PDF 的克隆 ArrayBuffer + 纯数据批注数组」transfer 给 Worker，
 *      并转发 Worker 回传的详细进度给调用方（用于遮罩文案）；
 *   3. 把 Worker 回传的 ArrayBuffer 包成 Uint8Array 返回。
 *
 * 注意：主线程这边永远不解析 PDF；seedBytes 会被 `slice()` 一份再 transfer，
 * 保证 documentStore 里那份唯一底稿不会被 Worker 拿走。
 */

export class PdfWriterClient {
  #worker = null;
  #requestId = 0;
  #pending = new Map();
  #chain = Promise.resolve();

  /** 阶段八：在 Worker 中解析外部批注并生成干净底图 */
  importPdf({ seedBytes, onProgress = null }) {
    const job = () => this.#run({ seedBytes, annotations: [], meta: null, onProgress, transferSeed: true, kind: 'import' });
    const next = this.#chain.then(job, job);
    this.#chain = next.catch(() => undefined);
    return next;
  }

  /** 生成新 PDF（串行执行，避免多个大文档同时占内存） */
  build({ seedBytes, annotations, meta = null, pages = null, onProgress = null, transferSeed = false }) {
    const job = () => this.#run({ seedBytes, annotations, meta, pages, onProgress, transferSeed, kind: 'build' });
    const next = this.#chain.then(job, job);
    // 让链本身不被 rejection 卡住（错误仍会抛给当前调用者）
    this.#chain = next.catch(() => undefined);
    return next;
  }

  #run({ seedBytes, annotations, meta, pages = null, onProgress, transferSeed, kind = 'build' }) {
    return new Promise((resolve, reject) => {
      if (!seedBytes || !seedBytes.byteLength) {
        reject(new Error('缺少原始 PDF 数据'));
        return;
      }
      let worker;
      try {
        worker = this.#ensureWorker();
      } catch (error) {
        reject(error);
        return;
      }
      const requestId = ++this.#requestId;
      // transferSeed=true 表示调用方传入的是一份“只给本次写回用”的独立副本：
      // 直接转移它的 buffer，省掉一次整文件字节拷贝（大文档/低端设备更友好）。
      // 否则保守地再 slice 一份，保证调用方的数据不会被转移走。
      const canTransfer =
        transferSeed &&
        seedBytes.byteOffset === 0 &&
        seedBytes.byteLength === seedBytes.buffer.byteLength;
      const buffer = canTransfer ? seedBytes.buffer : seedBytes.slice().buffer;
      const payload = {
        type: kind,
        requestId,
        buffer,
        annotations,
        pages,
        meta: meta || {},
      };

      const cleanup = () => {
        this.#pending.delete(requestId);
      };

      this.#pending.set(requestId, {
        onProgress,
        resolve: (bytes, extra) => {
          cleanup();
          if (kind === 'import') resolve({ bytes, stats: extra?.stats ?? null, annotations: extra?.annotations ?? [] });
          else resolve(bytes);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
      });

      worker.postMessage(payload, [buffer]);
    });
  }

  #ensureWorker() {
    if (this.#worker) return this.#worker;
    const url = new URL('./pdf-writer.worker.js', import.meta.url);
    // 继承模块入口的缓存版本号，避免 Worker 继续加载旧脚本。
    url.search = new URL(import.meta.url).search;
    const worker = new Worker(url);
    worker.addEventListener('message', (event) => this.#onMessage(event));
    worker.addEventListener('error', (event) => {
      const message = event?.message || 'PDF 写入 Worker 运行失败';
      for (const pending of this.#pending.values()) pending.reject(new Error(message));
      this.#pending.clear();
      this.#disposeWorker();
    });
    this.#worker = worker;
    return worker;
  }

  #onMessage(event) {
    const data = event.data;
    if (!data) return;
    if (data.type === 'progress') {
      // 当前串行队列里最多一条请求
      for (const pending of this.#pending.values()) {
        try {
          pending.onProgress?.({
            phase: data.phase,
            percent: data.percent,
            detail: data.detail,
          });
        } catch {
          // 进度 UI 出错不影响写回
        }
      }
      return;
    }

    const requestId = data.requestId ?? this.#currentRequestId();
    const pending = this.#pending.get(requestId) || [...this.#pending.values()][0];
    if (!pending) return;

    if (data.type === 'done') {
      const bytes = new Uint8Array(data.bytes);
      pending.resolve(bytes, data.stats);
    } else if (data.type === 'import-done') {
      pending.resolve(new Uint8Array(data.bytes), {
        stats: data.stats,
        annotations: data.annotations,
      });
    } else if (data.type === 'error' || data.type === 'import-error') {
      pending.reject(new Error(data.message || 'PDF Worker 处理失败'));
    }
  }

  #currentRequestId() {
    let latest = 0;
    for (const id of this.#pending.keys()) latest = Math.max(latest, id);
    return latest;
  }

  #disposeWorker() {
    if (!this.#worker) return;
    try {
      this.#worker.terminate();
    } catch {
      // 忽略
    }
    this.#worker = null;
  }

  destroy() {
    this.#disposeWorker();
    for (const pending of this.#pending.values()) {
      pending.reject(new Error('PDF 写回已取消'));
    }
    this.#pending.clear();
  }
}

/** 便捷单例（整个应用只需要一个 Worker） */
export const pdfWriter = new PdfWriterClient();
