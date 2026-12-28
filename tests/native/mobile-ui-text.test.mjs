import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { parseSync } from 'vite';

/*
 * Everything a person reads on the phone comes from the dictionaries in mobile-app/src/i18n. This finds text that
 * is written into a component: Chinese anywhere in the code, and words in JSX, in the attributes and object
 * properties that are shown or read aloud, and in messages, also when they pass through a variable of the file. The
 * same places must not get the raw words of a failure (`error.message`); useErrorText has the words for it. It also
 * finds keys that nothing uses.
 *
 * Variables are followed by their name inside one file. Text that a function returns or that comes from another file
 * is not followed.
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
const SAYS = /^(?:onToast|showToast|notify|report|set\w*(?:Error|Notice|Problem|Note))$/;
/** Names of a failure, besides what `catch` and `normalizeCommandError` name. */
const FAILURE = /^(?:e|ex|err|error|failure|norm|cause)$/;
/** A sentence of the desktop that is compared with and never shown, and the own name of a language. */
const COMPARED = new Set(['当前轮次仍在运行', '中文', 'English']);

/** A key of the dictionaries, which a table may hold for `t`. */
const KEY = /^[a-z]\w*(?:\.\w+)+$/;

const hasWords = (text) => !/^\w+:\/\//.test(text) && !KEY.test(text) && !COMPARED.has(text) && /[A-Za-z]{2}|[\u3400-\u9fff]/.test(text)
  && !text.split(/[\s·/+]+/).filter(Boolean).every((word) => NAMES.has(word) || !/[A-Za-z]{2}|[\u3400-\u9fff]/.test(word));

const HAN = /[\u3400-\u9fff]/;

export function hardCodedText(name, code) {
  const { program, errors } = parseSync(name, code);
  assert.deepEqual(errors, [], name);
  const found = new Set();
  const report = (node, text) => found.add(`${name}:${code.slice(0, node.start).split('\n').length} ${text.trim()}`);
  const nameOf = (key) => key?.name ?? key?.value;

  /** What every variable of the file is given, by name, and the names that hold a failure. */
  const given = new Map();
  const failures = new Set();
  const note = (target, value) => {
    if (target?.type !== 'Identifier' || !value) return;
    given.set(target.name, [...(given.get(target.name) ?? []), value]);
    if (value.type === 'CallExpression' && value.callee.name === 'normalizeCommandError') failures.add(target.name);
  };
  const collect = (node) => {
    if (Array.isArray(node)) return node.forEach(collect);
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'VariableDeclarator') note(node.id, node.init);
    else if (node.type === 'AssignmentExpression') note(node.left, node.right);
    else if (node.type === 'AssignmentPattern') note(node.left, node.right);
    else if (node.type === 'CatchClause' && node.param?.type === 'Identifier') failures.add(node.param.name);
    else if (node.type === 'CallExpression' && nameOf(node.callee.property) === 'catch') {
      const param = node.arguments[0]?.params?.[0];
      if (param?.type === 'Identifier') failures.add(param.name);
    }
    for (const [key, value] of Object.entries(node)) if (value && typeof value === 'object' && key !== 'parent') collect(value);
  };
  collect(program);

  const bare = (node) => (/^(?:ParenthesizedExpression|TSAsExpression|TSNonNullExpression|TSSatisfiesExpression|ChainExpression)$/.test(node?.type)
    ? bare(node.expression) : node);
  const isFailure = (node) => {
    const value = bare(node);
    if (value?.type === 'CallExpression') return value.callee.name === 'normalizeCommandError';
    return value?.type === 'Identifier' && (failures.has(value.name) || FAILURE.test(value.name));
  };
  /** The words of a failure as they came: `err.message`, `String(err)`, `result.failedErrors[0]`. */
  const isRaw = (node) => {
    if (node.type === 'CallExpression') return node.callee.name === 'String' && isFailure(node.arguments[0]);
    if (node.type !== 'MemberExpression') return false;
    if (nameOf(node.property) === 'message') return isFailure(node.object);
    const list = node.computed ? bare(node.object) : null;
    return nameOf(list?.property) === 'failedErrors' || list?.name === 'failedErrors';
  };
  const textOf = (node) => (node.type === 'TemplateLiteral' ? node.quasis.map(({ value }) => value.cooked ?? '').join(' ')
    : node.type === 'Literal' && typeof node.value === 'string' ? node.value : null);
  /**
   * The literals and raw failures an expression can turn into: `a ? 'x' : 'y'`, `a || 'x'`, `x ${a}`, a variable that
   * is given one of these, an entry of an object or a list. `seen` ends a variable that is made from itself.
   */
  const sources = (node, seen = new Set()) => {
    const all = (...nodes) => nodes.flatMap((item) => sources(item, seen));
    if (!node) return [];
    if (isRaw(node)) return [node];
    switch (node.type) {
      case 'Literal': return textOf(node) === null ? [] : [node];
      case 'TemplateLiteral': return [node, ...all(...node.expressions)];
      case 'ConditionalExpression': return all(node.consequent, node.alternate);
      case 'LogicalExpression': return node.operator === '&&' ? all(node.right) : all(node.left, node.right);
      case 'BinaryExpression': return node.operator === '+' ? all(node.left, node.right) : [];
      case 'Identifier': return seen.has(node.name) ? []
        : (given.get(node.name) ?? []).flatMap((value) => sources(value, new Set([...seen, node.name])));
      case 'MemberExpression': {
        const holder = bare(node.object);
        if (holder?.type !== 'Identifier' || seen.has(holder.name)) return [];
        const inner = new Set([...seen, holder.name]);
        return (given.get(holder.name) ?? []).map(bare).flatMap((value) => (
          value.type === 'ArrayExpression' ? value.elements
            : value.type !== 'ObjectExpression' ? []
              : value.properties.filter((item) => item.type === 'Property' && (node.computed || nameOf(item.key) === nameOf(node.property)))
                .map((item) => item.value)
        )).flatMap((value) => sources(value, inner));
      }
      case 'ParenthesizedExpression':
      case 'TSAsExpression':
      case 'TSNonNullExpression':
      case 'TSSatisfiesExpression':
      case 'ChainExpression':
      case 'JSXExpressionContainer': return all(node.expression);
      default: return [];
    }
  };
  const check = (node) => {
    for (const item of sources(node)) {
      if (isRaw(item)) report(item, code.slice(item.start, item.end));
      else if (hasWords(textOf(item))) report(item, textOf(item));
    }
  };
  const visit = (node, parent) => {
    if (Array.isArray(node)) return node.forEach((item) => visit(item, parent));
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'JSXText' && hasWords(node.value)) report(node, node.value);
    else if (node.type === 'JSXExpressionContainer' && parent?.type !== 'JSXAttribute') check(node);
    else if (node.type === 'JSXAttribute' && SHOWN.has(node.name.name)) check(node.value);
    else if (node.type === 'CallExpression' && SAYS.test(node.callee.name ?? '')) node.arguments.forEach(check);
    else if (node.type === 'Property' && parent?.type === 'ObjectExpression' && SHOWN.has(nameOf(node.key))) check(node.value);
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
    // Object properties, as in the entries of a menu.
    "const actions = [{ id: 'rename', label: 'Rename session' }]", "open({ title: ok ? 'Saved' : t('x') })", "setProblem({ key, text: 'It failed' })",
    // Through a variable, a default, or a table.
    "const label = 'Rename session'; const row = <p>{label}</p>", "let text; text = 'Try again'; onToast(text)",
    "const name = open ? 'Close' : t('x'); const row = <Row title={name} />", "function Row({ label = 'Rename' }) { return <p>{label}</p>; }",
    "const WORDS = { ok: 'Saved' }; const row = <p>{WORDS[state]}</p>", "const text = 'Saved'; onToast(text as string)",
    // Any argument of a message.
    "report(null, 'It failed')", "report(key, message ?? 'It failed')", "setSendError('It failed')",
    // The words of a failure as they came.
    'onToast(err.message)', 'try { run(); } catch (reason) { setError(reason.message); }', 'run().catch((reason) => onToast(reason.message))',
    'const norm = normalizeCommandError(x); onToast(norm.message)', 'const said = normalizeCommandError(x); report(null, said.message)',
    'onToast((err as Error).message)', 'onToast(String(err))', 'setProblem({ key, text: `${title}: ${err.message}` })',
    'const text = err.message; const row = <p>{text}</p>', '<p>{error?.message}</p>', "report(failed, result.failedErrors[0] ?? t('x'))",
  ];
  for (const code of bad) assert.equal(hardCodedText('a.tsx', code).length, 1, code);
  const good = [
    "<p>{t('home.title')}</p>", '<Row title={t("x")} testId="settings-row" />', '<p className="wide">Git</p>', '<p>· +{n}</p>', "<Row label=\"Ctrl+A\" />",
    "onToast(t('x'))", "if (code === 'rpc_timeout') run()", '<p>{`${a} · ${b}`}</p>', '// 注释', "<Page kind={open ? 'chat' : 'list'} />",
    "const actions = [{ id: 'rename', label: t('x') }]", "const KINDS = [{ kind: 'done', label: 'settings.done' }]", "const KEYS = { ok: 'home.title' } as const; const row = <p>{t(KEYS[state])}</p>",
    "const mode = 'wide'; const row = <p className={mode}>{t('x')}</p>", "send({ kind: 'cancel' })", "type Row = { label: 'one' | 'two' }",
    'onToast(errorText(err))', 'const { message } = item; const row = <p>{message}</p>', '<p>{item.message}</p>', 'setError(refused.message)',
    "if (norm.message.includes('Not connected')) run()", 'let a = b; a = a + c; onToast(a)',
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
