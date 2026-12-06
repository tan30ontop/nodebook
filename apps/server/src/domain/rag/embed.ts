/**
 * embedding 通道——**可选**。
 *
 * ## 为什么做成可选
 *
 * 向量检索的刚性约束：文档向量可以预计算，但**查询向量必须运行时现算**。
 * 所以「预填充好数据库就能离线用」只对了一半——没有模型就没有 query 向量。
 *
 * 本项目据此把 embedding 设计成**能力探测 + 优雅降级**：
 *   - 模型资产齐备且 transformers 可加载 → 走向量通道（+ 词法通道混合）
 *   - 否则 → 只用词法通道（BM25，零依赖）
 *
 * 这条路径让同一个代码库同时覆盖两种部署形态：
 *   - U 盘便携版：不带模型，纯词法，23MB 都省了
 *   - 完整版：带 bge-small-zh（24MB），混合检索
 *
 * ## 模型资产
 *
 * 期望目录结构（仓库根 models/，不入 git）：
 *   models/onnx-community/bge-small-zh-v1.5-ONNX/
 *     ├── config.json
 *     ├── tokenizer.json
 *     ├── tokenizer_config.json
 *     └── onnx/model_quantized.onnx(+_data)
 *
 * 缺失时 `probe()` 返回 unavailable，检索侧自动走词法，不抛错。
 */

import fs from 'node:fs';
import path from 'node:path';
import { env } from '../env';

const MODEL_ID = 'onnx-community/bge-small-zh-v1.5-ONNX';

/** bge-small-zh-v1.5 的输出维度。与模型脱节时宁可报错，也不让混维度向量进库 */
export const EMBEDDING_DIM = 512;

/** 推理必需文件 */
const REQUIRED_FILES = [
  'config.json',
  'tokenizer.json',
  'tokenizer_config.json',
  'onnx/model_quantized.onnx',
  'onnx/model_quantized.onnx_data',
];

export type EmbedStatus =
  | { available: true; dim: number; dir: string }
  | { available: false; reason: string; dir: string };

/**
 * 推理运行时是否装了。
 *
 * 只查文件不够：模型资产齐备但 `@huggingface/transformers` 没装时，
 * probe() 会说 available，等到真调用才炸——这会让「导入书」这种写路径
 * 直接 500，而正确行为是降级为无向量入库。
 * 故 probe 必须同时确认运行时存在。
 */
function runtimeInstalled(): boolean {
  try {
    // 只解析路径，不加载模块（加载要几百 ms）
    require.resolve('@huggingface/transformers');
    return true;
  } catch {
    return false;
  }
}

/** 缺失或为 0 字节的必需文件 */
function findMissingAssets(modelDir: string): string[] {
  return REQUIRED_FILES.filter((rel) => {
    try {
      return fs.statSync(path.join(modelDir, rel)).size === 0;
    } catch {
      return true;
    }
  });
}

/** 探测 embedding 能力。不加载模型，只查文件——可在 health 端点频繁调用 */
export function probe(): EmbedStatus {
  const dir = env.embeddingModelDir;
  const modelDir = path.join(dir, MODEL_ID);

  if (!fs.existsSync(modelDir)) {
    return { available: false, reason: `模型目录不存在：${modelDir}`, dir };
  }
  const missing = findMissingAssets(modelDir);
  if (missing.length > 0) {
    return { available: false, reason: `模型资产不完整：${missing.join('、')}`, dir };
  }
  if (!runtimeInstalled()) {
    return {
      available: false,
      reason: '推理运行时未安装（@huggingface/transformers）——向量通道关闭',
      dir,
    };
  }
  return { available: true, dim: EMBEDDING_DIM, dir };
}

// ===== 运行时加载（仅在能力可用时） =====

type Extractor = (texts: string[], opts: unknown) => Promise<{ tolist(): number[][] }>;

interface Holder {
  extractor?: Promise<Extractor>;
  warmed?: boolean;
  /** 加载失败的原因（缓存下来，避免每次调用都重试） */
  failure?: string;
}

const holder = globalThis as typeof globalThis & { __bokEmbedding?: Holder };
const state: Holder = (holder.__bokEmbedding ??= {});

/**
 * 加载 ONNX 推理管线。
 *
 * `@huggingface/transformers` 是**可选依赖**：断网环境可能装不上，
 * 故用动态 import，装不上时把原因记进 state.failure 而不是让整个服务崩掉。
 */
async function load(): Promise<Extractor> {
  if (state.extractor) return state.extractor;
  if (state.failure) throw new Error(state.failure);

  const st = probe();
  if (!st.available) {
    state.failure = st.reason;
    throw new Error(st.reason);
  }

  try {
    // 用非字面量路径动态 import：tsc 无法静态解析，故不需要该包的类型声明。
    // 运行时若包不存在，import 抛错并落到下方 catch，降级为词法通道。
    const pkg = '@huggingface/' + 'transformers';
    const mod = await import(/* webpackIgnore: true */ pkg);
    const hfEnv = mod.env;
    // 全离线：模型只读本地，不访问 HuggingFace
    hfEnv.allowRemoteModels = false;
    hfEnv.allowLocalModels = true;
    hfEnv.localModelPath = env.embeddingModelDir;

    state.extractor = mod
      .pipeline('feature-extraction', MODEL_ID, { dtype: 'q8' as never })
      .catch((err: unknown) => {
        // 失败必须清空句柄：否则留下一个已拒绝的 Promise，后续调用全部原样返回同一个拒绝，
        // 即使模型文件已修复，本进程也再不会重新加载——唯一解法是重启进程。
        state.extractor = undefined;
        state.failure = err instanceof Error ? err.message : String(err);
        throw err;
      }) as Promise<Extractor>;

    return await state.extractor;
  } catch (err) {
    const reason =
      err instanceof Error
        ? `transformers 不可用（${err.message}）——向量通道关闭，检索走词法`
        : String(err);
    state.failure = reason;
    throw new Error(reason);
  }
}

/** 预热：进程启动阶段调用，把冷加载挡在请求路径之外。失败不抛，只记状态 */
export async function warmup(): Promise<void> {
  try {
    await load();
    state.warmed = true;
  } catch {
    // 降级是预期路径之一，不该在启动时刷错误日志
  }
}

/** 模型是否已加载就绪（不触发加载） */
export function isReady(): boolean {
  return state.warmed === true;
}

/** 上一次加载失败的原因（未失败为 undefined） */
export function failureReason(): string | undefined {
  return state.failure;
}

/**
 * 文本 → 向量。每行 512 维，已 mean pooling + L2 归一化。
 *
 * 能力不可用时抛错——调用方（retrieve）应当先 probe() 再决定走不走这条路。
 */
export async function embed(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  const extractor = await load();
  const output = await extractor(texts, { pooling: 'mean', normalize: true });
  const rows = output.tolist();

  for (const r of rows) {
    if (r.length !== EMBEDDING_DIM) {
      throw new Error(`embedding 维度不符：得到 ${r.length} 维，期望 ${EMBEDDING_DIM} 维`);
    }
  }
  return rows;
}
