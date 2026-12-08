/**
 * 本地 ONNX 推理绑定（koffi FFI → native/libbok_embed.so）
 *
 * ## 这是什么
 *
 * 绕过 npm 生态的 embedding 方案：直接调系统里已有的 libonnxruntime.so。
 *
 * ## 为什么这样做
 *
 * 目标环境断网，装不上 `onnxruntime-node` / `@huggingface/transformers`
 * （两者都带预编译二进制，必须从网络拉）。
 * 但机器上（sherpa-onnx 包里）有一个完整的 `libonnxruntime.so`，
 * 它**没有 strip**，符号表里能查到 `OrtApis::CreateSession` 等内部函数的地址——
 * 于是可以反查出 `OrtApi` 函数指针表的索引，不必依赖官方的 `onnxruntime_c_api.h`。
 *
 * 反查方法见 `native/probe/ort_dump.c`；索引结果写在 `native/src/bok_embed.c` 顶部。
 *
 * ## 为什么用 koffi 而不是 bun:ffi
 *
 * Nest 必须跑在 Node 上（Bun 不实现 emitDecoratorMetadata），
 * 而 `bun:ffi` 只有 Bun 有。koffi 是 N-API 的 FFI 库，Node 与 Bun 都能用，
 * 且它自带预编译的 koffi.node（@koromix/koffi-linux-x64），断网也能装。
 *
 * ## 平台限制
 *
 * `libonnxruntime.so` 是 Linux x64。Windows 需要对应的 DLL，
 * 但 bok_embed.c 是纯 C、无平台相关代码，重新编译成 DLL 即可（见 docs/本地推理.md）。
 */

import fs from 'node:fs';
import { getKoffi, probeKoffi } from './koffi-loader';
import { resolveNativeLib } from './native-assets';
import path from 'node:path';
import { env } from '../env';

/** 模型输出维度 */
export const EMBEDDING_DIM = 512;

const MODEL_ID = 'onnx-community/bge-small-zh-v1.5-ONNX';

export interface LocalRuntimeStatus {
  available: boolean;
  reason?: string;
  modelPath?: string;
  /** C 封装库路径（libbok_embed.so） */
  libPath?: string;
  /** ONNX Runtime 库路径（传给 bok_embed_init） */
  ortPath?: string;
}

/**
 * 仓库根。
 *
 * 不能只靠 process.cwd()——启动方式不同 cwd 就不同：
 *   仓库根跑脚本      cwd = <root>
 *   apps/server 跑     cwd = <root>/apps/server
 *   容器里 node dist/main.js  cwd = /app/apps/server
 *   被别处以绝对路径拉起     cwd = 任意
 *
 * 故按「哪些位置可能放着 native/」依次探测，而不是猜上溯层级。
 * __dirname 在 dist/domain/rag/ 下，上溯四级即仓库根（编译产物与源码同构）。
 */
function repoRoot(): string {
  /*
   * 候选顺序按「越可能是真实位置」排：
   *
   *   1. cwd 本身            单文件可执行：native/ 就在 exe 旁边
   *                          仓库根跑脚本：同理
   *   2. cwd 的父目录        从子目录跑
   *   3. cwd 上溯两级        apps/server 下跑
   *
   * 不再用「固定上溯 N 级」——单文件形态下 cwd 是用户自己选的目录，
   * 上溯两级会跑到无关位置（实测：从 U 盘跑时报
   * /run/media/admin/native/libbok_embed.so，少了「Ventoy/知识之书」这段）。
   *
   * 判定靠「native/<本平台的库名> 在不在」，而不是猜层级。
   */
  const probe = libNames().embed;
  const candidates = [
    process.cwd(),
    path.resolve(process.cwd(), '..'),
    path.resolve(process.cwd(), '..', '..'),
    path.resolve(__dirname, '..', '..', '..'),
    path.resolve(__dirname, '..', '..', '..', '..'),
  ];

  for (const c of candidates) {
    if (fs.existsSync(path.join(c, 'native', probe))) return c;
  }
  // 都不存在时返回 cwd——让错误信息里的路径就是用户当前所在目录，好排查
  return process.cwd();
}

/**
 * 各平台的动态库文件名。
 *
 * Linux   libbok_embed.so    + libonnxruntime.so
 * macOS   libbok_embed.dylib + libonnxruntime.dylib
 * Windows bok_embed.dll      + onnxruntime.dll
 *
 * 注意 Windows 的 ORT 官方发行版就叫 onnxruntime.dll（无 lib 前缀）。
 */
export function libNames(): { embed: string; ort: string } {
  switch (process.platform) {
    case 'win32':
      return { embed: 'bok_embed.dll', ort: 'onnxruntime.dll' };
    case 'darwin':
      return { embed: 'libbok_embed.dylib', ort: 'libonnxruntime.dylib' };
    default:
      return { embed: 'libbok_embed.so', ort: 'libonnxruntime.so' };
  }
}

/** 检查本地推理能力（只查文件，不加载） */
export function probeLocal(): LocalRuntimeStatus {
  const modelDir = path.join(env.embeddingModelDir, MODEL_ID);
  const modelPath = path.join(modelDir, 'onnx', 'model_quantized.onnx');
  const dataPath = path.join(modelDir, 'onnx', 'model_quantized.onnx_data');
  const tokPath = path.join(modelDir, 'tokenizer.json');

  const root = repoRoot();
  const names = libNames();

  /*
   * 原生库可能来自两处：
   *   1. 磁盘上的 native/                （常规部署、开发、Docker）
   *   2. 单文件可执行里嵌的              （--asset 打进 exe）
   *
   * 第 2 种必须先解压到真实路径才能给 C 侧的 LoadLibrary/dlopen 用——
   * 它们不认 Bun 的 /$bunfs 虚拟路径。resolveNativeLib 负责这件事。
   */
  const libPath =
    resolveNativeLib(path.join(root, 'native', names.embed), `native/${names.embed}`) ??
    path.join(root, 'native', names.embed);
  const ortPath =
    resolveNativeLib(path.join(root, 'native', names.ort), `native/${names.ort}`) ??
    path.join(root, 'native', names.ort);

  for (const [label, p] of [
    ['模型', modelPath],
    ['模型权重分片', dataPath],
    ['分词器', tokPath],
    ['C 封装库', libPath],
    ['ORT 运行时', ortPath],
  ] as const) {
    if (!fs.existsSync(p)) {
      // 缺库时给出该平台的构建命令，而不是让人去翻文档
      const hint =
        label === 'C 封装库'
          ? `\n构建：${buildHint()}`
          : label === 'ORT 运行时'
            ? `\n需要该平台的 onnxruntime 动态库（Linux .so / macOS .dylib / Windows .dll），放到 native/ 目录`
            : '';
      return { available: false, reason: `${label}不存在：${p}${hint}`, modelPath, libPath, ortPath };
    }
  }

  /*
   * 文件齐了还要确认 koffi 本身能加载。
   *
   * 单文件可执行形态下，.node 被 Bun 拆散嵌进 exe，
   * koffi 的包名查找会失败——这时「文件都在但 FFI 起不来」，
   * 报错如果不指出来，会被误判成模型问题。
   */
  const k = probeKoffi();
  if (!k.available) {
    return {
      available: false,
      reason: `koffi 原生模块不可用：${k.reason}`,
      modelPath,
      libPath,
      ortPath,
    };
  }

  return { available: true, modelPath, libPath, ortPath };
}

/** 本平台的 C 封装库构建命令 */
export function buildHint(): string {
  switch (process.platform) {
    case 'win32':
      return 'cl /LD /O2 bok_embed.c /Fe:bok_embed.dll  （或 x86_64-w64-mingw32-gcc -O2 -shared -o bok_embed.dll bok_embed.c）';
    case 'darwin':
      return 'cc -O2 -shared -fPIC -o libbok_embed.dylib src/bok_embed.c -lm';
    default:
      return 'gcc -O2 -shared -fPIC -o libbok_embed.so src/bok_embed.c -ldl -lm';
  }
}

/** 本平台是否被支持（koffi 的预编译二进制覆盖 win/linux/darwin 的 x64 与 arm64） */
export function platformSupported(): boolean {
  return ['win32', 'linux', 'darwin'].includes(process.platform);
}

// ===== koffi 绑定 =====

/** koffi 的函数签名（避免 import 类型，koffi 自带 .d.ts 但这里只需最小面） */
interface KoffiFn {
  (...args: unknown[]): unknown;
}
interface KoffiModule {
  load(path: string): Record<string, KoffiFn>;
  types: Record<string, unknown>;
  alloc(type: unknown, count?: number): Uint8Array;
  decode(value: unknown, type: unknown): unknown;
}

let bound: {
  init: KoffiFn;
  run: KoffiFn;
  dim: KoffiFn;
  err: KoffiFn;
  ortPath: string;
  modelPath: string;
} | null = null;

let initError: string | null = null;
let initialized = false;

function ensureBound() {
  if (bound) return bound;
  if (initError) throw new Error(initError);

  const status = probeLocal();
  if (!status.available) {
    initError = status.reason ?? '本地推理不可用';
    throw new Error(initError);
  }

  try {
    /*
     * 通过 koffi-loader 拿模块，而不是直接 require('koffi')。
     *
     * koffi 的 JS 入口按包名找原生模块
     * （`${__dirname}/../../../@koromix/koffi-<platform>-<arch>`），
     * 这个布局在单文件可执行里不成立——Bun 把 .node 拆成散件嵌进 exe，
     * 没有 @koromix/ 这层目录。loader 会退回直取原生 .node。
     *
     * 实测原生对象自带 lib.func()（原型上），够用；
     * koffi 的 JS 糖只额外提供已废弃的 cdecl/stdcall 别名。
     */
    const koffi = getKoffi();

    // koffi.load() 返回的是「库句柄」，函数必须用 lib.func(签名) 显式声明类型，
    // 不能像 bun:ffi 那样直接取符号——直接取只能得到调用约定入口（cdecl/stdcall 等）。
    const lib = koffi.load(status.libPath!) as unknown as {
      func(decl: string): KoffiFn;
    };

    const init = lib.func('int bok_embed_init(const char* libpath, const char* model)');
    const run = lib.func('int bok_embed_run(int32_t* ids, int n, float* out, int useCls)');
    const dim = lib.func('int bok_embed_dim()');
    const err = lib.func('const char* bok_embed_error()');

    // 必须传 ORT 库的绝对路径——dlopen 只有带 '/' 才按路径解析
    const rc = Number(init(status.ortPath!, status.modelPath!));
    if (rc !== 0) {
      initError = `初始化失败：${String(err())}`;
      throw new Error(initError);
    }

    initialized = true;
    bound = {
      init,
      run,
      dim,
      err,
      ortPath: status.ortPath!,
      modelPath: status.modelPath!,
    };
    return bound;
  } catch (e) {
    initError = e instanceof Error ? e.message : String(e);
    throw new Error(initError);
  }
}

/** 是否已成功初始化（不触发加载） */
export function isReady(): boolean {
  return initialized;
}

/** 预热的错误原因 */
export function failureReason(): string | undefined {
  return initError ?? undefined;
}

/**
 * token ids → 512 维向量（已 L2 归一化）。
 *
 * 分词交给调用方（WordPieceTokenizer），这里只做推理。
 */
export async function embedIds(inputIds: number[]): Promise<number[]> {
  const b = ensureBound();

  const ids = Int32Array.from(inputIds);
  const out = new Float32Array(EMBEDDING_DIM);

  const rc = Number(b.run(ids, ids.length, out, 0));
  if (rc !== 0) {
    throw new Error(`推理失败：${String(b.err())}`);
  }

  return Array.from(out);
}
