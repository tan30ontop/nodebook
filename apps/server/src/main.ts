import 'reflect-metadata';
import path from 'node:path';
import fs from 'node:fs';
import express from 'express';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { env } from './domain/env';
import { warmup } from './domain/rag/embed';
import { rebuildLexicalIndex } from './domain/rag/retrieve';
import { usingPGlite, pgliteDataDir } from './domain/db/prisma';

/**
 * 服务入口。
 *
 * ## 关于运行时（修正一条早先的错误判断）
 *
 * 曾经这里写着「必须用 Node 跑，不能用 Bun」。**这个结论是错的**，
 * 实测 `bun dist/main.js` 能正常启动 Nest 并通过全部路由。
 *
 * 原因：`emitDecoratorMetadata` 是**编译期**选项，`nest build`（tsc）
 * 已经把 `design:paramtypes` 写进 `dist/` 的 JS 里了。
 * 运行时只需要能读 `Reflect.metadata`，Bun 与 Node 都行。
 *
 * 当时误判的原因是直接拿 TS 源码在 Bun 下跑——那才需要 Bun 自己实现装饰器元数据。
 *
 * 于是 `bun build --compile` 成为可行方案（见 scripts/build-exe.ts）。
 *
 * ## 静态文件
 *
 * 单文件可执行版要把前端一起 serve，否则用户还得另开一个 web 服务。
 * 两种来源：
 *   1. 源码运行        → apps/web/dist/
 *   2. 单文件可执行     → 嵌在 exe 里的资源（Bun.embeddedFiles）
 */
async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: ['error', 'warn', 'log'],
  });

  // 导入整本书时正文可能很长（一本 500 页的书约 500KB）
  app.useBodyParser('json', { limit: '20mb' });

  // 探活与 API 都走 nginx 同源反代，不开 CORS。
  // dev 模式下前端跑在不同的端口，需要放行——生产用 nginx 同源，这里不生效。
  if (process.env.NODE_ENV !== 'production') {
    app.enableCors({ origin: true, credentials: true });
  }

  // ---- 静态文件：前端 ----
  //
  // 必须在 Nest 的路由注册之后、listen 之前挂，且排除 /api 前缀，
  // 否则 API 请求会被这里的 catch-all 先吃掉。
  //
  // ## 为什么手写 readFileSync 而不用 express.static
  //
  // 单文件可执行版里，前端文件在 `/$bunfs/root/dist/`（Bun 的虚拟文件系统）。
  // 实测：`fs.readdirSync` / `fs.readFileSync` 读写正常，
  // 但 `express.static` 与 `res.sendFile` 都会 404 ——
  // 它们内部走 `send` 包，对虚拟路径的 stat 判断失败。
  //
  // 所以这里自己读文件、自己判 MIME。代码多十几行，
  // 但换掉了「换个运行形态就静态服务失灵」这种隐性故障。
  const webRoot = findWebRoot();
  if (webRoot) {
    const http = app.getHttpAdapter().getInstance() as express.Express;

    http.get(/^\/(?!api\/).*/, (req, res) => {
      const rel = req.path === '/' ? '/index.html' : req.path;
      const file = path.join(webRoot, rel);

      try {
        const buf = fs.readFileSync(file);
        res.type(mimeOf(file)).send(buf);
      } catch {
        // SPA fallback：找不到的路径一律返回 index.html，
        // 让前端路由自己处理。现在只有一个页面，但这样以后加路由不用改服务端。
        try {
          res.type('text/html').send(fs.readFileSync(path.join(webRoot, 'index.html')));
        } catch {
          res.status(404).send('前端产物缺失');
        }
      }
    });

    console.log(`[server] 静态文件：${webRoot}`);
  } else {
    // 诊断：把探测过的路径与实际 __dirname 打出来，
    // 否则「未找到前端产物」这条日志对排查毫无帮助
    console.log('[server] 未找到前端产物，仅提供 API');
    console.log(`[server]   __dirname = ${__dirname}`);
    console.log(`[server]   cwd       = ${process.cwd()}`);
    const B = globalThis as unknown as { Bun?: { embeddedFiles?: Array<{ name: string }> } };
    const names = (B.Bun?.embeddedFiles ?? []).map((f) => f.name);
    console.log(`[server]   嵌入文件 ${names.length} 个：${names.slice(0, 4).join(', ')}`);
  }

  // 启动预热（并行，都不阻断监听）：
  //   - 词法索引必须建，否则首次检索会卡
  //   - embedding 是可选能力，warmup 内部吞掉失败
  void Promise.all([
    rebuildLexicalIndex()
      .then((n) => console.log(`[server] 词法索引就绪：${n} 切片`))
      .catch((e) => console.error('[server] 词法索引构建失败', e)),
    warmup().then(() => console.log('[server] embedding 预热完成')),
  ]);

  await app.listen(env.port, '0.0.0.0');
  console.log(`[server] listening on ${env.port}`);

  if (usingPGlite) {
    // 用实际解析出的目录，不是环境变量——双击 exe 时环境变量是空的，
    // 目录是 automatic 探测出来的（cwd/data 或 exe 旁/data）
    console.log(`[server] 数据库：PGlite（${pgliteDataDir ?? '?'}）`);
  } else {
    console.log(`[server] 数据库：PostgreSQL（${env.databaseUrl.replace(/:[^:@]*@/, ':***@')}）`);
  }

  // 单文件可执行版：自动开浏览器
  if (process.env.BOK_OPEN_BROWSER === '1') {
    openBrowser(`http://127.0.0.1:${env.port}`);
  }
}

/**
 * 找前端产物目录。
 *
 * ## 两种运行形态，路径完全不同
 *
 *   1. 源码运行    磁盘路径，如 apps/server/dist → 上溯到 apps/web/dist
 *   2. 单文件可执行 Bun 虚拟文件系统 `/$bunfs/root/dist/`
 *
 * ## 踩过的坑：__dirname 在单文件里不能用
 *
 * 实测 `bun build --compile` 产出的可执行文件里，
 * `__dirname` 保留的是**编译时**的源码路径
 * （`/home/admin/.../apps/server/dist`），不是运行时的虚拟路径。
 * 所以按 __dirname 拼 `dist/index.html` 必然找不到。
 *
 * 判据要用 `Bun.embeddedFiles`——只有单文件形态才有这个数组，
 * 且它的元素 name 就是 `--asset` 时的相对路径（如 `dist/index.html`）。
 *
 * ## 为什么写死 `/$bunfs/root` 而不是从 embeddedFiles 推导
 *
 * 元素的 `.path` 属性在实测中不可用（undefined）。
 * 而 `/$bunfs/root` 是 Bun 文档化的虚拟根，实测 `readdirSync` 与
 * `readFileSync` 都能正常读。故用它作为基准，再按 name 里的
 * `dist/` 前缀定位——`--asset ../../apps/web/dist` 会保留 `dist` 这一层。
 */
function findWebRoot(): string | null {
  // ---- 形态 1：单文件可执行 ----
  const bunGlobal = globalThis as unknown as {
    Bun?: { embeddedFiles?: Array<{ name: string }> };
  };
  const embedded = bunGlobal.Bun?.embeddedFiles;
  if (embedded && embedded.length > 0) {
    const hasIndex = embedded.some((f) => f.name === 'dist/index.html' || f.name.endsWith('/index.html'));
    if (hasIndex) {
      /*
       * 虚拟根**不能用写死的字符串**。
       *
       * Bun 单文件的虚拟根各平台不同：
       *   Linux    /$bunfs/root
       *   Windows  B:/~BUN/root
       *
       * 第一版写死 /$bunfs/root，Linux 正常，Windows 上拼出的路径
       * 被当成相对盘符路径，结果「未找到前端产物」→ 根路径 404。
       *
       * 可靠来源是 Bun.main —— 它返回可执行文件自身的虚拟路径
       * （实测 Linux 下是 /$bunfs/root/<exe名>），取 dirname 即虚拟根。
       * 之所以不用 import.meta.dir：tsconfig 是 commonjs，编译不过。
       */
      const base = virtualRoot();
      if (base) {
        const root = base + (embedded.some((f) => f.name === 'dist/index.html') ? '/dist' : '');
        try {
          if (fs.existsSync(path.join(root, 'index.html'))) return root;
        } catch {
          // 落到磁盘探测
        }
      }
    }
  }

  // ---- 形态 2：源码运行 ----
  const candidates = [
    path.join(__dirname, 'dist'), // 若 dist 里带了一份拷贝
    path.join(process.cwd(), 'apps/web/dist'),
    path.join(__dirname, '..', '..', '..', 'web', 'dist'),
    path.join(process.cwd(), 'web'),
  ];

  for (const p of candidates) {
    try {
      if (fs.existsSync(path.join(p, 'index.html'))) return p;
    } catch {
      // 继续试
    }
  }
  return null;
}

/**
 * 单文件可执行的虚拟根目录。
 *
 * Bun.main 返回可执行文件自身的虚拟路径：
 *   Linux    /$bunfs/root/bok-server-linux-x64
 *   Windows  B:/~BUN/root/bok-server-win-x64.exe
 *
 * 取 dirname 就是虚拟根。不是单文件形态时返回空串。
 */
function virtualRoot(): string {
  const B = globalThis as unknown as { Bun?: { main?: string; embeddedFiles?: unknown[] } };
  if (!Array.isArray(B.Bun?.embeddedFiles) || (B.Bun!.embeddedFiles?.length ?? 0) === 0) {
    return '';
  }
  const main = B.Bun?.main;
  if (!main) return '';
  // 两种情况都用 / 分隔（Windows 的虚拟路径也是正斜杠）
  const i = main.lastIndexOf('/');
  return i > 0 ? main.slice(0, i) : '';
}

/** 按扩展名给 Content-Type。只列前端产物里会出现的类型。 */
function mimeOf(file: string): string {
  const ext = file.slice(file.lastIndexOf('.') + 1).toLowerCase();
  switch (ext) {
    case 'html': return 'text/html; charset=utf-8';
    case 'js':
    case 'mjs': return 'text/javascript; charset=utf-8';
    case 'css': return 'text/css; charset=utf-8';
    case 'json': return 'application/json; charset=utf-8';
    case 'svg': return 'image/svg+xml';
    case 'png': return 'image/png';
    case 'jpg':
    case 'jpeg': return 'image/jpeg';
    case 'webp': return 'image/webp';
    case 'ico': return 'image/x-icon';
    case 'woff2': return 'font/woff2';
    case 'woff': return 'font/woff';
    case 'txt': return 'text/plain; charset=utf-8';
    default: return 'application/octet-stream';
  }
}

/** 跨平台打开浏览器。失败不报错——用户手动打开也行。 */
function openBrowser(url: string): void {
  const { spawn } = require('node:child_process') as typeof import('node:child_process');
  const cmd =
    process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]]
    : ['xdg-open', [url]];

  try {
    spawn(cmd[0] as string, cmd[1] as string[], { detached: true, stdio: 'ignore' }).unref();
  } catch {
    console.log(`[server] 请手动打开 ${url}`);
  }
}

void bootstrap();
