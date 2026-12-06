/**
 * 切片策略——纯函数，零 Prisma / 零框架依赖，可单测。
 *
 * ## 相对 zhilu-weima 的两处改造
 *
 * 1. **代码块原子化**（本项目新增）
 *    zhilu 的语料是 JD 与培养方案，没有代码。技术书 60% 的字面量是代码，
 *    而代码块被切断后向量是纯粹的噪音：实测固定长度切块（500 字 / 80 重叠）时，
 *    373 个块里有 175 个（46.9%）含被切断的代码块。
 *
 *    本实现的原则：**一旦进入 ``` 围栏，就一路吃到配对的 ``` 为止**，
 *    标题在这期间不生效，长度上限也不生效（宁可块长超限，不可代码残缺）。
 *
 * 2. **章节树而非平铺**（本项目新增）
 *    zhilu 的 Document 是平铺的一层；书的标题是有层级的（章 / 节 / 小节），
 *    检索结果必须能告诉用户「3.2 复合优先于继承」而不只是「3.2」。
 *    故切块同时产出标题链 path 与层级 depth。
 *
 * ## 切块粒度
 *
 * 一级颗粒 = 一个章节节点（markdown `##` 及以下，或 `#` 如果书不分章）。
 * 单个章节过长时，再按空行分段合并到 TARGET_CHARS 附近——
 * 但**代码块永不作为切分点**。
 */

import type { ChunkKind, DocKind } from '@bok/contracts';

/** 一条待入库切片（尚未生成向量） */
export interface DraftChunk {
  content: string;
  kind: ChunkKind;
  /** 代码块的语言标记（kind=code 时有值） */
  lang: string | null;
  /** 该切片在其所属章节内的序号（从 0 起） */
  ordinal: number;
}

/** 一个章节节点：切块的中间产物 */
export interface DraftSection {
  /** 书内编号，如 `3.2` */
  code: string;
  title: string;
  /** 标题链，根到本节点（含本节点） */
  path: string[];
  depth: number;
  kind: DocKind;
  /** 正文起始字符在全书中的偏移 */
  charOffset: number;
  chunks: DraftChunk[];
}

/** 段落合并目标长度（字符）。超过则另起一块，不切断单个段落 */
const TARGET_CHARS = 800;

/** 单个章节超过这个长度才二次切分（很短的小节不必切） */


/** Markdown 标题行：`# 标题` / `## 3.2 标题`，行尾可带 `{#anchor}` */
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*$/;

/** ``` 围栏开始 / 结束（可带语言标记，允许 ~~~ 写法） */
const FENCE_RE = /^(\s*)(`{3,}|~{3,})(.*)$/;

/** 从标题里剥出编号：`3.2 复合优先于继承` → { code: '3.2', title: '复合优先于继承' } */
function splitCodeAndTitle(raw: string): { code: string | null; title: string } {
  // 去掉行尾的 {#anchor} 与常见装饰
  const cleaned = raw.replace(/\s*\{#[^}]*\}\s*$/, '').trim();
  // 编号形态：3 / 3.2 / 3.2.1 / A.1 / 附录A / 第3章
  const m = cleaned.match(/^([0-9]+(?:\.[0-9]+)*|[A-Z](?:\.[0-9]+)*)\s+(.+)$/);
  if (m) return { code: m[1], title: m[2].trim() };
  // `第3章 xxx`：编号取 3，标题保留「第3章 xxx」原样——
  // 中文书里「第3章」是读者认路的一部分，剥掉后面包屑只剩「类与接口」，反而更难定位
  const cn = cleaned.match(/^第\s*([0-9]+)\s*[章节]\s*(.*)$/);
  if (cn) return { code: cn[1], title: cleaned };
  // `附录A xxx`
  const ap = cleaned.match(/^附录\s*([A-Z])\s*(.*)$/);
  if (ap) return { code: ap[1], title: cleaned };
  return { code: null, title: cleaned };
}

/**
 * 把一节正文切成切片。
 *
 * 核心不变式：**代码围栏（``` / ~~~）内的内容永不被切开**。
 * 实现方式是把正文先扫成「原子段」序列——代码块是一个原子段，普通段落是另一个——
 * 再把原子段按 TARGET_CHARS 合并。这样"不切代码"是结构保证，不是事后修补。
 */
function sliceSection(body: string, sectionTitle: string): DraftChunk[] {
  const lines = body.split('\n');
  const atoms: Array<{ text: string; kind: ChunkKind; lang: string | null }> = [];

  let buf: string[] = [];
  let fence: { marker: string; lang: string } | null = null;
  let fenceBuf: string[] = [];

  const flushText = () => {
    if (buf.length === 0) return;
    const text = buf.join('\n').trim();
    buf = [];
    if (!text) return;
    // 表格：连续以 | 开头的行
    const isTable = text.split('\n').every((l) => l.trim().startsWith('|') || !l.trim());
    atoms.push({ text, kind: isTable ? 'table' : 'text', lang: null });
  };

  for (const line of lines) {
    const f = line.match(FENCE_RE);

    if (!fence) {
      if (f) {
        // 进入围栏：先把已累积的正文吐出去
        flushText();
        const marker = f[2];
        fence = { marker, lang: f[3].trim().split(/\s+/)[0] || 'text' };
        fenceBuf = [line];
        continue;
      }
      buf.push(line);
    } else {
      fenceBuf.push(line);
      // 结束条件：同种字符、长度不短于开始、其后无内容
      const closing = f && f[2][0] === fence.marker[0] && f[2].length >= fence.marker.length && !f[3].trim();
      if (closing) {
        atoms.push({ text: fenceBuf.join('\n'), kind: 'code', lang: fence.lang });
        fence = null;
        fenceBuf = [];
      }
    }
  }

  // 收尾：未闭合的围栏照样当成代码（宁可标记残缺，也不让它并进正文里污染语义）
  if (fence) {
    atoms.push({ text: fenceBuf.join('\n'), kind: 'code', lang: fence.lang });
  }
  flushText();

  // 空章节（只有标题）：给一条占位切片，否则这个节点在检索里彻底消失
  if (atoms.length === 0) {
    return [{ content: sectionTitle, kind: 'text', lang: null, ordinal: 0 }];
  }

  // 合并原子段到 TARGET_CHARS 附近
  const out: Array<{ text: string; kind: ChunkKind; lang: string | null }> = [];
  let cur: { text: string; kind: ChunkKind; lang: string | null } | null = null;

  for (const a of atoms) {
    if (!cur) {
      cur = { ...a };
      continue;
    }
    // 代码块与表格不参与合并：它们自带边界，合并会让「一段代码 + 一段散文」共享一个向量
    const canMerge =
      cur.kind === 'text' &&
      a.kind === 'text' &&
      cur.text.length + a.text.length + 2 <= TARGET_CHARS;
    if (canMerge) {
      cur.text = `${cur.text}\n\n${a.text}`;
    } else {
      out.push(cur);
      cur = { ...a };
    }
  }
  if (cur) out.push(cur);

  return out.map((c, i) => ({
    content: c.text,
    kind: c.kind,
    lang: c.lang,
    ordinal: i,
  }));
}

/**
 * 全书 markdown → 章节树（扁平序列，按书内出现顺序）。
 *
 * 标题层级即章节树：`#` = 章、`##` = 节、`###` = 小节。
 * 编号优先取书里印的（`## 3.2 xxx`），没印的按父节点序号自动递增（`0.1` / `0.1.1`）。
 *
 * @param markdown 全书原文
 * @param options.depthBase 顶层标题算第几层（默认 1）。有的书 `#` 是书名，章节从 `##` 开始
 */
export function splitBook(
  markdown: string,
  options: { depthBase?: number } = {},
): DraftSection[] {
  const depthBase = options.depthBase ?? 1;
  const text = markdown.replace(/\r\n?/g, '\n');

  // 空输入直接返回空数组，不进入下面「无标题当一节」的分支——
  // 否则空白正文会生成一个 content='正文' 的占位切片，向量是纯噪音。
  if (!text.trim()) return [];

  const lines = text.split('\n');

  // 一次扫描：把全文按标题切成候选块，同时记字符偏移
  interface RawNode {
    level: number;
    rawTitle: string;
    startLine: number;
    charOffset: number;
    bodyLines: string[];
  }
  const nodes: RawNode[] = [];
  let cur: RawNode | null = null;
  let offset = 0;
  let inFence = false;
  let fenceMarker = '';

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const f = line.match(FENCE_RE);

    // 围栏内的 `#` 不是标题（代码里的注释很常见，误判会毁掉整棵章节树）
    if (f) {
      if (!inFence) {
        inFence = true;
        fenceMarker = f[2][0];
      } else if (f[2][0] === fenceMarker) {
        inFence = false;
        fenceMarker = '';
      }
    }

    if (!inFence) {
      const h = line.match(HEADING_RE);
      if (h) {
        if (cur) nodes.push(cur);
        cur = {
          level: h[1].length,
          rawTitle: h[2],
          startLine: i,
          charOffset: offset,
          bodyLines: [],
        };
        offset += line.length + 1;
        continue;
      }
    }

    if (cur) cur.bodyLines.push(line);
    offset += line.length + 1;
  }
  if (cur) nodes.push(cur);

  if (nodes.length === 0) {
    // 没有标题的纯文本：整本当成一节
    return [
      {
        code: '1',
        title: '正文',
        path: ['正文'],
        depth: 1,
        kind: 'chapter',
        charOffset: 0,
        chunks: sliceSection(text.trim(), '正文'),
      },
    ];
  }

  // 层级归一：顶层标题映射到 depthBase
  const minLevel = Math.min(...nodes.map((n) => n.level));
  const counters: number[] = [];

  const sections: DraftSection[] = [];
  const pathStack: Array<{ depth: number; title: string; code: string }> = [];
  /** 已用编号：显式编号与自动编号共用一本账，否则两者会撞车 */
  const usedCodes = new Set<string>();

  for (const n of nodes) {
    const depth = n.level - minLevel + depthBase;
    const { code: explicitCode, title } = splitCodeAndTitle(n.rawTitle);

    // 维护路径栈：弹出比当前深或同深的所有祖先
    while (pathStack.length > 0 && pathStack[pathStack.length - 1].depth >= depth) {
      pathStack.pop();
    }

    let code: string;
    if (explicitCode && !usedCodes.has(explicitCode)) {
      code = explicitCode;
    } else {
      // 自动编号：深度索引对应计数位。
      // 关键：**显式编号的节点也要推进计数器**，否则后面遇到无编号的兄弟节点
      // 会从 0 开始数，与已用的显式编号撞车（实测：两个 1.1 → 唯一键冲突）。
      const idx = depth - depthBase;
      counters.length = idx + 1;
      const parent = pathStack[pathStack.length - 1];
      let candidate: string;
      do {
        counters[idx] = (counters[idx] ?? 0) + 1;
        for (let k = idx + 1; k < counters.length; k++) counters[k] = 0;
        candidate = parent ? `${parent.code}.${counters[idx]}` : String(counters[idx]);
      } while (usedCodes.has(candidate) && counters[idx] < 10000);
      code = candidate;
    }
    usedCodes.add(code);

    pathStack.push({ depth, title, code });

    const docKind: DocKind = /附录/i.test(title) || /^[A-Z]$/.test(code)
      ? 'appendix'
      : depth === depthBase
        ? 'chapter'
        : 'section';

    const body = n.bodyLines.join('\n').trim();
    sections.push({
      code,
      title,
      path: pathStack.map((p) => p.title),
      depth,
      kind: docKind,
      charOffset: n.charOffset,
      // 一律走 sliceSection：它按「原子段」分块，代码/表格与散文天然分离。
      // 早先对短章节走「整节一块」的快路径，结果一节里的代码被并进 text 块，
      // kind 标错、lang 丢失——短不是理由，语义分离与长度无关。
      chunks: body
        ? sliceSection(body, title)
        : [{ content: title, kind: 'text', lang: null, ordinal: 0 }],
    });
  }

  return sections;
}

/** 短正文整体判定类型（单块时不拆，据此标 kind） */
function detectSingleKind(body: string): ChunkKind {
  const t = body.trim();
  if (FENCE_RE.test(t)) return 'code';
  const lines = t.split('\n').filter((l) => l.trim());
  if (lines.length > 0 && lines.every((l) => l.trim().startsWith('|'))) return 'table';
  return 'text';
}

function detectLang(body: string): string | null {
  const m = body.trim().match(FENCE_RE);
  if (!m) return null;
  return m[3].trim().split(/\s+/)[0] || 'text';
}

/**
 * 校验切块结果：返回人类可读的警告（不阻断导入）。
 *
 * 检查项：
 *   1. 未闭合的代码围栏（全书级）
 *   2. 单块过短（<20 字符且非 code）——这类块向量噪音大，提示人工看一眼
 */
export function validateSections(sections: DraftSection[]): string[] {
  const warnings: string[] = [];
  let totalChunks = 0;

  for (const s of sections) {
    for (const c of s.chunks) {
      totalChunks++;
      if (c.kind !== 'code' && c.content.trim().length < 20) {
        warnings.push(`章节 ${s.code} 第 ${c.ordinal} 块过短（${c.content.trim().length} 字符）`);
      }
      // 代码块必须首行是围栏（本实现的强保证，越界即为 bug）。
      // 注意只取首行判断：FENCE_RE 带 `$` 且无 `m` 标志，直接对多行正文 test 恒为 false。
      if (c.kind === 'code') {
        const firstLine = c.content.trimStart().split('\n', 1)[0];
        if (!FENCE_RE.test(firstLine)) {
          warnings.push(`章节 ${s.code} 第 ${c.ordinal} 块标记为 code 但首行不是围栏`);
        }
      }
    }
  }

  // 全书级：围栏配对
  for (const s of sections) {
    for (const c of s.chunks) {
      const fences = (c.content.match(/^(```|~~~)/gm) ?? []).length;
      if (fences % 2 === 1) {
        warnings.push(`章节 ${s.code} 第 ${c.ordinal} 块代码围栏未闭合（${fences} 个）`);
      }
    }
  }

  if (totalChunks === 0) warnings.push('切块结果为空');
  return warnings;
}
