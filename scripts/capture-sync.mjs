/** Synthetic WebDAV sync and backup screens for visual inspection; never platform acceptance evidence. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import {
  captureLanguage, captureViewport, findOverflow, isMainModule, localeOut, localeSuffix, parseCaptureArgs, planTasks, previousCaptureCleanup,
  readOption, resolveCaptureLocales, runPool, settleCapture, startPreview, writeGallery,
} from './capture-ready.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const now = Math.floor(Date.now() / 1000);
const transfers = [
  { direction: 'download', key: 'library:1', label: '代码审查', kind: 'library', deleted: false },
  { direction: 'download', key: 'profile:1', label: 'Codex · 日常开发', kind: 'profile', deleted: false },
  { direction: 'upload', key: 'account:1', label: '工作账号', kind: 'account', deleted: false },
  { direction: 'upload', key: 'mcp:1', label: 'filesystem', kind: 'mcp', deleted: false },
];
const project = (id, name, dir, available) => ({ id, name, path: dir, available, preferredTool: null, lastOpened: 1, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {}, reapplyProfiles: {} });

export const syncScenarios = [
  { name: 'unconnected', daily: true, state: 'WebDAV not configured', seed: { configured: false } },
  { name: 'healthy', daily: true, state: 'connected & healthy with sync result', seed: { configured: true, lastSuccess: now - 180, receipt: { at: now - 180, compared: 42, uploaded: 2, downloaded: 2, transfers }, projects: [project('p1', '栖点', 'C:/Projects/cliora', true)] } },
  {
    name: 'attention', daily: true, state: 'blockers & conflicts open',
    seed: {
      configured: true, lastSuccess: now - 7200, pending: 3,
      receipt: { at: now - 7200, compared: 42, uploaded: 0, downloaded: 0, transfers: [] },
      projects: [project('p-missing', '个人网站', 'D:/Projects/site', false)],
      blockers: [
        { key: 'binding:codex', label: 'Codex 活动配置', action: 'install', detail: '未发现可执行文件' },
        { key: 'account:a1', label: '工作账号', action: 'relogin', detail: '登录被拒绝，材料已保留' },
      ],
      conflicts: [
        { key: 'profile:9', label: 'Codex · 日常开发', localPresent: true, localDigest: 'aa', remoteVersions: 1, remoteDeleted: false, versions: [{ id: 'v1abcdef12', digest: 'bb', deleted: false }] },
        { key: 'binding:pi', label: 'pi 活动配置', localPresent: true, localDigest: 'cc', remoteVersions: 2, remoteDeleted: false, versions: [{ id: 'f94d8215', digest: 'dd', deleted: false }, { id: 'f2cf7555', digest: 'ee', deleted: false }] },
      ],
    },
    extraDialog: 'conflict',
  },
  {
    name: 'local-only', daily: true, state: 'local-only workspaces/prompts kept on device',
    seed: {
      configured: true, lastSuccess: now, receipt: { at: now, compared: 12, uploaded: 0, downloaded: 0, transfers: [] },
      localOnly: [
        { key: 'workspace:business-a', kind: 'workspace', label: '北辰业务平台', reason: '业务项目名单和工作位置保留在本机；使用加密迁移包迁移。' },
        { key: 'library:project-review', kind: 'library', label: '北辰项目审查提示词', reason: '项目范围与独立标签完整保留，不上传为通用提示词。' },
      ],
    },
  },
  { name: 'failing', state: 'WebDAV connection error', seed: { configured: true, lastSuccess: now - 86400 * 3, lastError: 'WebDAV 无法连接：connection refused (sync.example.com:443)' } },
  { name: 'paused', state: 'WebDAV sync paused', seed: { configured: true, enabled: false, lastSuccess: now - 86400 } },
];

function installMock(seed) {
  const control = { configured: false, enabled: true, lastSuccess: null, lastError: null, pending: 0, receipt: null, projects: [], blockers: [], conflicts: [], localOnly: [], ...seed };
  const status = () => ({ configured: control.configured, enabled: control.enabled, endpoint: control.configured ? 'https://dav.jianguoyun.com/dav/cliora/' : null, lastSuccess: control.lastSuccess, lastError: control.lastError, retryAfter: null, uploaded: 0, downloaded: 0, pendingChanges: control.pending, conflicts: control.conflicts, blockers: control.blockers, localOnly: control.localOnly, transfers: [], compared: 0, receipt: control.receipt });
  const items = [
    { key: 'preferences:1', kind: 'preferences', label: '外观与管理偏好', status: 'available', pendingFields: [] },
    { key: 'profile:1', kind: 'profile', label: 'Codex · 日常开发', status: 'available', pendingFields: [] },
    { key: 'library:1', kind: 'library', label: '代码审查', status: 'available', pendingFields: [] },
    { key: 'account:1', kind: 'account', label: '工作账号', status: 'available', pendingFields: [] },
  ];
  localStorage.setItem('cliora:language', control.language ?? 'zh');
  Object.assign(window, {
    isTauri: true,
    __sync: control,
    __TAURI_INTERNALS__: {
      invoke: async (command, args = {}) => {
        if (['get_bootstrap', 'set_language', 'set_theme'].includes(command)) return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: control.theme, language: control.language ?? 'zh', remote_ssh_enabled: false, tool_icons: {} }, tools: [{ id: 'codex', name: 'Codex', installation: 'not_checked', configuration: 'not_checked' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: [], projectModelOverride: false, yoloAvailable: true, nativeConfig: { state: 'available', reason: '' }, launch: { state: 'available', reason: '' }, resume: { state: 'available', reason: '' }, resources: { state: 'available', reason: '' }, history: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
        if (command === 'list_projects') return control.projects;
        if (['list_remote_targets', 'list_remote_saved_passwords'].includes(command)) return [];
        if (command === 'get_launch_settings') return { selected: 'auto', terminals: [{ id: 'auto', label: '系统默认', available: true }], cliMode: 'normal', projectMode: 'normal' };
        if (command === 'get_tray_status') return { available: true, error: null };
        if (command === 'list_portable_items') return items;
        if (command === 'get_webdav_status' || command === 'set_webdav_enabled') return status();
        if (command === 'preview_webdav_conflict') {
          const stamp = Math.floor(Date.now() / 1000);
          return { key: args.key, localSummary: 'model = "gpt-6-astra"\nreasoning = "medium"', localContent: '名称: pi 活动配置\n模型: gpt-6-astra', versions: [{ id: 'f94d8215', summary: 'model = "gpt-6-sol"\nreasoning = "high"', content: '名称: pi 活动配置\n模型: gpt-6-sol', deleted: false, at: stamp - 3600 }] };
        }
        if (command === 'sync_webdav_now') {
          control.receipt = { at: Math.floor(Date.now() / 1000), compared: 42, uploaded: 2, downloaded: 2, transfers: control.sampleTransfers ?? [] };
          return { ...status(), receipt: control.receipt };
        }
        if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
        return null;
      },
    },
  });
}

export async function runSyncCapture({ browser, url, out, themes = ['light', 'dark'], widths = [1360], full = false, only = '', jobs = 3, locale = null, language = 'zh', invocation = 'node scripts/capture-sync.mjs' }) {
  language = captureLanguage(locale ?? language);
  fs.mkdirSync(out, { recursive: true });
  const prune = previousCaptureCleanup(out, 'capture-sync-manifest.json');
  const pool = !only && !full ? syncScenarios.filter((s) => s.daily) : syncScenarios;
  const tasks = planTasks(pool, { themes, widths, full, only });
  const shots = [];
  const failures = [];
  const isEn = language === 'en';
  await runPool(tasks, jobs, async ({ scene, theme, width, shotName }) => {
    const file = `${shotName}${localeSuffix(language)}.png`;
    const shot = { name: scene.name, file, theme, width, language, locale: language, state: scene.state, pageErrors: [], overflow: false, actionError: null };
    let page = null;
    try {
      page = await browser.newPage({ viewport: captureViewport(width, 1000), locale: isEn ? 'en-US' : 'zh-CN', colorScheme: theme, reducedMotion: 'reduce' });
      page.setDefaultTimeout(30000);
      page.on('pageerror', (error) => shot.pageErrors.push(error.message));
      await page.addInitScript(installMock, { ...scene.seed, theme, language, sampleTransfers: transfers });
      await page.goto(url);
      await page.getByRole('navigation', { name: isEn ? 'Pages' : '页面' }).getByRole('button', { name: isEn ? 'Settings' : '设置', exact: true }).click();
      await page.getByRole('tab', { name: isEn ? 'Sync & backup' : '同步与备份' }).click();
      await page.getByRole('button', { name: isEn ? 'Export encrypted bundle' : '导出加密配置包', exact: true }).waitFor();
      if (scene.seed.configured) await page.getByText('dav.jianguoyun.com', { exact: true }).first().waitFor();
      else await page.getByRole('button', { name: isEn ? 'Set up WebDAV' : '配置 WebDAV', exact: true }).first().waitFor();
      await settleCapture(page);
      const over = await page.evaluate(findOverflow);
      shot.overflow = over.length > 0;
      await page.screenshot({ path: path.join(out, file), animations: 'disabled' });
      shots.push(shot);
      if (shot.pageErrors.length) failures.push({ type: 'pageerror', name: scene.name, theme, width, message: shot.pageErrors[0] });
      if (shot.overflow) failures.push({ type: 'overflow', name: scene.name, theme, width, over });
      if (scene.extraDialog === 'conflict' && full && width >= 1360) {
        const choose = page.getByRole('button', { name: isEn ? 'Choose version' : '选择版本' });
        if (await choose.count()) {
          await choose.first().click();
          await page.getByRole('dialog').last().waitFor();
          await settleCapture(page);
          const dialogFile = `conflict-center-${theme}-${width}${localeSuffix(language)}.png`;
          const dialogOver = await page.evaluate(findOverflow);
          await page.screenshot({ path: path.join(out, dialogFile), animations: 'disabled' });
          shots.push({ name: 'conflict-center', file: dialogFile, theme, width, language, state: 'conflict resolution dialog', pageErrors: [], overflow: dialogOver.length > 0, actionError: null });
          if (dialogOver.length) failures.push({ type: 'overflow', name: 'conflict-center', theme, width, over: dialogOver });
        }
      }
    } catch (error) {
      const message = String(error?.message ?? error).split('\n')[0];
      shot.actionError = message;
      failures.push({ type: 'scenario', name: scene.name, theme, width, message });
    } finally {
      await page?.close().catch(() => {});
    }
  });
  return writeGallery(out, {
    title: '迁移与同步捕获',
    manifestName: 'capture-sync-manifest.json',
    description: '合成 IPC WebDAV 同步未连接、正常、冲突与本地保留状态。',
    invocation,
    shots,
    failures,
    prune,
    locale: language,
  });
}

if (isMainModule(import.meta.url)) {
  const parsed = parseCaptureArgs(process.argv.slice(2));
  if (parsed.list) { console.log(syncScenarios.map((s) => s.name).join('\n')); process.exit(0); }
  const argv = process.argv.slice(2);
  const languages = argv.includes('--language') ? [captureLanguage(readOption(argv, '--language', 'zh'))] : resolveCaptureLocales(argv);
  const out = path.resolve(process.env.CLIORA_CAPTURE_OUT ?? path.join(root, 'docs/verification/ui-sync'));
  let server = null;
  let browser = null;
  const stop = () => { void browser?.close().catch(() => {}); void server?.close().catch(() => {}); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    server = await startPreview(root);
    browser = await chromium.launch();
    for (const language of languages) {
      const manifest = await runSyncCapture({ browser, url: server.url, out: localeOut(out, language), ...parsed, language, invocation: ['node', 'scripts/capture-sync.mjs', ...argv].join(' ') });
      console.log(JSON.stringify({ out: localeOut(out, language), locale: language, imageCount: manifest.imageCount, failures: manifest.failures }, null, 2));
      if (!manifest.success) process.exitCode = 1;
    }
  } finally {
    await browser?.close().catch(() => {});
    await server?.close().catch(() => {});
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}
