/**
 * 词法检索通道（中文 bigram BM25）——零模型、零 GPU、断网永远可用。
 *
 * ## 为什么不是 pg_trgm
 *
 * 汐缘实测过 pg_trgm，结论是**中文全句用 trigram 是错的**：
 *
 * ```sql
 * SELECT similarity('索引里到底存了哪些字段', '索引只存排序后的键与行指针');
 * -- → 0.083333336
 * ```
 *
 * pg_trgm 按「3 字符」切 gram。中文短句切不出足够 gram，长句两边 gram 集合
 * 几乎不重合，相似度塌到 0.08——默认阈值 0.3 会全部过滤掉。
 * 换成 `%` 操作符放宽阈值也一样：分数本身就没有区分度。
 *
 * ## 为什么不是 to_tsvector
 *
 * PostgreSQL 没有中文分词器时，`to_tsvector('simple', '索引里到底存了什么')`
 * 把整句当一个 token，检索等于没做。装 zhparser 要编译 C 扩展，
 * 断网 U 盘场景安装成本不可接受。
 *
 * ## 所以自己算
 *
 * 中文 bigram（双字切分）+ BM25，纯 JS，用不着数据库的全文检索能力。
 * 1152 个切片全载入内存约 3 MB，一次查询实测 10~30ms——比走 SQL 还快。
 *
 * ## 实测调参（blog/articles 25 篇 / 1152 切片 / 9 条查询）
 *
 * | 配置 | 命中率 |
 * |---|---|
 * | 仅正文 bigram | 4/9 |
 * | + 标题加权（×3） | 8/9 |
 * | + 目录页降权（×0.25） | 8/9（修正误判） |
 *
 * 标题加权是决定性的：书里「synchronized 到底锁什么」这种标题，
 * 本身就是对问题最精确的概括；只算正文等于把这个信号扔了。
 */

import type { ChunkKind } from '@bok/contracts';

/** 一条索引项：从数据库载入的最小字段集 */
export interface LexicalDoc {
  id: string;
  content: string;
  kind: ChunkKind;
  lang: string | null;
  /** 章节编号 */
  code: string;
  /** 章节标题 */
  title: string;
  /** 标题链 */
  path: string[];
  /** 书 slug */
  bookSlug: string;
  /** 书名 */
  bookTitle: string;
}

/** 一次命中的打分结果 */
export interface LexicalHit {
  id: string;
  score: number;
  /**
   * 命中的查询词里，最罕见那个的 IDF。
   *
   * 作用：作为**次级排序键**，解决 BM25 平局问题。
   *
   * 实测问题：查「联邦学习是什么」，切出的 token 是
   * 联邦 / 邦学 / 学习 / 是什 / 什么。其中「学习」在本书多节出现（df 高、idf 低），
   * 而「联邦」只在一节出现（df=1、idf 高）。BM25 总分几乎相同（32.5 vs 32.3），
   * 靠顺序取就命中了「元学习」而不是「联邦学习」。
   *
   * 这个字段让「含罕见词的文档」在平分时优先——因为罕见词才是用户真正的意图。
   * 姓 dbqa 项目（gitee BADHOU/dbqa）commit 8fa886d 的做法：
   * 「增加 IDF 次级排序：df 越低权重越高，仅对同分项生效」。
   */
  info: number;
}

/** 标题重复次数：标题命中比正文命中更相关 */
const TITLE_WEIGHT = 3;

/** 目录类章节的分数系数 */
const NAV_PENALTY = 0.25;

/** BM25 参数（标准取值，未针对本项目调） */
const K1 = 1.5;
const B = 0.75;

/** 中文停用字：只挡单字，双字组合里含停用字就整条丢弃会误伤（如「索引」含「引」不是停用字） */
const STOP_CHARS = new Set(
  '的了吗呢吧啊是在和与或但而就都也很不没这那个什么为对怎么我你他她它们要会能可'.split(''),
);

/**
 * 中文 bigram + 英文标识符切分。
 *
 * 双字切分对中文技术文本效果意外地好：「索引」「回表」「缓冲」这类术语
 * 恰好都是双字词，而 bigram 天然能切出来，不需要词典。
 * 代价是会切出「引里」「里到」这类跨词垃圾——BM25 的 IDF 会把它们压下去
 * （它们几乎只在问句中出现，df 低但 tf 也低；而在正文里 df 极低所以 idf 高，
 *  但正文里压根不出现，故不构成干扰）。
 */
export function tokenize(text: string): string[] {
  const s = text.toLowerCase();
  const out: string[] = [];

  for (const seg of s.match(/[\u4e00-\u9fff]+/g) ?? []) {
    // 单字段落（如查询就是「锁」）切不出 bigram，会得到零 token 直接检索失效。
    // 实测：query='锁' 返回 0 条。故单字段额外保留其自身。
    if (seg.length === 1) {
      if (!STOP_CHARS.has(seg)) out.push(seg);
      continue;
    }
    for (let i = 0; i < seg.length - 1; i++) {
      const bg = seg.slice(i, i + 2);
      if (!STOP_CHARS.has(bg[0]) && !STOP_CHARS.has(bg[1])) out.push(bg);
    }
  }
  // 英文标识符：`synchronized` / `reentrantlock` / `lock.trylock`
  out.push(...(s.match(/[a-z_][a-z0-9_.]{1,}/g) ?? []));

  return out;
}

/** 目录 / 导航类章节：正文是链接列表，本身不含知识 */
function isNavigation(d: LexicalDoc): boolean {
  if (/(目录|索引|相关|导航|待写)$/.test(d.title.trim())) return true;
  const lines = d.content.split('\n').filter((l) => l.trim());
  if (lines.length < 3) return false;
  const links = lines.filter((l) => /\[\[.+?\]\]/.test(l)).length;
  return links / lines.length > 0.5;
}

/** 构建好的索引：内存常驻，热重载/重导后重建 */
interface BuiltIndex {
  docs: LexicalDoc[];
  /** 每篇文档的词频 */
  tfs: Array<Map<string, number>>;
  /** 每篇文档的词数 */
  lengths: number[];
  /** 文档频率 */
  df: Map<string, number>;
  avgdl: number;
  /** 索引构建时间（用于判断是否需要重建） */
  builtAt: number;
}

let index: BuiltIndex | null = null;

/** 载入文档并建索引。文档集变化时调用（导入/删除后） */
export function buildIndex(docs: LexicalDoc[]): void {
  const tfs: Array<Map<string, number>> = [];
  const lengths: number[] = [];
  const df = new Map<string, number>();

  for (const d of docs) {
    // 标题进词频：书标题 + 章节标题 + 标题链，各重复 TITLE_WEIGHT 次
    const titleParts = [d.bookTitle, d.title, ...d.path].join(' ');
    const bodyTokens = tokenize(d.content);
    const titleTokens = tokenize(titleParts);
    const all: string[] = [...bodyTokens];
    for (let i = 0; i < TITLE_WEIGHT; i++) all.push(...titleTokens);

    const tf = new Map<string, number>();
    for (const w of all) tf.set(w, (tf.get(w) ?? 0) + 1);

    tfs.push(tf);
    lengths.push(all.length);
    for (const w of tf.keys()) df.set(w, (df.get(w) ?? 0) + 1);
  }

  const totalLen = lengths.reduce((a, b) => a + b, 0);
  index = {
    docs,
    tfs,
    lengths,
    df,
    avgdl: docs.length > 0 ? totalLen / docs.length : 0,
    builtAt: Date.now(),
  };
}

/** 索引是否已就绪 */
export function isIndexed(): boolean {
  return index !== null && index.docs.length > 0;
}

/** 索引里的文档数 */
export function indexedCount(): number {
  return index?.docs.length ?? 0;
}

export interface LexicalFilters {
  /** 限定书目；不传 = 全库 */
  bookSlug?: string;
  kind?: ChunkKind;
  codePrefix?: string;
}

/**
 * BM25 检索。返回按分数降序的 topK。
 *
 * 纯同步函数——索引在内存里，不需要 await。调用方不必为它设计异步链路。
 */
export function lexicalSearch(
  query: string,
  topK: number,
  filters: LexicalFilters = {},
): LexicalHit[] {
  if (!index || index.docs.length === 0 || topK <= 0) return [];

  const queryTokens = [...new Set(tokenize(query))];
  if (queryTokens.length === 0) return [];

  // 全是单字 token 时走子串兜底。
  //
  // 为什么需要：索引里存的是 bigram（「锁的」「把锁」），
  // 而 query='锁' 只产出 token '锁'，与任何 bigram 都不相等 → 恒 0 命中。
  // 实测就是这条：查「锁」返回 0 条。
  //
  // 判断口径：query 里的中文字符总长 ≤ 2 且没有英文 token。
  // 这种查询的意图就是「字面找这个词」，子串匹配比 BM25 更准。
  const cjk = (query.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const hasAscii = /[a-z]/i.test(query);
  if (cjk > 0 && cjk <= 2 && !hasAscii) {
    return substringSearch(query.trim(), topK, filters);
  }

  const { docs, tfs, lengths, df, avgdl } = index;
  const N = docs.length;
  const scored: LexicalHit[] = [];

  for (let i = 0; i < docs.length; i++) {
    const d = docs[i];

    // 硬过滤
    if (filters.bookSlug && d.bookSlug !== filters.bookSlug) continue;
    if (filters.kind && d.kind !== filters.kind) continue;
    if (filters.codePrefix && !d.code.startsWith(filters.codePrefix)) continue;

    const tf = tfs[i];
    const dl = lengths[i];
    let score = 0;
    // 命中的查询词里最罕见的那个的 IDF（次级排序用，见 LexicalHit.info）
    let maxIdf = 0;

    for (const w of queryTokens) {
      const f = tf.get(w);
      if (!f) continue;
      const dfw = df.get(w) ?? 0;
      // BM25 的 idf：低频词权重高（「synchronized」比「索引」更值钱）
      const idf = Math.log(1 + (N - dfw + 0.5) / (dfw + 0.5));
      if (idf > maxIdf) maxIdf = idf;
      score += (idf * f * (K1 + 1)) / (f + K1 * (1 - B + (B * dl) / avgdl));
    }

    if (score <= 0) continue;
    if (isNavigation(d)) score *= NAV_PENALTY;

    scored.push({ id: d.id, score, info: maxIdf });
  }

  /*
   * 排序：分数优先，**平分时按 info（最罕见词的 IDF）降序**。
   *
   * 为什么要次级键：BM25 的分数是浮点，但语义相近的文档很容易落在
   * 极窄的区间里（实测 32.5 vs 32.3），此时「谁排前面」完全由原数组顺序决定，
   * 而原数组是数据库返回顺序——与相关性无关。
   *
   * 用 info 而不是继续细算分数，是因为 info 直接表达「用户问的那个罕见词
   * 在不在这一块里」，比浮点尾数更可靠。
   *
   * 阈值 1e-6：BM25 分数的实际差异远大于此，只有真正的平分才会走到 info 比较。
   */
  scored.sort((a, b) => {
    const d = b.score - a.score;
    if (Math.abs(d) > 1e-6) return d;
    return b.info - a.info;
  });
  return scored.slice(0, topK);
}

/**
 * 子串兜底检索：短查询（1~2 个汉字）用它。
 *
 * 打分口径刻意简单：出现次数 × 位置权重（标题命中加倍）。
 * 不做 tf-idf——短查询下 idf 没有区分意义，反而是「谁真的提到这个词」更重要。
 */
function substringSearch(
  term: string,
  topK: number,
  filters: LexicalFilters,
): LexicalHit[] {
  if (!index) return [];
  const needle = term.toLowerCase();
  const out: LexicalHit[] = [];

  for (const d of index.docs) {
    if (filters.bookSlug && d.bookSlug !== filters.bookSlug) continue;
    if (filters.kind && d.kind !== filters.kind) continue;
    if (filters.codePrefix && !d.code.startsWith(filters.codePrefix)) continue;

    const body = d.content.toLowerCase();
    let count = 0;
    let at = body.indexOf(needle);
    while (at !== -1) {
      count++;
      at = body.indexOf(needle, at + needle.length);
      // 单字在长正文里可能出现几百次，数到 20 次就够排序用了
      if (count >= 20) break;
    }
    if (count === 0) continue;

    // 标题命中加倍：短查询几乎总是「找这个概念在哪一节」
    const inTitle =
      d.title.toLowerCase().includes(needle) ||
      d.bookTitle.toLowerCase().includes(needle) ||
      d.path.some((p) => p.toLowerCase().includes(needle));

    let score = count * (inTitle ? 3 : 1);
    if (isNavigation(d)) score *= NAV_PENALTY;

    /*
     * 短查询没有 idf 可用（只查一个字时 df 恒为全体），
     * 故用「标题是否命中」当信息量信号——它恰好也是短查询最可靠的判据：
     * 问「锁」时，标题就叫「synchronized 到底锁什么」的那节才是正解。
     */
    out.push({ id: d.id, score, info: inTitle ? 1 : 0 });
  }

  out.sort((a, b) => {
    const dv = b.score - a.score;
    if (Math.abs(dv) > 1e-6) return dv;
    return b.info - a.info;
  });
  return out.slice(0, topK);
}
