/**
 * 书籍与章节的读写。
 *
 * 写入顺序刻意是「先切片 → 先校验 → 再嵌入 → 最后落库」：
 * embedding 在库外完成，失败时不留下半条脏数据（部分切片入库、正文无向量）。
 * 落库用单事务，Book 与 Document/Chunk 同生共死。
 */

import { ApiErrorCode } from '@bok/contracts';
import type {
  BookCreateInput,
  BookCreateResult,
  BookRow,
  ChunkDetailResponse,
  ChunkKind,
  DocumentRow,
  OutlineNode,
  OutlineResponse,
} from '@bok/contracts';
import { prisma } from '../db/prisma';
import { BookError } from '../errors';
import { splitBook, validateSections } from './chunk';
import { embed, EMBEDDING_DIM, probe } from './embed';
import { rebuildLexicalIndex } from './retrieve';

/** 单次 embed 的批大小：长正文一次全推会推高内存峰值 */
const BATCH_SIZE = 16;

function requireText(value: string | undefined, field: string): string {
  const v = value?.trim() ?? '';
  if (!v) throw new BookError(ApiErrorCode.VALIDATION, `${field} 不能为空`);
  return v;
}

/** 书行映射（含统计计数） */
function toBookRow(b: {
  id: string;
  slug: string;
  title: string;
  author: string | null;
  edition: string | null;
  isbn: string | null;
  publisher: string | null;
  totalChars: number;
  createdAt: Date;
  _count?: { documents: number };
  documents?: Array<{ _count: { chunks: number } }>;
}): BookRow {
  const chunkCount = b.documents?.reduce((n, d) => n + d._count.chunks, 0) ?? 0;
  return {
    id: b.id,
    slug: b.slug,
    title: b.title,
    author: b.author,
    edition: b.edition,
    isbn: b.isbn,
    publisher: b.publisher,
    totalChars: b.totalChars,
    documentCount: b._count?.documents ?? 0,
    chunkCount,
    // 向量计数需要单独查（Prisma 的 isEmpty 过滤不能进 _count 的 select）
    embeddedCount: 0,
    createdAt: b.createdAt.toISOString(),
  };
}

/** 书列表（含章节/切片计数） */
export async function listBooks(): Promise<BookRow[]> {
  const books = await prisma.book.findMany({
    orderBy: { createdAt: 'asc' },
    include: {
      _count: { select: { documents: true } },
      documents: { select: { _count: { select: { chunks: true } } } },
    },
  });

  // 已嵌入计数：单独聚合一次，避免 N+1
  const embedded = await prisma.$queryRaw<Array<{ bookId: string; n: bigint }>>`
    SELECT d."bookId", count(*) AS n
    FROM "Chunk" c JOIN "Document" d ON d.id = c."documentId"
    WHERE array_length(c.embedding, 1) IS NOT NULL
    GROUP BY d."bookId"
  `;
  const embMap = new Map(embedded.map((e) => [e.bookId, Number(e.n)]));

  return books.map((b) => ({ ...toBookRow(b), embeddedCount: embMap.get(b.id) ?? 0 }));
}

/** 单本书详情 */
export async function getBook(slug: string): Promise<BookRow> {
  const b = await prisma.book.findUnique({
    where: { slug },
    include: {
      _count: { select: { documents: true } },
      documents: { select: { _count: { select: { chunks: true } } } },
    },
  });
  if (!b) throw new BookError(ApiErrorCode.NOT_FOUND, `书不存在：${slug}`);
  return toBookRow(b);
}

/** 章节树（前端目录导航用） */
export async function getOutline(slug: string): Promise<OutlineResponse> {
  const book = await prisma.book.findUnique({
    where: { slug },
    include: { _count: { select: { documents: true } } },
  });
  if (!book) throw new BookError(ApiErrorCode.NOT_FOUND, `书不存在：${slug}`);

  const docs = await prisma.document.findMany({
    where: { bookId: book.id },
    orderBy: [{ depth: 'asc' }, { charOffset: 'asc' }],
    select: { code: true, title: true, kind: true, depth: true },
  });

  // 按 depth 与出现顺序构建树：栈式插入
  const roots: OutlineNode[] = [];
  const stack: OutlineNode[] = [];
  for (const d of docs) {
    const node: OutlineNode = {
      code: d.code,
      title: d.title,
      kind: d.kind as OutlineNode['kind'],
      depth: d.depth,
      children: [],
    };
    while (stack.length > 0 && stack[stack.length - 1].depth >= d.depth) stack.pop();
    if (stack.length === 0) roots.push(node);
    else stack[stack.length - 1].children.push(node);
    stack.push(node);
  }

  const chunkCount = await prisma.chunk.count({
    where: { document: { bookId: book.id } },
  });
  const embeddedCount = await prisma.chunk.count({
    where: { document: { bookId: book.id }, embedding: { isEmpty: false } },
  });

  return {
    book: {
      ...toBookRow(book),
      chunkCount,
      embeddedCount,
    },
    outline: roots,
  };
}

/** 片段详情（引用展开用） */
export async function getChunkDetail(
  slug: string,
  code: string,
): Promise<ChunkDetailResponse> {
  const doc = await prisma.document.findFirst({
    where: { code, book: { slug } },
    include: {
      book: true,
      chunks: { orderBy: { ordinal: 'asc' } },
    },
  });
  if (!doc) {
    throw new BookError(ApiErrorCode.NOT_FOUND, `章节不存在：${slug}/${code}`);
  }

  const embeddedCount = doc.chunks.filter((c) => c.embedding.length > 0).length;

  const document: DocumentRow = {
    id: doc.id,
    bookId: doc.bookId,
    code: doc.code,
    kind: doc.kind as DocumentRow['kind'],
    title: doc.title,
    path: doc.path,
    depth: doc.depth,
    charOffset: doc.charOffset,
    chunkCount: doc.chunks.length,
    embeddedCount,
    createdAt: doc.createdAt.toISOString(),
  };

  return {
    document,
    chunks: doc.chunks.map((c) => ({
      id: c.id,
      kind: c.kind as ChunkKind,
      content: c.content,
      lang: c.lang,
      ordinal: c.ordinal,
    })),
  };
}

/**
 * 导入一本书。
 *
 * 同 slug 重导 = 替换（先删旧书，级联删章节与切片）。
 * 理由：书的章节结构会随版本变化，增量合并的逻辑远比整体替换复杂且易错。
 */
export async function importBook(input: BookCreateInput): Promise<BookCreateResult> {
  const slug = requireText(input.slug, 'slug');
  const title = requireText(input.title, 'title');
  const content = requireText(input.content, 'content');

  // 1. 切块
  const sections = splitBook(content);
  if (sections.length === 0) {
    throw new BookError(ApiErrorCode.VALIDATION, '切块结果为空：正文里没有可识别的内容');
  }
  const warnings = validateSections(sections);
  const totalChunks = sections.reduce((n, s) => n + s.chunks.length, 0);

  // 2. 生成向量（能力可用才做）
  const vectors = new Map<string, number[]>();
  const status = probe();
  let embedded = 0;

  if (status.available) {
    const flat: Array<{ key: string; text: string }> = [];
    for (const s of sections) {
      for (const c of s.chunks) {
        // 代码块参与嵌入，但前面加语言标记作语义提示：
        // 纯代码的向量质量差，加一行 `# java` 能让它在「找 Java 用法」时更容易被召回
        const textForEmbed =
          c.kind === 'code' ? `# ${c.lang ?? 'code'}\n${c.content}` : c.content;
        flat.push({ key: `${s.code}#${c.ordinal}`, text: textForEmbed });
      }
    }

    for (let i = 0; i < flat.length; i += BATCH_SIZE) {
      const batch = flat.slice(i, i + BATCH_SIZE);
      const vecs = await embed(batch.map((b) => b.text));
      if (vecs.length !== batch.length) {
        throw new BookError(
          ApiErrorCode.INTERNAL,
          `向量条数与输入不符：${batch.length} → ${vecs.length}`,
        );
      }
      for (let j = 0; j < batch.length; j++) {
        if (vecs[j].length !== EMBEDDING_DIM) {
          throw new BookError(
            ApiErrorCode.INTERNAL,
            `维度不符：${vecs[j].length} vs ${EMBEDDING_DIM}`,
          );
        }
        vectors.set(batch[j].key, vecs[j]);
      }
    }
    embedded = vectors.size;
  } else {
    warnings.push(`embedding 不可用（${status.reason}）——切片已入库但无向量，检索走词法`);
  }

  // 3. 落库（单事务，替换同 slug 的旧书）
  const result = await prisma.$transaction(async (tx) => {
    await tx.book.deleteMany({ where: { slug } });

    const book = await tx.book.create({
      data: {
        slug,
        title,
        author: input.author ?? null,
        edition: input.edition ?? null,
        isbn: input.isbn ?? null,
        publisher: input.publisher ?? null,
        totalChars: content.length,
      },
    });

    for (const s of sections) {
      const doc = await tx.document.create({
        data: {
          bookId: book.id,
          code: s.code,
          kind: s.kind,
          title: s.title,
          path: s.path,
          depth: s.depth,
          charOffset: s.charOffset,
        },
      });

      await tx.chunk.createMany({
        data: s.chunks.map((c) => ({
          documentId: doc.id,
          content: c.content,
          kind: c.kind,
          lang: c.lang,
          ordinal: c.ordinal,
          embedding: vectors.get(`${s.code}#${c.ordinal}`) ?? [],
        })),
      });
    }

    return { bookId: book.id };
  });

  // 4. 重建词法索引（数据变了）
  await rebuildLexicalIndex();

  return {
    bookId: result.bookId,
    slug,
    documents: sections.length,
    chunks: totalChunks,
    embedded,
    warnings,
  };
}

/** 删书（级联删章节与切片） */
export async function deleteBook(slug: string): Promise<{ deleted: string }> {
  const exists = await prisma.book.findUnique({ where: { slug }, select: { id: true } });
  if (!exists) throw new BookError(ApiErrorCode.NOT_FOUND, `书不存在：${slug}`);

  await prisma.book.delete({ where: { slug } });
  await rebuildLexicalIndex();
  return { deleted: slug };
}
