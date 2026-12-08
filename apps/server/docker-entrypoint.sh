#!/bin/sh
# 后端启动脚本：等库 → 迁移 → 启动
#
# ## 为什么不用 `node` 而是 $NODE
#
# 这个镜像的基础是 alpine（musl libc），但 onnxruntime 是 glibc 编译的。
# 用 alpine 的 node（musl）去 dlopen 会段错误：
#   Segmentation fault (core dumped)
#
# 故所有需要 glibc 的调用都走 /opt/glibc/bin/node-glibc（显式 glibc loader）。
#
# ## 为什么不用 npx / bunx 跑 prisma
#
# 找不到包时它们会尝试联网拉取，断网环境会静默卡住直到超时。
# 直接调 node + 包内路径。

set -e

NODE="${NODE:-/opt/glibc/bin/node-glibc}"

# 兜底：镜像里没有 glibc 运行时时退回 alpine 的 node
# （那时向量通道会不可用，但纯词法检索仍能跑）
if [ ! -x "$NODE" ]; then
  echo "[entrypoint] ⚠ 没有 $NODE，退回系统 node（向量通道将不可用）"
  NODE="$(command -v node)"
fi

echo "[entrypoint] node: $("$NODE" --version 2>/dev/null || echo '?')"

echo "[entrypoint] 等待数据库…"
until "$NODE" -e "
const { Client } = require('pg');
const c = new Client({ connectionString: process.env.DATABASE_URL });
c.connect().then(() => c.end()).then(() => process.exit(0)).catch(() => process.exit(1));
" 2>/dev/null; do
  sleep 1
done
echo "[entrypoint] 数据库可达"

# 迁移：**默认不做**。
#
# 两个原因：
#
# 1. 生产镜像的表结构由数据 dump 或初始化 SQL 保证。
#    U 盘部署包里带的是 pg_dump 的完整导出（含建表），
#    启动时再 migrate 是多余的。
#
# 2. Prisma 7 的 CLI 在 alpine + glibc-loader 下会被 OOM kill
#    （实测：exit code 137，无任何输出）。它的迁移引擎对内存要求
#    比运行时 client 高得多；而这台机器的定位是小内存离线机。
#
# 需要迁移时显式打开：BOK_RUN_MIGRATE=1
if [ "${BOK_RUN_MIGRATE:-0}" = "1" ]; then
  if [ -f node_modules/prisma/build/index.js ]; then
    echo "[entrypoint] 应用数据库迁移（BOK_RUN_MIGRATE=1）…"
    "$NODE" node_modules/prisma/build/index.js migrate deploy || {
      echo "[entrypoint] ⚠ 迁移失败，继续启动"
    }
  else
    echo "[entrypoint] 没找到 prisma CLI，跳过迁移"
  fi
else
  echo "[entrypoint] 跳过迁移（默认；设 BOK_RUN_MIGRATE=1 可开启）"
fi

echo "[entrypoint] 启动：$*"
exec "$@"
