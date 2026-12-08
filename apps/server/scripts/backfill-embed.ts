/**
 * 向量回填：给库里没有向量的切片补上 embedding。
 *
 * 用法（仓库根或 apps/server 下）：
 *   bun scripts/backfill-embed.ts           只补缺向量的
 *   bun scripts/backfill-embed.ts --dry     只统计，不写库
 *   bun scripts/backfill-embed.ts --force   全量重嵌（换模型后必须用）
 *
 * ## 什么时候需要它
 *
 * 1. **导入时没有向量能力**：早期导入的书 `embedding = []`，
 *    后来接上了本地 ONNX，这时只需回填，不必重新导入整本书
 *    （重新导入会丢掉 hash 之外的任何手工改动，虽然本项目没有，但流程更轻）
 * 2. **换了 embedding 模型**：不同模型的向量空间不可混用，
 *    必须全量重嵌（`--force`），否则余弦相似度失去意义
 *
 * ## 幂等
 *
 * 默认只取 `embedding: { isEmpty: true }` 的切片，重跑不会重复计算。
 */

import fs from 'node:fs';
import path from 'node:path';
import { prisma } from '../src/domain/db/prisma';
import { embed, probe, EMBEDDING_DIM } from '../src/domain/rag/embed';
import { rebuildVectorCache } from '../src/domain/rag/vector-cache';

const DRY = process.argv.includes('--dry');
const FORCE = process.argv.includes('--force');

/** 一次喂给模型的条数：控制内存峰值，也让进度可见 */
const BATCH_SIZE = 16;

async function main() {
  console.log('--- 能力 ---');
  const status = probe();
  if (!status.available) {
    console.error(`embedding 不可用：${status.reason}`);
    console.error('回填需要向量能力。检查 models/ 与 native/ 是否齐全。');
    process.exit(1);
  }
  console.log(`  可用，${status.dim} 维，后端 ${status.backend}\n`);

  const where = FORCE ? {} : { embedding: { isEmpty: true } };

  const targets = await prisma.chunk.findMany({
    where,
    orderBy: { id: 'asc' },
    select: {
      id: true,
      content: true,
      kind: true,
      lang: true,
      document: { select: { code: true, title: true, book: { select: { slug: true } } } },
    },
  });

  const total = await prisma.chunk.count();
  const already = await prisma.chunk.count({ where: { embedding: { isEmpty: false } } });

  console.log(`--- 范围 ---`);
  console.log(`  Chunk 总数 ${total}，已有向量 ${already}`);
  console.log(`  本次待处理 ${targets.length} 条${FORCE ? '（全量重嵌）' : '（仅缺向量）'}`);

  if (targets.length === 0) {
    console.log('\n没有需要回填的切片。');
    return;
  }

  // 空正文会算出退化向量（语义无意义却能进检索池），拦下
  const valid = targets.filter((t) => t.content.trim().length > 0);
  const blank = targets.length - valid.length;
  if (blank > 0) console.warn(`\n⚠ 跳过 ${blank} 条空正文切片`);

  if (DRY) {
    console.log('\n--- 预览（--dry，不写库）---');
    for (const t of valid.slice(0, 8)) {
      const head = t.content.replace(/\s+/g, ' ').slice(0, 50);
      console.log(`  ${t.document.book.slug}/${t.document.code} [${t.kind}] ${head}…`);
    }
    if (valid.length > 8) console.log(`  … 其余 ${valid.length - 8} 条省略`);
    return;
  }

  console.log('\n--- 回填 ---');
  const t0 = Date.now();
  let done = 0;
  let failed = 0;

  for (let i = 0; i < valid.length; i += BATCH_SIZE) {
    const batch = valid.slice(i, i + BATCH_SIZE);

    // 代码块加语言标记作语义提示：纯代码的向量质量差，
    // 加一行 `# java` 能让它在「找 Java 用法」时更容易被召回（与 store.importBook 同口径）
    const textsForEmbed = batch.map((c) =>
      c.kind === 'code' ? `# ${c.lang ?? 'code'}\n${c.content}` : c.content,
    );

    let vectors: number[][];
    try {
      vectors = await embed(textsForEmbed);
    } catch (err) {
      failed += batch.length;
      console.error(`  ✗ 批次 ${i / BATCH_SIZE + 1} 推理失败：${err instanceof Error ? err.message : String(err)}`);
      continue;
    }

    if (vectors.length !== batch.length) {
      failed += batch.length;
      console.error(`  ✗ 批次 ${i / BATCH_SIZE + 1} 条数不符：${batch.length} → ${vectors.length}`);
      continue;
    }

    for (let j = 0; j < batch.length; j++) {
      const vec = vectors[j];
      if (vec.length !== EMBEDDING_DIM) {
        failed++;
        console.error(`  ✗ ${batch[j].document.code} 维度不符：${vec.length}`);
        continue;
      }
      try {
        await prisma.chunk.update({ where: { id: batch[j].id }, data: { embedding: vec } });
        done++;
      } catch (err) {
        failed++;
        console.error(`  ✗ ${batch[j].document.code} 写库失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const pct = ((done + failed) / valid.length * 100).toFixed(0);
    console.log(`  ${done}/${valid.length} (${pct}%)`);
  }

  // 以库里实际计数为准，而不是循环计数（避免「写成功但没落库」被掩盖）
  const after = await prisma.chunk.count({ where: { embedding: { isEmpty: false } } });
  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);

  console.log(`\n--- 完成 ---`);
  console.log(`  本次写入 ${done} 条，失败 ${failed} 条，耗时 ${elapsed}s`);
  console.log(`  全库已含向量 ${after} / ${total}`);

  // 重建内存缓存：否则检索仍用旧的（或缺向量的）缓存
  console.log('\n重建向量缓存…');
  await rebuildVectorCache();

  await prisma.$disconnect();

  if (failed > 0) process.exitCode = 1;
}

main().catch((e) => {
  console.error('\n回填失败：', e);
  process.exit(1);
});
