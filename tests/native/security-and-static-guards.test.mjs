import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { dirname, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, parseSync, transformWithOxc } from 'vite';
import { checkRepository, findPrivate } from '../../scripts/check-privacy.mjs';
import {
  browserLocale,
  captureLanguage,
  captureText,
  captureViewport,
  localeOut,
  localeSuffix,
  openPage,
  previousCaptureCleanup,
  resolveCaptureDensity,
  resolveCaptureLocales,
} from '../../scripts/capture-ready.mjs';
import { retryPlan } from '../../scripts/ui-test-report.mjs';
import { maskPlainSecrets } from '../../src/features/prompts/plainSecrets.ts';
import { acpFailureCause } from '../../src/features/sessions/acpSession.ts';
import { loadApp } from '../ui/loadApp.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const readSrc = (file) => readFileSync(new URL(`../../src/${file}`, import.meta.url), 'utf8');

test('desktop WebView CSP keeps scripts strict while allowing xterm styles and local blob images', async () => {
  const config = JSON.parse(await readFile('src-tauri/tauri.conf.json', 'utf8'));
  const security = config.app.security;
  const directives = Object.fromEntries(
    security.csp.split(';').map((part) => part.trim()).filter(Boolean).map((part) => {
      const [name, ...values] = part.split(/\s+/);
      return [name, values];
    }),
  );

  assert.ok(directives['style-src']?.includes("'unsafe-inline'"), 'style-src must allow xterm injected <style> elements');
  const disabled = security.dangerousDisableAssetCspModification;
  assert.ok(disabled === true || (Array.isArray(disabled) && disabled.includes('style-src')), 'Tauri must not add a style-src nonce');

  const scripts = directives['script-src'] ?? directives['default-src'];
  assert.ok(!scripts.includes("'unsafe-inline'") && !scripts.includes("'unsafe-eval'"));
  assert.notEqual(security.dangerousDisableAssetCspModification, true);

  const images = directives['img-src'] ?? directives['default-src'];
  assert.ok(images.includes('blob:'), 'img-src must allow blob: for ACP image previews');
  assert.ok(!images.includes('*') && !images.includes('http:') && !images.includes('https:'), 'img-src stays local');
});

test('privacy guard scans tracked files and catches real home folders, tokens, and listed words', () => {
  const home = (name) => ['', 'Users', name, 'project'].join('/');
  assert.deepEqual(checkRepository(), []);
  assert.deepEqual(findPrivate(`one\n${home('realperson')}`), [{ line: 2, kind: 'home folder' }]);
  assert.deepEqual(findPrivate(['C:', 'Users', 'realperson'].join('\\\\')), [{ line: 1, kind: 'home folder' }]);
  assert.deepEqual(findPrivate(home('demouser')), []);
  assert.deepEqual(findPrivate(`ghp_${'a1'.repeat(18)}`), [{ line: 1, kind: 'key or token' }]);
  assert.deepEqual(findPrivate('Acme-Internal', ['acme-internal']), [{ line: 1, kind: 'listed word' }]);
});

test('plain secret masking hides labelled passwords and acpFailureCause classifies explicit causes', () => {
  assert.deepEqual(
    maskPlainSecrets('账号：demo\n密码：sample-pass-1\n地址：https://test.example.com'),
    { text: '账号：demo\n密码：••••••\n地址：https://test.example.com', count: 1 },
  );
  assert.equal(maskPlainSecrets('password = sample-pass-1, API key: sample-key-2').count, 2);
  for (const text of [
    '使用 {{cliora-secret:00000000-0000-4000-8000-000000000000}} 登录',
    '密码：{{cliora-secret:00000000-0000-4000-8000-000000000000}}',
    '不要把密码写进报告',
    'the token count is 12',
    '密码：\n下一行',
  ]) {
    assert.deepEqual(maskPlainSecrets(text), { text, count: 0 });
  }

  for (const text of ['Internal error: write EPIPE', 'Internal error: Cannot call write after a stream was destroyed', 'spawn demo ENOENT']) {
    assert.equal(acpFailureCause(text), 'program', text);
  }
  assert.equal(acpFailureCause('Internal error: Demo CLI process exited with code 1: Not logged in'), 'login');
  for (const text of ['Rate limit reached', 'The model is overloaded', '']) {
    assert.equal(acpFailureCause(text), null, text);
  }
});

test('registered native settings editors expose only selected controls and omit secret tokens', async () => {
  const server = await createServer({
    configFile: false,
    server: { middlewareMode: true, watch: null, hmr: false },
    optimizeDeps: { noDiscovery: true, include: [] },
    logLevel: 'error',
  });
  try {
    const { uiAdapterFor } = await server.ssrLoadModule('/src/adapters/index.ts');
    const render = (id, fields, view) => {
      const adapter = uiAdapterFor(id);
      assert.ok(adapter.icon.light);
      assert.equal(adapter.primaryRole, 'settings');
      return renderToStaticMarkup(createElement(adapter.configuration.Editor, {
        descriptor: { version: 1, fields: fields.map((field) => ({ kind: 'string', choices: [], label: field.id, ...field })) },
        draft: { sessionId: 'test', view, issues: [] },
      }));
    };
    const copilot = render('copilot', [{ id: 'model' }, { id: 'notifications', kind: 'boolean' }], {
      values: { model: 'model-a', notifications: true, token: 'PRIVATE-CANARY' },
      paths: { model: 'model', notifications: 'notifications' },
    });
    assert.match(copilot, /aria-label="GitHub Copilot CLI"/);
    assert.match(copilot, /value="model-a"/);
    assert.match(copilot, /type="checkbox"[^>]*checked/);
    assert.doesNotMatch(copilot, /PRIVATE-CANARY/);
    const goose = render('goose', [{ id: 'provider' }, { id: 'model' }], {
      values: { provider: 'provider-a', model: 'model-b' },
      paths: { provider: 'active_provider', model: 'providers.provider-a.model' },
      providers: ['provider-a', 'provider-b'],
    });
    assert.match(goose, /aria-label="Goose"/);
    assert.match(goose, /<option value="provider-a" selected/);
    assert.match(goose, /value="model-b"/);
    const noProvider = render('goose', [{ id: 'model' }], { values: {}, paths: {} });
    assert.match(noProvider, /<input [^>]*disabled/);
    assert.equal(uiAdapterFor('unregistered-fixture').configuration, undefined);
  } finally {
    await server.close();
  }
});

test('every CSS Module class referenced in src is defined and undefined ones are caught', () => {
  const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (
    entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]
  ));
  const definedClasses = (css) => {
    const rules = css
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '')
      .replace(/url\([^)]*\)/g, '')
      .replace(/:global\([^)]*\)/g, '');
    return new Set([...rules.matchAll(/\.([A-Za-z_][\w-]*)/g)].map((match) => match[1]));
  };
  const undefinedReferences = (source, fileName, readCss) => {
    const { program, errors } = parseSync(fileName, source);
    assert.deepEqual(errors, [], `${fileName} does not parse`);
    const modules = new Map();
    for (const statement of program.body) {
      if (statement.type !== 'ImportDeclaration' || !statement.source.value.endsWith('.module.css')) continue;
      const name = statement.specifiers.find((item) => item.type === 'ImportDefaultSpecifier')?.local.name;
      if (name) modules.set(name, definedClasses(readCss(statement.source.value)));
    }
    const missing = [];
    const visit = (node) => {
      if (Array.isArray(node)) { node.forEach(visit); return; }
      if (!node || typeof node !== 'object') return;
      if (node.type === 'MemberExpression' && node.object.type === 'Identifier' && modules.has(node.object.name)) {
        const { property } = node;
        const name = !node.computed ? property.name
          : property.type === 'Literal' ? property.value
            : property.type === 'TemplateLiteral' && !property.expressions.length ? property.quasis[0].value.cooked : null;
        if (typeof name === 'string' && !modules.get(node.object.name).has(name)) {
          missing.push(`${fileName}:${source.slice(0, node.start).split('\n').length} ${node.object.name}.${name}`);
        }
      }
      Object.values(node).forEach(visit);
    };
    if (modules.size) visit(program.body);
    return missing;
  };

  const sampleCss = '/* .ghost */ .row:hover > .name { width: .5em } :global(.outer) .row { background: url(a.png) }';
  const sampleSrc = [
    "import styles from './A.module.css';",
    'export const A = () => <a className={`${styles.row} ${styles.fileDir}`}><b className={styles["name"]} /><i className={styles?.ghost} /><u className={styles.outer} /></a>;',
  ].join('\n');
  assert.deepEqual(undefinedReferences(sampleSrc, 'A.tsx', () => sampleCss), [
    'A.tsx:2 styles.fileDir', 'A.tsx:2 styles.ghost', 'A.tsx:2 styles.outer',
  ]);

  const missing = [];
  let checked = 0;
  for (const file of walk(join(root, 'src'))) {
    if (!/\.tsx?$/.test(file)) continue;
    const source = readFileSync(file, 'utf8');
    if (!source.includes('.module.css')) continue;
    checked += 1;
    missing.push(...undefinedReferences(source, relative(root, file), (p) => readFileSync(resolve(dirname(file), p), 'utf8')));
  }
  assert.ok(checked > 50, `only ${checked} files import a CSS Module`);
  assert.deepEqual(missing, []);
});

test('workbench source guards remain in place', () => {
  const process = readSrc('features/sessions/acp/AcpProcess.tsx');
  assert.match(process, /choice \?\? \(detail \|\| hasLiveBlockingCard\)/);
  assert.match(process, /observer\.disconnect\(\);\s*onTailOpenChange\(false\);/);
  assert.match(readSrc('features/sessions/acp/AcpAskUserDock.tsx'), /if \(hasAsk && !hasApprovals && activeSection !== 'ask'\) \{\s*setActiveSection\('ask'\);/);
  const launcher = readSrc('features/sessions/WorkbenchLauncher.tsx');
  assert.match(launcher, /sessions\.acpPresetSaveFailed/);
  assert.match(launcher, /sessions\.acpPresetDeleteFailed/);
  const workbench = readSrc('features/sessions/SessionWorkbench.tsx');
  assert.match(workbench, /function startRenameSession\([\s\S]*?if \(focusMode\) setFocusMode\(false\);/);
  assert.match(workbench, /if \(!active \|\| !sessionsShown \|\| launcherOpen\) setWorktreeMenuOpen\(false\);/);
  assert.match(readSrc('features/sessions/SessionRail.tsx'), /CSS\.escape\(current\.group\)/);
  assert.doesNotMatch(readSrc('features/sessions/GlobalInboxPopover.tsx'), /if \(totalCount === 0\) return null;/);
  assert.match(readSrc('App.tsx'), /const registerWorkbenchPaletteCommands = useCallback\([\s\S]*?prev\.length === 0 && items\.length === 0/);
});

test('window drag region props and hit-testing honor deep/self/opt-out and exclude interactive controls', async () => {
  const source = readSrc('components/WindowControls.tsx')
    .replace("import { useEffect, useState } from 'react';", 'const useEffect = () => {}; const useState = (v) => [v, () => {}];')
    .replace("import { getCurrentWindow } from '@tauri-apps/api/window';", 'const getCurrentWindow = () => ({});')
    .replace("import { useTranslation } from 'react-i18next';", 'const useTranslation = () => ({ t: (k) => k });')
    .replace("import { native } from '../lib/native';", 'const native = { startWindowDragging: async () => {} };');
  const js = (await transformWithOxc(source, 'WindowControls.tsx', { jsx: { runtime: 'classic' } })).code;
  const { isWindowDragTarget, windowDragRegionProps } = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);

  const el = (tagName, attrs = {}, parent = null) => {
    const normalized = Object.fromEntries(Object.entries(attrs).map(([k, v]) => [k.toLowerCase(), v]));
    return {
      nodeType: 1, tagName, parentElement: parent, parentNode: parent,
      getAttribute: (name) => (Object.prototype.hasOwnProperty.call(normalized, name.toLowerCase()) ? normalized[name.toLowerCase()] : null),
    };
  };
  const textNode = (parent) => ({ nodeType: 3, parentElement: parent, parentNode: parent });
  const chainOf = (node) => { const p = []; for (let c = node; c; c = c.parentNode ?? null) p.push(c); p.push({ nodeType: 9 }, {}); return p; };

  assert.deepEqual(windowDragRegionProps(null), {});
  assert.deepEqual(windowDragRegionProps('windows'), { 'data-window-drag-region': 'deep' });
  assert.deepEqual(windowDragRegionProps('macos'), { 'data-tauri-drag-region': 'deep' });
  assert.deepEqual(windowDragRegionProps('linux', 'self'), { 'data-tauri-drag-region': '' });

  const deepBar = el('HEADER', { 'data-window-drag-region': 'deep' });
  const titleText = textNode(el('SPAN', {}, deepBar));
  assert.equal(isWindowDragTarget(titleText, chainOf(titleText)), true);
  assert.equal(isWindowDragTarget(titleText), true);
  assert.equal(isWindowDragTarget(el('SPAN', {}, el('DIV', { 'data-window-drag-region': 'self' }))), false);
  const optOut = el('SPAN', { 'data-window-drag-region': 'false' }, deepBar);
  assert.equal(isWindowDragTarget(el('STRONG', {}, optOut), chainOf(el('STRONG', {}, optOut))), false);
  assert.equal(isWindowDragTarget(el('SPAN', {}, el('DIV', { 'data-window-drag-region': 'deep' }, optOut))), true);

  for (const tag of ['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA']) {
    assert.equal(isWindowDragTarget(el(tag, { 'data-window-drag-region': 'deep' })), false, tag);
  }
  assert.equal(isWindowDragTarget(el('DIV', { contenteditable: 'true' }, deepBar)), false);
  assert.equal(isWindowDragTarget(el('DIV', { tabindex: '0' }, deepBar)), false);
  assert.equal(isWindowDragTarget(el('DIV', { tabindex: '-1' }, deepBar)), true);
  assert.equal(isWindowDragTarget(el('SPAN', {}, el('DIV', { role: 'button' }, deepBar))), false);
  assert.equal(isWindowDragTarget(el('path', {}, el('svg', {}, el('BUTTON', { tabindex: '-1' }, deepBar)))), false);
  assert.equal(isWindowDragTarget(el('path', {}, el('svg', {}, el('SPAN', {}, deepBar)))), true);
});

test('UI test runner retries only pure environment failures and preserves valued CLI options', async () => {
  const failedReport = (errors, extra = {}) => ({
    errors: [], stats: { unexpected: 1, flaky: 0 },
    suites: [{ specs: [{ file: 'sample.spec.ts', line: 7, tests: [{ results: [{ status: 'failed', errors }] }] }] }],
    ...extra,
  });
  const network = { message: 'page.goto: net::ERR_NO_BUFFER_SPACE' };

  for (const report of [
    failedReport([network], { errors: [{ message: 'globalTeardown failed' }] }),
    failedReport([network, { message: 'product assertion failed' }]),
    failedReport([network], { stats: { unexpected: 1, flaky: 1 } }),
    failedReport([]),
  ]) {
    assert.equal(retryPlan(report, [], process.cwd()), null);
  }
  assert.equal(retryPlan(failedReport([network]), ['--future-option', 'value'], process.cwd()), null);
  assert.deepEqual(retryPlan(failedReport([network]), ['--shard=1/3', '--workers=6'], process.cwd()).retryFlags, ['--workers=6']);

  let navigations = 0;
  const failure = new Error('app shell did not mount after a product error');
  await assert.rejects(loadApp({
    goto: async () => { navigations++; },
    getByRole: () => ({ waitFor: async () => { throw failure; } }),
  }), (error) => error === failure);
  assert.equal(navigations, 1);
  navigations = 0;
  await loadApp({
    goto: async () => { if (++navigations === 1) throw new Error('net::ERR_NO_BUFFER_SPACE'); },
    getByRole: () => ({ waitFor: async () => {} }),
  });
  assert.equal(navigations, 2);

  const dir = mkdtempSync(path.join(tmpdir(), 'cliora-runner-regression-'));
  try {
    for (const sub of ['scripts', 'src', 'dist', 'node_modules/@playwright/test']) mkdirSync(path.join(dir, sub), { recursive: true });
    copyFileSync(new URL('../../scripts/test-ui.mjs', import.meta.url), path.join(dir, 'scripts/test-ui.mjs'));
    copyFileSync(new URL('../../scripts/ui-test-report.mjs', import.meta.url), path.join(dir, 'scripts/ui-test-report.mjs'));
    for (const file of ['src/index.ts', 'index.html', 'vite.config.ts', 'tsconfig.json', 'package-lock.json', 'dist/index.html']) {
      const target = path.join(dir, file);
      writeFileSync(target, '');
      utimesSync(target, 1, file === 'dist/index.html' ? 2 : 1);
    }
    writeFileSync(path.join(dir, 'scenario.json'), JSON.stringify(failedReport([network])));
    writeFileSync(path.join(dir, 'node_modules/@playwright/test/cli.js'), `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      const retry = fs.existsSync('calls.json');
      const calls = retry ? JSON.parse(fs.readFileSync('calls.json')) : [];
      calls.push(args); fs.writeFileSync('calls.json', JSON.stringify(calls));
      const report = retry ? { suites: [], errors: [], stats: { expected: 1, unexpected: 0, flaky: 0 } } : JSON.parse(fs.readFileSync('scenario.json'));
      report.config = { rootDir: require('node:path').join(process.cwd(), 'tests/ui') };
      fs.writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_NAME, JSON.stringify(report));
      process.exit(retry ? 0 : 1);
    `);
    const options = ['--output', '.vite/results', '--retries', '0', '-j', '1'];
    const result = spawnSync(process.execPath, ['scripts/test-ui.mjs', 'tests/ui/sample.spec.ts', ...options], { cwd: dir, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const calls = JSON.parse(readFileSync(path.join(dir, 'calls.json'), 'utf8'));
    assert.deepEqual(calls[1], ['test', ...options, '--reporter=list,json', 'tests/ui/sample.spec.ts:7']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('capture helpers enforce safe manifest cleanup, locale/density/viewport rules, and navigation fallback', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cliora-capture-cleanup-'));
  const gallery = path.join(dir, 'gallery');
  mkdirSync(gallery);
  try {
    for (const file of ['keep.png', 'obsolete.png', 'unrelated.png']) writeFileSync(path.join(gallery, file), 'fixture');
    const outside = path.join(dir, 'outside.png');
    writeFileSync(outside, 'outside');
    writeFileSync(path.join(gallery, 'manifest.json'), JSON.stringify({
      shots: [{ name: 'keep' }, { file: 'obsolete.png' }, { file: '../outside.png' }, { file: outside }, { file: 'manifest.json' }],
    }));
    const cleanup = previousCaptureCleanup(gallery, 'manifest.json');
    cleanup([]);
    assert.ok(existsSync(path.join(gallery, 'obsolete.png')));
    cleanup(['keep.png']);
    assert.deepEqual(readdirSync(gallery).sort(), ['keep.png', 'manifest.json', 'unrelated.png']);
    assert.equal(readFileSync(outside, 'utf8'), 'outside');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  assert.deepEqual(resolveCaptureLocales([], {}), ['zh']);
  assert.deepEqual(resolveCaptureLocales(['--locale', 'all'], {}), ['zh', 'en']);
  assert.deepEqual(resolveCaptureLocales(['--locale', 'zh'], { CLIORA_CAPTURE_LOCALE: 'en' }), ['zh']);
  assert.throws(() => captureLanguage('fr'), /Unknown capture locale/);
  assert.equal(browserLocale('en'), 'en-US');
  assert.equal(localeSuffix('en'), '-en');
  assert.equal(localeOut('/gallery', 'en'), path.join('/gallery', 'en'));
  assert.equal(resolveCaptureDensity(['--density', 'relaxed']), 'relaxed');
  assert.throws(() => resolveCaptureDensity(['--density', 'huge']), /--density/);

  assert.deepEqual(captureViewport(1920, 940), { width: 1920, height: 1080 });
  assert.deepEqual(captureViewport(2560, 1000), { width: 2560, height: 1440 });
  assert.deepEqual(captureViewport(1360, 940), { width: 1360, height: 940 });
  for (const name of ['configuration', 'feedback', 'library-rule-results', 'memory', 'sync', 'ui', 'workbench']) {
    const source = readFileSync(new URL(`../../scripts/capture-${name}.mjs`, import.meta.url), 'utf8');
    assert.match(source, /viewport: captureViewport\(/, name);
    assert.doesNotMatch(source, /viewport: \{/, name);
  }

  const zh = await captureText('zh');
  const en = await captureText('en');
  assert.equal(en('首页'), 'Home');
  assert.equal(en('预览选中的 {{count}} 项', { count: 2 }), 'Preview 2 selected');

  const log = [];
  const page = {
    getByRole: () => ({ getByRole: () => ({ first: () => ({ isVisible: async () => false }), click: async () => log.push('click') }) }),
    locator: () => ({ count: async () => 1 }),
    evaluate: async () => false,
    keyboard: { press: async (key) => log.push(key) },
  };
  await openPage(page, zh, '记录');
  assert.deepEqual(log, ['Control+5']);
});
