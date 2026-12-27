import assert from 'node:assert/strict';
import test from 'node:test';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfm } from 'micromark-extension-gfm';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { math } from 'micromark-extension-math';
import { mathFromMarkdown } from 'mdast-util-math';
import { literalPieces, MAX_PARAGRAPH_DELIMITERS, splitMarkdown } from '../../src/lib/markdownBlocks.ts';

const parse = (text) => {
  const strip = (node) => { delete node.position; node.children?.forEach(strip); return node; };
  return strip(fromMarkdown(text, { extensions: [gfm(), math()], mdastExtensions: [gfmFromMarkdown(), mathFromMarkdown()] })).children;
};
// Reach the real split thresholds without building the same inline syntax tree
// dozens of times per paragraph. Delimiter-heavy inputs have dedicated cases below.
const filler = (seed) => `${`说明 ${seed} with **bold** and \`code\`. `.padEnd(1_240, '文')}\n\n`;
const shapes = [
  '- one\n\n  still one\n\n- two\n\n      code in two\n\n', '1. first\n\n2. second\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n',
  '> quote\n\nplain after\n\n', '| a | b |\n| - | - |\n| 1 | **2** |\n\n', '    indented\n\n    more\n\n', '~~~\n```\n\nnot closed by backticks\n~~~\n\n',
  '## heading\n\n', 'setext\n===\n\n', '* * *\n\n', '- a\n\n```\nfence after a list\n```\n\n', '**lead** text\n\n',
];

const samePartsAsWhole = (text, note) => {
  const parts = splitMarkdown(text);
  assert.equal(parts.map((part) => part.text).join(''), text);
  assert.ok(parts.every(part => !part.literal), note);
  if (parts.length > 1) assert.deepEqual(parts.flatMap(part => parse(part.text)), parse(text), note);
  return parts;
};

test("markdownBlocks splits fences, tables, lists, and streaming blocks reliably", () => {
  // the parts of a document parse to the same blocks as the whole
  (() => {
  let text = '';
  for (let round = 0; round < 6; round += 1) for (const [index, shape] of shapes.entries()) text += (index % 2 ? filler(index) : '') + shapes[(index * 5 + round) % shapes.length] + shape;
  const parts = splitMarkdown(text);
  assert.ok(parts.length > 10);
  assert.equal(parts.map((part) => part.text).join(''), text);
  assert.ok(parts.every((part) => !part.literal));
  assert.deepEqual(parts.flatMap((part) => parse(part.text)), parse(text));
  })();

  // a definition in a quote or a list still serves the text before it
  (() => {
  for (const definition of ['> [ref]: https://example.com', '- [ref]: https://example.com', '1. item\n\n   > [ref]: https://example.com', '- item\n\n    [ref]: https://example.com', '> - [ref]: https://example.com', '[ref\n]: https://example.com', '> [^1]: note', '- [^1]: note', '- one\nlazy\n\n  [ref]: https://example.com']) {
    const text = `See [the page][ref] and [ref] and [^1].\n\n${filler(1).repeat(12)}${definition}\n\n${filler(2).repeat(12)}`;
    assert.equal(samePartsAsWhole(text, definition).length, 1, definition);
  }
  })();

  // what only looks like a definition or a raw block inside code does not keep a long text whole
  (() => {
  for (const code of ["[key]: 'value',", '  [name]: value,', '<!DOCTYPE html>', '<script>']) {
    for (const [open, close] of [['```ts', '```'], ['- ```ts', '  ```'], ['1. text\n\n   ~~~', '   ~~~']]) {
      const indent = open.startsWith('```') ? '' : close.slice(0, -3);
      const text = `${filler(1).repeat(12)}${open}\n${indent}${code}\n\n${indent}more\n${close}\n\n${filler(2).repeat(12)}`;
      assert.ok(samePartsAsWhole(text, `${open} ${code}`).length > 1);
    }
  }
  })();

  // code and display math end where the parser ends them
  (() => {
  const long = filler(3).repeat(3);
  for (const block of [
    '```\n    ```\n\nstill code\n\n```', '~~~\n     ~~~\n\nstill code\n\n~~~', '````\n```\n\nstill code\n\n````',
    '$$$\na\n$$\n\nstill math\n\n$$$', '$$\na\n    $$\n\nstill math\n\n$$', '$$\na$$\n\nstill math\n\n$$', '$$ meta\na\n\nstill math\n$$$',
    '$$ x $$ and\n\ntext', 'text $$\n\ntext', '- ```js\n  code\n\n  code\n  ```', '1. ```sh\n   a\n\n   b\n   ```\n2. two',
    '- a\n\n  ```\n  not closed\n\n```\nat the margin\n\nstill code\n```', '- $$\n  a\n\n  b\n  $$', '> ```\n> quoted\n\nplain',
  ]) samePartsAsWhole(`${filler(1).repeat(12)}${block}\n\n${long}\`\`\`\nafter\n\n${long}\n\`\`\`\n\n${long}`, block);
  })();

  // random documents parse to the same blocks in parts as whole
  (() => {
  const lines = ['- a', '  - b', '1. one', '2. two', '-', '-\tx', '10. ten', '+ p', '* q', '> quote', '> ```', '- > ```', '- ```js', '  1. ~~~', '```', '```ts', '````', '~~~', '  ```', '   ```', '    ```', '      ```',
    '$$', '$$$', '  $$', '    $$', '- $$', '$$ x', 'a$$', '$$ x $$', 'plain', '  text', '    four', '      six', '\ttab', '# h', '===', '---', '* * *', '| a | b |', '| - | - |', '<div>', '</div>', '<b>x</b> y', '**bold** x', '`` a ``', 'see [r]', '> [r]: /u', '    [r]: /u', '[^1]: n', ''];
  let state = 20_261_226;
  const roll = (sides) => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return (state >>> 0) % sides; };
  const paragraph = '说明 with **bold** words. '.padEnd(1_440, '文');
  let split = 0;
  for (let round = 0; round < 300; round += 1) {
    const body = [];
    for (let count = 4 + roll(14); count > 0; count -= 1) {
      body.push(lines[roll(3) ? roll(lines.length - 3) : lines.length - 1]);
      if (!roll(4)) body.push('', paragraph, '');
    }
    // The last three refer across parts: rare, or no round would be split.
    if (!roll(5)) body.push(lines[lines.length - 2 - roll(3)]);
    if (samePartsAsWhole(`${'x '.repeat(6_100)}\n\n${body.join('\n')}\n`, JSON.stringify(body)).length > 1) split += 1;
  }
  assert.ok(split > 100, `${split}`);
  })();

  // no line makes splitting slow
  (() => {
  for (const text of [`${'$'.repeat(200_000)}a$`, `${'`'.repeat(200_000)}a\``, '['.repeat(200_000), '\\['.repeat(100_000), '- '.repeat(100_000), '1. '.repeat(60_000), '> '.repeat(100_000), '[a\n'.repeat(50_000)]) {
    const started = performance.now();
    splitMarkdown(text);
    assert.ok(performance.now() - started < 1_000, text.slice(0, 10));
  }
  })();

  // text that is still arriving only changes the last parts
  (() => {
  const text = Array.from({ length: 20 }, (_, index) => filler(index) + shapes[index % shapes.length]).join('');
  let before = [];
  for (let end = 0; end <= text.length; end += 97) {
    const now = splitMarkdown(text.slice(0, end));
    // The last part may lose the beginning of the next block; every part before it is final.
    for (let index = 0; index < before.length - 1; index += 1) assert.equal(now[index].text, before[index].text);
    before = now;
  }
  })();

  // definitions and raw blocks keep the document in one part
  (() => {
  for (const reference of ['[ref]: https://example.com', '[^1]: note', '<!-- a\n\nb -->']) {
    assert.equal(splitMarkdown(`${filler(1).repeat(12)}${reference}\n\n${filler(2).repeat(12)}`).length, 1);
  }
  assert.ok(splitMarkdown(filler(1).repeat(24)).length > 1);
  })();

  // a paragraph with too many delimiters is not parsed, and what surrounds it is
  (() => {
  for (const piece of ['a[b](c)*d_', 'src/**/*.test_a.ts ', '{"k_a":[1],"p":"*"},', '`a``b', 'plain words ']) {
    const data = piece.repeat(Math.ceil(200_000 / piece.length));
    const parts = splitMarkdown(`before\n\n${data}\n\n**after**\n`);
    assert.deepEqual(parts.map((part) => part.literal), [false, true, false]);
    assert.equal(parts[1].text, `${data}\n`);
    assert.equal(parts.map((part) => part.text).join(''), `before\n\n${data}\n\n**after**\n`);
    // Every parsed part stays within the bound whatever the text was.
    for (const part of parts) if (!part.literal) assert.ok((part.text.match(/[*_~`[\]]/g) ?? []).length <= MAX_PARAGRAPH_DELIMITERS);
  }
  })();

  // long tables, lists and code are not mistaken for one dense paragraph
  (() => {
  const rows = '| **a** | `b` | [c](d) |\n'.repeat(900);
  const list = '- **a** `b` [c](d)\n'.repeat(900);
  const code = `\`\`\`js\n${'x[a_b] = y[c_d] * z[0];\n'.repeat(900)}\`\`\`\n`;
  for (const text of [`| a | b | c |\n| - | - | - |\n${rows}`, list, code]) assert.ok(splitMarkdown(text).every((part) => !part.literal));
  })();

  // literal text is cut into short pieces that stay as they are while it grows
  (() => {
  for (const piece of ['no-break-😀', 'some words here ', 'a line\n']) {
    const text = piece.repeat(2_000);
    const pieces = literalPieces(text);
    assert.equal(pieces.join(''), text);
    assert.ok(pieces.every((item) => item.length <= 4_000 && item.isWellFormed()));
    const partial = literalPieces(text.slice(0, 15_000));
    assert.deepEqual(partial.slice(0, -1), pieces.slice(0, partial.length - 1));
  }
  })();
});
