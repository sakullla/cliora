import { type Locator, type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openPaneMenuItem, openWorkbench, snapshot, toolCall } from './acpMock';

async function openLauncher(page: Page) {
  const launcher = page.locator('[data-workbench-launcher]');
  const newBtn = page.getByRole('button', { name: '新建会话', exact: true }).first();
  await expect(launcher.or(newBtn).first()).toBeVisible();
  if (!(await launcher.isVisible())) {
    await newBtn.click();
  }
  await expect(launcher).toBeVisible();
  return launcher;
}

test('the settings row picks ACP independently of the terminal and keeps the stored value on failure', async ({ page }) => {
  await installAcpMock(page, { interaction: 'terminal' });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('tab', { name: '终端与启动', exact: true }).click();
  const region = page.getByRole('region', { name: '终端与启动模式' });
  const group = region.getByRole('radiogroup', { name: '启动方式' });
  await expect(group.getByRole('radio', { name: '终端', exact: true })).toHaveAttribute('aria-checked', 'true');
  // The terminal type, the modes and the start mode are separate fields.
  await expect(region.getByRole('button', { name: '启动终端', exact: true })).toHaveAttribute('data-value', 'workbench');
  await expect(region.getByRole('radiogroup')).toHaveCount(3);

  await group.getByRole('radio', { name: 'ACP 对话', exact: true }).click();
  await expect(group.getByRole('radio', { name: 'ACP 对话', exact: true })).toHaveAttribute('aria-checked', 'true');
  await expect(region.getByRole('status')).toHaveText('终端设置已保存。');
  expect(await page.evaluate(() => (window as any).__acpTest.interactionSaves)).toEqual(['acp']);
  // Switching the start mode must not rewrite the chosen terminal.
  await expect(region.getByRole('button', { name: '启动终端', exact: true })).toHaveAttribute('data-value', 'workbench');

  // A failed write states the real reason and keeps the value that is really stored.
  await page.evaluate(() => { (window as any).__acpTest.failInteractionSave = true; });
  await group.getByRole('radio', { name: '终端', exact: true }).click();
  await expect(region.getByRole('alert')).toContainText('启动方式写入失败');
  await expect(group.getByRole('radio', { name: 'ACP 对话', exact: true })).toHaveAttribute('aria-checked', 'true');
  await page.evaluate(() => { (window as any).__acpTest.failInteractionSave = false; });
  await region.getByRole('button', { name: '重试', exact: true }).click();
  await expect(group.getByRole('radio', { name: '终端', exact: true })).toHaveAttribute('aria-checked', 'true');
  await expect(region.getByRole('alert')).toHaveCount(0);
});

test('a stored value that cannot be recognized reads as the terminal and says so', async ({ page }) => {
  await installAcpMock(page, { interaction: 'terminal', interactionError: '启动方式取值无法识别' });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('tab', { name: '终端与启动', exact: true }).click();
  const region = page.getByRole('region', { name: '终端与启动模式' });
  await expect(region.getByRole('radiogroup', { name: '启动方式' }).getByRole('radio', { name: '终端', exact: true })).toHaveAttribute('aria-checked', 'true');
  await expect(region.getByRole('alert')).toContainText('保存的启动方式无法识别');
  // Reading a row never rewrites the stored value on its own.
  expect(await page.evaluate(() => (window as any).__acpTest.interactionSaves)).toEqual([]);
});

test('a launch opens a conversation, streams one reply, merges its tool call and answers one card', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp' });
  await openWorkbench(page);
  const launcher = await openLauncher(page);
  await expect(launcher).toBeVisible();
  // Main launcher shows direct Chat/Terminal segmented pill; full launch details live in the Advanced slide-over drawer.
  await expect(launcher.locator('[data-launcher-interaction]').getByRole('radio', { name: '对话', exact: true })).toHaveAttribute('aria-checked', 'true');
  await expect(launcher.locator('[data-acp-launch]')).toHaveCount(0);
  await launcher.locator('[data-launcher-advanced]').click();
  const drawer = launcher.locator('[data-launcher-advanced-drawer]');
  await expect(drawer).toBeVisible();
  // A usable entry needs no extra explanation in Advanced settings.
  await expect(drawer.getByRole('radiogroup', { name: '访问方式', exact: true }).getByRole('radio', { name: 'ACP 对话' })).toHaveAttribute('aria-checked', 'true');
  await expect(drawer.locator('[data-acp-launch]')).toHaveCount(0);
  await drawer.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(drawer).toHaveCount(0);
  await launcher.locator('[data-launcher-submit]').click();

  const panel = page.locator('[data-acp="true"][data-pane-session="a1"]');
  await expect(panel).toBeVisible();
  // Single-pane view keeps the directory in the workbench stage bar without repeating it in the pane.
  await expect(page.getByRole('region', { name: '当前会话' }).locator('header')).toContainText('work');
  await expect(panel.locator('[data-acp-body]')).not.toContainText('C:/work');
  await expect(panel).toContainText('first prompt');
  // The launch's own first prompt was submitted natively: nothing is sent again.
  expect(await page.evaluate(() => (window as any).__acpTest.prompts)).toEqual([]);
  // A conversation never renders an xterm.
  await expect(panel.locator('.xterm')).toHaveCount(0);

  await page.evaluate(() => (window as any).__acpEvent({ sessionId: 'a1', seq: 2, kind: 'chunk', messageId: 'm1', role: 'agent', text: '正在', truncated: false }));
  await page.evaluate(() => (window as any).__acpEvent({ sessionId: 'a1', seq: 3, kind: 'chunk', messageId: 'm1', role: 'agent', text: '读取文件', truncated: false }));
  await expect(panel.locator('[data-role="agent"]')).toContainText('正在读取文件');

  // A repeated sequence number never duplicates a reply.
  await page.evaluate(() => (window as any).__acpEvent({ sessionId: 'a1', seq: 3, kind: 'chunk', messageId: 'm1', role: 'agent', text: '读取文件', truncated: false }));
  await expect(panel.locator('[data-role="agent"]')).toHaveCount(1);

  // Tool updates merge by their call id: one card that ends completed.
  const send = (event: Record<string, unknown>) => page.evaluate((value) => (window as any).__acpEvent(value), event);
  await send({ sessionId: 'a1', seq: 4, kind: 'tool', call: toolCall('c1', { title: 'read_file', toolKind: 'read', status: 'in_progress', locations: [{ path: 'src/a.ts', line: null }] }) });
  await send({ sessionId: 'a1', seq: 5, kind: 'tool', call: toolCall('c1', { title: 'read_file', toolKind: 'read', status: 'completed', locations: [{ path: 'src/a.ts', line: null }] }) });
  const tool = panel.locator('[data-status]').filter({ hasText: 'read_file' });
  await expect(tool).toHaveCount(1);
  await expect(tool).toHaveAttribute('data-status', 'completed');
  await expect(tool.getByRole('img', { name: '已完成' })).toBeVisible();
  await expect(tool).toContainText('src/a.ts');

  // An authorization docks in the unified bottom Action Dock while its tool call keeps a waiting receipt.
  const permission = { requestId: 'r1', turnId: 'turn-1', options: [{ optionId: 'allow', name: '允许一次', kind: 'allow_once' }, { optionId: 'reject', name: '拒绝', kind: 'reject_once' }] };
  await send({ sessionId: 'a1', seq: 6, kind: 'tool', call: toolCall('c2', { title: '写入 src/a.ts', toolKind: 'edit', permission }) });
  await send({ sessionId: 'a1', seq: 7, kind: 'pending', pending: ['r1'] });
  const dock = panel.locator('[data-acp-ask-dock="expanded"]');
  const card = dock.getByRole('group', { name: '写入 src/a.ts' });
  await expect(card).toBeVisible();
  await expect(panel.locator('[role="log"] [data-item-id="tool:c2"] [data-acp-dock-receipt="r1"]')).toBeVisible();
  await card.getByRole('button', { name: '允许一次', exact: true }).click();
  expect(await page.evaluate(() => (window as any).__acpTest.answers)).toEqual([['a1', 'r1', 'allow']]);
  await send({ sessionId: 'a1', seq: 8, kind: 'tool', call: toolCall('c2', { title: '写入 src/a.ts', toolKind: 'edit' }) });
  await send({ sessionId: 'a1', seq: 9, kind: 'pending', pending: [] });
  await expect(panel.getByRole('group', { name: '写入 src/a.ts' })).toHaveCount(0);

  // Stopping reports its own state until the turn answers.
  await page.evaluate(() => (window as any).__acpSessionState('a1', { state: 'running', seq: 10 }));
  await panel.getByRole('button', { name: '停止', exact: true }).click();
  expect(await page.evaluate(() => (window as any).__acpTest.cancels)).toEqual(['a1']);
  await page.evaluate(() => (window as any).__acpSessionState('a1', { state: 'stopping', seq: 11 }));
  await expect(panel.getByRole('button', { name: '正在停止…', exact: true })).toBeDisabled();
  await page.evaluate(() => (window as any).__acpSessionState('a1', { state: 'ready', lastTurnReason: 'cancelled', seq: 12 }));
  // The end of the turn is a timeline entry, in its place after the turn's output.
  await send({ sessionId: 'a1', seq: 13, kind: 'item', item: { kind: 'turn', id: 'turn-1-end', turnId: 'turn-1', reason: 'cancelled' } });
  // A stop reads as a quiet mark at the end of the turn, not a rule with a sentence.
  await expect(panel.locator('[data-reason="cancelled"]')).toHaveText('已停止');
  await expect(panel.getByText('本轮已停止。')).toHaveCount(0);
  await expect(panel.locator('[data-acp-composer] textarea')).toBeEnabled();

  // ACP mode removes duplicate top-bar quick-input and interrupt buttons; Ctrl/Cmd+Shift+M focuses the ACP composer directly.
  const stage = page.getByRole('region', { name: '当前会话' });
  await expect(stage.getByRole('button', { name: '快捷输入', exact: true })).toHaveCount(0);
  await expect(stage.getByRole('button', { name: /发送中断/ })).toHaveCount(0);
  await stage.locator('header').click();
  await page.keyboard.press(`${process.platform === 'darwin' ? 'Meta' : 'Control'}+Shift+M`);
  const composer = panel.locator('[data-acp-composer] textarea');
  await expect(composer).toBeFocused();
  await expect(page.getByRole('textbox', { name: /编写多行内容/ })).toHaveCount(0);
  await composer.fill('继续，先跑一次单测');
  await composer.press('Enter');
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.prompts)).toEqual([['a1', '继续，先跑一次单测']]);
});

test('a failed ACP start shows its reason and can start a terminal in the same directory', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp', failLaunch: '无法以 ACP 对话启动：缺少 ACP 桥接（安装 acp-bridge 后重试）' });
  await openWorkbench(page);
  const launcher = await openLauncher(page);
  await launcher.locator('[data-launcher-submit]').click();
  // The launcher surfaces the failure banner in place with a one-click terminal fallback.
  await expect(launcher.locator('[data-launcher-error]').filter({ hasText: '缺少 ACP 桥接' })).toBeVisible();
  const fallback = launcher.getByRole('button', { name: '改用终端在此目录启动', exact: true });
  await expect(fallback).toBeVisible();
  await fallback.click();
  const launches = await page.evaluate(() => (window as any).__acpTest.launches);
  expect(launches[launches.length - 1]).toMatchObject({ toolId: 'codex', interaction: 'terminal', sessionId: null });
  await expect(launcher).toHaveCount(0);
  // The explicit terminal start produced a terminal session, not a conversation.
  await expect(page.locator('[data-acp="true"]')).toHaveCount(0);
  await expect(page.locator('[data-pane-session="t1"]').first()).toBeVisible();
});

test('a tool that declares no ACP entry is not offered as a conversation and keeps the terminal', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    acp: { state: 'unsupported', evidence: 'none', reason: '这个工具没有声明 ACP 入口（缺少 acp-bridge）' },
  });
  await openWorkbench(page);
  const launcher = await openLauncher(page);
  const summary = launcher.locator('[data-acp-launch]');
  // The launcher says what it will not do, with the adapter's own reason.
  await expect(summary).toHaveAttribute('data-acp-state', 'unsupported');
  await expect(summary).toContainText('这个工具没有声明 ACP 入口');
  await expect(summary).not.toContainText('ACP 对话 · Codex');
  await expect(summary).not.toContainText('工作目录');
  // An unavailable conversation is not confirmed: no launch is sent at all.
  await expect(launcher.locator('[data-launcher-submit]')).toBeDisabled();
  await launcher.locator('[data-launcher-input]').fill('跑一次单测');
  await launcher.locator('[data-launcher-input]').press('Control+Enter');
  expect(await page.evaluate(() => (window as any).__acpTest.launches)).toEqual([]);
  // The terminal stays available from the same launcher.
  await summary.getByRole('button', { name: '改用终端启动', exact: true }).click();
  const launches = await page.evaluate(() => (window as any).__acpTest.launches);
  expect(launches).toHaveLength(1);
  expect(launches[0]).toMatchObject({ toolId: 'codex', interaction: 'terminal', sessionId: null, initialPrompt: '跑一次单测' });
  await expect(launcher).toHaveCount(0);
  await expect(page.locator('[data-acp="true"]')).toHaveCount(0);
});

test('a declared but unverified ACP entry may be tried without an unverified label', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    acp: { state: 'unverified', evidence: 'handshake', reason: '入口已声明，尚未完成真实会话验证', entry: { executable: 'codex-acp', args: [], origin: 'bridge', dependency: { name: 'acp-bridge', installHint: '安装 acp-bridge 后重试' } } },
  });
  await openWorkbench(page);
  const launcher = await openLauncher(page);
  await expect(launcher.locator('[data-launcher-interaction]').getByRole('radio', { name: '对话', exact: true })).toHaveAttribute('aria-checked', 'true');
  await expect(launcher.locator('[data-acp-launch]')).toHaveCount(0);
  await launcher.locator('[data-launcher-advanced]').click();
  const drawer = launcher.locator('[data-launcher-advanced-drawer]');
  const summary = drawer.locator('[data-acp-launch]');
  await expect(summary).toHaveAttribute('data-acp-state', 'unverified');
  await expect(summary).not.toContainText('未验证');
  await expect(summary.locator('[data-acp-unverified]')).toHaveCount(0);
  // The entry's own missing dependency is named instead of hidden.
  await expect(summary.locator('[data-acp-dependency]')).toContainText('acp-bridge');
  await expect(summary.getByRole('button', { name: '改用终端启动', exact: true })).toHaveCount(0);
  await drawer.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(launcher.locator('[data-launcher-submit]')).toBeEnabled();
  await launcher.locator('[data-launcher-submit]').click();
  expect((await page.evaluate(() => (window as any).__acpTest.launches)).at(-1)).toMatchObject({ interaction: 'acp' });
  await expect(page.locator('[data-acp="true"][data-pane-session="a1"]')).toBeVisible();
});

test('primary option strip switches one launch between the terminal and a conversation without changing the saved start mode', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp' });
  await openWorkbench(page);
  const open = async () => openLauncher(page);
  const inlineAccess = (launcher: ReturnType<Page['locator']>) => launcher.locator('[data-launcher-interaction]');
  const drawerAccess = (drawer: ReturnType<Page['locator']>) => drawer.getByRole('radiogroup', { name: '访问方式', exact: true });

  // The saved mode is a conversation: main launcher exposes inline Chat/Terminal switch and Advanced drawer mirrors it.
  let launcher = await open();
  await expect(inlineAccess(launcher).getByRole('radio', { name: '对话', exact: true })).toHaveAttribute('aria-checked', 'true');
  await launcher.locator('[data-launcher-advanced]').click();
  let drawer = launcher.locator('[data-launcher-advanced-drawer]');
  await expect(drawerAccess(drawer).getByRole('radio', { name: 'ACP 对话' })).toHaveAttribute('aria-checked', 'true');
  await expect(drawer.locator('[data-launch-access-hint]')).toContainText('设置里保存的默认启动方式');
  await expect(drawer.locator('[data-acp-session-options]')).toBeVisible();
  await drawerAccess(drawer).getByRole('radio', { name: '终端' }).click();
  // A terminal launch has no conversation options and no conversation status card; the hint says it is for this launch.
  await expect(drawer.locator('[data-acp-session-options]')).toHaveCount(0);
  await expect(drawer.locator('[data-acp-launch]')).toHaveCount(0);
  await expect(drawer.locator('[data-launch-access-hint]')).toContainText('只对这次启动生效');
  await drawer.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(inlineAccess(launcher).getByRole('radio', { name: '终端', exact: true })).toHaveAttribute('aria-checked', 'true');
  await launcher.locator('[data-launcher-submit]').click();
  await expect(launcher).toHaveCount(0);
  let launches = await page.evaluate(() => (window as any).__acpTest.launches);
  expect(launches.at(-1)).toMatchObject({ toolId: 'codex', interaction: 'terminal', sessionId: null });
  expect(launches.at(-1)).not.toHaveProperty('protocol');
  expect(await page.evaluate(() => (window as any).__acpTest.interactionSaves)).toEqual([]);

  // The next opening starts from the saved mode again, and the conversation can be chosen back.
  launcher = await open();
  await expect(inlineAccess(launcher).getByRole('radio', { name: '对话', exact: true })).toHaveAttribute('aria-checked', 'true');
  await inlineAccess(launcher).getByRole('radio', { name: '终端', exact: true }).click();
  await inlineAccess(launcher).getByRole('radio', { name: '对话', exact: true }).click();
  await launcher.locator('[data-launcher-advanced]').click();
  drawer = launcher.locator('[data-launcher-advanced-drawer]');
  await expect(drawer.locator('[data-acp-session-options]')).toBeVisible();
  await drawer.getByRole('button', { name: '关闭', exact: true }).click();
  await launcher.locator('[data-launcher-submit]').click();
  launches = await page.evaluate(() => (window as any).__acpTest.launches);
  expect(launches.at(-1)).toMatchObject({ toolId: 'codex', interaction: 'acp', protocol: 'v1' });
});

test('a terminal start mode can switch one launch to a conversation', async ({ page }) => {
  await installAcpMock(page, { interaction: 'terminal' });
  await openWorkbench(page);
  const launcher = await openLauncher(page);
  // A terminal launch shows the inline Terminal pill selected and lets the user switch directly to Chat.
  await expect(launcher.locator('[data-acp-launch]')).toHaveCount(0);
  const access = launcher.locator('[data-launcher-interaction]');
  await expect(access.getByRole('radio', { name: '终端', exact: true })).toHaveAttribute('aria-checked', 'true');
  await access.getByRole('radio', { name: '对话', exact: true }).click();
  await expect(access.getByRole('radio', { name: '对话', exact: true })).toHaveAttribute('aria-checked', 'true');
  await launcher.locator('[data-launcher-submit]').click();
  expect((await page.evaluate(() => (window as any).__acpTest.launches)).at(-1)).toMatchObject({ interaction: 'acp' });
  await expect(page.locator('[data-acp="true"][data-pane-session="a1"]')).toBeVisible();
});

test('a saved conversation mode on a tool without an ACP entry keeps ACP disabled with its reason and can pick the terminal', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp', acp: { state: 'unsupported', evidence: 'none', reason: '这个工具没有声明 ACP 入口' } });
  await openWorkbench(page);
  const launcher = await openLauncher(page);
  await expect(launcher.locator('[data-launcher-submit]')).toBeDisabled();
  // Blocking ACP alert stays visible in the main launcher.
  await expect(launcher.locator('[data-acp-launch][data-acp-state="unsupported"]')).toBeVisible();
  await launcher.locator('[data-launcher-advanced]').click();
  const drawer = launcher.locator('[data-launcher-advanced-drawer]');
  const access = drawer.getByRole('radiogroup', { name: '访问方式', exact: true });
  const acpOption = access.getByRole('radio', { name: 'ACP 对话' });
  await expect(acpOption).toBeDisabled();
  await expect(acpOption).toHaveAttribute('title', '这个工具没有声明 ACP 入口');
  await access.getByRole('radio', { name: '终端' }).click();
  await drawer.getByRole('button', { name: '关闭', exact: true }).click();
  // The blocking notice goes away and the ordinary start button launches the terminal.
  await expect(launcher.locator('[data-acp-launch]')).toHaveCount(0);
  await expect(launcher.locator('[data-launcher-submit]')).toBeEnabled();
  await launcher.locator('[data-launcher-submit]').click();
  expect((await page.evaluate(() => (window as any).__acpTest.launches)).at(-1)).toMatchObject({ interaction: 'terminal' });
});

for (const remoteHost of [false, true]) {
  test(`confirm bridge installation on the selected ${remoteHost ? 'SSH' : 'local'} host before starting ACP`, async ({ page }) => {
    const host = remoteHost ? 'SSH fixture' : '本机';
    await installAcpMock(page, { interaction: 'acp', remoteHost, acp: { state: 'unverified', entry: {
      executable: 'test-acp', args: [], origin: 'bridge', dependency: { name: 'test-bridge', installer: 'npm', installHint: '' },
    } } });
    await openWorkbench(page);
    const launcher = await openLauncher(page);
    const start = launcher.locator('[data-launcher-submit]');
    const confirmation = page.getByRole('dialog', { name: '安装 ACP 组件' });
    await start.click();
    await expect(confirmation).toContainText(host);
    await confirmation.getByRole('button', { name: '取消' }).click();
    expect(await page.evaluate(() => (window as any).__acpTest.installedOn)).toEqual([]);
    expect(await page.evaluate(() => (window as any).__acpTest.launches)).toEqual([]);
    await start.click();
    await confirmation.getByRole('button', { name: '安装并继续' }).click();
    await expect(page.locator('[data-pane-session="a1"]')).toBeVisible();
    expect(await page.evaluate(() => (window as any).__acpTest.installedOn)).toEqual([remoteHost ? 'ssh-fixture' : 'local']);
    const launches = await page.evaluate(() => (window as any).__acpTest.launches);
    expect(launches).toHaveLength(1);
    expect(launches[0]).toMatchObject({ interaction: 'acp', projectId: remoteHost ? 'remote:folder' : null });
    if (remoteHost) await expect(page.locator('[data-acp-attach-file]')).toHaveCount(0);
  });
}

test('the settings row states that ACP availability depends on the chosen tool', async ({ page }) => {
  await installAcpMock(page, { interaction: 'terminal', acp: { state: 'unverified', evidence: 'documented', reason: '入口尚未验证' } });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('tab', { name: '终端与启动', exact: true }).click();
  const region = page.getByRole('region', { name: '终端与启动模式' });
  const group = region.getByRole('radiogroup', { name: '启动方式' });
  // The global row is never disabled by one tool's declaration, but it explains itself.
  await expect(region.locator('[data-acp-capability]')).toHaveCount(0);
  await group.getByRole('radio', { name: 'ACP 对话', exact: true }).click();
  await expect(group.getByRole('radio', { name: 'ACP 对话', exact: true })).toHaveAttribute('aria-checked', 'true');
  const note = region.locator('[data-acp-capability]');
  await expect(note).toContainText('可用性取决于所选工具');
  await expect(note).toContainText('1 款工具可用 ACP 入口');
  await expect(note).not.toContainText('验证');
});

test('two conversations keep their own messages when the workbench switches between them', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [
      snapshot({ id: 'a1', directory: 'C:/alpha', timeline: [agentMessage('a1m', 'alpha 的回答')] }),
      snapshot({ id: 'a2', directory: 'C:/beta', timeline: [agentMessage('a2m', 'beta 的回答')] }),
    ],
  });
  await openWorkbench(page);
  const first = page.locator('[data-acp="true"][data-pane-session="a1"]');
  const second = page.locator('[data-acp="true"][data-pane-session="a2"]');
  await expect(first).toBeVisible();
  await expect(first).toContainText('alpha 的回答');
  await expect(first).not.toContainText('beta 的回答');

  await page.locator('[data-session-id="a2"]').first().click();
  await expect(second).toBeVisible();
  await expect(second).toContainText('beta 的回答');
  await expect(second).not.toContainText('alpha 的回答');
  await expect(first).toBeHidden();

  // A late chunk for the other conversation reaches only that conversation's view.
  await page.evaluate(() => (window as any).__acpEvent({ sessionId: 'a1', seq: 2, kind: 'chunk', messageId: 'a1m', role: 'agent', text: '（补充）', truncated: false }));
  await expect(second).not.toContainText('（补充）');
  await page.locator('[data-session-id="a1"]').first().click();
  await expect(first).toContainText('alpha 的回答（补充）');
});

test('a narrow window keeps the conversation composer usable without horizontal overflow', async ({ page }) => {
  await page.setViewportSize({ width: 760, height: 700 });
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({ id: 'a1', directory: 'C:/work/a-long-directory-name', timeline: [agentMessage('m1', '窄窗口里的回答')] })],
  });
  await openWorkbench(page);
  const panel = page.locator('[data-acp="true"][data-pane-session="a1"]');
  await expect(panel).toBeVisible();
  await expect(panel.locator('[data-acp-composer] textarea')).toBeVisible();
  await expect(panel.getByRole('button', { name: '发送', exact: true })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});
test('replies and tool calls read in arrival order and a tool update stays in its place', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'running' })] });
  await openWorkbench(page);
  const panel = page.locator('[data-acp="true"][data-pane-session="a1"]');
  await expect(panel).toBeVisible();
  const send = (event: Record<string, unknown>) => page.evaluate((value) => (window as any).__acpEvent(value), event);
  await send({ sessionId: 'a1', seq: 2, kind: 'chunk', messageId: 'r1', role: 'agent', text: '先读 a.ts。', truncated: false, turnId: 'turn-1', subagent: null });
  await send({ sessionId: 'a1', seq: 3, kind: 'tool', call: toolCall('A', { title: '读取 a.ts', toolKind: 'read', status: 'in_progress' }) });
  await send({ sessionId: 'a1', seq: 4, kind: 'chunk', messageId: 'r2', role: 'agent', text: '读完了，接着改。', truncated: false, turnId: 'turn-1', subagent: null });
  await send({ sessionId: 'a1', seq: 5, kind: 'tool', call: toolCall('A', { title: '读取 a.ts', toolKind: 'read', status: 'completed' }) });
  await send({ sessionId: 'a1', seq: 6, kind: 'tool', call: toolCall('B', { title: '编辑 a.ts', toolKind: 'edit', content: [{ type: 'diff', path: 'src/a.ts', oldText: 'a', newText: 'b', truncated: false }] }) });
  // A late chunk for the first reply merges where that reply stands.
  await send({ sessionId: 'a1', seq: 7, kind: 'chunk', messageId: 'r1', role: 'agent', text: '（补充）', truncated: false, turnId: 'turn-1', subagent: null });

  const order = panel.locator('[role="log"] [data-item-id]');
  await expect(order).toHaveCount(4);
  expect(await order.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-item-id')))).toEqual(['r1', 'tool:A', 'r2', 'tool:B']);
  await expect(order.nth(0)).toContainText('先读 a.ts。（补充）');
  await expect(order.nth(1)).toHaveAttribute('data-status', 'completed');
  await expect(order.nth(3)).toContainText('修改 src/a.ts');
  await expect(panel.locator('[data-item-id="tool:A"]')).toHaveCount(1);
});

test('a conversation can start in YOLO when its entry declares the client form', async ({ page }) => {
  // The terminal launch has no YOLO arguments here: the conversation follows its own
  // ACP declaration instead of the terminal's.
  await installAcpMock(page, {
    interaction: 'acp',
    yoloAvailable: false,
    acp: { state: 'supported', evidence: 'interactive', reason: '', entry: { executable: 'codex-acp', args: [], origin: 'native', yolo: { kind: 'client' } } },
  });
  await openWorkbench(page);
  const launcher = await openLauncher(page);
  await launcher.locator('[data-launcher-advanced]').click();
  const drawer = launcher.locator('[data-launcher-advanced-drawer]');
  const yolo = drawer.locator('[data-yolo-route]');
  await expect(yolo).toHaveAttribute('data-yolo-route', 'acp');
  await expect(yolo).toBeEnabled();
  await expect(yolo).toContainText('由栖点自动批准');
  await yolo.click();
  await expect(yolo).toHaveAttribute('aria-checked', 'true');
  await drawer.getByRole('button', { name: '关闭', exact: true }).click();
  await launcher.locator('[data-launcher-submit]').click();
  const launches = await page.evaluate(() => (window as any).__acpTest.launches);
  expect(launches.at(-1)).toMatchObject({ toolId: 'codex', interaction: 'acp', mode: 'yolo', sessionId: null });
  await expect(page.locator('[data-acp="true"][data-pane-session="a1"]')).toBeVisible();
});

test('an ACP entry without a YOLO declaration keeps YOLO unavailable and says why', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    yoloAvailable: true,
    acp: { state: 'unverified', evidence: 'handshake', reason: '', entry: { executable: 'codex-acp', args: [], origin: 'native' } },
  });
  await openWorkbench(page);
  const launcher = await openLauncher(page);
  await expect(launcher.locator('[data-launcher-mode]').getByRole('radio', { name: 'YOLO', exact: true })).toBeDisabled();
  await launcher.locator('[data-launcher-advanced]').click();
  const drawer = launcher.locator('[data-launcher-advanced-drawer]');
  const yolo = drawer.locator('[data-yolo-route]');
  await expect(yolo).toBeDisabled();
  await expect(yolo).toContainText('没有声明 YOLO 方式');
  await expect(yolo).toContainText('高级设置');
  await drawer.getByRole('button', { name: '关闭', exact: true }).click();
  await launcher.locator('[data-launcher-submit]').click();
  const launches = await page.evaluate(() => (window as any).__acpTest.launches);
  expect(launches.at(-1)).toMatchObject({ interaction: 'acp', mode: 'normal' });
});

test('Ctrl+Shift+F searches ACP conversations, toggles case, auto-expands folded items, updates live and returns focus', async ({ page }) => {
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1',
      state: 'ready',
      timeline: [
        { kind: 'message', id: 'u1', role: 'user', text: 'Alpha token overview', truncated: false, turnId: 'turn-1', subagent: null },
        { kind: 'message', id: 'th1', role: 'thought', text: 'Inspect alpha thinking details', truncated: false, turnId: 'turn-1', subagent: null },
        { kind: 'tool', ...toolCall('r1', { title: '读取 README.md', toolKind: 'read', status: 'completed', content: [{ type: 'text', text: 'plain docs', truncated: false }] }) },
        { kind: 'tool', ...toolCall('r2', { title: '搜索配置', toolKind: 'search', status: 'completed', content: [{ type: 'text', text: 'ALPHA group hit', truncated: false }] }) },
        { kind: 'tool', ...toolCall('e1', { title: '修改 config.ts', toolKind: 'edit', status: 'completed', content: [{ type: 'diff', path: 'src/config.ts', oldText: 'old\n', newText: 'alpha diff\n', truncated: false }] }) },
      ] as any,
    })],
  });
  await openWorkbench(page);
  const stage = page.getByRole('region', { name: '当前会话' });
  const panel = page.locator('[data-acp="true"][data-pane-session="a1"]');
  await expect(panel).toBeVisible();
  // The ended turn's thought and tool calls start folded inside its work process.
  const work = panel.locator('[data-acp-process]');
  await expect(work).toHaveCount(1);
  await expect(work.locator('[class*="processHead"] > button[aria-expanded]')).toHaveAttribute('aria-expanded', 'false');
  await expect(panel.locator('[data-item-id="th1"]')).toHaveCount(0);
  await expect(panel.locator('[data-item-id="tool:r2"]')).toHaveCount(0);

  await page.keyboard.press(`${mod}+Shift+F`);
  const search = stage.getByRole('searchbox', { name: '在对话内容中查找…', exact: true });
  await expect(search).toBeVisible();
  await expect(search).toBeFocused();
  await search.fill('alpha');
  await expect(stage.getByRole('search')).toContainText('1 / 4');
  await expect(panel.locator('[data-item-id="u1"]')).toHaveAttribute('data-find-hit', 'active');

  // Case sensitivity filters down to exact lowercase 'alpha' occurrences.
  const caseToggle = stage.getByRole('button', { name: '区分大小写', exact: true });
  await caseToggle.click();
  await expect(caseToggle).toHaveAttribute('aria-pressed', 'true');
  await expect(stage.getByRole('search')).toContainText('1 / 2');
  await caseToggle.click();
  await expect(caseToggle).toHaveAttribute('aria-pressed', 'false');
  await expect(stage.getByRole('search')).toContainText('1 / 4');

  // Stepping into the folded process opens it and each step it lands on: the thought,
  // a lookup and the edit.
  await search.press('Enter');
  await expect(stage.getByRole('search')).toContainText('2 / 4');
  await expect(work.locator('[class*="processHead"] > button[aria-expanded]')).toHaveAttribute('aria-expanded', 'true');
  await expect(panel.locator('[data-item-id="th1"]')).toHaveAttribute('data-find-hit', 'active');
  await expect(panel.locator('[data-item-id="th1"] button[aria-expanded]')).toHaveAttribute('aria-expanded', 'true');
  await expect(panel.locator('[data-item-id="th1"] mark')).toHaveText('alpha');

  await search.press('Enter');
  await expect(stage.getByRole('search')).toContainText('3 / 4');
  const groupedCard = panel.locator('[data-item-id="tool:r2"]');
  await expect(groupedCard).toBeVisible();
  await expect(groupedCard).toHaveAttribute('data-find-hit', 'active');
  await expect(groupedCard.locator('mark').first()).toContainText('ALPHA');

  await search.press('Enter');
  await expect(stage.getByRole('search')).toContainText('4 / 4');
  const editCard = panel.locator('[data-item-id="tool:e1"]');
  await expect(editCard).toHaveAttribute('data-find-hit', 'active');
  await expect(editCard.locator('[data-content="diff"]')).toBeVisible();

  // Streaming output updates the live match total while find remains open.
  await page.evaluate(() => (window as any).__acpEvent({
    sessionId: 'a1', seq: 2, kind: 'chunk', messageId: 'm-live', role: 'agent', text: 'streamed alpha result', truncated: false, turnId: 'turn-2', subagent: null,
  }));
  await expect(stage.getByRole('search')).toContainText('4 / 5');

  // Escape closes find, clears highlights and restores focus to the ACP composer.
  await search.press('Escape');
  await expect(search).toHaveCount(0);
  await expect(panel.locator('mark')).toHaveCount(0);
  await expect(panel.locator('[data-acp-composer] textarea')).toBeFocused();
});

test('split ACP panes dim unfocused body, tell panes apart by their heads without a strip, and keep terminal controls intact', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    sessions: [{ id: 't1', toolId: 'codex', projectId: null, directory: 'C:/term', mode: 'normal', running: true, exitCode: null, startedAt: Date.now() }],
    conversations: [
      snapshot({ id: 'a1', mode: 'normal', info: { title: '主对话', updatedAt: null, usage: null }, timeline: [agentMessage('m1', '第一个对话')] }),
      snapshot({ id: 'a2', mode: 'yolo', info: { title: '分屏 YOLO 对话', updatedAt: null, usage: null }, timeline: [agentMessage('m2', '第二个对话')] }),
    ],
  });
  await page.setViewportSize({ width: 1360, height: 820 });
  await openWorkbench(page);
  const stage = page.getByRole('region', { name: '当前会话' });
  const first = page.locator('[data-acp="true"][data-pane-session="a1"]');
  const second = page.locator('[data-acp="true"][data-pane-session="a2"]');

  // Single-pane ACP hides duplicate quick-input/interrupt controls; the title lives in the stage bar only.
  await page.locator('[data-session-id="a1"]').first().click();
  await expect(first).toBeVisible();
  await expect(stage.getByRole('button', { name: '查找对话内容', exact: true })).toBeVisible();
  await expect(stage.getByRole('button', { name: '快捷输入', exact: true })).toHaveCount(0);
  await expect(stage.locator('header')).toContainText('主对话');
  await expect(first.locator('[data-acp-body]')).not.toContainText('主对话');

  // Switch to YOLO conversation a2 in single pane: YOLO is on the stage bar, not repeated in the pane.
  await page.locator('[data-session-id="a2"]').first().click();
  await expect(second).toBeVisible();
  await expect(stage.locator('header [data-mode="yolo"]')).toBeVisible();
  await expect(second.locator('[data-badge="yolo"]')).toHaveCount(0);
  await expect(second.locator('[data-acp-body]')).not.toContainText('YOLO');

  // Enter split view with a1 and a2 side by side: unfocused ACP body dims to 0.8; each pane's
  // shared head names its own conversation, so no strip is added inside either pane.
  await page.locator('[data-session-id="a1"]').first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: '与 Codex 并排显示', exact: true }).click();
  await expect(first).toBeVisible();
  await expect(second).toBeVisible();
  await expect(first).toHaveAttribute('data-focused', 'true');
  await expect(second).not.toHaveAttribute('data-focused', 'true');
  const firstHead = first.locator('[class*="paneHead"]');
  const secondHead = second.locator('[class*="paneHead"]');
  await expect(firstHead).toContainText('主对话');
  await expect(firstHead).not.toContainText('分屏 YOLO 对话');
  await expect(secondHead).toContainText('分屏 YOLO 对话');
  await expect(secondHead).not.toContainText('主对话');
  await expect(first.locator('[data-acp-body]')).not.toContainText('主对话');
  await expect(second.locator('[data-badge="yolo"]')).toHaveCount(0);
  await expect(stage.locator('header [data-mode="yolo"]')).toHaveCount(0);
  const firstOpacity = await first.locator('[data-acp-body]').evaluate((node) => Number(getComputedStyle(node).opacity));
  const secondOpacity = await second.locator('[data-acp-body]').evaluate((node) => Number(getComputedStyle(node).opacity));
  expect(firstOpacity).toBeGreaterThan(0.95);
  expect(secondOpacity).toBeLessThan(0.9);

  // Clicking the other ACP pane flips focus and dimming.
  await second.locator('[data-acp-body]').click();
  await expect(second).toHaveAttribute('data-focused', 'true');
  await expect(first).not.toHaveAttribute('data-focused', 'true');
  // The YOLO state stays visible on the shared stage bar once that pane is in front.
  await expect(stage.locator('header [data-mode="yolo"]')).toBeVisible();

  // Exit split and switch to a terminal session: terminal toolbar controls remain intact.
  await stage.getByRole('button', { name: '分屏', exact: true }).click();
  await page.locator('[data-session-id="t1"]').first().click();
  await expect(stage.getByRole('button', { name: '快捷输入', exact: true })).toBeVisible();
  await expect(stage.getByRole('button', { name: /发送中断/ })).toBeVisible();
  await expect(stage.getByRole('button', { name: '查找输出', exact: true })).toBeVisible();
});

/** The screenshot's session: the pi ACP adapter with one diagnostic, usage reported,
 *  and the same two choices declared three ways (modes that are thinking levels, the
 *  legacy model list and the config options). */
function piSession(overrides: Partial<ReturnType<typeof snapshot>> = {}) {
  const choice = (value: string, name: string) => ({ value, name, description: null, group: null });
  return snapshot({
    id: 'a1',
    info: { title: null, updatedAt: null, usage: { used: 132000, size: 500000, cost: null } },
    agent: {
      protocolVersion: 1, agentInfo: { name: 'pi-acp', title: 'pi ACP adapter', version: '0.0.35' },
      promptCapabilities: { image: true, audio: false, embeddedContext: false },
      sessionCapabilities: { list: false, resume: false, delete: false, close: false }, loadSession: false, authMethods: [],
    },
    config: {
      modes: { currentModeId: 'high', availableModes: [{ id: 'low', name: 'Thinking: low', description: null }, { id: 'high', name: 'Thinking: high', description: null }] },
      models: { currentModelId: 'claude-sonnet', availableModels: [{ modelId: 'claude-sonnet', name: 'claude-sonnet', description: null }, { modelId: 'claude-opus', name: 'claude-opus', description: null }] },
      options: [
        { id: 'model', name: 'Model', description: null, category: 'model', type: 'select', currentValue: 'claude-sonnet', options: [choice('claude-sonnet', 'claude-sonnet'), choice('claude-opus', 'claude-opus')] },
        { id: 'thinking', name: 'Thinking', description: null, category: 'thought_level', type: 'select', currentValue: 'high', options: [choice('low', 'low'), choice('high', 'high')] },
      ],
    },
    commands: [{ name: 'requirement', description: '整理需求', hint: null }],
    diagnostics: ['[pi-acp] warning: extension x failed to load (redacted)'],
    timeline: [
      agentMessage('m0', '## Context\n\n- AGENTS.md\n\n## Extensions\n\n- review', { turnId: '' }),
      { kind: 'message', id: 'u1', role: 'user', text: 'hi', truncated: false, turnId: 'turn-1', subagent: null },
      agentMessage('m1', 'Hello! What would you like to work on?'),
      { kind: 'turn', id: 'turn-1-end', turnId: 'turn-1', reason: 'end_turn' },
    ] as any,
    ...overrides,
  });
}

async function noHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
}

const paneOf = (page: Page, id = 'a1') => page.locator(`[data-acp="true"][data-pane-session="${id}"]`);

test('the pane opens straight onto the timeline: one row of icon actions, value-only settings, usage in the card and diagnostics in the pane menu', async ({ page }) => {
  await page.addInitScript(() => {
    const copied: string[] = [];
    Object.assign(window, { __copied: copied });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value: string) => { copied.push(value); } } });
  });
  await page.setViewportSize({ width: 1360, height: 820 });
  await installAcpMock(page, { interaction: 'acp', conversations: [piSession()] });
  await openWorkbench(page);
  const panel = paneOf(page);
  const body = panel.locator('[data-acp-body]');
  const timeline = panel.getByRole('log');
  await expect(panel.locator('[data-item-id="m1"]')).toBeVisible();

  // Nothing above the timeline: no adapter label, no usage strip, no clock button.
  await expect(panel.locator('[data-acp-bar]')).toHaveCount(0);
  await expect(body).not.toContainText('pi ACP adapter');
  await expect(body).not.toContainText('0.0.35');
  await expect(panel.getByRole('button', { name: '历史会话…', exact: true })).toHaveCount(0);
  const bodyTop = (await body.boundingBox())!.y;
  const logTop = (await timeline.boundingBox())!.y;
  expect(logTop - bodyTop).toBeLessThanOrEqual(12);
  // A running conversation keeps its diagnostics out of the conversation.
  await expect(panel.locator('[data-acp-diagnostics]')).toHaveCount(0);
  await expect(body).not.toContainText('诊断信息');

  // The input card: the input and one row of actions, no standing explanation.
  const composer = panel.locator('[data-acp-composer]');
  const actions = panel.locator('[data-acp-actions]');
  // One row: every control sits within a row no taller than one control plus its padding.
  const row = (await actions.boundingBox())!;
  expect(row.height).toBeLessThanOrEqual(44);
  for (const control of await actions.locator('button:visible, select:visible, [role="meter"]').all()) {
    const box = (await control.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(row.y - 1);
    expect(box.y + box.height).toBeLessThanOrEqual(row.y + row.height + 1);
  }
  await expect(composer).not.toContainText('Enter');
  await expect(composer).not.toContainText('本轮进行中');
  const addTrigger = actions.locator('[data-acp-add-context]');
  await expect(addTrigger).toBeVisible();
  await expect(addTrigger).toHaveAttribute('aria-label', '添加上下文或附件');
  await expect(actions.getByRole('button', { name: '发送', exact: true })).toHaveAttribute('title', /Enter 发送/);
  await expect(panel.locator('[data-acp-composer] textarea')).toHaveAttribute('placeholder', '输入消息，/ 使用命令、@ 引用文件、可粘贴图片');

  // Two settings, each showing only its value; the names are their labels.
  const model = composer.getByRole('button', { name: '模型', exact: true });
  const thinking = composer.getByRole('button', { name: '思考强度', exact: true });
  await expect(composer.locator('[data-acp-settings] [data-setting]')).toHaveCount(2);
  await expect(model).toHaveAttribute('data-value', 'claude-sonnet');
  await expect(thinking).toHaveAttribute('data-value', 'high');
  await expect(model).toHaveAttribute('title', /模型：claude-sonnet/);
  await expect(composer).not.toContainText('模式');
  await expect(composer).not.toContainText('Model');
  await expect(composer).not.toContainText('Thinking');
  await model.click();
  await composer.getByRole('listbox', { name: '模型' }).getByRole('option', { name: 'claude-opus', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.configs)).toEqual([['a1', 'model', 'claude-opus']]);
  expect(await page.evaluate(() => (window as any).__acpTest.modes)).toEqual([]);

  // Usage sits in the card in K/M/B, without a warning.
  const usage = actions.locator('[data-acp-usage]');
  await expect(usage).toHaveText(/^132K \/ 500K/);
  await expect(usage).toHaveAttribute('data-level', 'normal');
  await expect(usage).toHaveAttribute('aria-valuetext', '上下文 132,000 / 500,000（26%）');

  // The pane menu holds history and the diagnostics; the dialog copies the full text and
  // gives the keyboard back to the menu button.
  const stage = page.getByRole('region', { name: '当前会话' });
  const more = stage.getByRole('button', { name: '更多终端操作', exact: true });
  await more.click();
  await expect(page.getByRole('menuitem', { name: '历史会话…', exact: true })).toBeVisible();
  const diagGroup = page.locator('[data-submenu-id="session-and-diagnostics"]');
  await expect(diagGroup).toContainText('1 条');
  await diagGroup.click();
  await page.getByRole('menuitem', { name: '诊断信息（1 条）', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Codex 的诊断信息' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('pi ACP adapter 0.0.35');
  await expect(dialog.locator('pre')).toHaveText('[pi-acp] warning: extension x failed to load (redacted)');
  await dialog.getByRole('button', { name: '复制诊断信息', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__copied.at(-1))).toBe('[pi-acp] warning: extension x failed to load (redacted)');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(more).toBeFocused();

  // A conversation without diagnostics clears the warning count on the submenu group and
  // reverts the nested item from "诊断信息（N 条）" back to "连接与诊断".
  await page.evaluate(() => (window as any).__acpSessionState('a1', { diagnostics: [], seq: 2 }));
  await expect(panel.locator('[data-acp-state]')).toHaveAttribute('data-acp-state', 'ready');
  await expect.poll(async () => {
    await more.click();
    const visible = await page.getByRole('menuitem', { name: '历史会话…', exact: true }).isVisible();
    const group = page.locator('[data-submenu-id="session-and-diagnostics"]');
    const groupText = (await group.textContent()) ?? '';
    await group.click();
    const submenu = page.locator('[data-workbench-menu="submenu"][data-submenu-for="session-and-diagnostics"]');
    await submenu.waitFor({ state: 'visible' });
    const diagnostics = await submenu.getByRole('menuitem', { name: /诊断信息/ }).count();
    const diagText = ((await submenu.locator('[data-acp-menu-diagnostics]').textContent()) ?? '').trim();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    return visible && !/条/.test(groupText) && diagnostics === 0 && diagText.includes('连接与诊断');
  }).toBe(true);

  // A 720px window keeps the card on one line without overflow; the settings fold.
  await page.setViewportSize({ width: 720, height: 720 });
  await expect(panel.locator('[data-acp-settings]')).toHaveAttribute('data-acp-settings', 'menu');
  await expect(usage).toHaveText(/^26%/);
  await noHorizontalOverflow(page);
});

test('usage reads in K/M/B, warns from 80% and shows only what was used without a size', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', timeline: [agentMessage('m1', '开始')] })] });
  await page.setViewportSize({ width: 1360, height: 820 });
  await openWorkbench(page);
  const panel = paneOf(page);
  await expect(panel.locator('[data-item-id="m1"]')).toBeVisible();
  const usage = panel.locator('[data-acp-actions] [data-acp-usage]');
  // Not reported: nothing, not even a placeholder.
  await expect(panel.locator('[data-acp-usage]')).toHaveCount(0);
  const info = (used: number, size: number, seq: number, cost: unknown = null) => page.evaluate((event) => (window as any).__acpEvent(event),
    { sessionId: 'a1', seq, kind: 'info', info: { title: null, updatedAt: null, usage: { used, size, cost } } });

  // The color once the reduced-motion reset's 0.01ms transition has run.
  const settledColor = () => usage.evaluate((node) => new Promise<string>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(getComputedStyle(node).color)))));
  await info(1200000, 2000000, 2);
  await expect(usage).toHaveText(/^1\.2M \/ 2M/);
  await expect(usage).toHaveAttribute('data-level', 'normal');
  await expect(usage).not.toHaveAttribute('aria-valuetext', /接近上限/);
  const normal = await settledColor();

  await info(425000, 500000, 3, { amount: 0.42, currency: 'USD' });
  await expect(usage).toHaveAttribute('data-level', 'high');
  await expect(usage).toHaveText(/^425K \/ 500K/);
  await expect(usage).toHaveAttribute('aria-valuetext', '上下文 425,000 / 500,000（85%） · 费用 0.42 USD · 接近上限');
  const tip = usage.locator('[data-acp-usage-tip]');
  await expect(tip).toBeHidden();
  await usage.hover();
  await expect(tip).toBeVisible();
  await expect(tip).toContainText('接近上限');
  // The warning is a color as well as words.
  expect(await settledColor()).not.toBe(normal);

  // An unknown size: only what was used, and no ring share.
  await info(12000, 0, 5);
  await expect(usage).toHaveText(/^12K/);
  await expect(usage).not.toContainText('/');
  await expect(usage.locator('svg')).toHaveCount(0);
  await expect(usage).toHaveAttribute('data-level', 'normal');
  // Usage is never shown above the conversation.
  await expect(panel.locator('[data-acp-usage]')).toHaveCount(1);
});

test('a session grant is a shield in the input card that revokes itself, and a refused revoke says why', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', grants: ['write'], timeline: [agentMessage('m1', '已写入')] })] });
  await openWorkbench(page);
  const panel = paneOf(page);
  const actions = panel.locator('[data-acp-actions]');
  const shield = actions.getByRole('button', { name: '撤销本会话的写入放行', exact: true });
  await expect(shield).toBeVisible();
  await expect(shield).toHaveAttribute('data-grant', 'write');
  await expect(shield).toHaveAttribute('title', /本会话已放行写入/);

  // Refused: the shield stays and the reason is in the action row.
  await page.evaluate(() => { (window as any).__acpTest.failRevoke = 'host 拒绝撤销'; });
  await shield.click();
  await expect(actions.getByRole('alert')).toHaveText('撤销没有完成：host 拒绝撤销');
  await expect(shield).toBeEnabled();

  await page.evaluate(() => { (window as any).__acpTest.failRevoke = null; });
  await shield.click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.revokes)).toEqual([['a1', ['write']], ['a1', ['write']]]);
  await expect(actions.getByRole('alert')).toHaveCount(0);
  await page.evaluate(() => (window as any).__acpSessionState('a1', { grants: [], seq: 2 }));
  await expect(panel.locator('[data-badge="grant"]')).toHaveCount(0);
  // Without grants the shield takes no room at all.
  await expect(actions.locator('[data-acp-grants]')).toHaveCount(0);
});

test('a mouse click on the timeline draws no ring and the keyboard gets a thin one', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp', conversations: [piSession()] });
  await page.setViewportSize({ width: 1360, height: 820 });
  await openWorkbench(page);
  const panel = paneOf(page);
  const timeline = panel.getByRole('log');
  await expect(panel.locator('[data-item-id="m1"]')).toBeVisible();
  const outline = () => timeline.evaluate((node) => { const style = getComputedStyle(node); return { style: style.outlineStyle, width: parseFloat(style.outlineWidth) }; });

  // The reduced-motion reset gives every property a 0.01ms transition, so the settled style is polled.
  const box = (await timeline.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height - 20);
  await expect(timeline).toBeFocused();
  await expect.poll(async () => (await outline()).style).toBe('none');

  // From inside the timeline, Shift+Tab lands on it by keyboard: a thin line, not a thick ring.
  await page.keyboard.press('Tab');
  await expect(timeline).not.toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(timeline).toBeFocused();
  await expect.poll(outline).toEqual({ style: 'solid', width: 1 });

  // A setting trigger clicked with the mouse gets no thick ring or halo either: it is
  // the pane's own button, and only the keyboard's :focus-visible may ring it. The list
  // it opens takes the keyboard (R19), and a mouse's own open rings neither of them.
  const thinking = panel.getByRole('button', { name: '思考强度', exact: true });
  await thinking.click();
  const choices = panel.getByRole('listbox', { name: '思考强度', exact: true });
  await expect(choices).toBeVisible();
  await expect(choices).toBeFocused();
  const ring = (node: Locator) => node.evaluate((element) => { const style = getComputedStyle(element); return { thin: style.outlineStyle === 'none' || parseFloat(style.outlineWidth) <= 1, shadow: style.boxShadow }; });
  await expect.poll(() => ring(thinking)).toEqual({ thin: true, shadow: 'none' });
  await expect.poll(() => ring(choices)).toEqual({ thin: true, shadow: 'none' });
});

test('two conversations side by side stay apart without a strip and fit a split', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [
      piSession({ info: { title: '整理需求', updatedAt: null, usage: { used: 132000, size: 500000, cost: null } }, grants: ['write', 'execute'] }),
      snapshot({ id: 'a2', info: { title: '修复终端', updatedAt: null, usage: { used: 450000, size: 500000, cost: null } }, timeline: [agentMessage('n1', '第二个对话')] }),
    ],
  });
  await page.setViewportSize({ width: 1360, height: 820 });
  await openWorkbench(page);
  await expect(paneOf(page).locator('[data-item-id="m1"]')).toBeVisible();
  await page.getByRole('button', { name: '分屏', exact: true }).first().click();
  const first = paneOf(page);
  const second = paneOf(page, 'a2');
  await expect(second).toBeVisible();
  await expect(first.locator('[class*="paneHead"]')).toContainText('整理需求');
  await expect(second.locator('[class*="paneHead"]')).toContainText('修复终端');
  for (const pane of [first, second]) {
    await expect(pane.locator('[data-acp-bar]')).toHaveCount(0);
    await expect(pane.locator('[data-acp-actions] [data-acp-usage]')).toBeVisible();
    // A narrow pane keeps the ring and the share only.
    await expect(pane.locator('[data-acp-usage]')).toHaveText(/^\d+%/);
  }
  await expect(second.locator('[data-acp-usage]')).toHaveAttribute('data-level', 'high');
  await expect(first.locator('[data-acp-settings]')).toHaveAttribute('data-acp-settings', 'menu');
  await noHorizontalOverflow(page);
});

test('the new-session dialog carries the version preference and the session environment into the launch', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp' });
  await openWorkbench(page);
  const launcher = await openLauncher(page);
  const drawer = launcher.locator('[data-launcher-advanced-drawer]');
  const options = drawer.locator('[data-acp-session-options]');
  // Protocol details stay out of the way until the advanced drawer is opened.
  await expect(options).toHaveCount(0);
  await launcher.locator('[data-launcher-advanced]').click();
  await expect(options).toBeVisible();
  // Protocol tab starts at v1 only, exactly like an older launch.
  await options.locator('#adv-tab-protocol').click();
  await expect(options.locator('[data-acp-protocol="v1"]')).toHaveAttribute('aria-checked', 'true');
  await options.locator('[data-acp-protocol="auto"]').click();
  await expect(options.locator('[data-acp-protocol="auto"]')).toHaveAttribute('aria-checked', 'true');
  await expect(options.locator('[data-acp-protocol-hint]')).toContainText('v2 Preview');

  // Additional directories tab.
  await options.locator('#adv-tab-workspace').click();
  await options.locator('#acp-additional-directory').fill('/work/docs');
  await options.getByRole('button', { name: '添加', exact: true }).click();
  await expect(options.getByRole('button', { name: '移除 /work/docs', exact: true })).toBeVisible();

  // System prompt tab with segmented append/override switch.
  await options.locator('#adv-tab-prompt').click();
  await options.locator('#acp-system-prompt').fill('只用中文回答');
  await options.locator('[data-acp-prompt-mode-option="override"]').click();

  // MCP servers tab.
  await options.locator('#adv-tab-mcp').click();
  await options.getByRole('button', { name: '添加服务', exact: true }).click();
  const server = options.locator('[data-acp-server="0"]');
  await server.getByLabel('名称', { exact: true }).fill('docs');
  await server.getByLabel('要运行的程序', { exact: true }).fill('mcp-docs');
  await server.getByLabel('参数，用空格分隔', { exact: true }).fill('--root /work');
  await drawer.getByRole('button', { name: '关闭', exact: true }).click();
  await launcher.locator('[data-launcher-submit]').click();

  const launch = await page.evaluate(() => (window as any).__acpTest.launches.at(-1));
  expect(launch.protocol).toBe('auto');
  expect(launch.additionalDirectories).toEqual(['/work/docs']);
  expect(launch.systemPrompt).toEqual({ text: '只用中文回答', mode: 'override' });
  expect(launch.mcpServers).toEqual([{ name: 'docs', transport: 'stdio', command: 'mcp-docs', args: ['--root', '/work'] }]);
});

test('the diagnostics dialog states the negotiated version, the preference and the downgrade', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1',
      diagnostics: ['agent 标准错误：x（已脱敏）'],
      connection: {
        preference: 'auto', requested: 2, version: 1, generation: 2, transport: 'stdio', target: 'local',
        downgrade: { code: -32022, requested: 2, supported: [1], message: 'unsupported protocol version' },
        limits: ['v1ClientServices'],
      },
    })],
  });
  await page.setViewportSize({ width: 1360, height: 820 });
  await openWorkbench(page);
  await openPaneMenuItem(page, '诊断信息（1 条）');
  const dialog = page.getByRole('dialog');
  await expect(dialog.locator('[data-acp-connection]')).toContainText('自动（v2 Preview，兼容 v1）');
  await expect(dialog.locator('[data-acp-connection]')).toContainText('ACP v1');
  await expect(dialog.locator('[data-acp-downgrade]')).toContainText('请求 v2');
  await expect(dialog.locator('[data-acp-downgrade]')).toContainText('unsupported protocol version');
  await expect(dialog.locator('[data-acp-limits]')).toContainText('由客户端提供文件与终端能力');
});

test('a saved endpoint is a launch source and starts a conversation without a local tool', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({ id: 'a1' })],
    endpoints: [{
      id: 'endpoint-1', name: '团队网关', kind: 'http', url: 'https://agent.example.com/acp', host: 'agent.example.com',
      scheme: 'wss', secure: true, loopback: false, auth: 'bearer',
      credentialReference: 'connection-00000000-0000-4000-8000-000000000000', http2PriorKnowledge: false,
    }],
  });
  await openWorkbench(page);
  const launcher = await openLauncher(page);
  await launcher.locator('[data-launcher-advanced]').click();
  const drawer = launcher.locator('[data-launcher-advanced-drawer]');
  await drawer.locator('#adv-tab-protocol').click();
  await drawer.locator('[data-endpoint-option="endpoint-1"]').click();
  await expect(drawer.locator('[data-endpoint-source-hint]')).toContainText('agent.example.com');
  await expect(drawer.locator('[data-endpoint-source-hint]')).toContainText('已加密');
  await drawer.getByRole('button', { name: '关闭', exact: true }).click();
  // A local tool and directory are not part of an endpoint launch.
  await expect(launcher.locator('[data-endpoint-active]')).toBeVisible();
  await expect(launcher.locator('[data-acp-launch]')).toHaveCount(0);
  await launcher.locator('[data-launcher-input]').fill('检查网关');
  await launcher.locator('[data-launcher-submit]').click();
  await expect(launcher).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__acpTest.endpointStarts)).toEqual([
    ['endpoint-1', '检查网关', { protocol: 'v1', mode: 'normal' }],
  ]);
});

test('the endpoint source stays usable at 720px in dark', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    theme: 'dark',
    conversations: [snapshot({ id: 'a1' })],
    endpoints: [{
      id: 'endpoint-1', name: '团队网关', kind: 'http', url: 'https://agent.example.com/acp', host: 'agent.example.com',
      scheme: 'wss', secure: true, loopback: false, auth: 'bearer',
      credentialReference: 'connection-00000000-0000-4000-8000-000000000000', http2PriorKnowledge: false,
    }],
  });
  await page.setViewportSize({ width: 720, height: 720 });
  await openWorkbench(page);
  const launcher = await openLauncher(page);
  await launcher.locator('[data-launcher-advanced]').click();
  const drawer = launcher.locator('[data-launcher-advanced-drawer]');
  await drawer.locator('#adv-tab-protocol').click();
  await drawer.locator('[data-endpoint-option="endpoint-1"]').click();
  await expect(drawer.locator('[data-endpoint-source-hint]')).toContainText('agent.example.com');
  await noHorizontalOverflow(page);
});

test('host-reported background tasks surface in the right-hand Inspector with live output and collapsed status pill', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1',
      state: 'running',
      timeline: [agentMessage('m1', '正在后台执行测试与索引。')],
      background: {
        known: true,
        items: [
          { kind: 'terminal', id: 'bg-term-1', title: 'cargo test --workspace', state: 'running', session: null },
          { kind: 'session', id: 'bg-sub-1', title: '子代理审查样式令牌', state: 'in_progress', session: 'child-1' },
        ],
      },
    })],
  });
  await openWorkbench(page);
  const panel = page.locator('[data-acp="true"][data-pane-session="a1"]');
  const inspector = panel.locator('[data-acp-inspector]');
  // R6: Inspector starts closed by default, surfacing the lightweight bottom-dock pill right away.
  await expect(inspector).toHaveCount(0);
  const bgPill = panel.locator('[data-acp-background-pill]');
  await expect(bgPill).toBeVisible();
  await expect(bgPill).toContainText('后台任务（2）');
  await bgPill.click();
  await expect(inspector).toBeVisible();
  const bg = inspector.locator('[data-acp-background]');
  await expect(bg).toBeVisible();
  await expect(bg).toHaveAttribute('aria-label', '后台任务（2）');
  await expect(bg.locator('[data-acp-background-list] li')).toHaveCount(2);
  await expect(bg).toContainText('cargo test --workspace');
  await expect(bg.locator('[data-background-id="bg-sub-1"]')).toContainText('子代理审查样式令牌');
  await noHorizontalOverflow(page);

  // Collapsing the Inspector restores the lightweight single-line pill in the bottom dock and clicking it re-opens Inspector.
  await inspector.locator('[data-acp-inspector-close]').click();
  await expect(inspector).toHaveCount(0);
  await expect(bgPill).toBeVisible();
  await expect(bgPill).toContainText('后台任务（2）');
  await bgPill.click();
  await expect(inspector).toBeVisible();

  // A bare exec-* background entry enriches from its live terminal, previews output inline,
  // and disappears automatically once the terminal exits (never lingering permanently).
  await page.evaluate(() => (window as any).__acpSessionState('a1', {
    seq: 2,
    terminals: [{
      terminalId: 'exec-8e3f170f-dc4f',
      command: 'npm run build',
      cwd: '/repo',
      output: 'dist/index.js 42 kB\n',
      truncated: false,
      exitStatus: null,
      released: false,
      agentOwned: true,
      cancel: true,
    }],
    background: {
      known: true,
      items: [
        { kind: 'other', id: 'exec-8e3f170f-dc4f', title: '', state: '', session: null },
      ],
    },
  }));
  await expect(bg).toHaveAttribute('aria-label', '后台任务（1）');
  await expect(bg.locator('[data-background-id="exec-8e3f170f-dc4f"]')).toContainText('npm run build');
  await bg.locator('[data-acp-background-output="exec-8e3f170f-dc4f"]').click();
  await expect(bg).toContainText('dist/index.js 42 kB');

  // Once the linked terminal exits, the background strip hides even if background.items wasn't cleared yet.
  await page.evaluate(() => (window as any).__acpSessionState('a1', {
    seq: 3,
    terminals: [{
      terminalId: 'exec-8e3f170f-dc4f',
      command: 'npm run build',
      cwd: '/repo',
      output: 'dist/index.js 42 kB\n',
      truncated: false,
      exitStatus: { exitCode: 0, signal: null },
      released: true,
      agentOwned: true,
      cancel: false,
    }],
    background: {
      known: true,
      items: [
        { kind: 'other', id: 'exec-8e3f170f-dc4f', title: '', state: '', session: null },
      ],
    },
  }));
  await expect(bg).toHaveCount(0);
});

test('conversation context menu truncates long selection without overflow and markdown tables keep short columns single-line', async ({ page }) => {
  const longProse = '这是一段超过六十个汉字的超长测试正文用于验证右键菜单查找选中文本项能够截断并单行省略绝对不会撑破或者溢出菜单容器的边界并且快捷键依然保持在右侧对齐显示。';
  const tableMd = [
    longProse,
    '',
    '| ID | 优先级 | 详细说明与验收要点 |',
    '| --- | --- | --- |',
    '| R1 | 高 | 去除卡片套卡片与满屏已完成药丸，建立正文优先过程安静的层次。 |',
    '| R2 | 高 | 重启恢复时在清理旧 ID 前完成侧栏已收起状态重映射。 |',
    '| R3 | 高 | 稳定自动跟随底部、消除对话区闪烁与链式鼠标滚动。 |',
    '| R4 | 中 | 合并重复思考分类、异常步骤默认折叠并支持左侧边框一键收起。 |',
  ].join('\n');
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1',
      timeline: [agentMessage('m1', tableMd)],
    })],
  });
  await openWorkbench(page);
  const panel = page.locator('[data-acp="true"][data-pane-session="a1"]');
  const msg = panel.locator('[data-item-id="m1"]');
  await expect(msg).toBeVisible();
  await expect(msg.locator('table')).toBeVisible();

  // Short columns ("ID", "R1".."R4") stay horizontal single-line without vertical character wrapping.
  const cellMetrics = await msg.evaluate((node) => {
    const cells = [...node.querySelectorAll<HTMLElement>('table th, table td')];
    return cells
      .filter((cell) => ['ID', 'R1', 'R2', 'R3', 'R4'].includes((cell.textContent ?? '').trim()))
      .map((cell) => {
        const rect = cell.getBoundingClientRect();
        const lineHeight = Number.parseFloat(getComputedStyle(cell).lineHeight) || 20;
        return { text: (cell.textContent ?? '').trim(), height: rect.height, lineHeight };
      });
  });
  expect(cellMetrics.length).toBe(5);
  for (const metric of cellMetrics) {
    expect(metric.height).toBeLessThan(metric.lineHeight * 1.9);
  }
  await noHorizontalOverflow(page);

  // Select > 60 CJK chars and open conversation context menu: "查找" truncates cleanly with zero overflow.
  await msg.evaluate((node) => {
    const p = node.querySelector('p');
    if (!p) throw new Error('missing paragraph');
    const range = document.createRange();
    range.selectNodeContents(p);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  });
  await msg.locator('p').first().click({ button: 'right' });
  const menu = page.getByRole('menu', { name: '对话菜单' });
  await expect(menu).toBeVisible();
  const findItem = menu.getByRole('menuitem', { name: /^查找/ });
  await expect(findItem).toBeVisible();
  await expect(findItem).toContainText('…');
  const overflow = await menu.evaluate((node) => {
    const menuRect = node.getBoundingClientRect();
    const items = [...node.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    const maxItemRight = Math.max(...items.map((el) => el.getBoundingClientRect().right));
    return {
      menuOverflowX: node.scrollWidth - node.clientWidth,
      itemOverflowRight: maxItemRight - menuRect.right,
    };
  });
  expect(overflow.menuOverflowX).toBeLessThanOrEqual(1);
  expect(overflow.itemOverflowRight).toBeLessThanOrEqual(1);
});

test('the new-session dialog follows adapter defaultProtocol for v2 negotiation and allows overriding back to v1', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    acp: { state: 'supported', evidence: 'interactive', defaultProtocol: 'auto' },
  });
  await openWorkbench(page);
  const launcher = await openLauncher(page);
  await launcher.locator('[data-launcher-advanced]').click();
  const drawer = launcher.locator('[data-launcher-advanced-drawer]');
  const options = drawer.locator('[data-acp-session-options]');
  await options.locator('#adv-tab-protocol').click();
  await expect(options.locator('[data-acp-protocol="auto"]')).toHaveAttribute('aria-checked', 'true');
  await drawer.getByRole('button', { name: '关闭', exact: true }).click();
  await launcher.locator('[data-launcher-submit]').click();
  await expect(launcher).toHaveCount(0);
  let launch = await page.evaluate(() => (window as any).__acpTest.launches.at(-1));
  expect(launch).toMatchObject({ interaction: 'acp', protocol: 'auto' });

  // Reopening still starts from the adapter default and accepts an explicit v1 override.
  await openLauncher(page);
  await launcher.locator('[data-launcher-advanced]').click();
  const secondDrawer = launcher.locator('[data-launcher-advanced-drawer]');
  const secondOptions = secondDrawer.locator('[data-acp-session-options]');
  await secondOptions.locator('#adv-tab-protocol').click();
  await expect(secondOptions.locator('[data-acp-protocol="auto"]')).toHaveAttribute('aria-checked', 'true');
  await secondOptions.locator('[data-acp-protocol="v1"]').click();
  await secondDrawer.getByRole('button', { name: '关闭', exact: true }).click();
  await launcher.locator('[data-launcher-submit]').click();
  launch = await page.evaluate(() => (window as any).__acpTest.launches.at(-1));
  expect(launch).toMatchObject({ interaction: 'acp', protocol: 'v1' });
});

test('starting a fallback terminal from a YOLO ACP session downgrades to normal mode when terminal YOLO is unavailable', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    yoloAvailable: false,
    acp: {
      state: 'supported',
      evidence: 'interactive',
      entry: { executable: 'pi-acp', args: [], origin: 'bridge', yolo: { kind: 'client' } },
    },
    conversations: [snapshot({
      id: 'a1',
      mode: 'yolo',
      state: 'ended',
      endReason: 'exited',
    })],
  });
  await openWorkbench(page);
  const stage = page.getByRole('region', { name: '当前会话' });

  // Stage menu fallback terminal downgrades mode to normal instead of requesting unsupported terminal YOLO.
  await openPaneMenuItem(page, '改用终端在此目录启动');
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.launches.length)).toBe(1);
  let launches = await page.evaluate(() => (window as any).__acpTest.launches);
  expect(launches[0]).toMatchObject({ interaction: 'terminal', mode: 'normal' });

  // Starting a fresh ACP conversation in the same directory keeps YOLO because ACP declares client YOLO.
  await page.getByRole('tab', { name: /YOLO/ }).click();
  await openPaneMenuItem(page, '新开一个对话');
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.launches.length)).toBe(2);
  launches = await page.evaluate(() => (window as any).__acpTest.launches);
  expect(launches[1]).toMatchObject({ interaction: 'acp', mode: 'yolo' });
});

test('clicking terminal login on a local restore failure while on a remote host switches scope instead of getting stuck loading', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    remoteHost: true,
    restoreFailures: [{
      session: {
        id: 'saved-local-1',
        toolId: 'codex',
        projectId: null,
        directory: 'C:\\Users\\demo\\project\\TideEcho',
        mode: 'normal',
        interaction: 'acp',
        startedAt: 1,
        stoppedAt: null,
        nativeId: null,
        accountId: null,
        contextId: null,
      },
      detail: '无法以 ACP 对话启动',
    }],
  });
  await openWorkbench(page);
  const row = page.locator('[data-restore-row="saved-local-1"]');
  await expect(row).toBeVisible();
  await row.locator('[data-restore-terminal]').click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.launches.length)).toBe(1);
  // Switches to the local scope where the new terminal lives and never stays stuck on "正在读取会话".
  await expect(page.getByText('正在读取会话')).toHaveCount(0);
  await expect(page.getByRole('region', { name: '当前会话' })).toBeVisible();
});

test('ACP rail elevates auth_required to attention, stage bar uses Close label, and connection diagnostics stays reachable with zero logs', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [
      snapshot({ id: 'a1', state: 'ready', diagnostics: [], timeline: [agentMessage('m1', '就绪')] }),
      snapshot({ id: 'a2', state: 'auth_required', authMethods: [{ id: 'oauth', name: '登录', description: null }], diagnostics: [] }),
    ],
  });
  await openWorkbench(page);
  // R2: auth_required stays anchored in its directory group with attention metadata & top jump bar.
  const authRow = page.locator('[data-drag-id="a2"]');
  await expect(authRow).toHaveAttribute('data-task', 'needsYou');
  await expect(authRow).toHaveAttribute('data-bucket', 'attention');
  await expect(page.locator('[data-rail-attention]')).toBeVisible();

  // R1: Unified top-bar `⋯` menu holds both clear ACP close action and "连接与诊断" even with zero logs.
  await page.getByRole('button', { name: '更多终端操作' }).click();
  await expect(page.locator('[data-acp-menu-close]')).toContainText('关闭会话');
  await page.locator('[data-submenu-id="session-and-diagnostics"]').click();
  const diagItem = page.locator('[data-acp-menu-diagnostics]');
  await expect(diagItem).toBeVisible();
  await expect(diagItem).toContainText('连接与诊断');
  await diagItem.click();
  await expect(page.getByRole('dialog')).toContainText('暂无诊断输出');
});

test('three-column ACP Inspector toggle, turn outline jump, rail kind filter, and launch presets roundtrip work end-to-end', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  await installAcpMock(page, {
    interaction: 'acp',
    sessions: [
      { id: 't1', toolId: 'codex', projectId: null, directory: 'C:/work/term', mode: 'normal', running: true, exitCode: null, startedAt: Date.now() - 60_000 },
    ],
    conversations: [
      snapshot({
        id: 'a1',
        state: 'ready',
        directory: 'C:/work/app',
        plan: [
          { content: '补齐预设接口', priority: 'high', status: 'completed' },
          { content: '完善三栏控制台', priority: 'high', status: 'in_progress' },
        ],
        timeline: [
          { kind: 'message', id: 'u1', role: 'user', text: '第一轮：检查目录结构', truncated: false, turnId: 'turn-1', subagent: null },
          agentMessage('m1', '已完成目录检查。'),
          { kind: 'message', id: 'u2', role: 'user', text: '第二轮：实现控制台联动', truncated: false, turnId: 'turn-2', subagent: null },
          agentMessage('m2', '控制台联动已完成。'),
        ] as any,
      }),
    ],
    launchPresets: [{
      id: 'preset-review',
      name: '代码审查模板',
      protocol: 'auto',
      additionalDirectories: ['/work/docs'],
      systemPrompt: { mode: 'override', text: '严格按安全清单审查' },
      mcpServers: [{ name: 'docs', transport: 'stdio', command: 'mcp-docs', args: ['--readonly'] }],
      endpointId: null,
      updatedAt: 1700000000000,
    }],
  });
  await openWorkbench(page);

  // 1. R2: Project-threaded rail omits the redundant stacked kind-filter bar and lists mixed chat + terminal sessions cleanly.
  await expect(page.locator('[data-rail-kind-filter]')).toHaveCount(0);
  await expect(page.locator('[data-session-id="t1"]')).toBeVisible();
  await expect(page.locator('[data-session-id="a1"]')).toBeVisible();
  await page.locator('[data-session-id="a1"]').first().click();

  // 2. Right-hand Inspector starts closed by default (R6), top bar exposes a direct toggle (with collapsed badge), Mod+Shift+E toggles it, and More never carries data-inspector-dot.
  const stage = page.getByRole('region', { name: '当前会话' });
  const inspectorToggle = stage.locator('[data-tool="inspector"]');
  await expect(inspectorToggle).toBeVisible();
  await expect(inspectorToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(inspectorToggle.locator('[data-inspector-badge]')).toContainText('1');
  const moreButton = stage.locator('[data-tool="more"]');
  await expect(moreButton).toBeVisible();
  expect(await moreButton.getAttribute('data-inspector-dot')).toBeNull();
  const panel = page.locator('[data-acp="true"][data-pane-session="a1"]');
  const inspector = panel.locator('[data-acp-inspector]');
  await expect(inspector).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+Shift+E');
  await expect(inspector).toBeVisible();
  await expect(inspectorToggle).toHaveAttribute('aria-expanded', 'true');
  // Activity tab houses the plan + multi-turn outline (R6 2-tab Inspector).
  await inspector.locator('[data-acp-inspector-tab="activity"]').click();
  await expect(inspector.locator('[data-acp-inspector-section="plan"]')).toContainText('完善三栏控制台');
  await expect(inspector.locator('[data-acp-inspector-section="turns"]')).toContainText('第一轮：检查目录结构');
  // The ⋯ menu does not repeat the toggle that sits right beside it.
  await moreButton.click();
  await expect(page.getByRole('menu').locator('[data-tool="inspector"]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await inspectorToggle.click();
  await expect(inspector).toHaveCount(0);
  await inspectorToggle.click();
  await expect(inspector).toBeVisible();
  expect(await moreButton.getAttribute('data-inspector-dot')).toBeNull();

  // 3. WorkbenchLauncher applies a backend SQLite preset from the slide-over Advanced drawer and launches with its full ACP environment.
  await page.getByRole('button', { name: '新建会话', exact: true }).first().click();
  const launcher = page.locator('[data-workbench-launcher]');
  await launcher.locator('[data-launcher-advanced]').click();
  const drawer = launcher.locator('[data-launcher-advanced-drawer]');
  await drawer.getByLabel('选择 ACP 启动预设', { exact: true }).selectOption('preset-review');
  await drawer.getByRole('button', { name: '关闭', exact: true }).click();
  await launcher.locator('[data-launcher-submit]').click();
  await expect(launcher).toHaveCount(0);
  const launch = await page.evaluate(() => (window as any).__acpTest.launches.at(-1));
  expect(launch).toMatchObject({
    interaction: 'acp',
    protocol: 'auto',
    additionalDirectories: ['/work/docs'],
    systemPrompt: { mode: 'override', text: '严格按安全清单审查' },
    mcpServers: [{ name: 'docs', transport: 'stdio', command: 'mcp-docs', args: ['--readonly'] }],
  });
});

test('project-threaded rail omits stacked kind-filter bars and isolates project groups across host switches (R2)', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  await installAcpMock(page, {
    interaction: 'acp',
    remoteHost: true,
    sessions: [
      { id: 'lt1', toolId: 'codex', projectId: null, directory: 'C:/work/term-1', mode: 'normal', running: true, exitCode: null, startedAt: Date.now() - 60_000 },
      { id: 'lt2', toolId: 'codex', projectId: null, directory: 'C:/work/term-2', mode: 'normal', running: true, exitCode: null, startedAt: Date.now() - 30_000 },
    ],
    conversations: [
      snapshot({ id: 'la1', state: 'ready', directory: 'C:/work/chat-local' }),
      snapshot({ id: 'ra1', state: 'ready', projectId: 'remote:folder', directory: '/srv/repo' }),
      snapshot({ id: 'ra2', state: 'ready', projectId: 'remote:folder', directory: '/srv/repo' }),
    ],
  });
  await openWorkbench(page);

  // Remote host shows only its own project threads with no redundant kind-filter strip.
  const kindFilter = page.locator('[data-rail-kind-filter]');
  await expect(page.locator('[data-session-id="ra1"]')).toBeVisible();
  await expect(page.locator('[data-session-id="ra2"]')).toBeVisible();
  await expect(page.locator('[data-session-id="la1"]')).toHaveCount(0);
  await expect(kindFilter).toHaveCount(0);

  // Switch to local host (1 ACP chat + 2 terminals): all local threads appear grouped by directory without kind-filter clutter.
  await page.locator('.sidebar-host').getByRole('button', { name: /SSH fixture/ }).click();
  await page.getByRole('menuitemradio', { name: /本机/ }).click();
  await expect(kindFilter).toHaveCount(0);
  await expect(page.locator('[data-session-id="la1"]')).toBeVisible();
  await expect(page.locator('[data-session-id="lt1"]')).toBeVisible();
  await expect(page.locator('[data-session-id="lt2"]')).toBeVisible();
  await expect(page.locator('[data-session-id="ra1"]')).toHaveCount(0);

  // Hovering a rail row never shifts its title or padding-right (R2 zero-jitter hover overlay).
  const rowBtn = page.locator('[role="tab"][data-session-id="la1"]');
  const titleEl = rowBtn.locator('strong').first();
  const before = await rowBtn.evaluate((node) => ({
    paddingRight: getComputedStyle(node).paddingRight,
    titleRect: node.querySelector('strong')?.getBoundingClientRect().toJSON() ?? null,
  }));
  await rowBtn.hover();
  const after = await rowBtn.evaluate((node) => ({
    paddingRight: getComputedStyle(node).paddingRight,
    titleRect: node.querySelector('strong')?.getBoundingClientRect().toJSON() ?? null,
  }));
  expect(after.paddingRight).toBe(before.paddingRight);
  expect(after.titleRect).toEqual(before.titleRect);
  await expect(titleEl).toBeVisible();

  // Switch back to remote host: remote threads remain isolated and intact.
  await page.locator('.sidebar-host').getByRole('button', { name: /本机/ }).click();
  await page.getByRole('menuitemradio', { name: /SSH fixture/ }).click();
  await expect(kindFilter).toHaveCount(0);
  await expect(page.locator('[data-session-id="ra1"]')).toBeVisible();
  await expect(page.locator('[data-session-id="ra2"]')).toBeVisible();
});

test('project-threaded rail groups sessions by directory/project and per-group + opens prefilled launcher (R2, R3)', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [
      snapshot({ id: 'a1', title: 'Alpha 线程 1', state: 'ready', directory: 'C:/work/alpha' }),
      snapshot({ id: 'a2', title: 'Alpha 线程 2', state: 'running', directory: 'C:/work/alpha' }),
      snapshot({ id: 'b1', title: 'Beta 线程 1', state: 'ready', directory: 'C:/work/beta' }),
    ],
  });
  await openWorkbench(page);

  const alphaGroup = page.locator('[data-group]').filter({ has: page.locator('[data-session-id="a1"]') });
  const betaGroup = page.locator('[data-group]').filter({ has: page.locator('[data-session-id="b1"]') });
  await expect(alphaGroup.locator('[role="tab"]')).toHaveCount(2);
  await expect(betaGroup.locator('[role="tab"]')).toHaveCount(1);

  // Status change (running -> waiting_permission -> ready) keeps a2 anchored in Alpha group without jumping buckets.
  await page.evaluate(() => (window as any).__acpSessionState('a2', { state: 'waiting_permission', pending: ['r1'], seq: 2 }));
  await expect(alphaGroup.locator('[data-session-id="a2"]')).toHaveCount(1);
  await expect(page.locator('[data-rail-attention]')).toBeVisible();

  // Clicking Beta group's `+` button opens the main-canvas launcher prefilled for Beta.
  await betaGroup.locator('[data-group-new]').click();
  const launcher = page.locator('[data-workbench-launcher]');
  await expect(launcher).toBeVisible();
  await expect(launcher.getByRole('button', { name: '工作目录 / 项目' })).toContainText('beta');
  await launcher.locator('[data-launcher-back]').click();
  await expect(launcher).toHaveCount(0);
});

test('ACP top-bar Inspector toggle, Mod+Shift+E, find bar avoidance, read-only Peek, Ctrl+Tab kind filter, and close cleanup (R4-R7, R9)', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  await installAcpMock(page, {
    interaction: 'acp',
    sessions: [
      { id: 't1', toolId: 'codex', projectId: null, directory: 'C:/work/term', mode: 'normal', running: true, exitCode: null, startedAt: Date.now() - 60_000 },
    ],
    conversations: [
      snapshot({
        id: 'a1',
        title: '主审查对话',
        state: 'ready',
        directory: 'C:/work/app',
        timeline: [
          { kind: 'message', id: 'u1', role: 'user', text: '检查改动文件', truncated: false, turnId: 'turn-1', subagent: null },
          {
            kind: 'tool',
            id: 'tool-diff-1',
            toolCallId: 'tc-diff-1',
            title: '编辑 src/demo.ts',
            toolKind: 'edit',
            status: 'completed',
            locations: ['src/demo.ts'],
            content: [{ type: 'diff', path: 'src/demo.ts', oldText: 'const a = 1;\n', newText: 'const a = 2;\n' }],
            rawInput: null,
            rawOutput: null,
            turnId: 'turn-1',
            subagent: null,
          },
          {
            kind: 'subagent',
            id: 'sub-1',
            subagentId: 'sub-1',
            title: '安全检查子代理',
            state: 'requires_action',
            summary: null,
            turnId: 'turn-1',
            subagent: null,
          },
          agentMessage('m1', '已完成第一轮检查。'),
        ] as any,
      }),
      snapshot({
        id: 'a2',
        title: '后台分析对话',
        state: 'ready',
        directory: 'C:/work/other',
        timeline: [
          agentMessage('m2', '这是只读临时查看的 ACP 对话内容'),
        ] as any,
      }),
    ],
  });
  await openWorkbench(page);

  const stage = page.getByRole('region', { name: '当前会话' });
  await page.locator('[role="tab"][data-session-id="a1"]').click();
  const panelA1 = page.locator('[data-acp="true"][data-pane-session="a1"]');
  const inspector = panelA1.locator('[data-acp-inspector]');
  const inspectorToggle = stage.locator('[data-tool="inspector"]');
  await expect(inspector).toHaveCount(0);
  await inspectorToggle.click();
  await expect(inspector).toBeVisible();

  // R7: Find bar avoids docked Inspector header actions in overview mode.
  await page.keyboard.press('ControlOrMeta+Shift+F');
  const findPanel = stage.getByRole('search');
  await expect(findPanel).toBeVisible();
  await expect.poll(async () => {
    const findBox = await findPanel.boundingBox();
    const inspBox = await inspector.boundingBox();
    return Boolean(findBox && inspBox && findBox.x + findBox.width <= inspBox.x + 1);
  }).toBe(true);

  // Switch Inspector into focused Diff overlay mode, then close the overlay and verify Find bar stays intact underneath.
  await inspector.locator('[data-acp-inspector-file="src/demo.ts"]').click();
  const diffDrawer = panelA1.locator('[data-acp-diff-drawer]');
  await expect(diffDrawer).toBeVisible();
  await expect(inspector).toHaveAttribute('data-layout', 'overlay');
  await diffDrawer.locator('[data-acp-diff-drawer-close]').click();
  await expect(diffDrawer).toHaveCount(0);
  await findPanel.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(findPanel).toHaveCount(0);

  // R6: Top-bar Inspector toggle closes Inspector and shows warning badge/count; More keeps no data-inspector-dot.
  const moreButton = stage.locator('[data-tool="more"]');
  await inspectorToggle.click();
  await expect(inspector).toHaveCount(0);
  await expect(inspectorToggle).toHaveAttribute('data-inspector-warning', 'true');
  await expect(inspectorToggle.locator('[data-inspector-badge]')).toHaveAttribute('data-tone', 'warning');
  expect(await moreButton.getAttribute('data-inspector-dot')).toBeNull();
  await page.keyboard.press('ControlOrMeta+Shift+E');
  await expect(inspector).toBeVisible();

  // R5: Right-click non-selected ACP session -> 临时查看 renders read-only ACP content, Esc closes and restores selection.
  await page.locator('[role="tab"][data-session-id="a2"]').click({ button: 'right' });
  await page.getByRole('menu').getByRole('menuitem', { name: '临时查看', exact: true }).click();
  const peekDialog = page.getByRole('dialog', { name: '临时查看' });
  await expect(peekDialog).toBeVisible();
  const peekedAcp = page.locator('[data-acp="true"][data-pane-session="a2"][data-peeking="true"]');
  await expect(peekedAcp).toBeVisible();
  await expect(peekedAcp).toContainText('这是只读临时查看的 ACP 对话内容');
  await expect(peekedAcp.locator('[data-acp-composer]')).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(peekDialog).toHaveCount(0);
  await expect(page.locator('[role="tab"][data-session-id][aria-selected="true"]')).toHaveAttribute('data-session-id', 'a1');

  // R2: Ctrl+Tab cycles across all visible mixed threads cleanly without filter-notice churn.
  await expect(page.locator('[data-rail-kind-filter]')).toHaveCount(0);
  await page.keyboard.press('Control+Tab');
  await expect(page.locator('[role="tab"][data-session-id][aria-selected="true"]')).not.toHaveAttribute('data-session-id', 'a1');
  await expect(page.locator('[data-rail-filter-notice]')).toHaveCount(0);
  await page.locator('[role="tab"][data-session-id="a1"]').click();
  await expect(page.locator('[role="tab"][data-session-id][aria-selected="true"]')).toHaveAttribute('data-session-id', 'a1');

  // R4 + R9: Closing an ACP session cleans up its custom name and local ACP draft.
  await page.locator('[role="tab"][data-session-id="a1"]').click({ button: 'right' });
  await page.getByRole('menu').getByRole('menuitem', { name: '重命名会话', exact: true }).click();
  const renameInput = page.locator('[data-session-rename-input="a1"]');
  await expect(renameInput).toBeVisible();
  await renameInput.fill('待清理的自定义标题');
  await renameInput.press('Enter');
  await expect(page.locator('[role="tab"][data-session-id="a1"]')).toContainText('待清理的自定义标题');
  await panelA1.locator('[data-acp-composer] textarea').fill('待清理的本地草稿');
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('cliora:acp-drafts') || '{}').a1)).toBe('待清理的本地草稿');
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('cliora:workbench-session-names') || '{}').a1)).toBe('待清理的自定义标题');

  await page.locator('[role="tab"][data-session-id="a1"]').click({ button: 'right' });
  await page.getByRole('menu').getByRole('menuitem', { name: '关闭会话', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '结束进程', exact: true }).click();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('cliora:workbench-session-names') || '{}').a1 ?? null)).toBeNull();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('cliora:acp-drafts') || '{}').a1 ?? null)).toBeNull();
});

test('new session dialog stays minimal while collapsed, clears canceled prompt, guards error banner, cancels preset delete, and supports keyboard nav (R10)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({ id: 'a1', state: 'ready', timeline: [agentMessage('m1', '现有对话')] })],
    failLaunch: '模拟启动失败：校验错误条无漏缝',
    acp: {
      state: 'unverified',
      evidence: 'handshake',
      reason: '入口已声明，尚未完成真实会话验证',
      entry: { executable: 'codex-acp', args: [], origin: 'bridge', yolo: { kind: 'client' } },
    },
    launchPresets: [
      {
        id: 'preset-r10',
        name: '审查预设',
        protocol: 'auto',
        additionalDirectories: ['/work/docs'],
        systemPrompt: { mode: 'override', text: '保持简洁' },
        mcpServers: [],
        endpointId: null,
        updatedAt: Date.now(),
      },
    ],
  });
  await openWorkbench(page);
  const launcher = await openLauncher(page);
  await expect(launcher).toBeVisible();

  // 1. Main launcher shows direct inline Chat/Terminal, Normal/YOLO, and Place pills plus the on-demand Advanced drawer trigger.
  await expect(launcher.locator('[data-launcher-interaction]')).toBeVisible();
  await expect(launcher.locator('[data-launcher-mode]')).toBeVisible();
  await expect(launcher.locator('[data-acp-launch]')).toHaveCount(0);
  const advancedBtn = launcher.locator('[data-launcher-advanced]');
  await expect(advancedBtn).toBeVisible();

  // 2. Returning from the launcher clears uncommitted initialPrompt on reopen.
  const promptField = launcher.locator('[data-launcher-input]');
  await promptField.fill('不应残留的旧任务提示词');
  await launcher.locator('[data-launcher-back]').click();
  await expect(launcher).toHaveCount(0);
  await page.getByRole('button', { name: '新建会话', exact: true }).first().click();
  await expect(launcher).toBeVisible();
  await expect(launcher.locator('[data-launcher-input]')).toHaveValue('');

  // 3. Expanding Advanced settings opens the slide-over drawer on the Launch tab first, and keyboard navigation works across tablist & radiogroups.
  await advancedBtn.click();
  const drawer = launcher.locator('[data-launcher-advanced-drawer]');
  await expect(drawer).toBeVisible();
  const tablist = drawer.getByRole('tablist', { name: '高级设置' });
  const launchTab = tablist.locator('#adv-tab-launch');
  const workspaceTab = tablist.locator('#adv-tab-workspace');
  const protocolTab = tablist.locator('#adv-tab-protocol');
  await expect(launchTab).toHaveAttribute('aria-selected', 'true');
  await expect(launchTab).toHaveAttribute('tabindex', '0');
  await expect(workspaceTab).toHaveAttribute('tabindex', '-1');
  await launchTab.focus();
  await page.keyboard.press('ArrowRight');
  await expect(workspaceTab).toBeFocused();
  await expect(workspaceTab).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('End');
  await expect(protocolTab).toBeFocused();
  await expect(protocolTab).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Home');
  await expect(launchTab).toBeFocused();
  await expect(launchTab).toHaveAttribute('aria-selected', 'true');

  // Radiogroup keyboard navigation (Launch Mode -> YOLO) with roving tabIndex.
  const modeGroup = drawer.getByRole('radiogroup', { name: '启动模式', exact: true });
  const normalRadio = modeGroup.locator('[data-mode="normal"]');
  const yoloRadio = modeGroup.locator('[data-mode="yolo"]');
  await expect(normalRadio).toHaveAttribute('tabindex', '0');
  await expect(yoloRadio).toHaveAttribute('tabindex', '-1');
  await normalRadio.focus();
  await page.keyboard.press('ArrowRight');
  await expect(yoloRadio).toBeFocused();
  await expect(yoloRadio).toHaveAttribute('aria-checked', 'true');
  await expect(yoloRadio).toHaveAttribute('tabindex', '0');
  await expect(normalRadio).toHaveAttribute('tabindex', '-1');

  // Closing drawer reflects YOLO directly on the inline segmented pill and increments the advanced count dot.
  await drawer.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(launcher.locator('[data-launcher-mode]').getByRole('radio', { name: 'YOLO', exact: true })).toHaveAttribute('aria-checked', 'true');
  await expect(advancedBtn.locator('[data-advanced-count]')).toBeVisible();

  // 4. Preset delete confirmation supports Cancel button and Escape without closing the launcher or drawer.
  await advancedBtn.click();
  await expect(drawer).toBeVisible();
  await drawer.getByLabel('选择 ACP 启动预设', { exact: true }).selectOption('preset-r10');
  await drawer.getByRole('button', { name: '删除预设', exact: true }).click();
  const confirmBox = drawer.locator('[data-preset-delete-confirm]');
  await expect(confirmBox).toBeVisible();
  await confirmBox.getByRole('button', { name: '取消', exact: true }).click();
  await expect(confirmBox).toHaveCount(0);
  await expect(drawer).toBeVisible();

  await drawer.getByRole('button', { name: '删除预设', exact: true }).click();
  await expect(confirmBox).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(confirmBox).toHaveCount(0);
  await expect(drawer).toBeVisible();
  await drawer.getByRole('button', { name: '关闭', exact: true }).click();

  // 5. Launch error banner stays visible above the composer card without losing the user's draft.
  await launcher.locator('[data-launcher-input]').fill('保留这条失败草稿');
  await launcher.locator('[data-launcher-submit]').click();
  const errorAlert = launcher.locator('[data-launcher-error]').filter({ hasText: '模拟启动失败' });
  await expect(errorAlert).toBeVisible();
  await expect(launcher.locator('[data-launcher-input]')).toHaveValue('保留这条失败草稿');
  const errorAboveComposer = await launcher.evaluate((root) => {
    const banner = root.querySelector('[data-launcher-error]') as HTMLElement | null;
    const composer = root.querySelector('[data-launcher-input]') as HTMLElement | null;
    if (!banner || !composer) return false;
    return banner.getBoundingClientRect().bottom <= composer.getBoundingClientRect().top + 1;
  });
  expect(errorAboveComposer).toBe(true);

  // 6. Narrow 720px viewport keeps the slide-over Advanced drawer and collapsed launcher free of horizontal overflow.
  await page.setViewportSize({ width: 720, height: 720 });
  await advancedBtn.click();
  await expect(drawer).toBeVisible();
  const tabMetrics = await drawer.evaluate((root) => {
    const tabList = root.querySelector('[role="tablist"][aria-label="高级设置"]') as HTMLElement | null;
    const firstTab = tabList?.querySelector('[role="tab"]') as HTMLElement | null;
    return {
      tabListHeight: tabList?.getBoundingClientRect().height ?? 0,
      firstTabHeight: firstTab?.getBoundingClientRect().height ?? 0,
      firstTabScrollHeight: firstTab?.scrollHeight ?? 0,
    };
  });
  expect(tabMetrics.tabListHeight).toBeGreaterThanOrEqual(32);
  expect(tabMetrics.firstTabScrollHeight).toBeLessThanOrEqual(tabMetrics.firstTabHeight + 2);
  await noHorizontalOverflow(page);

  await drawer.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(launcher.locator('[data-launcher-submit]')).toBeInViewport();
  await noHorizontalOverflow(page);
});

test('R5-R7 redesign acceptance: unified context chips, explicit Send-Now label, default-closed 2-tab Inspector with focused Split Diff, and slim mixed split view', async ({ page }) => {
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
  await page.setViewportSize({ width: 1360, height: 820 });
  await installAcpMock(page, {
    interaction: 'acp',
    files: ['src/app.ts'],
    sessions: [
      { id: 't1', toolId: 'codex', projectId: null, directory: 'C:/work/app', mode: 'normal', running: true, exitCode: null, startedAt: Date.now() - 60_000 },
    ],
    conversations: [
      snapshot({
        id: 'a1',
        state: 'running',
        directory: 'C:/work/app',
        agent: {
          protocolVersion: 1,
          agentInfo: null,
          promptCapabilities: { image: true, audio: false, embeddedContext: true },
          sessionCapabilities: { list: false, resume: false, delete: false, close: false },
          loadSession: false,
          authMethods: [],
        },
        timeline: [
          { kind: 'message', id: 'u1', role: 'user', text: '第 1 轮问答', truncated: false, turnId: 'turn-1', subagent: null },
          agentMessage('m1', '第 1 轮回复'),
          { kind: 'message', id: 'u2', role: 'user', text: '第 2 轮问答', truncated: false, turnId: 'turn-2', subagent: null },
          agentMessage('m2', '第 2 轮回复'),
          { kind: 'message', id: 'u3', role: 'user', text: '第 3 轮问答', truncated: false, turnId: 'turn-3', subagent: null },
          {
            kind: 'tool',
            id: 'tool:e1',
            callId: 'e1',
            title: '编辑 src/app.ts',
            toolKind: 'edit',
            status: 'completed',
            content: [{ type: 'diff', path: 'src/app.ts', oldText: 'const v = 1;\n', newText: 'const v = 2;\n', truncated: false }],
            locations: [{ path: 'src/app.ts', line: 1 }],
            rawInput: null,
            turnId: 'turn-3',
            subagent: null,
            permission: null,
          },
          agentMessage('m3', '第 3 轮回复'),
        ] as any,
      }),
    ],
  });
  await openWorkbench(page);
  await page.locator('[role="tab"][data-session-id="a1"]').click();
  const panel = page.locator('[data-acp="true"][data-pane-session="a1"]');

  // R6: Inspector stays closed across 3 turns until explicitly requested.
  await expect(panel.locator('[data-acp-inspector]')).toHaveCount(0);

  // R5: Unified context bar combines pasted image and @file reference; running draft shows clear Queue / Send-Now / Stop buttons.
  const input = panel.locator('[data-acp-composer] textarea');
  await input.fill('检查 @src/app.ts ');
  await input.evaluate((node, data) => {
    const dt = new DataTransfer();
    dt.items.add(new File([Uint8Array.from(atob(data), (ch) => ch.charCodeAt(0))], 'shot.png', { type: 'image/png' }));
    node.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, PNG);
  const contextBar = panel.locator('[data-acp-context-bar]');
  await expect(contextBar).toBeVisible();
  await expect(contextBar.locator('[data-attachment="image"]')).toHaveCount(1);
  await expect(contextBar.locator('[data-reference="src/app.ts"]')).toHaveCount(1);
  const primary = panel.locator('[data-acp-primary]');
  await expect(primary.getByRole('button', { name: '加入队列', exact: true })).toBeVisible();
  await expect(primary.locator('[data-acp-send-now]')).toHaveText('立即发送');
  await expect(primary.getByRole('button', { name: '停止', exact: true })).toBeVisible();
  await input.fill('');

  // R6: Opening Inspector reveals 2 tabs (changes / activity); clicking a file opens spacious focused Split Diff overlay at 1360px and Esc restores.
  await page.locator('[data-tool="inspector"]').click();
  const inspector = panel.locator('[data-acp-inspector]');
  await expect(inspector.locator('[data-acp-inspector-tab]')).toHaveCount(2);
  await expect(inspector.locator('[data-acp-inspector-tab="changes"]')).toBeVisible();
  await expect(inspector.locator('[data-acp-inspector-tab="activity"]')).toBeVisible();
  await inspector.locator('[data-acp-inspector-file="src/app.ts"]').click();
  const drawer = inspector.locator('[data-acp-diff-drawer]');
  await expect(drawer).toBeVisible();
  await expect(inspector).toHaveAttribute('data-diff-overlay', 'true');
  await drawer.locator('[data-diff-view-mode="split"]').click();
  await expect(drawer.locator('[data-diff-view-mode="split"]')).toHaveAttribute('aria-pressed', 'true');
  await noHorizontalOverflow(page);
  await drawer.press('Escape');
  await expect(drawer).toHaveCount(0);
  await page.locator('[data-tool="inspector"]').click();

  // R7: Mixed ACP + Terminal split view renders slim pane headers (<= 36px) with zero horizontal overflow.
  await page.getByRole('button', { name: '分屏', exact: true }).first().click();
  await expect(panel).toBeVisible();
  await expect(page.locator('[data-pane-session="t1"]')).toBeVisible();
  const headHeights = await page.locator('[class*="paneHead"]').evaluateAll((nodes) => nodes.map((n) => Math.round(n.getBoundingClientRect().height)));
  expect(headHeights.length).toBe(2);
  for (const h of headHeights) expect(h).toBeLessThanOrEqual(36);
  await noHorizontalOverflow(page);
});

test('opening the direct-chat launcher with an existing session and pressing Escape returns losslessly to the active session', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [
      snapshot({
        id: 'a1',
        title: '保留原会话',
        timeline: [agentMessage('m1', '原会话内容不应丢失')] as any,
      }),
    ],
  });
  await openWorkbench(page);
  const panel = page.locator('[data-acp="true"][data-pane-session="a1"]');
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('原会话内容不应丢失');
  const draft = panel.locator('[data-acp-composer] textarea');
  await draft.fill('尚未发送的草稿');

  // Open the direct-chat launcher over the existing session, then dismiss it via Escape.
  const launcher = await openLauncher(page);
  await expect(launcher.locator('[data-launcher-back]')).toBeVisible();
  await page.keyboard.press('Escape');

  await expect(launcher).toHaveCount(0);
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('原会话内容不应丢失');
  await expect(draft).toHaveValue('尚未发送的草稿');
  expect(await page.evaluate(() => (window as any).__acpTest.launches)).toEqual([]);
});
