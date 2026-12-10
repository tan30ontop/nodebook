/**
 * 检索编排：query → 命中切片。
 *
 * ## 两条通道
 *
 *   lexical  BM25（中文 bigram），零依赖，永远可用
 *   vector   余弦相似度，需要 embedding 模型在场
 *
 * ## 为什么是 RRF 而不是分数相加
 *
 * BM25 的分数是无界的（实测 0~20+），余弦是 [-1,1]。
 * 两者相加会让 BM25 单方面主导——一个文档名里出现 3 次关键词就能压过语义高度相关的结果。
 *
 * RRF（Reciprocal Rank Fusion）只用**名次**不用分数：
 *
 *   score(d) = Σ  1 / (k + rank_i(d))
 *
 * 好处是天生免疫量纲差异，也不需要调权重参数。k=60 是原论文的推荐值
 * （Cormack et al. 2009），效果对本规模足够，不必调。
 *
 * ## 何时降级
 *
 * probe() 说没有模型 → 只跑词法，mode 标 'lexical'。
 * 前端据此可以提示「当前为词法检索」，而不是让人以为向量挂了。
 */

import type { ChunkKind, RetrieveFilters, RetrieveResponse, RetrievedChunk } from '@bok/contracts';
import { prisma } from '../db/prisma';
import { embed, probe } from './embed';
import { buildIndex, indexedCount, isIndexed, lexicalSearch } from './lexical';
import type { LexicalDoc } from './lexical';
import { rebuildVectorCache, searchVector, cacheSize } from './vector-cache';

/** RRF 常数（Cormack et al. 2009 推荐值） */
const RRF_K = 60;

/** 每通道取的候选数：比最终 topK 大，才能让融合有意义 */
function candidateDepth(topK: number): number {
  return Math.max(topK * 4, 20);
}

/**
 * 把全库切片载入词法索引。
 *
 * 每次检索都重新载入是浪费——索引在内存里，只在数据变化时重建。
 * 重建时机：启动时、导入/删除书籍后、以及收到 rebuild 指令时。
 */
export async function rebuildLexicalIndex(): Promise<number> {
  const rows = await prisma.chunk.findMany({
    select: {
      id: true,
      content: true,
      kind: true,
      lang: true,
      document: {
        select: {
          code: true,
          title: true,
          path: true,
          book: { select: { slug: true, title: true } },
        },
      },
    },
  });

  const docs: LexicalDoc[] = rows.map((r) => ({
    id: r.id,
    content: r.content,
    kind: r.kind as ChunkKind,
    lang: r.lang,
    code: r.document.code,
    title: r.document.title,
    path: r.document.path,
    bookSlug: r.document.book.slug,
    bookTitle: r.document.book.title,
  }));

  buildIndex(docs);

  // 向量缓存在这里一起重建：两者必须同步，
  // 否则会出现「词法索引有这条切片、向量缓存没有」的错位。
  await rebuildVectorCache();

  return docs.length;
}

/** 启动时若索引为空则建一次 */
async function ensureIndex(): Promise<void> {
  if (!isIndexed()) {
    await rebuildLexicalIndex();
  }
}

/**
 * 向量通道：返回按余弦降序的 chunkId 列表。
 *
 * 走内存缓存（vector-cache.ts），不再每次从 PG 拉向量——
 * 朴素实现单次检索 550ms，其中 99% 花在传输与反序列化上。
 *
 * 过滤在拿到候选后做：缓存只存 chunkId + 向量，不含书的元信息。
 * 故先过取 depth*2 个候选，再按 bookSlug/kind/codePrefix 筛。
 */
async function vectorSearch(
  query: string,
  depth: number,
  filters: RetrieveFilters,
): Promise<string[]> {
  const [qv] = await embed([query]);
  if (!qv) return [];

  const hasFilter = Boolean(filters.bookSlug || filters.kind || filters.codePrefix);
  // 有过滤时过取：缓存里的候选不知道属于哪本书，筛掉之后仍要够 depth
  const fetchN = hasFilter ? Math.min(depth * 4, cacheSize() || depth * 4) : depth;

  const hits = searchVector(qv, fetchN);
  if (hits.length === 0) return [];
  if (!hasFilter) return hits.map((h) => h.chunkId);

  // 按过滤条件筛：需要查这些 chunk 的元信息
  const ids = hits.map((h) => h.chunkId);
  const meta = await prisma.chunk.findMany({
    where: {
      id: { in: ids },
      ...(filters.kind ? { kind: filters.kind } : {}),
      document: {
        ...(filters.bookSlug ? { book: { slug: filters.bookSlug } } : {}),
        ...(filters.codePrefix ? { code: { startsWith: filters.codePrefix } } : {}),
      },
    },
    select: { id: true },
  });
  const ok = new Set(meta.map((m) => m.id));

  return ids.filter((id) => ok.has(id)).slice(0, depth);
}

/**
 * 检索主入口。
 *
 * @param query 用户问题
 * @param filters 硬过滤（书 / 切片类型 / 章节前缀）
 * @param topK 返回条数
 */
export async function retrieve(
  query: string,
  filters: RetrieveFilters = {},
  topK = 8,
): Promise<RetrieveResponse> {
  const startedAt = Date.now();
  const text = query.trim();

  if (!text || topK <= 0) {
    return { query: text, mode: 'lexical', tookMs: 0, hits: [] };
  }

  await ensureIndex();
  const depth = candidateDepth(topK);

  // --- 词法通道 ---
  const lexHits = lexicalSearch(text, depth, {
    bookSlug: filters.bookSlug,
    kind: filters.kind,
    codePrefix: filters.codePrefix,
  });

  // --- 向量通道（能力可用才跑）---
  const status = probe();
  let vecIds: string[] = [];
  let mode: RetrieveResponse['mode'] = 'lexical';

  if (status.available) {
    try {
      vecIds = await vectorSearch(text, depth, filters);
      mode = vecIds.length > 0 ? 'hybrid' : 'lexical';
    } catch {
      // 加载失败不阻断检索——词法结果照常返回，mode 如实标 'lexical'
      mode = 'lexical';
    }
  }

  // --- RRF 融合 ---
  //
  // 纯 RRF 只用名次：`1/(k+rank+1)`。好处是免疫量纲差异，
  // 但它有个实测踩到的缺陷——**丢掉同一通道内的分数差距**。
  //
  // 实例：查「联邦学习」（限定在补编那本书）
  //   词法：联邦学习 11.040，元学习 0.980        差距 11 倍
  //   向量：元学习第 1，联邦学习未进榜单
  //   纯 RRF：联邦学习 = 1/61（仅词法第1）
  //           元学习   = 1/62（词法第2） + 1/61（向量第1）
  //   → 元学习胜出，用户看到的是错的答案
  //
  // 这说明「词法已经压倒性判定这块最相关」这个信号被 RRF 抹平了。
  // 修法：在 RRF 分之上叠加一个很小的、来自词法相对强度的加成——
  // 只在词法这侧有区分度时生效，不影响两通道都给同一块投票的情形。
  //

  const fused = new Map<string, number>();
  lexHits.forEach((h, i) => {
    fused.set(h.id, (fused.get(h.id) ?? 0) + 1 / (RRF_K + i + 1));
  });
  vecIds.forEach((id, i) => {
    fused.set(id, (fused.get(id) ?? 0) + 1 / (RRF_K + i + 1));
  });

  /*
   * 词法置信度：作为**纯排序键**记录，不写进融合分数。
   *
   * 为什么不加分：第一版直接给 fused 值加 0.035，排序确实对了，
   * 但 score 从 32 涨到 67、82——那个数字是给用户看的「相关度」，
   * 被内部的补偿逻辑污染后就没有比较意义了（同一本书里 51 vs 67
   * 的差异可能只来自「有没有触发补偿」，而不是真实相关度）。
   *
   * 现在改为：只在 ordered 排序时用这个标记当次级键。
   * 分数保持纯粹的 RRF 语义，排序仍能救回被两票规则误判的案例。
   */
  const lexTopId = lexHits.length > 0 ? lexHits[0].id : null;
  const needsLexRescue = lexTopId !== null && lexTopId !== vecIds[0];

  // --- 同章节限流 ---
  //
  // 问题：一节动辄切出 5~10 块（代码块各自独立），它们的 BM25 分数几乎相同，
  // 会同时占满 topK，把其他更相关的章节挤出去。实测「背包问题贪心为什么错」
  // 的 top5 全部来自同一节（1.1），用户看到的就是「一本书只看得到一页」。
  //
  // 做法：先按分数降序，再对 (book, section) 计数——超过上限的候选
  // 排到「溢出队列」，主队列不足 topK 时再补上。
  // 上限 2：同一节最多给 2 块（一般正文 + 代码各一），再多就该看别的节了。
  //
  // 注：曾经考虑过再加一层「同书限流」，用于多书混合检索的公平性。
  // 后来决定不做跨书混合——检索界面是「选一本书 → 搜这本书」，
  // 用户自己指定范围，比任何配额启发式都准。故无需书级配额。
  const PER_SECTION_LIMIT = 2;
  /*
   * 排序：RRF 分数优先，**平票时让「词法压倒性第一」的对象胜出**。
   *
   * 典型被救的案例（实测）：查「联邦学习」
   *   词法：联邦学习 11.04（第1），元学习 0.98（第2），差 11 倍
   *   向量：元学习第 1，联邦学习未入选
   *   纯 RRF 算出来：联邦学习 1/61 = 0.0164
   *                  元学习   1/62 + 1/61 = 0.0325  ← 赢
   *   加上这个次级键后：联邦学习胜出，符合预期。
   *
   * 只在「词法第一 ≈ 向量第一的分数区间」内生效（差值 < 一票），
   * 所以两通道一致的情形完全不受影响。
   */
  const ONE_VOTE = 1 / (RRF_K + 1);
  const ordered = [...fused.entries()].sort((a, b) => {
    const diff = b[1] - a[1];
    // 分数差距超过「一票」时按分数走，不干预
    if (Math.abs(diff) > ONE_VOTE * 1.01) return diff;
    const aRescue = needsLexRescue && a[0] === lexTopId;
    const bRescue = needsLexRescue && b[0] === lexTopId;
    if (aRescue !== bRescue) return aRescue ? -1 : 1;
    return diff;
  });

  const sectionKey = new Map<string, string>();
  if (ordered.length > 0) {
    const ids = ordered.map(([id]) => id);
    const rows = await prisma.chunk.findMany({
      where: { id: { in: ids } },
      select: { id: true, document: { select: { code: true, bookId: true } } },
    });
    for (const r of rows) {
      sectionKey.set(r.id, `${r.document.bookId}::${r.document.code}`);
    }
  }

  const picked: string[] = [];
  const overflow: string[] = [];
  const perSection = new Map<string, number>();

  for (const [id] of ordered) {
    const key = sectionKey.get(id) ?? id;
    const n = perSection.get(key) ?? 0;
    if (n < PER_SECTION_LIMIT) {
      picked.push(id);
      perSection.set(key, n + 1);
    } else {
      overflow.push(id);
    }
  }

  const ranked = [...picked, ...overflow].slice(0, topK);

  if (ranked.length === 0) {
    return { query: text, mode, tookMs: Date.now() - startedAt, hits: [] };
  }

  // --- 取详情 ---
  const details = await prisma.chunk.findMany({
    where: { id: { in: ranked } },
    select: {
      id: true,
      content: true,
      kind: true,
      lang: true,
      document: {
        select: {
          code: true,
          title: true,
          path: true,
          book: { select: { slug: true, title: true } },
        },
      },
    },
  });

  const byId = new Map(details.map((d) => [d.id, d]));

  const hits: RetrievedChunk[] = ranked
    .map((id) => {
      const d = byId.get(id);
      if (!d) return null;
      const rawScore = fused.get(id) ?? 0;
      return {
        code: d.document.code,
        bookSlug: d.document.book.slug,
        bookTitle: d.document.book.title,
        path: d.document.path,
        title: d.document.title,
        kind: d.kind as ChunkKind,
        content: d.content,
        // RRF 分数很小（~0.03），放大到便于展示与排序的区间
        score: Math.round(rawScore * 1000 * 1e4) / 1e4,
        lang: d.lang ?? null,
      };
    })
    .filter((x): x is RetrievedChunk => x !== null);

  return {
    query: text,
    mode,
    tookMs: Date.now() - startedAt,
    hits,
  };
}

/** 当前词法索引规模（health 诊断用） */
export function lexicalSize(): number {
  return indexedCount();
}
