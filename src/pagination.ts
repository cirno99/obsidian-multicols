/**
 * 分页 DOM 构建逻辑。
 *
 * 每一页是一个固定高度的 CSS 多栏容器（column-count + column-fill: auto）：
 * 内容在页内从第一栏流向最后一栏，超出最后一栏时说明当前块放不下，
 * 将该块移到下一页。页容器在竖直方向依次排列，由阅读容器统一竖向滚动。
 *
 * 对于单个超长列表，会按“一页能放下的最大条目数”拆成多个列表块，
 * 使每个块仍能落在固定高度的页面内；拆分可逆，重新分页时先还原再重排。
 */

export interface PageElements {
  pageEl: HTMLElement;
  innerEl: HTMLElement;
  contentEl: HTMLElement;
  footerEl: HTMLElement;
  markerEl: HTMLElement;
  /** 该页是否为“超高页”：单个块即使拆分或独占一页也放不下时，允许页面高度自适应。 */
  auto: boolean;
  /** 本页已放置的顶层块，用于判断末尾标题是否应随下一块换页。 */
  blocks: Node[];
}

export interface PaginateOptions {
  showPageNumber: boolean;
}

interface ListSplitChunk {
  block: Element;
  list: Element;
}

interface ListSplitRecord {
  masterBlock: Element;
  originalList: Element;
  chunks: ListSplitChunk[];
}

function createPage(): PageElements {
  const pageEl = document.createElement("section");
  pageEl.className = "mcr-page";

  const innerEl = document.createElement("div");
  innerEl.className = "mcr-page-inner";

  const contentEl = document.createElement("div");
  contentEl.className = "mcr-page-content markdown-rendered";

  const footerEl = document.createElement("div");
  footerEl.className = "mcr-page-footer";
  footerEl.setAttribute("aria-hidden", "true");

  const markerEl = document.createElement("div");
  markerEl.className = "mcr-page-end-marker";
  markerEl.setAttribute("aria-hidden", "true");

  contentEl.append(markerEl);
  innerEl.append(contentEl, footerEl);
  pageEl.append(innerEl);

  return {
    pageEl,
    innerEl,
    contentEl,
    footerEl,
    markerEl,
    auto: false,
    blocks: [],
  };
}

/** 测量哨兵是否仍落在当前页的可见多栏区域内。 */
function fitsInPage(page: PageElements): boolean {
  const markerRect = page.markerEl.getBoundingClientRect();
  const contentRect = page.contentEl.getBoundingClientRect();
  const tolerance = 1;
  // 哨兵宽度为 0：只要它的左边界越过了内容区右边界（进入溢出栏），
  // 就说明当前内容已经超出本页的 N 栏。使用严格小于可避免栏间距为 0 时误判。
  return (
    markerRect.left >= contentRect.left - tolerance &&
    markerRect.left < contentRect.right - 0.5 &&
    markerRect.top >= contentRect.top - tolerance &&
    markerRect.bottom <= contentRect.bottom + tolerance
  );
}

/** 判断顶层节点是否为标题（用于避免标题孤零零地留在页尾）。 */
export function isHeadingNode(node: Node): boolean {
  if (!(node instanceof Element)) {
    return false;
  }
  const tag = node.tagName.toLowerCase();
  if (/^h[1-6]$/.test(tag)) {
    return true;
  }
  for (let level = 1; level <= 6; level++) {
    if (node.classList.contains(`el-h${level}`)) {
      return true;
    }
  }
  return false;
}

interface ListStructure {
  /** 外层包装元素（如 Obsidian 的 .el-ul / .el-ol），列表本身直接作为顶层块时为 null。 */
  wrapper: Element | null;
  list: Element;
}

/** 仅接受“自身是列表”或“只包裹一个列表的顶层块”，避免误拆复杂容器。 */
function getListStructure(node: Element): ListStructure | null {
  const tag = node.tagName;
  if (tag === "UL" || tag === "OL") {
    return { wrapper: null, list: node };
  }
  if (node.children.length !== 1) {
    return null;
  }
  const onlyChild = node.children[0];
  if (onlyChild.tagName === "UL" || onlyChild.tagName === "OL") {
    return { wrapper: node, list: onlyChild };
  }
  return null;
}

function getOrderedStart(list: Element): number {
  const raw = list.getAttribute("start");
  if (raw !== null) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return 1;
}

/**
 * 可复用的分页器。同一批内容反复分页（窗口缩放、设置变化）时复用同一个实例，
 * 以便还原上一次对超长列表做的拆分。
 */
export class Paginator {
  private splitRecords: ListSplitRecord[] = [];
  private readonly chunkBlocks = new WeakSet<Element>();

  /** 丢弃上一次分页的拆分记录（内容将被整体替换时调用）。 */
  reset(): void {
    this.splitRecords = [];
  }

  /** 将上一次拆出的列表块还原回原始列表，保证源块可再次参与分页。 */
  private restoreSplits(): void {
    for (const record of this.splitRecords) {
      for (const chunk of record.chunks) {
        const items = Array.from(chunk.list.children);
        for (const item of items) {
          record.originalList.append(item);
        }
        chunk.block.remove();
      }
    }
    this.splitRecords = [];
  }

  /**
   * 将按原始顺序排列的顶层块分配到多页中。
   * @param host 页容器（会被清空后重新填充）
   * @param blocks 源顺序的顶层块（会被移动到页容器中）
   */
  paginate(host: HTMLElement, blocks: Node[], options: PaginateOptions): PageElements[] {
    this.restoreSplits();
    host.replaceChildren();

    for (const node of blocks) {
      if (node instanceof Element) {
        node.classList.remove("mcr-allow-split");
      }
    }

    if (blocks.length === 0) {
      return [];
    }

    const pages: PageElements[] = [];
    let page = createPage();
    host.append(page.pageEl);
    pages.push(page);

    let pending: Node[] = [];
    let blockIndex = 0;
    let safety = 0;
    let maxSteps = blocks.length * 4 + 100;

    const startNewPage = (): void => {
      page = createPage();
      host.append(page.pageEl);
      pages.push(page);
    };

    const markAutoPage = (targetPage: PageElements): void => {
      targetPage.auto = true;
      targetPage.pageEl.classList.add("mcr-page--auto");
    };

    /**
     * 尝试把当前页上的超长列表拆分为多个列表块：
     * 第一块留在当前页，其余块排入 pending。
     * 返回 true 表示已处理（第一块已放到页面中）。
     */
    const trySplitAndPlace = (targetPage: PageElements, targetNode: Node): boolean => {
      if (!(targetNode instanceof Element) || this.chunkBlocks.has(targetNode)) {
        return false;
      }
      const chunks = this.trySplitListBlock(targetNode, targetPage);
      if (!chunks || chunks.length === 0) {
        return false;
      }
      const first = chunks.shift()!;
      if (fitsInPage(targetPage)) {
        targetPage.blocks.push(first);
      } else {
        markAutoPage(targetPage);
        targetPage.blocks.push(first);
      }
      if (chunks.length > 0) {
        // 拆分可能产生大量页内列表块，相应放宽循环次数上限。
        maxSteps += chunks.length * 4 + 20;
        pending = [...chunks, ...pending];
      }
      return true;
    };

    while (blockIndex < blocks.length || pending.length > 0) {
      if (++safety > maxSteps) {
        throw new Error("分页失败：分页循环次数超出上限");
      }

      if (page.auto) {
        startNewPage();
      }

      const node = pending.length > 0 ? pending.shift()! : blocks[blockIndex++];
      page.contentEl.insertBefore(node, page.markerEl);

      if (fitsInPage(page)) {
        page.blocks.push(node);
        continue;
      }

      // 空页都放不下：先尝试允许块内部跨栏拆分；列表则进一步按条目拆成多块。
      if (page.blocks.length === 0) {
        if (node instanceof Element) {
          node.classList.add("mcr-allow-split");
        }
        if (fitsInPage(page)) {
          page.blocks.push(node);
          continue;
        }
        if (trySplitAndPlace(page, node)) {
          continue;
        }
        // 拆分失败时 node 已恢复在原位；再次检查以兼容包装差异。
        if (fitsInPage(page)) {
          page.blocks.push(node);
          continue;
        }
        markAutoPage(page);
        page.blocks.push(node);
        continue;
      }

      // 当前页已有内容，把当前块挪到下一页；末尾连续的标题一并带过去。
      page.contentEl.removeChild(node);
      const trailingHeadings: Node[] = [];
      while (page.blocks.length > 0 && isHeadingNode(page.blocks[page.blocks.length - 1])) {
        const heading = page.blocks.pop()!;
        page.contentEl.removeChild(heading);
        trailingHeadings.unshift(heading);
      }

      if (page.blocks.length === 0) {
        // 当前页原本只有标题：在本页内尝试拆分/超高页，避免标题与内容无限换页。
        for (const heading of trailingHeadings) {
          page.contentEl.insertBefore(heading, page.markerEl);
          page.blocks.push(heading);
        }
        page.contentEl.insertBefore(node, page.markerEl);
        if (node instanceof Element) {
          node.classList.add("mcr-allow-split");
        }
        if (fitsInPage(page)) {
          page.blocks.push(node);
          continue;
        }
        if (trySplitAndPlace(page, node)) {
          continue;
        }
        if (fitsInPage(page)) {
          page.blocks.push(node);
          continue;
        }
        markAutoPage(page);
        page.blocks.push(node);
        continue;
      }

      // 当前页保留已有内容，新开一页承载标题与当前块。
      startNewPage();
      pending = [...trailingHeadings, node, ...pending];
    }

    const total = pages.length;
    for (let i = 0; i < total; i++) {
      const current = pages[i];
      current.markerEl.remove();
      current.pageEl.dataset.pageIndex = String(i);
      current.pageEl.setAttribute("aria-label", `第 ${i + 1} 页，共 ${total} 页`);
      current.footerEl.textContent = options.showPageNumber ? `${i + 1} / ${total}` : "";
    }

    return pages;
  }

  /**
   * 将超长列表按“当前页可容纳的最大条目数”拆成多个列表块。
   * 成功时返回所有新块的顺序数组，其中第一个块已插入当前页；失败时恢复原块并返回 null。
   */
  private trySplitListBlock(node: Element, page: PageElements): Element[] | null {
    const structure = getListStructure(node);
    if (!structure) {
      return null;
    }
    if (structure.list.tagName === "OL" && structure.list.hasAttribute("reversed")) {
      // 逆序有序列表的编号规则较特殊，不做拆分，走超高页兜底。
      return null;
    }
    const children = Array.from(structure.list.children);
    if (children.length === 0 || children.some((child) => child.tagName !== "LI")) {
      // 含有非 li 子元素的列表不拆分，走超高页兜底。
      return null;
    }
    const items = children as HTMLElement[];

    // 先把原块从当前页移出，稍后测量候选块；失败时再放回。
    node.remove();

    const wrapperShell = structure.wrapper
      ? (structure.wrapper.cloneNode(false) as Element)
      : null;
    const listTag = structure.list.tagName;
    const originalStart = listTag === "OL" ? getOrderedStart(structure.list) : 1;

    const makeShell = (offset: number): ListSplitChunk => {
      const listClone = structure.list.cloneNode(false) as Element;
      if (listTag === "OL" && offset > 0) {
        listClone.setAttribute("start", String(originalStart + offset));
      }
      let block: Element;
      if (wrapperShell) {
        block = wrapperShell.cloneNode(false) as Element;
        block.append(listClone);
      } else {
        block = listClone;
      }
      block.classList.add("mcr-allow-split");
      this.chunkBlocks.add(block);
      return { block, list: listClone };
    };

    const candidate = makeShell(0);
    page.contentEl.insertBefore(candidate.block, page.markerEl);

    // 先把所有 li 从原列表移出（保留节点本身），用候选块做二分测量。
    for (const item of items) {
      item.remove();
    }
    const setCandidateCount = (count: number): void => {
      candidate.list.replaceChildren();
      for (let i = 0; i < count; i++) {
        candidate.list.append(items[i]);
      }
    };

    let low = 0;
    let high = items.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      setCandidateCount(mid);
      if (fitsInPage(page)) {
        low = mid;
      } else {
        high = mid - 1;
      }
    }

    if (low === 0 || low === items.length) {
      // 无法容纳哪怕一个条目，或整个列表在候选块中可容纳：恢复原块由调用方兜底。
      setCandidateCount(0);
      candidate.block.remove();
      for (const item of items) {
        structure.list.append(item);
      }
      page.contentEl.insertBefore(node, page.markerEl);
      return null;
    }

    // 以 low 为块大小创建全部新列表块。
    setCandidateCount(0);
    const entries: ListSplitChunk[] = [];
    let offset = 0;
    while (offset < items.length) {
      const shell = offset === 0 ? candidate : makeShell(offset);
      const count = Math.min(low, items.length - offset);
      for (let i = offset; i < offset + count; i++) {
        shell.list.append(items[i]);
      }
      entries.push(shell);
      offset += count;
    }

    this.splitRecords.push({
      masterBlock: node,
      originalList: structure.list,
      chunks: entries,
    });

    return entries.map((entry) => entry.block);
  }
}

/** 一次性分页辅助函数（内部创建新的分页器）。 */
export function paginateBlocks(
  host: HTMLElement,
  blocks: Node[],
  options: PaginateOptions,
): PageElements[] {
  return new Paginator().paginate(host, blocks, options);
}
