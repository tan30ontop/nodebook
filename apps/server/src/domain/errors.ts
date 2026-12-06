import { ApiErrorCode } from '@bok/contracts';

/** 领域错误：携带 ApiErrorCode，由控制器层翻译成 HTTP 响应（store 不碰 HTTP） */
export class AppError extends Error {
  constructor(
    public readonly code: ApiErrorCode,
    message: string,
    public readonly details?: unknown,
    /** 只有语义与 ApiErrorCode 默认映射不一致时才显式给（如 502） */
    public readonly status?: number,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export class BookError extends AppError {
  constructor(code: ApiErrorCode, message: string, details?: unknown) {
    super(code, message, details);
    this.name = 'BookError';
  }
}
