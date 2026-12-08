/**
 * 检索冒烟：把开发期实测过的行为固化成断言。
 *
 * 前置：Postgres 已起、书已导入（bun run import:book --dir <目录>）
 * 用法：bun run smoke:retrieve
 *
 * 这些断言不是「覆盖率」，而是「曾经错过的地方」——
 * 每一条都对应一次真实的 bug 或一次调参决策，见各自注释。
 */

import { retrieve } from '../src/domain/rag/retrieve';
import { prisma } from '../src/domain/db/prisma';
import { probe } from '../src/domain/rag/embed';

let failed = 0;

function check(label: string, ok: boolean, detail = '') {
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failed++;
}

function brief(rows: Awaited<ReturnType<typeof retrieve>>['hits']): string {
  return rows.map((r) => `${r.code}(${r.score.toFixed(1)})`).join(' ');
}

async function main() {
  const status = probe();
  console.log(`embedding 能力：${status.available ? `可用（${status.dim} 维）` : `不可用（${status.reason}）`}\n`);

  const counts = await Promise.all([
    prisma.book.count(),
    prisma.document.count(),
    prisma.chunk.count(),
  ]);
  console.log(`库：${counts[0]} 书 / ${counts[1]} 节 / ${counts[2]} 片\n`);

  if (counts[2] === 0) {
    console.log('库里没有切片，先导入书再跑冒烟');
    process.exit(1);
  }

  console.log('--- 1. 基础检索 ---');
  const r1 = await retrieve('synchronized 锁的是哪个对象', {}, 5);
  console.log(`  命中 ${r1.hits.length} 条：${brief(r1.hits)}`);
  check('返回非空', r1.hits.length > 0);
  check('分数单调不增', r1.hits.every((h, i) => i === 0 || r1.hits[i - 1].score >= h.score));
  check('mode 标明通道', r1.mode === 'hybrid' || r1.mode === 'lexical', r1.mode);

  console.log('\n--- 2. 代码块必须被正确标记（本项目核心改造） ---');
  // 背景：固定长度切块会让 46.9% 的块代码被切断（实测 blog/articles）。
  // 本实现的切块器保证「围栏原子化」，故任何 kind=code 的切片都必须首尾成对。
  const codeHits = await retrieve('public class 静态方法 synchronized', {}, 20);
  const codes = codeHits.hits.filter((h) => h.kind === 'code');
  console.log(`  命中 code 切片 ${codes.length} 条`);
  check('能命中代码块', codes.length > 0);
  const allFenced = codes.every((c) => {
    const fences = (c.content.match(/^\s*(```|~~~)/gm) ?? []).length;
    return fences > 0 && fences % 2 === 0;
  });
  check('代码块围栏成对（无残缺）', allFenced);

  console.log('\n--- 3. 同章节限流（防一节占满 topK） ---');
  // 背景：一节动辄切出 5~10 块，分数几乎相同，会挤掉其他章节。
  // 实测修复前「背包问题贪心为什么错」top5 全部来自 1.1 节。
  const r3 = await retrieve('背包问题贪心为什么错', {}, 6);
  const sectionCount = new Map<string, number>();
  for (const h of r3.hits) {
    const k = `${h.bookSlug}/${h.code}`;
    sectionCount.set(k, (sectionCount.get(k) ?? 0) + 1);
  }
  const maxPerSection = Math.max(...sectionCount.values());
  console.log(`  各节命中分布：${[...sectionCount.entries()].map(([k, v]) => `${k}×${v}`).join(' ')}`);
  check('同一节不超过 2 条', maxPerSection <= 2, `最大 ${maxPerSection}`);

  console.log('\n--- 4. 标题加权生效（曾把命中率从 4/9 提到 8/9） ---');
  // 背景：标题本身就是对问题最精确的概括。不把标题算进词频，
  // 长文章里反复出现的正文词会压过标题精准匹配的短文章。
  const r4 = await retrieve('行锁的粒度怎么设计', {}, 3);
  console.log(`  命中：${brief(r4.hits)}`);
  check(
    '首位是讲行锁的章节',
    /行锁/.test(r4.hits[0]?.title ?? '') || /行锁/.test(r4.hits[0]?.bookTitle ?? ''),
    r4.hits[0]?.title,
  );

  console.log('\n--- 5. 过滤轴：书单选严格隔离 ---');
  // 挑一本有内容的书（切片数 > 10），否则用它的短内容查当然 0 条，
  // 断言会变成空转。查询词取该书标题，保证一定命中自己。
  const book = await prisma.book.findFirst({
    where: { documents: { some: { chunks: { some: {} } } } },
    select: { slug: true, title: true, documents: { select: { chunks: { select: { id: true } } } } },
    orderBy: { totalChars: 'desc' },
  });
  if (book) {
    const r5 = await retrieve(book.title, { bookSlug: book.slug }, 10);
    check('bookSlug 过滤有结果', r5.hits.length > 0, `${r5.hits.length} 条`);
    check(
      'bookSlug 过滤只返回该书',
      r5.hits.length > 0 && r5.hits.every((h) => h.bookSlug === book.slug),
      `期望 ${book.slug}，实得 ${[...new Set(r5.hits.map((h) => h.bookSlug))].join(',') || '无'}`,
    );
    // 反向验证：过滤到一本不含该词的书，应得 0 条
    const other = await prisma.book.findFirst({
      where: { slug: { not: book.slug } },
      select: { slug: true },
      orderBy: { totalChars: 'asc' },
    });
    if (other) {
      const r5b = await retrieve('synchronized reentrantlock aqs', { bookSlug: other.slug }, 10);
      check(
        '过滤到无关书时不给其他书的结果',
        r5b.hits.every((h) => h.bookSlug === other.slug),
        `${r5b.hits.length} 条`,
      );

      // 关键断言：限额不该让单选"借"别的书来凑数。
      // 曾经考虑过跨书混合检索 + 书级配额，后来决定不做——
      // 选了书就只搜那一本，宁可结果少也不混入其他书。
      const r5c = await retrieve('索引 锁 线程 模型', { bookSlug: book.slug }, 20);
      check(
        '大 topK 下单选仍严格不混入他书',
        r5c.hits.every((h) => h.bookSlug === book.slug),
        `${r5c.hits.length} 条，书籍 ${[...new Set(r5c.hits.map((h) => h.bookSlug))].join(',') || '无'}`,
      );
    }
  }
  const r5k = await retrieve('java 代码', { kind: 'code' }, 10);
  check('kind=code 过滤只返回代码块', r5k.hits.every((h) => h.kind === 'code'), `${r5k.hits.length} 条`);

  console.log('\n--- 6. 边界 ---');
  check('空 query 返回空数组', (await retrieve('   ')).hits.length === 0);

  // 单字查询（中文里很常见：问「锁」就是找这个概念）
  // 曾经返回 0 条——bigram 切不出单字 token，与索引里的 bigram 恒不相等。
  const rOne = await retrieve('锁', {}, 5);
  check('单字查询能命中', rOne.hits.length > 0, `${rOne.hits.length} 条`);
  check('topK=0 返回空数组', (await retrieve('锁', {}, 0)).hits.length === 0);
  const r6 = await retrieve('synchronized 锁', {}, 3);
  check('topK=3 生效', r6.hits.length > 0 && r6.hits.length <= 3, `实际 ${r6.hits.length}`);

  console.log('\n--- 7. 响应结构完整 ---');
  const r7 = await retrieve('索引', {}, 5);
  check(
    '每条命中都有 code/bookSlug/path/kind/score',
    r7.hits.every(
      (h) =>
        typeof h.code === 'string' &&
        typeof h.bookSlug === 'string' &&
        Array.isArray(h.path) &&
        typeof h.kind === 'string' &&
        typeof h.score === 'number',
    ),
  );
  check('tookMs 有值', typeof r7.tookMs === 'number', `${r7.tookMs}ms`);

  console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项未通过`);
  if (failed > 0) process.exitCode = 1;

  await prisma.$disconnect();
}

main().catch((e) => {
  console.error('\n冒烟失败：', e);
  process.exit(1);
});
