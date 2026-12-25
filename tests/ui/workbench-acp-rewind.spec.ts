import { expect, test } from './sharedPage';
import type { Page } from '@playwright/test';
import { agentMessage, installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';
import { expectToastClear } from './toastCover';

const FORK_AGENT = {
  protocolVersion: 1,
  agentInfo: null,
  promptCapabilities: { image: false, audio: false, embeddedContext: false },
  sessionCapabilities: { list: true, resume: true, delete: false, close: false, fork: true },
  loadSession: true,
  authMethods: [],
  systemPrompt: { append: false, override: false },
  logout: false,
};

const CHECKPOINTS = {
  available: true,
  reason: null,
  items: [{ turnId: 'turn-1', promptPreview: '加固登录重试', createdAtMs: 1730000000000, changedFiles: 2, paths: ['src/retry.ts', 'src/metrics.ts'] }],
};

const PREVIEW = {
  'turn-1': {
    turnId: 'turn-1',
    path: null,
    files: [
      { path: 'C:/work/src/retry.ts', action: 'restore' as const, externalModified: false },
      { path: 'C:/work/src/metrics.ts', action: 'delete' as const, externalModified: false },
    ],
    hasExternalConflicts: false,
  },
};

function rewindSnapshot(overrides: Record<string, unknown> = {}) {
  return snapshot({
    id: 'a1',
    agent: FORK_AGENT,
    timeline: [
      { kind: 'message', id: 'u1', role: 'user', text: '加固登录重试', truncated: false, turnId: 'turn-1', subagent: null, protocolBound: true },
      toolItem('call-edit', {
        title: '编辑 retry.ts',
        toolKind: 'edit',
        status: 'completed',
        content: [{ type: 'diff', path: 'C:/work/src/retry.ts', oldText: 'a\n', newText: 'a\nb\n' }],
        locations: [{ path: 'C:/work/src/retry.ts', line: 1 }],
        turnId: 'turn-1',
      }),
      agentMessage('m1', '已加入指数退避。', { turnId: 'turn-1' }),
      { kind: 'message', id: 'u2', role: 'user', text: '再补充指标', truncated: false, turnId: 'turn-2', subagent: null, protocolBound: true },
      agentMessage('m2', '已补充。', { turnId: 'turn-2' }),
    ],
    ...overrides,
  });
}

const acpTest = (page: Page) => page.evaluate(() => (window as any).__acpTest);

async function openRewind(page: Page, messageId: string) {
  const message = page.locator(`[data-acp-body="a1"] [data-item-id="${messageId}"]`);
  await message.hover();
  await message.locator('[data-acp-rewind]').click();
  const dialog = page.locator('[data-acp-rewind-dialog]');
  await expect(dialog).toBeVisible();
  return dialog;
}

test('回到此处 previews the files, reverts the code, then forks with the prompt in the draft and offers an undo', async ({ page }) => {
  await installAcpMock(page, { conversations: [rewindSnapshot()], checkpoints: CHECKPOINTS, revertPreviews: PREVIEW });
  await openWorkbench(page);

  const dialog = await openRewind(page, 'u1');
  await expect(dialog.locator('[data-acp-rewind-option="both"] input')).toBeChecked();
  const files = dialog.locator('[data-acp-rewind-files]');
  await expect(files).toContainText('src/retry.ts');
  await expect(files).toContainText('src/metrics.ts');

  await dialog.locator('[data-acp-rewind-confirm]').click();
  await expect(dialog).toBeHidden();

  // Code first, then the fork at the prompt; nothing is sent.
  await expect.poll(async () => (await acpTest(page)).rewindCalls).toEqual(['acp_preview_revert', 'acp_revert_checkpoint', 'acp_fork_session']);
  const state = await acpTest(page);
  expect(state.reverts).toEqual([['a1', 'turn-1', null]]);
  expect(state.forks).toEqual([['a1', 'native-1', 'u1']]);
  expect(state.forkPrompts).toEqual([null]);
  expect(state.prompts).toEqual([]);
  await expect(page.locator('[data-acp-body="fork-2"] [data-acp-input-wrap] textarea')).toHaveValue('加固登录重试');

  // The toast undoes the code revert.
  const undo = page.locator('[data-toast-action]', { hasText: '撤销代码回退' });
  await expect(undo).toBeVisible();
  await undo.click();
  await expect.poll(async () => (await acpTest(page)).undos).toEqual([['a1', 'undo-1']]);
});

for (const width of [720, 1160, 1920]) test(`the undo notice stays off the message box and can be pressed (${width}px)`, async ({ page }) => {
  await page.setViewportSize({ width, height: 780 });
  await installAcpMock(page, { conversations: [rewindSnapshot()], checkpoints: CHECKPOINTS, revertPreviews: PREVIEW });
  await openWorkbench(page);
  const dialog = await openRewind(page, 'u1');
  await expect(dialog.locator('[data-acp-rewind-files]')).toContainText('src/retry.ts');
  await dialog.locator('[data-acp-rewind-confirm]').click();
  await expect(dialog).toBeHidden();
  const undo = page.locator('[data-toast-action]', { hasText: '撤销代码回退' });
  await expect(undo).toBeVisible();
  await expectToastClear(page);
  await undo.click();
  await expect.poll(async () => (await acpTest(page)).undos).toEqual([['a1', 'undo-1']]);
});

test('a fork that fails after the code went back says so and undoes the code from the dialog', async ({ page }) => {
  await installAcpMock(page, { conversations: [rewindSnapshot()], checkpoints: CHECKPOINTS, revertPreviews: PREVIEW, failFork: 'agent refused' });
  await openWorkbench(page);

  const dialog = await openRewind(page, 'u1');
  await expect(dialog.locator('[data-acp-rewind-files]')).toContainText('src/retry.ts');
  await dialog.locator('[data-acp-rewind-confirm]').click();
  const failure = dialog.locator('[data-acp-rewind-error]');
  await expect(failure).toContainText('代码已回退，但对话分叉失败');
  await expect(failure).toContainText('agent refused');
  // Trying again would only fork: the code is already back, and its choices stay off.
  await expect(dialog.locator('[data-acp-rewind-option="conversation"] input')).toBeChecked();
  await expect(dialog.locator('[data-acp-rewind-option="both"] input')).toBeDisabled();
  await expect(dialog.locator('[data-acp-rewind-option="code"] input')).toBeDisabled();

  await failure.locator('[data-acp-rewind-undo]').click();
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await acpTest(page)).undos).toEqual([['a1', 'undo-1']]);
  expect((await acpTest(page)).prompts).toEqual([]);
});

test('a retry after a failed fork only forks and leaves one toast with the first code undo', async ({ page }) => {
  await installAcpMock(page, { conversations: [rewindSnapshot()], checkpoints: CHECKPOINTS, revertPreviews: PREVIEW, failFork: 'agent refused' });
  await openWorkbench(page);

  const dialog = await openRewind(page, 'u1');
  await expect(dialog.locator('[data-acp-rewind-files]')).toContainText('src/retry.ts');
  await dialog.locator('[data-acp-rewind-confirm]').click();
  await expect(dialog.locator('[data-acp-rewind-error] [data-acp-rewind-undo]')).toBeVisible();

  await page.evaluate(() => { (window as any).__acpTest.failFork = null; });
  await dialog.locator('[data-acp-rewind-confirm]').click();
  await expect(dialog).toBeHidden();

  const state = await acpTest(page);
  // The code went back once; the fork was asked twice (the refused one, then the retry).
  expect(state.reverts).toEqual([['a1', 'turn-1', null]]);
  expect(state.forks).toEqual([['a1', 'native-1', 'u1'], ['a1', 'native-1', 'u1']]);
  const undo = page.locator('[data-toast-action]', { hasText: '撤销代码回退' });
  await expect(undo).toHaveCount(1);
  await undo.click();
  await expect.poll(async () => (await acpTest(page)).undos).toEqual([['a1', 'undo-1']]);
});

for (const close of ['cancel', 'escape'] as const) {
  test(`closing the dialog (${close}) after a failed fork keeps the code undo in a toast`, async ({ page }) => {
    await installAcpMock(page, { conversations: [rewindSnapshot()], checkpoints: CHECKPOINTS, revertPreviews: PREVIEW, failFork: 'agent refused' });
    await openWorkbench(page);

    const dialog = await openRewind(page, 'u1');
    await expect(dialog.locator('[data-acp-rewind-files]')).toContainText('src/retry.ts');
    await dialog.locator('[data-acp-rewind-confirm]').click();
    await expect(dialog.locator('[data-acp-rewind-error] [data-acp-rewind-undo]')).toBeVisible();

    if (close === 'cancel') await dialog.getByRole('button', { name: '取消' }).click();
    else await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    const undo = page.locator('[data-toast-action]', { hasText: '撤销代码回退' });
    await expect(undo).toBeVisible();
    expect((await acpTest(page)).undos).toEqual([]);
    await undo.click();
    await expect.poll(async () => (await acpTest(page)).undos).toEqual([['a1', 'undo-1']]);
  });
}

const NO_FORK = { ...FORK_AGENT, sessionCapabilities: { ...FORK_AGENT.sessionCapabilities, fork: false } };
const SSH = { kind: 'sshStdio', target: 'remote', name: null, host: 'box', scheme: null, secure: null, auth: 'none', generation: 1, phase: 'ready', error: null } as const;

/** Prompts where neither the code nor the conversation can go back have no entry. */
const NO_ENTRY_CASES = [
  {
    name: 'a non-Git folder whose agent cannot fork',
    conversation: rewindSnapshot({ agent: NO_FORK }),
    checkpoints: { available: false, reason: 'not_git_repo', items: [] },
    hidden: ['u1', 'u2'],
    shown: [] as string[],
  },
  {
    name: 'an SSH prompt the agent never named',
    conversation: rewindSnapshot({
      transport: SSH,
      timeline: [
        { kind: 'message', id: 'u1', role: 'user', text: '未确认的提问', truncated: false, turnId: 'turn-1', subagent: null, protocolBound: false },
        agentMessage('m1', '好的。', { turnId: 'turn-1' }),
        { kind: 'message', id: 'u2', role: 'user', text: '已确认的提问', truncated: false, turnId: 'turn-2', subagent: null, protocolBound: true },
        agentMessage('m2', '好的。', { turnId: 'turn-2' }),
      ],
    }),
    checkpoints: undefined,
    hidden: ['u1'],
    shown: ['u2'],
  },
  {
    name: 'a turn outside the checkpoint window whose agent cannot fork',
    conversation: rewindSnapshot({ agent: NO_FORK }),
    checkpoints: { ...CHECKPOINTS, items: [{ ...CHECKPOINTS.items[0], turnId: 'turn-2' }] },
    hidden: ['u1'],
    shown: ['u2'],
  },
];

for (const scenario of NO_ENTRY_CASES) {
  test(`no 回到此处 entry on ${scenario.name}`, async ({ page }) => {
    await installAcpMock(page, { conversations: [scenario.conversation], checkpoints: scenario.checkpoints as never });
    await openWorkbench(page);
    const prompt = (messageId: string) => page.locator(`[data-acp-body="a1"] [data-item-id="${messageId}"]`);
    await expect(prompt('u1')).toBeVisible();
    // A local conversation reads its checkpoints without the drawer being opened.
    if (scenario.conversation.transport?.target === 'local') {
      await expect.poll(async () => (await acpTest(page)).checkpointQueries).toContain('a1');
    }
    for (const id of scenario.shown) {
      await prompt(id).hover();
      await expect(prompt(id).locator('[data-acp-rewind]')).toBeEnabled();
    }
    for (const id of scenario.hidden) {
      await prompt(id).hover();
      await expect(prompt(id).locator('[data-acp-rewind]')).toHaveCount(0);
    }
    // Per R6 bookmarks are removed; other prompt actions (e.g. reuse/copy) stay on every prompt while rewind is gated.
    await expect(prompt('u1').locator('[data-acp-bookmark]')).toHaveCount(0);
    await expect(prompt('u1').locator('[data-acp-reuse]')).toHaveCount(1);
  });
}

test('without a checkpoint for the turn only the conversation can go back, with the reason shown', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [rewindSnapshot()],
    checkpoints: { ...CHECKPOINTS, items: [{ ...CHECKPOINTS.items[0], turnId: 'turn-2' }] },
  });
  await openWorkbench(page);

  const dialog = await openRewind(page, 'u1');
  await expect(dialog.locator('[data-acp-rewind-option="both"] input')).toBeDisabled();
  await expect(dialog.locator('[data-acp-rewind-option="code"] input')).toBeDisabled();
  await expect(dialog.locator('[data-acp-rewind-option="code"] [data-acp-rewind-reason="outside_window"]')).toContainText('只保留最近 40 轮');
  await expect(dialog.locator('[data-acp-rewind-option="conversation"] input')).toBeChecked();
  await expect(dialog.locator('[data-acp-rewind-files]')).toHaveCount(0);

  await dialog.locator('[data-acp-rewind-confirm]').click();
  await expect.poll(async () => (await acpTest(page)).forks).toEqual([['a1', 'native-1', 'u1']]);
  expect((await acpTest(page)).reverts).toEqual([]);
});

test('an SSH conversation offers only the conversation', async ({ page }) => {
  const ssh = rewindSnapshot({
    transport: { kind: 'sshStdio', target: 'remote', name: null, host: 'box', scheme: null, secure: null, auth: 'none', generation: 1, phase: 'ready', error: null },
  });
  await installAcpMock(page, { conversations: [ssh] });
  await openWorkbench(page);
  const dialog = await openRewind(page, 'u2');
  await expect(dialog.locator('[data-acp-rewind-option="code"] [data-acp-rewind-reason="remote"]')).toBeVisible();
  await expect(dialog.locator('[data-acp-rewind-option="both"] input')).toBeDisabled();
  await expect(dialog.locator('[data-acp-rewind-option="conversation"] input')).toBeChecked();
});

test('a local conversation whose agent cannot fork offers only the code', async ({ page }) => {
  const noFork = rewindSnapshot({ agent: { ...FORK_AGENT, sessionCapabilities: { ...FORK_AGENT.sessionCapabilities, fork: false } } });
  await installAcpMock(page, { conversations: [noFork], checkpoints: CHECKPOINTS, revertPreviews: PREVIEW });
  await openWorkbench(page);
  const dialog = await openRewind(page, 'u1');
  await expect(dialog.locator('[data-acp-rewind-option="conversation"] [data-acp-rewind-reason="no_fork"]')).toBeVisible();
  await expect(dialog.locator('[data-acp-rewind-option="both"] input')).toBeDisabled();
  await expect(dialog.locator('[data-acp-rewind-option="code"] input')).toBeChecked();
  await expect(dialog.locator('[data-acp-rewind-files]')).toContainText('src/retry.ts');

  await dialog.locator('[data-acp-rewind-confirm]').click();
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await acpTest(page)).reverts).toEqual([['a1', 'turn-1', null]]);
  expect((await acpTest(page)).forks).toEqual([]);
  await expect(page.locator('[data-toast-action]', { hasText: '撤销代码回退' })).toBeVisible();
});
