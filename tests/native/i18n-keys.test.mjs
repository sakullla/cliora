import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { statusTable } from '../../src/lib/statusTone.ts';
import { translationResources } from '../../src/i18n/catalog.ts';

const root = new URL('../../', import.meta.url);
const languages = ['zh', 'en'];
const modules = Object.keys(translationResources.zh.translation);
const bundles = Object.fromEntries(languages.map(language => [language, translationResources[language].translation]));

function leafPaths(node, prefix = '') {
  const paths = [];
  for (const [key, value] of Object.entries(node)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === 'object') paths.push(...leafPaths(value, path));
    else paths.push(path);
  }
  return paths;
}

function resolve(bundle, key) {
  let node = bundle;
  for (const part of key.split('.')) {
    if (!node || typeof node !== 'object' || !Object.hasOwn(node, part)) return undefined;
    node = node[part];
  }
  return node;
}

// i18next resolves `t('a.b', { count })` through the plural forms `a.b_one` / `a.b_other`.
function hasLeaf(bundle, key) {
  if (typeof resolve(bundle, key) === 'string') return true;
  return ['zero', 'one', 'two', 'few', 'many', 'other'].some((form) => typeof resolve(bundle, `${key}_${form}`) === 'string');
}

function sourceFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = new URL(entry.name + (entry.isDirectory() ? '/' : ''), dir);
    if (entry.isDirectory()) files.push(...sourceFiles(path));
    else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) files.push(path);
  }
  return files;
}

const srcRoot = new URL('src/', root);
const references = [];
for (const file of sourceFiles(srcRoot)) {
  if (file.href.includes('/src/i18n/locales/')) continue;
  const text = readFileSync(file, 'utf8');
  const where = (index) => `${file.href.slice(root.href.length)}:${text.slice(0, index).split('\n').length}`;
  for (const match of text.matchAll(/\bt\(\s*(['"])([^'"\n]+)\1/g)) {
    // `t('a.b.' + value)` names a prefix object, like a template key.
    const key = match[2];
    if (key.endsWith('.')) references.push({ kind: 'prefix', key: key.slice(0, -1), at: where(match.index) });
    else references.push({ kind: 'literal', key, at: where(match.index) });
  }
  for (const match of text.matchAll(/\bi18nKey=(['"])([^'"\n]+)\1/g)) references.push({ kind: 'literal', key: match[2], at: where(match.index) });
  for (const match of text.matchAll(/\bt\(\s*`([^`]*)`/g)) {
    const template = match[1];
    const dynamic = template.indexOf('${');
    if (dynamic === -1) {
      references.push({ kind: 'literal', key: template, at: where(match.index) });
      continue;
    }
    const prefix = template.slice(0, dynamic).replace(/\.[^.]*$/, '');
    if (prefix) references.push({ kind: 'prefix', key: prefix, at: where(match.index) });
  }
}

test('zh and en declare the same key paths in every registered runtime module', () => {
  assert.deepEqual(Object.keys(bundles.zh).sort(), Object.keys(bundles.en).sort());
  const gaps = [];
  for (const name of modules) {
    const zh = new Set(leafPaths(bundles.zh[name]));
    const en = new Set(leafPaths(bundles.en[name]));
    for (const path of zh) if (!en.has(path)) gaps.push(`en is missing ${name}.${path}`);
    for (const path of en) if (!zh.has(path)) gaps.push(`zh is missing ${name}.${path}`);
  }
  assert.deepEqual(gaps, []);
});

test('every status badge label exists in both languages', () => {
  const missing = [];
  for (const [domain, states] of Object.entries(statusTable)) {
    for (const [state, { labelKey }] of Object.entries(states)) {
      for (const language of languages) if (!hasLeaf(bundles[language], labelKey)) missing.push(`${language}: ${domain}.${state} -> ${labelKey}`);
    }
  }
  assert.deepEqual(missing, []);
});

test('every literal key used in src exists in both languages', () => {
  assert.ok(references.filter((item) => item.kind === 'literal').length > 100, 'literal t() keys were not found');
  assert.ok(references.some((item) => item.kind === 'prefix'), 'template t() keys were not found');

  const missing = [];
  for (const { kind, key, at } of references) {
    for (const language of languages) {
      const bundle = bundles[language];
      if (kind === 'literal') {
        if (!hasLeaf(bundle, key)) missing.push(`${language}: ${key} (${at})`);
      } else {
        const node = resolve(bundle, key);
        if (!node || typeof node !== 'object') missing.push(`${language}: ${key}.* (${at})`);
      }
    }
  }
  assert.deepEqual(missing, []);
});

test('MCP parse diagnostics and transport names are defined for every dynamic key in both languages', () => {
  // These are built as `tools.mcp.parseIssue.<issue>` / `tools.mcp.transportName.<transport>` at run time,
  // so the literal-key scan above cannot see them.
  const issues = ['serverInvalid', 'argsInvalid', 'envInvalid', 'headersInvalid', 'cwdInvalid', 'transportUnknown', 'fieldUnknown'];
  const transports = ['stdio', 'http', 'sse'];
  const missing = [];
  for (const language of languages) {
    const bundle = bundles[language];
    for (const issue of issues) if (!hasLeaf(bundle, `tools.mcp.parseIssue.${issue}`)) missing.push(`${language}: parseIssue.${issue}`);
    for (const transport of transports) {
      if (!hasLeaf(bundle, `tools.mcp.transportName.${transport}`)) missing.push(`${language}: transportName.${transport}`);
    }
    if (resolve(bundle, 'tools.mcp.parseIssue.cwdUnsupported') !== undefined) missing.push(`${language}: stale cwdUnsupported`);
  }
  assert.deepEqual(missing, []);
});

test('zh and en declare matching sessions.acp* keys, placeholders, and conversation code references', () => {
  const zhSessions = bundles.zh.sessions;
  const enSessions = bundles.en.sessions;
  const acpKeys = (bundle) => Object.keys(bundle).filter((key) => key.startsWith('acp')).sort();
  const placeholders = (text) => [...String(text).matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)].map((match) => match[1]).sort();
  const zhKeys = acpKeys(zhSessions);
  const enKeys = acpKeys(enSessions);
  assert.ok(zhKeys.length > 0);
  assert.deepEqual(zhKeys.filter((key) => !enKeys.includes(key)), [], 'zh 有而 en 缺少的 acp 文案');
  assert.deepEqual(enKeys.filter((key) => !zhKeys.includes(key)), [], 'en 有而 zh 缺少的 acp 文案');
  for (const key of zhKeys) {
    assert.deepEqual(placeholders(enSessions[key]), placeholders(zhSessions[key]), `sessions.${key} 的插值参数不一致`);
  }
});

test('zh and en declare matching settings.mobileRemote placeholders', () => {
  const placeholders = (text) => [...String(text).matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)].map((match) => match[1]).sort();
  const zhRemote = bundles.zh.settings.mobileRemote;
  const enRemote = bundles.en.settings.mobileRemote;
  assert.ok(zhRemote && enRemote, 'settings.mobileRemote must exist in both zh and en');
  const zhPaths = leafPaths(zhRemote).sort();
  const enPaths = leafPaths(enRemote).sort();
  assert.deepEqual(zhPaths, enPaths, 'settings.mobileRemote keys must match between zh and en');
  for (const path of zhPaths) {
    assert.deepEqual(
      placeholders(resolve(enRemote, path)),
      placeholders(resolve(zhRemote, path)),
      `settings.mobileRemote.${path} 的插值参数不一致`,
    );
  }
});

test('the mobile catalog is split by screen, has no desktop catalog and keeps zh/en keys and placeholders equal', async () => {
  const areaRoot = new URL('mobile-app/src/i18n/areas/', root);
  const provider = readFileSync(new URL('mobile-app/src/i18n/mobileI18n.tsx', root), 'utf8');
  assert.doesNotMatch(provider, /@cliora\//, 'the provider must not load desktop modules');
  const placeholders = (text) => [...String(text).matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)].map((match) => match[1]).sort();

  const owner = new Map();
  const problems = [];
  for (const entry of readdirSync(areaRoot).sort()) {
    const area = entry.replace(/\.ts$/, '');
    const source = readFileSync(new URL(entry, areaRoot), 'utf8');
    if (/^import /m.test(source)) problems.push(`${area} imports a module`);
    for (const language of ['Zh', 'En']) {
      if (!provider.includes(`...${area}${language},`)) problems.push(`mobileI18n.tsx does not merge ${area}${language}`);
    }
    const words = await import(new URL(entry, areaRoot));
    const zh = words[`${area}Zh`];
    const en = words[`${area}En`];
    assert.ok(zh && en, `${entry} must export ${area}Zh and ${area}En`);
    // A repeated key in one object literal is a TypeScript error; across files the last one would win silently.
    for (const key of Object.keys(zh)) {
      if (owner.has(key)) problems.push(`${key} is in ${owner.get(key)} and ${area}`);
      owner.set(key, area);
      if (typeof en[key] !== 'string' || !en[key]) problems.push(`en is missing ${key} (${area})`);
      else if (placeholders(en[key]).join() !== placeholders(zh[key]).join()) problems.push(`placeholders differ: ${key} (${area})`);
    }
    for (const key of Object.keys(en)) if (!Object.hasOwn(zh, key)) problems.push(`zh is missing ${key} (${area})`);
  }
  assert.deepEqual(problems, []);
  assert.ok(owner.size > 200, 'the mobile words were not found');
});
