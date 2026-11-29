import type { Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { installAcpMock, openWorkbench, snapshot } from './acpMock';

/**
 * T3 interaction surfaces: the url request card (where it leads, one answer, an
 * open failure kept apart from "waiting for the agent"), the agent's own
 * completion, the sign-out offered only when the agent published it, and the
 * terminal-login confirmation that names the program, target and directory.
 * Everything runs on the synthetic host in acpMock.ts; no CLI, model or browser
 * page is involved.
 */

type UrlEntry = {
  kind: 'elicitation';
  id: string;
  mode: 'url';
  message: string;
  requestedSchema: null;
  toolCallId: null;
  elicitationId: string;
  url: string;
  site: string;
  detail: string | null;
  decision: string;
  requestId: string | null;
  turnId: string;
  subagent: null;
};

function urlCard(overrides: Partial<UrlEntry> & { id: string; elicitationId: string }): UrlEntry {
  return {
    kind: 'elicitation',
    mode: 'url',
    message: '请在浏览器里完成授权',
    requestedSchema: null,
    toolCallId: null,
    url: 'https://auth.example.test/callback',
    site: 'auth.example.test',
    detail: null,
    decision: 'pending',
    requestId: null,
    turnId: 'turn-1',
    subagent: null,
    ...overrides,
  };
}

const panelOf = (page: Page, id = 'a1') => page.locator(`[data-acp="true"][data-pane-session="${id}"]`);
const testState = (page: Page) => page.evaluate(() => (window as any).__acpTest);

test('a url request shows its site, answers once and keeps an open failure apart', async ({ page }) => {
  // The last known agent shape: systemPrompt plus the sign-out marker this card reads.
  const agent = { protocolVersion: 1, agentInfo: null, promptCapabilities: { image: false, audio: false, embeddedContext: false }, sessionCapabilities: { list: false, resume: false, delete: false, close: false }, loadSession: false, authMethods: [], systemPrompt: { append: false, override: false }, logout: false };
  await installAcpMock(page, {
    interaction: 'acp',
    failUrlOpen: '无法打开系统浏览器，请复制链接到浏览器打开',
    conversations: [snapshot({
      id: 'a1',
      agent,
      timeline: [urlCard({ id: 'url-1', elicitationId: 'auth-a', requestId: 'u1' })],
      pending: ['u1'],
      state: 'waiting_permission',
    })],
  });
  await openWorkbench(page);
  const card = panelOf(page).locator('[data-card="url-elicitation"]');
  await expect(card).toBeVisible();
  // Where the page leads and which site it belongs to are visible before anything opens.
  await expect(card.locator('[data-url-site]')).toHaveText('auth.example.test');
  await expect(card.locator('[data-url-address]')).toHaveText('https://auth.example.test/callback');
  await card.getByRole('button', { name: '打开并允许', exact: true }).click();
  // One answer reaches the host; the browser's refusal is reported, not hidden.
  await expect.poll(async () => (await testState(page)).urlElicitationAnswers).toEqual([['a1', 'u1', 'accept']]);
  await expect(card.getByRole('alert')).toContainText('无法打开系统浏览器');
  // The mock host does not emit the next snapshot, so the card keeps its buttons;
  // the single terminal answer is the host's own guarantee (see the Rust tests).
});

test('a completed url request shows the agent confirmation and offers no answer', async ({ page }) => {
  const agent = { protocolVersion: 1, agentInfo: null, promptCapabilities: { image: false, audio: false, embeddedContext: false }, sessionCapabilities: { list: false, resume: false, delete: false, close: false }, loadSession: false, authMethods: [], systemPrompt: { append: false, override: false }, logout: false };
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1',
      agent,
      timeline: [
        urlCard({ id: 'url-1', elicitationId: 'auth-a', decision: 'completed' }),
        urlCard({ id: 'url-2', elicitationId: 'auth-b', decision: 'open_failed', detail: '没有可用的桌面浏览器' }),
      ],
    })],
  });
  await openWorkbench(page);
  const completed = panelOf(page).locator('[data-card="url-elicitation"][data-elicitation-id="auth-a"]');
  await expect(completed.locator('[data-url-state="completed"]')).toContainText('确认');
  await expect(completed.getByRole('button')).toHaveCount(0);
  const failed = panelOf(page).locator('[data-card="url-elicitation"][data-elicitation-id="auth-b"]');
  await expect(failed.locator('[data-url-state="open_failed"]')).toBeVisible();
  await expect(failed.getByRole('alert')).toContainText('没有可用的桌面浏览器');
  // Only the failed page can be opened again; its own elicitation id is what is asked for.
  await failed.getByRole('button', { name: '重新打开', exact: true }).click();
  await expect.poll(async () => (await testState(page)).urlElicitationOpens).toEqual([['a1', 'auth-b']]);
});

test('the login panel offers a sign-out only when the agent published one, and names what it affects', async ({ page }) => {
  const declared = { protocolVersion: 1, agentInfo: null, promptCapabilities: { image: false, audio: false, embeddedContext: false }, sessionCapabilities: { list: false, resume: false, delete: false, close: false }, loadSession: false, authMethods: [{ id: 'login', name: '登录', description: null, type: 'agent' }], systemPrompt: { append: false, override: false }, logout: true };
  const silent = { ...declared, logout: false };
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [
      snapshot({ id: 'a1', agent: declared, state: 'auth_required', authError: '需要登录', directory: '/work/demo' }),
      snapshot({ id: 'a2', agent: silent, state: 'auth_required', authError: '需要登录', directory: '/work/other' }),
    ],
  });
  await openWorkbench(page);
  const first = panelOf(page, 'a1');
  await first.getByRole('button', { name: '退出登录', exact: true }).click();
  const dialog = page.locator('dialog.confirmation-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('#confirmation-message')).toContainText('/work/demo');
  await dialog.getByRole('button', { name: '退出登录', exact: true }).click();
  await expect.poll(async () => (await testState(page)).logouts).toEqual([['a1', null]]);
  // An agent that published no sign-out method gets no button.
  const second = panelOf(page, 'a2');
  await expect(second.getByRole('button', { name: '退出登录', exact: true })).toHaveCount(0);
});

test('a per-item stop appears only for objects that published cancel and asks for that one item', async ({ page }) => {
  const agent = { protocolVersion: 2, agentInfo: null, promptCapabilities: { image: false, audio: false, embeddedContext: false }, sessionCapabilities: { list: true, resume: true, delete: false, close: true }, loadSession: false, authMethods: [], systemPrompt: { append: true, override: false }, logout: false };
  const stoppable = { id: 'tool:t1', callId: 't1', title: '长命令', toolKind: 'execute', status: 'in_progress', content: [], locations: [], rawInput: null, capabilities: ['cancel'], turnId: 'turn-1', subagent: null, permission: null };
  const plain = { ...stoppable, id: 'tool:t2', callId: 't2', title: '读文件', toolKind: 'read', capabilities: [] };
  const terminal = { terminalId: 'term-a', command: 'npm test', cwd: '/work', output: 'run\n', truncated: false, exitStatus: null, released: false, subagent: null, agentOwned: true, cancel: true };
  const settled = { ...terminal, terminalId: 'term-b', command: 'npm run build', cancel: false };
  const terminalCall = { id: 'tool:t3', callId: 't3', title: '跑测试', toolKind: 'execute', status: 'in_progress', content: [{ type: 'terminal', terminalId: 'term-a' }], locations: [], rawInput: null, capabilities: [], turnId: 'turn-1', subagent: null, permission: null };
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1',
      agent,
      state: 'running',
      timeline: [
        { kind: 'tool', ...stoppable },
        { kind: 'tool', ...plain },
        { kind: 'tool', ...terminalCall },
      ],
      terminals: [terminal, settled],
    })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  // Only the call that published `cancel` offers a stop of its own.
  await expect(panel.locator('[data-work-cancel="tool"]')).toHaveCount(1);
  await panel.locator('[data-work-cancel="tool"]').click();
  // The call belongs to the conversation itself, so no child scope is sent.
  await expect.poll(async () => (await testState(page)).workItemCancels).toEqual([['a1', 'tool', 't1', null]]);
  // The same rule holds for an agent-owned terminal.
  await expect(panel.locator('[data-work-cancel="terminal"]')).toHaveCount(1);
});

test('the terminal-login confirmation names the program, arguments, target and directory before it opens', async ({ page }) => {
  const agent = { protocolVersion: 1, agentInfo: null, promptCapabilities: { image: false, audio: false, embeddedContext: false }, sessionCapabilities: { list: false, resume: false, delete: false, close: false }, loadSession: false, authMethods: [{ id: 'device', name: '设备码登录', description: null, type: 'terminal' }], systemPrompt: { append: false, override: false }, logout: false };
  await installAcpMock(page, {
    interaction: 'acp',
    loginPreview: { program: '/usr/local/bin/kimi', args: ['acp', '--login'], directory: '/work/kimi-demo', host: 'local' },
    conversations: [snapshot({ id: 'a1', toolId: 'kimi_code', agent, state: 'auth_required', authError: '需要登录', directory: '/work/kimi-demo' })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  await panel.getByRole('button', { name: '用终端登录', exact: true }).click();
  const dialog = page.locator('dialog.confirmation-dialog');
  await expect(dialog).toBeVisible();
  const message = dialog.locator('#confirmation-message');
  await expect(message).toContainText('/usr/local/bin/kimi');
  // The arguments read as the array they are: a value with a space stays one
  // argument instead of looking like two.
  await expect(message).toContainText('["acp","--login"]');
  await expect(message).toContainText('/work/kimi-demo');
  // The preview is what the launch would send, and cancelling launches nothing.
  const previews = (await testState(page)).previews;
  expect(previews).toHaveLength(1);
  expect(previews[0].acpTerminalLogin).toBe(true);
  expect(previews[0].interaction).toBe('terminal');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await expect.poll(async () => (await testState(page)).launches).toEqual([]);
});
