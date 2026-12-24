/** Long-term rule save/distribution result captures with synthetic IPC; never native acceptance evidence. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import {
  browserLocale, captureLanguage, captureText, captureViewport, findOverflow, isMainModule, localeOut, localeSuffix, openPage, parseCaptureArgs, planTasks,
  previousCaptureCleanup, resolveCaptureLocales, runPool, settleCapture, startPreview, writeGallery,
} from './capture-ready.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const tools = [
  { id: 'codex', name: 'Codex' },
  { id: 'claude_code', name: 'Claude Code' },
  { id: 'opencode', name: 'OpenCode' },
  { id: 'kiro', name: 'Kiro' },
];

function installMock(seed) {
  const rule = { id: 'rule-1', kind: 'rule', title: '提交前先运行完整测试，并在说明中写清楚每项改动的原因与验证结果', body: '先跑测试再提交', category: '团队约定', projectId: null, version: 1, updatedAt: Math.floor(Date.now() / 1000) };
  const state = { bound: seed.tools.map((tool) => tool.id), failing: [...(seed.failing ?? [])], conflicts: [...(seed.conflicts ?? [])], written: {}, listFails: false, listFailsAfterSave: !!seed.listFailsAfterSave, readbackFails: false, readbackFailsAfterSync: !!seed.readbackFailsAfterSync };
  const descriptor = (tool) => ({
    id: tool.id, name: tool.name, interfaceFormats: [], projectModelOverride: false, yoloAvailable: false,
    launchForm: 'terminal', nativeConfig: { state: 'available', reason: '' }, launch: { state: 'available', reason: '' },
    resume: { state: 'available', reason: '' }, resources: { state: 'available', reason: '' }, history: { state: 'available', reason: '' },
    management: { accounts: false, mcp: false, skills: false, agents: false, plugins: false, projectPlugins: false, rules: { global: true, project: false, catalog: false, globalReason: '', projectReason: '' } },
  });
  const pathOf = (toolId) => `C:/Users/developer/AppData/Roaming/a-very-long-configuration-directory-for-rules/${toolId}/nested/settings/AGENTS.md`;
  Object.assign(window, {
    isTauri: true,
    __rules: state,
    __bumpRule: () => { rule.version += 1; },
    __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
    __TAURI_INTERNALS__: {
      transformCallback: () => 1,
      invoke: async (command, args = {}) => {
        if (command === 'get_bootstrap' || command === 'set_theme') return { preferences: { schema_version: 1, managed_tools: seed.tools.map((tool) => tool.id), theme: seed.theme, tool_icons: {} }, tools: seed.tools.map((tool) => ({ id: tool.id, name: tool.name, installation: 'not_checked', configuration: 'not_checked' })) };
        if (command === 'list_cli_adapters') return { registered: seed.tools.map(descriptor), managedIds: seed.tools.map((tool) => tool.id), preservedUnknown: [] };
        if (command === 'list_library_items') {
          if (args.kind !== 'rule') return [];
          if (state.listFails) throw { message: '资料列表读取失败' };
          return [{ ...rule }];
        }
        if (command === 'save_library_item') {
          Object.assign(rule, args.draft, { version: rule.version + 1, updatedAt: Math.floor(Date.now() / 1000) });
          if (state.listFailsAfterSave) state.listFails = true;
          return { ...rule };
        }
        if (command === 'list_rule_placements') {
          if (state.readbackFails) throw { message: 'placement read denied' };
          return state.bound.map((toolId) => ({ ruleId: rule.id, toolId, scope: 'global', projectPath: null, state: 'current' }));
        }
        if (command === 'sync_rule_clients') {
          if (args.expectedVersion !== rule.version) throw { message: '规则正文已变化，请重新保存' };
          const wanted = args.selection.toolIds;
          const conflicts = wanted.filter((toolId) => state.conflicts.includes(toolId));
          if (!args.selection.allowReplace && conflicts.length) return conflicts.map((toolId) => ({ toolId, path: pathOf(toolId), status: 'conflict', detail: '这个规则文件有资料库之外的修改。确认后才会用拼接结果替换。', existing: 'outside', proposed: rule.body }));
          const rows = wanted.map((toolId) => {
            if (state.failing.includes(toolId)) return { toolId, path: pathOf(toolId), status: 'failed', detail: '写入失败：目标文件被其它进程占用，请关闭占用后重试', existing: '', proposed: rule.body };
            if (state.written[toolId] === rule.version) return { toolId, path: pathOf(toolId), status: 'unchanged', detail: '拼接结果与当前文件一致', existing: rule.body, proposed: rule.body };
            state.written[toolId] = rule.version;
            return { toolId, path: pathOf(toolId), status: 'written', detail: '已写入拼接后的规则', existing: '', proposed: rule.body };
          });
          if (state.readbackFailsAfterSync) state.readbackFails = true;
          return rows;
        }
        if (['list_projects', 'list_accounts', 'list_mcp_definitions', 'list_mcp_placements', 'list_skill_packages'].includes(command)) return [];
        if (command === 'get_launch_settings') return { selected: 'auto', terminals: [{ id: 'auto', label: '系统默认', available: true }], cliMode: 'normal', projectMode: 'normal' };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'get_registered_tool_workspace' || command === 'get_registered_tool_context') return { effectiveContextId: null, probe: { selectedPath: null, installations: [], nativeFiles: [], nativeWrites: { state: 'unknown', reason: '' }, interfaceFormats: [], installUrl: '', upgradeHint: '', dependencies: [], installCommand: null, upgradeCommand: null, providerPresets: [] }, profiles: [], binding: null, snapshots: [], recoveryNeeded: [], common: null, customPath: null };
        if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
        return null;
      },
    },
  });
}

const retry = (page, t) => page.locator('[data-rule-result]').getByRole('button', { name: t('重试未完成的目标'), exact: true }).click();
export const ruleResultScenarios = [
  { name: 'partial', daily: true, state: '2 of 4 targets fail; retry offered', seed: { failing: ['opencode', 'kiro'] } },
  { name: 'conflict-kept', daily: true, state: 'declined replacement keeps conflict visible', seed: { conflicts: ['claude_code'] }, onConfirm: '取消' },
  { name: 'readback-pending', daily: true, state: 'placement readback failed: pending state', seed: { readbackFailsAfterSync: true } },
  { name: 'retried', state: 'retry succeeds for failed targets', seed: { failing: ['opencode', 'kiro'] }, after: async (page, t) => { await page.evaluate(() => { window.__rules.failing = []; }); await retry(page, t); await page.locator('[data-rule-result]:not([data-tone])').waitFor(); } },
  { name: 'list-stale-distributed', state: 'list read fails after save while writes succeed', seed: { listFailsAfterSave: true } },
  { name: 'outdated', state: 'rule changed elsewhere before retry', seed: { failing: ['kiro'] }, after: async (page, t) => { await page.evaluate(() => { window.__rules.failing = []; window.__bumpRule(); }); await retry(page, t); await page.locator('[data-rule-result]').getByText(t.contains('规则已在别处更新或删除，没有重试写入。请关闭后重新打开这条规则。')).waitFor(); } },
];

export async function runRuleResultsCapture({ browser, url, out, themes = ['light', 'dark'], widths = [1360], full = false, only = '', jobs = 3, locale = 'zh', invocation = 'node scripts/capture-library-rule-results.mjs' }) {
  const language = captureLanguage(locale);
  const t = await captureText(language);
  fs.mkdirSync(out, { recursive: true });
  const prune = previousCaptureCleanup(out, 'capture-rule-results-manifest.json');
  const pool = !only && !full ? ruleResultScenarios.filter((s) => s.daily) : ruleResultScenarios;
  const tasks = planTasks(pool, { themes, widths, full, only });
  const shots = [];
  const failures = [];
  await runPool(tasks, jobs, async ({ scene, theme, width, shotName }) => {
    const file = `${shotName}${localeSuffix(language)}.png`;
    const shot = { name: scene.name, file, theme, width, locale: language, state: scene.state, pageErrors: [], overflow: false, resultOverflow: false, actionError: null };
    let page = null;
    try {
      page = await browser.newPage({ viewport: captureViewport(width, 940), colorScheme: theme, locale: browserLocale(language), reducedMotion: 'reduce' });
      page.setDefaultTimeout(30000);
      page.on('pageerror', (error) => shot.pageErrors.push(error.message));
      await page.addInitScript(installMock, { tools, theme, ...scene.seed });
      await page.goto(url);
      await openPage(page, t, '资料库');
      const library = page.getByRole('region', { name: t('资料库内容') });
      await library.getByRole('tab', { name: t.contains('长期规则') }).click();
      await library.getByRole('button', { name: `Codex · ${t('已生效')}`, exact: true }).waitFor();
      await library.locator('[data-card-title]').first().click();
      const dialog = page.getByRole('dialog');
      await dialog.getByRole('textbox', { name: t('资料正文'), exact: true }).fill('先运行完整测试，再提交；提交说明写清楚原因和验证结果。');
      await dialog.locator('[data-dialog-save]').click();
      if (scene.onConfirm) await page.getByRole('dialog', { name: t('替换规则文件？') }).getByRole('button', { name: t(scene.onConfirm), exact: true }).click();
      await page.locator('[data-rule-result]').waitFor();
      await scene.after?.(page, t);
      await settleCapture(page);
      const over = await page.evaluate(findOverflow);
      const resultOver = await page.evaluate(() => { const el = document.querySelector('[data-rule-result]'); return !!el && el.scrollWidth > el.clientWidth + 1; });
      shot.overflow = over.length > 0;
      shot.resultOverflow = resultOver;
      await page.screenshot({ path: path.join(out, file), animations: 'disabled' });
      shots.push(shot);
      if (shot.pageErrors.length) failures.push({ type: 'pageerror', name: scene.name, theme, width, message: shot.pageErrors[0] });
      if (shot.overflow) failures.push({ type: 'overflow', name: scene.name, theme, width, over });
      if (shot.resultOverflow) failures.push({ type: 'overflow', name: scene.name, theme, width, message: 'rule result panel overflow' });
    } catch (error) {
      const message = String(error?.message ?? error).split('\n')[0];
      shot.actionError = message;
      failures.push({ type: 'scenario', name: scene.name, theme, width, message });
    } finally {
      await page?.close().catch(() => {});
    }
  });
  return writeGallery(out, {
    title: '长期规则分发结果捕获',
    manifestName: 'capture-rule-results-manifest.json',
    description: '合成 IPC 规则保存与分发结果（部分失败、冲突保留、回读待定与重试）。',
    invocation,
    shots,
    failures,
    prune,
    locale: language,
  });
}

if (isMainModule(import.meta.url)) {
  const parsed = parseCaptureArgs(process.argv.slice(2));
  if (parsed.list) { console.log(ruleResultScenarios.map((s) => s.name).join('\n')); process.exit(0); }
  const out = path.resolve(process.env.CLIORA_RULE_CAPTURE_OUT ?? process.env.CLIORA_CAPTURE_OUT ?? path.join(root, 'docs/verification/library-rule-results'));
  const buildDir = path.resolve(root, process.env.CLIORA_RULE_CAPTURE_BUILD_OUT ?? process.env.CLIORA_PRODUCT_BUILD_OUT ?? 'dist');
  let server = null;
  let browser = null;
  const stop = () => { void browser?.close().catch(() => {}); void server?.close().catch(() => {}); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    server = await startPreview(root, buildDir);
    browser = await chromium.launch();
    for (const locale of resolveCaptureLocales(process.argv.slice(2))) {
      const manifest = await runRuleResultsCapture({ browser, url: server.url, out: localeOut(out, locale), ...parsed, locale, invocation: ['node', 'scripts/capture-library-rule-results.mjs', ...process.argv.slice(2)].join(' ') });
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
