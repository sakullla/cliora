import { installPromptFixtureBridge } from '../../scripts/capture-prompt-fixtures.mjs';
import { type Locator, type Page } from '@playwright/test';
import { expect, test } from './sharedPage';

// The library as one list; from about 1100px it stands beside the open entry (library-tags and library-rules cover that).
test.beforeEach(({ page }) => page.setViewportSize({ width: 1104, height: 720 }));

test.beforeEach(async ({ page }) => { await page.addInitScript(installPromptFixtureBridge); });

/** Two Skill-capable CLIs, so a run always has more than one target. */
const tools = [
  { id: 'codex', name: 'Codex' },
  { id: 'claude_code', name: 'Claude Code' },
];

type Config = {
  /** Per-target preview status; anything missing is 'ready'. */
  previews?: Record<string, 'ready' | 'conflict'>;
  /** Per-target install result; anything missing is installed. */
  installs?: Record<string, 'installed' | 'failed' | 'already_current'>;
  /** Per-target removal result; anything missing is removed. */
  removes?: Record<string, 'removed' | 'failed'>;
  /** Initial read failures; tests flip them through `window.__skillReads`. */
  reads?: { packagesFail?: boolean; installsFail?: boolean };
  /** Starts with one library package installed on Codex. */
  seeded?: boolean;
  /** With `seeded`, leaves the package uninstalled so its marks can install. */
  uninstalled?: boolean;
  /** Reported install locations of the seeded package; the default is Codex global. */
  placement?: Array<{ toolId: string; scope?: 'global' | 'project'; projectPath?: string | null; state?: string }>;
  /** Projects the scope picker can switch to. */
  projects?: Array<{ id: string; name: string; path: string }>;
};

async function mockLibrary(page: Page, config: Config = {}) {
  await page.addInitScript(({ tools, config }) => {
    const packages: Array<Record<string, unknown>> = config.seeded ? [{ id: 'pkg-seed', name: 'seeded-skill', description: 'Seeded fixture', compatibility: null, source: '/tmp/seed', digest: 'seed', fileCount: 1, updatedAt: 1, inLibrary: true }] : [];
    const reads = { packagesFail: !!config.reads?.packagesFail, installsFail: !!config.reads?.installsFail };
    const writes: unknown[] = [];
    const descriptor = (tool: { id: string; name: string }) => ({
      id: tool.id, name: tool.name, interfaceFormats: [], projectModelOverride: false, yoloAvailable: false,
      launchForm: 'terminal', nativeConfig: { state: 'available', reason: '' }, launch: { state: 'available', reason: '' },
      resume: { state: 'available', reason: '' }, resources: { state: 'available', reason: '' }, history: { state: 'available', reason: '' },
      management: { accounts: false, mcp: false, skills: true, agents: false, plugins: false, projectPlugins: false },
    });
    Object.assign(window, {
      isTauri: true,
      __distWrites: writes,
      __skillReads: reads,
      /** While true, install_skill answers only after a test releases it. */
      __skillDeferInstall: false,
      __skillInstallWaiters: [] as Array<() => void>,
      /** While true, install-location reads stay unresolved. */
      __skillDeferWorkspace: false,
      __skillWorkspaceWaiters: [] as Array<() => void>,
      __TAURI_INTERNALS__: {
        invoke: async (command: string, args: Record<string, any> = {}) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: tools.map((tool) => tool.id), theme: 'system' }, tools: tools.map((tool) => ({ id: tool.id, name: tool.name, installation: 'not_checked', configuration: 'not_checked' })) };
          if (command === 'list_cli_adapters') return { registered: tools.map(descriptor), managedIds: tools.map((tool) => tool.id), preservedUnknown: [] };
          if (command === 'list_projects') return (config.projects ?? []).map((project) => ({ ...project, available: true, preferredTool: null, lastOpened: 1, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {}, reapplyProfiles: {} }));
          if (command === 'list_rule_placements' || command === 'list_mcp_definitions' || command === 'list_mcp_placements') return [];
          if (command === 'list_library_items') return [];
          if (command === 'list_accounts') return [];
          if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'get_registered_tool_workspace') {
            if ((window as any).__skillDeferWorkspace) await new Promise<void>((resolve) => { (window as any).__skillWorkspaceWaiters.push(resolve); });
            return {
              probe: { selectedPath: null, installations: [], nativeFiles: [], nativeWrites: { state: 'unknown', reason: '尚未安装' }, interfaceFormats: [], providerPresets: [], dependencies: [], installUrl: '', upgradeHint: '', installCommand: null, upgradeCommand: null },
              profiles: [], common: null, binding: null, effectiveContextId: null, snapshots: [], recoveryNeeded: [], customPath: null,
            };
          }
          if (command === 'list_skill_packages') {
            if (reads.packagesFail) throw { message: 'skill package fixture denied' };
            return packages;
          }
          if (command === 'list_skill_installations') {
            if (reads.installsFail) throw { message: 'skill install fixture denied' };
            if (args.packageId !== 'pkg-seed' || config.uninstalled) return [];
            return (config.placement ?? [{ toolId: 'codex' }]).map((place) => ({ packageId: 'pkg-seed', toolId: place.toolId, scope: place.scope ?? 'global', projectPath: place.projectPath ?? null, contextId: null, targetPath: `/tmp/${place.toolId}/skills/seeded-skill`, state: place.state ?? 'current', digest: 'seed' }));
          }
          if (command === 'list_skill_zip_entries') return [''];
          if (command === 'preview_skill_https_zip') return { name: 'alpha', source: args.source, digest: 'new-digest', existingDigest: null, fileCount: 2, changes: [], compatibility: null };
          if (command === 'import_skill_https_zip') {
            const item = { id: 'pkg-alpha', name: 'alpha', description: 'Fixture skill', compatibility: null, source: args.source, digest: 'new-digest', fileCount: 2, updatedAt: 1, inLibrary: true };
            packages.push(item);
            return item;
          }
          if (command === 'preview_skill_target') {
            writes.push({ command, args });
            const status = config.previews?.[String(args.toolId)] ?? 'ready';
            return { path: `/tmp/${args.toolId}/skills/alpha`, status, detail: status === 'conflict' ? '同名内容有外部修改' : '将写入这个 CLI', previewToken: `${args.toolId}-token`, existingDigest: status === 'conflict' ? 'old-digest' : null, packageDigest: 'new-digest', changes: [] };
          }
          if (command === 'install_skill') {
            writes.push({ command, args });
            if ((window as any).__skillDeferInstall) await new Promise<void>((resolve) => { (window as any).__skillInstallWaiters.push(resolve); });
            // Tests flip `window.__skillInstallMode` to change a target between runs.
            const overrides = (window as any).__skillInstallMode ?? {};
            const result = overrides[String(args.toolId)] ?? config.installs?.[String(args.toolId)] ?? 'installed';
            return { toolId: args.toolId, scope: args.scope, projectPath: args.projectPath, path: `/tmp/${args.toolId}/skills/alpha`, status: result, detail: result === 'failed' ? '写入失败：目录不可写' : result === 'already_current' ? '原生内容已相同' : '完成' };
          }
          if (command === 'remove_skill') {
            writes.push({ command, args });
            const overrides = (window as any).__skillRemoveMode ?? {};
            const result = overrides[String(args.toolId)] ?? config.removes?.[String(args.toolId)] ?? 'removed';
            return { toolId: args.toolId, scope: args.scope, projectPath: args.projectPath, path: `/tmp/${args.toolId}/skills/seeded-skill`, status: result, detail: result === 'failed' ? '目录不可写' : '完成' };
          }
          return null;
        },
      },
    });
  }, { tools, config });
}

async function openSkills(page: Page) {
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '资料库' }).click();
  await page.getByRole('region', { name: '资料库内容' }).getByRole('tab', { name: 'Skill', exact: true }).click();
}

/** Imports one Skill from a URL, installing to whichever CLIs are checked. */
async function importSkill(page: Page, targets: string[]) {
  // The toolbar action and the empty state both open the same dialog.
  await page.getByRole('button', { name: '添加 Skill', exact: true }).first().click();
  // Named, because a conflicted run opens the replace flow dialog right after this one closes.
  const dialog = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: '添加 Skill', exact: true }) });
  for (const name of targets) await dialog.getByRole('checkbox', { name, exact: true }).check();
  await dialog.getByRole('textbox', { name: '归档地址' }).fill('https://example.com/alpha.zip');
  await dialog.getByRole('button', { name: '导入地址' }).click();
  await expect(dialog).toHaveCount(0);
}

const resultPanel = (page: Page) => page.getByRole('status', { name: '分发结果' });

test('a failed target keeps its own row next to the target that worked', async ({ page }) => {
  await mockLibrary(page, { installs: { claude_code: 'failed' } });
  await page.goto('/');
  await openSkills(page);
  await importSkill(page, ['Codex', 'Claude Code']);
  const panel = resultPanel(page);
  await expect(panel).toBeVisible();
  // A partial run is a warning, and the headline counts every target it attempted.
  await expect(panel).toHaveAttribute('data-tone', 'warning');
  await expect(panel).toContainText('1 个成功，1 个失败');
  const rows = panel.getByRole('listitem');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toHaveAttribute('data-state', 'ok');
  await expect(rows.nth(0)).toContainText('Codex');
  await expect(rows.nth(1)).toHaveAttribute('data-state', 'failed');
  await expect(rows.nth(1)).toContainText('写入失败：目录不可写');
  // Failures keep the alert; the panel replaces the success toast.
  await expect(page.getByRole('alert').filter({ hasText: 'Claude Code：写入失败：目录不可写' })).toBeVisible();
});

test('a partial Skill import names the unfinished target and retries only that one', async ({ page }) => {
  await mockLibrary(page, { installs: { claude_code: 'failed' } });
  await page.goto('/');
  await openSkills(page);
  await importSkill(page, ['Codex', 'Claude Code']);
  const panel = resultPanel(page);
  await expect(panel).toHaveAttribute('data-tone', 'warning');
  await expect(panel).toContainText('1 个成功，1 个失败');
  await expect(panel.getByRole('listitem').filter({ hasText: 'Claude Code' })).toContainText('写入失败：目录不可写');
  await page.evaluate(() => { (window as any).__skillInstallMode = { claude_code: 'installed' }; });
  await panel.getByRole('button', { name: '重试未完成的目标', exact: true }).click();
  // Recovery keeps the row that already worked and re-checks the unfinished target.
  await expect(panel).not.toHaveAttribute('data-tone', 'warning');
  await expect(panel.getByRole('listitem')).toHaveCount(2);
  await expect(panel.getByRole('listitem').filter({ hasText: 'Codex' })).toHaveAttribute('data-state', 'ok');
  await expect(panel.getByRole('listitem').filter({ hasText: 'Claude Code' })).toHaveAttribute('data-state', 'ok');
  await expect(panel.getByRole('button', { name: '重试未完成的目标', exact: true })).toHaveCount(0);
  const installs = await page.evaluate(() => (window as any).__distWrites.filter((entry: { command: string }) => entry.command === 'install_skill').map((entry: { args: { toolId: string } }) => entry.args.toolId));
  expect(installs).toEqual(['codex', 'claude_code', 'claude_code']);
});

/* Skill dialog runs: every row keeps the range it was written in, and a retry only
   touches the targets that failed in that same range. */

/* MCP: the library save, the pre-submit target set and each committed target are separate claims. */

/* Long-term rules: the body save, the list refresh and each target's update are reported apart. */const ruleTools = [
  { id: 'codex', name: 'Codex' },
  { id: 'claude_code', name: 'Claude Code' },
  { id: 'opencode', name: 'OpenCode' },
  { id: 'kiro', name: 'Kiro' },
];

type RuleFixture = { bound?: string[]; failing?: string[]; conflicts?: string[] };

async function mockRules(page: Page, config: RuleFixture = {}) {
  await page.addInitScript(({ tools, config }) => {
    const rule = { id: 'rule-1', kind: 'rule', title: '提交约定', body: '先跑测试再提交', category: '', projectId: null, version: 1, updatedAt: 1 };
    const state = {
      bound: [...(config.bound ?? tools.map((tool) => tool.id))],
      failing: [...(config.failing ?? [])],
      conflicts: [...(config.conflicts ?? [])],
      written: {} as Record<string, number>,
      saves: 0,
      listFails: false,
      readbackFails: false,
      readbackFailsAfterSync: false,
      syncs: [] as Array<{ expectedVersion: number; toolIds: string[]; scope: string; allowReplace: boolean }>,
      bumpVersion: () => { rule.version += 1; },
    };
    const descriptor = (tool: { id: string; name: string }) => ({
      id: tool.id, name: tool.name, interfaceFormats: [], projectModelOverride: false, yoloAvailable: false,
      launchForm: 'terminal', nativeConfig: { state: 'available', reason: '' }, launch: { state: 'available', reason: '' },
      resume: { state: 'available', reason: '' }, resources: { state: 'available', reason: '' }, history: { state: 'available', reason: '' },
      management: { accounts: false, mcp: false, skills: false, agents: false, plugins: false, projectPlugins: false, rules: { global: true, project: false, catalog: false, globalReason: '', projectReason: '' } },
    });
    const pathOf = (toolId: string) => `C:/Users/fixture-user/AppData/Roaming/very-long-configuration-directory-name/${toolId}/nested/rules/AGENTS.md`;
    Object.assign(window, {
      isTauri: true,
      __rules: state,
      __TAURI_INTERNALS__: {
        transformCallback: () => 1,
        invoke: async (command: string, args: Record<string, any> = {}) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: tools.map((tool) => tool.id), theme: 'system' }, tools: tools.map((tool) => ({ id: tool.id, name: tool.name, installation: 'not_checked', configuration: 'not_checked' })) };
          if (command === 'list_cli_adapters') return { registered: tools.map(descriptor), managedIds: tools.map((tool) => tool.id), preservedUnknown: [] };
          if (command === 'list_library_items') {
            if (args.kind !== 'rule') return [];
            if (state.listFails) throw { message: '资料列表读取失败' };
            return [{ ...rule }];
          }
          if (command === 'save_library_item') {
            if (args.draft.expectedVersion !== rule.version) throw { message: 'fixture version conflict' };
            state.saves += 1;
            Object.assign(rule, args.draft, { version: rule.version + 1, updatedAt: 2 });
            return { ...rule };
          }
          if (command === 'list_rule_placements') {
            if (state.readbackFails) throw { message: 'fixture placement denied' };
            return state.bound.map((toolId) => ({ ruleId: rule.id, toolId, scope: 'global', projectPath: null, state: 'current' }));
          }
          if (command === 'sync_rule_clients') {
            const selection = args.selection;
            state.syncs.push({ expectedVersion: args.expectedVersion, toolIds: [...selection.toolIds].sort(), scope: selection.scope, allowReplace: !!selection.allowReplace });
            if (args.expectedVersion !== rule.version) throw { message: '规则正文已变化，请重新保存' };
            const wanted: string[] = selection.toolIds;
            const conflicts = wanted.filter((toolId) => state.conflicts.includes(toolId));
            if (!selection.allowReplace && conflicts.length) return conflicts.map((toolId) => ({ toolId, path: pathOf(toolId), status: 'conflict', detail: '这个规则文件有资料库之外的修改。', existing: 'outside', proposed: rule.body }));
            const rows = wanted.map((toolId) => {
              if (state.failing.includes(toolId)) return { toolId, path: pathOf(toolId), status: 'failed', detail: `${toolId} 目录不可写`, existing: '', proposed: rule.body };
              if (state.written[toolId] === rule.version) return { toolId, path: pathOf(toolId), status: 'unchanged', detail: '拼接结果与当前文件一致', existing: rule.body, proposed: rule.body };
              state.written[toolId] = rule.version;
              if (!state.bound.includes(toolId)) state.bound.push(toolId);
              return { toolId, path: pathOf(toolId), status: 'written', detail: '已写入拼接后的规则', existing: '', proposed: rule.body };
            });
            // Targets left out of the selection are unbound, as the native command does.
            for (const toolId of state.bound.filter((id) => !wanted.includes(id))) {
              state.bound = state.bound.filter((id) => id !== toolId);
              rows.push({ toolId, path: pathOf(toolId), status: 'written', detail: '已移除', existing: rule.body, proposed: '' });
            }
            if (state.readbackFailsAfterSync) state.readbackFails = true;
            return rows;
          }
          if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'get_registered_tool_workspace') return {
            probe: { selectedPath: null, installations: [], nativeFiles: [], nativeWrites: { state: 'unknown', reason: '尚未安装' }, interfaceFormats: [], providerPresets: [], dependencies: [], installUrl: '', upgradeHint: '', installCommand: null, upgradeCommand: null },
            profiles: [], common: null, binding: null, effectiveContextId: null, snapshots: [], recoveryNeeded: [], customPath: null,
          };
          if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
          return [];
        },
      },
    });
  }, { tools: ruleTools, config });
}

async function openRule(page: Page) {
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '资料库' }).click();
  const library = page.getByRole('region', { name: '资料库内容' });
  await library.getByRole('tab', { name: /长期规则/ }).click();
  const narrow = page.viewportSize()!.width < 680;
  // Too narrow for a list and a detail: the row shows the detail, which has the marks and the edit button.
  if (narrow) await library.getByRole('button', { name: '提交约定', exact: true }).click();
  await expect(library.getByRole('button', { name: 'Codex · 已生效', exact: true })).toBeEnabled();
  if (narrow) await library.locator('[data-library-detail]').getByRole('button', { name: '修改', exact: true }).click();
  else await library.getByRole('button', { name: '提交约定', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox', { name: '资料正文', exact: true }).fill('先跑测试，再提交并写清原因');
  return dialog;
}

const rulePanel = (scope: Locator) => scope.getByRole('status', { name: '规则分发结果' });
const ruleState = (page: Page) => page.evaluate(() => {
  const state = (window as any).__rules;
  return { saves: state.saves as number, bound: [...state.bound].sort() as string[], syncs: state.syncs as Array<{ expectedVersion: number; toolIds: string[]; allowReplace: boolean }> };
});

test('a rule save lists every target result and the retry keeps successful bindings', async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 900 });
  await mockRules(page, { failing: ['opencode', 'kiro'] });
  await page.goto('/');
  const dialog = await openRule(page);
  await dialog.locator('[data-dialog-save]').click();
  const panel = rulePanel(dialog);
  await expect(panel).toBeVisible();
  await expect(panel).toHaveAttribute('data-tone', 'warning');
  await expect(panel).toContainText('正文已保存');
  await expect(panel).toContainText('2 个已更新');
  await expect(panel).toContainText('2 个失败');
  const rows = panel.getByRole('listitem');
  await expect(rows).toHaveCount(4);
  await expect(rows.filter({ hasText: 'Codex' })).toHaveAttribute('data-state', 'written');
  await expect(rows.filter({ hasText: 'Claude Code' })).toHaveAttribute('data-state', 'written');
  await expect(rows.filter({ hasText: 'OpenCode' })).toHaveAttribute('data-state', 'failed');
  await expect(rows.filter({ hasText: 'OpenCode' })).toContainText('opencode 目录不可写');
  await expect(rows.filter({ hasText: 'Kiro' })).toContainText('kiro 目录不可写');
  await expect(rows.filter({ hasText: 'Kiro' })).toContainText('very-long-configuration-directory-name/kiro');
  // The draft is kept and the result stays readable without page-level overflow in a narrow window.
  await expect(dialog.getByRole('textbox', { name: '资料正文', exact: true })).toHaveText('先跑测试，再提交并写清原因');
  const overflow = await panel.evaluate((element) => ({ panel: element.scrollWidth - element.clientWidth, page: document.documentElement.scrollWidth - document.documentElement.clientWidth }));
  expect(overflow.panel).toBeLessThanOrEqual(1);
  expect(overflow.page).toBeLessThanOrEqual(1);
  let state = await ruleState(page);
  expect(state.saves).toBe(1);
  expect(state.syncs).toHaveLength(1);

  await page.evaluate(() => { (window as any).__rules.failing = []; });
  const retry = panel.getByRole('button', { name: '重试未完成的目标', exact: true });
  await retry.focus();
  await page.keyboard.press('Enter');
  await expect(panel).not.toHaveAttribute('data-tone', 'warning');
  await expect(rows.filter({ hasText: 'Codex' })).toHaveAttribute('data-state', 'unchanged');
  await expect(rows.filter({ hasText: 'OpenCode' })).toHaveAttribute('data-state', 'written');
  await expect(rows.filter({ hasText: 'Kiro' })).toHaveAttribute('data-state', 'written');
  await expect(panel.getByRole('button', { name: '重试未完成的目标', exact: true })).toHaveCount(0);
  state = await ruleState(page);
  // The retry sends the full expected target set at the saved version, never just the failed ids.
  expect(state.saves).toBe(1);
  expect(state.syncs).toHaveLength(2);
  expect(state.syncs[1]).toMatchObject({ expectedVersion: 2, toolIds: ['claude_code', 'codex', 'kiro', 'opencode'], allowReplace: false });
  expect(state.bound).toEqual(['claude_code', 'codex', 'kiro', 'opencode']);
});

