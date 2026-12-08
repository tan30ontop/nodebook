/**
 * 打单文件可执行（Linux / Windows / macOS）。
 *
 * 用法：
 *   bun scripts/build-exe.ts                 按当前平台
 *   bun scripts/build-exe.ts --target win    指定平台
 *   bun scripts/build-exe.ts --all           三个平台都打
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
const OUT_DIR = path.join(ROOT, 'dist-exe');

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
    nativeAssets: [],
  },
  win: {
    bunTarget: 'bun-windows-x64',
    outfile: 'bok-server-win-x64.exe',
    label: 'Windows x64',
    // Windows 上没有外置 native/ 也应当能用 → 把 dll 与 koffi 嵌进去
    nativeAssets: ['native/onnxruntime.dll', 'native/koffi-win32'],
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
  const out = { targets: [] as string[], all: false, skipWeb: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--target') out.targets.push(argv[++i]);
    else if (a === '--all') out.all = true;
    else if (a === '--skip-web') out.skipWeb = true;
  }
  if (out.all) out.targets = ['linux', 'win'];
  if (out.targets.length === 0) {
    out.targets = [process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux'];
  }
  return out;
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

  console.log('=== 单文件可执行 ===\n');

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
      // 前端静态文件：--asset 会保留 `dist/` 这一层，
      // 运行时从 /$bunfs/root/dist/ 读（见 main.ts 的 findWebRoot）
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
