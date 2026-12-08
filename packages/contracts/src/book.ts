/**
 * 知识之书契约（Book / Document / Chunk）
 *
 * 与 zhilu-weima 的差异（这是本项目的核心设计改动）：
 *
 *   zhilu                         本 项目
 *   layer: F / S / P              Book → Document（章节树）→ Chunk
 *   S 层不 embed（证据层）         全部 embed，没有「证据层」概念
 *   业务加权（本专业/意图）        不需要，书的检索只要「找得到」
 *   无代码概念                      ChunkKind = text | code | table
 *
 * 为什么需要 ChunkKind：
 *   技术书 60% 的字面量是代码（实测 blog/articles：91,724 / 150,897 字符）。
 *   代码块被固定长度切断后，向量是噪音——实测 chunk=500 时有 46.9% 的块代码是断的。
 *   故切块必须「代码块原子化」，且入库时打上 kind 标记，
 *   前端可据此决定是渲染成代码块还是正文，检索可据 kind 做加权/过滤。
 */

import { z } from 'zod';

/** 切片类型。技术书里这三类的读取方式完全不同，必须分开 */
export type ChunkKind = 'text' | 'code' | 'table';

/**
 * 一本书。
 *
 * `slug` 是稳定标识（URL / 命令行参数 / 目录名都用它），
 * `title` 是展示名（可含书名号、副标题）。
 */
export interface BookRow {
  id: string;
  /** 稳定标识，小写短横线：`effective-java` */
  slug: string;
  title: string;
  author?: string | null;
  /** 版次，如 "3rd" / "第2版" */
  edition?: string | null;
  isbn?: string | null;
  /** 出版社 */
  publisher?: string | null;
  /** 全书字数（字符数，导入时统计） */
  totalChars: number;
  /** 章节数 */
  documentCount: number;
  /** 切片数 */
  chunkCount: number;
  /** 已生成向量的切片数 */
  embeddedCount: number;
  createdAt: string;
}

/** 文档类型：章 / 节 / 附录 */
export type DocKind = 'chapter' | 'section' | 'appendix';

/**
 * 一个章节节点 = 引用锚点。
 *
 * `code` 形如 `3.2` / `A.1`，即书里印的编号；前端引用显示成 `[3.2]`。
 * 无编号的节点（如「前言」）由导入器分配 `0.1` 这类占位号。
 *
 * `path` 是从根到本节点的标题链（`["第3章 类与接口", "3.2 复合优先于继承"]`），
 * 检索结果靠它给用户定位——只给「3.2」用户不知道在讲什么。
 */
export interface DocumentRow {
  id: string;
  bookId: string;
  /** 书内编号，如 `3.2`；同一本书内唯一 */
  code: string;
  kind: DocKind;
  /** 本节标题（不含编号），如 `复合优先于继承` */
  title: string;
  /** 标题链，根到本节点 */
  path: string[];
  /** 标题层级：1=章、2=节、3=小节，与 markdown `#` 深度对应 */
  depth: number;
  /** 正文起始字符在全书中的偏移（用于「跳到原文」定位） */
  charOffset: number;
  chunkCount: number;
  embeddedCount: number;
  createdAt: string;
}

/** 一条命中切片。`code` 是对外引用锚点 */
export interface RetrievedChunk {
  /** 章节编号，如 `3.2` */
  code: string;
  /** 书 slug，多书检索时用于区分来源 */
  bookSlug: string;
  bookTitle: string;
  /** 标题链，前端渲染面包屑 */
  path: string[];
  /** 本节标题 */
  title: string;
  kind: ChunkKind;
  content: string;
  /** 余弦相似度，[-1, 1] */
  score: number;
  /** 命中关键词（仅词法通道有值），供前端高亮 */
  highlights?: string[];
  /** 代码块的语言标记（kind=code 时有值；其余为 null）。
   *  刻意不做成可选：数据总有一个确定值，可选会让下游每处都要处理 undefined */
  lang: string | null;
}

/** 检索过滤（硬过滤，不参与打分） */
export interface RetrieveFilters {
  /**
   * 限定书目（slug）；不传 = 全库。
   *
   * 刻意做成单值而非数组：搜索界面是「选一本书 → 搜这本书」，
   * 不做跨书混合检索。理由——
   *
   * 实测过跨书检索的偏差：25 本书共用索引时，查「索引」的 top15 里
   * 80% 来自同一本（那本 123 个切片，最小的只有 3 个，差 41 倍）。
   * 加书级配额能缓解，但那是「猜用户想看哪本」；
   * 让用户自己选，比任何启发式都准。
   *
   * 单值还带来一个实际好处：检索池小一个数量级，延迟更稳。
   */
  bookSlug?: string;
  /** 限定切片类型；不传 = 全部 */
  kind?: ChunkKind;
  /** 限定章节编号前缀，如 `3` 只查第 3 章 */
  codePrefix?: string;
}

/** 检索结果信封 */
export interface RetrieveResponse {
  query: string;
  /** 实际使用的检索模式：`hybrid` 向量+词法、`vector` 仅向量、`lexical` 仅词法 */
  mode: 'hybrid' | 'vector' | 'lexical';
  tookMs: number;
  hits: RetrievedChunk[];
}

/** 书列表（GET /api/books） */
export interface BookListResponse {
  books: BookRow[];
}

/** 章节树（GET /api/books/:slug/outline） */
export interface OutlineNode {
  code: string;
  title: string;
  kind: DocKind;
  depth: number;
  children: OutlineNode[];
}

export interface OutlineResponse {
  book: BookRow;
  outline: OutlineNode[];
}

/** 片段详情（GET /api/chunks/:bookSlug/:code）——引用展开用 */
export interface ChunkDetailResponse {
  document: DocumentRow;
  chunks: Array<{
    id: string;
    kind: ChunkKind;
    content: string;
    lang?: string | null;
    ordinal: number;
  }>;
}

/** 健康检查（GET /api/health）——只探库，不探模型 */
export interface HealthResponse {
  status: 'ok' | 'degraded';
  db: { reachable: boolean; books?: number; documents?: number; chunks?: number };
  uptimeSec: number;
  ms: number;
  /** embedding 模型是否就绪（预热过或首次调用成功） */
  embeddingReady?: boolean;
}

/** 导入一本书的请求（POST /api/admin/books） */
export interface BookCreateInput {
  slug: string;
  title: string;
  author?: string;
  edition?: string;
  isbn?: string;
  publisher?: string;
  /** 全书 markdown 原文 */
  content: string;
}

/** 导入结果 */
export interface BookCreateResult {
  bookId: string;
  slug: string;
  documents: number;
  chunks: number;
  embedded: number;
  /** 切块警告（如某代码块未闭合），不阻断导入但要让人知道 */
  warnings: string[];
}

/** slug 合法性：小写字母数字与短横线 */
export const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** 章节编号：`3` / `3.2` / `A.1` / `0.1` */
export const CODE_RE = /^[A-Z0-9]+(?:\.\d+)*$/;

/** 导入请求校验 */
export const BookCreateSchema = z.object({
  slug: z.string().regex(SLUG_RE, 'slug 只能是小写字母数字与短横线'),
  title: z.string().min(1, 'title 不能为空'),
  author: z.string().optional(),
  edition: z.string().optional(),
  isbn: z.string().optional(),
  publisher: z.string().optional(),
  content: z.string().min(1, 'content 不能为空'),
});

/** 检索请求校验 */
export const RetrieveQuerySchema = z.object({
  q: z.string().min(1, '查询不能为空'),
  /** 书目 slug；不传 = 全库 */
  bookSlug: z.string().regex(SLUG_RE, 'book 只能是小写字母数字与短横线').optional(),
  kind: z.enum(['text', 'code', 'table']).optional(),
  codePrefix: z.string().regex(CODE_RE).optional(),
  topK: z.coerce.number().int().min(1).max(50).default(8),
});
