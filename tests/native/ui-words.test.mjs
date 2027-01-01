import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { translationResources } from '../../src/i18n/catalog.ts';

/**
 * The words of the desktop interface, checked on every entry of both languages. An internal word or an
 * English "worktree" in Chinese needs an entry of its own in the lists below, with the reason.
 */
const root = new URL('../../src/', import.meta.url);

function entries(language) {
  const found = [];
  const visit = (node, path) => {
    for (const [key, value] of Object.entries(node)) {
      const at = path ? `${path}.${key}` : key;
      if (value && typeof value === 'object') visit(value, at);
      else found.push([at, String(value)]);
    }
  };
  visit(translationResources[language].translation, '');
  return found;
}

/** Names of the code. A person reads task relations, messages, team, verification, owned paths and environment variables. */
const INTERNAL = [
  ['DAG', /\bdag\b/i], ['Mailbox', /mail\s?box/i], ['Mission Control', /mission\s+control/i], ['门禁', /门禁/],
  ['ownedPaths', /owned_?paths/i], ['CLI env', /\bcli\s+env\b/i],
];
/** One line for each exception: language and key, the exact part that may stand there, and why. Nothing is let through by a pattern. */
const ALLOWED = [];
const WORKTREE = /work\s?trees?/i;
/** Chinese entries that quote a command or a path of Git as it is typed. */
const WORKTREE_ALLOWED = [];

function problems(language, words, allowed) {
  return entries(language).flatMap(([key, text]) => {
    const own = allowed.filter((item) => item.key === `${language}:${key}`);
    const rest = own.reduce((left, item) => left.replaceAll(item.part, ''), text.replace(/\{\{[^}]*\}\}/g, ''));
    return words.filter(([, pattern]) => pattern.test(rest)).map(([word]) => `${language}:${key} says ${word}: ${text}`);
  });
}

test('no entry of either language uses an internal word', () => {
  assert.ok(entries('zh').length > 7000 && entries('en').length > 7000);
  for (const language of ['zh', 'en']) assert.deepEqual(problems(language, INTERNAL, ALLOWED), []);
});

test('Chinese says 工作树 throughout', () => {
  assert.deepEqual(problems('zh', [['worktree', WORKTREE]], WORKTREE_ALLOWED), []);
});

test('each exception names an entry that needs it, and why', () => {
  const texts = new Map(['zh', 'en'].flatMap((language) => entries(language).map(([key, text]) => [`${language}:${key}`, text])));
  for (const { key, part, why } of [...ALLOWED, ...WORKTREE_ALLOWED]) assert.ok(texts.get(key)?.includes(part) && why, key);
});

test('the check finds each word, also inside a sentence', () => {
  const hits = (text) => INTERNAL.filter(([, pattern]) => pattern.test(text)).map(([word]) => word);
  for (const [text, word] of [['查看 DAG 关系', 'DAG'], ['the task dag', 'DAG'], ['Mailbox 已满', 'Mailbox'], ['Open Mission Control', 'Mission Control'], ['等待门禁', '门禁'],
    ['填写 ownedPaths', 'ownedPaths'], ['owned_paths', 'ownedPaths'], ['设置 CLI env', 'CLI env']]) assert.deepEqual(hits(text), [word], text);
  for (const text of ['CLI environment', 'diagram', '负责路径']) assert.deepEqual(hits(text), [], text);
  assert.ok(WORKTREE.test('新建 Worktree') && WORKTREE.test('git worktree'));
});

export function unusedEntries() {
  const code = readdirSync(root, { recursive: true }).map((name) => name.replaceAll('\\', '/'))
    .filter((name) => /\.tsx?$/.test(name) && !name.startsWith('i18n/locales/')).map((name) => readFileSync(new URL(name, root), 'utf8')).join('\n');
  const names = new Set(code.match(/[A-Za-z_]\w*/g));
  // `group.name_${value}` and 'group.name_' + value use every entry that begins alike.
  const begun = new Set([...code.matchAll(/([\w.]+)\$\{/g), ...code.matchAll(/['"]([\w.]+)['"]\s*\+/g)].map((match) => match[1]));
  const groups = [...begun].filter((item) => item.replace(/\.$/, '').includes('.'));
  const starts = [...begun].map((item) => item.slice(item.lastIndexOf('.') + 1)).filter((item) => item.length > 2);
  // `${table[state]}Short` adds an ending to a name that stands elsewhere.
  const ends = [...new Set([...code.matchAll(/\$\{[^}]*\}([A-Z]\w+)`/g)].map((match) => match[1]))];
  const known = new Set(entries('zh').map(([key]) => key));
  return [...known].filter((key) => {
    const name = key.replace(/_(?:zero|one|two|few|many|other)$/, '');
    const last = name.slice(name.lastIndexOf('.') + 1);
    const built = ends.some((end) => name.endsWith(end) && (known.has(name.slice(0, -end.length)) || groups.some((item) => name.startsWith(item))));
    return !names.has(last) && !built && !groups.some((item) => key.startsWith(item)) && !starts.some((item) => last.startsWith(item));
  });
}

test('the short words beside a configuration exist for each of its states', () => {
  for (const language of ['zh', 'en']) for (const state of ['Pending', 'External', 'Unconfirmed']) {
    assert.ok(translationResources[language].translation.tools.workspace[`state${state}Short`], `${language} ${state}`);
  }
});

test('every entry the code names exists in both languages', () => {
  const groups = Object.keys(translationResources.zh.translation).join('|');
  const named = new RegExp(`['"\`]((?:${groups})(?:\\.\\w+)+)['"\`]`, 'g');
  for (const language of ['zh', 'en']) {
    const keys = entries(language).map(([key]) => key);
    // A plural is named without its form, and a group of entries without the last part.
    const known = new Set(keys.flatMap((key) => [key, key.replace(/_(?:zero|one|two|few|many|other)$/, ''), ...key.split('.').map((_, index, parts) => parts.slice(0, index + 1).join('.'))]));
    const missing = readdirSync(root, { recursive: true }).map((name) => name.replaceAll('\\', '/')).filter((name) => /\.tsx?$/.test(name) && !name.startsWith('i18n/'))
      .flatMap((name) => [...readFileSync(new URL(name, root), 'utf8').matchAll(named)].map((match) => match[1]).filter((key) => !known.has(key)).map((key) => `${language}: ${name} names ${key}`));
    assert.deepEqual(missing, []);
  }
});

test('every entry is named somewhere in the code', () => {
  assert.deepEqual(unusedEntries(), []);
});
