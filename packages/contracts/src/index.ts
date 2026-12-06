/**
 * @bok/contracts — 全端共享契约（唯一契约源）
 *
 * 纯类型 + 枚举 + zod schema，零运行时依赖（zod 除外）。
 * 前端 / 后端 / 脚本一律从本包导入；字段变更先改本包，再动各端。
 */

export * from './api';
export * from './book';
export * from './chat';
export * from './enums';
