/**
 * 构建 native/libbok_embed（跨平台）。
 *
 * 用法（仓库根）：
 *   bun scripts/build-native.ts          按当前平台构建
 *   bun scripts/build-native.ts --check  只检查工具链，不构建
 *
 * 为什么要有这个脚本：`bok_embed.c` 只有 4 个导出函数、零依赖，
 * 但每个平台的编译命令不同（gcc / cc / cl / mingw），
 * 散在文档里容易抄错，做成脚本可执行、可验证。
 */

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const SRC = path.join(ROOT, 'native', 'src', 'bok_embed.c');

/** 按平台决定输出文件名、编译器候选、参数 */
interface Plan {
  platform: string;
  out: string;
  /** 依次尝试这些命令，第一个存在的就用 */
  compilers: Array<{ cmd: string; args: string[] }>;
}

function plan(): Plan {
  switch (process.platform) {
    case 'win32':
      return {
        platform: 'win32',
        out: 'bok_embed.dll',
        compilers: [
          {
            cmd: 'cl',
            args: ['/LD', '/O2', '/nologo', SRC, `/Fe:${path.join(ROOT, 'native', 'bok_embed.dll')}`],
          },
          {
            cmd: 'x86_64-w64-mingw32-gcc',
            args: ['-O2', '-shared', '-o', path.join(ROOT, 'native', 'bok_embed.dll'), SRC],
          },
          {
            cmd: 'gcc',
            args: ['-O2', '-shared', '-o', path.join(ROOT, 'native', 'bok_embed.dll'), SRC],
          },
        ],
      };
    case 'darwin':
      return {
        platform: 'darwin',
        out: 'libbok_embed.dylib',
        compilers: [
          {
            cmd: 'cc',
            args: ['-O2', '-shared', '-fPIC', '-o', path.join(ROOT, 'native', 'libbok_embed.dylib'), SRC, '-lm'],
          },
        ],
      };
    default:
      return {
        platform: 'linux',
        out: 'libbok_embed.so',
        compilers: [
          {
            cmd: 'gcc',
            args: ['-O2', '-shared', '-fPIC', '-o', path.join(ROOT, 'native', 'libbok_embed.so'), SRC, '-ldl', '-lm'],
          },
          {
            cmd: 'cc',
            args: ['-O2', '-shared', '-fPIC', '-o', path.join(ROOT, 'native', 'libbok_embed.so'), SRC, '-ldl', '-lm'],
          },
          {
            cmd: 'clang',
            args: ['-O2', '-shared', '-fPIC', '-o', path.join(ROOT, 'native', 'libbok_embed.so'), SRC, '-ldl', '-lm'],
          },
        ],
      };
  }
}

function which(cmd: string): string | null {
  const isWin = process.platform === 'win32';
  const probe = spawnSync(isWin ? 'where' : 'which', [cmd], { encoding: 'utf8' });
  if (probe.status === 0) {
    return (probe.stdout || '').split(/\r?\n/)[0].trim() || cmd;
  }
  return null;
}

function main() {
  const checkOnly = process.argv.includes('--check');
  const p = plan();

  console.log(`平台：${p.platform}`);
  console.log(`源码：${SRC}`);
  console.log(`目标：native/${p.out}\n`);

  if (!fs.existsSync(SRC)) {
    console.error(`找不到源码：${SRC}`);
    process.exit(1);
  }

  // 列出工具链状态
  const available: Array<{ cmd: string; args: string[]; found: string }> = [];
  for (const c of p.compilers) {
    const found = which(c.cmd);
    console.log(`  ${found ? '✓' : '✗'} ${c.cmd}${found ? `  →  ${found}` : '  （未安装）'}`);
    if (found) available.push({ ...c, found });
  }

  if (available.length === 0) {
    console.error('\n没有可用的 C 编译器。');
    console.error('  Linux   : sudo pacman -S gcc   /   sudo apt install build-essential');
    console.error('  Windows : 装 Visual Studio Build Tools（含 MSVC）或 MSYS2 的 mingw-w64');
    console.error('  macOS   : xcode-select --install');
    process.exit(1);
  }

  if (checkOnly) {
    console.log('\n仅检查，未构建。');
    return;
  }

  // 用第一个可用的编译器
  const chosen = available[0];
  console.log(`\n编译（${chosen.cmd}）…`);

  const t0 = Date.now();
  try {
    execFileSync(chosen.found, chosen.args, { stdio: 'inherit', cwd: ROOT });
  } catch (err) {
    console.error(`\n编译失败：${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  const outPath = path.join(ROOT, 'native', p.out);
  if (!fs.existsSync(outPath)) {
    console.error(`\n命令返回成功但产物不存在：${outPath}`);
    process.exit(1);
  }

  const size = fs.statSync(outPath).size;
  console.log(`\n✓ 构建完成：native/${p.out}  ${(size / 1024).toFixed(1)} KB  ${Date.now() - t0}ms`);

  // 提示下一步
  console.log('\n下一步：');
  console.log('  bun scripts/smoke-local-embed.ts   （在 apps/server 下）');
}

main();
