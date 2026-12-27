import assert from 'node:assert/strict';
import { test } from 'node:test';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import katex from 'katex';
import {
  MAX_MATH_SOURCE_LENGTH,
  guardCurrencyMath,
  isAllowedMarkdownImageSrc,
  isLikelyInlineMath,
  isSafeResolvedImageUrl,
  isUnclosedMermaidFence,
  remarkMathGuard,
  renderLatexToHtml,
  sanitizeMermaidSvg,
  sanitizeSvgStyleText,
  sanitizeSvgTree,
} from '../../src/lib/mathGuard.ts';
import {
  HIGHLIGHT_LIMIT,
  highlight,
  highlightLanguage,
} from '../../src/features/sessions/acp/acpHighlight.ts';

function parseMathNodes(markdown) {
  const processor = unified().use(remarkParse).use(remarkGfm).use(remarkMath).use(remarkMathGuard);
  const guarded = guardCurrencyMath(markdown);
  const tree = processor.runSync(processor.parse(guarded));
  const nodes = [];
  const texts = [];
  const links = [];
  const walk = (node) => {
    if (node.type === 'math' || node.type === 'inlineMath') {
      nodes.push({ type: node.type, value: node.value });
    }
    if (node.type === 'text') texts.push(node.value);
    if (node.type === 'link') links.push(node.url);
    if (node.children) node.children.forEach(walk);
  };
  walk(tree);
  return { nodes, text: texts.join(''), links, guarded };
}

/** Minimal DOM node helper to exercise `sanitizeSvgTree` & `sanitizeMermaidSvg` in pure Node. */
function makeEl(tagName, attrs = {}, children = [], textContent = null) {
  const attrList = Object.entries(attrs).map(([name, value]) => ({ name, value }));
  const node = {
    nodeType: 1,
    tagName,
    textContent,
    attributes: attrList,
    childNodes: [...children],
    removeAttribute(name) {
      const idx = attrList.findIndex((a) => a.name === name);
      if (idx >= 0) attrList.splice(idx, 1);
    },
    removeChild(child) {
      const idx = node.childNodes.indexOf(child);
      if (idx >= 0) node.childNodes.splice(idx, 1);
      return child;
    },
  };
  return node;
}

function serializeMockEl(node) {
  if (node.nodeType === 3) return node.textContent ?? '';
  const attrs = node.attributes.map((a) => ` ${a.name}="${a.value}"`).join('');
  const inner = node.childNodes.length
    ? node.childNodes.map(serializeMockEl).join('')
    : (node.textContent ?? '');
  return `<${node.tagName}${attrs}>${inner}</${node.tagName}>`;
}

test("mathGuard and acpHighlight preserve currency text and tokenize languages accurately", async () => {
  // guardCurrencyMath prevents currency amounts and shell variables from triggering inline math
  (() => {
  const currencyCases = [
    'Price is $100 and $200 today.',
    '成本 $10 与 $20 之间。',
    'Budget range $10-$20 or $50($100 max).',
    'Line one costs $100\nLine two costs $200',
    'Spaced $ 100 and $ 200 stay text.',
    'Totals $10.50/$20.00 and $100 + $200 = $300.',
    'Shell paths $HOME/$PATH and $FOO:$BAR.',
    'US$100 and HK$200 are currencies.',
  ];
  for (const input of currencyCases) {
    const parsed = parseMathNodes(input);
    assert.deepEqual(parsed.nodes, [], `unexpected math in: ${input}`);
    assert.ok(parsed.text.includes('$'), `literal $ lost in: ${input}`);
  }

  // Autolinks with `$` remain intact without injected backslashes.
  const urlCase = parseMathNodes('See https://example.com/$100/$200 for details.');
  assert.deepEqual(urlCase.nodes, []);
  assert.deepEqual(urlCase.links, ['https://example.com/$100/$200']);

  // Code spans and fenced code blocks stay completely untouched.
  const codeCase = guardCurrencyMath('Inline `$100 and $200` and:\n```sh\necho $100 $200\n```');
  assert.equal(codeCase, 'Inline `$100 and $200` and:\n```sh\necho $100 $200\n```');
  })();

  // guardCurrencyMath preserves legitimate inline and display LaTeX alongside currency
  (() => {
  const mixedEn = parseMathNodes('Costs $100 for $x^2 + y^2 = z^2$ formula.');
  assert.deepEqual(mixedEn.nodes, [{ type: 'inlineMath', value: 'x^2 + y^2 = z^2' }]);
  assert.ok(mixedEn.text.includes('$100'));

  const mixedZh = parseMathNodes('价格是$100，公式是$x+1$。');
  assert.deepEqual(mixedZh.nodes, [{ type: 'inlineMath', value: 'x+1' }]);
  assert.ok(mixedZh.text.includes('$100'));

  const mixedZhSlash = parseMathNodes('价格是$100/月，公式是$x+1$。');
  assert.deepEqual(mixedZhSlash.nodes, [{ type: 'inlineMath', value: 'x+1' }]);
  assert.ok(mixedZhSlash.text.includes('$100/月'));

  const mixedZhParen = parseMathNodes('价格$100(含税)，公式是$x+1$。');
  assert.deepEqual(mixedZhParen.nodes, [{ type: 'inlineMath', value: 'x+1' }]);
  assert.ok(mixedZhParen.text.includes('$100(含税)'));

  const cjkLatexCmd = parseMathNodes('公式 $\\text{面积} = a \\times b$。');
  assert.deepEqual(cjkLatexCmd.nodes, [{ type: 'inlineMath', value: '\\text{面积} = a \\times b' }]);

  const multiInline = parseMathNodes('Given $E = mc^2$, $\\alpha + \\beta$ and $O(n \\log n)$.');
  assert.deepEqual(multiInline.nodes, [
    { type: 'inlineMath', value: 'E = mc^2' },
    { type: 'inlineMath', value: '\\alpha + \\beta' },
    { type: 'inlineMath', value: 'O(n \\log n)' },
  ]);

  // Standalone single-line `$$...$$` promotes to display math.
  const singleDisplay = parseMathNodes('Before\n\n$$\\frac{a}{b} = c$$\n\nAfter');
  assert.deepEqual(singleDisplay.nodes, [{ type: 'math', value: '\\frac{a}{b} = c' }]);

  const multiDisplay = parseMathNodes('$$\n\\sum_{i=1}^n i = \\frac{n(n+1)}{2}\n$$');
  assert.deepEqual(multiDisplay.nodes, [{ type: 'math', value: '\\sum_{i=1}^n i = \\frac{n(n+1)}{2}' }]);

  assert.equal(isLikelyInlineMath('100，公式是'), false);
  assert.equal(isLikelyInlineMath('100/月，公式是'), false);
  assert.equal(isLikelyInlineMath('100(含税)，公式是'), false);
  assert.equal(isLikelyInlineMath('\\text{面积} = a \\times b'), true);
  })();

  // renderLatexToHtml renders KaTeX with trust:false and blocks active HTML/script payloads
  (() => {
  const inlineHtml = renderLatexToHtml('x^2 + y^2 = z^2', false, katex.renderToString);
  assert.ok(inlineHtml && inlineHtml.includes('class="katex"'));

  const displayHtml = renderLatexToHtml('\\frac{a}{b}', true, katex.renderToString);
  assert.ok(displayHtml && displayHtml.includes('katex-display'));

  // Untrusted commands and raw HTML tags must never emit clickable links, scripts or event-handler attributes.
  for (const payload of [
    '\\href{javascript:alert(1)}{click}',
    '\\url{javascript:alert(1)}',
    '\\htmlStyle{color:red}{x}',
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
  ]) {
    const html = renderLatexToHtml(payload, false, katex.renderToString);
    assert.ok(typeof html === 'string');
    assert.equal(/<script\b/i.test(html), false, payload);
    assert.equal(/<img\b/i.test(html), false, payload);
    assert.equal(/<a\b/i.test(html), false, payload);
    assert.equal(/<[a-z][^>]*\son[a-z]+\s*=/i.test(html), false, payload);
  }

  // Empty and oversize inputs fail gracefully.
  assert.equal(renderLatexToHtml('   ', false, katex.renderToString), null);
  assert.equal(renderLatexToHtml('x'.repeat(MAX_MATH_SOURCE_LENGTH + 1), false, katex.renderToString), null);
  })();

  // controlled Markdown image guards reject external URLs, traversals and active schemes
  (() => {
  const blockedSrcs = [
    '',
    'https://tracker.example/pixel.png',
    'http://evil.test/a.jpg',
    '//cdn.example/track.gif',
    'javascript:alert(1)',
    'vbscript:msgbox(1)',
    'data:image/svg+xml;base64,PHN2Zy8+',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd.png',
    '/etc/passwd.png',
    '\\windows\\system32\\a.png',
    '../secret.png',
    'docs/../../secret.png',
    'diagram.svg',
    'readme.md',
  ];
  for (const src of blockedSrcs) {
    assert.equal(isAllowedMarkdownImageSrc(src), false, `should block src: ${src}`);
  }

  const allowedSrcs = [
    'cliora-media:img-1',
    'media:m_42',
    'images/architecture.png',
    './preview.webp',
    'assets/shot.jpg',
  ];
  for (const src of allowedSrcs) {
    assert.equal(isAllowedMarkdownImageSrc(src), true, `should allow src: ${src}`);
  }

  assert.equal(isSafeResolvedImageUrl('blob:https://cliora.local/1234'), true);
  assert.equal(isSafeResolvedImageUrl('data:image/png;base64,iVBORw0KGgo='), true);
  assert.equal(isSafeResolvedImageUrl('https://evil.example/a.png'), false);
  assert.equal(isSafeResolvedImageUrl('javascript:alert(1)'), false);
  assert.equal(isSafeResolvedImageUrl('data:image/svg+xml;base64,PHN2Zy8+'), false);
  assert.equal(isSafeResolvedImageUrl('data:text/html;base64,PHNjcmlwdD4='), false);
  })();

  // isUnclosedMermaidFence accurately identifies streaming unclosed mermaid fences
  (() => {
  const unclosed = 'Intro\n```mermaid\ngraph TD\n  A --> B';
  assert.equal(isUnclosedMermaidFence(unclosed, 'graph TD\n  A --> B'), true);

  const closed = 'Intro\n```mermaid\ngraph TD\n  A --> B\n```\nDone.';
  assert.equal(isUnclosedMermaidFence(closed, 'graph TD\n  A --> B'), false);

  const otherUnclosed = '```mermaid\ngraph TD\n  A --> B\n```\n```ts\nconst x = 1;';
  assert.equal(isUnclosedMermaidFence(otherUnclosed, 'graph TD\n  A --> B'), false);
  })();

  // sanitizeSvgTree and sanitizeMermaidSvg enforce strict SVG DOM whitelist
  (() => {
  const styleEl = makeEl(
    'style',
    {},
    [],
    '@import url("https://evil.test/x.css"); .node > rect { fill: url(#grad); background: url(https://evil.test/p.png); } </style><script>alert(1)</script>',
  );
  const foreignObj = makeEl('foreignObject', { width: '100', height: '40' }, [
    makeEl('div', { class: 'nodeLabel', onclick: 'alert(1)' }, [
      makeEl('p', {}, [
        makeEl('span', {}, [], 'Line 1'),
        makeEl('br'),
        makeEl('span', {}, [], 'Line 2'),
      ]),
      makeEl('script', {}, [], 'window.__pwned = 1'),
      makeEl('iframe', { src: 'https://evil.test' }),
      makeEl('a', { href: 'javascript:alert(1)' }, [], 'bad link'),
    ]),
  ]);
  const svg = makeEl('svg', { viewBox: '0 0 200 100', onload: 'alert(1)' }, [
    styleEl,
    makeEl('script', {}, [], 'alert(1)'),
    makeEl('iframe', { srcdoc: '<script>alert(1)</script>' }),
    makeEl('object', { data: 'data:text/html,<script>alert(1)</script>' }),
    makeEl('embed', { src: 'javascript:alert(1)' }),
    makeEl('img', { src: 'https://tracker.test/p.png', onerror: 'alert(1)' }),
    makeEl('g', { id: 'layer1' }, [
      makeEl('path', { d: 'M0 0 L10 10', 'marker-end': 'url(#arrow)', onmouseover: 'alert(2)' }),
      makeEl('use', { href: '#arrow' }),
      makeEl('use', { 'xlink:href': 'javascript:alert(3)' }),
      makeEl('use', { 'xl:href': 'javascript:alert(4)' }),
      makeEl('use', { 'foo:href': 'https://evil.test/x.svg#b' }),
      makeEl('use', { href: 'https://evil.test/x.svg#a' }),
      foreignObj,
    ]),
  ]);

  const sanitized = sanitizeMermaidSvg('<svg></svg>', {
    parseSvg: () => svg,
    serializeSvg: serializeMockEl,
  });

  assert.ok(sanitized && sanitized.startsWith('<svg'));
  assert.equal(/<script|<iframe|<object|<embed|<img|<a\b/i.test(sanitized), false, sanitized);
  assert.equal(/\son(?:load|click|error|mouseover)=/i.test(sanitized), false, sanitized);
  assert.equal(/javascript:|data:text\/html|@import|https:\/\/evil\.test/i.test(sanitized), false, sanitized);
  assert.equal(/xl:href=|foo:href=/i.test(sanitized), false, 'arbitrary *:href unsafe prefixes stripped');
  assert.ok(sanitized.includes('Line 1') && sanitized.includes('<br>') && sanitized.includes('Line 2'), 'foreignObject <br> preserved');
  assert.ok(sanitized.includes('.node > rect'), 'CSS child combinator > preserved');
  assert.equal(styleEl.textContent.includes('<'), false, '< stripped inside <style> preventing </style> breakout');
  assert.ok(sanitized.includes('href="#arrow"'), 'local fragment href preserved');
  assert.ok(sanitized.includes('url(#grad)'), 'local gradient url preserved');
  assert.ok(sanitized.includes('marker-end="url(#arrow)"'), 'local marker-end preserved');

  // Non-SVG root and missing runtime fail closed.
  assert.equal(sanitizeSvgTree(makeEl('div')), false);
  assert.equal(sanitizeMermaidSvg('<svg></svg>'), null);
  const cleanedCss = sanitizeSvgStyleText('@import "x"; .a > .b { background: url(https://a/b); mask: url(#m); } </style><img src=x>');
  assert.equal(cleanedCss.includes('https://'), false);
  assert.equal(cleanedCss.includes('<'), false);
  assert.ok(cleanedCss.includes('.a > .b'));
  })();

  // acpHighlight supports extended language suite, preserves text and enforces HIGHLIGHT_LIMIT
  await (async() => {
  const expectedAliases = [
    ['c', 'c'],
    ['cpp', 'cpp'],
    ['c++', 'cpp'],
    ['java', 'java'],
    ['cs', 'csharp'],
    ['c#', 'csharp'],
    ['kt', 'kotlin'],
    ['kotlin', 'kotlin'],
    ['swift', 'swift'],
    ['rb', 'ruby'],
    ['ruby', 'ruby'],
    ['php', 'php'],
    ['dockerfile', 'dockerfile'],
    ['docker', 'dockerfile'],
    ['diff', 'diff'],
    ['patch', 'diff'],
    ['md', 'markdown'],
    ['markdown', 'markdown'],
    ['ini', 'ini'],
    ['env', 'ini'],
    ['dotenv', 'ini'],
    ['ps1', 'powershell'],
  ];
  for (const [alias, canonical] of expectedAliases) {
    assert.equal(highlightLanguage(alias), canonical, `alias ${alias}`);
  }
  assert.equal(highlightLanguage('unknown-lang-xyz'), null);

  const samples = [
    ['c', 'int main(void) {\n  return 0;\n}'],
    ['cpp', 'std::vector<int> values = {1, 2, 3};'],
    ['java', 'public class App {\n  String name = "cliora";\n}'],
    ['csharp', 'public record Item(string Title, int Count);'],
    ['kotlin', 'fun greet(name: String): String = "Hi $name"'],
    ['swift', 'struct Point {\n  let x: Int = 1\n}'],
    ['ruby', 'def greet(name)\n  puts "hello"\nend'],
    ['php', '<?php\nclass User {\n  public function id(): int { return 1; }\n}'],
    ['dockerfile', 'FROM node:22-alpine\nRUN npm ci\nCOPY . .'],
    ['diff', '--- a/file.ts\n+++ b/file.ts\n@@ -1 +1 @@\n-old\n+new'],
    ['markdown', '# Title\n\n**bold** text'],
    ['ini', '[server]\nPORT=8080\n# comment'],
  ];

  for (const [lang, code] of samples) {
    const runs = await highlight(code, lang);
    assert.ok(Array.isArray(runs) && runs.length > 0, `expected runs for ${lang}`);
    assert.equal(runs.map((run) => run.text).join(''), code, `text round-trip for ${lang}`);
    assert.ok(runs.some((run) => run.className.includes('tok-')), `expected tok-* classes for ${lang}`);
  }

  // Oversize code blocks stay unhighlighted.
  const oversize = 'const x = 1;\n'.repeat(Math.ceil((HIGHLIGHT_LIMIT + 100) / 13));
  assert.ok(oversize.length > HIGHLIGHT_LIMIT);
  assert.equal(await highlight(oversize, 'ts'), null);
  })();
});
