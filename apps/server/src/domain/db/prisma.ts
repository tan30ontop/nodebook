import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { env } from '../env';

const adapter = new PrismaPg({ connectionString: env.databaseUrl });

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

export const prisma = globalForPrisma.prisma ?? new PrismaClient({ adapter });

// dev 模式热重载会重新求值模块，挂 globalThis 避免每次改动都新建连接池
if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.prisma = prisma;
}
