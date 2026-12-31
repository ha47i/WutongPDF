/**
 * annotate-toolbar.js —— 批注模式底部工具栏的 UI 控制（手/笔/荧光笔/擦除 + 撤销/重做）。
 *
 * 职责很小：
 * - 工具切换（手、笔、荧光笔、擦除）；
 * - “笔/荧光笔/擦除”旁边的二级菜单按钮 → 弹出设置面板（线型、模式、箭头、粗细、颜色、
 *   荧光笔透明度、橡皮擦半径），设置只写入 Annotator 的工具状态，不影响已有笔画；
 * - 撤销/重做按钮 + 快捷键 Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y；
 * - 根据 Annotator / CommandManager 的状态刷新按钮可用态。
 *
 * 面板内容全部由 JS 按当前工具状态生成（不引入任何 UI 库）。
 */

import {
  HIGHLIGHTER_ORDER_LABELS,
  HIGHLIGHTER_ORDERS,
  MODE_LABELS,
  MULTI_TOUCH_LABELS,
  MULTI_TOUCH_MODES,
  STROKE_MODES,
  STROKE_STYLES,
  STYLE_LABELS,
} from '../core/annotate-tools.js';

/** 小的 DOM 构造辅助（避免手写大量 createElement） */
function h(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === 'textContent') node.textContent = value;
    else if (key === 'className') node.className = value;
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children) {
    if (child == null) continue;
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

const TOOL_TITLES = { hand: '手', pen: '笔', highlighter: '荧光笔', eraser: '擦除' };

/** 数值显示：整数步长显示整数，小数步长显示 1 位小数（粗细最小 0.5） */
function formatRangeValue(value, step) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '0';
  const digits = Number(step) > 0 && !Number.isInteger(Number(step)) ? 1 : 0;
  return number.toFixed(digits).replace(/\\.0$/, '');
}

export class AnnotateToolbar {
  #annotator;
  #els;
  #popoverTool = null;
  #enabled = false;
  #unsubscribers = [];
  #colors = { pen: [], highlighter: [] };
  #getCurrentPage = null;

  constructor({ annotator, colors = null, getCurrentPage = null }) {
    if (!annotator) throw new Error('AnnotateToolbar 需要 annotator');
    this.#annotator = annotator;
    this.#getCurrentPage = typeof getCurrentPage === 'function' ? getCurrentPage : null;
    if (colors && typeof colors === 'object') {
      this.#colors = {
        pen: Array.isArray(colors.pen) ? [...colors.pen] : [],
        highlighter: Array.isArray(colors.highlighter) ? [...colors.highlighter] : [],
      };
    }
    const root = document.getElementById('annotate-toolbar');
    this.#els = {
      root,
      popover: document.getElementById('tool-popover'),
      tools: root ? [...root.querySelectorAll('button[data-tool]')] : [],
      menus: root ? [...root.querySelectorAll('[data-menu]')] : [],
      undo: document.getElementById('undo-btn'),
      redo: document.getElementById('redo-btn'),
    };
    if (!root) throw new Error('AnnotateToolbar 找不到 #annotate-toolbar');
    this.#bind();
    this.#unsubscribers.push(annotator.subscribe(() => this.#refresh()));
    this.#unsubscribers.push(annotator.history.subscribe(() => this.#refresh()));
    this.#refresh();
  }

  /** 批注模式激活/退出时调用（控制整个底部工具栏显隐） */
  setEnabled(enabled) {
    this.#enabled = !!enabled;
    this.#els.root.hidden = !this.#enabled;
    if (!this.#enabled) this.#closePopover();
    this.#refresh();
  }

  get enabled() {
    return this.#enabled;
  }

  destroy() {
    for (const unsubscribe of this.#unsubscribers) unsubscribe();
    this.#unsubscribers = [];
    window.removeEventListener('keydown', this.#onKeyDown);
    document.removeEventListener('pointerdown', this.#onDocumentPointerDown, true);
    window.removeEventListener('resize', this.#onViewportChange);
  }

  /* ---------------- 事件绑定 ---------------- */

  #bind() {
    for (const button of this.#els.tools) {
      button.addEventListener('click', () => {
        this.#annotator.setTool(button.dataset.tool);
        this.#closePopover();
      });
    }
    for (const button of this.#els.menus) {
      button.addEventListener('click', (event) => {
        event.stopPropagation();
        const tool = button.dataset.menu;
        // 打开某个工具的设置时，顺手切到该工具（“手”除外）
        if (tool === 'pen' || tool === 'highlighter' || tool === 'eraser') {
          this.#annotator.setTool(tool);
        }
        if (this.#popoverTool === tool) this.#closePopover();
        else this.#openPopover(tool, button);
      });
    }
    this.#els.undo?.addEventListener('click', () => this.#annotator.undo());
    this.#els.redo?.addEventListener('click', () => this.#annotator.redo());

    const popover = this.#els.popover;
    if (popover) {
      popover.addEventListener('click', this.#onPopoverClick);
      popover.addEventListener('input', this.#onPopoverInput);
      popover.addEventListener('change', this.#onPopoverInput);
    }
    window.addEventListener('keydown', this.#onKeyDown);
    document.addEventListener('pointerdown', this.#onDocumentPointerDown, true);
    window.addEventListener('resize', this.#onViewportChange);
  }

  #onKeyDown = (event) => {
    if (!this.#enabled) return;
    const target = event.target;
    if (target instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) {
      // 颜色/滑块的输入框不劫持快捷键
      if (target.type !== 'range' && target.type !== 'color' && target.type !== 'checkbox') return;
    }
    const mod = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();
    if (mod && key === 'z') {
      event.preventDefault();
      if (event.shiftKey) this.#annotator.redo();
      else this.#annotator.undo();
      return;
    }
    if (mod && key === 'y') {
      event.preventDefault();
      this.#annotator.redo();
      return;
    }
    if (event.key === 'Escape' && this.#popoverTool) this.#closePopover();
  };

  #onDocumentPointerDown = (event) => {
    if (!this.#popoverTool) return;
    const target = event.target;
    if (!(target instanceof Node)) return;
    if (this.#els.popover?.contains(target)) return;
    if (this.#els.menus.some((button) => button.contains(target))) return;
    this.#closePopover();
  };

  #onViewportChange = () => this.#closePopover();

  /* ---------------- 二级设置面板 ---------------- */

  #openPopover(tool, anchor) {
    this.#popoverTool = tool;
    try {
      this.#buildPopover(tool);
    } catch (error) {
      // 面板构建失败不能让“点了没反应”：记录错误并清掉半成品状态
      console.error('[annotate] 设置面板构建失败', tool, error);
      this.#closePopover();
      return;
    }
    const popover = this.#els.popover;
    if (!popover) return;
    popover.hidden = false;
    // 定位在触发按钮正上方（空间不够则放到下方），并夹在视口内
    const rect = anchor.getBoundingClientRect();
    const width = popover.offsetWidth;
    const height = popover.offsetHeight;
    let left = rect.left + rect.width / 2 - width / 2;
    left = Math.min(Math.max(8, left), Math.max(8, window.innerWidth - width - 8));
    let top = rect.top - height - 8;
    if (top < 8) top = rect.bottom + 8;
    popover.style.left = `${Math.round(left)}px`;
    popover.style.top = `${Math.round(top)}px`;
    anchor.setAttribute('aria-expanded', 'true');
  }

  #closePopover() {
    this.#popoverTool = null;
    if (this.#els.popover) this.#els.popover.hidden = true;
    for (const button of this.#els.menus) button.setAttribute('aria-expanded', 'false');
  }

  #buildPopover(tool) {
    const popover = this.#els.popover;
    if (!popover) return;
    const state = this.#annotator.getToolState();
    popover.replaceChildren();
    popover.dataset.popoverTool = tool;
    // 标题行 + 右上角关闭按钮（原有“点外面/按 Esc/再点菜单”的关闭逻辑仍然保留）
    const title = h('span', { className: 'popover-title' }, [`${TOOL_TITLES[tool]}设置`]);
    const closeButton = h(
      'button',
      {
        type: 'button',
        className: 'popover-close',
        'aria-label': '关闭设置',
        title: '关闭设置',
      },
      ['×']
    );
    closeButton.addEventListener('click', (event) => {
      event.stopPropagation();
      this.#closePopover();
    });
    popover.appendChild(h('div', { className: 'popover-head' }, [title, closeButton]));

    if (tool === 'hand') {
      // 手设置：非手工具（笔/荧光笔/擦除）时，多指该怎么操作
      popover.appendChild(
        this.#segmentRow(
          '多指操作',
          'multiTouch',
          MULTI_TOUCH_MODES.map((value) => ({ value, label: MULTI_TOUCH_LABELS[value] })),
          state.hand.multiTouch
        )
      );
      popover.appendChild(
        h('div', { className: 'popover-note' }, ['仅在笔 / 荧光笔 / 擦除工具下生效'])
      );
    } else if (tool === 'eraser') {
      const limits = this.#annotator.getLimits();
      popover.appendChild(this.#rangeRow('半径', 'radius', state.eraser.radius, limits.radius, 0));
      popover.appendChild(this.#clearPageRow());
    } else {
      const settings = state[tool];
      // 设置面板需要读取透明度等区间，这里统一取一次（之前只取了擦除分支，荧光笔菜单会报错打不开）
      const limits = this.#annotator.getLimits();
      if (tool === 'pen') {
        popover.appendChild(
          this.#segmentRow(
            '样式',
            'style',
            STROKE_STYLES.map((value) => ({ value, label: STYLE_LABELS[value] })),
            settings.style
          )
        );
      }
      popover.appendChild(
        this.#segmentRow(
          '模式',
          'mode',
          STROKE_MODES.map((value) => ({ value, label: MODE_LABELS[value] })),
          settings.mode
        )
      );
      if (tool === 'pen') {
        // 箭头：笔的自由 / 直线模式都能加
        popover.appendChild(this.#checkRow('箭头（笔画末端）', 'isArrow', settings.isArrow, false));
      } else {
        // 荧光笔：只实线；可设置压在普通笔迹上方还是下方
        popover.appendChild(
          this.#segmentRow(
            '叠放',
            'layerOrder',
            HIGHLIGHTER_ORDERS.map((value) => ({ value, label: HIGHLIGHTER_ORDER_LABELS[value] })),
            settings.layerOrder
          )
        );
      }
      const widthLimits = this.#annotator.getWidthLimits(tool);
      popover.appendChild(this.#rangeRow('粗细', 'width', settings.width, widthLimits, 1));
      popover.appendChild(this.#colorRow(settings.color));
      if (tool === 'highlighter') {
        popover.appendChild(
          this.#rangeRow('不透明度', 'opacity', settings.opacity, limits.opacity, 2)
        );
      }
    }
    this.#syncPopover();
  }

  #segmentRow(label, key, options, active) {
    const group = h('div', { className: 'segmented', 'data-key': key });
    for (const option of options) {
      group.appendChild(
        h(
          'button',
          {
            type: 'button',
            className: `seg-btn${option.value === active ? ' is-active' : ''}`,
            'data-value': option.value,
          },
          [option.label]
        )
      );
    }
    return h('div', { className: 'popover-row' }, [h('span', { className: 'popover-label' }, [label]), group]);
  }

  #checkRow(label, key, checked, disabled) {
    const input = h('input', { type: 'checkbox', 'data-check': key });
    input.checked = !!checked;
    input.disabled = !!disabled;
    return h('label', { className: 'popover-row popover-row-check' }, [
      h('span', { className: 'popover-label' }, [label]),
      input,
    ]);
  }

  /** 橡皮擦面板：滑到最底部清零整页（只到 100 才触发，可撤销） */
  #clearPageRow() {
    const input = h('input', {
      type: 'range',
      class: 'popover-range popover-clear-page',
      'data-clear-page': 'clearPage',
      min: 0,
      max: 100,
      step: 1,
      value: 0,
    });
    const output = h('output', { 'data-clear-output': 'clearPage' }, ['0']);
    const row = h('label', { className: 'popover-row popover-row-clear-page' }, [
      h('span', { className: 'popover-label' }, ['清除整页']),
      input,
      output,
    ]);
    input.addEventListener('input', () => {
      const value = Number(input.value) || 0;
      output.textContent = String(Math.round(value));
      if (value < 100) return;
      const page = this.#getCurrentPage?.();
      if (Number.isInteger(page)) this.#annotator.clearPage(page);
      // 重置滑块，避免停在底部；下次要清除必须重新滑到底
      input.value = '0';
      output.textContent = '0';
    });
    return row;
  }

  #rangeRow(label, key, value, limits, precision) {
    const input = h('input', {
      type: 'range',
      class: 'popover-range',
      'data-range': key,
      min: limits.min,
      max: limits.max,
      step: limits.step,
    });
    input.value = String(value);
    const output = h('output', { 'data-output': key }, [
      Number(value).toFixed(precision),
    ]);
    return h('label', { className: 'popover-row' }, [
      h('span', { className: 'popover-label' }, [label]),
      input,
      output,
    ]);
  }

  #colorRow(value) {    const tool = this.#popoverTool || 'pen';
    const palette = this.#colors[tool] || this.#colors.pen || [];
    const swatches = palette.map((color) => {
      const button = h('button', {
        type: 'button',
        className: 'color-swatch',
        'data-swatch': color,
        title: color,
        'aria-label': `颜色 ${color}`,
      });
      button.style.background = color;
      return button;
    });
    const input = h('input', {
      type: 'color',
      'data-color': 'color',
      class: 'popover-color color-custom-input',
      title: '自定义颜色',
    });
    input.value = value;
    return h('div', { className: 'popover-row popover-row-colors' }, [
      h('span', { className: 'popover-label' }, ['颜色']),
      h('div', { className: 'color-presets' }, swatches),
      h('label', { className: 'color-custom' }, [
        h('span', { className: 'color-custom-label' }, ['自定义']),
        input,
      ]),
    ]);
  }

  #onPopoverClick = (event) => {
    const tool = this.#popoverTool;
    if (!tool) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    const seg = target.closest('.seg-btn');
    if (seg && this.#els.popover?.contains(seg)) {
      const key = seg.parentElement?.dataset.key;
      const value = seg.dataset.value;
      if (key && value) {
        this.#annotator.updateToolSetting(tool, key, value);
      }
      return;
    }
    const swatch = target.closest('.color-swatch');
    if (swatch && this.#els.popover?.contains(swatch)) {
      const color = swatch.dataset.swatch;
      if (color) this.#annotator.updateToolSetting(tool, 'color', color);
    }
  };

  #onPopoverInput = (event) => {
    const tool = this.#popoverTool;
    if (!tool) return;
    const target = event.target;
    if (!(target instanceof HTMLInputElement)) return;

    if (target.matches('input[data-range]')) {
      const key = target.dataset.range;
      const value = Number(target.value);
      this.#annotator.updateToolSetting(tool, key, value);
      const output = this.#els.popover?.querySelector(`output[data-output="${key}"]`);
      if (output) {
        output.textContent =
          key === 'opacity'
            ? value.toFixed(2)
            : formatRangeValue(value, this.#annotator.getWidthLimits(tool).step);
      }
      return;
    }
    if (target.matches('input[data-check]')) {
      this.#annotator.updateToolSetting(tool, target.dataset.check, target.checked);
      return;
    }
    if (target.matches('input[data-color]')) {
      this.#annotator.updateToolSetting(tool, 'color', target.value);
    }
  };

  /** 用最新状态刷新面板里的选中项/数值（不重建 DOM，避免打断滑块拖动） */
  #syncPopover() {
    const tool = this.#popoverTool;
    const popover = this.#els.popover;
    if (!tool || !popover) return;
    const state = this.#annotator.getToolState();
    const settings = state[tool];

    for (const group of popover.querySelectorAll('.segmented')) {
      const key = group.dataset.key;
      for (const button of group.querySelectorAll('.seg-btn')) {
        button.classList.toggle('is-active', settings[key] === button.dataset.value);
      }
    }
    for (const input of popover.querySelectorAll('input[data-range]')) {
      const key = input.dataset.range;
      if (document.activeElement === input) continue;
      if (key in settings) input.value = String(settings[key]);
    }
    for (const output of popover.querySelectorAll('output[data-output]')) {
      const key = output.dataset.output;
      if (!(key in settings)) continue;
      output.textContent =
        key === 'opacity'
          ? Number(settings[key]).toFixed(2)
          : formatRangeValue(Number(settings[key]), this.#annotator.getWidthLimits(tool).step);
    }
    const checkbox = popover.querySelector('input[data-check="isArrow"]');
    if (checkbox) {
      checkbox.disabled = false;
      if (document.activeElement !== checkbox) checkbox.checked = !!settings.isArrow;
    }
    const color = popover.querySelector('input[data-color]');
    if (color && document.activeElement !== color) color.value = settings.color;
    const currentColor = String(settings.color || '').toLowerCase();
    for (const swatch of popover.querySelectorAll('.color-swatch')) {
      swatch.classList.toggle(
        'is-active',
        String(swatch.dataset.swatch || '').toLowerCase() === currentColor
      );
    }
  }

  /* ---------------- 刷新工具栏状态 ---------------- */

  #refresh() {
    if (!this.#els.root) return;
    const toolState = this.#annotator.getToolState();
    for (const button of this.#els.tools) {
      button.classList.toggle('is-active', button.dataset.tool === toolState.active);
      button.disabled = !this.#enabled;
    }
    for (const button of this.#els.menus) button.disabled = !this.#enabled;
    if (this.#els.undo) this.#els.undo.disabled = !this.#annotator.canUndo;
    if (this.#els.redo) this.#els.redo.disabled = !this.#annotator.canRedo;
    if (this.#popoverTool) this.#syncPopover();
  }
}
