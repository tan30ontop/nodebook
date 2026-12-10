/**
 * 把 dbqa 的补编知识点（supplement2.py）转成知识之书认的 Markdown 书。
 *
 * ## 为什么要有这一步
 *
 * 两个项目的数据格式不同：
 *
 *   dbqa      每条记录是独立的 SQLite 行，靠 FTS5 + bm25 检索
 *   知识之书  一本书是一个 Markdown 文件，靠标题树切块 + 向量混合检索
 *
 * 补编内容（15 条教材未覆盖的当代 AI 技术）在 dbqa 里已经写好并验证过，
 * 这里把它搬进知识之书，让两个项目共享同一份知识。
 *
 * ## 标题层级怎么设计
 *
 * 知识之书的切块规则（apps/server/src/domain/rag/chunk.ts）：
 *   一级颗粒 = 一个章节节点（`##` 及以下；只有 `#` 时按 `#` 切）
 *
 * 故用两层：
 *   `#`  书名
 *   `##` 分组（按教材项目归类，如「机器学习基础」「生成式 AI」）
 *   `###` 单个概念
 *
 * 每个 `###` 就是一个切片，检索时能独立命中。
 *
 * ## 为什么不留空行分节
 *
 * chunk.ts 对过长章节会按空行再切，但补编每条 700~900 字，
 * 远低于 TARGET_CHARS，不会被二次切分——一条概念 = 一个切片，符合预期。
 *
 * 用法：
 *   bun scripts/import-dbqa-supplement.ts --dry      只看生成的 markdown
 *   bun scripts/import-dbqa-supplement.ts            生成并导入
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const DBQA = path.resolve(ROOT, '..', 'dbqa');
const OUT_MD = path.join(ROOT, 'data', 'ai-modern-concepts.md');

/** 书在知识之书里的标识 */
const BOOK_SLUG = 'ai-modern-concepts';
const BOOK_TITLE = '人工智能导论 · 当代技术补编';
const BOOK_AUTHOR = '公开百科整理';

/**
 * 分组：把 15 个概念按主题归到几个 `##` 下。
 *
 * 不用 dbqa 的「项目一到项目十一」——那是教材的章节结构，
 * 而这 15 个概念本来就不属于任何单一项目。
 * 按技术方向分组，读者更容易顺着读。
 */
const GROUPS: Array<{ title: string; codes: string[] }> = [
  { title: '模型压缩与高效部署', codes: ['W1', 'W3', 'W2'] },
  { title: '训练范式', codes: ['W8', 'W9', 'W10', 'W11', 'W4'] },
  { title: '网络结构与自动设计', codes: ['W7', 'W12'] },
  { title: '生成式 AI', codes: ['W5', 'W6', 'W15'] },
  { title: '多模态与安全', codes: ['W13', 'W14'] },
];

interface Item {
  code: string;
  topic: string;
  category: string;
  body: string;
}

/**
 * 从 dbqa 的 supplement2.py 取数据。
 *
 * 用 python 导出 JSON 而不是直接解析 py 文件：
 * 正文里有大量引号、换行、中文标点，手写解析器必然出错。
 * 让 python 自己 import 再 json.dumps 最可靠。
 */
function loadFromDbqa(): Item[] {
  const py = `
import sys, json
sys.path.insert(0, ${JSON.stringify(path.join(DBQA, 'examples', 'ai-intro'))})
from supplement2 import SUPPLEMENT2
out = [{"code": c, "topic": t, "category": cat, "body": b}
       for c, t, cat, _proj, b in SUPPLEMENT2]
print(json.dumps(out, ensure_ascii=False))
`;
  const r = spawnSync('python3', ['-c', py], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });

  if (r.status !== 0) {
    throw new Error(`读取 supplement2.py 失败：${(r.stderr ?? '').slice(0, 400)}`);
  }
  return JSON.parse(r.stdout) as Item[];
}

/** 生成整本书的 Markdown */
function renderMarkdown(items: Item[]): string {
  const byCode = new Map(items.map((it) => [it.code, it]));

  // 先算总量，写进前言（这个数字要真实，不编）
  const totalChars = items.reduce((n, it) => n + it.body.length, 0);

  const lines: string[] = [];

  lines.push(`# ${BOOK_TITLE}`);
  lines.push('');
  lines.push(
    '本书收录人工智能导论课程**教材范围之外**、但学习者一定会遇到的当代技术概念。',
    '',
    `共 ${items.length} 个概念，约 ${totalChars.toLocaleString()} 字。`,
    '',
    '## 关于来源',
    '',
    '每条内容依据**英文维基百科公开摘要**（CC BY-SA 4.0）译写整理，',
    '按教材的讲解体例（是什么 / 为什么需要 / 核心机制 / 常见误区）重写，',
    '不是维基的逐句翻译，也不是教材原文。',
    '',
    '正文中的具体数字（参数量、显存、温度值等）均取自维基原文。',
    '每条末尾标注对应条目与许可协议，便于追溯。',
    '',
    '---',
  );

  for (const group of GROUPS) {
    const groupItems = group.codes.map((c) => byCode.get(c)).filter(Boolean) as Item[];
    if (groupItems.length === 0) continue;

    lines.push('');
    lines.push(`## ${group.title}`);
    lines.push('');

    for (const it of groupItems) {
      lines.push(`### ${it.topic}`);
      lines.push('');
      // body 内部用 \n 分行，直接写进 markdown 即可
      lines.push(it.body.trim());
      lines.push('');
    }
  }

  // 兜底：GROUPS 没覆盖到的概念单独成组
  const covered = new Set(GROUPS.flatMap((g) => g.codes));
  const rest = items.filter((it) => !covered.has(it.code));
  if (rest.length > 0) {
    lines.push('');
    lines.push('## 其他');
    lines.push('');
    for (const it of rest) {
      lines.push(`### ${it.topic}`);
      lines.push('');
      lines.push(it.body.trim());
      lines.push('');
    }
  }

  return lines.join('\n');
}

async function main() {
  const dry = process.argv.includes('--dry');

  console.log('=== dbqa 补编 → 知识之书 ===\n');

  // 1. 取数据
  console.log(`--- 1. 读取 ${path.relative(ROOT, DBQA)}/examples/ai-intro/supplement2.py ---`);
  const items = loadFromDbqa();
  console.log(`  ${items.length} 个概念`);

  // 2. 生成 markdown
  console.log('\n--- 2. 生成 Markdown ---');
  const md = renderMarkdown(items);
  console.log(`  ${md.length.toLocaleString()} 字符`);

  // 校验：每个概念都要出现，且只出现一次
  for (const it of items) {
    const n = md.split(`### ${it.topic}`).length - 1;
    if (n !== 1) {
      throw new Error(`概念「${it.topic}」标题出现 ${n} 次（应为 1）`);
    }
  }
  console.log('  ✓ 15 个标题各出现一次');

  if (dry) {
    console.log('\n--- 生成的 Markdown（前 60 行）---');
    console.log(md.split('\n').slice(0, 60).join('\n'));
    console.log('\n[--dry] 未写文件、未导入');
    return;
  }

  // 3. 写文件
  fs.mkdirSync(path.dirname(OUT_MD), { recursive: true });
  fs.writeFileSync(OUT_MD, md, 'utf8');
  console.log(`\n--- 3. 已写入 ${path.relative(ROOT, OUT_MD)} ---`);

  // 4. 导入
  console.log('\n--- 4. 导入知识之书 ---');
  const payload = JSON.stringify({
    slug: BOOK_SLUG,
    title: BOOK_TITLE,
    author: BOOK_AUTHOR,
    content: md,
  });

  const r = spawnSync(
    'curl',
    [
      '-s', '--max-time', '300',
      '-X', 'POST', 'http://127.0.0.1:3001/api/admin/books',
      '-H', 'Content-Type: application/json',
      '--data-binary', '@-',
    ],
    { input: payload, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
  );

  if (r.status !== 0) {
    throw new Error(`导入失败：${(r.stderr ?? '').slice(0, 300)}`);
  }

  let res: Record<string, unknown>;
  try {
    res = JSON.parse(r.stdout);
  } catch {
    throw new Error(`响应不是 JSON：${r.stdout.slice(0, 300)}`);
  }

  if (res.error || res.statusCode >= 400) {
    throw new Error(`导入被拒：${JSON.stringify(res).slice(0, 400)}`);
  }

  console.log(`  ${res.documents} 节 / ${res.chunks} 切片 / ${res.embedded} 向量`);
  if (Array.isArray(res.warnings) && res.warnings.length > 0) {
    console.log(`  提示 ${res.warnings.length} 条（过短章节等，通常无害）`);
  }
  console.log('\n=== 完成 ===');
  console.log(`  书 slug：${BOOK_SLUG}`);
  console.log(`  检索：curl "http://127.0.0.1:3001/api/search?q=知识蒸馏&book=${BOOK_SLUG}"`);
}

main().catch((e) => {
  console.error('\n失败：', e instanceof Error ? e.message : e);
  process.exit(1);
});
