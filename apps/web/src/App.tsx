import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { BookRow, RetrievedChunk } from '@bok/contracts';
import { api, ApiError } from './lib/api';
import { extractTerms, highlight, mergeSegments } from './lib/highlight';

/** 能力状态（顶栏展示，让人知道当前走的是哪条通道） */
interface Caps {
  embedding: { available: true; dim: number } | { available: false; reason: string };
  lexical: { available: boolean; indexedChunks: number };
  recommendedMode: 'hybrid' | 'lexical';
}

export function App() {
  const [books, setBooks] = useState<BookRow[]>([]);
  const [caps, setCaps] = useState<Caps | null>(null);
  const [activeBook, setActiveBook] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<RetrievedChunk[]>([]);
  const [mode, setMode] = useState<'hybrid' | 'vector' | 'lexical' | null>(null);
  const [tookMs, setTookMs] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searched, setSearched] = useState(false);

  const inputRef = useRef<HTMLInputElement>(null);

  // 首屏：拉书列表与能力
  useEffect(() => {
    let cancelled = false;
    Promise.all([api.books(), api.capabilities()])
      .then(([b, c]) => {
        if (cancelled) return;
        setBooks(b.books);
        setCaps(c);
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const runSearch = useCallback(
    async (q: string) => {
      const text = q.trim();
      if (!text) return;
      setLoading(true);
      setError(null);
      try {
        const res = await api.search({
          q: text,
          bookSlug: activeBook ?? undefined,
          topK: 8,
        });
        setHits(res.hits);
        setMode(res.mode);
        setTookMs(res.tookMs);
        setSearched(true);
        setSearchedQuery(text);
      } catch (e) {
        // ApiError 带后端信封，展示 message；其它异常原样
        setError(e instanceof ApiError ? e.message : e instanceof Error ? e.message : String(e));
        setHits([]);
      } finally {
        setLoading(false);
      }
    },
    [activeBook],
  );

  // `/` 聚焦搜索框（本地工具的习惯，省一次鼠标）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (e.key === '/' && tag !== 'INPUT' && tag !== 'TEXTAREA') {
        e.preventDefault();
        inputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const totalChunks = useMemo(
    () => books.reduce((n, b) => n + b.chunkCount, 0),
    [books],
  );

  // 高亮词从「实际搜出去的那次查询」里取，不是输入框的实时内容——
  // 否则边打字边变黄，视觉噪音很大。
  const [searchedQuery, setSearchedQuery] = useState('');
  const terms = useMemo(() => extractTerms(searchedQuery), [searchedQuery]);

  return (
    <div className="app">
      <header className="topbar">
        <div>
          <div className="brand">知识之书</div>
          <div className="brand-sub">离线检索 · 翻你自己的书</div>
        </div>
        <div className="status">
          <span>
            书 <b>{books.length}</b>
          </span>
          <span>
            切片 <b>{totalChunks}</b>
          </span>
          {caps && (
            <span>
              通道{' '}
              <span className={`badge ${caps.embedding.available ? 'ok' : 'warn'}`}>
                {caps.embedding.available ? '混合检索' : '词法检索'}
              </span>
            </span>
          )}
        </div>
      </header>

      <div className="body">
        <aside className="sidebar">
          {/* 搜索范围是二选一：全库 / 某一本。
              不做多选——跨书混合检索的排序偏差实测很大
              （25 本书查「索引」时 80% 来自同一本），
              让用户自己指定范围比配额启发式更准。 */}
          <h3>搜索范围</h3>
          <button
            type="button"
            className={`book-item ${activeBook === null ? 'active' : ''}`}
            onClick={() => setActiveBook(null)}
          >
            全库
            <span className="meta">{books.length} 本 · {totalChunks} 切片</span>
          </button>

          <h3>搜这一本</h3>
          {books.map((b) => (
            <button
              key={b.slug}
              type="button"
              className={`book-item ${activeBook === b.slug ? 'active' : ''}`}
              onClick={() => setActiveBook(b.slug)}
              title={b.title}
            >
              {b.title}
              <span className="meta">
                {b.documentCount} 节 · {b.chunkCount} 片
                {b.embeddedCount > 0 ? ` · ${b.embeddedCount} 向量` : ''}
              </span>
            </button>
          ))}
          {books.length === 0 && (
            <div className="book-item" style={{ color: 'var(--muted)', cursor: 'default' }}>
              还没有书
              <span className="meta">用 /api/admin/books 导入</span>
            </div>
          )}
        </aside>

        <main className="main">
          <form
            className="searchbar"
            onSubmit={(e) => {
              e.preventDefault();
              void runSearch(query);
            }}
          >
            <input
              ref={inputRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="问点什么…… 比如「synchronized 锁的是哪个对象」"
              autoFocus
            />
            <button type="submit" disabled={loading || !query.trim()}>
              {loading ? '搜索中' : '搜索'}
            </button>
          </form>

          <div className="hint">
            <span>
              <span className="kbd">/</span> 聚焦搜索框
            </span>
            <span>
              <span className="kbd">Enter</span> 搜索
            </span>
            {mode && (
              <span>
                {mode === 'hybrid' ? '向量 + 词法' : mode === 'vector' ? '仅向量' : '仅词法'}
                {tookMs !== null ? ` · ${tookMs}ms` : ''}
              </span>
            )}
            {activeBook && (
              <span>
                只搜《{books.find((b) => b.slug === activeBook)?.title ?? activeBook}》
              </span>
            )}
          </div>

          {error && <div className="err">{error}</div>}

          {!searched && !error && (
            <div className="empty">
              <h2>{books.length === 0 ? '书库是空的' : '输入一个问题开始检索'}</h2>
              <p>
                {books.length === 0
                  ? '先导入一本书：POST /api/admin/books，body 为 { slug, title, content }'
                  : '检索会返回书里的原文片段与代码块，不生成、不编造。\n想只搜某一本，点左侧书名。'}
              </p>
            </div>
          )}

          {searched && hits.length === 0 && !error && (
            <div className="empty">
              <h2>没有命中</h2>
              <p>换个说法，或清掉左侧的书范围限制再试。</p>
            </div>
          )}

          {hits.map((h, i) => (
            <HitCard key={`${h.bookSlug}-${h.code}-${i}`} hit={h} terms={terms} />
          ))}
        </main>
      </div>
    </div>
  );
}

/** 代码块折叠阈值：超过这么多行就折起来，避免一屏只放得下一条结果 */
const CODE_COLLAPSE_LINES = 30;

/** 一条命中。code 类切片整块用 <pre> 渲染，不参与 markdown 解析 */
function HitCard({ hit, terms }: { hit: RetrievedChunk; terms: string[] }) {
  const isCode = hit.kind === 'code';
  const raw = isCode ? stripFence(hit.content) : hit.content;

  // 折叠状态：默认展开短代码，长代码折起来
  const lines = useMemo(() => raw.split('\n'), [raw]);
  const [expanded, setExpanded] = useState(false);
  const collapsible = isCode && lines.length > CODE_COLLAPSE_LINES;
  const shown = collapsible && !expanded ? lines.slice(0, CODE_COLLAPSE_LINES) : lines;

  return (
    <article className="hit">
      <div className="hit-head">
        <span className="hit-code">[{hit.code}]</span>
        <span className="hit-title">
          <Highlighted text={hit.title} terms={terms} />
        </span>
        {isCode && <span className="lang-tag">{hit.lang ?? 'code'}</span>}
        {hit.kind === 'table' && <span className="lang-tag">table</span>}
        <span className="hit-score">{hit.score.toFixed(2)}</span>
        <span className="hit-path">
          《<Highlighted text={hit.bookTitle} terms={terms} />》 ·{' '}
          <Highlighted text={hit.path.join(' › ')} terms={terms} />
        </span>
      </div>

      <div className="hit-body">
        {isCode ? (
          // 代码块原样输出：不做 markdown 解析，否则 ``` 会被当成文本。
          // 高亮仍然生效——按字面词切分，不改大小写、不动缩进。
          <pre>
            <code>
              <Highlighted text={shown.join('\n')} terms={terms} />
            </code>
          </pre>
        ) : (
          <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
            <Highlighted text={raw} terms={terms} />
          </div>
        )}

        {collapsible && (
          <button type="button" className="expand-btn" onClick={() => setExpanded((v) => !v)}>
            {expanded
              ? '收起'
              : `展开其余 ${lines.length - CODE_COLLAPSE_LINES} 行（共 ${lines.length} 行）`}
          </button>
        )}
      </div>
    </article>
  );
}

/**
 * 把文本渲染成带高亮的 React 节点。
 *
 * 走节点而不是 innerHTML：书的内容是任意文本，
 * 拼 HTML 再塞进去等于开一个没必要的 XSS 面。
 */
function Highlighted({ text, terms }: { text: string; terms: string[] }) {
  const segments = useMemo(() => mergeSegments(highlight(text, terms)), [text, terms]);
  if (segments.length === 1 && !segments[0].hit) return <>{text}</>;

  return (
    <>
      {segments.map((seg, i) =>
        seg.hit ? (
          <mark key={i} className="hl">
            {seg.text}
          </mark>
        ) : (
          <span key={i}>{seg.text}</span>
        ),
      )}
    </>
  );
}

/** 去掉首尾的 ``` 围栏行（保留内部内容） */
function stripFence(text: string): string {
  const lines = text.split('\n');
  if (lines.length >= 2 && /^\s*(```|~~~)/.test(lines[0])) lines.shift();
  if (lines.length >= 1 && /^\s*(```|~~~)\s*$/.test(lines[lines.length - 1])) lines.pop();
  return lines.join('\n');
}

