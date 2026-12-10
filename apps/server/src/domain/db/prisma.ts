/**
 * Prisma 客户端 —— 双模式。
 *
 * ## 两种后端
 *
 *   模式 A  PGlite（进程内 WASM Postgres）
 *           设 `PGLITE_DIR=/path/to/data` 时启用。
 *           用于单文件可执行版：双击就能跑，不需要外部数据库。
 *
 *   模式 B  PostgreSQL（独立进程）
 *           默认。用于 Docker 部署与开发。
 *
 * ## 怎么选（默认 PGlite）
 *
 * 判据是 **`DATABASE_URL` 有没有设**，而不是 `PGLITE_DIR`：
 *
 *   设了 DATABASE_URL  → PostgreSQL（Docker、开发）
 *   没设              → PGlite（默认）
 *
 * 为什么反过来：早先是「设了 PGLITE_DIR 才用 PGlite」，
 * 结果用户在 Windows 上**直接双击 exe**（而不是走 启动.bat）时，
 * 环境变量没继承，程序退回找 PostgreSQL，报
 * `Can't reach database server at 127.0.0.1:5432`。
 *
 * 这不是用户操作错，是设计错——单文件版的定位就是「双击就跑」，
 * 不该要求先设环境变量。Docker 版一定有 DATABASE_URL（compose 里配的），
 * 所以反过来判断不会引入歧义。
 *
 * ## 为什么要抽成 factory 而不是直接给实例
 *
 * Prisma 7 的 `adapter` 参数要的是**工厂**（有 `connect()`），
 * 由 Prisma 自己决定何时建立连接。PGlite 的创建是异步的
 * （要起 WASM 虚拟机），工厂模式正好把这段异步藏在 connect 里，
 * 让模块顶层能保持同步导出 `prisma`。
 */

import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import { env } from '../env';

const globalForPrisma = globalThis as unknown as {
  prisma?: PrismaClient;
  pgliteFactory?: unknown;
};

/** 实际使用的 PGlite 数据目录（供日志与诊断展示） */
export let pgliteDataDir: string | null = null;

/**
 * 判断路径是否「ASCII 安全」。
 *
 * PGlite 对非 ASCII 路径支持有问题——实测（这是本项目踩得最深的一个坑）：
 *
 *   /tmp/mxA/data                     → 正常，索引就绪 1165 切片
 *   /run/media/.../知识之书/data       → 崩，报 "PGlite single mode already running"
 *
 * 机制：PGlite 是 Emscripten 编译的 Postgres，跑在 WASM 里，
 * 靠虚拟文件系统映射宿主目录。中文路径在那一层解析失败，
 * 于是 `FS.analyzePath(pgDataFolder + '/PG_VERSION').exists` 判成 false，
 * 走了「没有数据库 → 跑 initdb」的分支；而 initdb 内部会再创建
 * 一个 PGlite 实例，撞上「一个进程只能有一个」的保护就抛错。
 *
 * 症状极具误导性：报的是"双实例"，真因是路径编码。
 *
 * Windows 上 U 盘常见路径 `E:\知识之书\` 同样含中文，故这是必现问题。
 */
function isAsciiSafe(p: string): boolean {
  // 只认可打印 ASCII。空格允许（Windows 上 Program Files 很常见）。
  return /^[\x20-\x7e]*$/.test(p);
}

/**
 * 挑一个 ASCII 安全的数据目录。
 *
 * 优先用户级缓存目录，因为：
 *   - 一定可写（不需要管理员权限）
 *   - 路径由系统生成，不含中文（即使用户名是中文，也比 U 盘标签稳）
 *
 * Windows  %LOCALAPPDATA%\bok\data
 * 其他     ${XDG_CACHE_HOME:-~/.cache}/bok/data
 *
 * 若用户主目录本身含中文（Windows 用户名是中文时很常见），
 * 退到盘符根下的短目录（C:\bok\data）。
 */
function asciiDataDir(): string {
  const candidates: string[] = [];

  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA;
    if (local) candidates.push(path.join(local, 'bok', 'data'));
    const sysDrive = process.env.SystemDrive || 'C:';
    candidates.push(path.join(sysDrive + '\\', 'bok', 'data'));
    candidates.push(path.join(os.tmpdir(), 'bok', 'data'));
  } else {
    const xdg = process.env.XDG_CACHE_HOME;
    const home = os.homedir();
    if (xdg) candidates.push(path.join(xdg, 'bok', 'data'));
    candidates.push(path.join(home, '.cache', 'bok', 'data'));
    candidates.push(path.join(os.tmpdir(), 'bok', 'data'));
  }

  for (const c of candidates) {
    if (!isAsciiSafe(c)) continue;
    try {
      fs.mkdirSync(c, { recursive: true });
      return c;
    } catch {
      // 不可写，试下一个
    }
  }

  // 全都不行时返回第一个候选，让 PGlite 自己报错
  return candidates[0];
}

/**
 * 把已有数据从 source 复制到 target（target 为空时）。
 *
 * ## 为什么不用 fs.cpSync
 *
 * 实测：手工 `cp -r` 复制 PGlite 数据目录后能正常启动（索引就绪 1165 切片），
 * 而 `fs.cpSync(source, target, {recursive:true})` 复制出来的目录
 * 让 Postgres 启动失败（"PGlite failed to initialize properly"）。
 *
 * PGlite 的数据目录是成千上万个小文件（base/ global/ pg_wal/ …），
 * 且 Postgres 对文件权限、稀疏文件、mmap 文件有要求。
 * cpSync 在复制选项上（保留时间戳、符号链接处理、稀疏文件）
 * 与真实 cp 有差异，复制结果 Postgres 不认。
 *
 * 故这里退回调用系统命令：Unix 用 `cp -a`，Windows 用 `xcopy`。
 * 慢一点（约 1-2 秒），但结果可靠——这是「数据能不能用」的事，
 * 不值得为省几百毫秒冒风险。
 */
function adoptExistingData(source: string, target: string): void {
  try {
    if (!fs.existsSync(source)) return;
    // 源必须是有效数据库
    if (!fs.existsSync(path.join(source, 'PG_VERSION'))) return;

    // 目标已有数据就不动（那是上次搬迁过的，可能比 U 盘上的新）
    try {
      if (fs.existsSync(path.join(target, 'PG_VERSION'))) return;
    } catch {
      // 目标不存在，继续
    }

    console.log(`[db] 数据目录 ${source} 含非 ASCII 字符，PGlite 不支持；复制到 ${target}`);

    fs.mkdirSync(target, { recursive: true });

    const r =
      process.platform === 'win32'
        ? spawnSync('cmd', ['/c', 'xcopy', source, target, '/E', '/I', '/H', '/Y', '/Q'], {
            encoding: 'utf8',
          })
        : spawnSync('cp', ['-a', `${source}/.`, target], { encoding: 'utf8' });

    if (r.status !== 0) {
      console.warn(`[db] 复制失败（退出码 ${r.status}）：${(r.stderr ?? '').slice(0, 200)}`);
      console.warn('[db] 将用空库启动');
      return;
    }

    // 复制完再校验一次——这是「静默失败会毁掉用户数据」的地方，值得多花一次 stat
    if (!fs.existsSync(path.join(target, 'PG_VERSION'))) {
      console.warn(`[db] 复制后 ${target} 仍缺 PG_VERSION，将用空库启动`);
      return;
    }
    console.log('[db] 复制完成');
  } catch (e) {
    console.warn(`[db] 复制异常：${(e as Error).message}（将用空库启动）`);
  }
}

/**
 * 从预置的 data.tar.gz 解压出数据库。
 *
 * ## 为什么打包用压缩包而不是直接放 data/ 目录
 *
 * 实测（这是本项目最后一个、也是最难找的坑）：
 *
 *   PGlite 数据目录拷到 U 盘（exfat）后，其中
 *   `pg_logical/replorigin_checkpoint` 被写成 **0 字节**（原本 8 字节）。
 *   Postgres 启动时读这个检查点失败，报
 *
 *     error: PGlite failed to initialize properly
 *
 *   而那个报错的源码上下文恰好是 "PGlite single mode already running"，
 *   完全误导排查方向（汐缘在这上面绕了好几轮）。
 *
 * 逐文件比对才定位到：999 个文件里就这一个大小不对。
 * exfat 对海量小文件的写入不保证完整性，加上拔盘时可能没完全 flush。
 *
 * ## 压缩包的好处
 *
 *   - tar.gz 是单文件，写入完整性由文件系统对「一个大文件」保证
 *   - 解压时 tar 会校验 CRC，损坏能立刻发现而不是静默变成 0 字节
 *   - 体积从 58MB 降到 11MB（U 盘占用小很多）
 *
 * ## 解压目标必须是 ASCII 路径
 *
 * 否则又踩回「PGlite 不支持非 ASCII 路径」那个坑。调用方传入的
 * target 已经是 resolvePGliteDir() 挑好的 ASCII 目录。
 */
function extractBundledData(target: string): boolean {
  // 目标已有有效数据库 → 不动它
  try {
    if (fs.existsSync(path.join(target, 'PG_VERSION'))) return true;
  } catch {
    // 继续
  }

  /*
   * 找 data.tar.gz。候选位置覆盖三种形态：
   *   - 可执行文件旁边（U 盘包、单文件分发）
   *   - cwd 旁边
   *   - 上两级（从子目录启动时）
   */
  const execDir = path.dirname(process.execPath);
  const candidates = [
    path.join(execDir, 'data.tar.gz'),
    path.join(process.cwd(), 'data.tar.gz'),
    path.join(process.cwd(), '..', 'data.tar.gz'),
    path.join(__dirname, '..', '..', '..', 'data.tar.gz'),
  ];

  const src = candidates.find((p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  });
  if (!src) return false;

  console.log(`[db] 发现预置数据包：${src}`);

  /*
   * 先把压缩包复制到 ASCII 临时路径再解压。
   *
   * 原因：源路径可能含中文（U 盘卷标），而 Windows 自带的是 bsdtar，
   * 对非 UTF-8 本地代码页的中文路径有兼容问题。复制到临时目录后
   * 路径纯 ASCII，解压稳定。
   *
   * 11MB 的复制很快，不值得为省这一步冒险。
   */
  let archive = src;
  const asciiTmp = path.join(os.tmpdir(), `bok-data-${process.pid}.tar.gz`);
  if (!/^[\x20-\x7e]*$/.test(src)) {
    try {
      if (!/^[\x20-\x7e]*$/.test(os.tmpdir())) {
        console.warn('[db] 临时目录也含非 ASCII 字符，直接解压原路径');
      } else {
        fs.copyFileSync(src, asciiTmp);
        archive = asciiTmp;
      }
    } catch (e) {
      console.warn(`[db] 复制压缩包失败：${(e as Error).message}，尝试直接解压`);
    }
  }

  try {
    fs.mkdirSync(target, { recursive: true });

    // 用系统 tar —— Node/Bun 没有内置的 tar 解析器。
    // Linux/macOS 自带；Windows 10 1803+ 自带 bsdtar（同名命令）。
    const r = spawnSync('tar', ['-xzf', archive, '-C', target], { encoding: 'utf8' });

    if (r.error) {
      console.warn(`[db] 无法调用 tar：${r.error.message}`);
      console.warn('[db] Windows 需要 10 1803 以上（自带 tar）；或用 7-Zip 手动解压 data.tar.gz 到本目录');
      return false;
    }
    if (r.status !== 0) {
      console.warn(`[db] 解压失败（退出码 ${r.status}）：${(r.stderr ?? '').slice(0, 300)}`);
      return false;
    }

    // 解压后校验——这一步不能省，否则损坏会以「启动失败」的形式出现
    if (!fs.existsSync(path.join(target, 'PG_VERSION'))) {
      console.warn(`[db] 解压后 ${target} 仍缺 PG_VERSION`);
      return false;
    }

    console.log(`[db] 数据已解压到 ${target}`);
    return true;
  } finally {
    // 清掉临时压缩包
    if (archive !== src) {
      try {
        fs.rmSync(archive, { force: true });
      } catch {
        // 忽略
      }
    }
  }
}

/**
 * PGlite 的数据目录。
 *
 * 决策顺序：
 *   1. 显式 PGLITE_DIR（用户自己指定，尊重它，但含中文时警告）
 *   2. 当前工作目录下的 data/         双击 exe 时 cwd 通常是 exe 所在目录
 *   3. 可执行文件所在目录下的 data/
 *   4. ASCII 安全的缓存目录            含中文路径时的兜底
 *
 * 2/3 若含非 ASCII 字符，**不用它**，改走 4，并尝试把 2/3 里的数据搬过去。
 * 这样 U 盘带数据仍然有效，只是运行时落在本地 ASCII 路径。
 */
function resolvePGliteDir(): string {
  const explicit = process.env.PGLITE_DIR?.trim();
  if (explicit) {
    if (!isAsciiSafe(explicit)) {
      const fallback = asciiDataDir();
      console.warn(
        `[db] ⚠ PGLITE_DIR 含非 ASCII 字符（${explicit}），PGlite 不支持。\n` +
          `[db]   改用 ${fallback}`,
      );
      adoptExistingData(explicit, fallback);
      return fallback;
    }
    return explicit;
  }

  const preferred = [
    path.join(process.cwd(), 'data'),
    path.join(path.dirname(process.execPath), 'data'),
  ];

  for (const p of preferred) {
    if (!isAsciiSafe(p)) {
      /*
       * 路径含中文 —— PGlite 不能用这种路径。
       *
       * 改用 ASCII 缓存目录，数据来源优先级：
       *   1. 同目录的 data.tar.gz（U 盘包的形态，最可靠）
       *   2. 同目录的 data/（老包形态，靠 cp 搬，可能因 exfat 损坏）
       */
      const fallback = asciiDataDir();
      console.warn(
        `[db] ⚠ 数据目录含非 ASCII 字符（${p}），PGlite 不支持这种路径。\n` +
          `[db]   改用 ${fallback}`,
      );
      if (!extractBundledData(fallback)) {
        // 没有压缩包时退回复制目录（老包兼容）
        adoptExistingData(p, fallback);
      }
      return fallback;
    }
    try {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.mkdirSync(p, { recursive: true });
      // 目录可写，但可能为空 —— 看看有没有预置数据包要解开
      extractBundledData(p);
      return p;
    } catch {
      // 不可写，试下一个
    }
  }

  const fallback = asciiDataDir();
  extractBundledData(fallback);
  return fallback;
}

function makeClient(): PrismaClient {
  if (usingPGlite) {
    /*
     * PGlite 模式。
     *
     * 用 require 而非 import：《@electric-sql/pglite》会带进 8.4MB 的 WASM，
     * 而 Docker 模式根本用不到它。动态 require 让打包器能把它留在
     * 条件分支里，不给默认部署增加体积。
     */
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { PGliteAdapterFactory } = require('./pglite-adapter') as typeof import('./pglite-adapter');

    /*
     * 数据目录：优先 PGLITE_DIR，否则用「可执行文件/工作目录旁边的 data/」。
     *
     * 后者让「双击 exe + 有个 data 目录」这个最自然的用法直接成立，
     * 不需要任何环境变量。
     */
    const dataDir = resolvePGliteDir();
    pgliteDataDir = dataDir;
    console.log(`[db] PGlite 数据目录：${dataDir}`);

    const factory = new PGliteAdapterFactory({ dataDir });
    globalForPrisma.pgliteFactory = factory;

    return new PrismaClient({ adapter: factory as never });
  }

  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { PrismaPg } = require('@prisma/adapter-pg') as typeof import('@prisma/adapter-pg');
  const adapter = new PrismaPg({ connectionString: env.databaseUrl });
  return new PrismaClient({ adapter });
}

/**
 * 是否使用嵌入式 PGlite。
 *
 * 默认 true —— 只有显式配了 DATABASE_URL 才走外部 PostgreSQL。
 * 这样双击 exe 就能跑，不必依赖启动脚本设环境变量。
 */
export const usingPGlite = !process.env.DATABASE_URL?.trim();

export const prisma = globalForPrisma.prisma ?? makeClient();

// dev 模式热重载会重新求值模块，挂 globalThis 避免每次改动都新建连接池
if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.prisma = prisma;
}
