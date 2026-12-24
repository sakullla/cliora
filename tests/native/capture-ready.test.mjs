import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import {
  browserLocale,
  captureLanguage,
  captureText,
  captureViewport,
  localeOut,
  localeSuffix,
  previousCaptureCleanup,
  resolveCaptureDensity,
  resolveCaptureLocales,
} from '../../scripts/capture-ready.mjs';
import {
  feedbackChanges, feedbackHome, feedbackRecords, feedbackSteps, feedbackTools, feedbackWorkbench,
} from '../../scripts/capture-feedback-fixtures.mjs';
import { feedbackScenes } from '../../scripts/capture-feedback.mjs';

test('replacing a gallery removes only obsolete PNGs owned by its previous manifest', () => {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'cliora-capture-cleanup-'));
  const gallery = path.join(root, 'gallery');
  fs.mkdirSync(gallery);
  try {
    for (const file of ['keep.png', 'obsolete.png', 'unrelated.png']) fs.writeFileSync(path.join(gallery, file), 'fixture');
    const outside = path.join(root, 'outside.png');
    fs.writeFileSync(outside, 'outside');
    fs.writeFileSync(path.join(gallery, 'manifest.json'), JSON.stringify({ shots: [
      { name: 'keep' }, { file: 'obsolete.png' }, { file: '../outside.png' }, { file: outside }, { file: 'manifest.json' },
    ] }));
    const cleanup = previousCaptureCleanup(gallery, 'manifest.json');
    cleanup([]);
    assert.ok(fs.existsSync(path.join(gallery, 'obsolete.png')), 'reading the previous manifest does not delete anything');
    cleanup(['keep.png']);
    assert.deepEqual(fs.readdirSync(gallery).sort(), ['keep.png', 'manifest.json', 'unrelated.png']);
    assert.equal(fs.readFileSync(outside, 'utf8'), 'outside');
    cleanup(['keep.png']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the capture locale defaults to zh and accepts zh, en, browser locales and all', () => {
  assert.deepEqual(resolveCaptureLocales([], {}), ['zh']);
  assert.deepEqual(resolveCaptureLocales(['--locale', 'en'], {}), ['en']);
  assert.deepEqual(resolveCaptureLocales(['--locale', 'all'], {}), ['zh', 'en']);
  assert.deepEqual(resolveCaptureLocales([], { CLIORA_CAPTURE_LOCALE: 'en-US' }), ['en']);
  assert.deepEqual(resolveCaptureLocales(['--locale', 'zh'], { CLIORA_CAPTURE_LOCALE: 'en' }), ['zh'], 'the flag wins over the environment');
  assert.throws(() => captureLanguage('fr'), /Unknown capture locale/);
  assert.equal(browserLocale('en'), 'en-US');
  assert.equal(browserLocale('zh'), 'zh-CN');
});

test('zh keeps the existing gallery paths and file names; en gets its own folder and suffix', () => {
  assert.equal(localeSuffix('zh'), '');
  assert.equal(localeSuffix('en'), '-en');
  assert.equal(localeOut('/gallery', 'zh'), '/gallery');
  assert.equal(localeOut('/gallery', 'en'), path.join('/gallery', 'en'));
});

test('the label translator reads the app catalog: zh unchanged, en translated, data left alone', async () => {
  const zh = await captureText('zh');
  const en = await captureText('en');
  assert.equal(zh('首页'), '首页');
  assert.equal(en('首页'), 'Home');
  assert.equal(en('页面'), 'Pages');
  assert.equal(en('项目协作约定'), '项目协作约定');
  assert.equal(zh('预览选中的 {{count}} 项', { count: 2 }), '预览选中的 2 项');
  assert.equal(en('预览选中的 {{count}} 项', { count: 2 }), 'Preview 2 selected');
  const tools = en('工具');
  assert.ok(tools instanceof RegExp && tools.test('Tools') && !tools.test('Tools page'));
  assert.equal(en('模型显示名', { en: 'Model display name' }), 'Model display name');
  assert.equal(zh('模型显示名', { en: 'Model display name' }), '模型显示名');
  assert.ok(en.pattern('{{name}}，切换 CLI').test(en('{{name}}，切换 CLI', { name: 'Codex' })));
  assert.ok(zh.pattern('{{name}}，切换 CLI').test('Codex，切换 CLI'));
});

test('1920 and 2560 capture whole 1080p and 2K screens; other widths keep the area height', () => {
  assert.deepEqual(captureViewport(1920, 940), { width: 1920, height: 1080 });
  assert.deepEqual(captureViewport(2560, 1000), { width: 2560, height: 1440 });
  for (const [width, height] of [[720, 860], [1160, 780], [1360, 940], [1440, 1000]]) assert.deepEqual(captureViewport(width, height), { width, height });
});

test('every gallery area sizes its page through the shared viewport rule', () => {
  for (const name of ['configuration', 'feedback', 'library-rule-results', 'memory', 'sync', 'ui', 'workbench']) {
    const source = fs.readFileSync(new URL(`../../scripts/capture-${name}.mjs`, import.meta.url), 'utf8');
    assert.match(source, /viewport: captureViewport\(/, name);
    assert.doesNotMatch(source, /viewport: \{/, name);
  }
});

test('the feedback scenes cover all seven screenshots with the reported amounts of data', () => {
  assert.deepEqual([...new Set(feedbackScenes.map((scene) => scene.reported))].sort(), [1, 2, 3, 4, 5, 6, 7]);
  const home = feedbackHome();
  const names = home.workspaces[0].repositories.map((repository) => repository.name);
  assert.equal(new Set(names).size, 99);
  assert.equal(names.filter((name) => name.startsWith('ax-be-')).length, 53);
  const tools = feedbackTools();
  assert.equal(tools.workspace.profiles.length, 3);
  const daily = tools.caches.find((cache) => cache.queryId === 'quota-claude').success.result.metrics[0];
  assert.equal((daily.used / daily.total * 100).toFixed(1), '100.3');
  const records = feedbackRecords();
  assert.deepEqual([records.sessions.length, records.hits.length], [644, 3]);
  const changes = feedbackChanges();
  assert.deepEqual([new Set(changes.files).size, changes.worktree.files.length], [12, 3]);
  const failed = feedbackSteps();
  assert.equal(failed.terminals[0].exitStatus.exitCode, 1);
  const mixed = feedbackWorkbench(true);
  const shown = [...mixed.chats, ...mixed.terminals.filter((item) => !mixed.archived.includes(item.session.id))];
  assert.equal(shown.length, 12);
  assert.equal(new Set(shown.map((item) => item.projectId ?? item.session.projectId)).size, 6);
});

test('a capture can fix the interface density, and refuses an unknown one', () => {
  assert.equal(resolveCaptureDensity(['--density', 'relaxed']), 'relaxed');
  assert.equal(resolveCaptureDensity([]), '');
  assert.throws(() => resolveCaptureDensity(['--density', 'huge']), /--density/);
});
