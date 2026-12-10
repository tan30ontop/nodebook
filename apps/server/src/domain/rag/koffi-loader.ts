/**
 * 加载 koffi 的原生模块，扛住「单文件可执行」这种打包形态。
 *
 * ## 为什么不能只 `require('koffi')`
 *
 * koffi 的 JS 入口（`src/koffi/index.cjs`）按包名找原生模块：
 *
 *   `${__dirname}/../../../@koromix/koffi-${process.platform}-${process.arch}`
 *
 * 也就是「koffi 包隔壁的 node_modules 里要有 @koromix/koffi-<平台>」。
 * 这个布局在 node_modules 里成立，但在**单文件可执行**里不成立——
 * Bun 把原生模块拆成散件嵌进 exe，没有 `@koromix/` 这层目录。
 *
 * 症状：`Failed to load shared library: cannot open shared object file`，
 * 而 .node 文件明明就在 exe 里。
 *
 * ## 解法：直接 require 原生 .node
 *
 * 实测原生对象自带的 API 已经够用：
 *   native.load(path)        → 库句柄
 *   lib.func('签名')          → 声明函数（这是**原型上**的方法，原生实现）
 *   lib.symbol / lib.unload
 *
 * koffi 的 JS 糖只额外提供了 `cdecl/stdcall/fastcall/thiscall` 这几个
 * 已废弃的别名，以及模块级的 `struct/pointer/alloc`。
 * 我们只用 `load` + `func`，所以直取原生模块完全够。
 *
 * 验证过：用裸 .node 加载 libbok_embed.so 跑出 512 维向量，norm = 1.000000，
 * 与走 koffi 包装的结果完全一致。
 *
 * ## 查找顺序
 *
 *   1. `require('koffi')`                 node_modules 布局正常时走这条（开发、Docker）
 *   2. 各平台 .node 的已知路径             单文件/特殊布局时兜底
 *   3. 报错时把**试过的所有路径**列出来    否则「加载失败」四个字毫无排查价值
 */

import fs from 'node:fs';
import path from 'node:path';
import { materialize, embeddedNames } from './native-assets';

/** koffi 最小接口面 */
export interface KoffiLib {
  func(signature: string): (...args: unknown[]) => unknown;
  symbol(name: string): unknown;
  unload(): void;
}

export interface KoffiModule {
  load(path: string): KoffiLib;
}

/** 本平台的原生模块相对路径（相对 koffi 包根） */
function nativeRelPath(): string[] {
  switch (process.platform) {
    case 'win32':
      return ['win32_x64/koffi.node', 'win32_arm64/koffi.node'];
    case 'darwin':
      return ['darwin_x64/koffi.node', 'darwin_arm64/koffi.node'];
    default:
      // linux：glibc 版优先，musl 兜底
      return ['linux_x64/koffi.node', 'musl_x64/koffi.node', 'linux_arm64/koffi.node'];
  }
}

/**
 * 收集可能的 .node 位置。
 *
 * 三层来源：
 *   - node_modules/.bun/@koromix+koffi-<平台>@<ver>/node_modules/@koromix/koffi-<平台>/
 *   - node_modules/@koromix/koffi-<平台>/          （npm 布局）
 *   - 可执行文件旁边的 native/                     （单文件分发时的外置兜底）
 */
function candidatePaths(): string[] {
  const out: string[] = [];
  const rels = nativeRelPath();

  // 1. bun 的扁平缓存布局
  const bunDir = path.join(process.cwd(), 'node_modules', '.bun');
  try {
    if (fs.existsSync(bunDir)) {
      for (const d of fs.readdirSync(bunDir)) {
        if (!d.startsWith('@koromix+koffi-')) continue;
        const base = path.join(bunDir, d, 'node_modules', '@koromix');
        try {
          for (const pkg of fs.readdirSync(base)) {
            for (const r of rels) out.push(path.join(base, pkg, r));
          }
        } catch {
          /* 忽略 */
        }
      }
    }
  } catch {
    /* 忽略 */
  }

  // 2. 标准 npm 布局
  for (const pkg of ['koffi-win32-x64', 'koffi-linux-x64', 'koffi-darwin-x64', 'koffi-darwin-arm64']) {
    for (const r of rels) {
      out.push(path.join(process.cwd(), 'node_modules', '@koromix', pkg, r));
    }
  }

  // 3. 可执行文件旁边的 native/（单文件分发：用户把 koffi.node 放在旁边）
  for (const r of rels) {
    out.push(path.join(process.cwd(), 'native', 'koffi', path.basename(r)));
    out.push(path.join(__dirname, '..', '..', '..', 'native', 'koffi', path.basename(r)));
  }

  /*
   * 4. 单文件可执行里嵌入的 koffi.node。
   *
   * 打包时用 `--asset native/koffi-win32`，解出的嵌入名是
   * `koffi-win32/koffi.node`（--asset 只保留最后一段目录名）。
   * 但 Bun **不会**自动帮我们解压它——只有 `require('<虚拟路径>.node')`
   * 才触发 Bun 的解压逻辑，而那条路会因路径拼法在 Windows 上失败。
   *
   * 故这里主动把它落盘到缓存目录，再用真实路径 require。
   */
  for (const name of embeddedNames()) {
    if (name.endsWith('koffi.node')) {
      const real = materialize(name);
      if (real) out.unshift(real); // 优先级最高：这是打包进来的正主
    }
  }

  return out;
}

let cached: KoffiModule | null = null;
let cachedErr: string | null = null;

/**
 * 取 koffi 模块。失败时抛错，错误信息里带所有试过的路径。
 */
export function getKoffi(): KoffiModule {
  if (cached) return cached;
  if (cachedErr) throw new Error(cachedErr);

  const tried: string[] = [];

  // ---- 路线 1：走 koffi 的正式入口 ----
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const k = require('koffi') as KoffiModule;
    if (typeof k?.load === 'function') {
      cached = k;
      return cached;
    }
    tried.push("require('koffi') → 返回对象没有 load()");
  } catch (e) {
    tried.push(`require('koffi') → ${(e as Error).message.split('\n')[0]}`);
  }

  // ---- 路线 2：直取原生 .node ----
  for (const p of candidatePaths()) {
    tried.push(p);
    try {
      if (!fs.existsSync(p)) continue;
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const native = require(p) as KoffiModule;
      if (typeof native?.load === 'function') {
        cached = native;
        return cached;
      }
    } catch (e) {
      tried[tried.length - 1] = `${p} → ${(e as Error).message.split('\n')[0]}`;
    }
  }

  cachedErr = `找不到 koffi 的原生模块（平台 ${process.platform}/${process.arch}）。\n试过：\n  ${tried.join('\n  ')}`;
  throw new Error(cachedErr);
}

/** 供能力探测用：能不能拿到 koffi，拿不到的原因是什么 */
export function probeKoffi(): { available: boolean; reason?: string } {
  try {
    getKoffi();
    return { available: true };
  } catch (e) {
    return { available: false, reason: (e as Error).message };
  }
}
