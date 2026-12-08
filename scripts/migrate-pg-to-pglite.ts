/**
 * PostgreSQL → PGlite 数据迁移。
 *
 * 用途：U 盘包里预置好数据，目标机首次启动就是「有书的」状态。
 *
 * ## 为什么要迁
 *
 * 部署有两种形态，数据库格式不通用：
 *
 *   Docker 版   PostgreSQL 16（独立进程，数据在 pgdata 卷里）
 *   U 盘版      PGlite（进程内 WASM，数据在 data/ 目录）
 *
 * 两边的 SQL 方言一致（PGlite 就是 Postgres 编到 WASM），
 * 但存储格式完全不同，不能直接拷目录。故走「导成 SQL 再灌」。
 *
 * ## 为什么用 --inserts 而不是 COPY
 *
 * pg_dump 默认用 COPY，速度快得多，但需要 psql/pg 客户端的 COPY 协议。
 * 实测 PGlite 的 `exec('COPY ... FROM STDIN')` 会挂住（它在等 stdin，
 * 而 exec 没有 stdin 通道）。
 *
 * `--inserts` 生成纯 INSERT 语句，PGlite 的 exec 能直接吃。
 * 代价是体积——1165 条带 512 维向量的切片约 13MB，可接受。
 *
 * ## psql 元命令要过滤
 *
 * pg_dump 输出里有 `\restrict`、`\unrestrict` 这类反斜杠命令，
 * 那是 psql 客户端指令，不是 SQL。PGlite 执行会报语法错。
 * 逐行过滤掉以反斜杠开头的行即可。
 *
 * ## 事务包裹
 *
 * 1165 条 INSERT 逐条提交会很慢（PGlite 每条都要 fsync）。
 * 用单个事务包起来，实测快一个数量级。
 *
 * 用法：
 *   bun scripts/migrate-pg-to-pglite.ts --out ./data
 *   bun scripts/migrate-pg-to-pglite.ts --out ./data --from-dump data.sql
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
/*
 * 从 apps/server 的 node_modules 取 PGlite。
 *
 * 根目录没装它（只有 server 需要），所以用 createRequire 指定解析起点，
 * 而不是直接 import —— 否则从仓库根跑脚本会报 Cannot find module。
 */
import { createRequire } from 'node:module';
const serverRequire = createRequire(path.join(process.cwd(), 'apps', 'server', 'index.js'));
type PGliteCtor = new (opts: { dataDir: string }) => {
  waitReady: Promise<void>;
  exec(sql: string): Promise<unknown>;
  query<T = Record<string, unknown>>(sql: string): Promise<{ rows: T[] }>;
  close(): Promise<void>;
};
const { PGlite } = serverRequire('@electric-sql/pglite') as { PGlite: PGliteCtor };

interface Args {
  out: string;
  fromDump: string | null;
  container: string;
  database: string;
  user: string;
}

function parseArgs(argv: string[]): Args {
  const a: Partial<Args> = {};
  for (let i = 0; i < argv.length; i++) {
    const cur = argv[i];
    if (cur === '--out') a.out = argv[++i];
    else if (cur === '--from-dump') a.fromDump = argv[++i];
    else if (cur === '--container') a.container = argv[++i];
    else if (cur === '--database') a.database = argv[++i];
    else if (cur === '--user') a.user = argv[++i];
  }
  if (!a.out) throw new Error('缺少 --out');
  return {
    out: path.resolve(a.out),
    fromDump: a.fromDump ? path.resolve(a.fromDump) : null,
    container: a.container ?? 'bok-postgres',
    database: a.database ?? 'bok',
    user: a.user ?? 'bok',
  };
}

/** 从运行中的容器导出纯 INSERT 数据 */
function dumpFromContainer(args: Args): string {
  console.log(`  从容器 ${args.container} 导出…`);
  const r = spawnSync(
    'docker',
    [
      'exec', args.container,
      'pg_dump', '-U', args.user,
      '--no-owner', '--no-acl',
      // --inserts 生成纯 INSERT；--column-inserts 连列名一起写，更抗 schema 变动
      '--data-only', '--column-inserts',
      // 别输出 SET 之类的会话配置
      '--no-comments',
      args.database,
    ],
    { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 },
  );

  if (r.status !== 0) {
    throw new Error(`pg_dump 失败：${(r.stderr || '').slice(0, 400)}`);
  }
  return r.stdout;
}

/**
 * 把 pg_dump 输出清洗成 PGlite 能执行的语句列表。
 *
 * ## 关键教训：不能在行级别过滤
 *
 * 第一版按行扫描，删掉以 `--` 开头的行（想去掉 pg_dump 的注释）。
 * 结果把书的正文也删了——书里有 markdown 代码块，
 * 内容含 `-- 这是 SQL 注释` 这样的行，而 pg_dump 把整段正文
 * **原样嵌在 INSERT 的字符串字面量里**。
 *
 * 删掉字符串内部的若干行 → 字符串被撕开 → 后续切分全乱，
 * 报 `syntax error at or near "<某个 id>"`，看起来像切分器的问题，
 * 实际是清洗阶段就破坏了数据。
 *
 * ## 正确做法：先切语句，再在语句级别判断
 *
 * splitStatements 会正确跳过字符串内部，所以在语句边界上做过滤是安全的：
 *   - 以 `\` 开头的是 psql 元命令（\restrict / \connect）
 *   - SET / SELECT pg_catalog.* 是会话设置，PGlite 单连接不需要
 *   - `public.` 前缀要去掉（PGlite 的 search_path 不一定含 public）
 */
function cleanStatements(raw: string): string[] {
  const stmts = splitStatements(raw);
  const out: string[] = [];

  for (const rawSt of stmts) {
    /*
     * 先剥掉语句开头的注释行。
     *
     * pg_dump 的每个数据块前都有这样一段：
     *
     *   --
     *   -- Data for Name: Book; Type: TABLE DATA; Schema: public; Owner: -
     *   --
     *
     * 注意结尾的 `--` 没有分号！所以切分器会把它和后面第一条 INSERT
     * 合并成一条语句。而合并后的语句以 `--` 开头，
     * 下面的 /^(INSERT|CREATE|...)/ 检查不通过，整块被丢弃。
     *
     * 实测后果：每张表的第 1 条 INSERT 都被吃掉
     * （27→26 本、399→398 节、1165→1164 片，每表正好少 1）。
     *
     * 剥注释必须在切分之后做——在切分之前按行删 `--` 会破坏
     * 字符串字面量（书的正文里含 SQL 注释）。
     */
    const lines = rawSt.split('\n');
    let firstCode = 0;
    while (firstCode < lines.length && /^\s*(--.*)?$/.test(lines[firstCode])) firstCode++;
    const t = lines.slice(firstCode).join('\n').trim();

    if (!t) continue;

    // psql 元命令
    if (t.startsWith('\\')) continue;

    const head = t.slice(0, 60).toUpperCase();

    // 会话设置
    if (/^SET\s/.test(head)) continue;
    if (/^SELECT\s+PG_CATALOG\.SET_CONFIG/.test(head)) continue;
    if (/^SELECT\s+PG_CATALOG\.SETVAL/.test(head)) continue;
    if (/^ALTER\s+TABLE\s+\S+\s+OWNER\s+TO/.test(head)) continue;

    // 只保留我们关心的
    if (!/^(INSERT|CREATE|ALTER|COMMENT|GRANT|INDEX)\b/i.test(t)) continue;

    /*
     * 跳过 Prisma 的迁移历史表。
     *
     * PGlite 版不用 prisma migrate（它的 CLI 又大又脆，
     * 实测在 alpine+glibc 下会 OOM），表结构由 migration.sql 直接建。
     * 故 _prisma_migrations 里那些行没有意义，且目标库里根本没这张表。
     */
    if (/\b_prisma_migrations\b/.test(t)) continue;

    /*
     * 去 public. 前缀。
     *
     * 两个理由：
     *   1. PGlite 的 search_path 不一定含 public，带前缀可能解析失败
     *   2. 更重要——后面 rank() 要按表名排序，而
     *      /^INSERT\s+INTO\s+"?(\w+)"?/ 对 "INSERT INTO public.\"Chunk\""
     *      匹配到的是 "public" 而不是 "Chunk"，排序会全部失效
     *      （第一版就是这么错的：加了排序但完全没生效）
     */
    const fixed = t
      .replace(/^INSERT\s+INTO\s+public\./i, 'INSERT INTO ')
      .replace(/^CREATE\s+(TABLE|INDEX)\s+public\./i, (_m, kw) => `CREATE ${kw} `)
      .replace(/^ALTER\s+TABLE\s+public\./i, 'ALTER TABLE ');

    out.push(fixed);
  }

  /*
   * 按外键依赖重排：被引用的表先插。
   *
   * pg_dump 默认按字母序输出表：Book, Chunk, Document, Session, User。
   * 而 Chunk.documentId → Document.id、Document.bookId → Book.id，
   * 按字母序执行必撞外键（实测报
   * insert or update on table "Chunk" violates foreign key constraint
   * "Chunk_documentId_fkey"）。
   *
   * 依赖链：Book ← Document ← Chunk
   * 故顺序 Book → Document → Chunk → 其余。
   *
   * 注意：这段必须放在**去完 public. 前缀之后**——
   * rank 用 /^INSERT\s+INTO\s+"?(\w+)"?/ 取表名，
   * 若语句还是 `INSERT INTO public."Chunk"`，取到的是 "public"，
   * order.indexOf 全 -1，排序静默失效。
   */
  const order = ['Book', 'Document', 'Chunk', 'Session', 'User'];

  const rank = (st: string): number => {
    const m = /^INSERT\s+INTO\s+"?(\w+)"?/i.exec(st);
    if (!m) return order.length + 1;
    const idx = order.indexOf(m[1]);
    return idx === -1 ? order.length : idx;
  };

  return out
    .map((st, i) => ({ st, i, r: rank(st) }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.st);
}

/**
 * 按「真正的语句边界」切分 SQL。
 *
 * ## 为什么不能按行切
 *
 * pg_dump --column-inserts 看似「一条 INSERT 一行」，但**不成立**——
 * 书的正文里有 markdown 代码块，含真实换行，被原样嵌进 SQL 字符串字面量里。
 * 按行切会把一条 INSERT 从字符串中间切开，实测报：
 *
 *   unterminated quoted string at or near "'```bash
 *   # 会话文件路径：~/.dsh/sessions/..."
 *
 * ## 正确做法：逐字符扫描，跟踪三种状态
 *
 *   普通      遇到 ' 进入字符串
 *   字符串    遇到 ' 看下一个：'' 是转义（连写两个单引号），否则字符串结束
 *   E'...'    反斜杠转义，\' 也代表单引号
 *
 * 另外标准的 $tag$ ... $tag$ 美元引用也一并处理（pg_dump 用它写函数体）。
 *
 * 只在「普通状态下遇到分号」时切分——那是唯一的语句边界。
 */
function splitStatements(sql: string): string[] {
  const out: string[] = [];
  let buf = '';
  let i = 0;

  type State = 'normal' | 'single' | 'escape' | 'dollar';
  let state: State = 'normal';
  let dollarTag = '';

  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (state === 'normal') {
      /*
       * 行注释：`--` 到行尾。
       *
       * 必须处理，否则注释里的分号会被当成语句边界。
       * pg_dump 的每个数据块前都有：
       *
       *   -- Data for Name: Book; Type: TABLE DATA; Schema: public; Owner: -
       *
       * 那行有 3 个分号，切成 4 段残片；残片 "[13] Owner: - --\nINSERT INTO ..."
       * 既不是合法的独立语句，也不以 INSERT 开头，于是被过滤掉——
       * 连带着把紧跟其后的第一条 INSERT 一起丢掉。
       *
       * 实测后果：每张表正好少 1 条（27→26、399→398、1165→1164）。
       *
       * 只在 normal 状态跳过，所以字符串字面量里的 `--`（书的正文含 SQL 注释）不受影响。
       */
      if (ch === '-' && next === '-') {
        const nl = sql.indexOf('\n', i);
        if (nl === -1) { i = sql.length; continue; }
        buf += '\n'; // 保留换行，避免把前后两行拼成一行
        i = nl + 1;
        continue;
      }

      // 美元引用 $tag$
      if (ch === '$') {
        const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
        if (m) {
          dollarTag = m[0];
          state = 'dollar';
          buf += dollarTag;
          i += dollarTag.length;
          continue;
        }
      }

      if (ch === "'") {
        // E'...' 形式：前一个非空白字符是 E/e
        const prev = buf.trimEnd().slice(-1);
        state = prev === 'E' || prev === 'e' ? 'escape' : 'single';
        buf += ch;
        i++;
        continue;
      }

      if (ch === ';') {
        const stmt = buf.trim();
        if (stmt) out.push(stmt);
        buf = '';
        i++;
        continue;
      }

      buf += ch;
      i++;
      continue;
    }

    if (state === 'dollar') {
      if (sql.startsWith(dollarTag, i)) {
        buf += dollarTag;
        i += dollarTag.length;
        state = 'normal';
        continue;
      }
      buf += ch;
      i++;
      continue;
    }

    if (state === 'single') {
      // '' 是转义的单引号
      if (ch === "'" && next === "'") {
        buf += "''";
        i += 2;
        continue;
      }
      if (ch === "'") {
        state = 'normal';
        buf += ch;
        i++;
        continue;
      }
      buf += ch;
      i++;
      continue;
    }

    // state === 'escape'（E'...'）
    if (ch === '\\' && next) {
      // 反斜杠转义：把两个字符都吃掉
      buf += ch + next;
      i += 2;
      continue;
    }
    if (ch === "'" && next === "'") {
      buf += "''";
      i += 2;
      continue;
    }
    if (ch === "'") {
      state = 'normal';
      buf += ch;
      i++;
      continue;
    }
    buf += ch;
    i++;
  }

  const tail = buf.trim();
  if (tail) out.push(tail);
  return out;
}

/** 建表 DDL：直接用项目的 migration.sql */
function loadSchema(): string {
  const candidates = [
    path.join(process.cwd(), 'apps/server/prisma/migrations/20261206154813_init/migration.sql'),
    path.join(process.cwd(), 'prisma/migrations/20261206154813_init/migration.sql'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8');
  }
  throw new Error('找不到 migration.sql');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  console.log('=== PG → PGlite 迁移 ===\n');

  // 1. 拿数据
  let raw: string;
  if (args.fromDump) {
    console.log(`--- 1. 读 dump：${args.fromDump} ---`);
    raw = fs.readFileSync(args.fromDump, 'utf8');
  } else {
    console.log('--- 1. 从容器导出 ---');
    raw = dumpFromContainer(args);
  }
  console.log(`  原始 ${(raw.length / 1048576).toFixed(1)} MB`);

  const stmts = cleanStatements(raw);
  const insertCount = stmts.filter((s) => /^INSERT INTO/i.test(s)).length;
  const totalChars = stmts.reduce((n, s) => n + s.length, 0);
  console.log(`  清洗后 ${stmts.length} 条语句，${(totalChars / 1048576).toFixed(1)} MB`);
  console.log(`  其中 INSERT ${insertCount} 条`);
  if (insertCount === 0) {
    throw new Error('清洗后没有任何 INSERT，检查 dump 格式');
  }

  // 2. 准备目标目录
  console.log(`\n--- 2. 初始化 PGlite：${args.out} ---`);
  if (fs.existsSync(args.out)) {
    const entries = fs.readdirSync(args.out);
    if (entries.length > 0) {
      console.log(`  目录非空（${entries.length} 项），清空重建`);
      fs.rmSync(args.out, { recursive: true, force: true });
    }
  }
  fs.mkdirSync(args.out, { recursive: true });

  const db = new PGlite({ dataDir: args.out });
  await db.waitReady;
  console.log('  PGlite 已启动');

  // 3. 建表
  console.log('\n--- 3. 建表 ---');
  await db.exec(loadSchema());
  const tables = await db.query<{ tablename: string }>(
    `SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename`,
  );
  console.log(`  ${tables.rows.map((r) => r.tablename).join(', ')}`);

  // 4. 灌数据（单事务，快一个数量级）
  console.log('\n--- 4. 灌数据（单事务）---');
  const t0 = Date.now();
  await db.exec('BEGIN');
  try {
    /*
     * 分批执行。语句边界已由 cleanStatements 处理好：
     * 它内部用 splitStatements 逐字符扫描，能正确跳过字符串内部。
     */
    const BATCH = 200;
    let done = 0;

    for (let i = 0; i < stmts.length; i += BATCH) {
      const batch = stmts.slice(i, i + BATCH);
      await db.exec(batch.join(';\n') + ';');
      done += batch.length;
      process.stdout.write(`\r  已执行 ${done}/${stmts.length} 条`);
    }
    await db.exec('COMMIT');
    process.stdout.write('\r');
  } catch (e) {
    await db.exec('ROLLBACK').catch(() => undefined);
    throw new Error(`灌数据失败：${(e as Error).message.slice(0, 300)}`);
  }
  console.log(`  完成，${((Date.now() - t0) / 1000).toFixed(1)}s`);

  // 5. 校验
  console.log('\n--- 5. 校验 ---');
  const counts = await db.query<{ books: number; docs: number; chunks: number; vec: number }>(
    `SELECT
       (SELECT count(*) FROM "Book")::int     AS books,
       (SELECT count(*) FROM "Document")::int AS docs,
       (SELECT count(*) FROM "Chunk")::int    AS chunks,
       (SELECT count(*) FROM "Chunk" WHERE array_length(embedding,1) IS NOT NULL)::int AS vec`,
  );
  const c = counts.rows[0];
  console.log(`  Book     ${c.books}`);
  console.log(`  Document ${c.docs}`);
  console.log(`  Chunk    ${c.chunks}`);
  console.log(`  带向量   ${c.vec}`);

  if (c.chunks === 0) throw new Error('灌完 Chunk 是空的');

  // 抽样验证向量真的能用
  const sample = await db.query<{ content: string; dim: number }>(
    `SELECT left(content, 40) AS content, array_length(embedding,1) AS dim
     FROM "Chunk" WHERE array_length(embedding,1) IS NOT NULL LIMIT 1`,
  );
  if (sample.rows[0]) {
    console.log(`  抽样：${sample.rows[0].content}… 向量 ${sample.rows[0].dim} 维`);
  }

  await db.close();

  const size = dirSize(args.out);
  console.log(`\n=== 完成 ===`);
  console.log(`  输出 ${args.out}`);
  console.log(`  体积 ${(size / 1048576).toFixed(1)} MB`);
  console.log(`\n目标机直接用：`);
  console.log(`  PGLITE_DIR=${args.out} ./知识之书-linux-x64`);
}

function dirSize(dir: string): number {
  let total = 0;
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) total += fs.statSync(p).size;
    }
  };
  walk(dir);
  return total;
}

main().catch((e) => {
  console.error('\n迁移失败：', e instanceof Error ? e.message : e);
  process.exit(1);
});
