import path from 'node:path';
import dotenv from 'dotenv';

/*
 * 只在「源码/开发形态」读 .env，单文件可执行**不读**。
 *
 * 为什么：单文件版的定位是「双击就跑」，不该受用户机器上任何 .env 影响。
 * 早先无条件执行 dotenv.config，结果双击 exe 时若 cwd 附近恰好有 .env
 * （或者 cd 到仓库里运行），就会读到 DATABASE_URL → 走 PostgreSQL 分支 →
 * 报 Can't reach database server at 127.0.0.1:5432。
 *
 * 判断依据用 Bun.embeddedFiles：只有 --compile 产物才有这个数组。
 */
const isCompiledBinary = (() => {
  const B = globalThis as unknown as { Bun?: { embeddedFiles?: unknown[] } };
  return Array.isArray(B.Bun?.embeddedFiles) && (B.Bun!.embeddedFiles?.length ?? 0) > 0;
})();

if (!isCompiledBinary) {
  // 环境变量统一在仓库根 .env（单一来源，.env.example 入库）。
  dotenv.config({ path: ['../../.env', '.env'] });
}

/**
 * 找模型目录。
 *
 * 运行形态有四种，cwd 各不相同，靠「上溯固定层数」必然算错
 * （裸跑单文件时 cwd 是用户自己的目录，上溯两级就跑到根了）：
 *
 *   仓库根跑脚本      cwd = <repo>
 *   apps/server 跑    cwd = <repo>/apps/server
 *   Docker 容器       cwd = /app，模型挂在 /app/models
 *   单文件可执行       cwd = 用户放的目录，models/ 就在旁边
 *
 * 所以依次检查几个候选位置，第一个存在 models 子目录的即采用。
 */
function findModelDir(): string {
  const explicit = process.env.EMBEDDING_MODEL_DIR?.trim();
  if (explicit) return explicit;

  const candidates = [
    // 单文件 / Docker：models 就在工作目录旁
    path.join(process.cwd(), 'models'),
    // 仓库根
    path.resolve(process.cwd(), 'models'),
    // apps/server 下跑
    path.resolve(process.cwd(), '..', '..', 'models'),
  ];

  // 去重后逐个检查（同一个路径可能被多次拼出来）
  const seen = new Set<string>();
  for (const c of candidates) {
    if (seen.has(c)) continue;
    seen.add(c);
    try {
      // 用具体模型子目录判断，光有空的 models/ 不算
      if (require('node:fs').existsSync(path.join(c, 'onnx-community', 'bge-small-zh-v1.5-ONNX'))) {
        return c;
      }
    } catch {
      // 继续
    }
  }

  // 都不存在时返回最可能的位置，让错误信息有意义
  return path.join(process.cwd(), 'models');
}

export const env = {
  // 留空表示「没配」——prisma.ts 据此决定走 PGlite。
  // 不再给一个 127.0.0.1:5432 的假默认值：那会让「没配」看起来像「配了但连不上」。
  databaseUrl: process.env.DATABASE_URL?.trim() ?? '',
  port: Number(process.env.SERVER_PORT ?? process.env.PORT ?? 3001),

  // LLM 端点（可选）。留空 = 只检索不生成——断网环境的常见形态。
  llm: {
    baseURL: process.env.LLM_BASE_URL?.trim() || '',
    apiKey: process.env.LLM_API_KEY?.trim() || '',
    model: process.env.LLM_MODEL?.trim() || '',
  },

  // embedding 模型目录（离线资产）；留空则按运行形态自动探测
  embeddingModelDir: findModelDir(),

  /**
   * 会话 cookie 是否带 `Secure` 标志。
   *
   * **必须显式配置，不能按 `NODE_ENV` 推断**：默认部署形态是 `http://<IP>:3000` 直连，
   * 此时若给 cookie 加 `Secure`，浏览器会拒绝在 HTTP 上回传，
   * 表现为「登录成功但立刻又回到登录页」，且无任何报错。
   */
  cookieSecure: process.env.COOKIE_SECURE?.trim() === '1',
};

/** LLM 是否配置齐全（三者都非空才算可用） */
export const llmConfigured = Boolean(env.llm.baseURL && env.llm.apiKey && env.llm.model);
