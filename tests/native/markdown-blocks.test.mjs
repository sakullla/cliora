import assert from 'node:assert/strict';
import test from 'node:test';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfm } from 'micromark-extension-gfm';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { literalPieces, MAX_PARAGRAPH_DELIMITERS, splitMarkdown } from '../../src/lib/markdownBlocks.ts';

const parse = (text) => {
  const strip = (node) => { delete node.position; node.children?.forEach(strip); return node; };
  return strip(fromMarkdown(text, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] })).children;
};
const filler = (seed) => `${`说明 ${seed} with **bold** and \`code\`. `.repeat(40)}\n\n`;
const shapes = [
  '- one\n\n  still one\n\n- two\n\n      code in two\n\n', '1. first\n\n2. second\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n',
  '> quote\n\nplain after\n\n', '| a | b |\n| - | - |\n| 1 | **2** |\n\n', '    indented\n\n    more\n\n', '~~~\n```\n\nnot closed by backticks\n~~~\n\n',
  '## heading\n\n', 'setext\n===\n\n', '* * *\n\n', '- a\n\n```\nfence after a list\n```\n\n', '**lead** text\n\n',
];

test('the parts of a document parse to the same blocks as the whole', () => {
  let text = '';
  for (let round = 0; round < 6; round += 1) for (const [index, shape] of shapes.entries()) text += (index % 2 ? filler(index) : '') + shapes[(index * 5 + round) % shapes.length] + shape;
  const parts = splitMarkdown(text);
  assert.ok(parts.length > 10);
  assert.equal(parts.map((part) => part.text).join(''), text);
  assert.ok(parts.every((part) => !part.literal));
  assert.deepEqual(parts.flatMap((part) => parse(part.text)), parse(text));
});

test('text that is still arriving only changes the last parts', () => {
  const text = Array.from({ length: 20 }, (_, index) => filler(index) + shapes[index % shapes.length]).join('');
  let before = [];
  for (let end = 0; end <= text.length; end += 97) {
    const now = splitMarkdown(text.slice(0, end));
    // The last part may lose the beginning of the next block; every part before it is final.
    for (let index = 0; index < before.length - 1; index += 1) assert.equal(now[index].text, before[index].text);
    before = now;
  }
});

test('definitions and raw blocks keep the document in one part', () => {
  for (const reference of ['[ref]: https://example.com', '[^1]: note', '<!-- a\n\nb -->']) {
    assert.equal(splitMarkdown(`${filler(1).repeat(12)}${reference}\n\n${filler(2).repeat(12)}`).length, 1);
  }
  assert.ok(splitMarkdown(filler(1).repeat(24)).length > 1);
});

test('a paragraph with too many delimiters is not parsed, and what surrounds it is', () => {
  for (const piece of ['a[b](c)*d_', 'src/**/*.test_a.ts ', '{"k_a":[1],"p":"*"},', '`a``b', 'plain words ']) {
    const data = piece.repeat(Math.ceil(200_000 / piece.length));
    const parts = splitMarkdown(`before\n\n${data}\n\n**after**\n`);
    assert.deepEqual(parts.map((part) => part.literal), [false, true, false]);
    assert.equal(parts[1].text, `${data}\n`);
    assert.equal(parts.map((part) => part.text).join(''), `before\n\n${data}\n\n**after**\n`);
    // Every parsed part stays within the bound whatever the text was.
    for (const part of parts) if (!part.literal) assert.ok((part.text.match(/[*_~`[\]]/g) ?? []).length <= MAX_PARAGRAPH_DELIMITERS);
  }
});

test('long tables, lists and code are not mistaken for one dense paragraph', () => {
  const rows = '| **a** | `b` | [c](d) |\n'.repeat(900);
  const list = '- **a** `b` [c](d)\n'.repeat(900);
  const code = `\`\`\`js\n${'x[a_b] = y[c_d] * z[0];\n'.repeat(900)}\`\`\`\n`;
  for (const text of [`| a | b | c |\n| - | - | - |\n${rows}`, list, code]) assert.ok(splitMarkdown(text).every((part) => !part.literal));
});

test('literal text is cut into short pieces that stay as they are while it grows', () => {
  for (const piece of ['no-break-😀', 'some words here ', 'a line\n']) {
    const text = piece.repeat(2_000);
    const pieces = literalPieces(text);
    assert.equal(pieces.join(''), text);
    assert.ok(pieces.every((item) => item.length <= 4_000 && item.isWellFormed()));
    assert.deepEqual(literalPieces(text.slice(0, 15_000)).slice(0, -1), pieces.slice(0, literalPieces(text.slice(0, 15_000)).length - 1));
  }
});
