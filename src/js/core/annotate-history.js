/**
 * annotate-history.js —— 批注撤销/重做（命令模式，绝不深拷贝整个批注数组）。
 *
 * 每个命令只保存“这次改动涉及的对象引用 + 数组下标”：
 *   - AddStrokeCommand    新增一条笔画（重做时插回原下标）
 *   - AddStrokesCommand   批量新增（克隆等）并保持笔画顺序
 *   - EraseStrokesCommand 一次擦除动作删掉的所有笔画（含原下标，撤销时插回原位）
 *   - ModifyStrokesCommand 批量移动/缩放/旋转/改样式：只存 before/after 字段快照
 *
 * 命令本身不碰 Canvas，只调用 Annotator 暴露的原子操作：
 *   applyAddStroke / applyAddStrokes / applyRemoveStrokes / applyRestoreStrokes / applyStrokeSnapshots
 * 这些原子操作内部会做「局部重绘」或「增量绘制」，因此撤销/重做不会全量重绘。
 *
 * 命令栈有上限（默认 200 步），避免长时间使用后内存无限增长。
 */

const DEFAULT_LIMIT = 200;

export class AddStrokeCommand {
  /**
   * @param {{pageIndex:number, stroke:object, index?:number}} options
   *   index：笔画在页面数组中的插入下标（默认放到末尾；重做时沿用）
   */
  constructor({ pageIndex, stroke, index = null }) {
    this.pageIndex = pageIndex;
    this.stroke = stroke;
    this.index = index;
  }

  do(annotator) {
    annotator.applyAddStroke(this.pageIndex, this.stroke, this.index);
  }

  undo(annotator) {
    annotator.applyRemoveStrokes(this.pageIndex, [this.stroke.id]);
  }
}

export class EraseStrokesCommand {
  /**
   * @param {{pageIndex:number, entries:Array<{stroke:object, index:number}>}} options
   *   entries：被删除的笔画 + 它们在数组里的原始下标（按删除时的实时下标记录）
   */
  constructor({ pageIndex, entries }) {
    this.pageIndex = pageIndex;
    this.entries = entries;
  }

  do(annotator) {
    annotator.applyRemoveStrokes(
      this.pageIndex,
      this.entries.map((entry) => entry.stroke.id)
    );
  }

  undo(annotator) {
    annotator.applyRestoreStrokes(this.pageIndex, this.entries);
  }
}

/** 批量新增（按传入顺序追加到页尾）；撤销按 id 批量移除 */
export class AddStrokesCommand {
  /**
   * @param {{pageIndex:number, strokes:Array<object>}} options
   */
  constructor({ pageIndex, strokes }) {
    this.pageIndex = pageIndex;
    this.strokes = strokes;
  }

  do(annotator) {
    annotator.applyAddStrokes(this.pageIndex, this.strokes);
  }

  undo(annotator) {
    annotator.applyRemoveStrokes(
      this.pageIndex,
      this.strokes.map((stroke) => stroke.id)
    );
  }
}

/**
 * 批量修改已有的笔画对象。changes 中每一项保存同一个对象引用以及改动前后的字段快照；
 * 不深拷贝整页数组，也不在命令里碰 Canvas（由 Annotator.applyStrokeSnapshots 做局部重绘）。
 */
export class ModifyStrokesCommand {
  /**
   * @param {{pageIndex:number, changes:Array<{stroke:object, before:object, after:object}>}} options
   */
  constructor({ pageIndex, changes }) {
    this.pageIndex = pageIndex;
    this.changes = changes;
  }

  do(annotator) {
    annotator.applyStrokeSnapshots(this.pageIndex, this.changes, 'after');
  }

  undo(annotator) {
    annotator.applyStrokeSnapshots(this.pageIndex, this.changes, 'before');
  }
}

/* ---------------- 图片批注命令（与笔迹共用同一个 CommandManager） ---------------- */

/** 批量新增图片批注；撤销按 id 移除，重做按原顺序插回。 */
export class AddImagesCommand {
  constructor({ pageIndex, images }) {
    this.pageIndex = pageIndex;
    this.images = images;
  }

  do(annotator) {
    annotator.applyAddImages(this.pageIndex, this.images);
  }

  undo(annotator) {
    annotator.applyRemoveImages(
      this.pageIndex,
      this.images.map((image) => image.id)
    );
  }
}

/** 删除图片批注；entries 保存原数组下标，撤销时原样插回。 */
export class RemoveImagesCommand {
  constructor({ pageIndex, entries }) {
    this.pageIndex = pageIndex;
    this.entries = entries;
  }

  do(annotator) {
    annotator.applyRemoveImages(
      this.pageIndex,
      this.entries.map((entry) => entry.image.id)
    );
  }

  undo(annotator) {
    annotator.applyRestoreImages(this.pageIndex, this.entries);
  }
}

/** 批量修改图片字段（rect/rotation/opacity/zIndex/altText/flip 等）。 */
export class ModifyImagesCommand {
  constructor({ pageIndex, changes }) {
    this.pageIndex = pageIndex;
    this.changes = changes;
  }

  do(annotator) {
    annotator.applyImageSnapshots(this.pageIndex, this.changes, 'after');
  }

  undo(annotator) {
    annotator.applyImageSnapshots(this.pageIndex, this.changes, 'before');
  }
}

/** 把多个命令视为一步撤销/重做（混合选择移动/删除等场景）。 */
export class CompositeCommand {
  constructor({ pageIndex = null, commands = [] } = {}) {
    this.pageIndex = pageIndex;
    this.commands = commands.filter(Boolean);
  }

  do(annotator) {
    for (const command of this.commands) command.do(annotator);
  }

  undo(annotator) {
    for (let i = this.commands.length - 1; i >= 0; i -= 1) {
      this.commands[i].undo(annotator);
    }
  }
}

export class CommandManager {
  #annotator;
  #undoStack = [];
  #redoStack = [];
  #limit;
  #listeners = new Set();

  constructor({ annotator, limit = DEFAULT_LIMIT }) {
    if (!annotator) throw new Error('CommandManager 需要 annotator');
    this.#annotator = annotator;
    this.#limit = Math.max(10, limit);
  }

  get canUndo() {
    return this.#undoStack.length > 0;
  }

  get canRedo() {
    return this.#redoStack.length > 0;
  }

  get undoCount() {
    return this.#undoStack.length;
  }

  get redoCount() {
    return this.#redoStack.length;
  }

  /** 执行并记录一条新命令（会清空重做栈） */
  execute(command) {
    command.do(this.#annotator);
    this.#push(command);
    return command;
  }

  /** 记录一条“已经执行过”的命令（例如橡皮擦拖动过程中已实时删除，抬手时补记录） */
  record(command) {
    this.#push(command);
    return command;
  }

  undo() {
    const command = this.#undoStack.pop();
    if (!command) return false;
    command.undo(this.#annotator);
    this.#redoStack.push(command);
    this.#emit();
    return true;
  }

  redo() {
    const command = this.#redoStack.pop();
    if (!command) return false;
    command.do(this.#annotator);
    this.#undoStack.push(command);
    this.#emit();
    return true;
  }

  clear() {
    this.#undoStack = [];
    this.#redoStack = [];
    this.#emit();
  }

  /** @param {(state:{canUndo:boolean, canRedo:boolean, undoCount:number, redoCount:number}) => void} listener */
  subscribe(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** 阶段八：插入空白页后平移所有命令的页索引（保持撤销/重做指向正确页） */
  remapPageIndexes(mapper) {
    for (const command of [...this.#undoStack, ...this.#redoStack]) {
      if (Number.isInteger(command.pageIndex)) command.pageIndex = mapper(command.pageIndex);
    }
  }

  /** 阶段八：删除页后丢弃该页命令，并把后续页命令页号 -1 */
  removePage(pageIndex) {
    const filter = (stack) =>
      stack.filter((command) => {
        if (!Number.isInteger(command.pageIndex)) return true;
        if (command.pageIndex === pageIndex) return false;
        if (command.pageIndex > pageIndex) command.pageIndex -= 1;
        return true;
      });
    this.#undoStack = filter(this.#undoStack);
    this.#redoStack = filter(this.#redoStack);
    this.#emit();
  }

  #push(command) {
    this.#undoStack.push(command);
    if (this.#undoStack.length > this.#limit) this.#undoStack.shift();
    this.#redoStack = [];
    this.#emit();
  }

  #emit() {
    const state = {
      canUndo: this.canUndo,
      canRedo: this.canRedo,
      undoCount: this.undoCount,
      redoCount: this.redoCount,
    };
    for (const listener of this.#listeners) {
      try {
        listener(state);
      } catch {
        // UI 监听器异常不影响撤销栈
      }
    }
  }
}
