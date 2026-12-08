/**
 * PGlite 模式的数据库初始化。
 *
 * ## 为什么不能靠 Prisma migrate
 *
 * Prisma 7 的 `migrate deploy` 需要它的 CLI 与迁移引擎，
 * 那套东西在单文件可执行版里既大又脆弱（实测在 alpine+glibc 下会 OOM）。
 * 而 PGlite 是嵌入式数据库——目录第一次打开时本来就是空的，
 * 直接执行建表 SQL 就够了，不需要「迁移历史」这套机制。
 *
 * ## 为什么用 db.exec 而不是逐条 $executeRaw
 *
 * `migration.sql` 是上百行、多条语句。Prisma 的 `$executeRaw` 一次只让跑一条；
 * 而朴素地 `split(';')` 会切坏——SQL 里有几处坑：
 *
 *   - 行注释 `-- CreateTable` 后面紧跟语句，按 `;` 切完的块以 `--` 开头，
 *     如果过滤「以 -- 开头」的块，会把整条 CREATE TABLE 一起丢掉
 *     （第一版就是这么错的：建表「成功 0 条」）
 *   - 类型里的 `TIMESTAMP(3)`、DEFAULT 里的表达式都可能含分号或括号
 *
 * PGlite 的 `db.exec()` 原生支持一次执行多语句，让 Postgres 自己解析。
 * 这是唯一不重复实现 SQL 词法分析的做法。
 *
 * ## 幂等
 *
 * 用 `CREATE TABLE IF NOT EXISTS` 的语义靠「先查表是否存在」实现——
 * migration.sql 里是裸 `CREATE TABLE`，重复执行会报错。
 * 故先探一次 pg_tables，已经有 Book 表就直接返回。
 */

import fs from 'node:fs';
import path from 'node:path';

/** 判断是否已初始化：看 Book 表在不在 */
async function isInitialized(db: {
  query: (sql: string) => Promise<{ rows: Array<Record<string, unknown>> }>;
}): Promise<boolean> {
  try {
    const r = await db.query(
      `SELECT 1 AS ok FROM pg_tables WHERE schemaname='public' AND tablename='Book' LIMIT 1`,
    );
    return r.rows.length > 0;
  } catch {
    return false;
  }
}

/**
 * 找 migration.sql。
 *
 * 三种运行形态都要能找着：
 *   1. 从 apps/server 跑脚本   → apps/server/prisma/migrations/...
 *   2. 从仓库根跑             → 同上，相对 cwd 拼接
 *   3. 单文件可执行（exe）     → 资源被嵌进 exe，用 Bun 的内嵌文件读
 */
function findMigrationSql(): string | null {
  const candidates = [
    path.join(process.cwd(), 'apps/server/prisma/migrations/20261206154813_init/migration.sql'),
    path.join(process.cwd(), 'prisma/migrations/20261206154813_init/migration.sql'),
    path.join(__dirname, '..', '..', '..', 'prisma/migrations/20261206154813_init/migration.sql'),
  ];

  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8');
    } catch {
      // 忽略：继续试下一个
    }
  }
  return null;
}

/**
 * 确保 PGlite 库已建表。
 *
 * 必须在使用任何 Prisma model 之前调用。
 * 返回 true 表示这次真的执行了建表（首次启动），false 表示已就绪。
 */
export async function ensureSchema(
  db: { query: (sql: string) => Promise<{ rows: Array<Record<string, unknown>> }>; exec: (sql: string) => Promise<unknown> },
): Promise<boolean> {
  if (await isInitialized(db)) return false;

  const sql = findMigrationSql();
  if (!sql) {
    throw new Error(
      '找不到 migration.sql。单文件可执行版应把它嵌进资源里；' +
        '源码运行时应能通过 cwd 找到 apps/server/prisma/migrations/。',
    );
  }

  await db.exec(sql);
  return true;
}
