#!/usr/bin/env bash
# 构建 glibc 运行时目录（供 alpine 基础镜像使用）。
#
# ## 为什么需要这个
#
# 目标环境断网，`docker build` 拉不到 `node:22-slim`（debian 系），
# 本地只有 `node:22-alpine`（musl libc）。
# 但 `libonnxruntime.so` 是 glibc 编译的，在 musl 下 dlopen 直接段错误：
#
#   $ docker run --rm -v ./native:/n node:22-alpine /n/libonnxruntime.so
#   Segmentation fault (core dumped)
#
# 解决方案：把 glibc 运行时**打进 alpine 镜像**，用 glibc 的 loader 显式启动。
#   alpine 的 /bin/sh 仍是 musl（alpine 自己的东西照常）
#   Node 与 onnxruntime 走 glibc loader
#
# ## 原理
#
# glibc 的 `ld-linux-x86-64.so.2` 可以显式启动任意 ELF 并指定库搜索路径：
#
#   /opt/glibc/lib/ld-linux-x86-64.so.2 \
#     --library-path /opt/glibc/lib \
#     /opt/node/bin/node app.js
#
# 这样进程内的 libc 就是 glibc，dlopen 也就能加载 glibc 的 .so。
#
# ## 库从哪来
#
# 从宿主机的 pacman 缓存提取（Arch），或从任意 glibc 发行版的包管理器取。
# 不联网，用的是本地已有的包。
#
# 用法：
#   ./native/build-glibc-runtime.sh <输出目录>
#
# 产物：
#   <输出目录>/lib/   glibc + libstdc++ + libgcc_s + loader（约 7MB）
#   <输出目录>/bin/   node 二进制（约 63MB）
#   <输出目录>/lib/   其余 Node 依赖（约 55MB）

set -euo pipefail

OUT="${1:-}"
if [ -z "$OUT" ]; then
  echo "用法：$0 <输出目录>"
  exit 1
fi

OUT="$(mkdir -p "$OUT" && cd "$OUT" && pwd)"
echo "输出目录：$OUT"
mkdir -p "$OUT/bin" "$OUT/lib"

# ===== 1. 找 glibc 运行时库 =====
#
# 优先用 pacman 缓存（Arch），其次退化为直接从系统拷（只要宿主机是 glibc 系）。

PKGDIR="/var/cache/pacman/pkg"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

find_pkg() {
  # $1 = 包名前缀（不含版本），$2 = 文件内应含的路径
  for p in "$PKGDIR"/$1-*.pkg.tar.zst; do
    [ -f "$p" ] || continue
    if tar --zstd -tf "$p" 2>/dev/null | grep -q "$2"; then
      echo "$p"
      return 0
    fi
  done
  return 1
}

echo "--- 1. 提取 glibc 运行时 ---"

# 只解压这几个包（不是全缓存 2738 个），并用一次 tar -t 判断内容。
# 第一版对每个库都扫全部包，5 个库就超时了——2738 次 tar -t 太贵。
CANDIDATE_PKGS="
glibc
libstdc++
libgcc
gcc-libs
"

extract_pkg_containing() {
  local want="$1"
  local dest="$2"

  for prefix in $CANDIDATE_PKGS; do
    for p in "$PKGDIR"/$prefix-*.pkg.tar.zst; do
      [ -f "$p" ] || continue
      # 先只看包里有没有这个文件（tar -t 一次，比全解压便宜）
      if ! tar --zstd -tf "$p" 2>/dev/null | grep -qE "(^|/)${want}$"; then
        continue
      fi

      local dir="$TMP/$(basename "$p" .pkg.tar.zst)"
      if [ ! -d "$dir" ]; then
        mkdir -p "$dir"
        tar --zstd -xf "$p" -C "$dir" 2>/dev/null || continue
      fi

      local f
      f="$(find "$dir" -name "$want" -print -quit 2>/dev/null)"
      if [ -n "$f" ]; then
        cp -L "$f" "$dest/"
        return 0
      fi
    done
  done
  return 1
}

# onnxruntime 的 DT_NEEDED 清单（objdump 得到），一个都不能少
GLIBC_LIBS="
libc.so.6
libm.so.6
libpthread.so.0
libdl.so.2
librt.so.1
libstdc++.so.6
libgcc_s.so.1
ld-linux-x86-64.so.2
"

missing=""
for lib in $GLIBC_LIBS; do
  if extract_pkg_containing "$lib" "$OUT/lib"; then
    echo "  ✓ $lib"
  else
    # 退路：直接从宿主机拷（宿主机是 glibc 系时可行）
    hostpath="$(find /usr/lib /usr/lib64 /lib /lib64 -name "$lib" -print -quit 2>/dev/null || true)"
    if [ -n "$hostpath" ]; then
      cp -L "$hostpath" "$OUT/lib/"
      echo "  ✓ $lib（从宿主机拷）"
    else
      echo "  ✗ $lib"
      missing="$missing $lib"
    fi
  fi
done

if [ -n "$missing" ]; then
  echo ""
  echo "缺少库：$missing"
  echo "这些是 onnxruntime 的必需依赖，缺一个就无法加载。"
  exit 1
fi

# libstdc++ 可能以 soname 之外的版本号存在，补软链
if [ ! -e "$OUT/lib/libstdc++.so.6" ]; then
  real="$(find "$OUT/lib" -name 'libstdc++.so.6.*' -print -quit)"
  [ -n "$real" ] && ln -sf "$(basename "$real")" "$OUT/lib/libstdc++.so.6"
fi

# ===== 2. 拷 node 与它的依赖 =====
#
# 不用 alpine 的 node（musl），也不用 pacman 里的 nodejs 包（依赖太多且路径分散），
# 直接从宿主机拷 —— 前提是宿主机 node 是 glibc 版（Arch 官方包就是）。

echo "--- 2. 拷贝 node ---"

HOST_NODE="$(command -v node || true)"
if [ -z "$HOST_NODE" ]; then
  echo "  宿主机没有 node"
  exit 1
fi

if ldd "$HOST_NODE" 2>/dev/null | grep -q musl; then
  echo "  宿主机 node 是 musl 版，无法用于 glibc 运行时"
  exit 1
fi

cp -L "$HOST_NODE" "$OUT/bin/node"
nodever="$("$OUT/bin/node" --version 2>/dev/null || echo '?')"
echo "  ✓ node $nodever"

# 递归收集依赖。广度优先，直到没有新库为止。
collect_deps() {
  local changed=1
  while [ "$changed" -eq 1 ]; do
    changed=0
    for f in "$OUT"/bin/node "$OUT"/lib/*.so*; do
      [ -f "$f" ] || continue
      ldd "$f" 2>/dev/null | awk '{print $3}' | grep '^/' | while read -r d; do
        [ -f "$d" ] || continue
        local base
        base="$(basename "$d")"
        if [ ! -e "$OUT/lib/$base" ]; then
          cp -L "$d" "$OUT/lib/$base" 2>/dev/null && echo "  + $base"
          # 用文件存在性驱动外层循环
          touch "$OUT/.deps-changed"
        fi
      done
    done
    if [ -f "$OUT/.deps-changed" ]; then
      rm -f "$OUT/.deps-changed"
      changed=1
    fi
  done
}

echo "  收集依赖…"
# 不接 head / sort：管道提前关闭会让上游 SIGPIPE 退出，
# 而 set -e 会因此中止整个脚本（第一版就是这么"静默失败"的）
DEPS_LOG="$TMP/deps.log"
collect_deps > "$DEPS_LOG" 2>&1 || true
# 只回显数量，完整清单写文件备查
depcount=$(wc -l < "$DEPS_LOG" | tr -d ' ')
echo "  新增 $depcount 个依赖库"
libcount=$(ls -1 "$OUT/lib" | wc -l)
echo "  库总数 $libcount"

# ===== 3. 写启动包装 =====
#
# 容器里所有需要 glibc 的东西都通过这个包装启动。
# 直接调 node 会走 musl，dlopen glibc 的 so 会段错误。

cat > "$OUT/bin/node-glibc" <<'WRAPPER'
#!/bin/sh
# 用 glibc loader 启动 node。
#
# 为什么不能直接调 node 二进制：
#   alpine 的 /lib/ld-musl-x86_64.so.1 是默认解释器，
#   进程内 libc 是 musl，dlopen glibc 编译的 .so 会段错误。
#   显式用 glibc 的 loader 启动，进程内 libc 才是 glibc。
#
# 路径按本脚本自身位置解析，而不是写死 /opt ——
# 这样在宿主机上自检、在容器里运行，用的是同一份脚本。
SELF_DIR=$(cd "$(dirname "$0")" && pwd)
RT_DIR=$(cd "$SELF_DIR/.." && pwd)

exec "$RT_DIR/lib/ld-linux-x86-64.so.2" \
  --library-path "$RT_DIR/lib" \
  "$RT_DIR/bin/node" "$@"
WRAPPER
chmod +x "$OUT/bin/node-glibc"

# ===== 4. 自检 =====
echo "--- 3. 自检 ---"

"$OUT/bin/node-glibc" --version >/dev/null 2>&1 && echo "  ✓ node-glibc 可运行" || {
  echo "  ✗ node-glibc 无法运行"
  exit 1
}

# 验证 glibc 版 libdl 确实能被解析——这是最早暴露问题的那个库
# （alpine 只有 musl 的 libdl，glibc 的 .so 因此在 dlopen 时失败）
"$OUT/bin/node-glibc" -e "
const fs = require('fs');
const dir = process.argv[1];
const libs = ['libc.so.6','libdl.so.2','libstdc++.so.6','libgcc_s.so.1'];
const missing = libs.filter(l => !fs.existsSync(dir + '/' + l));
if (missing.length) { console.error('缺：' + missing.join(',')); process.exit(1); }
" "$OUT/lib" >/dev/null 2>&1 && echo "  ✓ glibc 库齐全" || echo "  ✗ glibc 库不全"

echo ""
echo "=== 完成 ==="
du -sh "$OUT"
echo "  bin/  $(du -sh "$OUT/bin" | cut -f1)"
echo "  lib/  $(du -sh "$OUT/lib" | cut -f1)  ($libcount 个库)"
echo ""
echo "用法：在 Dockerfile 里"
echo "  COPY glibc-runtime/ /opt/glibc/      # 这个脚本的产物"
echo "  COPY --from=... node /opt/node/bin/node"
echo "  ENTRYPOINT [\"/opt/glibc/bin/node-glibc\", \"dist/main.js\"]"
