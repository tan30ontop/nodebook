/**
 * API 信封契约。
 *
 * 成功响应**不加信封**：body 就是数据本体（`BookRow[]`、`RetrieveResponse`）。
 * 错误才有信封——统一 { code, message, time, details? }。
 */

import type { ApiErrorCode } from './enums';

/** 错误响应体 */
export interface ApiError {
  code: ApiErrorCode;
  message: string;
  /** ISO 时间戳 */
  time: string;
  details?: unknown;
}

/** 用户画像（极简，仅用于登录态展示） */
export interface UserProfile {
  id: string;
  username: string;
  role: 'user' | 'admin';
}

export interface LoginRequest {
  username: string;
  password: string;
}

export interface LoginResponse {
  user: UserProfile;
}

export interface ProfileResponse {
  user: UserProfile | null;
}
