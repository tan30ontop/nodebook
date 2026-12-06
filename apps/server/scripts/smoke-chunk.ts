/**
 * 切块器冒烟：纯函数，不连库。
 *
 * 用法：bun run smoke:chunk
 *
 * 这是本项目最该有测试的一层——切块错了，后面全错。
 * 每条断言的依据见 chunk.ts 头部注释。
 */

import { splitBook, validateSections } from '../src/domain/rag/chunk';

let failed = 0;

function check(label: string, ok: boolean, detail = '') {
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failed++;
}

/** 统计围栏是否成对 */
function fencesBalanced(text: string): boolean {
  const n = (text.match(/^\s*(```|~~~)/gm) ?? []).length;
  return n % 2 === 0;
}

console.log('--- 1. 章节树 ---');
const md1 = `# 第1章 索引

索引是查找表。

## 1.1 存了什么

只存键与指针。

## 1.2 B+树

树的高度决定翻页次数。
`;
const s1 = splitBook(md1);
console.log(`  章节：${s1.map((s) => `${s.code}(${s.depth})`).join(' ')}`);
check('切出 3 个节点', s1.length === 3, String(s1.length));
check('编号取自原文', s1[1].code === '1.1', s1[1].code);
check('标题链含祖先', s1[1].path.length === 2, s1[1].path.join(' › '));
check('层级正确', s1[0].depth === 1 && s1[1].depth === 2);

console.log('\n--- 2. 代码块原子化（核心保证） ---');
// 背景：代码被切断后向量是噪音。实测固定长度切块时 46.9% 的块代码残缺。
const md2 = `## 2.1 示例

说明文字。

\`\`\`java
public class Foo {
    void bar() {
        // # 这行注释里的井号不是标题
        int x = 1;
    }
}
\`\`\`

后续说明。
`;
const s2 = splitBook(md2);
const codeChunks = s2.flatMap((s) => s.chunks).filter((c) => c.kind === 'code');
console.log(`  切片：${s2[0].chunks.map((c) => `${c.kind}/${c.lang}`).join(' ')}`);
check('识别出 1 个代码块', codeChunks.length === 1, String(codeChunks.length));
check('语言标记正确', codeChunks[0]?.lang === 'java', String(codeChunks[0]?.lang));
check('围栏成对', codeChunks.every((c) => fencesBalanced(c.content)));
check(
  '代码里的 # 没被当成标题',
  s2.length === 1,
  `切出 ${s2.length} 个节点（应为 1，说明 # 未被误判为标题）`,
);
check('代码块内含完整方法体', codeChunks[0]?.content.includes('int x = 1'));

console.log('\n--- 3. 超长代码块不被切碎 ---');
// 构造一个远超 TARGET_CHARS(800) 的代码块：必须完整保留在同一个切片里
const bigBody = Array.from({ length: 120 }, (_, i) => `  int v${i} = ${i};`).join('\n');
const md3 = `## 3.1 大块代码\n\n\`\`\`java\npublic class Big {\n${bigBody}\n}\n\`\`\`\n`;
const s3 = splitBook(md3);
const big = s3.flatMap((s) => s.chunks).filter((c) => c.kind === 'code');
console.log(`  大代码块切成 ${big.length} 片，长度 ${big[0]?.content.length} 字符`);
check('大代码块是 1 片（不因长度被切）', big.length === 1, String(big.length));
check('大代码块内容完整', (big[0]?.content.match(/int v\d+ = \d+;/g) ?? []).length === 120);

console.log('\n--- 4. 编号唯一性（曾经撞车） ---');
// 背景：显式编号的章节不推进自动计数器，导致后面无编号的兄弟节点
// 从 0 重新计数，与已用的显式编号撞车（实测两个 1.1 → 唯一键冲突）。
const md4 = `# 一号

## 1.1 显式编号

内容

## 没有编号的兄弟

内容

### 孙节点

内容
`;
const s4 = splitBook(md4);
const codes = s4.map((s) => s.code);
console.log(`  编号：${codes.join(' ')}`);
check('编号无重复', new Set(codes).size === codes.length, codes.join(','));

console.log('\n--- 5. 表格与纯文本 ---');
const md5 = `## 5.1 表格

| a | b |
|---|---|
| 1 | 2 |
`;
const s5 = splitBook(md5);
const table = s5.flatMap((s) => s.chunks).filter((c) => c.kind === 'table');
check('识别出表格切片', table.length === 1, String(table.length));

console.log('\n--- 6. 无标题的纯文本 ---');
const s6 = splitBook('这是一段没有任何标题的正文。');
check('退化为单节点', s6.length === 1 && s6[0].code === '1');

console.log('\n--- 7. 空输入 ---');
check('空串返回空数组', splitBook('').length === 0);
check('纯空白返回空数组', splitBook('   \n\n  ').length === 0);

console.log('\n--- 8. 校验器 ---');
const warn = validateSections(splitBook(md2));
check('代码完整时不报围栏警告', !warn.some((w) => w.includes('围栏未闭合')), warn.join('; ') || '无警告');

console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项未通过`);
if (failed > 0) process.exitCode = 1;
