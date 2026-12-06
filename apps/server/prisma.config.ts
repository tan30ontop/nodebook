import path from 'node:path';
import type { PrismaConfig } from 'prisma';

/**
 * Prisma 7 配置。
 *
 * 注意：Prisma 7 不再从 schema.prisma 读连接串，必须由本文件提供。
 * 删掉这个文件会导致 `migrate deploy` 报
 * `datasource.url property is required`（zhilu-weima 部署时踩过）。
 */
const config: PrismaConfig = {
  schema: path.join('prisma', 'schema.prisma'),
  migrations: {
    path: path.join('prisma', 'migrations'),
  },
  datasource: {
    // 迁移时需要直连（不能走连接池），故用同一个 DATABASE_URL
    url: process.env.DATABASE_URL ?? 'postgresql://bok:bok@127.0.0.1:5540/bok',
  },
};

export default config;
