/**
 * quick-scrollbar.js —— 悬浮式双轴滚动条（不占布局空间、不被页面/批注层覆盖）。
 *
 * 设计要点：
 * - 垂直与水平两个轴相互独立，按各自是否真的溢出决定是否显示：
 *   单页/双页可能出现横向溢出，横向布局可能出现纵向溢出；
 * - 轨道是一条细线（透明命中区域 + 2px 线），滑块比轨道略粗，便于辨认；
 * - 支持拖动滑块、点击轨道按“一屏”滚动、在条上滚轮滚动；
 * - 20 秒没有操作自动淡出；鼠标移动、触摸、滚轮、键盘等任意操作会重新显示；
 * - 只做 rAF 节流后的 transform 更新，滚动时几乎没有主线程开销。
 */

const AUTO_HIDE_MS = 20000;
const FADE_MS = 220;
const MIN_THUMB_PX = 28;
const TRACK_INSET = 24;
const RAIL_PX = 2;
const THUMB_PX = 6;
const HIT_PX = 10;

export class QuickScrollbar {
  #scroller;
  #contentEl;
  #getLayout;
  #trackInset = TRACK_INSET;
  #axes = [];
  #visible = false;
  #hideTimer = 0;
  #hiddenTimer = 0;
  #frame = 0;
  #drag = null;
  #resizeObserver = null;
  #layoutObserver = null;
  #showWhenReady = false;
  #destroyed = false;
  #lastArmAt = 0;

  constructor({ scroller, contentEl = null, getLayout, trackInset = TRACK_INSET }) {
    if (!scroller) throw new Error('QuickScrollbar 需要 scroller');
    this.#scroller = scroller;
    this.#contentEl = contentEl;
    this.#getLayout = getLayout || (() => 'single');
    this.#trackInset = Number.isFinite(Number(trackInset)) ? Number(trackInset) : TRACK_INSET;
    const barY = document.getElementById('quick-scroll');
    const thumbY = document.getElementById('quick-scroll-thumb');
    if (!barY || !thumbY) throw new Error('QuickScrollbar 找不到 DOM');
    const barX = barY.cloneNode(false);
    barX.id = 'quick-scroll-x';
    barX.hidden = true;
    barX.classList.remove('is-vertical');
    barX.classList.add('is-horizontal');
    const thumbX = thumbY.cloneNode(false);
    thumbX.id = 'quick-scroll-thumb-x';
    barX.appendChild(thumbX);
    barY.after(barX);
    // 原节点同时也明确标记成纵向
    barY.classList.add('is-vertical');
    barY.classList.remove('is-horizontal');

    this.#axes = [
      this.#makeAxis('y', barY, thumbY),
      this.#makeAxis('x', barX, thumbX),
    ];
    for (const axis of this.#axes) {
      axis.bar.addEventListener('pointerdown', this.#onPointerDown);
      axis.bar.addEventListener('pointermove', this.#onPointerMove);
      axis.bar.addEventListener('pointerup', this.#onPointerUp);
      axis.bar.addEventListener('pointercancel', this.#onPointerUp);
      axis.bar.addEventListener('wheel', this.#onWheel, { passive: false });
    }
    this.#scroller.addEventListener('scroll', this.#onScroll, { passive: true });
    window.addEventListener('resize', this.#onResize);
                   
    // “消失后页面有任何操作都重新展示”：鼠标移动、按下、滚轮、触摸、按键都算操作
    window.addEventListener('pointermove', this.#onActivity, { passive: true });
    window.addEventListener('pointerdown', this.#onActivity, { passive: true });
    window.addEventListener('wheel', this.#onActivity, { passive: true, capture: true });
    window.addEventListener('touchstart', this.#onActivity, { passive: true, capture: true });
    window.addEventListener('keydown', this.#onActivity, { passive: true });

    if (typeof ResizeObserver !== 'undefined') {
      this.#resizeObserver = new ResizeObserver(() => this.#onResize());
      this.#resizeObserver.observe(this.#scroller);
      if (contentEl) this.#resizeObserver.observe(contentEl);
    }
    // 单页 / 双页 / 横向布局切换时 #pages 的 class 会变：刷新一下横轴样式（批注模式精简样式只作用于非横向布局）
    if (contentEl && typeof MutationObserver !== 'undefined') {
      this.#layoutObserver = new MutationObserver(() => this.refresh());
      this.#layoutObserver.observe(contentEl, { attributes: true, attributeFilter: ['class'] });
    }
    this.refresh({ show: false });
  }

  #makeAxis(axis, bar, thumb) {
    bar.dataset.axis = axis;
    return { axis, bar, thumb, metrics: null, offset: 0 };
  }

  /** 布局/文档变化后重算几何；show=true 时短暂显示一次（例如新文档打开） */
  refresh({ show = false } = {}) {
    if (this.#destroyed) return;
    if (show) this.#showWhenReady = true;
    this.#scheduleUpdate(() => {
      this.#syncMetrics();
      if (show && this.#hasMetrics()) this.show();
    });
  }

  #hasMetrics() {
    return this.#axes.some((axis) => !!axis.metrics);
  }

  #axisElements() {
    return this.#axes.map((axis) => axis.bar);
  }

  show() {
    if (this.#destroyed || !this.#hasMetrics()) return;
    if (!this.#visible) {
      for (const axis of this.#axes) {
        if (axis.metrics) axis.bar.hidden = false;
      }
      // 下一帧再加 is-visible，保证淡入动画
      requestAnimationFrame(() => {
        if (this.#destroyed || !this.#visible || !this.#hasMetrics()) return;
        for (const axis of this.#axes) {
          if (axis.metrics) axis.bar.classList.add('is-visible');
        }
      });
      this.#visible = true;
    }
    // 连续滚动时不必每一帧都重设 20s 定时器：最多每秒续期一次即可。
    const now = performance.now();
    if (now - this.#lastArmAt > 1000) {
      this.#lastArmAt = now;
      this.#armAutoHide();
    }
  }

  hide() {
    if (!this.#visible) {
      for (const bar of this.#axisElements()) bar.hidden = true;
      return;
    }
    this.#visible = false;
    clearTimeout(this.#hiddenTimer);
    for (const bar of this.#axisElements()) bar.classList.remove('is-visible');
    this.#hiddenTimer = window.setTimeout(() => {
      if (!this.#visible) {
        for (const bar of this.#axisElements()) bar.hidden = true;
      }
    }, FADE_MS);
  }

  destroy() {
    this.#destroyed = true;
    clearTimeout(this.#hideTimer);
    clearTimeout(this.#hiddenTimer);
    if (this.#frame) cancelAnimationFrame(this.#frame);
    this.#frame = 0;
    this.#resizeObserver?.disconnect();
    this.#resizeObserver = null;
    this.#layoutObserver?.disconnect();
    this.#layoutObserver = null;
    this.#scroller.removeEventListener('scroll', this.#onScroll);
    for (const axis of this.#axes) {
      axis.bar.removeEventListener('pointerdown', this.#onPointerDown);
      axis.bar.removeEventListener('pointermove', this.#onPointerMove);
      axis.bar.removeEventListener('pointerup', this.#onPointerUp);
      axis.bar.removeEventListener('pointercancel', this.#onPointerUp);
      axis.bar.removeEventListener('wheel', this.#onWheel);
      axis.bar.remove();
    }
    window.removeEventListener('resize', this.#onResize);
    window.removeEventListener('pointermove', this.#onActivity);
    window.removeEventListener('pointerdown', this.#onActivity);
    window.removeEventListener('wheel', this.#onActivity, { capture: true });
    window.removeEventListener('touchstart', this.#onActivity, { capture: true });
    window.removeEventListener('keydown', this.#onActivity);
  }

  /* ---------------- 内部实现 ---------------- */

  #armAutoHide() {
    clearTimeout(this.#hideTimer);
    this.#hideTimer = window.setTimeout(() => this.hide(), AUTO_HIDE_MS);
  }

  #scheduleUpdate(fn) {
    if (this.#frame) return;
    this.#frame = requestAnimationFrame(() => {
      this.#frame = 0;
      fn();
    });
  }

  #onActivity = () => {
    if (!this.#hasMetrics()) return;
    this.show();
  };

  #onScroll = () => {
    this.#scheduleUpdate(() => {
      if (!this.#hasMetrics()) this.#syncMetrics();
      if (!this.#hasMetrics()) return;
      this.#updateThumbs();
      if (!this.#drag) this.show();
    });
  };

  #onResize = () => {
    this.#scheduleUpdate(() => {
      this.#syncMetrics();
      if (!this.#hasMetrics()) {
        this.hide();
        return;
      }
      this.#updateThumbs();
    });
  };

  /** 计算两个轴的轨道尺寸、滑块尺寸（只在尺寸或内容变化时调用） */
  #syncMetrics() {
    if (this.#destroyed) return;
    const scroller = this.#scroller;
    const rect = scroller.getBoundingClientRect();
    for (const axis of this.#axes) {
      const horizontal = axis.axis === 'x';
      // 批注模式（非横向布局）的横向滚动条：仅展示的靠边细线；浏览模式与横向布局保持原样
      const minimal =
        horizontal &&
        document.body.classList.contains('mode-annotate') &&
        this.#getLayout() !== 'horizontal';
      axis.bar.classList.toggle('is-minimal', minimal);
      const scrollSize = horizontal ? scroller.scrollWidth : scroller.scrollHeight;
      const clientSize = horizontal ? scroller.clientWidth : scroller.clientHeight;
      const max = Math.max(0, scrollSize - clientSize);
      if (max < 2) {
        axis.metrics = null;
        axis.offset = 0;
        axis.offsetApplied = false;
        axis.bar.hidden = true;
        axis.bar.classList.remove('is-visible');
        continue;
      }
      if (horizontal) {
      const width = Math.max(40, rect.width - this.#trackInset * 2);
        const bottom = Math.max(2, window.innerHeight - rect.bottom + 2);
        axis.bar.style.left = `${Math.round(rect.left + this.#trackInset)}px`;
        axis.bar.style.bottom = `${Math.round(bottom)}px`;
        axis.bar.style.top = 'auto';
        axis.bar.style.right = 'auto';
        axis.bar.style.width = `${Math.round(width)}px`;
        axis.bar.style.height = `${HIT_PX}px`;
        const thumb = Math.max(MIN_THUMB_PX, Math.round((width * clientSize) / Math.max(1, scrollSize)));
        axis.thumb.style.width = `${thumb}px`;
        axis.thumb.style.height = `${THUMB_PX}px`;
        axis.thumb.style.left = '0';
        axis.thumb.style.top = `${(HIT_PX - THUMB_PX) / 2}px`;
        axis.metrics = { axis: 'x', track: width, thumb, max };
      } else {
      const height = Math.max(40, rect.height - this.#trackInset * 2);
        const right = Math.max(2, window.innerWidth - rect.right + 2);
        axis.bar.style.top = `${Math.round(rect.top + this.#trackInset)}px`;
        axis.bar.style.right = `${Math.round(right)}px`;
        axis.bar.style.bottom = 'auto';
        axis.bar.style.left = 'auto';
        axis.bar.style.height = `${Math.round(height)}px`;
        axis.bar.style.width = `${HIT_PX}px`;
        const thumb = Math.max(MIN_THUMB_PX, Math.round((height * clientSize) / Math.max(1, scrollSize)));
        axis.thumb.style.height = `${thumb}px`;
        axis.thumb.style.width = `${THUMB_PX}px`;
        axis.thumb.style.top = '0';
        axis.thumb.style.left = `${(HIT_PX - THUMB_PX) / 2}px`;
        axis.metrics = { axis: 'y', track: height, thumb, max };
      }
    }
    if (!this.#hasMetrics()) {
      this.#visible = false;
      clearTimeout(this.#hideTimer);
    } else if (this.#visible) {
      // 已经处于显示状态时，新出现的轴（如放大后横向溢出）也立即显示
      for (const axis of this.#axes) {
        if (!axis.metrics) continue;
        axis.bar.hidden = false;
        axis.bar.classList.add('is-visible');
      }
    }
    this.#updateThumbs();
    if (this.#showWhenReady && this.#hasMetrics()) {
      this.#showWhenReady = false;
      this.show();
    }
  }

  #updateThumbs() {
    const scroller = this.#scroller;
    for (const axis of this.#axes) {
      const metrics = axis.metrics;
      if (!metrics) continue;
      const scrollPos = metrics.axis === 'y' ? scroller.scrollTop : scroller.scrollLeft;
      const progress = metrics.max > 0 ? Math.min(1, Math.max(0, scrollPos / metrics.max)) : 0;
      const offset = Math.round((metrics.track - metrics.thumb) * progress);
      if (axis.offset === offset && axis.offsetApplied === true) continue;
      axis.offset = offset;
      axis.offsetApplied = true;
      axis.thumb.style.transform =
        metrics.axis === 'y' ? `translateY(${offset}px)` : `translateX(${offset}px)`;
    }
  }

  /** 把滚动位置推进一段距离（点击轨道时用），不瞬移 */
  #scrollByPage(axis, direction) {
    const scroller = this.#scroller;
    const step = Math.max(120, (axis === 'y' ? scroller.clientHeight : scroller.clientWidth) * 0.85);
    const delta = direction * step;
    try {
      if (axis === 'y') scroller.scrollBy({ top: delta, behavior: 'smooth' });
      else scroller.scrollBy({ left: delta, behavior: 'smooth' });
    } catch {
      if (axis === 'y') scroller.scrollTop += delta;
      else scroller.scrollLeft += delta;
    }
    this.show();
  }

  #onPointerDown = (event) => {
    if (event.button !== 0) return;
    const bar = event.currentTarget;
    if (bar.classList.contains('is-minimal')) return; // 仅展示，不接受点击/拖动
    const axis = this.#axes.find((candidate) => candidate.bar === bar);
    if (!axis?.metrics) return;
    event.preventDefault();
    event.stopPropagation();
    const metrics = axis.metrics;
    const target = event.target;
    const onThumb = target === axis.thumb;
    this.show();
    if (onThumb) {
      this.#drag = {
        axis,
        startClient: metrics.axis === 'y' ? event.clientY : event.clientX,
        startScroll: metrics.axis === 'y' ? this.#scroller.scrollTop : this.#scroller.scrollLeft,
      };
      try {
        bar.setPointerCapture(event.pointerId);
      } catch {
        // 忽略
      }
      return;
    }
    // 点击轨道：按点击位置在滑块前/后决定滚动方向，平滑滚动一屏，绝不直接跳转
    const rect = bar.getBoundingClientRect();
    const local = metrics.axis === 'y' ? event.clientY - rect.top : event.clientX - rect.left;
    const direction = local < axis.offset + metrics.thumb / 2 ? -1 : 1;
    this.#scrollByPage(metrics.axis, direction);
  };

  #onPointerMove = (event) => {
    const drag = this.#drag;
    if (!drag) return;
    const metrics = drag.axis.metrics;
    if (!metrics) return;
    event.preventDefault();
    event.stopPropagation();
    const current = metrics.axis === 'y' ? event.clientY : event.clientX;
    const delta = current - drag.startClient;
    const usable = Math.max(1, metrics.track - metrics.thumb);
    const value = drag.startScroll + (delta / usable) * metrics.max;
    if (metrics.axis === 'y') this.#scroller.scrollTop = value;
    else this.#scroller.scrollLeft = value;
    this.#armAutoHide();
  };

  #onPointerUp = (event) => {
    if (!this.#drag) return;
    const bar = event.currentTarget;
    this.#drag = null;
    event.preventDefault();
    event.stopPropagation();
    try {
      if (bar.hasPointerCapture(event.pointerId)) bar.releasePointerCapture(event.pointerId);
    } catch {
      // 忽略
    }
    this.#armAutoHide();
  };

  #onWheel = (event) => {
    const bar = event.currentTarget;
    if (bar.classList.contains('is-minimal')) return;
    const axis = this.#axes.find((candidate) => candidate.bar === bar);
    if (!axis?.metrics) return;
    event.preventDefault();
    if (axis.axis === 'y') this.#scroller.scrollTop += event.deltaY;
    else this.#scroller.scrollLeft += event.deltaY || event.deltaX;
    this.show();
  };
}
