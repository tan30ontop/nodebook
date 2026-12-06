import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { ApiExceptionFilter } from './api/api-exception.filter';
import { BooksController, SearchController, AdminBooksController } from './api/books.controller';
import { HealthController, CapabilitiesController } from './api/health.controller';

/**
 * 应用装配。
 *
 * **没有 service provider**：领域层是模块级导出的纯函数。
 * 这既绕开了 Bun 不支持 `emitDecoratorMetadata` 的坑（构造函数注入需要它），
 * 也让领域层保持零框架依赖——脚本与单测直接 import 同一批函数。
 */
@Module({
  controllers: [
    BooksController,
    SearchController,
    AdminBooksController,
    HealthController,
    CapabilitiesController,
  ],
  providers: [{ provide: APP_FILTER, useClass: ApiExceptionFilter }],
})
export class AppModule {}
