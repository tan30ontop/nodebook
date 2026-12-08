# 知识之书

把整本书灌进一个能离线跑的小服务，然后像搜代码一样搜它。

> **一句话**：书 → 章节 → 切片，切片进内存 BM25 索引，断网也能查；有模型时再叠一层向量余弦。

---

## 这个项目解决什么问题

场景是**一台断网的 Windows**，插上 U 盘——里面有服务、Node 环境、已经灌好数据的数据库。打开浏览器，输入问题，返回书里的原文片段和代码。

约束推导出来的三个结论：

| 约束 | 结论 |
|---|---|
| 断网 | 不能依赖任何外部 API。embedding 要么自带（模型文件），要么不做 |
| 技术书 60% 是代码 | 切块必须**代码块原子化**，否则向量是噪音 |
| 检索要准 | 单一通道不够：词法强在术语，向量强在换说法 |

---

## 架构

```
浏览器
  │  /api/*（同源，无 CORS）
  ▼
nginx（静态文件 + 反代）
  ├── /        → Vite 构建产物（~230KB）
  └── /api/    → server:3001
                    │
                    ├── Nest（控制器 + 领域纯函数）
                    │     ├── rag/chunk.ts     切块（代码块原子化）
                    │     ├── rag/lexical.ts   中文 bigram BM25
                    │     ├── rag/embed.ts     ONNX 推理（可选）
                    │     └── rag/retrieve.ts  双通道 RRF 融合
                    │
                    └── PostgreSQL 16（无扩展依赖）
                          Book → Document（章节树）→ Chunk（切片）
```

**为什么不需要 pgvector**：本规模（1 万切片以内）暴力余弦是毫秒级，且能省掉「装扩展 / 换镜像 / 编译 C 扩展」这一整条断网环境下最痛的路。上万切片后再评估，接口不用改。

---

## 快速开始（开发）

```bash
# 1. 起数据库
docker compose up -d postgres

# 2. 装依赖
bun install

# 3. 建表
bun run prisma:generate
cd apps/server && bunx prisma migrate dev

# 4. 导入书（每个 .md 一本）
bun run import:book --dir ./books

# 5. 起服务
bun run dev:server     # → http://127.0.0.1:3001
bun run dev:web        # → http://127.0.0.1:5173
```

---

## 快速开始（断网部署）

见 [`docs/部署手册.md`](docs/部署手册.md)。核心是三容器：

```bash
docker compose build     # 首次约 15~25 分钟
docker compose up -d
# 浏览器打开 http://<主机>:3000
```

---

## 关键设计

### 1. 切块：代码块原子化

**问题**：固定长度切块会把代码切断。实测在 25 篇技术文章上，`chunk=500/overlap=80` 时 **373 个块里有 175 个（46.9%）代码是残缺的**。

**做法**：扫描时把正文切成「原子段」——代码围栏（```）内的内容是**一个不可分割的原子段**，普通段落是另一个。然后按长度合并原子段，但代码段永不参与合并、永不从中间切开。

```text
然后按 800 字符合并原子段

  ┌─ text 段 ─┐┌─ code 段 ─┐┌─ text 段 ─┐
  │ 说明文字   ││ ```java   ││ 后续说明   │
  │            ││ class Foo ││            │
  └────────────┘└───────────┘└────────────┘
       ↓ 可合并        ↓ 永不合并、永不切断      ↓ 可合并
```

**实测效果**：

| 切块方式 | 总块数 | 围栏残缺 |
|---|---|---|
| 固定长度 500/80 | 373 | **175 (46.9%)** |
| 本实现（按标题 + 原子段） | 1152 | **0 (0%)** |

### 2. 检索：双通道 RRF

```text
query ──┬──→ 词法（BM25，中文 bigram）  → 排名列表 ─┐
        │                                            ├─→ RRF 融合 → topK
        └──→ 向量（余弦，需模型）        → 排名列表 ─┘
```

**为什么用 RRF 而不是分数加权**：BM25 分数无界（实测 0~20+），余弦是 [-1,1]。直接相加会让 BM25 单方面主导。RRF 只用名次：

```text
score(d) = Σ 1 / (60 + rank_i(d))
```

天生免疫量纲差异，也不用调权重。k=60 是原论文推荐值。

### 3. 词法通道：为什么不用 pg_trgm

**实测过，结论是不行**：

```sql
SELECT similarity('索引里到底存了哪些字段', '索引只存排序后的键与行指针');
-- 0.083
```

pg_trgm 按 3 字符切 gram。中文短句切不出足够 gram，长句两边集合几乎不重合，相似度塌到 0.08——默认阈值 0.3 全部过滤。

换 `to_tsvector` 也不行：没有中文分词器时整句算一个 token。

**所以自己写**：中文 bigram + BM25，纯 JS。1152 个切片全载入内存约 3MB，一次查询 **2~4ms**。

### 4. 标题加权（决定性调参）

**实测数据**（25 篇 / 1152 切片 / 9 条查询）：

| 配置 | 命中率 |
|---|---|
| 仅正文 bigram | 4/9 |
| **+ 标题加权（×3）** | **8/9** |
| + 目录页降权（×0.25） | 8/9（修正误判） |

书里「synchronized 到底锁什么」这种标题，本身就是对问题最精确的概括。只算正文等于把这个信号扔了。

### 5. 同章节限流

**问题**：一节动辄切出 5~10 块（代码块各自独立），BM25 分数几乎相同，会同时占满 topK。实测「背包问题贪心为什么错」的 top5 **全部来自同一节 1.1**。

**做法**：同一 `(book, section)` 最多进 2 条，溢出队列在主队列不足时才补。

### 6. 优雅降级

核心区别：

```text
文档向量  → 可以预计算，存进库           ✅ 离线可行
查询向量  → 必须运行时现算               ❌ 必须有模型在场
```

所以「预填充数据库就能离线用」只对一半。故 embedding 做成**能力探测 + 可选**：

| 部署形态 | 模型文件 | 检索通道 | 体积 |
|---|---|---|---|
| U 盘便携版 | 不带 | 仅词法 | 最小 |
| 完整版 | bge-small-zh（24MB）+ ORT（26MB） | 词法 + 向量 | +50MB |

**向量通道已实测跑通，且不需要网络、不需要 npm 包**——
直接调本地 `libonnxruntime.so`，用 `koffi` 做 FFI。详见 [`docs/本地推理.md`](docs/本地推理.md)。

`GET /api/health/capabilities` 会如实告知当前走哪条路。

---

## 断网环境的三个坑（都实测踩过）

### 坑 1：Prisma 7 的新 generator 输出 ESM

`provider = "prisma-client"` 生成的代码里有 `import.meta.url`，在 CJS 下直接 `exports is not defined`。用旧的 `prisma-client-js`。

### 坑 2：Nest 11 必须配 Express 5

配 Express 4 会报 `'app.router' is deprecated!`，服务起不来。

### 坑 3：alpine 是 musl，onnxruntime 是 glibc

断网环境只有 alpine 系基础镜像，但 `libonnxruntime.so` 是 glibc 编译的：

```text
$ docker run --rm -v ./native:/n node:22-alpine /n/libonnxruntime.so
Segmentation fault (core dumped)
```

解法：把 glibc 运行时打进镜像，用 glibc 的 loader 显式启动 node。

```bash
./native/build-glibc-runtime.sh glibc-runtime   # 118MB，从宿主机包缓存提取
docker build -f Dockerfile.server -t bok-server .
```

**已实测通过**：容器里 `embeddingReady: true`，hybrid 检索 32ms。详见 [`docs/Windows部署.md`](docs/Windows部署.md)。

### 坑 4：Vite 构建目标不能太旧

`build.target` 设成 `chrome87` 这类旧目标时，esbuild 要把解构降级但做不到，报 `Transforming destructuring ... is not supported yet`。设 `esnext`。

---

## 目录结构

```
apps/
  server/                   Nest（tsc → node）
    src/
      api/                  控制器（错误信封、探活）
      domain/
        rag/
          chunk.ts          切块（代码块原子化）★核心
          lexical.ts        中文 bigram BM25 ★核心
          embed.ts          ONNX 推理（可选）
          retrieve.ts       双通道 RRF + 限流 ★核心
          store.ts          书籍读写
        db/prisma.ts        连接池单例
        env.ts              环境变量唯一入口
    scripts/
      import-book.ts        批量导入
      smoke-chunk.ts        切块冒烟（17 项）
      smoke-retrieve.ts     检索冒烟（20 项）
  web/                      Vite + React（静态导出）
    src/
      App.tsx               单页界面
      lib/api.ts            API 客户端
packages/contracts/         全端共享契约（唯一契约源）
models/                     embedding 模型（不入 git）
deploy/nginx.conf           静态 + 反代
```

---

## 测试

```bash
# 切块器（纯函数，不连库）
cd apps/server && bun scripts/smoke-chunk.ts

# 检索（连库）
cd apps/server && bun scripts/smoke-retrieve.ts
```

两套都是「每条断言对应一次真实 bug 或调参决策」，不是覆盖率凑数。

---

## 已知边界

- **中文分词是 bigram**，不是真正的分词。对术语密集的技术书效果很好，对长句语义的理解不如真分词器。换 jieba/zhparser 需要多一个运行时或编译扩展，断网环境成本不划算。
- **同义词无能为力**：「互斥」搜不到「synchronized」。这是词法通道的天花板，需要向量通道补。
- **本地推理只测过 Linux x64**：Windows 需要对应的 `libonnxruntime.dll` 与重新编译的 `bok_embed.dll`（见 docs/本地推理.md 末尾）。
- **断网构建已验证**，但局限在「宿主机是 glibc 系（Arch/Debian/Ubuntu）」这个前提——`build-glibc-runtime.sh` 从宿主机取 glibc 库与 node 二进制。宿主机是 macOS 时不适用。
- **WordPiece 是自实现**：覆盖了 bge-small-zh 的实际需求（中文单字切 + 英文子词），但不是通用 BERT 分词器的完整实现（未处理 accent stripping、Unicode 归一化的全部边界）。
- **单机单进程**：索引在内存里，多实例会各持一份。当前规模不需要分布式。
