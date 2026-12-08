/**
 * 源码包 → 书（markdown）。
 *
 * 用法：
 *   bun scripts/pack-codebook.ts --dir <源码目录> --out <输出.md> [--title 书名]
 *
 * ## 为什么需要它
 *
 * 教材配套资源、项目源码包这类材料，天然是「目录树 + 若干源文件」，
 * 不是 markdown。但本项目的切块器认 markdown 标题与代码围栏——
 * 所以只要把目录结构翻译成标题、把文件内容包进围栏，就能直接入库，
 * 且代码块会被切成 kind='code' 切片（可被「找代码」类查询命中）。
 *
 * ## 转换规则
 *
 *   一级目录  → ## N. <目录名>          （项目/章）
 *   源文件    → ### N.M <文件名>        （任务/节）
 *   文件内容  → ```<lang> 围栏
 *   图片等    → 跳过（二进制，检索无意义）
 *
 * 编号是自动生成的，不是原目录名里的数字——
 * 因为源目录名常带中文序号（「项目3人工智能编程语言Python」），
 * 直接解析既不可靠也不好排序，不如按遍历顺序重新编号。
 *
 * ## 为什么不做「一个文件一本书」
 *
 * 8 个文件变成 8 本「书」，检索时你得挨个点。
 * 它们本来是同一个教材的配套资源，做成一本、按项目分节，
 * 才符合「打开一本书看目录」的心智模型。
 */

import fs from 'node:fs';
import path from 'node:path';

/** 扩展名 → markdown 围栏语言标记 */
const LANG_OF: Record<string, string> = {
  '.py': 'python',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.ts': 'typescript',
  '.tsx': 'tsx',
  '.jsx': 'jsx',
  '.java': 'java',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.hpp': 'cpp',
  '.go': 'go',
  '.rs': 'rust',
  '.rb': 'ruby',
  '.php': 'php',
  '.sh': 'bash',
  '.sql': 'sql',
  '.html': 'html',
  '.css': 'css',
  '.json': 'json',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.toml': 'toml',
  '.xml': 'xml',
  '.md': 'markdown',
  '.txt': 'text',
  '.ini': 'ini',
  '.conf': 'ini',
  '.properties': 'properties',
};

/** 二进制/无检索价值：直接跳过 */
const SKIP_EXT = new Set([
  '.jpg', '.jpeg', '.png', '.gif', '.bmp', '.ico', '.webp', '.svg',
  '.mp3', '.mp4', '.avi', '.mov', '.wav',
  '.zip', '.tar', '.gz', '.7z', '.rar',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.class', '.pyc',
  '.ttf', '.otf', '.woff', '.woff2',
]);

/** 单文件超过这个大小就截断：检索用不到全文，且会撑爆切片 */
const MAX_FILE_CHARS = 40_000;

interface Args {
  dir: string;
  out: string;
  title: string;
}

function parseArgs(argv: string[]): Args {
  const out: Partial<Args> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--dir') out.dir = next();
    else if (a === '--out') out.out = next();
    else if (a === '--title') out.title = next();
  }
  if (!out.dir) throw new Error('缺少 --dir');
  const dir = path.resolve(out.dir);
  if (!fs.existsSync(dir)) throw new Error(`目录不存在：${dir}`);
  return {
    dir,
    out: path.resolve(out.out ?? 'codebook.md'),
    title: out.title ?? path.basename(dir),
  };
}

interface Entry {
  /** 相对路径 */
  rel: string;
  /** 目录名（一级分组） */
  group: string;
  /** 文件名 */
  name: string;
  abs: string;
  lang: string;
}

/**
 * 收集文件。
 *
 * 只做一层「分组」：源码目录的第一层子目录作为章，其下的文件（含更深层级）
 * 都归到该章。这样「项目3/Python/任务1.py」和「项目3/x.py」都在同一章，
 * 符合教材「一个项目一节」的组织方式。
 */
function collect(dir: string): { groups: Map<string, Entry[]>; skipped: string[] } {
  const groups = new Map<string, Entry[]>();
  const skipped: string[] = [];

  const walk = (cur: string, group: string | null) => {
    const entries = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name, 'zh'),
    );

    for (const e of entries) {
      // 隐藏目录与常见构建产物直接跳过
      if (e.name.startsWith('.')) continue;
      if (e.name === 'node_modules' || e.name === '__pycache__') continue;

      const abs = path.join(cur, e.name);

      if (e.isDirectory()) {
        // 第一层子目录 = 章；更深的层级沿用外层章
        walk(abs, group ?? e.name);
        continue;
      }

      const ext = path.extname(e.name).toLowerCase();
      if (SKIP_EXT.has(ext)) {
        skipped.push(path.relative(dir, abs));
        continue;
      }

      const lang = LANG_OF[ext];
      if (!lang) {
        skipped.push(path.relative(dir, abs));
        continue;
      }

      // 文件直接位于根下时，归入「根目录」章
      const g = group ?? '根目录';
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g)!.push({
        rel: path.relative(dir, abs),
        group: g,
        name: e.name,
        abs,
        lang,
      });
    }
  };

  walk(dir, null);
  return { groups, skipped };
}

/**
 * 在代码开头插一行「文件路径」注释。
 *
 * 用各语言自己的注释语法，保证插进去之后仍是合法代码
 * （虽然本项目不执行它，但保持语法正确未来才能做「代码可运行性」检查）。
 */
function withPathComment(content: string, rel: string, lang: string): string {
  const note =
    lang === 'python' || lang === 'bash' || lang === 'yaml' || lang === 'toml' || lang === 'ini'
      ? `# 文件：${rel}`
      : lang === 'sql'
        ? `-- 文件：${rel}`
        : lang === 'html' || lang === 'xml' || lang === 'markdown'
          ? `<!-- 文件：${rel} -->`
          : `// 文件：${rel}`;

  // 若文件已有 shebang 或编码声明，插在它们之后（保持在文件头但不是第一行）
  const head = content.split('\n', 3);
  const isShebang = head[0]?.startsWith('#!');
  const isCoding = /^#.*coding[:=]/.test(head[0] ?? '') || /^#.*coding[:=]/.test(head[1] ?? '');

  if (isShebang) {
    const rest = content.slice(head[0].length);
    return `${head[0]}\n${note}${rest}`;
  }
  if (isCoding) {
    // 编码声明必须在第 1 或第 2 行，故插到第 2 行之后
    return `${head[0]}\n${note}\n${content.slice(head[0].length + 1)}`;
  }
  return `${note}\n${content}`;
}

/** 把一段文本安全地放进围栏：内部若已有 ``` 就加长围栏 */
function fence(content: string, lang: string): string {
  // 找内容里最长的连续反引号串，围栏要比它长
  const runs = content.match(/`+/g) ?? [];
  const longest = runs.reduce((m, r) => Math.max(m, r.length), 0);
  const mark = '`'.repeat(Math.max(3, longest + 1));
  return `${mark}${lang}\n${content.trimEnd()}\n${mark}`;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const { groups, skipped } = collect(args.dir);

  if (groups.size === 0) {
    console.error('没有找到可用的文本文件。');
    process.exit(1);
  }

  const lines: string[] = [];
  lines.push(`# ${args.title}`);
  lines.push('');
  lines.push(`> 由源码包自动生成，共 ${groups.size} 组。`);
  lines.push('');

  let g = 0;
  let fileCount = 0;
  let totalChars = 0;

  for (const [groupName, entries] of groups) {
    g++;
    /*
     * 标题**不带编号**，让切块器自动编号。
     *
     * 第一版写成 `## 1. 项目3...` + `### 1.1 任务1.py`，结果编号错乱：
     * 切块器把「2. 项目8自动驾驶」解析成显式编号 "2"，
     * 但它其实是第 3 个 H2，于是自动编号与显式编号打架，
     * 生成出 1.6（应为 2）、2.1（应为 2.1 但父节点错了）这类混乱结构。
     *
     * 根因不在切块器——它按「显式编号优先」处理是合理的
     * （书里印的编号就该用书里的）。是生成器不该伪造编号。
     * 交给切块器按 H2/H3 深度与出现顺序自动编号，永远一致。
     */
    lines.push(`## ${groupName}`);
    lines.push('');

    let f = 0;
    for (const e of entries) {
      f++;
      let content = fs.readFileSync(e.abs, 'utf8');

      let truncated = false;
      if (content.length > MAX_FILE_CHARS) {
        content = content.slice(0, MAX_FILE_CHARS);
        truncated = true;
      }

      lines.push(`### ${e.name}`);
      lines.push('');

      /*
       * 路径不能单独成段。
       *
       * 第一版写成「文件：`xxx.py`」独立一段，结果被切块器切成一个 24 字符的
       * text 切片，而它因为标题加权拿到高分，把真正的代码挤到第 3 位
       * （实测「机器人怎么避障」top2 全是路径行，代码在第 3）。
       *
       * 现在把路径作为代码块的第一行注释：既保住「按文件名能被搜到」，
       * 又让路径与代码在同一个 kind='code' 切片里，不再单独占位。
       */
      lines.push(fence(withPathComment(content, e.rel, e.lang), e.lang));
      if (truncated) {
        lines.push('');
        lines.push(`> ⚠️ 文件超过 ${MAX_FILE_CHARS} 字符，此处只保留前段。`);
      }
      lines.push('');

      fileCount++;
      totalChars += content.length;
    }
  }

  const md = lines.join('\n');
  fs.mkdirSync(path.dirname(args.out), { recursive: true });
  fs.writeFileSync(args.out, md, 'utf8');

  console.log(`✓ 已生成 ${path.relative(process.cwd(), args.out)}`);
  console.log(`  ${groups.size} 组 / ${fileCount} 个文件 / ${totalChars} 字符 / ${md.length} 字符 markdown`);
  for (const [name, entries] of groups) {
    console.log(`    ${name}: ${entries.length} 个文件`);
  }
  if (skipped.length > 0) {
    console.log(`  跳过 ${skipped.length} 个（二进制或不支持的类型）：`);
    for (const s of skipped.slice(0, 6)) console.log(`    ${s}`);
    if (skipped.length > 6) console.log(`    … 其余 ${skipped.length - 6} 个`);
  }
  console.log(`\n导入：curl -X POST http://127.0.0.1:3001/api/admin/books \\`);
  console.log(`        -H 'Content-Type: application/json' -d @book.json`);
}

main();
