#!/bin/sh
# 后端启动脚本：等库 → 迁移 → 启动
#
# 注意：不用 npx / bunx 跑 prisma —— 找不到包时它们会尝试联网拉取，
# 断网环境会静默卡住直到超时。直接调 node + 包内路径。
set -e

echo "[entrypoint] 等待数据库…"
until node -e "
const { Client } = require('pg');
const c = new Client({ connectionString: process.env.DATABASE_URL });
c.connect().then(() => c.end()).then(() => process.exit(0)).catch(() => process.exit(1));
" 2>/dev/null; do
  sleep 1
done
echo "[entrypoint] 数据库可达"

echo "[entrypoint] 应用数据库迁移…"
node node_modules/prisma/build/index.js migrate deploy

echo "[entrypoint] 启动：$*"
exec "$@"
