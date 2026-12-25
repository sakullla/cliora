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
  openPage,
  previousCaptureCleanup,
  resolveCaptureDensity,
  resolveCaptureLocales,
} from '../../scripts/capture-ready.mjs';
import {
  feedbackChanges, feedbackHome, feedbackRecords, feedbackSteps, feedbackTools, feedbackWorkbench,
  RECORDS_QUERY, redesignHome, redesignNotification, redesignPatchTurn, redesignRail, redesignRecords, redesignReply, redesignTools, redesignTurns,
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
  assert.deepEqual(captureViewport(1920, 780, 560), { width: 1920, height: 560 }, 'a short-window scene stays short on a wide screen');
});

test('every gallery area sizes its page through the shared viewport rule', () => {
  for (const name of ['configuration', 'feedback', 'library-rule-results', 'memory', 'sync', 'ui', 'workbench']) {
    const source = fs.readFileSync(new URL(`../../scripts/capture-${name}.mjs`, import.meta.url), 'utf8');
    assert.match(source, /viewport: captureViewport\(/, name);
    assert.doesNotMatch(source, /viewport: \{/, name);
  }
});

test('the feedback scenes cover all seven screenshots with the reported amounts of data', () => {
  assert.deepEqual([...new Set(feedbackScenes.filter((scene) => (scene.round ?? 1) === 1).map((scene) => scene.reported))].sort(), [1, 2, 3, 4, 5, 6, 7]);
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

test('the second round has a scene for each reported case, reachable without the old two-column layout', () => {
  const scenes = feedbackScenes.filter((scene) => scene.round === 2);
  assert.deepEqual([...new Set(scenes.map((scene) => scene.reported))].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.ok(scenes.every((scene) => scene.name.startsWith('redesign-')));
  assert.deepEqual(scenes.filter((scene) => scene.height).map((scene) => scene.height), [560, 560]);
  const source = fs.readFileSync(new URL('../../scripts/capture-feedback.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /session-panel|sidebar-toggle|data-panel|nav-glyph/);
});

test('the second round keeps the reported counts and states', () => {
  for (const count of [13, 14, 15]) {
    const rail = redesignRail(count);
    const ids = [...rail.chats.map((item) => item.id), ...rail.terminals.map((item) => item.session.id)];
    assert.equal(ids.length, count);
    assert.ok(ids.every((id) => rail.order.includes(id)));
    assert.equal(rail.chats.filter((item) => item.state === 'waiting_permission').length, 1);
    assert.equal(rail.chats.filter((item) => item.state === 'running').length + rail.terminals.filter((item) => item.working).length, 3);
  }
  assert.equal(redesignHome().chats.length + redesignHome().terminals.length, 14);
  assert.equal(redesignReply().timeline.find((item) => item.id === 'long').text.split('\n').length, 124);
  const patch = redesignPatchTurn().timeline.filter((item) => item.kind === 'tool');
  assert.deepEqual([patch.length, patch.filter((item) => item.status === 'failed').length], [17, 2]);
  assert.equal(patch.at(-1).title.length, 1000);
  assert.ok(patch.at(-1).title.includes('\n'));
  assert.match(JSON.parse(patch.at(-1).rawInput).command.at(-1), /\*\*\* End Patch\nPATCH$/);
  assert.equal(redesignTurns().timeline.filter((item) => item.kind === 'turn').length, 38);
  const records = redesignRecords();
  assert.equal(records.hits.length, 99);
  assert.ok(records.sessions.slice(0, 99).every((item) => item.title.includes(RECORDS_QUERY)));
  assert.ok(records.sessions.slice(99).every((item) => !item.title.includes(RECORDS_QUERY)));
  const newest = records.sessions.reduce((a, b) => b.updatedAt > a.updatedAt ? b : a);
  assert.ok(!records.hits.includes(newest.id), 'an unsearched list starts with a session that is no hit');
  const notice = records.messages.filter((item) => item.kind === 'agent_notification');
  assert.deepEqual(notice.map((item) => item.text), [redesignNotification]);
  assert.ok(JSON.parse(redesignNotification.split('\n')[1]).status.completed);
  const tools = redesignTools();
  assert.deepEqual([tools.toolIds.length, tools.workspace.profiles.length], [3, 3]);
  assert.notEqual(tools.versions.cli, tools.versions.cliLatest);
  assert.equal(tools.versions.bridge, tools.versions.bridgeLatest);
});

test('a page opens through its navigation button, or its shortcut where a folded workbench shows none', async () => {
  const t = await captureText('zh');
  const run = async ({ workbench, visible, agent = 'Macintosh' }) => {
    const log = [];
    const button = { first: () => ({ isVisible: async () => visible }), click: async () => log.push('click') };
    const page = {
      getByRole: () => ({ getByRole: () => button }),
      locator: () => ({ count: async () => workbench ? 1 : 0 }),
      evaluate: async () => /Mac/.test(agent),
      keyboard: { press: async (key) => log.push(key) },
    };
    await openPage(page, t, '记录');
    return log;
  };
  assert.deepEqual(await run({ workbench: false, visible: false }), ['click'], 'elsewhere the click waits for the button');
  assert.deepEqual(await run({ workbench: true, visible: true }), ['click']);
  assert.deepEqual(await run({ workbench: true, visible: false }), ['Meta+5']);
  assert.deepEqual(await run({ workbench: true, visible: false, agent: 'Windows' }), ['Control+5']);
});
