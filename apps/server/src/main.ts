import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { env } from './domain/env';
import { warmup } from './domain/rag/embed';
import { rebuildLexicalIndex } from './domain/rag/retrieve';

/**
 * 服务入口。
 *
 * **必须用 Node 跑，不能用 Bun。**
 * Bun 不实现 `emitDecoratorMetadata`（实测 `Reflect.getMetadata('design:paramtypes')`
 * 为 undefined），且标准装饰器语义与 Nest 依赖的 legacy decorator 冲突——Nest 11 在
 * Bun 下会在 `request-mapping.decorator` 处抛 `descriptor.value` 未定义。
 * 所以构建走 `nest build`（tsc），运行走 `node dist/main.js`；Bun 只用于包管理与脚本。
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
}

void bootstrap();
