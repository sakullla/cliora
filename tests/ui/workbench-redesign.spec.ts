import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';
import { installPlatformFixture, openWorkbench as openTerminalWorkbench } from './workbenchMock';

function tasks() {
  return [
    snapshot({ id: 'a1', timeline: [agentMessage('m1', 'Auth boundary review\ntoken=hidden_test_value')] }),
    snapshot({ id: 'a2', timeline: [agentMessage('m2', 'Pagination results')] }),
  ];
}

test('starter templates only populate an empty editable launcher, even on narrow displays', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 670 });
  await installAcpMock(page, { conversations: [] });
  await openWorkbench(page);
  const input = page.locator('[data-launcher-input]');
  const buttons = page.locator('[data-launch-starter]');
  await expect(buttons).toHaveCount(4);
  await page.locator('[data-launch-starter=Refactor]').click();
  await expect(input).toHaveValue(/简化实现/);
  await expect(input).toBeFocused();
  await expect(buttons).toHaveCount(0);
  await expect(page.locator('[data-launcher-submit]')).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await page.evaluate(() => (window as any).__acpTest.launches)).toEqual([]);
});

test('project choices are explicit, reversible and never authorize YOLO', async ({ page }) => {
  await installPlatformFixture(page);
  await page.addInitScript(() => {
    (window as any).__projects = [{ id: 'p1', name: 'Project X', path: 'C:/repos/project', available: true,
      preferredTool: 'codex', lastOpened: 1, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {} }];
  });
  await openTerminalWorkbench(page);
  await page.getByRole('button', { name: '新建会话', exact: true }).click();
  await page.getByRole('button', { name: '工作目录 / 项目' }).click();
  await page.getByRole('option', { name: /Project X/ }).click();
  const choice = page.locator('[data-project-choice]');
  await choice.click();
  await expect(choice).toHaveAttribute('aria-pressed', 'true');
  const saved = () => page.evaluate(() => localStorage.getItem('cliora.launch.choice.v1.' + JSON.stringify(['local', 'project:p1'])));
  expect(JSON.parse((await saved())!)).toEqual({ tool: 'codex', interaction: expect.stringMatching(/^(acp|terminal)$/) });
  await choice.click();
  await expect(choice).toHaveAttribute('aria-pressed', 'false');
  expect(await saved()).toBeNull();
});

test('task center finds message text, favorites a task and archives/restores multiple sessions', async ({ page }) => {
  await installAcpMock(page, { conversations: tasks() });
  await openWorkbench(page);
  await page.locator('[data-open-task-center]').click();
  const center = page.locator('[data-task-center]');
  const search = center.getByRole('searchbox');
  await search.fill('PAGINATION');
  await expect(center.locator('[data-task-row]')).toHaveCount(1);
  await center.locator('[data-task-row=a2]').getByRole('button', { name: /^收藏/ }).click();
  await search.fill('');
  await center.locator('[data-task-tab=star]').click();
  await expect(center.locator('[data-task-row=a2]')).toBeVisible();
  await center.locator('[data-task-tab=all]').click();
  for (const id of ['a1', 'a2']) await center.locator('[data-task-row=' + id + '] input').check();
  await center.getByRole('button', { name: /归档所选/ }).click();
  await expect(center.locator('[data-task-row]')).toHaveCount(0);
  await center.locator('[data-task-tab=archived]').click();
  for (const id of ['a1', 'a2']) await center.locator('[data-task-row=' + id + '] input').check();
  await center.getByRole('button', { name: /恢复所选/ }).click();
  await center.locator('[data-task-tab=all]').click();
  await expect(center.locator('[data-task-row]')).toHaveCount(2);
});

test('task center project selection and keyboard search reveal the matching reply', async ({ page }) => {
  const entries = tasks();
  entries[1].directory = 'C:/work/second-project';
  await installAcpMock(page, { conversations: entries });
  await openWorkbench(page);
  await page.locator('[data-open-task-center]').click();
  const center = page.locator('[data-task-center]');
  await center.getByRole('button', { name: '所有项目' }).click();
  await page.getByRole('option', { name: /second-project/ }).click();
  await expect(center.locator('[data-task-row]')).toHaveCount(1);
  const search = center.getByRole('searchbox');
  await search.fill('pagination');
  await expect(center.locator('[data-task-row=a2] button').first()).toBeEnabled();
  await search.press('Enter');
  await expect(page.locator('[data-pane-session=a2] [data-find-hit=active]')).toContainText('Pagination');
});

test('handoff previews only selected sanitized items and creates an unsent draft in a new conversation', async ({ page }) => {
  await installAcpMock(page, { conversations: tasks() });
  await openWorkbench(page);
  await page.locator('[data-open-task-center]').click();
  await page.locator('[data-task-row=a1]').getByRole('button', { name: '交接' }).click();
  const dialog = page.locator('[data-task-handoff]');
  const next = dialog.getByRole('button', { name: '选择目标工具与主机' });
  await expect(next).toBeDisabled();
  await dialog.getByRole('checkbox', { name: /Auth boundary/ }).check();
  const text = 'Auth boundary review\n[…]';
  await expect(dialog.locator('textarea')).toHaveValue(text);
  await next.click();
  await expect(page.locator('[data-launcher-input]')).toHaveValue(text);
  await expect(page.locator('[data-launcher-compare-toggle]')).toHaveCount(0);
  await expect(page.locator('[data-launcher-interaction]')).toHaveCount(0);
  await page.locator('[data-launcher-submit]').click();
  await expect(page.locator('[data-acp-input-wrap] textarea:visible')).toHaveValue(text);
  const { launches, prompts } = await page.evaluate(() => (window as any).__acpTest);
  expect(launches).toHaveLength(1);
  expect(launches[0].initialPrompt ?? null).toBeNull();
  expect(launches[0].mode).toBe('normal');
  expect(prompts).toEqual([]);
});

test('closing then reopening during handoff preflight cancels the old launch without sending its text', async ({ page }) => {
  await installAcpMock(page, { conversations: tasks() });
  await page.addInitScript(() => {
    const api = (window as any).__TAURI_INTERNALS__;
    const invoke = api.invoke.bind(api);
    api.invoke = async (name: string, args: object) => {
      if (name === 'get_launch_settings') return { ...await invoke(name, args), selected: 'windows_terminal' };
      if (name === 'set_preferred_terminal') {
        await new Promise(resolve => { (window as any).__finishPreflight = resolve; });
      }
      return invoke(name, args);
    };
  });
  await openWorkbench(page);
  await page.locator('[data-open-task-center]').click();
  await page.locator('[data-task-row=a1]').getByRole('button', { name: '交接' }).click();
  const dialog = page.locator('[data-task-handoff]');
  await dialog.getByRole('checkbox', { name: /Auth boundary/ }).check();
  await dialog.getByRole('button', { name: '选择目标工具与主机' }).click();
  await page.locator('[data-launcher-submit]').click();
  await page.waitForFunction(() => !!(window as any).__finishPreflight);
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-workbench-launcher]')).toHaveCount(0);
  await page.getByRole('button', { name: '新建会话', exact: true }).click();
  await page.locator('[data-launcher-input]').fill('New unrelated draft');
  await page.evaluate(() => (window as any).__finishPreflight());
  await expect(page.locator('[data-launcher-submit]')).toBeEnabled();
  await expect(page.locator('[data-launcher-input]')).toHaveValue('New unrelated draft');
  expect(await page.evaluate(() => (window as any).__acpTest.launches)).toEqual([]);
});

test('recent projects use host-specific saved choices and recover missing tools without launching', async ({ page }) => {
  await installAcpMock(page, { conversations: [] });
  await page.addInitScript(() => {
    const api = (window as any).__TAURI_INTERNALS__;
    const invoke = api.invoke.bind(api);
    api.invoke = async (name: string, args: object) => {
      if (name === 'list_projects') return ['p1', 'p2'].map(id => ({
        id, name: 'Project ' + id, path: 'C:/repos/' + id, available: true, preferredTool: 'codex', lastOpened: 1,
      }));
      if (name === 'get_launch_settings') return { ...await invoke(name, args), interaction: 'terminal' };
      if (name === 'list_cli_adapters') {
        const list = await invoke(name, args);
        list.registered.push({ ...list.registered[0], id: 'secondary', name: 'Secondary' });
        list.managedIds.push('secondary');
        return list;
      }
      return invoke(name, args);
    };
    for (const [host, project, tool] of [['local', 'p1', 'secondary'], ['ssh', 'p1', 'missing'], ['local', 'p2', 'missing']]) {
      localStorage.setItem('cliora.launch.choice.v1.' + JSON.stringify([host, 'project:' + project]), JSON.stringify({ tool, interaction: 'acp' }));
    }
  });
  await openWorkbench(page);
  const row = page.locator('[data-launcher-quick-project=p1]');
  await expect(row).toContainText('Secondary · 对话');
  await page.locator('[data-launcher-input]').fill('Untouched draft');
  await page.locator('[data-launcher-quick-project=p2]').click();
  await expect(page.locator('[data-choice-unavailable]')).toBeVisible();
  await expect(page.locator('[data-launcher-input]')).toHaveValue('Untouched draft');
  expect(await page.evaluate(() => (window as any).__acpTest.launches)).toEqual([]);
  await page.locator('[data-project-choice]').click();
  await expect(page.locator('[data-choice-unavailable]')).toHaveCount(0);
  await page.locator('[data-launcher-input]').clear();
  await row.click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.launches[0])).toMatchObject({
    projectId: 'p1', toolId: 'secondary', interaction: 'acp',
  });
});

test('@ history requires explicit item selection, limits scope and preserves the editable draft', async ({ page }) => {
  const entries = [...tasks(), snapshot({ id: 'a3', directory: 'C:/other', timeline: [agentMessage('m3', 'Outside scope')] })];
  await installAcpMock(page, { conversations: entries });
  await openWorkbench(page);
  const input = page.locator('[data-acp-body=a1] [data-acp-input-wrap] textarea');
  await input.fill('Please check @');
  await page.locator('[data-mention-history]').click();
  const picker = page.locator('[data-reference-picker]');
  await expect(picker.getByRole('button')).toHaveCount(1);
  await picker.getByRole('button', { name: /a2/ }).click();
  const modal = page.locator('[data-task-handoff]');
  const insert = modal.getByRole('button', { name: '插入草稿' });
  await expect(insert).toBeDisabled();
  await modal.getByRole('checkbox', { name: 'Pagination results' }).check();
  await expect(modal.locator('textarea')).toHaveValue('Pagination results');
  await insert.click();
  await expect(input).toHaveValue('Please check Pagination results');
  await expect(input).toBeFocused();
  expect(await page.evaluate(() => (window as any).__acpTest.prompts)).toEqual([]);
});

test('returning to a background conversation shows only new results and offers an error jump', async ({ page }) => {
  const initial = tasks();
  await installAcpMock(page, { conversations: initial });
  await openWorkbench(page);
  await page.locator('[role=tab][data-session-id=a2]').click();
  await expect(page.locator('[data-acp-body=a2]')).toBeVisible();
  await page.evaluate((timeline) => (window as any).__acpSessionState('a1', { seq: 2, timeline }),
    [...initial[0].timeline, agentMessage('m3', 'Additional update'), toolItem('test', { status: 'failed', toolKind: 'execute' })]);
  await page.locator('[role=tab][data-session-id=a1]').click();
  const summary = page.locator('[data-activity-summary=away]');
  await expect(summary).toContainText('回复 1');
  await expect(summary.locator('[data-summary-error]')).toContainText('错误 1');
  await summary.locator('[data-summary-error]').click();
  await summary.getByRole('button', { name: '收起概览' }).click();
  await expect(summary).toHaveCount(0);
});

test('verification shows the real exit and source in the turn and Git panel, with no effect from drafting checks', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 740 });
  await installAcpMock(page, { conversations: [snapshot({ id: 'a1' })] });
  await page.addInitScript(() => {
    const api = (window as any).__TAURI_INTERNALS__;
    const invoke = api.invoke.bind(api);
    api.invoke = (name: string, args: object) => name === 'git_delivery_status'
      ? Promise.resolve({ available: true, branch: 'topic', stagedFiles: [], unstagedFiles: [],
        untrackedFiles: [], conflictedFiles: [], recentCommits: [], ahead: 0, behind: 0 })
      : invoke(name, args);
  });
  await openWorkbench(page);
  await expect(page.locator('[data-acp-body=a1]')).toBeVisible();
  const edit = toolItem('edit', { toolKind: 'edit', status: 'completed', content: [
    { type: 'diff', path: 'C:/work/a.ts', oldText: 'old', newText: 'new' },
  ] });
  const finish = (seq: number, ...checks: ReturnType<typeof toolItem>[]) => page.evaluate(({ seq, timeline }) => {
    (window as any).__acpSessionState('a1', { seq, timeline });
  }, { seq, timeline: [edit, ...checks, agentMessage('reply', 'Done'),
    { kind: 'turn', id: 'end-' + seq, reason: 'end_turn', turnId: 'turn-1' }] });
  const command = (title: string, text: string, id = 'check') => toolItem(id, {
    title, toolKind: 'execute', status: 'completed', content: [{ type: 'text', text, truncated: false }],
  });
  await finish(2, command('git status', 'Exit code: 0'));
  const summary = page.locator('[data-activity-summary=turn]');
  await expect(summary.locator('[data-verification=notRun]')).toContainText('验证未执行');
  await summary.getByRole('button', { name: '验证草稿' }).click();
  await expect(page.locator('[data-acp-input-wrap] textarea')).toHaveValue(/相关测试/);
  await expect(summary.locator('[data-verification=notRun]')).toBeVisible();
  expect(await page.evaluate(() => (window as any).__acpTest.prompts)).toEqual([]);
  await finish(3, command('npm test', 'Done'));
  await expect(summary.locator('[data-verification=unknown]')).toContainText('验证结果未知');
  await finish(4, command('npm test', 'Exit code: 7'));
  await summary.locator('[data-verification=failed] summary').click();
  const source = summary.locator('[data-check-source="tool:check"]');
  await expect(source).toContainText('npm test');
  await expect(source).toContainText('退出码 7');
  await source.click();
  await expect(page.locator('[data-item-id="tool:check"][data-located]')).toBeInViewport();
  await summary.getByRole('button', { name: 'Git', exact: true }).click();
  const panel = page.locator('[data-git-delivery-panel]');
  await panel.locator('[data-verification=failed] summary').click();
  await expect(panel.locator('[data-check-source]')).toContainText('退出码 7');
  await finish(5, command('npm test', 'Command exited with code 0.'));
  await expect(panel.locator('[data-verification=passed]')).toContainText('验证通过');
  await expect(summary.locator('[data-verification=passed]')).toContainText('验证通过');
  for (const width of [720, 900, 1360]) {
    await page.setViewportSize({ width, height: 740 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  }
  await panel.locator('[data-check-source]').click();
  await expect(page.locator('[data-item-id="tool:check"][data-located]')).toBeInViewport();

  // Turning off config output runs the compiler. An unrelated passing lint
  // must not hide its failure in either presentation of the same turn.
  const compile = 'tsc --showConfig false --noEmit';
  const failed = command(compile, 'Exit code: 2', 'compile');
  const lint = command('npm run lint', 'Exit code: 0', 'lint');
  await finish(6, failed, lint);
  for (const view of [panel, summary]) {
    await expect(view.locator('[data-verification=failed]')).toBeVisible();
    await expect(view.locator('[data-check-source="tool:compile"]')).toContainText('退出码 2');
    await expect(view.locator('[data-check-source="tool:lint"]')).toHaveAttribute('data-result', 'passed');
  }
  await finish(7, failed, lint, command(compile, 'Exit code: 0', 'retry'));
  await expect(panel.locator('[data-verification=passed]')).toBeVisible();
  await expect(summary.locator('[data-verification=passed]')).toBeVisible();
});

test('task usage keeps per-model details separate from a reported fee and missing counters', async ({ page }) => {
  const sessions = tasks();
  sessions[0].info = { ...sessions[0].info, usage: { used: 1024, size: 4096,
    cost: { amount: 0.91, currency: 'USD' },
    meta: { turnInputTokens: 180, turnOutputTokens: 24, modelUsage: [{ model: 'fixture-fast', totalTokens: 204 }] },
  } };
  await installAcpMock(page, { conversations: sessions });
  await openWorkbench(page);
  await page.locator('[data-open-task-center]').click();
  await page.getByText('任务用量与费用', { exact: true }).click();
  const panel = page.locator('[data-task-usage]');
  await expect(panel.locator('article')).toHaveCount(2);
  await panel.getByRole('searchbox').fill('fixture-fast');
  await expect(panel.locator('article')).toHaveCount(1);
  await expect(panel).toContainText('0.91 USD');
  await expect(panel).toContainText('180 / 24');
  await expect(panel).toContainText('204 tokens');
  await expect(panel).not.toContainText('1024 tokens');
});
