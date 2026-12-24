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

test('mobile-app/src/i18n/mobileI18n.tsx avoids desktop catalog import and maintains zh/en key and placeholder parity', () => {
  const source = readFileSync(new URL('mobile-app/src/i18n/mobileI18n.tsx', root), 'utf8');
  assert.equal(
    source.includes('@cliora/i18n/catalog'),
    false,
    'mobileI18n.tsx must not import the desktop @cliora/i18n/catalog bundle',
  );
  const zhMatch = source.match(/const zhMessages = \{([\s\S]*?)\n\} as const;/);
  const enMatch = source.match(/const enMessages: Record<MobileMessageKey, string> = \{([\s\S]*?)\n\};/);
  assert.ok(zhMatch && enMatch, 'zhMessages and enMessages declarations must be present in mobileI18n.tsx');

  const parseEntries = (block) => {
    const map = new Map();
    for (const match of block.matchAll(/^\s*'([^']+)':\s*(['"])((?:\\.|(?!\2).)*)\2,/gm)) {
      map.set(match[1], match[3]);
    }
    return map;
  };
  const placeholders = (text) => [...String(text).matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)].map((match) => match[1]).sort();

  const zhMap = parseEntries(zhMatch[1]);
  const enMap = parseEntries(enMatch[1]);
  assert.ok(zhMap.size > 200, 'mobileI18n.tsx zhMessages entries were not parsed');
  assert.deepEqual(
    [...zhMap.keys()].filter((key) => !enMap.has(key)),
    [],
    'mobileI18n zhMessages has keys missing from enMessages',
  );
  assert.deepEqual(
    [...enMap.keys()].filter((key) => !zhMap.has(key)),
    [],
    'mobileI18n enMessages has keys missing from zhMessages',
  );
  for (const [key, zhValue] of zhMap) {
    assert.deepEqual(
      placeholders(enMap.get(key)),
      placeholders(zhValue),
      `mobileI18n.${key} 的插值参数不一致`,
    );
  }
});
