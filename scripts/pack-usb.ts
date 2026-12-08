/**
 * U 盘打包：把整套服务打成「插上就能跑」的目录。
 *
 * 用法（在有网、且已跑通 docker compose build 的机器上）：
 *   bun scripts/pack-usb.ts --out /mnt/usb/bok
 *
 * 产出结构：
 *   bok/
 *   ├── 启动.bat / 启动.sh          一键启动
 *   ├── docker-compose.yml          编排（已固定端口与卷）
 *   ├── .env                        端口与连接串
 *   ├── images/                     三个镜像的 tar
 *   ├── data/bok-data.sql.gz        数据库导出
 *   ├── models/                     模型（24MB）
 *   ├── native/                     推理库（26MB）
 *   ├── README-离线部署.txt          给人看的说明
 *   └── verify.sh                   自检脚本
 *
 * ## 为什么不打包源码
 *
 * 目标机断网、没有 Node、没有 bun。源码在那里毫无价值——
 * 能跑的是镜像。源码留在仓库里给开发者用。
 *
 * 例外是 models/ 与 native/：它们**不在镜像里**（compose 里是只读挂载），
 * 所以必须随包带上，否则向量通道会静默降级。
 *
 * ## 为什么数据库要导出而不是靠卷
 *
 * 卷在目标机的 Docker 里，U 盘带不过去。导出成 SQL 再在目标机导入，
 * 是唯一跨机器的可靠迁移方式（且比拷 pgdata 目录安全得多——
 * 后者依赖 Postgres 大版本与页大小完全一致）。
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');

/** compose 里定义的服务名 → 镜像名 */
const SERVICES = ['server', 'web'] as const;

interface Args {
  out: string;
  /** 跳过镜像导出（调试用，或在已有镜像的机器上重打数据） */
  skipImages: boolean;
  /** 跳过数据库导出 */
  skipData: boolean;
}

function parseArgs(argv: string[]): Args {
  const a: Partial<Args> = {};
  for (let i = 0; i < argv.length; i++) {
    const cur = argv[i];
    if (cur === '--out') a.out = argv[++i];
    else if (cur === '--skip-images') a.skipImages = true;
    else if (cur === '--skip-data') a.skipData = true;
  }
  if (!a.out) throw new Error('缺少 --out');
  return {
    out: path.resolve(a.out),
    skipImages: a.skipImages ?? false,
    skipData: a.skipData ?? false,
  };
}

function run(cmd: string, args: string[], opts: { capture?: boolean; allowFail?: boolean } = {}) {
  const r = spawnSync(cmd, args, {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: opts.capture ? 'pipe' : 'inherit',
    maxBuffer: 256 * 1024 * 1024,
  });
  if (r.status !== 0 && !opts.allowFail) {
    throw new Error(`${cmd} ${args.join(' ')} 失败（退出码 ${r.status}）`);
  }
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function has(cmd: string): boolean {
  return spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { encoding: 'utf8' }).status === 0;
}

function human(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function dirSize(dir: string): number {
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += dirSize(p);
    else if (e.isFile()) total += fs.statSync(p).size;
  }
  return total;
}

// ===== 各类产物 =====

/** 1. 导出镜像 */
function exportImages(outDir: string): number {
  const imagesDir = path.join(outDir, 'images');
  fs.mkdirSync(imagesDir, { recursive: true });

  // postgres 用官方镜像，目标机也要有
  const tags = ['bok-server:latest', 'bok-web:latest', 'postgres:16-alpine'];
  let total = 0;

  for (const tag of tags) {
    const safe = tag.replace(/[:/]/g, '_');
    const file = path.join(imagesDir, `${safe}.tar`);
    console.log(`  导出 ${tag} → ${path.basename(file)}`);
    run('docker', ['save', '-o', file, tag]);
    total += fs.statSync(file).size;
  }

  return total;
}

/** 2. 导出数据库 */
function exportData(outDir: string): number {
  const dataDir = path.join(outDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, 'bok-data.sql.gz');

  console.log('  导出数据库…');
  // 用 -T 关闭 TTY，否则 pg_dump 的输出会被终端控制符污染
  const r = spawnSync(
    'bash',
    ['-c', `docker compose exec -T postgres pg_dump -U bok --no-owner --no-acl bok | gzip > ${JSON.stringify(file)}`],
    { cwd: ROOT, stdio: 'inherit' },
  );
  if (r.status !== 0) throw new Error('pg_dump 失败');

  return fs.statSync(file).size;
}

/** 3. 拷模型与推理库 */
function copyAssets(outDir: string): number {
  let total = 0;

  for (const name of ['models', 'native']) {
    const src = path.join(ROOT, name);
    const dst = path.join(outDir, name);
    if (!fs.existsSync(src)) {
      console.log(`  ⚠ ${name}/ 不存在，跳过（向量通道将不可用）`);
      continue;
    }
    console.log(`  拷贝 ${name}/ …`);
    fs.cpSync(src, dst, {
      recursive: true,
      // 排除构建产物与探针二进制，只带运行必需的东西
      filter: (p) => {
        const rel = path.relative(src, p);
        if (rel.startsWith('probe')) return false;
        if (rel === 'src') return false;
        return true;
      },
    });
    total += dirSize(dst);
  }

  return total;
}

/** 4. 生成 compose（固定端口、去掉 build，改成纯 image） */
function writeCompose(outDir: string) {
  const content = `# 知识之书 · 离线部署
#
# 与开发版 compose 的差别：
#   1. 没有 build，全部用预导出的镜像
#   2. 端口写死（U 盘场景不需要灵活配置）
#   3. models 与 native 从包内目录挂载（它们不在镜像里）

services:
  postgres:
    image: postgres:16-alpine
    container_name: bok-postgres
    environment:
      POSTGRES_DB: bok
      POSTGRES_USER: bok
      POSTGRES_PASSWORD: bok
    volumes:
      - pgdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U bok -d bok"]
      interval: 5s
      timeout: 5s
      retries: 20
    restart: unless-stopped

  server:
    image: bok-server:latest
    container_name: bok-server
    depends_on:
      postgres:
        condition: service_healthy
    environment:
      DATABASE_URL: postgresql://bok:bok@postgres:5432/bok
      EMBEDDING_MODEL_DIR: /app/models
      SERVER_PORT: 3001
      NODE_ENV: production
    volumes:
      # 两者都必须挂：漏了 native 会让向量通道静默降级
      - ./models:/app/models:ro
      - ./native:/app/native:ro
    restart: unless-stopped

  web:
    image: bok-web:latest
    container_name: bok-web
    depends_on:
      - server
    ports:
      - "3000:80"
    restart: unless-stopped

volumes:
  pgdata:
`;
  fs.writeFileSync(path.join(outDir, 'docker-compose.yml'), content, 'utf8');
}

/** 5. 启动脚本 */
function writeLaunchers(outDir: string) {
  // Windows
  fs.writeFileSync(
    path.join(outDir, '启动.bat'),
    `@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo ========================================
echo   知识之书 · 离线检索
echo ========================================
echo.

where docker >nul 2>&1
if errorlevel 1 (
  echo [错误] 没找到 docker 命令。
  echo.
  echo 这台机器需要先安装 Docker Desktop，且必须在断网之前装好。
  echo 安装后需要重启，并启动 Docker Desktop 等它显示 Running。
  echo.
  pause
  exit /b 1
)

docker info >nul 2>&1
if errorlevel 1 (
  echo [错误] Docker 没在运行。
  echo 请启动 Docker Desktop，等状态变成 Running 后再双击本文件。
  echo.
  pause
  exit /b 1
)

echo [1/4] 载入镜像（首次较慢，约 1~3 分钟）...
if not exist ".images-loaded" (
  for %%f in (images\\*.tar) do (
    echo       载入 %%~nxf ...
    docker load -i "%%f"
    if errorlevel 1 (
      echo [错误] 载入 %%f 失败。
      pause
      exit /b 1
    )
  )
  echo done > ".images-loaded"
) else (
  echo       已载入过，跳过。
)

echo [2/4] 启动数据库...
docker compose up -d postgres
if errorlevel 1 goto fail

echo       等待数据库就绪...
:waitdb
timeout /t 2 /nobreak >nul
docker compose exec -T postgres pg_isready -U bok -d bok >nul 2>&1
if errorlevel 1 goto waitdb
echo       数据库就绪。

echo [3/4] 导入数据（首次较慢）...
if not exist ".data-loaded" (
  docker compose exec -T postgres psql -U bok -d bok < /dev/null >nul 2>&1
  powershell -NoProfile -Command "& { $g = New-Object System.IO.Compression.GZipStream([System.IO.File]::OpenRead('data\\bok-data.sql.gz'), [System.IO.Compression.CompressionMode]::Decompress); $r = New-Object System.IO.StreamReader($g); $p = Start-Process -FilePath 'docker' -ArgumentList 'compose','exec','-T','postgres','psql','-U','bok','-d','bok' -NoNewWindow -RedirectStandardInput -PassThru; $p.StandardInput.Write($r.ReadToEnd()); $p.StandardInput.Close(); $p.WaitForExit(); $g.Close(); if ($p.ExitCode -ne 0) { exit 1 } }"
  if errorlevel 1 (
    echo [错误] 数据导入失败。
    pause
    exit /b 1
  )
  echo done > ".data-loaded"
) else (
  echo       已导入过，跳过。
)

echo [4/4] 启动服务...
docker compose up -d
if errorlevel 1 goto fail

echo.
echo ========================================
echo   启动完成
echo.
echo   打开浏览器访问：
echo      http://localhost:3000
echo.
echo   停止服务：双击 停止.bat
echo ========================================
echo.
timeout /t 3 >nul
start http://localhost:3000
exit /b 0

:fail
echo.
echo [错误] 启动失败，请查看上面的信息。
pause
exit /b 1
`,
    'utf8',
  );

  fs.writeFileSync(
    path.join(outDir, '停止.bat'),
    `@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 停止服务...
docker compose down
echo 已停止。数据保留在 Docker 卷里。
echo.
pause
`,
    'utf8',
  );

  // Linux / macOS
  const sh = `#!/bin/sh
# 知识之书 · 离线部署（Linux / macOS）
set -e
cd "$(dirname "$0")"

echo "========================================"
echo "  知识之书 · 离线检索"
echo "========================================"

if ! command -v docker >/dev/null 2>&1; then
  echo "[错误] 没找到 docker 命令。"
  exit 1
fi

if ! docker info >/dev/null 2>&1; then
  echo "[错误] Docker 没在运行。"
  exit 1
fi

if [ ! -f .images-loaded ]; then
  echo "[1/4] 载入镜像（首次较慢）…"
  for f in images/*.tar; do
    echo "      $(basename "$f")"
    docker load -i "$f"
  done
  touch .images-loaded
else
  echo "[1/4] 镜像已载入，跳过"
fi

echo "[2/4] 启动数据库…"
docker compose up -d postgres
echo "      等待就绪…"
until docker compose exec -T postgres pg_isready -U bok -d bok >/dev/null 2>&1; do
  sleep 2
done

if [ ! -f .data-loaded ]; then
  echo "[3/4] 导入数据…"
  gunzip -c data/bok-data.sql.gz | docker compose exec -T postgres psql -U bok -d bok >/dev/null
  touch .data-loaded
else
  echo "[3/4] 数据已导入，跳过"
fi

echo "[4/4] 启动服务…"
docker compose up -d

echo ""
echo "========================================"
echo "  启动完成 → http://localhost:3000"
echo "  停止：sh 停止.sh"
echo "========================================"
`;
  fs.writeFileSync(path.join(outDir, '启动.sh'), sh, 'utf8');
  fs.chmodSync(path.join(outDir, '启动.sh'), 0o755);

  fs.writeFileSync(
    path.join(outDir, '停止.sh'),
    `#!/bin/sh
cd "$(dirname "$0")"
docker compose down
echo "已停止。数据保留在 Docker 卷里。"
`,
    'utf8',
  );
  fs.chmodSync(path.join(outDir, '停止.sh'), 0o755);
}

/** 6. 自检脚本 */
function writeVerify(outDir: string) {
  const content = `#!/bin/sh
# 部署自检：逐项确认依赖是否齐备。
# 用法：sh verify.sh
# 任何一项 ✗ 都说明部署会出问题。

fail=0
ok()   { echo "  ✓ $1"; }
bad()  { echo "  ✗ $1"; fail=$((fail+1)); }

echo "--- 1. 运行环境 ---"
if command -v docker >/dev/null 2>&1; then ok "docker 已安装"; else bad "docker 未安装（断网环境装不了，必须在有网时准备好）"; fi
if docker info >/dev/null 2>&1; then ok "docker 守护进程在运行"; else bad "docker 未运行"; fi

echo "--- 2. 包内容 ---"
for f in docker-compose.yml data/bok-data.sql.gz; do
  if [ -f "$f" ]; then ok "$f ($(du -h "$f" | cut -f1))"; else bad "$f 缺失"; fi
done

n_img=$(ls images/*.tar 2>/dev/null | wc -l)
if [ "$n_img" -ge 3 ]; then ok "镜像 $n_img 个"; else bad "镜像只有 $n_img 个（应 3 个）"; fi

n_models=$(find models -type f 2>/dev/null | wc -l)
if [ "$n_models" -ge 5 ]; then ok "模型文件 $n_models 个"; else bad "模型文件只有 $n_models 个（应 5 个）"; fi

if [ -f native/libbok_embed.so ] || [ -f native/bok_embed.so ] || [ -f native/bok_embed.dll ]; then
  ok "推理库存在"
else
  bad "推理库缺失（向量通道会静默降级为纯词法）"
fi

echo "--- 3. 服务状态（若已启动）---"
if docker compose ps --format '{{.Name}}' 2>/dev/null | grep -q bok-server; then
  code=$(docker compose exec -T server node -e "fetch('http://127.0.0.1:3001/api/health').then(r=>r.text()).then(t=>{console.log(t);process.exit(0)}).catch(()=>process.exit(1))" 2>/dev/null)
  if [ -n "$code" ]; then
    ok "后端健康：$code"
  else
    bad "后端无响应"
  fi
else
  echo "  （服务未启动，跳过）"
fi

echo ""
if [ "$fail" -eq 0 ]; then
  echo "全部通过。可以运行 启动.sh / 启动.bat"
  exit 0
else
  echo "$fail 项未通过，先修好再启动。"
  exit 1
fi
`;
  fs.writeFileSync(path.join(outDir, 'verify.sh'), content, 'utf8');
  fs.chmodSync(path.join(outDir, 'verify.sh'), 0o755);
}

/** 7. 给人看的说明 */
function writeReadme(outDir: string, sizes: Record<string, number>, bookCount: number, chunkCount: number) {
  const totalSize = Object.values(sizes).reduce((a, b) => a + b, 0);
  const content = `知识之书 · 离线部署包
================================================================

这个包里装的是一个能离线跑的书籍检索服务。
打开浏览器，输入问题，返回书里的原文片段和代码。
不需要网络，不需要 API key。

当前库内容：${bookCount} 本书 / ${chunkCount} 个切片


一、先确认这台机器有什么
----------------------------------------------------------------

   必须有：Docker Desktop（Windows）或 docker（Linux/macOS）
   必须有：WSL2（Windows 上 Docker Desktop 的依赖）

   ⚠ 这两样都必须在【断网之前】装好。断网之后装不上。
   ⚠ Docker Desktop 装完首次启动需要联网下载组件，也要提前做。

   如果这台机器连 Docker 都没有，本包无法运行。
   退路见文档最后一节。


二、启动
----------------------------------------------------------------

   Windows:  双击  启动.bat
   Linux/macOS:  sh 启动.sh

   首次启动约 1~3 分钟（载入镜像 + 导入数据）。
   之后启动约 10 秒。

   启动完成后浏览器打开：http://localhost:3000


三、使用
----------------------------------------------------------------

   左侧是书列表，可以：
     · 点「全库」搜所有书
     · 点某一本书名，只搜这一本（结果严格只来自这本）

   搜索框输入问题，回车。
   结果卡片显示：章节号、标题、书名、章节路径。
   代码块可以展开/收起。
   命中的关键词会高亮。

   快捷键：/ 聚焦搜索框，Enter 搜索。


四、停止
----------------------------------------------------------------

   Windows:  双击  停止.bat
   Linux/macOS:  sh 停止.sh

   数据保留在 Docker 卷里，下次启动不用重新导入。


五、自检（出问题时先跑这个）
----------------------------------------------------------------

   Linux/macOS:  sh verify.sh
   Windows:      在 WSL 或 Git Bash 里 sh verify.sh

   它逐项检查 docker、镜像、模型、推理库、服务状态。
   哪一项 ✗ 就说明哪里缺东西。


六、常见问题
----------------------------------------------------------------

   Q: 浏览器打不开 localhost:3000
   A: 先跑 verify.sh。若服务在跑但端口无响应，可能是端口被占用——
      改 docker-compose.yml 里 web 的 "3000:80" 左边那个数字。

   Q: 能搜到东西，但「换说法」搜不到（比如搜「互斥」找不到 synchronized）
   A: 说明向量通道没起来，退回了纯词法检索。
      跑 verify.sh 看「推理库」那项。或者访问
      http://localhost:3000/api/health/capabilities 看 embedding.available。

   Q: 提示 docker 未运行
   A: Windows 上要先启动 Docker Desktop，等托盘图标显示 Running。

   Q: 数据导入失败
   A: 删掉包目录下的 .data-loaded 文件，再重新启动一次。
      仍然失败的话，手动执行：
        gunzip -c data/bok-data.sql.gz | docker compose exec -T postgres psql -U bok -d bok


七、这个包里有什么
----------------------------------------------------------------

   启动.bat / 启动.sh     一键启动
   停止.bat / 停止.sh     停止服务
   verify.sh              自检
   docker-compose.yml     服务编排
   images/                三个镜像：${(sizes.images / 1024 / 1024).toFixed(0)} MB
   data/                  数据库导出：${(sizes.data / 1024 / 1024).toFixed(0)} MB
   models/                向量模型：${(sizes.models / 1024 / 1024).toFixed(0)} MB
   native/                推理库：${(sizes.native / 1024 / 1024).toFixed(0)} MB

   合计约 ${totalSize / 1024 / 1024 / 1024 >= 1 ? (totalSize / 1024 / 1024 / 1024).toFixed(2) + ' GB' : (totalSize / 1024 / 1024).toFixed(0) + ' MB'}


八、如果这台机器装不了 Docker
----------------------------------------------------------------

   唯一的退路是「纯词法模式」：不需要 native/ 与 models/，
   只要 Node 20+ 与 PostgreSQL 16（Windows 安装包）。

   node apps/server/dist/main.js

   但这两样也得提前准备好。且纯词法会失去「换说法」的检索能力。
   本包不提供这条路的文件——需要源码。
`;
  fs.writeFileSync(path.join(outDir, 'README-离线部署.txt'), content, 'utf8');
}

// ===== 主流程 =====

async function main() {
  const args = parseArgs(process.argv.slice(2));

  console.log('=== 知识之书 · U 盘打包 ===\n');

  // 前置检查
  if (!has('docker')) {
    console.error('找不到 docker。打包必须在已构建好镜像的机器上进行。');
    process.exit(1);
  }
  const info = run('docker', ['info'], { capture: true, allowFail: true });
  if (info.status !== 0) {
    console.error('docker 守护进程没在运行。');
    process.exit(1);
  }

  // 输出目录必须为空或不存在
  if (fs.existsSync(args.out)) {
    const entries = fs.readdirSync(args.out);
    if (entries.length > 0) {
      console.error(`输出目录非空：${args.out}`);
      console.error('请指定一个新目录，或先清空它。');
      process.exit(1);
    }
  }
  fs.mkdirSync(args.out, { recursive: true });

  const sizes: Record<string, number> = { images: 0, data: 0, models: 0, native: 0 };

  console.log('--- 1. 导出镜像 ---');
  if (args.skipImages) {
    console.log('  跳过（--skip-images）');
  } else {
    // 先确认镜像存在
    const list = run('docker', ['images', '--format', '{{.Repository}}:{{.Tag}}'], { capture: true });
    const have = new Set(list.stdout.split('\n').map((s) => s.trim()));
    const missing = ['bok-server:latest', 'bok-web:latest', 'postgres:16-alpine'].filter((t) => !have.has(t));
    if (missing.length > 0) {
      console.error(`  缺少镜像：${missing.join(', ')}`);
      console.error('  先跑：docker compose build');
      process.exit(1);
    }
    sizes.images = exportImages(args.out);
  }

  console.log('\n--- 2. 导出数据库 ---');
  if (args.skipData) {
    console.log('  跳过（--skip-data）');
  } else {
    sizes.data = exportData(args.out);
  }

  console.log('\n--- 3. 拷贝模型与推理库 ---');
  const assetSize = copyAssets(args.out);
  // copyAssets 返回总量，拆回单项
  sizes.models = dirSize(path.join(args.out, 'models'));
  sizes.native = dirSize(path.join(args.out, 'native'));
  console.log(`  合计 ${human(assetSize)}`);

  console.log('\n--- 4. 生成配置与脚本 ---');
  writeCompose(args.out);
  writeLaunchers(args.out);
  writeVerify(args.out);
  console.log('  compose / 启动脚本 / 停止脚本 / 自检脚本');

  // 读库统计，写进说明
  console.log('\n--- 5. 读取库统计 ---');
  let bookCount = 0;
  let chunkCount = 0;
  try {
    const r = run(
      'docker',
      ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'bok', '-d', 'bok', '-tAc',
        'SELECT (SELECT count(*) FROM "Book") || \'|\' || (SELECT count(*) FROM "Chunk")'],
      { capture: true },
    );
    const [b, c] = r.stdout.trim().split('|');
    bookCount = Number(b) || 0;
    chunkCount = Number(c) || 0;
    console.log(`  ${bookCount} 本书 / ${chunkCount} 个切片`);
  } catch {
    console.log('  ⚠ 读不到库统计（数据库可能没起）');
  }

  writeReadme(args.out, sizes, bookCount, chunkCount);

  // 汇总
  const total = dirSize(args.out);
  console.log('\n=== 完成 ===');
  console.log(`  输出：${args.out}`);
  console.log(`  合计：${human(total)}`);
  console.log(`    镜像     ${human(sizes.images)}`);
  console.log(`    数据     ${human(sizes.data)}`);
  console.log(`    模型     ${human(sizes.models)}`);
  console.log(`    推理库   ${human(sizes.native)}`);
  console.log('\n  目标机操作：');
  console.log('    Windows     双击 启动.bat');
  console.log('    Linux/macOS sh 启动.sh');
}

main().catch((e) => {
  console.error('\n打包失败：', e instanceof Error ? e.message : e);
  process.exit(1);
});
