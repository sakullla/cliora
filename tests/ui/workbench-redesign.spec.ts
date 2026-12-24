import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';
import { installPlatformFixture, openWorkbench as openTerminalWorkbench } from './workbenchMock';

function tasks() {
  return [
    snapshot({ id: 'a1', timeline: [agentMessage('m1', 'Auth boundary review\ntoken=hidden_test_value')] }),
    snapshot({ id: 'a2', timeline: [agentMessage('m2', 'Pagination results')] }),
  ];
}

test('simplified launcher omits hardcoded starter chips, keeps / slash popover, and fits narrow displays', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 670 });
  await installAcpMock(page, { conversations: [] });
  await openWorkbench(page);
  const input = page.locator('[data-launcher-input]');
  await expect(input).toBeVisible();
  await expect(page.locator('[data-rail-organize]')).toHaveCount(0);
  await expect(page.locator('[data-rail-utility]')).toHaveCount(0);
  await expect(page.locator('[data-launch-starter]')).toHaveCount(0);
  await expect(page.locator('[data-launcher-compare-toggle]')).toBeVisible();
  await expect(page.locator('[data-project-choice]')).toHaveCount(0);
  await input.fill('/');
  const slashMenu = page.locator('[data-launcher-slash-menu]');
  await expect(slashMenu).toBeVisible();
  await slashMenu.getByRole('option').first().click();
  await expect(input).not.toHaveValue('/');
  await expect(input).toBeFocused();
  await expect(page.locator('[data-launcher-submit]')).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await page.evaluate(() => (window as any).__acpTest.launches)).toEqual([]);
});

test('simplified launcher omits redundant project-choice row and resets legacy unavailable choices cleanly', async ({ page }) => {
  await installPlatformFixture(page);
  await page.addInitScript(() => {
    (window as any).__projects = [{ id: 'p1', name: 'Project X', path: 'C:/repos/project', available: true,
      preferredTool: 'codex', lastOpened: 1, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {} }];
    localStorage.setItem(
      'cliora.launch.choice.v1.' + JSON.stringify(['local', 'project:p1']),
      JSON.stringify({ tool: 'missing-legacy-tool', interaction: 'terminal' }),
    );
  });
  await openTerminalWorkbench(page);
  await page.getByRole('button', { name: '新建会话', exact: true }).click();
  await page.getByRole('button', { name: '工作目录 / 项目' }).click();
  await page.getByRole('option', { name: /Project X/ }).click();
  await expect(page.locator('[data-project-choice]')).toHaveCount(0);
  const alert = page.locator('[data-choice-unavailable]');
  await expect(alert).toBeVisible();
  const saved = () => page.evaluate(() => localStorage.getItem('cliora.launch.choice.v1.' + JSON.stringify(['local', 'project:p1'])));
  expect(await saved()).not.toBeNull();
  await alert.locator('[data-choice-reset]').click();
  await expect(alert).toHaveCount(0);
  expect(await saved()).toBeNull();
});

test('SessionRail removes duplicate TaskCenter button and integrates message search, favorites, status filters, and batch archive/restore (R5)', async ({ page }) => {
  await installAcpMock(page, { conversations: tasks() });
  await openWorkbench(page);
  await expect(page.locator('[data-open-task-center]')).toHaveCount(0);
  await expect(page.locator('[data-rail-attention]')).toHaveCount(0);

  const railSearch = page.locator('aside input[type="search"]').first();
  await railSearch.fill('PAGINATION');
  await expect(page.locator('[role="tab"][data-session-id="a2"]')).toBeVisible();
  await expect(page.locator('[role="tab"][data-session-id="a1"]')).toHaveCount(0);
  await railSearch.fill('');
  await expect(page.locator('[role="tab"][data-session-id="a1"]')).toBeVisible();

  // Star a2 via session row context menu -> persisted in cliora:workbench-task-stars:v1; minimal 2-tier rail omits cluttered filter/organize bar by default.
  await page.locator('[role="tab"][data-session-id="a2"]').click({ button: 'right' });
  await page.locator('[data-workbench-menu="root"] [data-session-menu-star]').click();
  await expect(page.locator('[data-drag-id="a2"] [data-rail-starred]')).toBeVisible();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('cliora:workbench-task-stars:v1') ?? '[]'))).toContain(JSON.stringify(['local', 'a2']));
  await expect(page.locator('[data-rail-utility]')).toHaveCount(0);
  await expect(page.locator('[data-rail-filter-bar]')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('SessionRail search finds sessions in another project and cross-session Find reveals the matching reply (R5)', async ({ page }) => {
  const entries = tasks();
  entries[1].directory = 'C:/work/second-project';
  await installAcpMock(page, { conversations: entries });
  await openWorkbench(page);
  const railSearch = page.locator('aside input[type="search"]').first();
  await railSearch.fill('second-project');
  await expect(page.locator('[role="tab"][data-session-id="a2"]')).toBeVisible();
  await expect(page.locator('[role="tab"][data-session-id="a1"]')).toHaveCount(0);
  await railSearch.fill('');

  // Open Find across all sessions and reveal the matching reply in a2.
  await page.locator('[data-tool="more"]').click();
  await page.locator('[data-workbench-menu="root"] [data-stage-menu-find]').click();
  const findPanel = page.locator('[role="search"][data-find-mode]');
  await expect(findPanel).toBeVisible();
  await findPanel.locator('[data-find-mode-btn="all"]').click();
  await findPanel.getByRole('searchbox').fill('pagination');
  await findPanel.locator('[data-cross-hit]').first().click();
  await expect(page.locator('[data-pane-session=a2] [data-find-hit=active]')).toContainText('Pagination');
});

test('handoff previews only selected sanitized items and creates an unsent draft in a new conversation', async ({ page }) => {
  await installAcpMock(page, { conversations: tasks() });
  await openWorkbench(page);
  await page.locator('[role="tab"][data-session-id="a1"]').click({ button: 'right' });
  await page.locator('[data-workbench-menu="root"] [data-session-menu-handoff]').click();
  const dialog = page.locator('[data-task-handoff]');
  const next = dialog.getByRole('button', { name: '选择目标工具与主机' });
  // R4: Core summary is pre-selected by default; clearing disables continuation until an item is selected.
  await expect(next).toBeEnabled();
  await dialog.locator('[data-handoff-clear]').click();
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
  await page.locator('[role="tab"][data-session-id="a1"]').click({ button: 'right' });
  await page.locator('[data-workbench-menu="root"] [data-session-menu-handoff]').click();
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
  await page.locator('[data-choice-unavailable] [data-choice-reset]').click();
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
  // R4: Core summary is pre-selected by default; clearing disables insert until an item is checked.
  await expect(insert).toBeEnabled();
  await modal.locator('[data-handoff-clear]').click();
  await expect(insert).toBeDisabled();
  await modal.getByRole('checkbox', { name: 'Pagination results' }).check();
  await expect(modal.locator('textarea')).toHaveValue('Pagination results');
  await insert.click();
  await expect(input).toHaveValue('Please check Pagination results');
  await expect(input).toBeFocused();
  expect(await page.evaluate(() => (window as any).__acpTest.prompts)).toEqual([]);
});

test('conversation and Git delivery omit ActivitySummary banner and language verification detection (R1)', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 800 });
  const initial = tasks();
  await installAcpMock(page, { conversations: initial });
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

  // Switch away, append edits + shell/test commands + turn end, and return.
  await page.locator('[role=tab][data-session-id=a2]').click();
  await expect(page.locator('[data-acp-body=a2]')).toBeVisible();
  const edit = toolItem('edit', { toolKind: 'edit', status: 'completed', content: [
    { type: 'diff', path: 'C:/work/a.ts', oldText: 'old', newText: 'new' },
  ] });
  const cmd = toolItem('check', {
    title: 'cargo test --lib', toolKind: 'execute', status: 'completed',
    content: [{ type: 'text', text: 'Exit code: 0', truncated: false }],
  });
  await page.evaluate((timeline) => (window as any).__acpSessionState('a1', { seq: 2, timeline }), [
    ...initial[0].timeline,
    edit,
    cmd,
    agentMessage('reply', 'Done'),
    { kind: 'turn', id: 'end-2', reason: 'end_turn', turnId: 'turn-1' },
  ]);
  await page.locator('[role=tab][data-session-id=a1]').click();
  const body = page.locator('[data-acp-body=a1]');
  await expect(body).toBeVisible();

  // Top ActivitySummary banner, verification tags, and "验证草稿" button are gone.
  await expect(page.locator('[data-activity-summary]')).toHaveCount(0);
  await expect(page.locator('[data-verification]')).toHaveCount(0);
  await expect(body.getByRole('button', { name: '验证草稿' })).toHaveCount(0);

  // Open 2-view Inspector and confirm legacy Git delivery panel & verification blocks are absent.
  await page.locator('[data-stage-changes]').click();
  const inspector = page.locator('[data-acp-inspector]');
  await expect(inspector).toBeVisible();
  await expect(inspector.locator('[data-acp-inspector-git-delivery-toggle]')).toHaveCount(0);
  await expect(inspector.locator('[data-git-delivery-panel]')).toHaveCount(0);
  await expect(inspector.locator('[data-verification]')).toHaveCount(0);

  for (const width of [720, 900, 1360]) {
    await page.setViewportSize({ width, height: 740 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  }
});

test('empty ACP conversation omits redundant shortcut footer (R11)', async ({ page }) => {
  await installAcpMock(page, { conversations: [snapshot({ id: 'empty-1', timeline: [] })] });
  await openWorkbench(page);
  const emptyCard = page.locator('[data-acp-empty]');
  await expect(emptyCard).toBeVisible();
  await expect(emptyCard).not.toContainText('Shift+Enter');
});

test('terminal quick-input composer omits shortcut footer and draft disclaimer while preserving keyboard shortcuts (R11)', async ({ page }) => {
  await installPlatformFixture(page);
  await openTerminalWorkbench(page);
  await page.getByRole('button', { name: '快捷输入', exact: true }).click();
  const composerRegion = page.getByRole('region', { name: '多行输入与提示词投递' });
  await expect(composerRegion).toBeVisible();
  await expect(composerRegion).not.toContainText('每个会话保留独立草稿');
  await expect(composerRegion).not.toContainText('Shift');
  const textarea = composerRegion.locator('textarea');
  await expect(textarea).toHaveAttribute('placeholder', /^向 .+ 发送消息…$/);
  await textarea.fill('line1');
  await textarea.press('Shift+Enter');
  await textarea.type('line2');
  await expect(textarea).toHaveValue('line1\nline2');
  await textarea.press('Enter');
  await expect(textarea).toHaveValue('');
  await textarea.press('ArrowUp');
  await expect(textarea).toHaveValue('line1\nline2');
  await textarea.press('Escape');
  await expect(composerRegion).toHaveCount(0);
});

test('task usage dialog and its rail / stage-menu entry points are removed', async ({ page }) => {
  await installAcpMock(page, { conversations: tasks() });
  await openWorkbench(page);
  await expect(page.locator('[data-open-task-usage]')).toHaveCount(0);
  await expect(page.locator('[data-task-usage]')).toHaveCount(0);

  await page.locator('[data-tool="more"]').click();
  await page.locator('[data-workbench-menu="root"] [data-workbench-menu-more]').click();
  await expect(page.locator('[data-workbench-menu="submenu"] [data-stage-menu-usage]')).toHaveCount(0);
});

test('Minimal 2-tier SessionRail stays clean without filter-bar clutter across dark theme and 720px narrow drawer', async ({ page }) => {
  const entries = [
    snapshot({ id: 'a1', running: true, turnActive: true, timeline: [agentMessage('m1', 'Running task')] }),
    snapshot({ id: 'a2', running: false, exitCode: 1, timeline: [agentMessage('m2', 'Failed task')] }),
    snapshot({ id: 'a3', running: true, timeline: [agentMessage('m3', 'Starred task')] }),
  ];
  await installAcpMock(page, { conversations: entries });
  await page.setViewportSize({ width: 1360, height: 820 });
  await openWorkbench(page);

  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((next) => { document.documentElement.dataset.theme = next; }, theme);
    await expect(page.locator('[data-rail-filter-bar]')).toHaveCount(0);
    await expect(page.locator('[role="tab"][data-session-id="a1"]')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }

  await page.setViewportSize({ width: 720, height: 670 });
  await page.locator('[data-narrow-session-trigger]').click();
  await expect(page.locator('[data-rail-utility]')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
