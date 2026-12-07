/**
 * WordPiece 分词器 —— bge-small-zh 用的就是它。
 *
 * 为什么自己实现：断网环境装不上 @huggingface/transformers，
 * 而分词是纯数据驱动的（tokenizer.json 里有词表），不需要任何原生依赖。
 *
 * ## WordPiece 算法（与 BERT 一致）
 *
 * 1. BasicTokenizer：清理控制字符、中文按字切、英文按空格与标点切、小写化
 * 2. WordPieceTokenizer：对每个词做「最长前缀匹配」——
 *    从词尾往前贪心匹配词表里最长的子串，切不出来的部分标记为 [UNK]
 * 3. 加 [CLS] / [SEP]，并补齐到固定长度（本实现不补，交给调用方）
 *
 * ## 中文的关键点
 *
 * BERT 的 BasicTokenizer 把每个汉字当作独立 token（不是按词切）。
 * 所以「索引」会变成 ['索', '引'] 两个字符，再各自走 WordPiece
 * （这些字通常都在词表里，直接命中）。
 */

import fs from 'node:fs';
import path from 'node:path';

/** tokenizer.json 里与本实现相关的结构 */
interface TokenizerJson {
  model: {
    type: string;
    vocab: Record<string, number>;
    unk_token?: string;
    continuing_subword_prefix?: string;
    max_input_chars_per_word?: number;
  };
  normalizer?: { type?: string; lowercase?: boolean; strip_accents?: boolean | null };
  added_tokens?: Array<{ id: number; content: string; special?: boolean }>;
}

export interface Encoded {
  /** token id 序列，含 [CLS] / [SEP] */
  inputIds: number[];
  /** 对应的 token 文本（调试用） */
  tokens: string[];
}

/** WordPiece 默认的「单次前缀匹配失败就整体 UNK」阈值 */
const DEFAULT_MAX_CHARS_PER_WORD = 100;

export class WordPieceTokenizer {
  private readonly vocab: Map<string, number>;
  private readonly unkId: number;
  private readonly clsId: number;
  private readonly sepId: number;
  private readonly padId: number;
  private readonly prefix: string;
  private readonly maxCharsPerWord: number;
  private readonly lowercase: boolean;

  constructor(tokJson: TokenizerJson) {
    const { model, normalizer, added_tokens } = tokJson;
    if (model.type !== 'WordPiece') {
      throw new Error(`不支持的 tokenizer 类型：${model.type}（本实现只处理 WordPiece）`);
    }

    this.vocab = new Map(Object.entries(model.vocab));
    this.prefix = model.continuing_subword_prefix ?? '##';
    this.maxCharsPerWord = model.max_input_chars_per_word ?? DEFAULT_MAX_CHARS_PER_WORD;
    this.lowercase = normalizer?.lowercase !== false;

    // 特殊 token 从 added_tokens 里取（词表里也可能有，两处都查一下）
    const findId = (content: string): number => {
      const fromAdded = added_tokens?.find((t) => t.content === content)?.id;
      if (fromAdded !== undefined) return fromAdded;
      const fromVocab = this.vocab.get(content);
      if (fromVocab !== undefined) return fromVocab;
      throw new Error(`词表里找不到特殊 token：${content}`);
    };

    this.clsId = findId('[CLS]');
    this.sepId = findId('[SEP]');
    this.padId = findId('[PAD]');
    this.unkId = this.vocab.get(model.unk_token ?? '[UNK]') ?? 100;
  }

  /** 从 tokenizer.json 文件加载 */
  static fromFile(filePath: string): WordPieceTokenizer {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as TokenizerJson;
    return new WordPieceTokenizer(raw);
  }

  /** 从模型目录加载（约定结构：<dir>/tokenizer.json） */
  static fromModelDir(modelDir: string): WordPieceTokenizer {
    return WordPieceTokenizer.fromFile(path.join(modelDir, 'tokenizer.json'));
  }

  get padTokenId(): number {
    return this.padId;
  }

  /**
   * BasicTokenizer：文本 → 词列表。
   *
   * 中文按**单字**切（BERT 的惯例），英文按空格与标点切。
   */
  private basicTokenize(text: string): string[] {
    let s = text.normalize('NFD');

    // 去控制字符（保留换行/制表）
    s = s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ');

    if (this.lowercase) s = s.toLowerCase();

    // ---- 中文按单字切 ----
    // BERT 的惯例：每个汉字独立成 token。做法是只在术语上插空格，
    // 绝不能把「非中文」也一起插空格——那会把 synchronized 拆成 s y n c...
    s = s.replace(/([\u4E00-\u9FFF\u3400-\u4DBF\uF900-\uFAFF])/g, ' $1 ');

    // ---- 标点与中文标点两侧加空格 ----
    s = s.replace(/([\u3000-\u303F\uFF00-\uFFEF])/g, ' $1 ');

    // 英文标点：只保留能单独成词的（句号、逗号、括号等）
    s = s.replace(/([.,!?;:()[\]{}'"`~@#$%^&*+=|\\/<>-])/g, ' $1 ');

    const out: string[] = [];
    for (const tok of s.split(/\s+/)) {
      const t = tok.trim();
      if (!t) continue;
      out.push(t);
    }
    return out;
  }

  /**
   * WordPiece 最长前缀匹配。
   *
   * 从词的开头往后找能匹配上的最长子串；剩下的部分加 `##` 前缀继续切。
   * 任何一段切不出来 → 整个词变 [UNK]（与 HF 的实现一致）。
   */
  private wordPiece(word: string): string[] {
    if (word.length > this.maxCharsPerWord) return ['[UNK]'];

    const pieces: string[] = [];
    let start = 0;

    while (start < word.length) {
      let end = word.length;
      let found: string | null = null;

      while (start < end) {
        let sub = word.slice(start, end);
        if (start > 0) sub = this.prefix + sub;
        if (this.vocab.has(sub)) {
          found = sub;
          break;
        }
        end--;
      }

      if (found === null) return ['[UNK]'];
      pieces.push(found);
      start = end;
    }
    return pieces;
  }

  /** 完整编码：文本 → inputIds（含 [CLS]/[SEP]） */
  encode(text: string, options: { maxLength?: number } = {}): Encoded {
    const maxLength = options.maxLength ?? 512;
    const words = this.basicTokenize(text);

    const tokens: string[] = [];
    for (const w of words) {
      tokens.push(...this.wordPiece(w));
    }

    // 留出 [CLS] 与 [SEP] 两个位置
    const budget = maxLength - 2;
    const kept = tokens.length > budget ? tokens.slice(0, budget) : tokens;

    const allTokens = ['[CLS]', ...kept, '[SEP]'];
    const inputIds = allTokens.map((t) => this.vocab.get(t) ?? this.unkId);

    return { inputIds, tokens: allTokens };
  }

  /** 词表大小（诊断用） */
  get size(): number {
    return this.vocab.size;
  }
}
