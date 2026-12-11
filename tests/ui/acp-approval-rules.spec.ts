import type { Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { installAcpMock, openWorkbench, snapshot } from './acpMock';

/**
 * R9 / ADR-9: auto-approval switched while a conversation runs (the settings popover,
 * the More menu, and a small header badge while it is on), and "always allow" rules
 * saved from an approval card's secondary menu, listed and removed under Settings →
 * Advanced. The mock decides each request the way the host does (auto-approval, then a
 * saved rule, otherwise a card); the host's own matching is covered by the Rust tests
 * in src-tauri/src/acp/permission_rules.rs and tests/launch/acp_session_ops.rs.
 * Synthetic IPC only.
 */

const testState = (page: Page) => page.evaluate(() => (window as any).__acpTest);
const panelOf = (page: Page, id = 'a1') => page.locator(`[data-acp="true"][data-pane-session="${id}"]`);
const stage = (page: Page) => page.getByRole('region', { name: '当前会话' });
const badgeOf = (page: Page) => stage(page).locator('[data-acp-auto-approve-badge]');

const choice = (value: string, name: string) => ({ value, name, description: null, group: null });
/** Enough negotiated options that the extras fold into the settings popover. */
const foldedConfig = {
  modes: null,
  models: null,
  options: [
    { id: 'mode', name: '权限模式', description: null, category: 'mode', type: 'select' as const, currentValue: 'code', options: [choice('ask', '提问'), choice('code', '写代码')] },
    { id: 'model', name: 'Model', description: null, category: 'model', type: 'select' as const, currentValue: 'm1', options: [choice('m1', 'Model One'), choice('m2', 'Model Two')] },
    { id: 'effort', name: '思考强度', description: null, category: 'thought_level', type: 'select' as const, currentValue: 'high', options: [choice('low', '低'), choice('high', '高')] },
    { id: 'fast', name: 'Fast mode', description: null, category: null, type: 'select' as const, currentValue: 'off', options: [choice('off', 'Off'), choice('on', 'On')] },
    { id: 'web', name: '联网搜索', description: null, category: null, type: 'boolean' as const, currentValue: true, options: [] },
  ],
};

function running(overrides: Record<string, unknown> = {}) {
  return snapshot({
    id: 'a1',
    state: 'running',
    timeline: [{ kind: 'message', id: 'u1', role: 'user', text: '跑一下测试', truncated: false, turnId: 'turn-1', subagent: null }] as never,
    ...overrides,
  });
}

async function ask(page: Page, call: { callId: string; title: string; toolKind: string; command?: string; requestId: string; options?: Array<{ optionId: string; name: string; kind: string }> }) {
  await page.evaluate((value) => (window as any).__acpAskPermission('a1', value), call);
}

test('the settings popover switches auto-approval: the badge appears and the next request is allowed; off brings the card back', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  await installAcpMock(page, { interaction: 'acp', conversations: [running({ autoApproveToggle: true, config: foldedConfig })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  // Off by default: no badge, no new resident control.
  await expect(panel.locator('[data-acp-settings-more]')).toBeVisible();
  await expect(badgeOf(page)).toHaveCount(0);
  await expect(panel.locator('[data-acp-auto-approve-switch]')).toHaveCount(0);

  await panel.locator('[data-acp-settings-more]').click();
  const popover = panel.locator('[data-acp-settings-popover]');
  await expect(popover).toBeVisible();
  const autoRow = popover.locator('[data-acp-auto-approve-switch]');
  const siblingRow = popover.locator('[data-setting]').first();
  const [autoBox, siblingBox, popoverBox] = await Promise.all([
    autoRow.boundingBox(),
    siblingRow.boundingBox(),
    popover.boundingBox(),
  ]);
  expect(autoBox).not.toBeNull();
  expect(siblingBox).not.toBeNull();
  expect(popoverBox).not.toBeNull();
  // Auto-approve switch sits inside the padded settings body, aligned with sibling rows.
  const autoPadLeft = await autoRow.evaluate((el) => parseFloat(getComputedStyle(el).paddingLeft));
  const siblingPadLeft = await siblingRow.evaluate((el) => parseFloat(getComputedStyle(el).paddingLeft));
  expect(autoPadLeft).toBeGreaterThan(0);
  expect(autoPadLeft).toBeCloseTo(siblingPadLeft, 1);
  expect(Math.abs(autoBox!.x - siblingBox!.x)).toBeLessThanOrEqual(1);
  const toggle = popover.getByRole('switch', { name: '自动批准' });
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect.poll(async () => (await testState(page)).autoApproveChanges).toEqual([['a1', true]]);
  await expect(toggle).toBeChecked();
  await expect(badgeOf(page)).toBeVisible();
  await expect(badgeOf(page)).toHaveText('自动批准');
  await page.keyboard.press('Escape');
  await expect(popover).toHaveCount(0);

  // The next request is allowed without a card and recorded as auto-allowed.
  await ask(page, { callId: 'c1', title: '运行 cargo build', toolKind: 'execute', command: 'cargo build', requestId: 'r1' });
  await expect.poll(async () => (await testState(page)).autoDecisions).toEqual([['a1', 'r1', 'yolo_allowed']]);
  await expect(panel.locator('[data-code="yolo_allowed"]')).toBeVisible();
  await expect(panel.locator('[data-card="permission"]')).toHaveCount(0);

  // The badge opens the popover with the switch; turning it off removes the badge.
  await badgeOf(page).click();
  await expect(popover).toBeVisible();
  await expect(popover.getByRole('switch', { name: '自动批准' })).toBeChecked();
  await popover.getByRole('switch', { name: '自动批准' }).click();
  await expect.poll(async () => (await testState(page)).autoApproveChanges).toEqual([['a1', true], ['a1', false]]);
  await expect(badgeOf(page)).toHaveCount(0);
  await page.keyboard.press('Escape');

  // Each request asks again.
  await ask(page, { callId: 'c2', title: '运行 cargo build', toolKind: 'execute', command: 'cargo build', requestId: 'r2' });
  await expect(panel.locator('[data-card="permission"][data-request-id="r2"]')).toBeVisible();
  expect((await testState(page)).autoDecisions).toHaveLength(1);
});

test('without a settings popover the badge opens the More menu, whose checkable entry switches it off', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  await installAcpMock(page, { interaction: 'acp', conversations: [running({ autoApproveToggle: true, autoApprove: true, mode: 'yolo' })] });
  await openWorkbench(page);
  await expect(badgeOf(page)).toBeVisible();
  // The badge replaces the launch-time YOLO chip for a switchable conversation.
  await expect(stage(page).locator('[data-mode="yolo"]')).toHaveCount(1);
  await badgeOf(page).click();
  const root = page.locator('[data-workbench-menu="root"]');
  await expect(root).toBeVisible();
  await root.getByRole('menuitem', { name: '会话与诊断' }).click();
  const entry = page.locator('[data-acp-menu-auto-approve]');
  await expect(entry).toHaveAttribute('aria-pressed', 'true');
  await entry.click();
  await expect.poll(async () => (await testState(page)).autoApproveChanges).toEqual([['a1', false]]);
  await expect(badgeOf(page)).toHaveCount(0);
  await expect(stage(page).locator('[data-mode="yolo"]')).toHaveCount(0);
});

test('a conversation that cannot switch offers no switch, no menu entry and no badge', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  await installAcpMock(page, { interaction: 'acp', conversations: [running({ config: foldedConfig })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  await panel.locator('[data-acp-settings-more]').click();
  await expect(panel.locator('[data-acp-settings-popover]')).toBeVisible();
  await expect(panel.locator('[data-acp-auto-approve-switch]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await stage(page).getByRole('button', { name: '更多终端操作', exact: true }).click();
  await page.locator('[data-workbench-menu="root"]').getByRole('menuitem', { name: '会话与诊断' }).click();
  await expect(page.locator('[data-workbench-menu="submenu"]')).toBeVisible();
  await expect(page.locator('[data-acp-menu-auto-approve]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(badgeOf(page)).toHaveCount(0);
});

test('an approval card saves an "always allow" rule; a matching request is allowed with its reason; deleting it under Advanced asks again', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  await installAcpMock(page, { interaction: 'acp', conversations: [running()] });
  await openWorkbench(page);
  const panel = panelOf(page);

  // A request without a reliable scope has no secondary menu: the card is unchanged.
  await ask(page, { callId: 'c0', title: '询问部署方式', toolKind: 'other', requestId: 'r0' });
  const first = panel.locator('[data-card="permission"][data-request-id="r0"]');
  await expect(first).toBeVisible();
  await expect(first.locator('[data-permission-more]')).toHaveCount(0);
  await page.evaluate(() => (window as any).__acpSessionState('a1', { pending: [], state: 'running' }));
  await expect(first).toHaveCount(0);

  // A command offers its first two tokens as the rule.
  await ask(page, { callId: 'c1', title: 'cargo test --all', toolKind: 'execute', command: 'cargo test --all', requestId: 'r1' });
  const card = panel.locator('[data-card="permission"][data-request-id="r1"]');
  await expect(card).toBeVisible();
  const more = card.locator('[data-permission-more]');
  await expect(more).toHaveAttribute('aria-label', '更多审批选项');
  await expect(card.getByRole('menuitem')).toHaveCount(0);
  await more.click();
  const item = card.getByRole('menuitem', { name: '以后对此类操作都允许（以 cargo test 开头的命令）' });
  await expect(item).toBeFocused();
  // Escape closes the menu and leaves the request waiting.
  await page.keyboard.press('Escape');
  await expect(card.getByRole('menuitem')).toHaveCount(0);
  await expect(card).toBeVisible();
  await more.click();
  await item.click();
  await expect.poll(async () => (await testState(page)).ruleAdds).toEqual([['a1', 'r1']]);
  expect((await testState(page)).answers).toEqual([['a1', 'r1', 'allow-once']]);
  await expect(card).toHaveCount(0);

  // The same kind of request is allowed by the rule and says so when expanded.
  await ask(page, { callId: 'c2', title: 'cargo test -p core', toolKind: 'execute', command: 'cargo test -p core', requestId: 'r2' });
  await expect.poll(async () => (await testState(page)).autoDecisions).toEqual([['a1', 'r2', 'rule_allowed']]);
  const row = panel.locator('[data-code="rule_allowed"]');
  await expect(row).toBeVisible();
  await expect(row).toContainText('按规则允许');
  await row.getByRole('button').first().click();
  await expect(row.locator('[data-auto-approve-basis]')).toHaveText('依据：始终允许规则 · 以 cargo test 开头的命令');

  // Settings → Advanced lists it by project and agent; deleting it takes effect at once.
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  const advanced = page.locator('#settings-advanced');
  await advanced.getByText('高级', { exact: true }).click();
  const rules = advanced.locator('[data-permission-rules]');
  await expect(rules.locator('[data-permission-rule-group]')).toHaveCount(1);
  await expect(rules.locator('[data-permission-rule-group]')).toContainText('目录 C:/work');
  await expect(rules.locator('[data-permission-rule-group]')).toContainText('Codex');
  await rules.getByRole('button', { name: '删除规则：以 cargo test 开头的命令' }).click();
  await expect(rules.locator('[data-permission-rules-empty]')).toHaveText('还没有规则。');
  expect((await testState(page)).ruleDeletes).toHaveLength(1);

  // Settings is a dialog over the workbench; closing it returns to the conversation.
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-settings-modal]')).toHaveCount(0);
  await ask(page, { callId: 'c3', title: 'cargo test', toolKind: 'execute', command: 'cargo test', requestId: 'r3' });
  await expect(panelOf(page).locator('[data-card="permission"][data-request-id="r3"]')).toBeVisible();
  expect((await testState(page)).autoDecisions).toHaveLength(1);
});

test('the settings search finds the rules in the collapsed Advanced group', async ({ page }) => {
  await installAcpMock(page, { permissionRules: [{ id: 'rule-1', projectKey: 'C:/work', toolId: 'codex', toolKind: 'edit', commandPrefix: null, label: 'edit', createdAt: 1 }] });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  const advanced = page.locator('#settings-advanced');
  await expect(advanced).not.toHaveAttribute('open', /.*/);
  await page.getByLabel('搜索设置').fill('始终允许');
  await page.getByRole('region', { name: '设置搜索结果' }).getByRole('button', { name: /始终允许规则/ }).click();
  await expect(advanced).toHaveAttribute('open', '');
  await expect(advanced.locator('[data-permission-rule="rule-1"]')).toContainText('编辑类操作');
});

test('at 720px width a single-option permission card keeps the rule menu completely inside the viewport', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 800 });
  await installAcpMock(page, { interaction: 'acp', theme: 'dark', conversations: [running()] });
  await openWorkbench(page);
  const panel = panelOf(page);
  await ask(page, {
    callId: 'c-narrow',
    title: 'cargo test --all',
    toolKind: 'execute',
    command: 'cargo test --all',
    requestId: 'r-narrow',
    options: [{ optionId: 'allow-once', name: '允许一次', kind: 'allow_once' }],
  });
  const card = panel.locator('[data-card="permission"][data-request-id="r-narrow"]');
  await expect(card).toBeVisible();
  await card.locator('[data-permission-more]').click();
  const menu = card.getByRole('menu', { name: '更多审批选项' });
  const item = card.getByRole('menuitem', { name: '以后对此类操作都允许（以 cargo test 开头的命令）' });
  await expect(menu).toBeVisible();
  await expect(item).toBeVisible();
  // The menu renders before its viewport clamp runs, so wait until it has been positioned.
  await expect.poll(async () => (await menu.boundingBox())?.x ?? -1).toBeGreaterThanOrEqual(8);
  const [menuBox, itemBox] = await Promise.all([menu.boundingBox(), item.boundingBox()]);
  expect(menuBox).not.toBeNull();
  expect(itemBox).not.toBeNull();
  expect(menuBox!.x).toBeGreaterThanOrEqual(8);
  expect(menuBox!.x + menuBox!.width).toBeLessThanOrEqual(712);
  expect(menuBox!.y).toBeGreaterThanOrEqual(8);
  expect(menuBox!.y + menuBox!.height).toBeLessThanOrEqual(792);
  expect(itemBox!.x).toBeGreaterThanOrEqual(menuBox!.x);
  expect(itemBox!.x + itemBox!.width).toBeLessThanOrEqual(menuBox!.x + menuBox!.width);
});

test('an endpoint conversation without a project key offers no always-allow menu', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [running({ toolId: 'endpoint', projectId: null, directory: '' })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  await ask(page, { callId: 'c-ep', title: 'cargo test --all', toolKind: 'execute', command: 'cargo test --all', requestId: 'r-ep' });
  const card = panel.locator('[data-card="permission"][data-request-id="r-ep"]');
  await expect(card).toBeVisible();
  await expect(card.locator('[data-permission-more]')).toHaveCount(0);
});
