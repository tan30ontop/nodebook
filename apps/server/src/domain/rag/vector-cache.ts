/**
 * 向量缓存：把全库向量常驻内存，避免每次检索都从 PG 拉 4.6MB。
 *
 * ## 为什么需要
 *
 * 朴素实现（每次 `findMany` 拉全部 embedding）实测单次检索 **550ms**：
 * 4.6MB 数据传输 + 1152×512 个 double 的反序列化 + Prisma 的对象构造，
 * 而真正的余弦计算只占几毫秒。
 *
 * 缓存后：首次建索引时付一次 500ms，之后每次检索 < 10ms 的纯内存计算。
 *
 * ## 生命周期
 *
 * 与词法索引绑定——数据变了（导入/删书）必须一起重建。
 * `rebuildVectorCache()` 由 `rebuildLexicalIndex()` 调用，保证两者永远同步。
 *
 * ## 内存占用
 *
 * 1152 × 512 × 4 字节（Float32）= 2.36 MB。
 * 用 Float32 而非 Float64：余弦相似度对精度不敏感（实测差异 < 1e-6），
 * 而内存省一半。上万切片时这个差别变得重要。
 */

import { prisma } from '../db/prisma';

/** 一条缓存项 */
export interface CachedVector {
  chunkId: string;
  /** 512 维，Float32 */
  vec: Float32Array;
}

interface VectorCache {
  items: CachedVector[];
  /** chunkId → 在 items 里的下标，用于快速查 */
  index: Map<string, number>;
  builtAt: number;
  /** 向量维度（混维度时用于跳过） */
  dim: number;
}

let cache: VectorCache | null = null;

/** 重建缓存。返回载入的向量条数 */
export async function rebuildVectorCache(): Promise<number> {
  const t0 = Date.now();

  const rows = await prisma.chunk.findMany({
    where: { embedding: { isEmpty: false } },
    select: { id: true, embedding: true },
  });

  const items: CachedVector[] = [];
  const index = new Map<string, number>();
  let dim = 0;

  for (const r of rows) {
    if (r.embedding.length === 0) continue;
    // 维度以第一条为准；不符的跳过（换模型后的旧向量不该参与计算）
    if (dim === 0) dim = r.embedding.length;
    if (r.embedding.length !== dim) continue;

    index.set(r.id, items.length);
    items.push({ chunkId: r.id, vec: Float32Array.from(r.embedding) });
  }

  cache = { items, index, builtAt: Date.now(), dim };

  console.log(
    `[vector-cache] ${items.length} 条向量（${dim} 维）载入内存，` +
      `占用 ≈ ${((items.length * dim * 4) / 1024 / 1024).toFixed(1)} MB，耗时 ${Date.now() - t0}ms`,
  );

  return items.length;
}

/** 缓存是否可用 */
export function isCached(): boolean {
  return cache !== null && cache.items.length > 0;
}

/** 缓存规模 */
export function cacheSize(): number {
  return cache?.items.length ?? 0;
}

/** 缓存维度 */
export function cacheDim(): number {
  return cache?.dim ?? 0;
}

/** 余弦相似度（Float32，已归一化时点积即余弦） */
function cosine(a: Float32Array, b: Float32Array): number {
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

export interface VectorHit {
  chunkId: string;
  score: number;
}

/**
 * 内存内向量检索。
 *
 * 过滤（bookSlug / kind / codePrefix）不在这里做——缓存的键只有 chunkId，
 * 没有书的元信息。调用方（retrieve）拿到 topN 后再按条件筛。
 * 这样做的前提是：过取（over-fetch）几个候选，筛掉不匹配的仍够数。
 */
export function searchVector(queryVec: number[], topK: number): VectorHit[] {
  if (!cache || cache.items.length === 0) return [];

  const q = Float32Array.from(queryVec);

  // 维度不符时说明模型换了，缓存已过期
  if (cache.dim > 0 && q.length !== cache.dim) {
    return [];
  }

  const hits: VectorHit[] = [];
  for (const item of cache.items) {
    hits.push({ chunkId: item.chunkId, score: cosine(q, item.vec) });
  }

  // 部分排序：只需要 topK，但 JS 没有 nth_element，
  // 1152 个元素全排约 0.3ms，可接受。上万时改用堆。
  hits.sort((a, b) => b.score - a.score);
  return hits.slice(0, topK);
}
