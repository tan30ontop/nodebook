# Windows 部署

> 目标：在**断网的 Windows** 上，从 U 盘把服务跑起来。
>
> Linux 侧的完整链路已实测（1152 切片 / 混合检索 5~11ms）。
> Windows 侧的**代码是跨平台的**，但本机没有 Windows 环境与交叉编译器，
> 所以下面标注了哪些是实测、哪些是按文档推导。

---

## 先说结论：三条路，按优先级

| 方案 | 断网可行 | 工作量 | 说明 |
|---|---|---|---|
| **A. WSL2 + Linux 镜像** | ✅ 推荐 | 最小 | Windows 里跑 Linux 容器，用的是已实测的 Linux 二进制 |
| B. 原生 Windows 二进制 | ✅ | 中 | 需自己编译 `bok_embed.dll` + 拿 `onnxruntime.dll` |
| C. 纯词法（无向量） | ✅ | 零 | 不带模型与 ORT，只有 BM25 |

**A 是首选**：`libonnxruntime.so` 与 `bok_embed.so` 都是测过的，不用重编。
代价是目标机必须**预先装好 WSL2 与 Docker Desktop**——断网装不了，得提前准备。

---

## 方案 A：WSL2 + Docker（推荐）

### 前置（必须在有网时准备）

```powershell
# 1. 启用 WSL2
wsl --install
wsl --set-default-version 2

# 2. 装 Docker Desktop，启用 "Use the WSL 2 based engine"
#    设置 → Resources → WSL Integration → 打开发行版
```

验证：

```powershell
wsl -l -v          # 应为 VERSION 2
docker version     # Server 部分应有输出
```

### 部署

```powershell
:: 从 U 盘载入镜像（镜像在有网机器上 docker save 打包）
docker load -i bok-images.tar.gz

:: 起数据库
docker compose up -d postgres

:: 灌数据
docker compose exec -T postgres psql -U bok bok < bok-data.sql

:: 起服务
docker compose up -d
```

浏览器打开 `http://localhost:3000`。

### 性能注意

WSL2 跨文件系统 IO 慢。**数据卷必须在 WSL 内部**（`docker compose` 的命名卷默认就在），
不要 bind mount 到 `/mnt/c/...`，否则 PG 的随机读写会慢一个数量级。

---

## 方案 B：原生 Windows 二进制

需要两样东西：

1. `onnxruntime.dll` —— 官方发行版（GitHub Releases 的 `onnxruntime-win-x64-1.28.x.zip`）
2. `bok_embed.dll` —— 用本仓库的 `native/src/bok_embed.c` 编译

### B1. 拿 onnxruntime.dll

从 ONNX Runtime 官方 Release 下载 `onnxruntime-win-x64-<版本>.zip`，解压后取 `lib/onnxruntime.dll`。

> ⚠️ **版本要匹配**。本仓库反查的索引（`CreateEnv=3`、`CreateSession=7` …）来自 **1.28.2**。
> 换版本后索引可能移位——`OrtApi` 表只在**追加**时保持向后兼容，
> 所以更高版本通常仍兼容 23 号 API，但**没有实测**。
> 保险做法：换版本后重跑 `native/probe/ort_dump`（需在 Windows 上编译探针）或直接用同版本。

放到：

```
native/
  onnxruntime.dll      ← 官方发行版里的 lib/onnxruntime.dll
  bok_embed.dll        ← 自己编译
```

### B2. 编译 bok_embed.dll

源码已经跨平台（`#ifdef _WIN32` 走 `LoadLibraryA` / `GetProcAddress`），**不用改代码**。

**方式一：MSVC**（装了 Visual Studio Build Tools）

```bat
cd native
cl /LD /O2 /nologo src\bok_embed.c /Fe:bok_embed.dll
```

**方式二：MSYS2 / mingw-w64**

```bash
pacman -S mingw-w64-x86_64-gcc
x86_64-w64-mingw32-gcc -O2 -shared -o bok_embed.dll src/bok_embed.c
```

**方式三：用仓库脚本**（会自动探测可用的编译器）

```bash
bun scripts/build-native.ts          # 按当前平台构建
bun scripts/build-native.ts --check  # 只检查工具链
```

### B3. 验证

```bash
cd apps/server
bun scripts/smoke-local-embed.ts
```

期望：`✓ 本地推理可用` / `✓ 维度正确 — 512` / `✓ 近义相似度显著高于无关`。

若报 `C 封装库不存在`，错误信息里会直接给出本平台的编译命令；报 `ORT 运行时不存在` 则说明 `onnxruntime.dll` 没放对位置。

### B4. koffi 的 Windows 支持

`koffi` 自带各平台的预编译二进制（`@koromix/koffi-win32-x64`），
`bun install` 时会按平台装对应包。**断网环境下这个包必须在 `~/.bun/install/cache` 里预置。**

检查：

```bash
ls node_modules/.bun/ | grep -i koffi
# 期望看到 @koromix+koffi-win32-x64@<version>
```

若缺，从有网机器拷：

```bash
# 有网机器
bun add koffi
# 拷贝 ~/.bun/install/cache 下与 koffi 相关的目录到目标机同一位置
```

---

## 方案 C：纯词法（不带走量）

**如果目标机连 Docker 都装不了**，这是唯一的退路。

不需要模型、不需要 ORT、不需要 koffi：

```bash
# 1. 只装 Node（Windows 安装包，U 盘里带着）
# 2. 不启动 embedding：删掉或改名 models/ 与 native/
# 3. 直接跑
node apps/server/dist/main.js
```

服务会自动降级：

```json
GET /api/health/capabilities
{
  "embedding": { "available": false, "reason": "模型目录不存在：..." },
  "lexical": { "available": true, "indexedChunks": 1152 },
  "recommendedMode": "lexical"
}
```

检索仍然可用（2~4ms），只是失去「换说法」的能力。

---

## 断网环境的依赖清单

按方案分类，全部需要**在有网时预先准备**：

| 依赖 | 方案 A | 方案 B | 方案 C |
|---|---|---|---|
| WSL2 | ✅ 必须 | — | — |
| Docker Desktop | ✅ 必须 | — | — |
| Node 20+ | 容器内 | ✅ 必须 | ✅ 必须 |
| onnxruntime.dll | 容器内（.so） | ✅ 必须 | — |
| bok_embed.dll | 容器内（.so） | ✅ 必须 | — |
| koffi 原生包 | 容器内 | ✅ 必须 | — |
| 模型文件 24MB | ✅ | ✅ | — |
| PostgreSQL | 容器 | ✅ 装 Windows 版 | ✅ 同左 |

> ⚠️ **最容易翻车的一项**：Docker Desktop 装完首次启动需要联网下载 WSL 内核更新与镜像。
> 这必须在断网**之前**完成，且建议先把 `docker compose build` 跑通一次。

---

## 断网构建（已实测通过）

> 原来的限制：`docker build` 拉不到 `node:22-slim`（debian 系），
> 而本地只有 alpine 系镜像。现在这个问题已经解决。

### 核心问题：alpine 是 musl，onnxruntime 是 glibc

```text
$ docker run --rm -v ./native:/n node:22-alpine /n/libonnxruntime.so
Segmentation fault (core dumped)      ← 直接崩
```

`libonnxruntime.so` 的 `DT_NEEDED` 里有 `libdl.so.2`、`libc.so.6` 等 glibc 符号，
alpine 只有 musl 版本，`dlopen` 时找不到对应实现。

### 解法：把 glibc 运行时打进 alpine 镜像

```bash
./native/build-glibc-runtime.sh glibc-runtime
# 产出 118MB：node 63MB + 44 个 glibc 库 56MB
# 从宿主机的 pacman 缓存提取，不需要联网
```

原理：glibc 的 loader 可以显式启动任意 ELF 并指定库搜索路径。

```sh
/opt/glibc/lib/ld-linux-x86-64.so.2 \
  --library-path /opt/glibc/lib \
  /opt/glibc/bin/node app.js
```

这样进程内的 libc 就是 glibc，`dlopen` 也就能加载 glibc 的 `.so`。
alpine 自己的 `/bin/sh` 仍是 musl（apk 等工具照常工作）。

### 实测结果

```text
$ docker build -f Dockerfile.server -t bok-server:latest .
Successfully tagged bok-server:latest

$ docker compose up -d
bok-postgres   Up (healthy)
bok-server     Up (healthy)
bok-web        Up

$ curl http://localhost:3000/api/health
{"status":"ok","db":{"books":26,"chunks":1165},"embeddingReady":true}

$ curl "http://localhost:3000/api/search?q=加了锁反而更慢"
32ms  hybrid  16.39  但反例来了：命中一半的时候，散着放反而更快
```

**向量通道在容器里真的跑起来了**，数值与宿主机一致。

### 构建踩的坑（都写进 Dockerfile 注释了）

| 现象 | 根因 | 修法 |
|---|---|---|
| `exec: "/usr/bin/tini": no such file` | `apk add tini` 断网失败但被 `\|\| true` 吞掉 | 不用 tini，`exec "$@"` 让 node 直接做 PID 1 |
| `Failed to load shared library`（koffi） | `@koromix` 软链建错位置 | 必须在 `koffi@<ver>/node_modules/` 里，不是顶层 |
| `Cannot find module 'reflect-metadata'` | bun workspace 下依赖在 `apps/server/node_modules` | 三层 node_modules 都要拷 |
| `Cannot find module 'zod'` | 同上，contracts 也有自己的 | 补拷 `packages/contracts/node_modules` |
| 迁移进程 exit 137 | Prisma 7 CLI 在 alpine+glibc 下 OOM | 迁移默认跳过（`BOK_RUN_MIGRATE=1` 可开） |
| `realpath: unrecognized option` | busybox 版 realpath 没 `--relative-to` | 用绝对路径软链（容器内 `/app` 固定） |

### 从零恢复验证

清空所有镜像与卷，只留 U 盘包，执行 `启动.sh`：

```text
[1/4] 载入镜像 → 3 个 tar
[2/4] 启动数据库 → 等待就绪
[3/4] 导入数据 → gunzip | psql
[4/4] 启动服务

启动完成 → http://localhost:3000

$ curl /api/health
{"status":"ok","db":{"books":26,"documents":398,"chunks":1165},"embeddingReady":true}
```

**完全成功，无需任何网络。**

---

## 实测边界（诚实说明）

| 项 | 状态 |
|---|---|
| Linux x64 编译 + 推理 | ✅ 实测（1152 条向量 7.7s，检索 5~11ms） |
| `bok_embed.c` 的跨平台改造 | ✅ 编译零警告（`-Wall -Wextra`），LLinux 功能未变 |
| Windows 编译 | ⚠️ 未实测（本机无 MSVC / mingw / zig） |
| Windows 上 `LoadLibraryA` 路径行为 | ⚠️ 未实测（代码按 Win32 文档写） |
| onnxruntime.dll 版本兼容 | ⚠️ 未实测（索引来自 1.28.2） |
| macOS | ⚠️ 未实测（代码路径已写，无机器验证） |

**代码逻辑是平台无关的**（只有动态库加载那 20 行分平台），
所以风险集中在「工具链与二进制版本」，而不是业务逻辑。

---

## 排障

| 现象 | 原因 | 处理 |
|---|---|---|
| `加载运行时失败（...）` | `onnxruntime.dll` 路径不对或架构不符（x86 vs x64） | 用 `dumpbin /headers onnxruntime.dll` 确认是 x64 |
| `找不到符号 OrtGetApiBase` | DLL 不是 ONNX Runtime（可能是别的同名库） | 检查文件来源 |
| `GetApi(23) 返回 NULL` | ORT 版本太旧（< 1.16）或索引表变了 | 换 1.28.x |
| `CreateSession: ...` 报模型错 | 模型路径或 `.onnx_data` 缺失 | 确认 5 个文件齐全 |
| `Cannot find module 'koffi'` | 依赖没装（断网） | 从缓存拷，见方案 B4 |
| 推理结果全是 0 或 NaN | 模型与 tokenizer 不匹配 | 用仓库自带的模型，别换 |
| 页面能开但搜索无结果 | 库里没数据 | `curl /api/health` 看 `chunks` |
