/**
 * 单文件可执行形态下的原生资源解析。
 *
 * ## 问题
 *
 * Bun 的 `--compile` 把 `--asset` 指定的文件嵌进 exe，运行时可在
 * `/$bunfs/root/<name>` 读到。`fs.readFileSync` 能用，但：
 *
 *   - `.node`（Node 原生模块）：Bun 会先解压到临时目录再 dlopen，能加载
 *   - `.dll` / `.so`（C 侧 LoadLibrary / dlopen 加载的库）：
 *     **不行**。Win32 的 LoadLibraryA 与 glibc 的 dlopen 都要求真实文件路径，
 *     不认 `$bunfs` 这种虚拟路径。
 *
 * ## 解法
 *
 * 启动时把嵌入的库文件**解压到磁盘上的临时目录**，返回真实路径给 C 侧。
 * 只在「磁盘上没有该文件」时才做，所以常规部署（库就在 native/ 下）不受影响。
 *
 * 解压目标选择：
 *   - Windows  %LOCALAPPDATA%\bok\native   （可写、稳定，重启后还在）
 *   - 其他     ${XDG_CACHE_HOME:-~/.cache}/bok/native
 *
 * 不用 os.tmpdir()：那个目录可能被清理程序删掉，而库要长期可用。
 *
 * ## 幂等
 *
 * 以「文件名 + 字节数」判断是否已解压过。不做 hash——16MB 的 dll
 * 每次启动算 sha256 要多花几十毫秒，收益不足以抵消。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 嵌入文件的虚拟根 */
const BUNFS_ROOT = '/$bunfs/root';

/** 解压目标目录 */
function cacheDir(): string {
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, 'bok', 'native');
  }
  const base = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  return path.join(base, 'bok', 'native');
}

/** 是否运行在 Bun 编译的单文件里 */
export function isCompiledBinary(): boolean {
  const B = globalThis as unknown as { Bun?: { embeddedFiles?: unknown[] } };
  return Array.isArray(B.Bun?.embeddedFiles) && (B.Bun!.embeddedFiles?.length ?? 0) > 0;
}

/** 列出嵌入文件的相对名（如 `native/onnxruntime.dll`） */
export function embeddedNames(): string[] {
  const B = globalThis as unknown as { Bun?: { embeddedFiles?: Array<{ name: string }> } };
  return (B.Bun?.embeddedFiles ?? []).map((f) => f.name);
}

/**
 * 确保一个嵌入的库文件在磁盘上可用，返回真实路径。
 *
 * @param relName 嵌入时的相对名，如 `native/onnxruntime.dll`
 * @returns 真实文件路径；找不到嵌入文件时返回 null
 */
export function materialize(relName: string): string | null {
  const virtual = path.join(BUNFS_ROOT, relName);

  // 先看虚拟路径在不在（不在就说明没嵌进来，或者不在单文件形态）
  let size = 0;
  try {
    size = fs.statSync(virtual).size;
  } catch {
    return null;
  }

  const target = path.join(cacheDir(), path.basename(relName));

  // 已解压过且大小一致 → 直接用
  try {
    if (fs.statSync(target).size === size) return target;
  } catch {
    // 不存在，继续解压
  }

  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const buf = fs.readFileSync(virtual);
    // 先写临时文件再 rename：避免解压中途被杀留下半个文件，
    // 而「大小相同」的判断会把半个文件当成完好的
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, target);
    console.log(`[native] 已解压 ${relName} → ${target}（${(size / 1048576).toFixed(1)} MB）`);
    return target;
  } catch (e) {
    console.error(`[native] 解压 ${relName} 失败：${(e as Error).message}`);
    return null;
  }
}

/**
 * 解析一个原生库的真实路径。
 *
 * 顺序：
 *   1. 磁盘上已有（常规部署）          → 直接用
 *   2. 单文件里嵌了                    → 解压到缓存目录再用
 *   3. 都没有                          → null，调用方按「能力不可用」处理
 *
 * @param diskPath 磁盘上的预期位置（如 <root>/native/onnxruntime.dll）
 * @param relName  嵌入时的相对名（如 native/onnxruntime.dll）
 */
export function resolveNativeLib(diskPath: string, relName: string): string | null {
  try {
    if (fs.existsSync(diskPath)) return diskPath;
  } catch {
    // 继续
  }
  return materialize(relName);
}
