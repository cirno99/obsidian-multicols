import { App, Plugin, PluginSettingTab, Setting } from "obsidian";
import type { MultiColumnSettings } from "./layout";

export interface SettingsHost {
  settings: MultiColumnSettings;
  updateSettings(patch: Partial<MultiColumnSettings>): Promise<void>;
}

export class MultiColumnSettingTab extends PluginSettingTab {
  private readonly host: Plugin & SettingsHost;

  constructor(app: App, host: Plugin & SettingsHost) {
    super(app, host);
    this.host = host;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.replaceChildren();

    const title = document.createElement("h2");
    title.textContent = "多列阅读";
    containerEl.append(title);

    const intro = document.createElement("p");
    intro.textContent =
      "在任意 Markdown 笔记中运行命令“切换多列阅读模式”，或点击左侧边栏的多列图标。开启时会自动切到阅读视图；再次执行可退出并恢复原编辑模式。";
    containerEl.append(intro);

    new Setting(containerEl)
      .setName("每页栏数")
      .setDesc("每页最多显示的栏数；面板过窄时会自动减少栏数，保证每栏至少有可读宽度。")
      .addDropdown((dropdown) => {
        for (let count = 1; count <= 6; count++) {
          dropdown.addOption(String(count), `${count} 栏`);
        }
        dropdown.setValue(String(this.host.settings.columns));
        dropdown.onChange(async (value) => {
          await this.host.updateSettings({ columns: Number(value) });
        });
      });

    let gapTimer: number | null = null;
    new Setting(containerEl)
      .setName("栏间距")
      .setDesc("同一页内相邻两栏之间的距离（像素）。")
      .addSlider((slider) => {
        slider
          .setLimits(8, 120, 4)
          .setValue(this.host.settings.columnGap)
          .setDynamicTooltip()
          .onChange((value) => {
            if (gapTimer !== null) {
              window.clearTimeout(gapTimer);
            }
            gapTimer = window.setTimeout(() => {
              gapTimer = null;
              void this.host.updateSettings({ columnGap: value });
            }, 100);
          });
      });

    new Setting(containerEl)
      .setName("滚动吸附到页首")
      .setDesc("开启后，滚动停止时会自动对齐到某页的页首；关闭后按像素自由滚动。")
      .addToggle((toggle) => {
        toggle.setValue(this.host.settings.scrollSnap).onChange(async (value) => {
          await this.host.updateSettings({ scrollSnap: value });
        });
      });

    new Setting(containerEl)
      .setName("显示页码")
      .setDesc("在每页底部显示“当前页 / 总页数”。")
      .addToggle((toggle) => {
        toggle.setValue(this.host.settings.showPageNumber).onChange(async (value) => {
          await this.host.updateSettings({ showPageNumber: value });
        });
      });

    new Setting(containerEl)
      .setName("显示栏分隔线")
      .setDesc("在同一页的相邻两栏之间绘制分隔线。")
      .addToggle((toggle) => {
        toggle.setValue(this.host.settings.showColumnRule).onChange(async (value) => {
          await this.host.updateSettings({ showColumnRule: value });
        });
      });

    const tip = document.createElement("p");
    tip.textContent =
      "提示：多列阅读中可使用 PageUp / PageDown 按页翻动；鼠标滚轮或触控板拖动会沿竖直方向逐页滚动。";
    containerEl.append(tip);
  }
}
