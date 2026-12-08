/**
 * API 客户端。
 *
 * 所有请求走相对路径 `/api/*`——dev 由 Vite proxy 转 3001，生产由 nginx 转。
 * 于是前端代码不需要知道后端地址，也就不需要环境变量。
 */

import type {
  BookListResponse,
  BookRow,
  ChunkDetailResponse,
  HealthResponse,
  OutlineResponse,
  RetrieveResponse,
} from '@bok/contracts';

/** 后端错误信封 */
export interface ApiErr {
  code: string;
  message: string;
  time: string;
  details?: unknown;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: ApiErr,
  ) {
    super(body.message);
    this.name = 'ApiError';
  }
}

async function get<T>(path: string): Promise<T> {
  const res = await fetch(path, { headers: { accept: 'application/json' } });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) {
    throw new ApiError(res.status, data ?? { code: 'INTERNAL', message: `HTTP ${res.status}`, time: '' });
  }
  return data as T;
}

export const api = {
  health: () => get<HealthResponse>('/api/health'),

  books: () => get<BookListResponse>('/api/books'),

  book: (slug: string) => get<BookRow>(`/api/books/${encodeURIComponent(slug)}`),

  outline: (slug: string) =>
    get<OutlineResponse>(`/api/books/${encodeURIComponent(slug)}/outline`),

  chunkDetail: (slug: string, code: string) =>
    get<ChunkDetailResponse>(
      `/api/books/${encodeURIComponent(slug)}/chunks/${encodeURIComponent(code)}`,
    ),

  search: (params: {
    q: string;
    /** 书目 slug；不传 = 全库 */
    bookSlug?: string;
    kind?: 'text' | 'code' | 'table';
    codePrefix?: string;
    topK?: number;
  }) => {
    const sp = new URLSearchParams();
    sp.set('q', params.q);
    if (params.bookSlug) sp.set('book', params.bookSlug);
    if (params.kind) sp.set('kind', params.kind);
    if (params.codePrefix) sp.set('codePrefix', params.codePrefix);
    // 契约里的 RetrieveQuerySchema 用 coerce.number，这里直接给数字
    if (params.topK) sp.set('topK', String(params.topK));
    return get<RetrieveResponse>(`/api/search?${sp.toString()}`);
  },

  capabilities: () =>
    get<{
      embedding: { available: true; dim: number } | { available: false; reason: string };
      lexical: { available: boolean; indexedChunks: number };
      recommendedMode: 'hybrid' | 'lexical';
    }>('/api/health/capabilities'),
};
