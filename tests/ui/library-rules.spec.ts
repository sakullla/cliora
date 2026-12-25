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

test('the rule editor title takes the full row and the group heading outranks field labels in a wide and a narrow window', async ({ page }) => {
  await installRules(page);
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.goto('/');
  const dialog = await openRuleEditor(page);
  const title = dialog.getByRole('textbox', { name: '标题', exact: true });
  await expect(title).toHaveValue(longTitle);
  for (const width of [1360, 720]) {
    await page.setViewportSize({ width, height: 900 });
    const metrics = await title.evaluate((input) => {
      const field = input.closest('label')!;
      const section = field.parentElement!;
      const heading = section.querySelector('h3')!;
      const project = Array.from(section.querySelectorAll(':scope > label')).find((label) => label !== field)!;
      const pad = (element: Element) => { const style = getComputedStyle(element); return parseFloat(style.paddingLeft) + parseFloat(style.paddingRight); };
      const size = (element: Element) => parseFloat(getComputedStyle(element).fontSize);
      return {
        input: input.getBoundingClientRect().width, section: section.getBoundingClientRect().width - pad(section),
        project: project.getBoundingClientRect().width,
        heading: size(heading), label: size(field), headingWeight: Number(getComputedStyle(heading).fontWeight), labelWeight: Number(getComputedStyle(field).fontWeight),
      };
    });
    // The title spans both columns: as wide as the section, wider than the project field beside the tags.
    expect(metrics.input, `${width}`).toBeGreaterThanOrEqual(metrics.section - 1);
    if (width >= 1000) expect(metrics.input, `${width}`).toBeGreaterThan(metrics.project * 1.5);
    // The group heading is one step above its field labels.
    expect(metrics.heading, `${width}`).toBeGreaterThan(metrics.label);
    expect(metrics.headingWeight, `${width}`).toBeGreaterThanOrEqual(metrics.labelWeight);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), `${width}`).toBeLessThanOrEqual(0);
  }
});

test('a rule written to every target with an unread placement state is neutral pending, and paths wrap at separators', async ({ page }) => {
  await installRules(page);
  await page.setViewportSize({ width: 720, height: 900 });
  await page.goto('/');
  const dialog = await openRuleEditor(page);
  await dialog.getByRole('textbox', { name: '资料正文', exact: true }).fill('先跑测试，再提交并写清原因');
  await page.evaluate(() => { (window as any).__rules.readbackFailsAfterSync = true; });
  await dialog.locator('[data-dialog-save]').click();
  const panel = dialog.getByRole('status', { name: '规则分发结果' });
  await expect(panel).toHaveAttribute('data-tone', 'pending');
  await expect(panel.locator('[data-rule-pending]')).toHaveText('待确认');
  await expect(panel.getByRole('listitem')).toHaveCount(2);
  // Neutral, not the warning surface.
  const colors = await panel.evaluate((element) => {
    const probe = document.createElement('div');
    probe.style.background = 'var(--warning-soft)';
    document.body.append(probe);
    const warning = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return { panel: getComputedStyle(element).backgroundColor, warning };
  });
  expect(colors.panel).not.toBe(colors.warning);
  // Each wrapped line of a path ends at a separator, never inside a directory name.
  const path = panel.getByRole('listitem').first().locator('small').first();
  await expect(path).toContainText('very-long-configuration-directory-name/codex');
  const lines = await path.evaluate((element) => {
    const range = document.createRange();
    const text = element.textContent ?? '';
    const ends: string[] = [];
    let lastTop: number | null = null;
    let offset = 0;
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      for (let index = 0; index < (node.textContent ?? '').length; index += 1) {
        range.setStart(node, index); range.setEnd(node, index + 1);
        const top = Math.round(range.getBoundingClientRect().top);
        if (lastTop !== null && top > lastTop + 2) ends.push(text[offset - 1]);
        lastTop = top; offset += 1;
      }
    }
    return { ends, wrapped: ends.length > 0, breaks: element.querySelectorAll('wbr').length };
  });
  expect(lines.breaks).toBeGreaterThan(0);
  for (const end of lines.ends) expect(['/', '\\']).toContain(end);
  // Reading the state again settles the result.
  await page.evaluate(() => { const state = (window as any).__rules; state.readbackFailsAfterSync = false; state.readbackFails = false; });
  await dialog.getByRole('button', { name: '重试写入状态', exact: true }).click();
  await expect(panel).not.toHaveAttribute('data-tone');
});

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
async function installMcpImport(page: Page) {
  await page.addInitScript(() => {
    const tools = [{ id: 'codex', name: 'Codex' }];
    const facet = { state: 'available', reason: '' };
    const registered = tools.map((tool) => ({ id: tool.id, name: tool.name, interfaceFormats: [], nativeConfig: facet, resources: facet }));
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any> = {}) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: tools.map((tool) => tool.id), theme: 'system' }, tools: registered.map((tool) => ({ ...tool, installation: 'not_checked', configuration: 'not_checked' })) };
        if (command === 'list_cli_adapters') return { registered, managedIds: tools.map((tool) => tool.id), preservedUnknown: [] };
        if (command === 'preview_mcp_draft') {
          if (args.draft.name === 'bad') throw { message: 'uvx 不在 PATH 中，无法解析命令' };
          return { draft: args.draft, targets: [] };
        }
        if (command === 'get_registered_tool_workspace') return {
          probe: { selectedPath: null, installations: [], nativeFiles: [], nativeWrites: { state: 'unknown', reason: '' }, interfaceFormats: [], providerPresets: [], dependencies: [], installUrl: '', upgradeHint: '', installCommand: null, upgradeCommand: null },
          profiles: [], common: null, binding: null, effectiveContextId: null, snapshots: [], recoveryNeeded: [], customPath: null,
        };
        if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
        if (command.startsWith('list_')) return [];
        return null;
      } },
    });
  });
}

test('an MCP import preview names the entry it cannot preview, aligns values and uses read-only labels', async ({ page }) => {
  await installMcpImport(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '资料库', exact: true }).click();
  await page.getByRole('tab', { name: /^MCP/ }).click();
  await page.getByRole('button', { name: '新建 MCP', exact: true }).first().click();
  const editor = page.getByRole('dialog', { name: '新建 MCP' });
  await editor.getByRole('button', { name: '粘贴导入' }).click();
  await editor.getByRole('textbox', { name: '粘贴 MCP JSON' }).fill(JSON.stringify({ mcpServers: { good: { command: 'npx', args: ['-y', 'good-server'] }, bad: { command: 'uvx', args: ['bad-server'] } } }));
  await editor.getByRole('button', { name: '批量导入 2 项' }).click();
  const review = page.getByRole('dialog', { name: '审查 MCP 导入' });
  // Auto-previews on open without requiring an extra click.
  const items = review.getByRole('list', { name: '待导入 MCP 列表' }).locator(':scope > li');
  const good = items.filter({ hasText: 'good-server' });
  const bad = items.filter({ hasText: 'bad-server' });
  await expect(good.getByText('已预览', { exact: true })).toBeVisible();
  // The failed entry is not "previewed": it says it cannot be previewed and why.
  await expect(bad.locator('[data-preview-state="unavailable"]')).toHaveText('无法预览');
  await expect(bad.getByRole('alert')).toContainText('uvx 不在 PATH 中');
  await expect(good.locator('[data-preview-state]')).toHaveCount(0);
  // Read-only review: no edit-form hint in the labels.
  const review0 = good.getByRole('definition').first().locator('xpath=ancestor::dl');
  await expect(review0).not.toContainText('每行一项');
  await expect(review0).toContainText('参数');
  // Every value in the list starts at the same x.
  const lefts = await review0.locator('dd').evaluateAll((values) => values.map((value) => Math.round(value.getBoundingClientRect().left)));
  expect(lefts.length).toBeGreaterThan(2);
  expect(new Set(lefts).size).toBe(1);
});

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

test('an unsaved rule survives a change of width and asks before it is dropped', async ({ page }) => {
  await installRules(page);
  await addSecondRule(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  const library = await openRules(page);
  await library.locator('[data-library-detail]').getByRole('button', { name: '修改', exact: true }).click();
  const editor = page.getByRole('dialog').filter({ has: page.getByRole('textbox', { name: '资料正文' }) });
  const title = editor.getByRole('textbox', { name: '标题', exact: true });
  await title.fill('尚未保存的标题');
  for (const width of [1100, 1440, 720, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(library.locator('[data-library-split]')).toHaveCount(1);
    await expect(title).toHaveValue('尚未保存的标题');
  }
  // Leaving for another rule means closing the editor, which asks first.
  await editor.getByRole('button', { name: '关闭', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: '放弃未保存修改？' });
  await confirm.getByRole('button', { name: '取消', exact: true }).click();
  await expect(title).toHaveValue('尚未保存的标题');
});

test('a window too narrow for both shows the list or the rule, with a way back', async ({ page }) => {
  await installRules(page);
  await addSecondRule(page);
  await page.setViewportSize({ width: 640, height: 900 });
  await page.goto('/');
  const library = await openRules(page);
  const row = library.getByRole('list', { name: '规则列表' }).getByRole('button', { name: '示例第二条规则', exact: true });
  const detail = library.locator('[data-library-detail]');
  await expect(detail).toBeHidden();
  await row.click();
  await expect(detail).toContainText('第二条规则的完整正文');
  await expect(row).toBeHidden();
  await library.getByRole('button', { name: '返回列表', exact: true }).click();
  await expect(detail).toBeHidden();
  await expect(row).toBeFocused();
  await row.click();
  await detail.getByRole('button', { name: '修改', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('textbox', { name: '标题', exact: true })).toHaveValue('示例第二条规则');
});
