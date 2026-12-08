import { Controller, Get, Post, Delete, Param, Query, Body, Res } from '@nestjs/common';
import type { Response } from 'express';
import {
  ApiErrorCode,
  BookCreateSchema,
  RetrieveQuerySchema,
  type BookCreateResult,
  type BookListResponse,
  type ChunkDetailResponse,
  type OutlineResponse,
  type RetrieveResponse,
} from '@bok/contracts';
import { BookError } from '../domain/errors';
import {
  deleteBook,
  getBook,
  getChunkDetail,
  getOutline,
  importBook,
  listBooks,
} from '../domain/rag/store';
import { retrieve } from '../domain/rag/retrieve';

/** 书列表 */
@Controller('api/books')
export class BooksController {
  @Get()
  async list(): Promise<BookListResponse> {
    return { books: await listBooks() };
  }

  @Get(':slug')
  async detail(@Param('slug') slug: string) {
    return getBook(slug);
  }

  /** 目录树 */
  @Get(':slug/outline')
  async outline(@Param('slug') slug: string): Promise<OutlineResponse> {
    return getOutline(slug);
  }

  /** 章节详情（引用展开） */
  @Get(':slug/chunks/:code')
  async chunkDetail(
    @Param('slug') slug: string,
    @Param('code') code: string,
  ): Promise<ChunkDetailResponse> {
    return getChunkDetail(slug, code);
  }
}

/**
 * 检索。
 *
 * 无鉴权：书的内容不是敏感数据，且断网单机场景加登录只会挡住使用者自己。
 * 若将来要公开部署，在 nginx 层加 basic auth 比在应用里加会话更省事。
 */
@Controller('api/search')
export class SearchController {
  /**
   * 检索。
   *
   * `?book=<slug>` 限定只搜这一本；不传 = 全库。
   */
  @Get()
  async search(
    @Query('q') q: string | undefined,
    @Query('book') bookRaw: string | undefined,
    @Query('kind') kindRaw: string | undefined,
    @Query('codePrefix') prefixRaw: string | undefined,
    @Query('topK') topKRaw: string | undefined,
  ): Promise<RetrieveResponse> {
    const parsed = RetrieveQuerySchema.safeParse({
      q,
      bookSlug: bookRaw || undefined,
      kind: kindRaw || undefined,
      codePrefix: prefixRaw || undefined,
      topK: topKRaw ?? 8,
    });

    if (!parsed.success) {
      throw new BookError(
        ApiErrorCode.VALIDATION,
        '检索参数不合法',
        parsed.error.issues,
      );
    }

    const { q: query, bookSlug, kind, codePrefix, topK } = parsed.data;
    return retrieve(
      query,
      { bookSlug, kind, codePrefix },
      topK,
    );
  }
}

/** 导入 / 删除（管理用；断网单机场景可不加鉴权） */
@Controller('api/admin/books')
export class AdminBooksController {
  @Post()
  async create(
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ): Promise<BookCreateResult> {
    const parsed = BookCreateSchema.safeParse(body);
    if (!parsed.success) {
      throw new BookError(ApiErrorCode.VALIDATION, '导入参数不合法', parsed.error.issues);
    }
    const result = await importBook(parsed.data);
    res.status(201);
    return result;
  }

  @Delete(':slug')
  async remove(@Param('slug') slug: string) {
    return deleteBook(slug);
  }
}
