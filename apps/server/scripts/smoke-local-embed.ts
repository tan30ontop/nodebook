/**
 * 本地 ONNX 推理冒烟（不依赖 npm 包，不依赖网络）。
 *
 * 验证：分词正确 → 推理可跑 → 语义可辨 → L2 归一化
 */
import path from 'node:path';
import { probeLocal, embedIds, EMBEDDING_DIM } from '../src/domain/rag/local-onnx';
import { WordPieceTokenizer } from '../src/domain/rag/wordpiece';

let failed = 0;
function check(label: string, ok: boolean, detail = '') {
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failed++;
}

const cosine = (a: number[], b: number[]) => a.reduce((s, v, i) => s + v * b[i], 0);
const norm = (v: number[]) => Math.sqrt(v.reduce((s, x) => s + x * x, 0));

async function main() {
  console.log('--- 1. 能力探测 ---');
  const st = probeLocal();
  console.log(`  模型: ${st.modelPath}`);
  console.log(`  库:   ${st.libPath}`);
  check('本地推理可用', st.available, st.reason ?? '');
  if (!st.available) { console.log(failed ? `\n${failed} 项未通过` : ''); process.exit(1); }

  console.log('\n--- 2. 分词器 ---');
  const modelDir = path.dirname(path.dirname(st.modelPath!));
  const tok = WordPieceTokenizer.fromModelDir(modelDir);
  check('词表已加载', tok.size > 20000, `${tok.size} 个 token`);

  const e1 = tok.encode('软件测试岗位');
  console.log(`  "软件测试岗位" → ${e1.inputIds.length} 个 id: [${e1.inputIds.slice(0, 12).join(', ')}...]`);
  console.log(`     tokens: ${e1.tokens.slice(0, 10).join(' ')}`);
  check('含 [CLS] 与 [SEP]', e1.tokens[0] === '[CLS]' && e1.tokens[e1.tokens.length - 1] === '[SEP]');
  check('中文按字切（"软件" → 软/件）', e1.tokens.includes('软') && e1.tokens.includes('件'));
  check('无 [UNK] 泄漏', !e1.tokens.includes('[UNK]'), e1.tokens.filter(t => t === '[UNK]').length + ' 个 UNK');

  const e2 = tok.encode('synchronized 锁的是什么');
  console.log(`  "synchronized 锁的是什么" → ${e2.tokens.join(' ')}`);
  check('英文子词切分生效（synchronized 被切成多段或命中整词）',
    e2.tokens.some(t => t.includes('syn') || t === 'synchronized'));

  console.log('\n--- 3. 推理 ---');
  const t0 = Date.now();
  const v1 = await embedIds(e1.inputIds);
  const t1 = Date.now();
  console.log(`  首次推理 ${t1 - t0}ms`);
  check('维度正确', v1.length === EMBEDDING_DIM, `${v1.length}`);
  check('无 NaN', v1.every(Number.isFinite));
  const n1 = norm(v1);
  check('L2 归一化（模长≈1）', Math.abs(n1 - 1) < 1e-3, n1.toFixed(6));

  const t2 = Date.now();
  const v2 = await embedIds(e1.inputIds);
  console.log(`  二次推理 ${Date.now() - t2}ms`);
  check('同一输入结果稳定', cosine(v1, v2) > 0.999, cosine(v1, v2).toFixed(6));

  console.log('\n--- 4. 语义可辨性（关键） ---');
  const near = tok.encode('测试岗位需要什么技能');
  const far = tok.encode('红烧肉的家常做法');
  const vNear = await embedIds(near.inputIds);
  const vFar = await embedIds(far.inputIds);

  const sNear = cosine(v1, vNear);
  const sFar = cosine(v1, vFar);
  console.log(`  "软件测试岗位" vs "测试岗位需要什么技能" : ${sNear.toFixed(4)}`);
  console.log(`  "软件测试岗位" vs "红烧肉的家常做法"     : ${sFar.toFixed(4)}`);
  check('近义相似度显著高于无关', sNear > sFar + 0.1, `差 ${(sNear - sFar).toFixed(4)}`);

  console.log('\n--- 5. 批量性能 ---');
  const texts = [
    '索引是书后面那页查找表',
    'synchronized 锁的是对象',
    '背包问题和贪心差在哪',
    '行锁的粒度怎么设计',
    '为什么 CPU 会满但锁是对的',
  ];
  const t3 = Date.now();
  for (const t of texts) {
    const enc = tok.encode(t);
    await embedIds(enc.inputIds);
  }
  const elapsed = Date.now() - t3;
  console.log(`  ${texts.length} 条耗时 ${elapsed}ms（${(elapsed / texts.length).toFixed(1)}ms/条）`);
  check('单条 < 200ms', elapsed / texts.length < 200);

  console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项未通过`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((e) => {
  console.error('\n冒烟失败：', e);
  process.exit(1);
});
