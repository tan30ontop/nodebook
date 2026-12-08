/**
 * 查询词高亮。
 *
 * ## 为什么不用 dangerouslySetInnerHTML
 *
 * 书的内容是任意文本，里面可能有 `<script>`、`&`、引号。
 * 拼 HTML 字符串再塞 innerHTML 等于把 XSS 面打开，
 * 哪怕数据源是「自己的书」，也没必要留这个口子。
 *
 * 故走 React 节点：把文本切成 `{文本, 是否命中}` 的片段数组，
 * 命中片段用 <mark> 包住。全程不碰 HTML 字符串。
 *
 * ## 匹配口径与后端的差异（重要）
 *
 * 后端 BM25 用的是中文 bigram + 英文整词，它的分词是为了「打分」。
 * 高亮是为了「让人看见」，需要的是**字面子串**，口径不同：
 *
 *   查询「synchronized 锁」
 *   → 后端分词：['synchronized', '锁']（英文整词 + 中文单字）
 *   → 高亮应该标：'synchronized' 与 '锁' 的每次字面出现
 *
 * 所以这里不复用后端的 tokenize，而是独立做「查询词提取」：
 *   1. 按空白与标点切
 *   2. 中文段取全部 bigram + 单字（覆盖 bigram 与短查询两种情形）
 *   3. 英文/数字段整词保留
 *
 * ## 为什么限制关键词数量
 *
 * 查询长时会产生几十个 bigram，全部高亮会让正文满天飞黄，
 * 反而看不清重点。取「最长的 N 个」——长的通常更有区分度。
 */

/** 单个高亮片段 */
export interface Segment {
  text: string;
  hit: boolean;
}

/** 最多高亮多少个不同的词 */
const MAX_TERMS = 24;

/**
 * 不参与高亮的单字（虚词与高频功能字）。
 *
 * 为什么要单字、又要排除这些：查询「锁的是哪个对象」时，
 * 用户真正关心的是「锁」，必须标出来；
 * 但把「的」「是」「个」也标上会让正文到处是黄块，反而看不见重点。
 *
 * 这个词表与后端 lexical.ts 的 STOP_CHARS 口径一致，
 * 只是用途不同（那边是「不参与打分」，这边是「不参与高亮」）。
 */
const HIGHLIGHT_STOP = new Set(
  '的了是在和与或及也就不都很更最这那个什么怎为以对从到把被让给而但如果所以因为可以一个'.split(''),
);

/** 长度小于此值的英文词不参与高亮（'a'、'is' 之类会满屏标） */
const MIN_ASCII_LEN = 2;

/**
 * 从查询里提取要高亮的字面词。
 *
 * 返回去重后的词列表，按长度降序（长的优先，渲染时先用长的切）。
 */
export function extractTerms(query: string): string[] {
  const q = query.trim();
  if (!q) return [];

  const terms = new Set<string>();

  // 中文段：整段 + bigram + 实义单字
  for (const seg of q.match(/[\u4e00-\u9fff]+/g) ?? []) {
    // 整段也加上：查询「静态方法」时，整段命中比拆成 bigram 更贴切
    terms.add(seg);
    for (let i = 0; i < seg.length - 1; i++) {
      terms.add(seg.slice(i, i + 2));
    }
    /*
     * 单字也要，但排除虚词。
     *
     * 不取单字会漏标：查询「锁的是哪个对象」时只有整段与 bigram，
     * 而正文里通常只出现「锁」这个单字，于是该标的地方一个都没标上
     * （实测就是这条失败）。
     *
     * 全取又会满屏黄：把「的」「是」「个」也标上毫无意义。
     * 故用虚词表挡一道。
     */
    for (const ch of seg) {
      if (!HIGHLIGHT_STOP.has(ch)) terms.add(ch);
    }
  }

  // 英文/数字/下划线/点：整词
  for (const seg of q.match(/[a-zA-Z0-9_][a-zA-Z0-9_.]*/g) ?? []) {
    if (seg.length >= MIN_ASCII_LEN) terms.add(seg);
  }

  /*
   * 不做「短词被子串包含就删」的过滤。
   *
   * 曾经这么做过：有「静态方法」就把「方法」删掉，避免重复标。
   * 但那会漏标——查询「synchronized 锁的是哪个对象」时，
   * 整段「锁的是哪个对象」会保留而单字「锁」被删掉；
   * 可正文里往往只出现「锁」而不出现那个整段，于是该标的地方一个都没标上。
   *
   * 正确做法是让 highlight() 处理优先级：它按长度降序尝试，
   * 长词在当前位置能命中就先吃掉长词，命不中才轮到短词。
   * 这样「多标」不会发生，「漏标」也不会发生。
   */
  return [...terms].sort((a, b) => b.length - a.length).slice(0, MAX_TERMS);
}

/**
 * 把文本切成「命中 / 未命中」片段。
 *
 * 实现：从左到右扫，每步找「当前位置起、最早出现的、最长的」命中词。
 * 没有就前进一个字符累积到未命中段。
 *
 * 大小写：英文不敏感（用户搜 `ReentrantLock` 也应标中 `reentrantlock`），
 * 但保留原文大小写——高亮不能改内容。
 */
export function highlight(text: string, terms: string[]): Segment[] {
  if (terms.length === 0 || !text) return [{ text, hit: false }];

  const lower = text.toLowerCase();
  // 预先把词也转小写，避免每次比较都转换
  const needles = terms.map((t) => ({ raw: t, low: t.toLowerCase() }));

  const out: Segment[] = [];
  let plain = '';
  let i = 0;

  while (i < text.length) {
    let matched: { len: number } | null = null;

    for (const n of needles) {
      if (n.low.length === 0) continue;
      if (lower.startsWith(n.low, i)) {
        // 已按长度降序，第一个命中即最长
        matched = { len: n.low.length };
        break;
      }
    }

    if (matched) {
      if (plain) {
        out.push({ text: plain, hit: false });
        plain = '';
      }
      out.push({ text: text.slice(i, i + matched.len), hit: true });
      i += matched.len;
    } else {
      plain += text[i];
      i++;
    }
  }

  if (plain) out.push({ text: plain, hit: false });
  return out;
}

/**
 * 合并相邻的同类片段。
 *
 * highlight 逐字符累积未命中段，可能产出多个相邻的同 hit 值片段
 * （正常不会，因为 plain 是累积的；但保险）。
 */
export function mergeSegments(segs: Segment[]): Segment[] {
  const out: Segment[] = [];
  for (const s of segs) {
    const last = out[out.length - 1];
    if (last && last.hit === s.hit) last.text += s.text;
    else out.push({ ...s });
  }
  return out;
}
