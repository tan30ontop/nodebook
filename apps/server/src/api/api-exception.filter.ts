import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  Logger,
} from '@nestjs/common';
import { ApiErrorCode } from '@bok/contracts';
import type { Response } from 'express';
import { AppError } from '../domain/errors';
import { errorBody, statusOf } from './errors';

/**
 * 全局异常过滤器。
 *
 * 目标：无论错误从哪一层抛出，响应体都保持 `{ code, message, time, details? }` 信封。
 *
 * 三类来源：
 *   1. `AppError`（领域层业务错误）→ 按自身 code 映射，或用它显式指定的 status
 *   2. `HttpException`（Nest 内置，如路由不存在）→ 归一成对应 ApiErrorCode
 *   3. 未知异常 → 记日志，对外只给 INTERNAL，不泄露内部原文
 */
@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger('ApiException');

  catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();

    if (exception instanceof AppError) {
      res
        .status(exception.status ?? statusOf(exception.code))
        .json(errorBody(exception.code, exception.message, exception.details));
      return;
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const payload = exception.getResponse();
      const raw =
        typeof payload === 'string' ? payload : (payload as { message?: unknown }).message;
      const message = Array.isArray(raw) ? raw.join('; ') : String(raw ?? exception.message);
      res.status(status).json(errorBody(httpStatusToCode(status), message));
      return;
    }

    const detail =
      exception instanceof Error ? (exception.stack ?? exception.message) : String(exception);
    this.logger.error(detail);
    res.status(500).json(errorBody(ApiErrorCode.INTERNAL, '服务器内部错误'));
  }
}

function httpStatusToCode(status: number): ApiErrorCode {
  switch (status) {
    case 400:
      return ApiErrorCode.VALIDATION;
    case 401:
      return ApiErrorCode.UNAUTHORIZED;
    case 403:
      return ApiErrorCode.FORBIDDEN;
    case 404:
      return ApiErrorCode.NOT_FOUND;
    case 409:
      return ApiErrorCode.CONFLICT;
    case 503:
      return ApiErrorCode.AI_UNAVAILABLE;
    default:
      return ApiErrorCode.INTERNAL;
  }
}
