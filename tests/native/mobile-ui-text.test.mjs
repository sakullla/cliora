import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { parseSync } from 'vite';

/*
 * Everything a person reads on the phone comes from the dictionaries in mobile-app/src/i18n. This finds text that
 * is written into a component: Chinese anywhere in the code, and words in JSX, in the attributes that are shown or
 * read aloud, and in messages. It also finds keys that nothing uses.
 */
const root = new URL('../../mobile-app/src/', import.meta.url);
const files = readdirSync(root, { recursive: true }).map((name) => name.replaceAll('\\', '/'))
  .filter((name) => /\.tsx?$/.test(name));
const read = (name) => readFileSync(new URL(name, root), 'utf8');

/** Names that are the same in every language. */
const NAMES = new Set(['Cliora', 'Git', 'HEAD', 'YOLO', 'ACP', 'SSH', 'Ctrl', 'Esc', 'Tab', 'Enter']);
const SHOWN = new Set([
  'title', 'label', 'note', 'detail', 'placeholder', 'aria-label', 'aria-description', 'aria-valuetext', 'alt', 'text', 'subtitle',
]);
const SAYS = /^(?:onToast|showToast|notify|setError|setNotice|setProblem|setRemoveError)$/;
/** A sentence of the desktop that is compared with and never shown, and the own name of a language. */
const COMPARED = new Set(['当前轮次仍在运行', '中文']);

const hasWords = (text) => !/^\w+:\/\//.test(text) && !COMPARED.has(text) && /[A-Za-z]{2}|[\u3400-\u9fff]/.test(text)
  && !text.split(/[\s·/+]+/).filter(Boolean).every((word) => NAMES.has(word) || !/[A-Za-z\u3400-\u9fff]/.test(word));

const HAN = /[\u3400-\u9fff]/;

export function hardCodedText(name, code) {
  const { program, errors } = parseSync(name, code);
  assert.deepEqual(errors, [], name);
  const found = new Set();
  const report = (node, text) => found.add(`${name}:${code.slice(0, node.start).split('\n').length} ${text.trim()}`);
  const textOf = (node) => (node.type === 'TemplateLiteral' ? node.quasis.map(({ value }) => value.cooked ?? '').join(' ')
    : node.type === 'Literal' && typeof node.value === 'string' ? node.value : null);
  /** The literals an expression can turn into: `a ? 'x' : 'y'`, `a || 'x'`, `x ${a}`. */
  const literals = (node) => {
    switch (node?.type) {
      case 'Literal':
      case 'TemplateLiteral': return textOf(node) === null ? [] : [node];
      case 'ConditionalExpression': return [...literals(node.consequent), ...literals(node.alternate)];
      case 'LogicalExpression': return [...(node.operator === '&&' ? [] : literals(node.left)), ...literals(node.right)];
      case 'BinaryExpression': return node.operator === '+' ? [...literals(node.left), ...literals(node.right)] : [];
      case 'ParenthesizedExpression':
      case 'JSXExpressionContainer': return literals(node.expression);
      default: return [];
    }
  };
  const check = (node) => {
    for (const item of literals(node)) if (hasWords(textOf(item))) report(item, textOf(item));
  };
  const visit = (node, parent) => {
    if (Array.isArray(node)) return node.forEach((item) => visit(item, parent));
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'JSXText' && hasWords(node.value)) report(node, node.value);
    else if (node.type === 'JSXExpressionContainer' && parent?.type !== 'JSXAttribute') check(node);
    else if (node.type === 'JSXAttribute' && SHOWN.has(node.name.name)) check(node.value);
    else if (node.type === 'CallExpression' && SAYS.test(node.callee.name ?? '')) check(node.arguments[0]);
    else if (HAN.test(textOf(node) ?? '') && !COMPARED.has(textOf(node))) report(node, textOf(node));
    for (const [key, value] of Object.entries(node)) if (value && typeof value === 'object' && key !== 'parent') visit(value, node);
  };
  visit(program, null);
  return [...found];
}

test('the rule finds written text and leaves names, keys and codes alone', () => {
  const bad = [
    '<p>Not connected</p>', '<p>未连接</p>', "<p>{ok ? 'Done' : t('x')}</p>", '<Row title="Rename" />',
    "<button aria-label={open ? 'Close' : t('x')} />", '<input placeholder={`Search ${name}`} />',
    "onToast('Copied')", "setError(message || 'Failed')", "const label = '重试'", 'const label = `共 ${n} 项`',
  ];
  for (const code of bad) assert.equal(hardCodedText('a.tsx', code).length, 1, code);
  const good = [
    "<p>{t('home.title')}</p>", '<Row title={t("x")} testId="settings-row" />', '<p className="wide">Git</p>', '<p>· +{n}</p>',
    "onToast(t('x'))", "if (code === 'rpc_timeout') run()", '<p>{`${a} · ${b}`}</p>', '// 注释', "<Page kind={open ? 'chat' : 'list'} />",
  ];
  for (const code of good) assert.deepEqual(hardCodedText('a.tsx', code), [], code);
});

test('mobile components take their text from the dictionaries', () => {
  const parts = files.filter((name) => name === 'App.tsx' || name.startsWith('components/'));
  assert.ok(parts.length > 40, `only ${parts.length} files were found`);
  assert.deepEqual(parts.flatMap((name) => hardCodedText(name, read(name))), []);
});

test('every key of the mobile dictionaries is used', () => {
  const code = files.filter((name) => !name.startsWith('i18n/areas/')).map(read).join('\n');
  // t(`conn.reason.${code}`): the prefix stands for all of its keys.
  const prefixes = [...code.matchAll(/`([a-z]\w*(?:\.\w+)*\.)\$\{/gi)].map((match) => match[1]);
  const keys = files.filter((name) => name.startsWith('i18n/areas/'))
    .flatMap((name) => [...read(name).matchAll(/^ {2}'([^']+)':/gm)].map((match) => match[1]));
  assert.ok(keys.length > 500, `only ${keys.length} keys were found`);
  const unused = new Set(keys.filter((key) => !code.includes(`'${key}'`) && !prefixes.some((prefix) => key.startsWith(prefix))));
  assert.deepEqual([...unused], []);
});
