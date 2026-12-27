/** Capture configuration and account workflows with the shared sanitized IPC fixture. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { transformWithOxc } from 'vite';
import { chromium } from '@playwright/test';
import {
  browserLocale, captureLanguage, captureText, captureViewport, findOverflow, isMainModule, localeOut, localeSuffix, openCli, parseCaptureArgs, planTasks,
  previousCaptureCleanup, resolveCaptureLocales, runPool, settleCapture, startPreview, writeGallery,
} from './capture-ready.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const toolNames = {
  pi: 'Pi', open_code: 'OpenCode', kimi_code: 'Kimi Code', codex: 'Codex',
  claude_code: 'Claude Code', qoder_cn: 'Qoder CN', antigravity: 'Antigravity', omp: 'oh-my-pi (OMP)',
};

export const configurationScenarios = [
  { name: 'codex-quick', daily: true, tool: 'codex', title: 'Codex · 快速配置', state: '自动名称、推荐凭据与模型', action: 'quick' },
  { name: 'claude-advanced', daily: true, tool: 'claude_code', title: 'Claude Code · 高级配置', state: '模型、设置、原文与诊断', action: 'advanced' },
  { name: 'pi-parameters', tool: 'pi', title: 'Pi · 原生模型参数', state: '上下文、输出、推理与输入能力', details: true },
  { name: 'accounts-overview', daily: true, tool: 'codex', title: '账号与本机登录', state: '只读本机观察和独立账号分开', action: 'accounts' },
  { name: 'current-file-comparison', daily: true, tool: 'codex', title: '当前文件 · 外部修改比较', state: '比较已有内容与本次修改', action: 'comparison' },
  { name: 'model-directory', tool: 'kimi_code', title: '模型目录 · 多选', state: '勾选多个模型后明确添加', action: 'directory' },
  { name: 'common-apply-results', tool: 'codex', title: '通用参数 · 部分应用失败', state: '按范围保留结果与恢复操作', action: 'common-results' },
  { name: 'configuration-raw', tool: 'codex', title: '配置原文', state: '原文与表单共用同一草稿', action: 'raw' },
  { name: 'qoder-settings', tool: 'qoder_cn', title: 'Qoder CN · 常用设置', state: '模型、权限、语言、两类原生记忆开关', action: 'qoder-settings' },
  { name: 'antigravity-settings', tool: 'antigravity', title: 'Antigravity · 类型化设置', state: '模型显示名与信任工作区', action: 'antigravity-settings' },
  { name: 'account-impact', tool: 'codex', title: '账号关联', state: '关联配置、使用范围和额度引用', action: 'impact' },
];

let fixtureModule;
function fixtureInstaller() {
  fixtureModule ??= (async () => {
    const text = fs.readFileSync(new URL('../tests/ui/configuration-workspace-fixture.ts', import.meta.url), 'utf8');
    const { code } = await transformWithOxc(text, 'configuration-workspace-fixture.ts', { target: 'es2022' });
    return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
  })();
  return fixtureModule;
}

export async function installCaptureConfigurationProtocol(page) {
  const { installConfigurationProtocol } = await fixtureInstaller();
  await installConfigurationProtocol(page);
}

async function installPresentation(page, theme, names, rawTemplate) {
  await page.addInitScript(({ theme, names, rawTemplate }) => {
    const previous = window.__TAURI_INTERNALS__.invoke;
    const context = (id) => ({ id: `ctx-${id}`, toolId: 'codex', root: `/fixtures/accounts/${id}`, configRoot: `/fixtures/accounts/${id}`, resourceRoot: `/fixtures/accounts/${id}`, authFiles: [], historyRoots: [], environment: {}, removeEnvironment: [], cliArgs: [] });
    const account = (value) => ({ provider: 'fixture', checkedAt: null, ...value, identity: value.identity ? { plan: null, ...value.identity } : null, context: value.context ? { ...context(value.id), ...value.context } : null, pendingLogin: value.pendingLogin ? { expiresAt: Math.floor(Date.now() / 1000) + 600, previousState: 'signed_out', externalTerminal: false, context: context(value.id), ...value.pendingLogin } : null });
    window.__TAURI_INTERNALS__.invoke = async (command, args = {}) => {
      if (command === 'account_impact') {
        const value = window.workspaceFixture.accounts.find((item) => item.id === args.id);
        return { accountId: value.id, accountVersion: value.version, toolId: value.toolId, currentContextId: value.context?.id ?? null, contexts: [{ id: value.context?.id, kind: 'current' }], profiles: [{ id: 'existing', name: '工作配置', toolId: value.toolId, version: 3, revision: 'revision-3' }], scopes: [{ bindingId: 'global', toolId: value.toolId, profileId: 'existing', profileName: '工作配置', profileVersion: 3, scope: 'global', projectPath: null, projectName: null, contextId: value.context?.id ?? null, contextKind: 'current', active: true, needsReapply: false, canReapply: false, reason: null, reapplyRequest: null }], usageReferences: [{ id: 'usage-demo', label: '官方额度查询', version: 1, enabled: true, accountId: value.id, contextId: value.context?.id ?? null, profileId: 'existing', contextKind: 'current', needsRebind: false }] };
      }
      const value = await previous(command, args);
      if (command === 'get_bootstrap') return { ...value, preferences: { ...value.preferences, theme }, tools: value.tools.map((tool) => ({ ...tool, name: names[tool.id] ?? tool.name })) };
      if (command === 'list_cli_adapters') return { ...value, registered: value.registered.map((tool) => ({ ...tool, name: names[tool.id] ?? tool.name })) };
      if (command === 'list_accounts') return value.map(account);
      if (command === 'account_capabilities') return value.map((cap) => ({ provider: 'fixture', version: '合成预览', browserLink: false, importNative: false, identitySource: 'synthetic', refreshOwner: 'native_cli', acceptance: 'UI fixture only', ...cap }));
      if (command === 'get_registered_tool_workspace' && rawTemplate) value.probe.nativeFiles = value.probe.nativeFiles.map((file) => ({ ...file, format: 'toml', path: '/fixtures/codex/config.toml' }));
      if (['create_account', 'start_account_login', 'check_account', 'cancel_account_login'].includes(command)) return account(value);
      if (command === 'begin_configuration_draft') {
        if (rawTemplate) value.profile.files = { settings: rawTemplate };
        if (value.subject === 'profile' && !value.profile.id && value.view.models && value.profile.tool !== 'omp') { value.view.models = []; value.view.defaultModel = null; value.profile.files.settings = JSON.stringify(value.view); }
        if (value.profile.tool === 'kimi_code') {
          value.sourceCapabilities = value.sourceCapabilities.map((cap) => cap.source === 'account' ? { ...cap, available: false, reason: 'Kimi 使用原生配置或 API 密钥' } : cap);
          for (const model of value.view.models ?? []) model.fields.capabilities = ['image_in', 'thinking', 'tool_use'];
        }
        if (value.profile.tool === 'pi') for (const model of value.view.models ?? []) { model.fields.input = ['text', 'image']; model.fields.reasoning = true; }
        if (value.subject === 'common' && value.profile.tool === 'codex') {
          value.descriptor.fields = [{ id: 'model_reasoning_effort', label: '默认推理强度', kind: 'enum', required: false, advanced: false, choices: ['low', 'medium', 'high', 'xhigh'], minimum: null, defaultSource: 'Codex 原生默认', unavailableReason: null }];
          value.view.commonFields = [{ id: 'model_reasoning_effort', value: 'high', target: 'configuration' }];
        }
      }
      return value;
    };
  }, { theme, names, rawTemplate });
}

async function clickToolbarAction(page, label, t) {
  // A tight bar folds secondary actions into its menu; wait for the toolbar actions before branching.
  await page.locator('[data-tools-actions]').waitFor();
  const more = page.getByRole('button', { name: t('更多配置操作'), exact: true });
  if (await more.isVisible()) {
    await more.click();
    await page.getByRole('menuitem', { name: t(label), exact: true }).click();
  } else {
    await page.getByRole('button', { name: t(label), exact: true }).click();
  }
}

async function driveConfigurationScene(page, scene, t) {
  await openCli(page, toolNames[scene.tool], t);
  const action = scene.action;
  const dialog = page.locator('dialog.guide-dialog');
  if (action === 'accounts' || action === 'impact') {
    await page.getByRole('tab', { name: t('账号'), exact: true }).click();
    await page.getByRole('heading', { name: t('账号与登录') }).waitFor();
    await page.getByText(t('CLI 已登录'), { exact: true }).waitFor();
    if (action === 'impact') {
      // A narrow row has its actions in the menu; the keyboard reaches the button at every width.
      await page.getByRole('button', { name: t('管理与关联'), exact: true }).first().press('Enter');
      await page.getByText(t('官方额度查询'), { exact: true }).waitFor();
    }
    return;
  }
  if (action === 'common-results') await clickToolbarAction(page, '通用配置', t);
  else if (action === 'quick') await page.getByRole('button', { name: t('新建配置'), exact: true }).click();
  else if (action === 'comparison') await clickToolbarAction(page, '正在使用的文件', t);
  else {
    const row = page.locator('[data-profile-id="existing"]');
    await row.waitFor();
    const edit = row.getByRole('button', { name: t('修改'), exact: true });
    if (await edit.isVisible()) await edit.click();
    else await row.locator('[data-tools-row-head] button:not([role="radio"])').first().click();
  }
  await dialog.waitFor();
  // The editor opens on a skeleton while the draft loads; capture the form, not the placeholder.
  await dialog.locator('[role="status"]').filter({ has: page.locator('.skeleton-block') }).waitFor({ state: 'detached' });
  await dialog.locator('input:visible, textarea:visible, select:visible').first().waitFor();
  // Quick mode hides the view tabs, so the raw-text tab is reached from advanced mode.
  if (action === 'advanced' || action === 'directory' || action === 'raw') {
    const advanced = dialog.getByRole('button', { name: t('高级配置'), exact: true });
    if (await advanced.getAttribute('aria-pressed') !== 'true') await advanced.click();
  }
  if (scene.details) {
    await dialog.getByRole('button', { name: /^one(?: ·|$)/ }).click();
    await dialog.getByLabel(t('模型 {{id}}', { id: 'one' }), { exact: true }).waitFor();
  }
  if (action === 'directory') {
    await dialog.getByText(t('模型目录与连接检查'), { exact: true }).click();
    await dialog.getByRole('button', { name: t('获取模型目录'), exact: true }).click();
    const directory = dialog.getByLabel(t('模型目录'), { exact: true });
    await directory.getByLabel('new-1', { exact: true }).check();
    await directory.getByLabel('new-2', { exact: true }).check();
  }
  if (action === 'qoder-settings') await dialog.getByLabel(t('项目自动记忆', { en: 'Project auto memory' }), { exact: true }).waitFor();
  if (action === 'antigravity-settings') await dialog.getByLabel(t('模型显示名', { en: 'Model display name' }), { exact: true }).waitFor();
  if (action === 'raw') {
    await dialog.getByRole('button', { name: t('原生文本'), exact: true }).click();
    await dialog.getByRole('textbox', { name: t('{{role}} 配置草稿', { role: 'settings' }) }).waitFor();
  }
  if (action === 'comparison') {
    await dialog.getByLabel(t('模型'), { exact: true }).fill('my-edited-model');
    await page.evaluate(() => { const state = window.configurationProtocol; const file = JSON.parse(state.disk.settings); file.values.model = 'external-model'; state.disk.settings = JSON.stringify(file); });
    await dialog.getByRole('button', { name: t('保存到当前文件'), exact: true }).click();
    await dialog.locator('[data-banner="conflict"]').waitFor();
  }
  if (action === 'common-results') {
    await dialog.getByLabel(t('默认推理强度')).selectOption('medium');
    await dialog.getByText(t('更多保存操作'), { exact: true }).click();
    await dialog.getByRole('button', { name: t('保存并应用到继承范围'), exact: true }).click();
    await dialog.getByText(t('通用配置已保存；部分范围应用失败，可逐项重试。')).waitFor();
  }
}

export async function runConfigurationCapture({ browser, url, out, themes = ['light', 'dark'], widths = [1360], full = false, only = '', jobs = 3, locale = 'zh', invocation = 'node scripts/capture-configuration.mjs' }) {
  const language = captureLanguage(locale);
  const t = await captureText(language);
  fs.mkdirSync(out, { recursive: true });
  const prune = previousCaptureCleanup(out, 'capture-configuration-manifest.json');
  const { installConfigurationWorkspace } = await fixtureInstaller();
  const rawToml = fs.readFileSync(new URL('../tests/fixtures/native/codex-model-editor.toml', import.meta.url), 'utf8');
  const pool = !only && !full ? configurationScenarios.filter((s) => s.daily) : configurationScenarios;
  const tasks = planTasks(pool, { themes, widths, full, only });
  const shots = [];
  const failures = [];
  await runPool(tasks, jobs, async ({ scene, theme, width, shotName }) => {
    const file = `${shotName}${localeSuffix(language)}.png`;
    const shot = { name: scene.name, title: scene.title, file, theme, width, locale: language, state: scene.state, pageErrors: [], overflow: false, actionError: null };
    let page = null;
    try {
      page = await browser.newPage({ baseURL: url, viewport: captureViewport(width, 1000), locale: browserLocale(language), colorScheme: theme, reducedMotion: 'reduce' });
      page.setDefaultTimeout(30000);
      page.on('pageerror', (error) => shot.pageErrors.push(error.message));
      await installConfigurationWorkspace(page, scene.tool, true, false);
      await installPresentation(page, theme, toolNames, scene.action === 'raw' ? rawToml : null);
      await page.goto('/');
      await driveConfigurationScene(page, scene, t);
      await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
      await settleCapture(page);
      const over = await page.evaluate(findOverflow);
      shot.overflow = over.length > 0;
      await page.screenshot({ path: path.join(out, file), animations: 'disabled' });
      shots.push(shot);
      if (shot.pageErrors.length) failures.push({ type: 'pageerror', name: scene.name, theme, width, message: shot.pageErrors[0] });
      if (shot.overflow) failures.push({ type: 'overflow', name: scene.name, theme, width, over });
    } catch (error) {
      const message = String(error?.message ?? error).split('\n')[0];
      shot.actionError = message;
      failures.push({ type: 'scenario', name: scene.name, theme, width, message });
    } finally {
      await page?.close().catch(() => {});
    }
  });
  return writeGallery(out, {
    title: '配置与账号捕获',
    manifestName: 'capture-configuration-manifest.json',
    description: '合成 IPC 配置编辑器、模型参数、外部修改比较与账号只读本机观察。',
    invocation,
    shots,
    failures,
    prune,
    locale: language,
  });
}

if (isMainModule(import.meta.url)) {
  const parsed = parseCaptureArgs(process.argv.slice(2));
  if (parsed.list) { console.log(configurationScenarios.map((s) => s.name).join('\n')); process.exit(0); }
  const out = path.resolve(process.env.CLIORA_CAPTURE_OUT ?? path.join(root, 'docs/verification/ui-configuration'));
  let server = null;
  let browser = null;
  const stop = () => { void browser?.close().catch(() => {}); void server?.close().catch(() => {}); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    server = await startPreview(root);
    browser = await chromium.launch();
    for (const locale of resolveCaptureLocales(process.argv.slice(2))) {
      const manifest = await runConfigurationCapture({ browser, url: server.url, out: localeOut(out, locale), ...parsed, locale, invocation: ['node', 'scripts/capture-configuration.mjs', ...process.argv.slice(2)].join(' ') });
      console.log(JSON.stringify({ out: localeOut(out, locale), locale, imageCount: manifest.imageCount, failures: manifest.failures }, null, 2));
      if (!manifest.success) process.exitCode = 1;
    }
  } finally {
    await browser?.close().catch(() => {});
    await server?.close().catch(() => {});
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}
