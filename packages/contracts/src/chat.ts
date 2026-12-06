/**
 * 对话契约（可选层）。
 *
 * 本项目的核心是「检索出书里的片段」；生成答案是增强项。
 * 断网 Windows + U 盘场景下常见形态是**不接 LLM**，只返回片段——
 * 故这些类型全部是可选的，前端在 `mode=lexical/vector` 且无 answer 时
 * 直接渲染片段列表即可。
 */

import { z } from 'zod';

/** 会话意图（未接 LLM 时恒为 null） */
export type ChatIntent = '找概念' | '找代码' | '找用法' | '闲聊' | null;

/** 一条回答里的引用 */
export interface Citation {
  /** 章节编号 */
  code: string;
  bookSlug: string;
  /** 被引用的片段序号（前端据此展开原文） */
  chunkIndex: number;
}

/** 对话消息 */
export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  citations: Citation[];
  createdAt: string;
}

/** 提问请求（POST /api/chat） */
export interface ChatRequest {
  question: string;
  bookSlug?: string;
  /** 只检索不做生成（断网无 LLM 时的默认） */
  retrieveOnly?: boolean;
}

/** 提问响应（非流式，V1 用这个；流式留 V2） */
export interface ChatResponse {
  /** 检索摘要 */
  retrieval: {
    mode: 'hybrid' | 'vector' | 'lexical';
    tookMs: number;
    hits: number;
  };
  /** 生成答案；无 LLM 或 retrieveOnly 时为 null */
  answer: string | null;
  citations: Citation[];
  /** 命中的片段（前端直接渲染，无需再请求） */
  chunks: Array<{
    code: string;
    bookSlug: string;
    path: string[];
    kind: 'text' | 'code' | 'table';
    content: string;
    score: number;
  }>;
  /** 生成不可用的原因（answer=null 时给出） */
  degradedReason?: 'llm_unavailable' | 'retrieve_only';
}

export const ChatRequestSchema = z.object({
  question: z.string().min(1, '问题不能为空').max(2000, '问题过长'),
  bookSlug: z.string().optional(),
  retrieveOnly: z.boolean().optional(),
});
