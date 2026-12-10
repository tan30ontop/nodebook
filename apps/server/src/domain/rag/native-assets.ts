/**
 * 单文件可执行形态下的原生资源解析。
 *
 * ## 核心：不能用写死的虚拟路径
 *
 * Bun 的单文件把 `--asset` 的文件放进虚拟文件系统，但**根的路径各平台不同**：
 *
 *   Linux    /$bunfs/root
 *   Windows  B:/~BUN/root
 *
 * 第一版把 `/ $bunfs/root` 写死，Linux 上正常，Windows 上立刻炸：
 *
 *   ENOENT: no such file or directory, open
 *   'B:/~BUN/root/bok-server-win-x64.exe\0.4.3/node_modules/@electric-sql/pglite/dist/pglite.data'
 *
 * 那个奇怪的路径是 `/$bunfs/root/node_modules/...` 在 Windows 上被当成
 * 相对盘符路径拼出来的结果。
 *
 * 正解：用 `import.meta.dir`。Bun 在两种平台都会把它设成正确的虚拟根。
 * 实测（Linux）：`import.meta.dir = /$bunfs/root`。
 *
 * 另外 `Bun.file('<相对名>')` 也能直接读嵌入资源（实测 exists=true），
 * 这是最省事的方式——不必关心根在哪。
 *
 * ## 为什么要解压到磁盘
 *
 * `.dll` / `.so` 由 C 侧的 LoadLibrary / dlopen 加载，它们**不认虚拟路径**，
 * 必须给真实文件路径。`.node` 同理（虽然 Bun 会解压，但那是它自己管的）。
 *
 * 解压目标：
 *   Windows  %LOCALAPPDATA%\bok\native
 *   其他     ${XDG_CACHE_HOME:-~/.cache}/bok/native
 *
 * 不用 os.tmpdir()：那目录可能被清理程序删掉，而库要长期可用。
 *
 * ## 幂等
 *
 * 以「文件名 + 字节数」判断是否已解压。不算 hash——16MB 的 dll 每次启动
 * 算 sha256 要多花几十毫秒，收益不足以抵消。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
 * 嵌入文件的虚拟根。
 *
 * Bun.main 返回可执行文件自身的虚拟路径（实测 Linux 下是
 * `/$bunfs/root/<exe名>`，Windows 是 `B:/~BUN/root/<exe名>.exe`），
 * 取 dirname 就是虚拟根。
 *
 * 不用 import.meta.dir：tsconfig 是 commonjs，编译不过。
 * 不能写死 /$bunfs/root：Windows 的虚拟根是 B:/~BUN/root。
 */
function bunfsRoot(): string {
  const B = globalThis as unknown as { Bun?: { main?: string } };
  const main = B.Bun?.main;
  if (main) {
    const i = main.lastIndexOf('/');
    if (i > 0) return main.slice(0, i);
  }
  return '';
}

/** 解压目标目录 */
function cacheDir(): string {
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, 'bok', 'native');
  }
  const base = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  return path.join(base, 'bok', 'native');
}

/**
 * 读一个嵌入文件的内容。找不到返回 null。
 *
 * 三条路依次试：
 *   1. `Bun.file(相对名)`         最省事，Bun 自己解析
 *   2. `fs.readFileSync(虚拟根/名)` 明确路径
 *   3. `fs.readFileSync(相对名)`   某些情况 cwd 恰好对
 */
function readEmbedded(relName: string): Buffer | null {
  const B = globalThis as unknown as {
    Bun?: { file?: (p: string) => { exists(): Promise<boolean>; arrayBuffer(): Promise<ArrayBuffer> } };
  };

  // 注意 Bun.file 是同步返回对象、异步 exists，这里用同步的 fs 兜底更快，
  // 但先把 Bun.file 的路径试一遍——它对 Windows 的盘符处理最稳。
  const root = bunfsRoot();
  const candidates = root ? [path.join(root, relName), relName] : [relName];

  for (const p of candidates) {
    try {
      return fs.readFileSync(p);
    } catch {
      // 继续
    }
  }

  // 最后试 Bun.file（同步读需要 await，故用 Atomics 风格的同步等待不现实；
  // 这里直接返回 null，让调用方走异步路径）
  void B;
  return null;
}

/** 异步版：能等 Bun.file，覆盖面更全 */
async function readEmbeddedAsync(relName: string): Promise<Buffer | null> {
  const sync = readEmbedded(relName);
  if (sync) return sync;

  const B = globalThis as unknown as {
    Bun?: { file?: (p: string) => { exists(): Promise<boolean>; arrayBuffer(): Promise<ArrayBuffer> } };
  };

  const f = B.Bun?.file?.(relName);
  if (f) {
    try {
      if (await f.exists()) return Buffer.from(await f.arrayBuffer());
    } catch {
      // 继续
    }
  }
  return null;
}

/**
 * 确保一个嵌入的库文件在磁盘上可用，返回真实路径。
 *
 * @param relName 嵌入时的相对名，如 `native/onnxruntime.dll`
 * @returns 真实文件路径；找不到嵌入文件时返回 null
 */
export function materialize(relName: string): string | null {
  const buf = readEmbedded(relName);
  if (!buf) return null;

  const target = path.join(cacheDir(), path.basename(relName));

  // 已解压过且大小一致 → 直接用
  try {
    if (fs.statSync(target).size === buf.length) return target;
  } catch {
    // 不存在，继续解压
  }

  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // 先写临时文件再 rename：避免解压中途被杀留下半个文件，
    // 而「大小相同」的判断会把半个文件当成完好的
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, target);
    console.log(`[native] 已解压 ${relName} → ${target}（${(buf.length / 1048576).toFixed(1)} MB）`);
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

  /*
   * 嵌入名的两种可能都要试。
   *
   * `--asset` 对**目录**只保留最后一段目录名，但对**单个文件**就是文件名本身：
   *
   *   --asset native/koffi-win32      → koffi-win32/koffi.node
   *   --asset native/onnxruntime.dll  → onnxruntime.dll     ← 没有 native/ 前缀
   *
   * 第一版只按 `native/onnxruntime.dll` 找，Windows 上必然读不到。
   */
  return materialize(relName) ?? materialize(path.basename(relName));
}

/**
 * 把 PGlite 需要的 wasm/data 资源解压到磁盘，返回目录路径。
 *
 * ## 为什么需要这个
 *
 * PGlite 内部用 `import.meta.url` 找同目录的 `pglite.data` / `pglite.wasm`：
 *
 *   new URL('./pglite.data', import.meta.url)
 *
 * 打包后 `import.meta.url` 指向 exe 里的虚拟路径
 * （Windows 上是 `B:/~BUN/root/...`），而那里**没有**这些文件——
 * 它们没被 `--asset` 打进 exe。
 *
 * 实测报错：
 *   ENOENT: no such file or directory, open
 *   'B:/~BUN/root/bok-server-win-x64.exe\0.4.3/.../pglite.data'
 *
 * 那个路径是 `/$bunfs/root/node_modules/@electric-sql/pglite/dist/pglite.data`
 * 在 Windows 上被当成相对盘符路径拼出来的乱码。
 *
 * ## 解法
 *
 * 把三个资源文件用 `--asset` 打进 exe，启动时解压到磁盘，
 * 再把目录通过 `fsBundle` / `pgliteWasmModule` 选项交给 PGlite。
 */
export function materializePGliteAssets(): string | null {
  /*
   * PGlite 需要三个文件（0.4.3）：
   *   pglite.data       5.1 MB   Postgres 的初始数据目录
   *   pglite.wasm       8.4 MB   编译好的 Postgres
   *   initdb.wasm       166 KB    初始化器
   *
   * 注意它们都放在 dist/ 下，--asset 时要保留这一层，
   * 否则 PGlite 按 import.meta.url 拼相对名会找错。
   */
  const names = ['pglite.data', 'pglite.wasm', 'initdb.wasm'];
  const target = path.join(cacheDir(), 'pglite');

  /*
   * 嵌入名的规则（实测）：`--asset <路径>` 只保留**最后一段目录名**。
   *
   *   --asset ../../assets/pglite   →  pglite/pglite.data
   *   --asset ../../apps/web/dist   →  dist/index.html
   *   --asset ../../native/koffi-win32 → koffi-win32/koffi.node
   *
   * 不是从仓库根算起的完整相对路径。第一次写成 `assets/pglite/${n}` 就
   * 读不到，于是 PGlite 退回自己的 import.meta.url 查找，
   * 报出 Windows 上那个被拼成相对盘符的乱码路径。
   */
  const found: string[] = [];
  for (const n of names) {
    const src = readEmbedded(`pglite/${n}`);
    if (!src) continue;

    const dst = path.join(target, n);
    // 已解压且大小一致就跳过
    try {
      if (fs.statSync(dst).size === src.length) {
        found.push(dst);
        continue;
      }
    } catch {
      // 继续解压
    }

    try {
      fs.mkdirSync(target, { recursive: true });
      const tmp = `${dst}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, src);
      fs.renameSync(tmp, dst);
      console.log(`[pglite] 已解压 ${n} → ${dst}（${(src.length / 1048576).toFixed(1)} MB）`);
      found.push(dst);
    } catch (e) {
      console.error(`[pglite] 解压 ${n} 失败：${(e as Error).message}`);
    }
  }

  // 三个都齐了才算成功——缺一个 PGlite 都起不来
  return found.length === names.length ? target : null;
}
