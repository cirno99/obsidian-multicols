/**
 * 纯计算逻辑：设置归一化、分页尺寸计算、Frontmatter 剥离与任务行处理。
 * 该文件不依赖 Obsidian 运行时，便于单元测试。
 */

export interface MultiColumnSettings {
  /** 每页期望的栏数（窄面板下会自动减少以保证可读宽度）。 */
  columns: number;
  /** 同一页内相邻两栏的间距（像素）。 */
  columnGap: number;
  /** 是否在竖向滚动时吸附到页首。 */
  scrollSnap: boolean;
  /** 是否在每页底部显示页码。 */
  showPageNumber: boolean;
  /** 是否显示栏分隔线。 */
  showColumnRule: boolean;
}

export const DEFAULT_SETTINGS: MultiColumnSettings = {
  columns: 2,
  columnGap: 32,
  scrollSnap: true,
  showPageNumber: true,
  showColumnRule: true,
};

export const MIN_READER_WIDTH = 140;
export const MIN_READER_HEIGHT = 140;
export const MIN_COLUMN_WIDTH = 160;
/** 页面不再使用可见边框，仅保留内容内边距与页间距。 */
export const BORDER_WIDTH = 0;
export const FOOTER_HEIGHT = 18;
export const READER_PAD_X = 0;
export const READER_PAD_Y = 0;
export const PAGE_GAP = 16;
export const PAGE_PAD_X = 24;
export const PAGE_PAD_Y = 24;
export const MIN_PAGE_HEIGHT = 320;

function clampInt(value: number, min: number, max: number): number {
  const rounded = Math.round(Number.isFinite(value) ? value : min);
  return Math.max(min, Math.min(max, rounded));
}

function clampNumber(value: number, min: number, max: number): number {
  const safe = Number.isFinite(value) ? value : min;
  return Math.max(min, Math.min(max, safe));
}

/** 将持久化数据或外部输入归一化为合法设置。 */
export function normalizeSettings(raw: unknown): MultiColumnSettings {
  const data = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const columns = typeof data.columns === "number" ? data.columns : DEFAULT_SETTINGS.columns;
  const columnGap = typeof data.columnGap === "number" ? data.columnGap : DEFAULT_SETTINGS.columnGap;
  return {
    columns: clampInt(columns, 1, 6),
    columnGap: clampInt(columnGap, 8, 120),
    scrollSnap: typeof data.scrollSnap === "boolean" ? data.scrollSnap : DEFAULT_SETTINGS.scrollSnap,
    showPageNumber:
      typeof data.showPageNumber === "boolean" ? data.showPageNumber : DEFAULT_SETTINGS.showPageNumber,
    showColumnRule:
      typeof data.showColumnRule === "boolean" ? data.showColumnRule : DEFAULT_SETTINGS.showColumnRule,
  };
}

export interface LayoutInput {
  readerWidth: number;
  readerHeight: number;
  columns: number;
  columnGap: number;
  showPageNumber: boolean;
}

export interface LayoutMetrics {
  /** 实际生效的栏数（可能因面板过窄而少于设置值）。 */
  columns: number;
  columnGap: number;
  columnWidth: number;
  readerPadX: number;
  readerPadY: number;
  pageGap: number;
  pagePadX: number;
  pagePadY: number;
  pageWidth: number;
  pageHeight: number;
  contentWidth: number;
  contentHeight: number;
  footerHeight: number;
  borderWidth: number;
}

/**
 * 根据阅读区域尺寸计算单页与单栏尺寸。
 * 每页固定为一屏高，多页沿竖直方向排列；页内内容按栏横向流动。
 */
export function computeLayoutMetrics(input: LayoutInput): LayoutMetrics | null {
  const { readerWidth, readerHeight } = input;
  if (!Number.isFinite(readerWidth) || !Number.isFinite(readerHeight)) {
    return null;
  }
  if (readerWidth < MIN_READER_WIDTH || readerHeight < MIN_READER_HEIGHT) {
    return null;
  }

  const requestedColumns = clampInt(input.columns, 1, 6);
  const requestedGap = clampNumber(input.columnGap, 0, 200);

  const readerPadX = READER_PAD_X;
  const readerPadY = READER_PAD_Y;
  const pageGap = PAGE_GAP;
  // 尽量贴近 Obsidian 原生阅读视图的留白，避免每页四周出现双层边距。
  const pagePadX = readerWidth < 560 ? 16 : PAGE_PAD_X;
  const pagePadY = readerWidth < 560 ? 16 : PAGE_PAD_Y;

  const pageWidth = readerWidth - readerPadX * 2;
  const pageHeight = Math.max(MIN_PAGE_HEIGHT, readerHeight - readerPadY * 2);
  const contentWidth = pageWidth - pagePadX * 2 - BORDER_WIDTH * 2;
  if (contentWidth < 60) {
    return null;
  }

  // 窄面板下自动减少栏数，保证每栏至少保留 MIN_COLUMN_WIDTH。
  const maxColumns = Math.max(
    1,
    Math.floor((contentWidth + requestedGap) / (MIN_COLUMN_WIDTH + requestedGap)),
  );
  const columns = Math.min(requestedColumns, maxColumns);
  const columnGap = columns > 1 ? requestedGap : 0;
  const columnWidth = (contentWidth - (columns - 1) * columnGap) / columns;
  if (columnWidth <= 0) {
    return null;
  }

  const contentHeight =
    pageHeight -
    pagePadY * 2 -
    BORDER_WIDTH * 2 -
    (input.showPageNumber ? FOOTER_HEIGHT : 0);
  if (contentHeight < 60) {
    return null;
  }

  return {
    columns,
    columnGap,
    columnWidth,
    readerPadX,
    readerPadY,
    pageGap,
    pagePadX,
    pagePadY,
    pageWidth,
    pageHeight,
    contentWidth,
    contentHeight,
    footerHeight: FOOTER_HEIGHT,
    borderWidth: BORDER_WIDTH,
  };
}

/**
 * 去掉文件开头的 YAML Frontmatter。
 * @param content 文件完整内容
 * @param frontmatterEndOffset Obsidian 元数据缓存给出的 Frontmatter 结束偏移（可选）
 */
export function stripFrontmatter(content: string, frontmatterEndOffset?: number | null): string {
  let text = content;
  let bomOffset = 0;
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
    bomOffset = 1;
  }

  if (typeof frontmatterEndOffset === "number" && Number.isFinite(frontmatterEndOffset)) {
    // 0 表示元数据缓存明确告知“没有 Frontmatter”，此时不再走正则猜测。
    if (frontmatterEndOffset <= 0) {
      return text;
    }
    if (frontmatterEndOffset >= bomOffset && frontmatterEndOffset <= content.length) {
      return text.slice(frontmatterEndOffset - bomOffset).replace(/^(?:\r?\n)+/, "");
    }
  }

  const match = /^---[ \t]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(text);
  if (match) {
    return text.slice(match[0].length).replace(/^(?:\r?\n)+/, "");
  }
  return text;
}

/** 匹配任务列表行，允许缩进、引用块前缀、无序/有序列表。 */
const TASK_LINE_RE = /^(\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+\[)([ xX])(\])(?=\s|$)/;

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;

/** 找出 Markdown 源文本中所有任务行的行号（0 起始，跳过围栏代码块）。 */
export function findTaskLines(content: string): number[] {
  const lines = content.split(/\r?\n/);
  const result: number[] = [];
  let fenceChar: string | null = null;
  let fenceLength = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = FENCE_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (fenceChar === null) {
        fenceChar = marker[0];
        fenceLength = marker.length;
        continue;
      }
      if (marker[0] === fenceChar && marker.length >= fenceLength) {
        fenceChar = null;
        fenceLength = 0;
        continue;
      }
    }
    if (fenceChar !== null) {
      continue;
    }
    if (TASK_LINE_RE.test(line)) {
      result.push(i);
    }
  }
  return result;
}

/** 将指定行号的任务行改为完成/未完成；如果不是任务行则原样返回。 */
export function toggleTaskLine(content: string, lineIndex: number, checked: boolean): string {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/);
  if (lineIndex < 0 || lineIndex >= lines.length) {
    return content;
  }
  const line = lines[lineIndex];
  if (!TASK_LINE_RE.test(line)) {
    return content;
  }
  const updated = line.replace(
    TASK_LINE_RE,
    (_match, prefix: string, _state: string, suffix: string) =>
      `${prefix}${checked ? "x" : " "}${suffix}`,
  );
  if (updated === line) {
    return content;
  }
  lines[lineIndex] = updated;
  return lines.join(eol);
}
