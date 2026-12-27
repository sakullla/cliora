import { installPromptFixtureBridge } from '../../scripts/capture-prompt-fixtures.mjs';
import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';

test.beforeEach(async ({ page }) => { await page.addInitScript(installPromptFixtureBridge); });

const ruleTools = [
  { id: 'codex', name: 'Codex' },
  { id: 'claude_code', name: 'Claude Code' },
];
const longTitle = '提交前先运行全部单元测试、浏览器回归与构建检查并写清楚改动原因的长期约定';

/** One long-titled rule bound to two CLIs; the placement read can fail after a write. */
async function installRules(page: Page) {
  await page.addInitScript(({ tools, title }) => {
    const rule = { id: 'rule-1', kind: 'rule', title, body: '先跑测试再提交', category: '', projectId: null, version: 1, updatedAt: 1 };
    const state = { bound: tools.map((tool) => tool.id), readbackFails: false, readbackFailsAfterSync: false, conflict: false, replaceCalls: 0 };
    const facet = { state: 'available', reason: '' };
    const descriptor = (tool: { id: string; name: string }) => ({
      id: tool.id, name: tool.name, interfaceFormats: [], projectModelOverride: false, yoloAvailable: false, launchForm: 'terminal',
      nativeConfig: facet, launch: facet, resume: facet, resources: facet, history: facet,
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
          if (command === 'list_library_items') return args.kind === 'rule' ? [{ ...rule }] : [];
          if (command === 'save_library_item') { Object.assign(rule, args.draft, { version: rule.version + 1, updatedAt: 2 }); return { ...rule }; }
          if (command === 'list_rule_placements') {
            if (state.readbackFails) throw { message: 'fixture placement denied' };
            return state.bound.map((toolId) => ({ ruleId: rule.id, toolId, scope: 'global', projectPath: null, state: 'current' }));
          }
          if (command === 'sync_rule_clients') {
            if (state.conflict && !args.selection?.allowReplace) {
              return args.selection.toolIds.map((toolId: string) => ({
                toolId,
                path: pathOf(toolId),
                status: 'conflict',
                detail: '本地规则文件已有不同内容，请核对后决定是否替换',
                existing: '旧约定：只运行冒烟测试',
                proposed: rule.body,
              }));
            }
            if (args.selection?.allowReplace) state.replaceCalls += 1;
            if (state.readbackFailsAfterSync) state.readbackFails = true;
            return args.selection.toolIds.map((toolId: string) => ({ toolId, path: pathOf(toolId), status: 'written', detail: '已写入拼接后的规则', existing: '', proposed: rule.body }));
          }
          if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'get_registered_tool_workspace') return {
            probe: { selectedPath: null, installations: [], nativeFiles: [], nativeWrites: { state: 'unknown', reason: '' }, interfaceFormats: [], providerPresets: [], dependencies: [], installUrl: '', upgradeHint: '', installCommand: null, upgradeCommand: null },
            profiles: [], common: null, binding: null, effectiveContextId: null, snapshots: [], recoveryNeeded: [], customPath: null,
          };
          if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
          return [];
        },
      },
    });
  }, { tools: ruleTools, title: longTitle });
}

async function openRuleEditor(page: Page) {
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '资料库' }).click();
  const library = page.getByRole('region', { name: '资料库内容' });
  await library.getByRole('tab', { name: /长期规则/ }).click();
  await expect(library.getByRole('button', { name: 'Codex · 已生效', exact: true })).toBeEnabled();
  await library.getByRole('button', { name: longTitle, exact: true }).click();
  return page.getByRole('dialog');
}

test('a rule override conflict renders the structured line-by-line diff table before replacing', async ({ page }) => {
  await installRules(page);
  await page.goto('/');
  const dialog = await openRuleEditor(page);
  await dialog.getByRole('textbox', { name: '资料正文', exact: true }).fill('新约定：先跑全部回归再提交');
  await page.evaluate(() => { (window as any).__rules.conflict = true; });
  await dialog.locator('[data-dialog-save]').click();

  const conflictDialog = page.getByRole('dialog', { name: '替换规则文件？' });
  await expect(conflictDialog).toBeVisible();
  const diffTable = conflictDialog.getByRole('table', { name: '逐行差异' }).first();
  await expect(diffTable).toBeVisible();
  await expect(diffTable).toContainText('旧约定：只运行冒烟测试');
  await expect(diffTable).toContainText('新约定：先跑全部回归再提交');

  await conflictDialog.getByRole('button', { name: '取消', exact: true }).click();
  await expect(conflictDialog).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__rules.replaceCalls)).toBe(0);

  await dialog.getByRole('textbox', { name: '资料正文', exact: true }).fill('新约定：先跑全部回归与构建再提交');
  await dialog.locator('[data-dialog-save]').click();
  await expect(conflictDialog).toBeVisible();
  await expect(conflictDialog.getByRole('table', { name: '逐行差异' }).first()).toContainText('新约定：先跑全部回归与构建再提交');
  await conflictDialog.getByRole('button', { name: '替换并写入', exact: true }).click();
  await expect(conflictDialog).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (window as any).__rules.replaceCalls)).toBe(1);
});

/** MCP library import where one entry cannot be previewed. */

/** A second rule, so there is something to move to. */
async function addSecondRule(page: Page) {
  await page.addInitScript(() => {
    const internals = (window as any).__TAURI_INTERNALS__;
    const original = internals.invoke;
    internals.invoke = async (command: string, args: Record<string, any> = {}) => {
      const rows = await original(command, args);
      return command === 'list_library_items' && args.kind === 'rule' ? [...rows, { id: 'rule-2', kind: 'rule', title: '示例第二条规则', body: '第二条规则的完整正文', category: '', projectId: null, version: 1, updatedAt: 1 }] : rows;
    };
  });
}

async function openRules(page: Page) {
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '资料库' }).click();
  const library = page.getByRole('region', { name: '资料库内容' });
  await library.getByRole('tab', { name: /长期规则/ }).click();
  await expect(library.locator('[data-library-id]')).toHaveCount(2);
  return library;
}

test('a wide window reads rules beside the list by mouse and keyboard, and the editor returns focus', async ({ page }) => {
  await installRules(page);
  await addSecondRule(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  const library = await openRules(page);
  const row = (name: string) => library.getByRole('list', { name: '规则列表' }).getByRole('button', { name, exact: true });
  const detail = library.locator('[data-library-detail]');
  const edit = detail.getByRole('button', { name: '修改', exact: true });
  await expect(detail).toContainText('先跑测试再提交');

  // One click shows the other rule at once, marks it current and opens nothing.
  await row('示例第二条规则').click();
  await expect(detail).toContainText('第二条规则的完整正文');
  await expect(row('示例第二条规则')).toHaveAttribute('aria-current', 'true');
  await expect(edit).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);

  // Arrows move and select, Enter opens the current one, closing comes back to the row.
  await page.keyboard.press('ArrowUp');
  await expect(row(longTitle)).toBeFocused();
  await expect(row(longTitle)).toHaveAttribute('aria-current', 'true');
  await expect(detail).toContainText('先跑测试再提交');
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('textbox', { name: '标题', exact: true })).toHaveValue(longTitle);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(row(longTitle)).toBeFocused();

  // The visible edit button does the same and takes the focus back.
  await edit.click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(edit).toBeFocused();
});

