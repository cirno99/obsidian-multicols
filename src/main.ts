import {
  MarkdownView,
  Notice,
  Plugin,
  TAbstractFile,
  TFile,
  WorkspaceLeaf,
  type MarkdownViewModeType,
} from "obsidian";
import { DEFAULT_SETTINGS, normalizeSettings, type MultiColumnSettings } from "./layout";
import { ReaderController } from "./reader-controller";
import { MultiColumnSettingTab, type SettingsHost } from "./settings-tab";

export default class MultiColumnReadingPlugin extends Plugin implements SettingsHost {
  settings: MultiColumnSettings = { ...DEFAULT_SETTINGS };

  private readonly controllers = new Map<WorkspaceLeaf, ReaderController>();
  private statusBarEl: HTMLElement | null = null;

  async onload(): Promise<void> {
    this.settings = normalizeSettings(await this.loadData());

    this.statusBarEl = this.addStatusBarItem();
    this.statusBarEl.classList.add("mcr-status");
    this.statusBarEl.style.display = "none";
    this.registerDomEvent(this.statusBarEl, "click", () => {
      void this.toggleForActiveLeaf();
    });

    this.addRibbonIcon("columns-2", "切换多列阅读模式", () => {
      void this.toggleForActiveLeaf();
    });

    this.addCommand({
      id: "toggle-multi-column-reading",
      name: "切换多列阅读模式",
      callback: () => {
        void this.toggleForActiveLeaf();
      },
    });

    this.addSettingTab(new MultiColumnSettingTab(this.app, this));

    this.registerEvent(
      this.app.workspace.on("layout-change", () => {
        this.syncControllers();
      }),
    );
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", () => {
        this.syncControllers();
        this.updateStatusBar();
      }),
    );
    this.registerEvent(
      this.app.workspace.on("file-open", () => {
        this.syncControllers();
      }),
    );
    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        this.onVaultModified(file);
      }),
    );
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        this.onVaultRenamed(file, oldPath);
      }),
    );
    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        this.onVaultDeleted(file);
      }),
    );

    this.app.workspace.onLayoutReady(() => {
      this.updateStatusBar();
    });
  }

  onunload(): void {
    const entries = Array.from(this.controllers.entries());
    this.controllers.clear();
    for (const [leaf, controller] of entries) {
      const previousMode = controller.previousMode;
      const previousSource = controller.previousSource;
      controller.destroy();
      if (previousMode !== "preview") {
        void this.restoreLeafMode(leaf, previousMode, previousSource);
      }
    }
  }

  async updateSettings(patch: Partial<MultiColumnSettings>): Promise<void> {
    this.settings = normalizeSettings({ ...this.settings, ...patch });
    await this.saveData(this.settings);
    for (const controller of this.controllers.values()) {
      controller.applySettings();
    }
    this.updateStatusBar();
  }

  private async toggleForActiveLeaf(): Promise<void> {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view) {
      new Notice("请先打开一个 Markdown 笔记");
      return;
    }
    const leaf = view.leaf;
    if (this.controllers.has(leaf)) {
      await this.disableController(leaf, true);
      return;
    }
    await this.enableForView(leaf, view);
  }

  private async enableForView(leaf: WorkspaceLeaf, initialView: MarkdownView): Promise<void> {
    const previousMode = initialView.getMode();
    const initialState = initialView.getState();
    const previousSource =
      typeof initialState.source === "boolean" ? initialState.source : undefined;

    if (previousMode !== "preview") {
      try {
        await setLeafMode(leaf, "preview");
      } catch (error) {
        console.error("Multi-Column Reading: 切换到阅读视图失败", error);
        new Notice("切换到阅读视图失败，无法开启多列阅读");
        return;
      }
    }

    const view = leaf.view;
    if (!(view instanceof MarkdownView) || !view.file) {
      if (previousMode !== "preview") {
        await this.restoreLeafMode(leaf, previousMode, previousSource);
      }
      new Notice("当前视图没有可多列阅读的 Markdown 文件");
      return;
    }

    const controller = new ReaderController(
      this,
      leaf,
      view,
      view.file,
      previousMode,
      previousSource,
    );
    if (!controller.attach()) {
      controller.destroy();
      if (previousMode !== "preview") {
        await this.restoreLeafMode(leaf, previousMode, previousSource);
      }
      new Notice("无法进入多列阅读模式：未找到阅读视图容器");
      return;
    }

    this.controllers.set(leaf, controller);
    controller.start();
    this.updateStatusBar();
  }

  private async disableController(leaf: WorkspaceLeaf, restoreMode: boolean): Promise<void> {
    const controller = this.controllers.get(leaf);
    if (!controller) {
      return;
    }
    this.controllers.delete(leaf);

    const previousMode = controller.previousMode;
    const previousSource = controller.previousSource;
    controller.destroy();
    this.updateStatusBar();

    if (restoreMode && previousMode !== "preview") {
      await this.restoreLeafMode(leaf, previousMode, previousSource);
    }
  }

  /** 同步各个多列阅读面板与当前叶子状态（模式切换、文件切换、面板关闭等）。 */
  private syncControllers(): void {
    let changed = false;
    for (const [leaf, controller] of Array.from(this.controllers.entries())) {
      const view = leaf.view;
      if (!(view instanceof MarkdownView) || view.getMode() !== "preview" || !view.file) {
        this.controllers.delete(leaf);
        controller.destroy();
        changed = true;
        continue;
      }
      if (controller.file !== view.file) {
        controller.setFile(view.file);
      }
      if (!controller.isAttached()) {
        controller.reattach();
      }
    }
    if (changed) {
      this.updateStatusBar();
    }
  }

  private onVaultModified(file: TAbstractFile): void {
    if (!(file instanceof TFile)) {
      return;
    }
    for (const controller of this.controllers.values()) {
      if (controller.file === file || controller.file.path === file.path) {
        controller.scheduleRender();
      }
    }
  }

  private onVaultRenamed(file: TAbstractFile, oldPath: string): void {
    if (!(file instanceof TFile)) {
      return;
    }
    for (const controller of this.controllers.values()) {
      if (controller.file === file || controller.file.path === oldPath) {
        controller.file = file;
        controller.scheduleRender(0);
      }
    }
  }

  private onVaultDeleted(file: TAbstractFile): void {
    if (!(file instanceof TFile)) {
      return;
    }
    for (const [leaf, controller] of Array.from(this.controllers.entries())) {
      if (controller.file === file || controller.file.path === file.path) {
        this.controllers.delete(leaf);
        controller.destroy();
      }
    }
    this.updateStatusBar();
  }

  private updateStatusBar(): void {
    const el = this.statusBarEl;
    if (!el) {
      return;
    }
    const activeLeaf = this.app.workspace.activeLeaf;
    const controller = activeLeaf ? this.controllers.get(activeLeaf) : undefined;
    if (!controller) {
      el.style.display = "none";
      return;
    }
    const columns = controller.getDisplayColumnCount() ?? this.settings.columns;
    el.style.display = "";
    el.textContent = `多列阅读 · ${columns} 栏`;
    el.title = "点击退出多列阅读模式";
    el.setAttribute("aria-label", "点击退出多列阅读模式");
  }

  private async restoreLeafMode(
    leaf: WorkspaceLeaf,
    mode: MarkdownViewModeType,
    source: boolean | undefined,
  ): Promise<void> {
    if (!(leaf.view instanceof MarkdownView) || leaf.view.getMode() === mode) {
      return;
    }
    try {
      const viewState = leaf.getViewState();
      const nextState: Record<string, unknown> = { ...(viewState.state ?? {}), mode };
      if (source !== undefined) {
        nextState.source = source;
      }
      viewState.state = nextState;
      await leaf.setViewState(viewState);
    } catch (error) {
      console.error("Multi-Column Reading: 恢复原视图模式失败", error);
    }
  }
}

async function setLeafMode(leaf: WorkspaceLeaf, mode: MarkdownViewModeType): Promise<void> {
  const viewState = leaf.getViewState();
  viewState.state = { ...(viewState.state ?? {}), mode };
  await leaf.setViewState(viewState);
}
