import { ApiErrorCode } from '@bok/contracts';
import type { ApiError } from '@bok/contracts';
import { STATUS_OF } from '@bok/contracts';

/** 构造错误响应体。成功响应不加信封，只有错误才有 */
export function errorBody(code: ApiErrorCode, message: string, details?: unknown): ApiError {
  return {
    code,
    message,
    time: new Date().toISOString(),
    ...(details !== undefined ? { details } : {}),
  };
}

/** code ← status 的映射（HTTP status 反推业务码） */
export function statusOf(code: ApiErrorCode): number {
  return STATUS_OF[code];
}
