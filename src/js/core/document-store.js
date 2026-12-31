/**
 * document-store.js —— 原文件字节的全局「种子」。
 *
 * 【为什么必须克隆一份】
 * PDF.js 6.x 的 `getDocument({ data })` 会把 data 的 ArrayBuffer 通过
 * `postMessage(..., [data.buffer])` **转移（Transfer）** 给 worker。
 * 转移之后主线程里的原 buffer 会变成空壳（byteLength === 0）。
 * 阶段四需要用 pdf-lib 在原文件上写入批注再导出，因此必须在交给 PDF.js **之前**
 * 用 `buffer.slice(0)` 克隆一份真正的副本保存下来，否则保存出来的 PDF 是空的。
 *
 * 约定：
 *   - `set()` 接收的必须是调用方自己持有的副本，绝不能是被 transfer 过的 buffer；
 *   - `bytes` 只读，需要给第三方库（pdf-lib）用时调用 `snapshot()` 再取一份拷贝，
 *     避免库内部篡改我们这份唯一的数据源。
 */

export class DocumentStore {
  /** @type {Uint8Array|null} */
  #bytes = null;
  #name = '';
  #listeners = new Set();

  get bytes() {
    return this.#bytes;
  }

  get name() {
    return this.#name;
  }

  get byteLength() {
    return this.#bytes ? this.#bytes.byteLength : 0;
  }

  get hasSource() {
    return !!this.#bytes && this.#bytes.byteLength > 0;
  }

  /**
   * 保存原文件副本。
   * @param {ArrayBuffer|Uint8Array} bytes 原文件字节（调用方持有的克隆）
   * @param {string} name 文件名（保存导出时用）
   */
  set(bytes, name = '') {
    if (!bytes) throw new Error('DocumentStore.set 需要有效的字节数据');
    this.#bytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    this.#name = String(name || '');
    for (const listener of this.#listeners) {
      try {
        listener(this.#bytes, this.#name);
      } catch {
        // 订阅方出错不能影响数据保存
      }
    }
  }

  /** 取出种子的一份拷贝（给 pdf-lib 等第三方库用） */
  snapshot() {
    return this.#bytes ? this.#bytes.slice() : null;
  }

  /**
   * 只更新文件名（另存为后使用），不替换字节、不通知订阅者。
   * 这样不会触发 UI 的“新文档滚动复位”，但后续保存建议名会跟随新文件。
   */
  rename(name) {
    this.#name = String(name || '');
  }

  clear() {
    this.#bytes = null;
    this.#name = '';
    for (const listener of this.#listeners) {
      try {
        listener(null, '');
      } catch {
        // 忽略
      }
    }
  }

  /** @param {(bytes: Uint8Array|null, name: string) => void} listener */
  subscribe(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
}

/** 全局单例：整个应用只有一份原文件种子 */
export const documentStore = new DocumentStore();
