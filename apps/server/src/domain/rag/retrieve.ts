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
  return docs.length;
}

/** 启动时若索引为空则建一次 */
async function ensureIndex(): Promise<void> {
  if (!isIndexed()) {
    await rebuildLexicalIndex();
  }
}

/** 余弦相似度。向量已 L2 归一化时点积即余弦，但仍显式除模长以防历史脏数据 */
function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}

/** 向量通道：返回按余弦降序的 chunkId 列表 */
async function vectorSearch(
  query: string,
  depth: number,
  filters: RetrieveFilters,
): Promise<string[]> {
  const [qv] = await embed([query]);
  if (!qv) return [];

  const rows = await prisma.chunk.findMany({
    where: {
      // 无向量的切片不进向量通道（可能是导入时跳过了嵌入）
      embedding: { isEmpty: false },
      ...(filters.kind ? { kind: filters.kind } : {}),
      document: {
        ...(filters.bookSlug ? { book: { slug: filters.bookSlug } } : {}),
        ...(filters.codePrefix ? { code: { startsWith: filters.codePrefix } } : {}),
      },
    },
    select: { id: true, embedding: true },
  });

  const scored = rows
    .map((r) => {
      // 换过模型时旧向量维度不同——混算会得到无意义分数，宁可跳过
      if (r.embedding.length !== qv.length) return null;
      return { id: r.id, score: cosine(qv, r.embedding) };
    })
    .filter((x): x is { id: string; score: number } => x !== null)
    .sort((a, b) => b.score - a.score);

  return scored.slice(0, depth).map((s) => s.id);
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
  const fused = new Map<string, number>();
  lexHits.forEach((h, i) => {
    fused.set(h.id, (fused.get(h.id) ?? 0) + 1 / (RRF_K + i + 1));
  });
  vecIds.forEach((id, i) => {
    fused.set(id, (fused.get(id) ?? 0) + 1 / (RRF_K + i + 1));
  });

  // --- 多样性限流 ---
  // 问题：一节动辄切出 5~10 块（代码块各自独立），它们的 BM25 分数几乎相同，
  // 会同时占满 topK，把其他更相关的章节挤出去。实测「背包问题贪心为什么错」
  // 的 top5 全部来自同一节（1.1），用户看到的就是「一本书只看得到一页」。
  //
  // 做法：先按分数降序，再对 (bookSlug, code) 计数——超过上限的候选
  // 排到「溢出队列」，主队列不足 topK 时再补上。
  // 上限 2：同一节最多给 2 块（一般正文 + 代码各一），再多就该看别的节了。
  const PER_SECTION_LIMIT = 2;
  const ordered = [...fused.entries()].sort((a, b) => b[1] - a[1]);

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
