import path from 'node:path';
import dotenv from 'dotenv';

// 环境变量统一在仓库根 .env（单一来源，.env.example 入库）。
dotenv.config({ path: ['../../.env', '.env'] });

// 仓库根：脚本 cwd 可能是 apps/server 或仓库根，上溯两级。
// 容器内 cwd 结构不同，此时应显式设置 EMBEDDING_MODEL_DIR。
const repoRoot = path.resolve(process.cwd(), '../..');

export const env = {
  databaseUrl: process.env.DATABASE_URL ?? 'postgresql://bok:bok@127.0.0.1:5432/bok',
  port: Number(process.env.SERVER_PORT ?? process.env.PORT ?? 3001),

  // LLM 端点（可选）。留空 = 只检索不生成——断网环境的常见形态。
  llm: {
    baseURL: process.env.LLM_BASE_URL?.trim() || '',
    apiKey: process.env.LLM_API_KEY?.trim() || '',
    model: process.env.LLM_MODEL?.trim() || '',
  },

  // embedding 模型目录（离线资产）；留空取仓库根 models/
  embeddingModelDir:
    process.env.EMBEDDING_MODEL_DIR?.trim() || path.join(repoRoot, 'models'),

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
