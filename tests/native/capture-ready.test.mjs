import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import {
  browserLocale,
  captureLanguage,
  captureText,
  localeOut,
  localeSuffix,
  previousCaptureCleanup,
  resolveCaptureLocales,
} from '../../scripts/capture-ready.mjs';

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
