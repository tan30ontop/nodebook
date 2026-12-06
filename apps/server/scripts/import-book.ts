/**
 * 从本地文件批量导入书。
 *
 * 用法（仓库根）：
 *   bun apps/server/scripts/import-book.ts --dir ./books
 *   bun apps/server/scripts/import-book.ts --file path/to/book.md --slug my-book --title "书名"
 *
 * 目录模式：每个 .md 文件当一本书，slug 取文件名（非 ASCII 时用序号）。
 *
 * 为什么不走 HTTP：批量导入几十本书时，走 HTTP 每个请求都要重新切块 + 嵌入，
 * 而脚本可以一次完成并直接调 store 层，省掉序列化与网络开销。
 */

import fs from 'node:fs';
import path from 'node:path';
import { importBook } from '../src/domain/rag/store';

interface Args {
  dir?: string;
  file?: string;
  slug?: string;
  title?: string;
  author?: string;
  edition?: string;
}

function parseArgs(argv: string[]): Args {
  const out: Args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    switch (a) {
      case '--dir':
        out.dir = next();
        break;
      case '--file':
        out.file = next();
        break;
      case '--slug':
        out.slug = next();
        break;
      case '--title':
        out.title = next();
        break;
      case '--author':
        out.author = next();
        break;
      case '--edition':
        out.edition = next();
        break;
    }
  }
  return out;
}

/** 文件名 → slug：只保留小写字母数字与短横线；中文名退化为序号 */
function toSlug(name: string, index: number): string {
  const base = name.toLowerCase().replace(/\.[^.]+$/, '');
  const ascii = base.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  // 纯中文名转出来是空的，用序号兜底（保证 slug 稳定且可读）
  if (ascii.length < 2) return `book-${index}`;
  return ascii.slice(0, 60);
}

/** 递归收集 .md 文件，跳过隐藏目录 */
function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir)) {
    if (entry.startsWith('.')) continue;
    const p = path.join(dir, entry);
    const st = fs.statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (entry.endsWith('.md')) out.push(p);
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (!args.dir && !args.file) {
    console.error('用法：bun import-book.ts --dir <目录> 或 --file <文件> [--slug x --title y]');
    process.exit(1);
  }

  const targets: string[] = args.dir ? walk(args.dir) : [args.file!];
  if (targets.length === 0) {
    console.error('没有找到 .md 文件');
    process.exit(1);
  }

  console.log(`待导入 ${targets.length} 个文件\n`);

  let ok = 0;
  let failed = 0;

  for (let i = 0; i < targets.length; i++) {
    const file = targets[i];
    const content = fs.readFileSync(file, 'utf8');
    if (!content.trim()) {
      console.log(`  跳过（空文件）${path.basename(file)}`);
      continue;
    }

    const slug = args.slug ?? toSlug(path.basename(file), i);
    const title = args.title ?? path.basename(file).replace(/\.md$/, '');

    try {
      const result = await importBook({
        slug,
        title,
        author: args.author,
        edition: args.edition,
        content,
      });
      ok++;
      console.log(
        `  ✓ ${slug.padEnd(24)} ${result.documents} 节 / ${result.chunks} 片` +
          (result.embedded > 0 ? ` / ${result.embedded} 向量` : ''),
      );
      // 警告不阻断导入，但要让人看见（短块、未闭合围栏之类）
      for (const w of result.warnings.slice(0, 3)) console.log(`      ⚠ ${w}`);
      if (result.warnings.length > 3) {
        console.log(`      … 另有 ${result.warnings.length - 3} 条警告`);
      }
    } catch (err) {
      failed++;
      console.error(`  ✗ ${slug}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  console.log(`\n完成：${ok} 成功，${failed} 失败`);
  if (failed > 0) process.exitCode = 1;

  const { prisma } = await import('../src/domain/db/prisma');
  await prisma.$disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
