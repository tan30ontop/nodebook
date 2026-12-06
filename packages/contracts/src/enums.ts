/**
 * 统一错误码（ApiError.code）。前端按 code 分支处理，
 * 与 HTTP status 双保险：status 镜像常规语义，code 承载业务语义。
 */
export enum ApiErrorCode {
  VALIDATION = 'VALIDATION',
  UNAUTHORIZED = 'UNAUTHORIZED',
  FORBIDDEN = 'FORBIDDEN',
  NOT_FOUND = 'NOT_FOUND',
  CONFLICT = 'CONFLICT',
  AI_UNAVAILABLE = 'AI_UNAVAILABLE',
  INTERNAL = 'INTERNAL',
}

/** status ← code 的默认映射（store 层不碰 HTTP，由 route 层翻译） */
export const STATUS_OF: Record<ApiErrorCode, number> = {
  [ApiErrorCode.VALIDATION]: 400,
  [ApiErrorCode.UNAUTHORIZED]: 401,
  [ApiErrorCode.FORBIDDEN]: 403,
  [ApiErrorCode.NOT_FOUND]: 404,
  [ApiErrorCode.CONFLICT]: 409,
  [ApiErrorCode.AI_UNAVAILABLE]: 503,
  [ApiErrorCode.INTERNAL]: 500,
};
