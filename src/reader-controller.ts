import {
  App,
  Component,
  MarkdownRenderer,
  MarkdownView,
  MarkdownViewModeType,
  Notice,
  TFile,
  WorkspaceLeaf,
  type HeadingCache,
} from "obsidian";
import type { MultiColumnSettings } from "./layout";
import {
  READER_PAD_Y,
  computeLayoutMetrics,
  findTaskLines,
  stripFrontmatter,
  toggleTaskLine,
  type LayoutMetrics,
} from "./layout";
import { Paginator } from "./pagination";

const HIDDEN_PREVIEW_CLASS = "mcr-native-hidden";
const ACTIVE_VIEW_CLASS = "mcr-view-active";

interface ReadingPosition {
  pageIndex: number;
  offset: number;
}

/** 元数据中的标题与分页 DOM 中对应标题元素的映射。 */
interface HeadingAnchor {
  heading: HeadingCache;
  el: HTMLElement;
}

interface PendingNavigation {
  line?: number;
  fragment?: string;
}

type MarkdownViewWithScroll = MarkdownView & { scroll?: number | null };
type MarkdownViewWithEphemeralState = MarkdownView & {
  setEphemeralState: (state?: unknown) => void;
};

export interface ReaderHost {
  app: App;
  settings: MultiColumnSettings;
}

/**
 * 单个 Markdown 叶子视图（标签页）的多列阅读控制器。
 * 开启时接管阅读视图的显示区域，用自定义分页容器替换原生预览内容；
 * 关闭时恢复原生阅读视图。
 */
export class ReaderController {
  readonly leaf: WorkspaceLeaf;
  readonly previousMode: MarkdownViewModeType;
  readonly previousSource: boolean | undefined;

  file: TFile;

  private readonly app: App;
  private readonly host: ReaderHost;
  private view: MarkdownView;
  private previewEl: HTMLElement | null = null;

  private readonly readerEl: HTMLElement;
  private readonly pagesEl: HTMLElement;
  private readonly stateEl: HTMLElement;
  private readonly abortController = new AbortController();
  private readonly paginator = new Paginator();

  private resizeObserver: ResizeObserver | null = null;
  private component: Component | null = null;
  private blocks: Node[] | null = null;
  private metrics: LayoutMetrics | null = null;
  private taskLines: number[] = [];
  private taskLineSet = new Set<number>();

  private renderSeq = 0;
  private renderInFlight = 0;
  private needsRender = false;
  private resizeRaf: number | null = null;
  private snapRestoreRaf: number | null = null;
  private renderTimer: number | null = null;
  private scrollSyncTimer: number | null = null;
  private outlineLocked = false;
  private outlineLockTimer: number | null = null;
  private destroyed = false;

  private headingAnchors: HeadingAnchor[] | null = null;
  private pendingNavigation: PendingNavigation | null = null;

  private hookedView: MarkdownView | null = null;
  private hookedSetEphemeralState: ((state?: unknown) => void) | null = null;
  private hookedOriginalSetEphemeralState: ((state?: unknown) => void) | null = null;
  private hookedHadOwnSetEphemeralState = false;

  constructor(
    host: ReaderHost,
    leaf: WorkspaceLeaf,
    view: MarkdownView,
    file: TFile,
    previousMode: MarkdownViewModeType,
    previousSource: boolean | undefined,
  ) {
    this.host = host;
    this.app = host.app;
    this.leaf = leaf;
    this.view = view;
    this.file = file;
    this.previousMode = previousMode;
    this.previousSource = previousSource;

    this.readerEl = document.createElement("div");
    this.readerEl.className = "mcr-reader";
    this.readerEl.tabIndex = 0;
    this.readerEl.setAttribute("role", "document");
    this.readerEl.setAttribute("aria-label", "多列阅读视图");

    this.pagesEl = document.createElement("div");
    this.pagesEl.className = "mcr-pages";

    this.stateEl = document.createElement("div");
    this.stateEl.className = "mcr-state";
    this.stateEl.hidden = true;

    this.readerEl.append(this.pagesEl, this.stateEl);
    this.showState("正在准备多列阅读…");

    const signal = this.abortController.signal;
    this.readerEl.addEventListener("keydown", (event) => this.handleKeyDown(event), { signal });
    this.pagesEl.addEventListener(
      "click",
      (event) => {
        this.handlePagesClick(event);
      },
      { signal },
    );
    this.readerEl.addEventListener("scroll", () => this.handleReaderScroll(), {
      signal,
      passive: true,
    });
    // 用户主动滚动时立即解除“点击大纲后的高亮锁定”，让高亮尽快跟上进度。
    this.readerEl.addEventListener("wheel", () => this.releaseOutlineLock(), {
      signal,
      passive: true,
    });
    this.readerEl.addEventListener("touchstart", () => this.releaseOutlineLock(), {
      signal,
      passive: true,
    });
    this.readerEl.addEventListener("pointerdown", () => this.releaseOutlineLock(), {
      signal,
      passive: true,
    });
  }

  /** 插入自定义阅读容器并隐藏原生预览。返回是否挂载成功。 */
  attach(): boolean {
    if (this.destroyed) {
      return false;
    }
    const view = this.leaf.view;
    if (!(view instanceof MarkdownView)) {
      return false;
    }
    const previewEl = view.previewMode?.containerEl ?? null;
    if (!previewEl || !view.contentEl) {
      return false;
    }
    this.view = view;
    this.previewEl = previewEl;
    previewEl.classList.add(HIDDEN_PREVIEW_CLASS);
    view.contentEl.classList.add(ACTIVE_VIEW_CLASS);
    view.contentEl.append(this.readerEl);
    this.installViewHooks();

    this.resizeObserver = new ResizeObserver(() => this.handleResize());
    this.resizeObserver.observe(this.readerEl);

    this.readerEl.focus({ preventScroll: true });
    return true;
  }

  /** 挂载后开始渲染当前文件。 */
  start(): void {
    void this.renderFromFile();
  }

  /** 当前实际生效的栏数（窄面板下可能小于设置值）。 */
  getDisplayColumnCount(): number | null {
    return this.metrics?.columns ?? null;
  }

  isAttached(): boolean {
    return (
      !this.destroyed &&
      this.readerEl.isConnected &&
      this.previewEl !== null &&
      this.previewEl.isConnected &&
      this.previewEl.classList.contains(HIDDEN_PREVIEW_CLASS) &&
      this.view.contentEl.contains(this.readerEl) &&
      this.view.contentEl.classList.contains(ACTIVE_VIEW_CLASS)
    );
  }

  /** 当 Obsidian 重建内容区时，把阅读容器重新挂回并隐藏原生预览。 */
  reattach(): void {
    if (this.destroyed) {
      return;
    }
    const view = this.leaf.view;
    if (!(view instanceof MarkdownView)) {
      return;
    }
    this.view = view;
    this.installViewHooks();
    const previewEl = view.previewMode?.containerEl ?? null;
    if (previewEl) {
      if (this.previewEl && this.previewEl !== previewEl) {
        this.previewEl.classList.remove(HIDDEN_PREVIEW_CLASS);
      }
      this.previewEl = previewEl;
      previewEl.classList.add(HIDDEN_PREVIEW_CLASS);
    }
    view.contentEl.classList.add(ACTIVE_VIEW_CLASS);
    if (!this.readerEl.isConnected) {
      view.contentEl.append(this.readerEl);
    }
  }

  /** 当前叶子上打开的文件发生变化。 */
  setFile(file: TFile): void {
    if (this.destroyed || file === this.file) {
      return;
    }
    this.file = file;
    this.renderSeq++;
    this.blocks = null;
    this.headingAnchors = null;
    this.pendingNavigation = null;
    this.releaseOutlineLock();
    this.paginator.reset();
    this.component?.unload();
    this.component = null;
    this.pagesEl.replaceChildren();
    this.showState("正在渲染多列阅读…");
    this.needsRender = false;
    void this.renderFromFile();
  }

  /** 设置变化后重新排版（保留当前阅读位置）。 */
  applySettings(): void {
    if (this.destroyed) {
      return;
    }
    if (this.blocks !== null) {
      this.paginate();
    }
  }

  /** 文件内容变化时延迟重新渲染，避免连续输入时频繁重建。 */
  scheduleRender(delay = 120): void {
    if (this.destroyed) {
      return;
    }
    if (this.renderTimer !== null) {
      window.clearTimeout(this.renderTimer);
    }
    this.renderTimer = window.setTimeout(() => {
      this.renderTimer = null;
      void this.renderFromFile();
    }, delay);
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.renderSeq++;

    if (this.renderTimer !== null) {
      window.clearTimeout(this.renderTimer);
      this.renderTimer = null;
    }
    if (this.resizeRaf !== null) {
      cancelAnimationFrame(this.resizeRaf);
      this.resizeRaf = null;
    }
    if (this.snapRestoreRaf !== null) {
      cancelAnimationFrame(this.snapRestoreRaf);
      this.snapRestoreRaf = null;
    }
    if (this.scrollSyncTimer !== null) {
      window.clearTimeout(this.scrollSyncTimer);
      this.scrollSyncTimer = null;
    }
    if (this.outlineLockTimer !== null) {
      window.clearTimeout(this.outlineLockTimer);
      this.outlineLockTimer = null;
    }
    this.outlineLocked = false;

    this.uninstallViewHooks();
    this.abortController.abort();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;

    this.component?.unload();
    this.component = null;
    this.blocks = null;
    this.headingAnchors = null;
    this.pendingNavigation = null;

    this.readerEl.remove();
    this.previewEl?.classList.remove(HIDDEN_PREVIEW_CLASS);
    this.previewEl = null;
    this.view.contentEl.classList.remove(ACTIVE_VIEW_CLASS);
  }

  private get currentSettings(): MultiColumnSettings {
    return this.host.settings;
  }

  private currentMetrics(): LayoutMetrics | null {
    return computeLayoutMetrics({
      readerWidth: this.readerEl.clientWidth,
      readerHeight: this.readerEl.clientHeight,
      columns: this.currentSettings.columns,
      columnGap: this.currentSettings.columnGap,
      showPageNumber: this.currentSettings.showPageNumber,
    });
  }

  private async renderFromFile(): Promise<void> {
    if (this.destroyed) {
      return;
    }
    if (this.renderTimer !== null) {
      window.clearTimeout(this.renderTimer);
      this.renderTimer = null;
    }

    const metrics = this.currentMetrics();
    if (!metrics) {
      // 面板当前不可见或过小，等 ResizeObserver 触发后再渲染。
      this.needsRender = true;
      return;
    }

    this.needsRender = false;
    const seq = ++this.renderSeq;
    const file = this.file;

    if (this.blocks === null) {
      this.showState("正在渲染多列阅读…");
    }

    let raw: string;
    try {
      raw = await this.app.vault.cachedRead(file);
    } catch (error) {
      if (!this.destroyed && seq === this.renderSeq) {
        this.reportError(error);
      }
      return;
    }
    if (this.destroyed || seq !== this.renderSeq || this.file !== file) {
      return;
    }

    const cache = this.app.metadataCache.getFileCache(file);
    // 元数据缓存存在但没有 frontmatterPosition 时传 0，避免把普通分隔线误判为 Frontmatter。
    const frontmatterEnd = cache ? (cache.frontmatterPosition?.end.offset ?? 0) : null;
    const body = stripFrontmatter(raw, frontmatterEnd);
    this.taskLines = findTaskLines(raw);
    this.taskLineSet = new Set(this.taskLines);

    const staging = document.createElement("div");
    staging.className = "markdown-rendered mcr-staging";
    staging.style.width = `${metrics.columnWidth}px`;

    const component = new Component();
    component.load();
    this.readerEl.append(staging);

    this.renderInFlight++;
    try {
      await MarkdownRenderer.render(this.app, body, staging, file.path, component);
    } catch (error) {
      component.unload();
      staging.remove();
      if (!this.destroyed && seq === this.renderSeq) {
        this.reportError(error);
      }
      return;
    } finally {
      this.renderInFlight = Math.max(0, this.renderInFlight - 1);
    }

    if (this.destroyed || seq !== this.renderSeq || this.file !== file) {
      component.unload();
      staging.remove();
      return;
    }

    this.enableTaskCheckboxes(staging);
    const blocks = this.collectTopLevelNodes(staging);
    staging.remove();

    const oldComponent = this.component;
    this.paginator.reset();
    this.component = component;
    this.blocks = blocks;

    if (!this.currentMetrics()) {
      // 渲染期间面板被隐藏：先清空旧内容，等重新可见后再分页。
      this.pagesEl.replaceChildren();
      this.showState("正在准备多列阅读…");
      oldComponent?.unload();
      return;
    }

    try {
      this.paginate();
    } finally {
      oldComponent?.unload();
    }
  }

  private enableTaskCheckboxes(root: HTMLElement): void {
    root.querySelectorAll<HTMLInputElement>("input.task-list-item-checkbox").forEach((checkbox) => {
      if (!checkbox.closest(".internal-embed")) {
        checkbox.disabled = false;
      }
    });
  }

  private collectTopLevelNodes(staging: HTMLElement): Node[] {
    const nodes: Node[] = [];
    for (const node of Array.from(staging.childNodes)) {
      if (node.nodeType === Node.TEXT_NODE) {
        if ((node.textContent ?? "").trim().length === 0) {
          node.parentNode?.removeChild(node);
          continue;
        }
        nodes.push(node);
      } else if (node.nodeType === Node.ELEMENT_NODE) {
        nodes.push(node);
      }
    }
    for (const node of nodes) {
      node.parentNode?.removeChild(node);
    }
    return nodes;
  }

  private handleResize(): void {
    if (this.destroyed || this.resizeRaf !== null) {
      return;
    }
    this.resizeRaf = requestAnimationFrame(() => {
      this.resizeRaf = null;
      if (this.destroyed) {
        return;
      }
      if (!this.currentMetrics()) {
        return;
      }
      if (this.needsRender) {
        this.needsRender = false;
        void this.renderFromFile();
        return;
      }
      if (this.renderInFlight > 0) {
        // 正在渲染的新内容完成后会按最新尺寸分页。
        return;
      }
      if (this.blocks !== null) {
        this.paginate();
      }
    });
  }

  private applyMetrics(metrics: LayoutMetrics): void {
    this.metrics = metrics;
    const style = this.readerEl.style;
    style.setProperty("--mcr-columns", String(metrics.columns));
    style.setProperty("--mcr-column-gap", `${metrics.columnGap}px`);
    style.setProperty("--mcr-reader-pad-x", `${metrics.readerPadX}px`);
    style.setProperty("--mcr-reader-pad-y", `${metrics.readerPadY}px`);
    style.setProperty("--mcr-page-gap", `${metrics.pageGap}px`);
    style.setProperty("--mcr-page-pad-x", `${metrics.pagePadX}px`);
    style.setProperty("--mcr-page-pad-y", `${metrics.pagePadY}px`);
    style.setProperty("--mcr-page-height", `${metrics.pageHeight}px`);
    style.setProperty("--mcr-content-height", `${metrics.contentHeight}px`);
    style.setProperty("--mcr-footer-height", `${metrics.footerHeight}px`);

    const settings = this.currentSettings;
    this.readerEl.classList.toggle("mcr-snap", settings.scrollSnap);
    this.readerEl.classList.toggle("mcr-show-rule", settings.showColumnRule);
    this.readerEl.classList.toggle("mcr-show-page-numbers", settings.showPageNumber);
  }

  private paginate(): void {
    if (this.destroyed || !this.readerEl.isConnected) {
      return;
    }
    const metrics = this.currentMetrics();
    if (!metrics) {
      return;
    }

    const position = this.capturePosition();
    this.applyMetrics(metrics);

    const blocks = this.blocks;
    if (blocks === null) {
      return;
    }
    if (blocks.length === 0) {
      this.headingAnchors = null;
      this.pagesEl.replaceChildren();
      this.showState("此笔记没有可显示的内容");
      return;
    }

    this.hideState();
    this.headingAnchors = null;
    try {
      this.paginator.paginate(this.pagesEl, blocks, {
        showPageNumber: this.currentSettings.showPageNumber,
      });
    } catch (error) {
      this.pagesEl.replaceChildren();
      this.reportError(error);
      return;
    }
    this.restorePosition(position);

    if (this.pendingNavigation !== null) {
      const pending = this.pendingNavigation;
      this.pendingNavigation = null;
      if (pending.line !== undefined) {
        this.scrollToHeadingByLine(pending.line);
      } else if (pending.fragment !== undefined) {
        this.scrollToHeading(pending.fragment);
      }
    }
    this.syncOutlineHighlight();
  }

  private getPageElements(): HTMLElement[] {
    return Array.from(this.pagesEl.children).filter(
      (child): child is HTMLElement =>
        child instanceof HTMLElement && child.classList.contains("mcr-page"),
    );
  }

  private getSnapTop(pageEl: HTMLElement): number {
    const readerRect = this.readerEl.getBoundingClientRect();
    const pageRect = pageEl.getBoundingClientRect();
    const padY = this.metrics?.readerPadY ?? READER_PAD_Y;
    return Math.max(0, pageRect.top - readerRect.top + this.readerEl.scrollTop - padY);
  }

  private capturePosition(): ReadingPosition | null {
    const pages = this.getPageElements();
    if (pages.length === 0) {
      return null;
    }
    const scrollTop = this.readerEl.scrollTop;
    let pageIndex = 0;
    for (let i = 0; i < pages.length; i++) {
      if (this.getSnapTop(pages[i]) <= scrollTop + 1) {
        pageIndex = i;
      } else {
        break;
      }
    }
    const snapTop = this.getSnapTop(pages[pageIndex]);
    return {
      pageIndex,
      offset: Math.max(0, scrollTop - snapTop),
    };
  }

  private restorePosition(position: ReadingPosition | null): void {
    if (!position) {
      this.readerEl.scrollTop = 0;
      return;
    }
    const pages = this.getPageElements();
    if (pages.length === 0) {
      return;
    }
    const pageIndex = Math.max(0, Math.min(position.pageIndex, pages.length - 1));
    const snapTop = this.getSnapTop(pages[pageIndex]);
    const maxScroll = Math.max(0, this.readerEl.scrollHeight - this.readerEl.clientHeight);
    const target = Math.max(0, Math.min(maxScroll, snapTop + position.offset));

    // 恢复精确位置时临时关闭 scroll-snap，避免浏览器把位置吸回页首。
    const wantSnap = this.currentSettings.scrollSnap;
    if (wantSnap) {
      this.readerEl.classList.remove("mcr-snap");
      if (this.snapRestoreRaf !== null) {
        cancelAnimationFrame(this.snapRestoreRaf);
      }
    }
    this.readerEl.scrollTop = target;
    if (wantSnap) {
      this.snapRestoreRaf = requestAnimationFrame(() => {
        this.snapRestoreRaf = null;
        if (!this.destroyed) {
          this.readerEl.classList.add("mcr-snap");
        }
      });
    }
  }

  private showState(message: string): void {
    this.stateEl.replaceChildren();
    this.stateEl.textContent = message;
    this.stateEl.hidden = false;
  }

  private hideState(): void {
    this.stateEl.hidden = true;
    this.stateEl.replaceChildren();
  }

  private reportError(error: unknown): void {
    console.error("Multi-Column Reading: 渲染失败", error);
    const message = error instanceof Error ? error.message : String(error);

    // 已有正常内容时保留旧内容，只给出通知。
    if (this.pagesEl.childElementCount > 0 && this.blocks !== null && this.blocks.length > 0) {
      new Notice(`多列阅读渲染失败：${message}`);
      return;
    }

    this.stateEl.replaceChildren();
    const text = document.createElement("span");
    text.textContent = `多列阅读渲染失败：${message}。`;
    const retry = document.createElement("button");
    retry.className = "mcr-retry";
    retry.textContent = "重试";
    retry.addEventListener("click", () => {
      void this.renderFromFile();
    });
    this.stateEl.append(text, retry);
    this.stateEl.hidden = false;
  }

  private handleKeyDown(event: KeyboardEvent): void {
    this.releaseOutlineLock();
    if (
      event.defaultPrevented ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      (event.key !== "PageDown" && event.key !== "PageUp")
    ) {
      return;
    }
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))
    ) {
      return;
    }
    const pages = this.getPageElements();
    if (pages.length === 0) {
      return;
    }
    const position = this.capturePosition();
    if (!position) {
      return;
    }
    const delta = event.key === "PageDown" ? 1 : -1;
    const targetIndex = Math.max(0, Math.min(pages.length - 1, position.pageIndex + delta));
    this.releaseOutlineLock();
    this.readerEl.scrollTo({ top: this.getSnapTop(pages[targetIndex]), behavior: "smooth" });
    event.preventDefault();
  }

  private handlePagesClick(event: MouseEvent): void {
    const target = event.target;
    if (!(target instanceof Element)) {
      return;
    }

    // 同笔记内的标题锚点：直接滚动到当前多列视图中的对应标题。
    const anchor = target.closest<HTMLAnchorElement>("a.internal-link");
    if (anchor && this.pagesEl.contains(anchor)) {
      const href = anchor.getAttribute("data-href") ?? anchor.getAttribute("href") ?? "";
      if (href.startsWith("#")) {
        const fragment = href.slice(1);
        if (this.scrollToHeading(fragment)) {
          event.preventDefault();
          event.stopPropagation();
        }
      }
      return;
    }

    const checkbox = target.closest<HTMLInputElement>("input.task-list-item-checkbox");
    if (!checkbox || !this.pagesEl.contains(checkbox)) {
      return;
    }
    if (checkbox.closest(".internal-embed")) {
      return;
    }

    const desired = checkbox.checked;
    const lineIndex = this.resolveTaskLine(checkbox);
    if (lineIndex === null) {
      checkbox.checked = !desired;
      return;
    }

    void this.app.vault
      .process(this.file, (data) => toggleTaskLine(data, lineIndex, desired))
      .catch((error) => {
        checkbox.checked = !desired;
        console.error("Multi-Column Reading: 更新任务状态失败", error);
        new Notice("更新任务状态失败");
      });
  }

  private resolveTaskLine(checkbox: HTMLInputElement): number | null {
    const rawLine =
      checkbox.getAttribute("data-line") ??
      checkbox.closest("[data-line]")?.getAttribute("data-line") ??
      null;
    if (rawLine !== null) {
      const parsed = Number.parseInt(rawLine, 10);
      if (Number.isInteger(parsed) && this.taskLineSet.has(parsed)) {
        return parsed;
      }
    }
    const boxes = Array.from(
      this.pagesEl.querySelectorAll<HTMLInputElement>("input.task-list-item-checkbox"),
    ).filter((box) => !box.closest(".internal-embed"));
    const index = boxes.indexOf(checkbox);
    return index >= 0 && index < this.taskLines.length ? this.taskLines[index] : null;
  }

  private scrollToHeading(fragment: string): boolean {
    const headingText = normalizeHeading(fragment);
    if (!headingText) {
      return false;
    }

    const anchors = this.getHeadingAnchors();
    const anchor = anchors.find((item) => normalizeHeading(item.heading.heading) === headingText);
    if (anchor) {
      this.jumpToAnchor(anchor);
      return true;
    }

    // 元数据尚未对应时，直接按渲染后的标题文本兜底匹配。
    const domTarget = this.getDomHeadings().find((heading) => {
      const text = heading.getAttribute("data-heading") ?? heading.textContent ?? "";
      return normalizeHeading(text) === headingText;
    });
    if (!domTarget) {
      return false;
    }
    const anchorByEl = anchors.find((item) => item.el === domTarget);
    if (anchorByEl) {
      this.jumpToAnchor(anchorByEl);
    } else {
      this.jumpToHeadingElement(domTarget);
    }
    return true;
  }

  private getDomHeadings(): HTMLElement[] {
    const headings = Array.from(
      this.pagesEl.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6"),
    ).filter((heading) => !heading.closest(".internal-embed"));
    if (headings.length > 0) {
      return headings;
    }
    return Array.from(
      this.pagesEl.querySelectorAll<HTMLElement>(
        ".el-h1, .el-h2, .el-h3, .el-h4, .el-h5, .el-h6",
      ),
    ).filter((heading) => !heading.closest(".internal-embed"));
  }

  /** 将元数据标题按顺序映射到分页后的 DOM 标题元素。 */
  private getHeadingAnchors(): HeadingAnchor[] {
    if (this.headingAnchors !== null) {
      return this.headingAnchors;
    }
    const cacheHeadings = this.app.metadataCache.getFileCache(this.file)?.headings ?? [];
    const domHeadings = this.getDomHeadings();
    if (cacheHeadings.length === 0 || domHeadings.length === 0) {
      this.headingAnchors = [];
      return this.headingAnchors;
    }

    const byText: HeadingAnchor[] = [];
    let cursor = 0;
    for (const heading of cacheHeadings) {
      const wanted = normalizeHeading(heading.heading);
      for (let i = cursor; i < domHeadings.length; i++) {
        const el = domHeadings[i];
        const text = el.getAttribute("data-heading") ?? el.textContent ?? "";
        if (normalizeHeading(text) === wanted) {
          byText.push({ heading, el });
          cursor = i + 1;
          break;
        }
      }
    }

    if (byText.length === cacheHeadings.length) {
      this.headingAnchors = byText;
    } else if (cacheHeadings.length === domHeadings.length) {
      // 标题文本可能因格式不同而不一致，此时按顺序一一对应。
      this.headingAnchors = cacheHeadings.map((heading, index) => ({
        heading,
        el: domHeadings[index],
      }));
    } else {
      this.headingAnchors = byText;
    }
    return this.headingAnchors;
  }

  private scrollToHeadingByLine(line: number): boolean {
    const anchors = this.getHeadingAnchors();
    if (anchors.length === 0) {
      return false;
    }
    let exact: HeadingAnchor | null = null;
    let nearest: HeadingAnchor | null = null;
    let nearestLine = -Infinity;
    for (const anchor of anchors) {
      const start = anchor.heading.position.start.line;
      if (start === line) {
        exact = anchor;
        break;
      }
      if (start <= line && start > nearestLine) {
        nearest = anchor;
        nearestLine = start;
      }
    }
    const target = exact ?? nearest;
    if (target === null) {
      return false;
    }
    this.jumpToAnchor(target);
    return true;
  }

  private jumpToAnchor(anchor: HeadingAnchor, smooth = true): void {
    const top = this.getHeadingScrollTop(anchor.el);
    if (top === null) {
      return;
    }
    this.flashHeading(anchor.el);
    this.lockOutlineHighlight(anchor.heading.position.end.line);
    this.scrollReaderTo(top, smooth);
  }

  private jumpToHeadingElement(el: HTMLElement, smooth = true): void {
    const top = this.getHeadingScrollTop(el);
    if (top === null) {
      return;
    }
    this.flashHeading(el);
    this.releaseOutlineLock();
    this.scrollReaderTo(top, smooth);
  }

  /** 跳转后短暂高亮目标标题，与 Obsidian 原生阅读视图的反馈一致。 */
  private flashHeading(el: HTMLElement): void {
    el.classList.add("is-flashing");
    window.setTimeout(() => {
      el.classList.remove("is-flashing");
    }, 1600);
  }

  private getHeadingScrollTop(el: HTMLElement): number | null {
    const pageEl = el.closest<HTMLElement>(".mcr-page");
    if (!pageEl) {
      return null;
    }
    if (!pageEl.classList.contains("mcr-page--auto")) {
      return this.getSnapTop(pageEl);
    }
    const readerRect = this.readerEl.getBoundingClientRect();
    const targetRect = el.getBoundingClientRect();
    const pagePadY = this.metrics?.pagePadY ?? 24;
    const readerPadY = this.metrics?.readerPadY ?? READER_PAD_Y;
    return Math.max(
      0,
      this.readerEl.scrollTop + (targetRect.top - readerRect.top) - pagePadY - readerPadY,
    );
  }

  private scrollReaderTo(top: number, smooth: boolean): void {
    const maxScroll = Math.max(0, this.readerEl.scrollHeight - this.readerEl.clientHeight);
    const clamped = Math.max(0, Math.min(maxScroll, top));
    this.readerEl.scrollTo({ top: clamped, behavior: smooth ? "smooth" : "auto" });
  }

  private lockOutlineHighlight(line: number): void {
    if (this.outlineLockTimer !== null) {
      window.clearTimeout(this.outlineLockTimer);
    }
    this.outlineLocked = true;
    this.outlineLockTimer = window.setTimeout(() => {
      this.outlineLockTimer = null;
      this.outlineLocked = false;
    }, 900);
    this.pushOutlineLine(line);
  }

  private releaseOutlineLock(): void {
    if (this.outlineLockTimer !== null) {
      window.clearTimeout(this.outlineLockTimer);
      this.outlineLockTimer = null;
    }
    this.outlineLocked = false;
  }

  private handleReaderScroll(): void {
    if (this.destroyed || this.outlineLocked || this.scrollSyncTimer !== null) {
      return;
    }
    this.scrollSyncTimer = window.setTimeout(() => {
      this.scrollSyncTimer = null;
      if (this.destroyed || this.outlineLocked) {
        return;
      }
      this.syncOutlineHighlight();
    }, 30);
  }

  /**
   * 根据当前滚动到的页面更新内置大纲的高亮标题。
   * 通过设置 MarkdownView.scroll 并触发 markdown-scroll 事件，
   * 复用 Obsidian 大纲自身的标题高亮与“跟随光标”逻辑。
   */
  private syncOutlineHighlight(): void {
    if (this.destroyed || this.outlineLocked) {
      return;
    }
    const pages = this.getPageElements();
    if (pages.length === 0) {
      return;
    }
    const anchors = this.getHeadingAnchors();
    if (anchors.length === 0) {
      return;
    }

    const scrollTop = this.readerEl.scrollTop;
    let pageIndex = 0;
    let bestDistance = Infinity;
    for (let i = 0; i < pages.length; i++) {
      const distance = Math.abs(this.getSnapTop(pages[i]) - scrollTop);
      if (distance < bestDistance) {
        bestDistance = distance;
        pageIndex = i;
      }
    }

    let target: HeadingAnchor | null = null;
    for (const anchor of anchors) {
      const pageEl = anchor.el.closest<HTMLElement>(".mcr-page");
      const anchorPage = pageEl ? pages.indexOf(pageEl) : -1;
      if (anchorPage < 0) {
        continue;
      }
      if (anchorPage === pageIndex) {
        target = anchor;
        break;
      }
      if (anchorPage < pageIndex) {
        target = anchor;
        continue;
      }
      break;
    }

    if (target === null) {
      this.pushOutlineLine(0);
      return;
    }
    this.pushOutlineLine(target.heading.position.end.line);
  }

  private pushOutlineLine(line: number): void {
    if (this.destroyed) {
      return;
    }
    const view = this.view as MarkdownViewWithScroll;
    view.scroll = line;
    this.app.workspace.trigger("markdown-scroll", view);
  }

  private handleEphemeralState(state: Record<string, unknown>): boolean {
    const lineValue = state.line;
    if (typeof lineValue === "number" && Number.isFinite(lineValue) && lineValue >= 0) {
      if (!this.scrollToHeadingByLine(lineValue)) {
        this.pendingNavigation = { line: lineValue };
      }
      return true;
    }
    const subpath = state.subpath;
    if (typeof subpath === "string" && subpath.startsWith("#") && !subpath.startsWith("#^")) {
      const fragment = subpath.slice(1);
      if (!this.scrollToHeading(fragment)) {
        this.pendingNavigation = { fragment };
      }
      return true;
    }
    return false;
  }

  /** 拦截大纲/快速导航对当前 MarkdownView 的跳转请求，改为滚动多列视图。 */
  private installViewHooks(): void {
    if (this.destroyed || this.hookedView === this.view) {
      return;
    }
    this.uninstallViewHooks();

    const view = this.view as MarkdownViewWithEphemeralState;
    const original = view.setEphemeralState;
    if (typeof original !== "function") {
      return;
    }
    this.hookedView = view;
    this.hookedOriginalSetEphemeralState = original;
    this.hookedHadOwnSetEphemeralState = Object.prototype.hasOwnProperty.call(
      view,
      "setEphemeralState",
    );
    const wrapper = (state?: unknown): void => {
      if (
        !this.destroyed &&
        state !== null &&
        typeof state === "object" &&
        this.handleEphemeralState(state as Record<string, unknown>)
      ) {
        return;
      }
      original.call(view, state);
    };
    this.hookedSetEphemeralState = wrapper;
    view.setEphemeralState = wrapper;
  }

  private uninstallViewHooks(): void {
    const view = this.hookedView as MarkdownViewWithEphemeralState | null;
    if (
      view !== null &&
      this.hookedSetEphemeralState !== null &&
      view.setEphemeralState === this.hookedSetEphemeralState
    ) {
      if (this.hookedHadOwnSetEphemeralState && this.hookedOriginalSetEphemeralState) {
        view.setEphemeralState = this.hookedOriginalSetEphemeralState;
      } else {
        delete (view as Partial<MarkdownViewWithEphemeralState>).setEphemeralState;
      }
    }
    this.hookedView = null;
    this.hookedSetEphemeralState = null;
    this.hookedOriginalSetEphemeralState = null;
    this.hookedHadOwnSetEphemeralState = false;
  }
}

function normalizeHeading(text: string): string {
  let decoded = text;
  try {
    decoded = decodeURIComponent(text);
  } catch {
    // 保留原始文本
  }
  return decoded.replace(/^#+/, "").trim().replace(/\s+/g, " ").toLowerCase();
}
