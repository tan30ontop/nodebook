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
 * ## 怎么选
 *
 * 只看 `PGLITE_DIR` 有没有设。这个优先级是对的：
 * 单文件版一定会设它，Docker 版一定不设，不会歧义。
 *
 * ## 为什么要抽成 factory 而不是直接给实例
 *
 * Prisma 7 的 `adapter` 参数要的是**工厂**（有 `connect()`），
 * 由 Prisma 自己决定何时建立连接。PGlite 的创建是异步的
 * （要起 WASM 虚拟机），工厂模式正好把这段异步藏在 connect 里，
 * 让模块顶层能保持同步导出 `prisma`。
 */

import { PrismaClient } from '@prisma/client';
import { env } from '../env';

const globalForPrisma = globalThis as unknown as {
  prisma?: PrismaClient;
  pgliteFactory?: unknown;
};

/** 是否使用嵌入式 PGlite */
export const usingPGlite = Boolean(process.env.PGLITE_DIR);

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

    const factory = new PGliteAdapterFactory({ dataDir: process.env.PGLITE_DIR });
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
