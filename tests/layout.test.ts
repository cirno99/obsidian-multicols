import { describe, expect, it } from "vitest";
import {
  DEFAULT_SETTINGS,
  computeLayoutMetrics,
  findTaskLines,
  normalizeSettings,
  stripFrontmatter,
  toggleTaskLine,
} from "../src/layout";

describe("normalizeSettings", () => {
  it("对空值或非法输入返回默认设置", () => {
    expect(normalizeSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(normalizeSettings("bad")).toEqual(DEFAULT_SETTINGS);
    expect(normalizeSettings({ columns: "3", scrollSnap: 1 })).toEqual(DEFAULT_SETTINGS);
  });

  it("将越界数值限制到合法范围", () => {
    const normalized = normalizeSettings({
      columns: 99,
      columnGap: -5,
      scrollSnap: false,
      showPageNumber: false,
      showColumnRule: false,
    });
    expect(normalized.columns).toBe(6);
    expect(normalized.columnGap).toBe(8);
    expect(normalized.scrollSnap).toBe(false);
    expect(normalized.showPageNumber).toBe(false);
    expect(normalized.showColumnRule).toBe(false);
  });

  it("保留合法设置", () => {
    expect(
      normalizeSettings({
        columns: 3,
        columnGap: 48,
        scrollSnap: false,
        showPageNumber: true,
        showColumnRule: false,
      }),
    ).toEqual({
      columns: 3,
      columnGap: 48,
      scrollSnap: false,
      showPageNumber: true,
      showColumnRule: false,
    });
  });
});

describe("computeLayoutMetrics", () => {
  it("尺寸过小时不分页", () => {
    expect(
      computeLayoutMetrics({
        readerWidth: 100,
        readerHeight: 100,
        columns: 2,
        columnGap: 32,
        showPageNumber: true,
      }),
    ).toBeNull();
  });

  it("计算常规桌面面板的页尺寸与栏宽", () => {
    const metrics = computeLayoutMetrics({
      readerWidth: 800,
      readerHeight: 800,
      columns: 2,
      columnGap: 32,
      showPageNumber: true,
    });
    expect(metrics).not.toBeNull();
    expect(metrics).toMatchObject({
      columns: 2,
      columnGap: 32,
      readerPadX: 0,
      readerPadY: 0,
      pageGap: 16,
      pagePadX: 24,
      pagePadY: 24,
      pageWidth: 800,
      pageHeight: 800,
      contentWidth: 752,
      contentHeight: 734,
      footerHeight: 18,
      borderWidth: 0,
    });
    expect(metrics!.columnWidth).toBeCloseTo((752 - 32) / 2);
  });

  it("关闭页码时内容区高度增加页码高度", () => {
    const withNumber = computeLayoutMetrics({
      readerWidth: 800,
      readerHeight: 800,
      columns: 2,
      columnGap: 32,
      showPageNumber: true,
    })!;
    const withoutNumber = computeLayoutMetrics({
      readerWidth: 800,
      readerHeight: 800,
      columns: 2,
      columnGap: 32,
      showPageNumber: false,
    })!;
    expect(withoutNumber.contentHeight - withNumber.contentHeight).toBe(withNumber.footerHeight);
  });

  it("窄面板下自动减少栏数，保证每栏最小宽度", () => {
    const metrics = computeLayoutMetrics({
      readerWidth: 400,
      readerHeight: 700,
      columns: 3,
      columnGap: 32,
      showPageNumber: false,
    });
    expect(metrics).not.toBeNull();
    expect(metrics!.columns).toBe(2);
    expect(metrics!.columnWidth).toBeGreaterThanOrEqual(160);
    expect(metrics!.contentWidth).toBe(368);
    expect(metrics!.columnWidth).toBe(168);
    expect(metrics!.pageHeight).toBe(700);
    expect(metrics!.pagePadX).toBe(16);
    expect(metrics!.pagePadY).toBe(16);
    expect(metrics!.contentHeight).toBe(668);
  });

  it("中等宽度面板会按最小栏宽限制栏数", () => {
    const metrics = computeLayoutMetrics({
      readerWidth: 720,
      readerHeight: 800,
      columns: 4,
      columnGap: 32,
      showPageNumber: true,
    })!;
    expect(metrics.columns).toBe(3);
    expect(metrics.columnWidth).toBeGreaterThanOrEqual(160);
  });

  it("极矮面板仍保持最小页高", () => {
    const metrics = computeLayoutMetrics({
      readerWidth: 800,
      readerHeight: 200,
      columns: 2,
      columnGap: 32,
      showPageNumber: true,
    })!;
    expect(metrics.pageHeight).toBe(320);
  });
});

describe("stripFrontmatter", () => {
  it("剥离 YAML Frontmatter", () => {
    expect(stripFrontmatter("---\ntitle: 测试\n---\n# 正文\n")).toBe("# 正文\n");
  });

  it("支持 CRLF 与 BOM", () => {
    const content = "\uFEFF---\r\ntitle: 测试\r\n---\r\n\r\n正文";
    expect(stripFrontmatter(content)).toBe("正文");
  });

  it("优先使用元数据给出的结束偏移", () => {
    const content = "---\ntitle: 测试\n---\n# 正文";
    const bodyStart = content.indexOf("# 正文");
    expect(stripFrontmatter(content, bodyStart)).toBe("# 正文");
    expect(stripFrontmatter(content, bodyStart - 1)).toBe("# 正文");
  });

  it("没有 Frontmatter 时保持原样", () => {
    expect(stripFrontmatter("# 标题\n\n正文")).toBe("# 标题\n\n正文");
    expect(stripFrontmatter("正文\n---\n分隔线")).toBe("正文\n---\n分隔线");
  });

  it("结束偏移为 0 表示缓存明确判定没有 Frontmatter", () => {
    const content = "---\n普通内容\n---\n后续";
    expect(stripFrontmatter(content, 0)).toBe(content);
  });
});

describe("findTaskLines 与 toggleTaskLine", () => {
  const content = [
    "---",
    "title: test",
    "---",
    "- [ ] first",
    "  - [x] nested",
    "> - [ ] quoted",
    "```md",
    "- [ ] in code",
    "```",
    "1. [x] ordered",
  ].join("\n");

  it("找出任务行并跳过代码块", () => {
    expect(findTaskLines(content)).toEqual([3, 4, 5, 9]);
  });

  it("可以完成与取消任务", () => {
    const done = toggleTaskLine(content, 3, true);
    expect(done.split("\n")[3]).toBe("- [x] first");
    const undone = toggleTaskLine(done, 3, false);
    expect(undone.split("\n")[3]).toBe("- [ ] first");
    expect(toggleTaskLine(undone, 9, false).split("\n")[9]).toBe("1. [ ] ordered");
  });

  it("保留 CRLF 换行符", () => {
    const crlf = "- [ ] a\r\n- [ ] b\r\n";
    const updated = toggleTaskLine(crlf, 1, true);
    expect(updated).toBe("- [ ] a\r\n- [x] b\r\n");
  });

  it("非任务行或越界行号保持不变", () => {
    expect(toggleTaskLine(content, 0, true)).toBe(content);
    expect(toggleTaskLine(content, 999, true)).toBe(content);
    expect(toggleTaskLine(content, -1, true)).toBe(content);
  });
});
