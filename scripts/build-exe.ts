/**
 * 打单文件可执行（Linux / Windows / macOS）。
 *
 * 用法：
 *   bun scripts/build-exe.ts                 按当前平台
 *   bun scripts/build-exe.ts --target win    指定平台
 *   bun scripts/build-exe.ts --all           三个平台都打
 *   bun scripts/build-exe.ts --outdir DIR    指定产物目录（默认 ./dist-exe）
 *
 * ## 为什么不许输出到 /tmp
 *
 * 很多发行版（含 Arch）把 /tmp 挂成 tmpfs——**它是内存，不是硬盘**。
 * 往 /tmp 写 1GB 构建产物，就真吃掉 1GB RAM，而且重启即消失，
 * 下次构建还得重新吃一遍。本脚本检测到输出目录落在 tmpfs 上会直接报错，
 * 要放别处请用 --outdir 或环境变量 BOK_OUT_DIR。
 * 放行：BOK_ALLOW_TMPFS=1
 *
 * ## 产物含什么
 *
 * 一个可执行文件里塞进：
 *   - Bun 运行时（自带，不需要目标机装 Node）
 *   - Nest 后端（931 个模块）
 *   - 前端静态文件（--asset 嵌入，走 /$bunfs 虚拟文件系统）
 *   - PostgreSQL（PGlite 的 8.4MB WASM，首次运行时初始化数据目录）
 *
 * **不含**（必须放可执行文件旁边）：
 *   - models/   向量模型（24MB）
 *   - native/   推理库（26MB）
 *   这两样是「有则启用、无则降级为纯词法」的可选能力。
 *
 * ## 为什么有 --external
 *
 * Nest 有一堆可选依赖（class-validator、@nestjs/microservices 等），
 * 只在用到对应功能时才 require。项目没装它们，打包器的静态分析会报
 * "Could not resolve"。标成 external 即可——运行时那些分支不会走到。
 *
 * ## 关于 --target
 *
 * Bun 支持交叉编译：JS 部分与 Bun 运行时都能为目标平台生成。
 * 但**原生模块必须匹配目标架构**：
 *   koffi 的原生 .node（本地只有 linux-x64 / musl-x64）
 *   libonnxruntime（本地只有 Linux x64 的 .so）
 * 所以 Windows 版能打开网页、能做词法检索，
 * 向量能力要等目标机上放了 onnxruntime.dll 才会通。
 */

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(ROOT, 'apps', 'server');
const WEB_DIST = path.join(ROOT, 'apps', 'web', 'dist');
/** 默认输出目录；运行时可用 --outdir / BOK_OUT_DIR 覆盖 */
const DEFAULT_OUT_DIR = path.join(ROOT, 'dist-exe');

/** Nest 的可选依赖：项目没装，但打包器会试图解析 */
const EXTERNALS = [
  'class-transformer',
  'class-validator',
  '@nestjs/microservices',
  '@nestjs/websockets',
  '@nestjs/platform-socket.io',
  'cache-manager',
  '@nestjs/graphql',
  '@apollo/server',
];

interface Target {
  /** bun 的 --target 值 */
  bunTarget: string;
  /** 输出文件名 */
  outfile: string;
  label: string;
  /** 该平台要嵌入的原生资源（repo 内相对路径，文件或目录） */
  nativeAssets: string[];
}

/*
 * 各平台要嵌哪些原生资源。
 *
 * 只嵌「该平台用得上」的，不能一股脑全带——
 * onnxruntime.dll 有 16MB，打到 Linux 版里纯属浪费。
 *
 * 这些文件不由 git 管理（.gitignore 里排除了），
 * 缺失时打包脚本会跳过并给出提示，不会硬失败。
 */
const TARGETS: Record<string, Target> = {
  linux: {
    bunTarget: 'bun-linux-x64',
    outfile: 'bok-server-linux-x64',
    label: 'Linux x64',
    // Linux 版靠外置 native/ 目录（.so 有 26MB，嵌进 exe 反而累赘）
    // 但 pglite 的 wasm 必须嵌——那是数据库本体，不能要求用户单独放
    nativeAssets: ['assets/pglite'],
  },
  win: {
    bunTarget: 'bun-windows-x64',
    outfile: 'bok-server-win-x64.exe',
    label: 'Windows x64',
    // Windows 上没有外置 native/ 也应当能用 → 把 dll 与 koffi 嵌进去
    nativeAssets: ['native/onnxruntime.dll', 'native/koffi-win32', 'assets/pglite'],
  },
  mac: {
    bunTarget: 'bun-darwin-x64',
    outfile: 'bok-server-mac-x64',
    label: 'macOS x64',
    nativeAssets: [],
  },
  'mac-arm': {
    bunTarget: 'bun-darwin-arm64',
    outfile: 'bok-server-mac-arm64',
    label: 'macOS arm64',
    nativeAssets: [],
  },
};

function parseArgs(argv: string[]) {
  const out = { targets: [] as string[], all: false, skipWeb: false, outDir: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--target') out.targets.push(argv[++i]);
    else if (a === '--all') out.all = true;
    else if (a === '--skip-web') out.skipWeb = true;
    else if (a === '--outdir') out.outDir = argv[++i] ?? '';
    else if (a === '-h' || a === '--help') {
      console.log(`用法：bun scripts/build-exe.ts [选项]

  --target <linux|win|mac|mac-arm>   指定目标平台（可重复）
  --all                              打 linux + win
  --skip-web                         跳过前端构建
  --outdir <DIR>                     产物目录（默认 ./dist-exe）

  环境变量：
  BOK_OUT_DIR      同 --outdir
  BOK_ALLOW_TMPFS  设为 1 时允许输出到 tmpfs（不推荐）`);
      process.exit(0);
    }
  }
  if (out.all) out.targets = ['linux', 'win'];
  if (out.targets.length === 0) {
    out.targets = [process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux'];
  }
  return out;
}

/**
 * 判断某个路径是否落在 tmpfs（内存）上。
 *
 * 做法：读 /proc/mounts，找**最长前缀匹配**的挂载点。
 * 不能只比字符串开头——`/tmp` 和 `/tmpfoo` 是两回事。
 *
 * 非 Linux 平台直接返回 false（macOS 的 /tmp 在 APFS 上）。
 */
let mountCache: Array<{ mountPoint: string; fstype: string }> | null = null;

function isOnTmpfs(target: string): { onTmpfs: boolean; mountPoint?: string } {
  if (process.platform !== 'linux') return { onTmpfs: false };

  if (mountCache === null) {
    mountCache = [];
    try {
      for (const line of fs.readFileSync('/proc/mounts', 'utf8').split('\n')) {
        const [device, mountPoint, fstype] = line.split(' ');
        if (!mountPoint) continue;
        // /proc/mounts 里的空格与制表符是八进制转义
        const decoded = mountPoint.replace(/\\040/g, ' ').replace(/\\011/g, '\t');
        mountCache.push({ mountPoint: decoded, fstype: fstype ?? '' });
      }
    } catch {
      return { onTmpfs: false }; // 读不到就不拦，别让脚本因检测失败而挂掉
    }
  }

  // 解析真实路径。
  // 目标可能还不存在（构建前目录没建），这时不能直接 realpathSync，
  // 否则符号链接 `~/tmplink -> /tmp` + `--outdir tmplink/out` 会漏检。
  // 做法：向上找到第一个真实存在的祖先，解析它，再把剩余段接回去。
  const resolved = resolveRealShallow(target);

  let best: { mountPoint: string; fstype: string } | null = null;
  for (const m of mountCache) {
    const mp = m.mountPoint;
    const hit = mp === '/' || resolved === mp || resolved.startsWith(mp.endsWith('/') ? mp : mp + '/');
    if (hit && (best === null || mp.length > best.mountPoint.length)) best = m;
  }

  const onTmpfs = best?.fstype === 'tmpfs';
  return { onTmpfs, mountPoint: best?.mountPoint };
}

/**
 * 解析路径的真实位置，允许末尾若干段尚不存在。
 * 逐级向上找第一个存在的祖先做 realpathSync，再接回剩余部分。
 */
function resolveRealShallow(target: string): string {
  const abs = path.resolve(target);
  const rest: string[] = [];
  let cur = abs;

  for (;;) {
    if (fs.existsSync(cur)) {
      let real: string;
      try {
        real = fs.realpathSync(cur);
      } catch {
        real = cur;
      }
      return rest.length ? path.join(real, ...rest.reverse()) : real;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return abs; // 到了根还是不存在，退回原值
    rest.push(path.basename(cur));
    cur = parent;
  }
}

function run(cmd: string, args: string[], cwd = ROOT) {
  console.log(`  $ ${cmd} ${args.join(' ')}`);
  execFileSync(cmd, args, { cwd, stdio: 'inherit' });
}

function human(bytes: number): string {
  return bytes < 1024 ** 3 ? `${(bytes / 1024 / 1024).toFixed(0)} MB` : `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function main() {
  const args = parseArgs(process.argv.slice(2));

  // 输出目录：--outdir > BOK_OUT_DIR > ./dist-exe
  const rawOutDir = args.outDir || process.env.BOK_OUT_DIR || '';
  const OUT_DIR = rawOutDir ? path.resolve(ROOT, rawOutDir) : DEFAULT_OUT_DIR;

  console.log('=== 单文件可执行 ===\n');

  // 0. 拦住 tmpfs —— 那儿是内存，写构建产物等于吃 RAM
  const check = isOnTmpfs(OUT_DIR);
  if (check.onTmpfs && process.env.BOK_ALLOW_TMPFS !== '1') {
    console.error(
      [
        '',
        `✗ 输出目录在 tmpfs（内存）上：`,
        `    目录    ${OUT_DIR}`,
        `    挂载点  ${check.mountPoint}  (tmpfs)`,
        '',
        '  往这里写构建产物 = 直接消耗内存，且重启即丢失。',
        '',
        '  改法（任选）：',
        '    bun scripts/build-exe.ts --outdir ~/build/bok',
        '    BOK_OUT_DIR=~/build/bok bun scripts/build-exe.ts',
        '',
        '  确实要放 /tmp：BOK_ALLOW_TMPFS=1 bun scripts/build-exe.ts',
        '',
      ].join('\n'),
    );
    process.exit(1);
  }
  console.log(`产物目录：${path.relative(ROOT, OUT_DIR) || OUT_DIR}\n`);

  // 1. 构建前端
  if (!args.skipWeb) {
    console.log('--- 1. 构建前端 ---');
    if (!fs.existsSync(path.join(ROOT, 'node_modules', '.bin', 'tsc'))) {
      throw new Error('缺少 typescript，先 bun install');
    }
    run('bun', ['run', 'build:web'], ROOT);
  } else {
    console.log('--- 1. 跳过前端构建 ---');
  }

  if (!fs.existsSync(path.join(WEB_DIST, 'index.html'))) {
    throw new Error(`前端产物缺失：${WEB_DIST}/index.html`);
  }

  // 2. 构建后端
  console.log('\n--- 2. 构建后端 ---');
  run('bun', ['run', 'build:server'], ROOT);

  const entry = path.join(SERVER, 'dist', 'main.js');
  if (!fs.existsSync(entry)) {
    throw new Error(`后端产物缺失：${entry}`);
  }

  // 3. 逐平台打包
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const results: Array<{ label: string; file: string; size: number }> = [];

  for (const key of args.targets) {
    const t = TARGETS[key];
    if (!t) {
      console.error(`未知目标：${key}（可选：${Object.keys(TARGETS).join(', ')}）`);
      process.exit(1);
    }

    console.log(`\n--- 3. 打包 ${t.label} ---`);
    const outfile = path.join(OUT_DIR, t.outfile);

    // 只把该平台存在的资源加进去；缺失的跳过（某些资源不入 git）
    const assets: string[] = [path.relative(SERVER, WEB_DIST)];
    for (const a of t.nativeAssets) {
      if (fs.existsSync(path.join(ROOT, a))) {
        assets.push(path.relative(SERVER, path.join(ROOT, a)));
      } else {
        console.log(`  ⚠ 缺少 ${a}，该平台将不含此项`);
      }
    }

    const bunArgs = [
      'build',
      entry,
      '--compile',
      `--target=${t.bunTarget}`,
      '--outfile',
      outfile,
      /*
       * --asset 会保留源目录名，所以：
       *   apps/web/dist     → 解出到 <虚拟根>/dist/
       *   assets/pglite     → 解出到 <虚拟根>/assets/pglite/
       *   native/koffi-win32 → 解出到 <虚拟根>/native/koffi-win32/
       *
       * 读取端必须用这套相对名。虚拟根各平台不同
       * （Linux /$bunfs/root，Windows B:/~BUN/root），
       * 故统一从 Bun.main 取，不写死。
       */
      ...assets.flatMap((a) => ['--asset', a]),
      ...EXTERNALS.flatMap((e) => ['--external', e]),
    ];

    // Bun 首次交叉编译会下载目标平台的运行时，走代理
    run('bun', bunArgs, SERVER);

    const size = fs.statSync(outfile).size;
    results.push({ label: t.label, file: outfile, size });
    console.log(`  ✓ ${path.relative(ROOT, outfile)}  ${human(size)}`);
  }

  // 4. 汇总
  console.log('\n=== 完成 ===');
  for (const r of results) {
    console.log(`  ${r.label.padEnd(14)} ${path.basename(r.file).padEnd(28)} ${human(r.size)}`);
  }

  console.log(`
## 怎么用

  mkdir 知识之书 && cd 知识之书
  cp ${path.basename(results[0]?.file ?? 'bok-server')} .
  mkdir data

  # 可选：放模型与推理库，启用向量检索
  cp -r <repo>/models .
  cp -r <repo>/native .

  ./${path.basename(results[0]?.file ?? 'bok-server')}

## 环境变量

  PGLITE_DIR   数据目录（默认 ./data）
  PORT         监听端口（默认 3001）
  BOK_OPEN_BROWSER=1  启动后自动开浏览器

## 注意

  Windows 版需要 onnxruntime.dll 才能启用向量检索，
  本地没有该文件（只有 Linux 的 .so），故 Windows 上默认走纯词法。
`);
}

main();
