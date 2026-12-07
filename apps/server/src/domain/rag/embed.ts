/**
 * embedding 通道 —— 双路径 + 优雅降级。
 *
 * ## 两条推理路径
 *
 *   路径 A  本地 ONNX（bun:ffi 直调 libonnxruntime.so）
 *           断网环境唯一可行；模型 24MB、库 27MB，全部在仓库里
 *   路径 B  @huggingface/transformers
 *           需要 npm 包（带预编译二进制），联网环境可用
 *
 * A 优先。A 不可用才试 B，都不行则整个向量通道关闭，检索降级为纯词法。
 *
 * ## 为什么两条都留着
 *
 * A 依赖 bun:ffi + Linux x64，Windows 上要用对应的 DLL（见 docs/本地推理.md）；
 * B 跨平台但必须联网装包。留着 B 是为了「有网环境少一层折腾」。
 *
 * ## 刚性约束（这一点最容易被忽略）
 *
 * 文档向量可以预计算存库，但**查询向量必须运行时现算**。
 * 所以「预填充数据库就能离线用」只对一半——没有模型就没有 query 向量。
 * 这也是为什么词法通道必须存在：它零依赖，永远可用。
 */

import fs from 'node:fs';
import path from 'node:path';
import { env } from '../env';
import * as local from './local-onnx';
import { WordPieceTokenizer } from './wordpiece';

const MODEL_ID = 'onnx-community/bge-small-zh-v1.5-ONNX';

/** bge-small-zh-v1.5 的输出维度 */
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
  | { available: true; dim: number; dir: string; backend: 'local-onnx' | 'transformers' }
  | { available: false; reason: string; dir: string };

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

/** transformers.js 是否装了（只解析，不加载） */
function transformersInstalled(): boolean {
  try {
    require.resolve('@huggingface/transformers');
    return true;
  } catch {
    return false;
  }
}

/**
 * 探测 embedding 能力。不加载模型，只查文件与包——可在 health 端点频繁调用。
 */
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

  // 路径 A：本地 ONNX（断网首选）
  const localStatus = local.probeLocal();
  if (localStatus.available) {
    return { available: true, dim: EMBEDDING_DIM, dir, backend: 'local-onnx' };
  }

  // 路径 B：transformers.js（需 npm 包）
  if (transformersInstalled()) {
    return { available: true, dim: EMBEDDING_DIM, dir, backend: 'transformers' };
  }

  return {
    available: false,
    reason: `两条路径都不可用。本地：${localStatus.reason}；npm：@huggingface/transformers 未安装`,
    dir,
  };
}

// ===== 路径 A 状态 =====

let tokenizer: WordPieceTokenizer | null = null;
let tokenizerError: string | null = null;
let localWarmed = false;

function getTokenizer(): WordPieceTokenizer {
  if (tokenizer) return tokenizer;
  if (tokenizerError) throw new Error(tokenizerError);
  try {
    const modelDir = path.join(env.embeddingModelDir, MODEL_ID);
    tokenizer = WordPieceTokenizer.fromModelDir(modelDir);
    return tokenizer;
  } catch (err) {
    tokenizerError = err instanceof Error ? err.message : String(err);
    throw new Error(tokenizerError);
  }
}

// ===== 路径 B 状态（transformers.js 单例）=====

type Extractor = (texts: string[], opts: unknown) => Promise<{ tolist(): number[][] }>;
interface Holder {
  extractor?: Promise<Extractor>;
  failure?: string;
}
const holder = globalThis as typeof globalThis & { __bokEmbedding?: Holder };
const tfState: Holder = (holder.__bokEmbedding ??= {});

async function loadTransformers(): Promise<Extractor> {
  if (tfState.extractor) return tfState.extractor;
  if (tfState.failure) throw new Error(tfState.failure);

  try {
    const pkg = '@huggingface/' + 'transformers';
    const mod = await import(/* webpackIgnore: true */ pkg);
    const hfEnv = mod.env;
    // 全离线：模型只读本地，不访问 HuggingFace
    hfEnv.allowRemoteModels = false;
    hfEnv.allowLocalModels = true;
    hfEnv.localModelPath = env.embeddingModelDir;

    tfState.extractor = mod
      .pipeline('feature-extraction', MODEL_ID, { dtype: 'q8' as never })
      .catch((err: unknown) => {
        // 失败必须清空句柄：否则留下一个已拒绝的 Promise，后续调用全部原样返回同一个拒绝，
        // 即使模型文件已修复，本进程也再不会重新加载——唯一解法是重启进程。
        tfState.extractor = undefined;
        tfState.failure = err instanceof Error ? err.message : String(err);
        throw err;
      }) as Promise<Extractor>;

    return await tfState.extractor;
  } catch (err) {
    tfState.failure = err instanceof Error ? err.message : String(err);
    throw new Error(tfState.failure);
  }
}

// ===== 对外接口 =====

/**
 * 预热：进程启动阶段调用，把冷加载挡在请求路径之外。
 *
 * 失败不抛——降级是预期路径之一，不该在启动时刷错误日志。
 */
export async function warmup(): Promise<void> {
  const status = probe();
  if (!status.available) return;

  try {
    if (status.backend === 'local-onnx') {
      getTokenizer();
      // 跑一条最短文本，把 ONNX session 建起来
      const enc = getTokenizer().encode('预热');
      await local.embedIds(enc.inputIds);
      localWarmed = true;
    } else {
      await loadTransformers();
    }
  } catch {
    // 记在 failureReason 里，不抛
  }
}

/** 模型是否已加载就绪（不触发加载） */
export function isReady(): boolean {
  return localWarmed || tfState.extractor !== undefined;
}

/** 上一次加载失败的原因 */
export function failureReason(): string | undefined {
  return tokenizerError ?? tfState.failure ?? local.failureReason();
}

/**
 * 文本 → 向量。每行 512 维，已 mean pooling + L2 归一化。
 *
 * 能力不可用时抛错——调用方（retrieve）应当先 probe() 再决定走不走这条路。
 */
export async function embed(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];

  const status = probe();
  if (!status.available) throw new Error(status.reason);

  if (status.backend === 'local-onnx') {
    const tok = getTokenizer();
    const out: number[][] = [];
    for (const t of texts) {
      const enc = tok.encode(t);
      out.push(await local.embedIds(enc.inputIds));
    }
    return out;
  }

  // transformers.js 路径：它自己做分词与池化
  const extractor = await loadTransformers();
  const output = await extractor(texts, { pooling: 'mean', normalize: true });
  const rows = output.tolist();

  for (const r of rows) {
    if (r.length !== EMBEDDING_DIM) {
      throw new Error(`embedding 维度不符：得到 ${r.length} 维，期望 ${EMBEDDING_DIM} 维`);
    }
  }
  return rows;
}
