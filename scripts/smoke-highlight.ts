/**
 * 高亮逻辑验证（纯函数，不依赖浏览器）。
 *
 * 用法（仓库根）：bun scripts/smoke-highlight.ts
 *
 * 为什么单独测：高亮是纯文本变换，出错会直接污染用户看到的正文
 * （标错位置、改动内容、破坏缩进）。而且它有多个易错边界：
 * 重叠词、大小写、跨中英、HTML 特殊字符、超长代码。
 */

import {
  extractTerms,
  highlight,
  mergeSegments,
} from '../apps/web/src/lib/highlight';

let failed = 0;
function check(label: string, ok: boolean, detail = '') {
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failed++;
}

/** 把片段拼回原文本（不含标记） */
const rejoin = (segs: { text: string }[]) => segs.map((s) => s.text).join('');

/** 取命中的片段 */
const hitsOf = (segs: { text: string; hit: boolean }[]) =>
  segs.filter((s) => s.hit).map((s) => s.text);

console.log('--- 1. 词提取 ---');
{
  const t = extractTerms('synchronized 锁的是哪个对象');
  console.log(`  「synchronized 锁的是哪个对象」→ ${t.join(' | ')}`);
  check('含英文整词', t.includes('synchronized'));
  check('含中文单字', t.includes('锁'));
  check('含中文整段', t.some((x) => x.includes('哪个对象')));
  check('长度降序', t.every((x, i) => i === 0 || t[i - 1].length >= x.length));
}

{
  const t = extractTerms('索引');
  check('两字查询提取出整词', t.includes('索引'), t.join('|'));
}

{
  const t = extractTerms('a 的');
  check('单字母英文被过滤', !t.includes('a'), t.join('|'));
}

{
  check('空查询返回空数组', extractTerms('   ').length === 0);
}

console.log('\n--- 2. 基本高亮 ---');
{
  const segs = mergeSegments(highlight('索引只存排序后的键与行指针', extractTerms('索引')));
  check('拼回后与原文本完全一致', rejoin(segs) === '索引只存排序后的键与行指针');
  check('命中「索引」', hitsOf(segs).includes('索引'), hitsOf(segs).join(','));
}

console.log('\n--- 3. 多次出现 ---');
{
  // 这句话里「锁」出现 2 次：锁的对象 / 锁的范围
  const text = '锁的对象不同，锁的范围也不同';
  const segs = mergeSegments(highlight(text, extractTerms('锁')));
  check('拼回一致', rejoin(segs) === text);
  check('标出全部 2 处「锁」', hitsOf(segs).filter((x) => x === '锁').length === 2, String(hitsOf(segs).length));
}

console.log('\n--- 4. 重叠词优先级（长的先） ---');
{
  // 「静态方法」既是整段也是 bigram 组合，应整体命中而不是拆成「静态」+「方法」
  const segs = mergeSegments(highlight('静态方法锁的是类对象', extractTerms('静态方法')));
  check('拼回一致', rejoin(segs) === '静态方法锁的是类对象');
  check('整段命中「静态方法」', hitsOf(segs).includes('静态方法'), hitsOf(segs).join(','));
}

console.log('\n--- 5. 大小写 ---');
{
  const segs = mergeSegments(highlight('new ReentrantLock() 与 reentrantlock', extractTerms('reentrantlock')));
  check('拼回一致', rejoin(segs) === 'new ReentrantLock() 与 reentrantlock');
  const hits = hitsOf(segs);
  check('两种大小写都命中', hits.length === 2, hits.join(','));
  check('保留原文大小写', hits.includes('ReentrantLock') && hits.includes('reentrantlock'), hits.join(','));
}

console.log('\n--- 6. 跨中英混合 ---');
{
  const text = 'synchronized 关键字锁的是对象';
  const segs = mergeSegments(highlight(text, extractTerms('synchronized 锁')));
  check('拼回一致', rejoin(segs) === text);
  check('英文命中', hitsOf(segs).includes('synchronized'));
  check('中文命中', hitsOf(segs).includes('锁'));
}

console.log('\n--- 7. 代码块：缩进与符号不能变 ---');
{
  const code = 'def f():\n    if x < 3:\n        return "a & b"\n';
  const segs = mergeSegments(highlight(code, extractTerms('return')));
  check('拼回逐字节一致', rejoin(segs) === code);
  check('缩进保留', rejoin(segs).includes('        return'));
  check('特殊字符未转义', rejoin(segs).includes('x < 3') && rejoin(segs).includes('"a & b"'));
}

console.log('\n--- 8. HTML 特殊字符（安全性） ---');
{
  const text = '<script>alert(1)</script> 与 a & b';
  const segs = mergeSegments(highlight(text, extractTerms('alert')));
  check('拼回一致', rejoin(segs) === text);
  // 我们是 React 节点渲染，不做 HTML 转义；
  // 只要片段拼回原文就等于「不注入」，React 会自动转义文本节点
  check('未引入多余字符', !rejoin(segs).includes('&lt;'));
}

console.log('\n--- 9. 无命中 ---');
{
  const text = '完全无关的内容';
  const segs = mergeSegments(highlight(text, extractTerms('synchronized')));
  check('拼回一致', rejoin(segs) === text);
  check('无命中片段', hitsOf(segs).length === 0);
  check('只有一段', segs.length === 1, String(segs.length));
}

console.log('\n--- 10. 空输入 ---');
{
  check('空文本', highlight('', ['x']).length === 1 && highlight('', ['x'])[0].text === '');
  check('空词表', highlight('abc', []).length === 1);
}

console.log('\n--- 11. 性能（长代码块） ---');
{
  const big = Array.from({ length: 300 }, (_, i) => `  int v${i} = ${i}; // 这是第 ${i} 行`).join('\n');
  const terms = extractTerms('索引 锁 行 synchronized');
  const t0 = performance.now();
  const segs = mergeSegments(highlight(big, terms));
  const ms = performance.now() - t0;
  console.log(`  ${big.length} 字符 / ${terms.length} 词 → ${ms.toFixed(1)}ms`);
  check('拼回一致', rejoin(segs) === big);
  check('单次 < 30ms', ms < 30);
}

console.log('\n--- 12. 词数上限 ---');
{
  const longQuery = '索引 锁 线程 数据库 缓存 事务 隔离 级别 并发 控制 算法 动态 规划 贪心 背包 数学 微积分 导数 积分 概率 统计 模型 训练 推理';
  const t = extractTerms(longQuery);
  check('不超过 24 个词', t.length <= 24, String(t.length));
}

console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项未通过`);
if (failed > 0) process.exitCode = 1;
