/**
 * Prisma 客户端 —— 双模式。
 *
 * ## 两种后端
 *
 *   模式 A  PGlite（进程内 WASM Postgres）
 *           设 `PGLITE_DIR=/path/to/data` 时启用。
 *           用于单文件可执行版：双击就能跑，不需要外部数据库。
 *
 *   模式 B  PostgreSQL（独立进程）
 *           默认。用于 Docker 部署与开发。
 *
 * ## 怎么选（默认 PGlite）
 *
 * 判据是 **`DATABASE_URL` 有没有设**，而不是 `PGLITE_DIR`：
 *
 *   设了 DATABASE_URL  → PostgreSQL（Docker、开发）
 *   没设              → PGlite（默认）
 *
 * 为什么反过来：早先是「设了 PGLITE_DIR 才用 PGlite」，
 * 结果用户在 Windows 上**直接双击 exe**（而不是走 启动.bat）时，
 * 环境变量没继承，程序退回找 PostgreSQL，报
 * `Can't reach database server at 127.0.0.1:5432`。
 *
 * 这不是用户操作错，是设计错——单文件版的定位就是「双击就跑」，
 * 不该要求先设环境变量。Docker 版一定有 DATABASE_URL（compose 里配的），
 * 所以反过来判断不会引入歧义。
 *
 * ## 为什么要抽成 factory 而不是直接给实例
 *
 * Prisma 7 的 `adapter` 参数要的是**工厂**（有 `connect()`），
 * 由 Prisma 自己决定何时建立连接。PGlite 的创建是异步的
 * （要起 WASM 虚拟机），工厂模式正好把这段异步藏在 connect 里，
 * 让模块顶层能保持同步导出 `prisma`。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import { env } from '../env';

const globalForPrisma = globalThis as unknown as {
  prisma?: PrismaClient;
  pgliteFactory?: unknown;
};

/** 实际使用的 PGlite 数据目录（供日志与诊断展示） */
export let pgliteDataDir: string | null = null;

/**
 * PGlite 的默认数据目录。
 *
 * 依次尝试：
 *   1. 当前工作目录下的 data/          双击 exe 时 cwd 通常是 exe 所在目录
 *   2. 可执行文件所在目录下的 data/      某些启动器会把 cwd 设成别处
 *   3. 用户目录下的 .bok/data           兜底（前两个都不可写时）
 *
 * 选第一个「父目录可写」的路径。这里只看目录能否创建，不做真实写入测试——
 * 真正的错误留给 PGlite 报，它的话更具体。
 */
function defaultPGliteDir(): string {
  const candidates = [
    path.join(process.cwd(), 'data'),
    path.join(path.dirname(process.execPath), 'data'),
    path.join(os.homedir(), '.bok', 'data'),
  ];

  for (const c of candidates) {
    try {
      fs.mkdirSync(path.dirname(c), { recursive: true });
      fs.mkdirSync(c, { recursive: true });
      return c;
    } catch {
      // 不可写，试下一个
    }
  }
  return candidates[0];
}

/**
 * 是否使用嵌入式 PGlite。
 *
 * 默认 true —— 只有显式配了 DATABASE_URL 才走外部 PostgreSQL。
 * 见上方注释：这样双击 exe 就能跑，不必依赖启动脚本设环境变量。
 */
export const usingPGlite = !process.env.DATABASE_URL?.trim();

function makeClient(): PrismaClient {
  if (usingPGlite) {
    /*
     * PGlite 模式。
     *
     * 用 require 而非 import：《@electric-sql/pglite》会带进 8.4MB 的 WASM，
     * 而 Docker 模式根本用不到它。动态 require 让打包器能把它留在
     * 条件分支里，不给默认部署增加体积。
     */
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { PGliteAdapterFactory } = require('./pglite-adapter') as typeof import('./pglite-adapter');

    /*
     * 数据目录：优先 PGLITE_DIR，否则用「可执行文件/工作目录旁边的 data/」。
     *
     * 后者让「双击 exe + 有个 data 目录」这个最自然的用法直接成立，
     * 不需要任何环境变量。
     */
    const dataDir = process.env.PGLITE_DIR?.trim() || defaultPGliteDir();
    pgliteDataDir = dataDir;
    console.log(`[db] PGlite 数据目录：${dataDir}`);

    const factory = new PGliteAdapterFactory({ dataDir });
    globalForPrisma.pgliteFactory = factory;

    return new PrismaClient({ adapter: factory as never });
  }

  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { PrismaPg } = require('@prisma/adapter-pg') as typeof import('@prisma/adapter-pg');
  const adapter = new PrismaPg({ connectionString: env.databaseUrl });
  return new PrismaClient({ adapter });
}

export const prisma = globalForPrisma.prisma ?? makeClient();

// dev 模式热重载会重新求值模块，挂 globalThis 避免每次改动都新建连接池
if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.prisma = prisma;
}
