import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';
import { installPlatformFixture, installWorkbenchMock, openWorkbench as openTerminalWorkbench } from './workbenchMock';
import { expectReadable } from './text-fit';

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

test('SessionRail searches messages and folders, stars a session, and Find across sessions reveals the matching reply (R5)', async ({ page }) => {
  const entries = tasks();
  entries[1].directory = 'C:/work/second-project';
  await installAcpMock(page, { conversations: entries });
  await openWorkbench(page);
  await test.step('SessionRail removes duplicate TaskCenter button and integrates message search, favorites, status filters, and batch archive/restore (R5)', async () => {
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
  await test.step('SessionRail search finds sessions in another project and cross-session Find reveals the matching reply (R5)', async () => {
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

const APPROVAL = {
  requestId: 'ask-1', subject: 'make harvest', description: '', outcome: null,
  options: [{ optionId: 'yes', name: '允许', kind: 'allow_once' }, { optionId: 'no', name: '拒绝', kind: 'reject_once' }],
};
/** Twelve invented conversations in four invented folders, with every state among them. */
function mixedSessions() {
  const folders = ['C:/demo/orchard', 'C:/demo/lantern', 'C:/demo/harbor', 'C:/demo/meadow'];
  const states: Record<number, Record<string, unknown>> = {
    1: { state: 'running', foreground: { state: 'running', stopReason: null, insertion: { state: 'none', messageId: null, idempotencyKey: null } } },
    4: { state: 'waiting_permission', pending: ['ask-1'], timeline: [toolItem('c1', { title: 'make harvest', toolKind: 'execute', status: 'pending', permission: APPROVAL })] },
    7: { state: 'waiting_permission', pending: ['ask-1'], timeline: [toolItem('c1', { title: 'make harvest', toolKind: 'execute', status: 'pending', permission: APPROVAL })] },
    10: { state: 'closed', endReason: 'closed' },
    11: { state: 'failed', endReason: 'agent_exited' },
  };
  return Array.from({ length: 12 }, (_, index) => snapshot({
    id: `m${index}`, directory: folders[index % 4], timeline: [agentMessage(`t${index}`, `Reply ${index}`)],
    info: { title: `Prune orchard row ${index}`, updatedAt: null, usage: null }, ...states[index],
  } as never));
}

test('twelve mixed sessions tell their states apart once each beside a whole search hint, and the ones that wait can be found', async ({ page }) => {
  await installAcpMock(page, { conversations: mixedSessions() });
  await page.setViewportSize({ width: 1160, height: 780 });
  await openWorkbench(page);
  await test.step('the search hint is whole beside the inbox at the default width, in both languages', async () => {
    await expect(page.locator('[data-inbox-trigger]').first()).toBeVisible();
    const search = page.locator('[data-rail-search]');
    for (const hint of ['搜索', 'Search']) for (const density of ['compact', 'standard', 'relaxed']) {
      await page.evaluate((value) => { document.documentElement.dataset.density = value; }, density);
      const room = await search.evaluate((input: HTMLInputElement, text) => {
        const pen = document.createElement('canvas').getContext('2d')!;
        pen.font = getComputedStyle(input).font;
        return input.clientWidth - pen.measureText(text).width;
      }, hint);
      expect(room, `${hint} ${density}`).toBeGreaterThanOrEqual(0);
    }
    await expect(search).toHaveAttribute('placeholder', '搜索');
  });
  await test.step('twelve mixed sessions tell their states apart once each, and the ones that wait can be found', async () => {
    await page.evaluate(() => { document.documentElement.dataset.density = 'standard'; });
    const row = (index: number) => page.locator(`[data-drag-id="m${index}"]`);
    await expect(row(4)).toHaveAttribute('data-task', 'needsYou');
    await expect(row(1)).toHaveAttribute('data-task', 'working');

    // The CLI icon and at most one mark; rest and an end need none.
    const shape = (index: number) => row(index).locator('[data-task] [data-activity-icon] svg').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-shape')));
    expect(await Promise.all([4, 1, 0, 10, 11].map(shape))).toEqual([['bell'], ['live'], [], [], ['error']]);
    const icons = await page.locator('[data-drag-id] [role="tab"]').evaluateAll((tabs) => tabs.map((tab) => [...tab.querySelectorAll('svg, img')].filter((node) => (node as HTMLElement).checkVisibility() && !node.parentElement!.closest('svg')).length));
    expect(Math.max(...icons)).toBeLessThanOrEqual(2);
    // Words only where the mark cannot say it: which request waits, why it stopped.
    const words = (index: number) => row(index).locator('[class*="sessionMeta"]').innerText();
    expect((await words(4)).trim()).toBe('等你确认');
    expect((await words(11)).trim()).not.toBe('');
    for (const index of [0, 1, 10]) expect((await words(index)).trim()).toBe('');
    // Only what waits is worded in bold, so it is found without reading the rows.
    const filled = await page.locator('[data-drag-id]').evaluateAll((rows) => rows.filter((node) => {
      const mark = node.querySelector('[class*="sessionMark"]');
      return mark && [...mark.querySelectorAll('[class*="sessionState"]')].some((word) => Number(getComputedStyle(word).fontWeight) >= 600);
    }).map((node) => (node as HTMLElement).dataset.dragId));
    expect(filled.filter((id) => id !== 'm11').sort()).toEqual(['m4', 'm7']);
    await expect(row(4).getByRole('tab')).toHaveAccessibleName(/对话模式.*等待批准/);

    // The title is whole beside the state, and the folder its group names is not repeated.
    expect(await row(4).locator('strong').evaluate((node) => node.scrollHeight <= node.clientHeight + 1 && node.scrollWidth <= node.clientWidth)).toBe(true);
    await expect(row(4).locator('[class*="sessionPlace"]')).toHaveCount(0);

    // Counted at the top and on the group, and still there when the group is folded.
    const needs = page.locator('[data-rail-needs]');
    await expect(needs).toHaveText('需要处理 2');
    const group = page.locator('[data-group]').filter({ has: row(4) });
    await expect(group.locator('[data-group-needs]')).toHaveCount(0);
    await row(1).getByRole('tab').click();
    await group.locator('button[aria-expanded]').click();
    await expect(group.locator('[data-group-needs]')).toHaveAttribute('data-group-needs', '1');
    await expect(row(0)).toHaveCount(0);
    await expect(row(4)).toBeVisible();
    // Locating walks through them and comes round again.
    await needs.click();
    await expect(page.locator('[role="tab"][aria-selected="true"]')).toHaveAttribute('data-session-id', /^m[47]$/);
    const first = await page.locator('[role="tab"][aria-selected="true"]').getAttribute('data-session-id');
    await needs.click();
    await expect(page.locator('[role="tab"][aria-selected="true"]')).toHaveAttribute('data-session-id', first === 'm4' ? 'm7' : 'm4');
    await needs.click();
    await expect(page.locator('[role="tab"][aria-selected="true"]')).toHaveAttribute('data-session-id', first!);
  });
});

test('the narrow switcher starts on the current row and keeps keyboard navigation in view', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 480 });
  await installAcpMock(page, { conversations: mixedSessions() });
  await openWorkbench(page);
  const trigger = page.locator('[data-narrow-session-trigger]');
  const list = page.locator('[data-narrow-session-popover]');
  const current = list.getByRole('tab', { selected: true });
  await trigger.press('Enter');
  await expect(current).toBeFocused();
  await expect(trigger.locator('[data-activity-icon="bell"]')).toBeVisible();
  await page.keyboard.press('End');
  const last = list.getByRole('tab').last();
  await expect(last).toBeFocused();
  await expect(last).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Enter');
  await expect(list).toHaveCount(0);
  await trigger.click();
  await expect(last).toBeFocused();
  await expect(last).toBeInViewport({ ratio: 0.99 });
  await page.keyboard.press('ArrowUp');
  await expect(last).toHaveAttribute('aria-selected', 'false');
  await expect(current).toBeFocused();
  const search = list.getByRole('searchbox');
  await search.fill('Reply 2');
  await expect(list.getByRole('tab')).toHaveCount(1);
  await search.press('ArrowDown');
  await expect(list.getByRole('tab')).toBeFocused();
  await search.press('Escape');
  await expect(search).toHaveValue('');
  await expect(list).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test('a single chat keeps new session and search one step away without a redundant activity summary', async ({ page }) => {
  await installAcpMock(page, { conversations: [snapshot({ id: 'single', state: 'running', info: { title: 'Check trees' } })] });
  await page.setViewportSize({ width: 1160, height: 780 });
  await openWorkbench(page);
  const rail = page.getByRole('complementary', { name: '会话列表' });
  const start = rail.getByRole('button', { name: '新建会话', exact: true });
  await expect(start).toHaveText('新建会话');
  await expect(rail.locator('[data-rail-summary]')).not.toContainText('正在输出 1');
  await expect(rail.locator('[data-rail-search]')).toHaveCount(0);
  const toggle = rail.getByRole('button', { name: /搜索会话/ });
  await toggle.click();
  const search = rail.getByRole('searchbox');
  await expect(search).toBeFocused();
  await search.fill('missing');
  const chat = rail.locator('[data-session-id="single"]');
  await expect(chat).toHaveCount(0);
  await search.press('Escape');
  await expect(chat).toBeVisible();
  await expect(search).toBeFocused();
  await search.press('Escape');
  await expect(toggle).toBeFocused();
  await toggle.click();
  await expect(search).toBeFocused();
  await chat.click();
  await expect(start).toHaveText('新建会话');
  await toggle.click();
  await expect(search).toBeFocused();
  await start.click();
  await expect(page.locator('[data-launcher-input]')).toBeVisible();
});

test('a session that starts and stops waiting moves no row, and a finished one nobody has looked at points to the inbox', async ({ page }) => {
  await page.addInitScript(() => Object.assign(window, { __twoSessions: true }));
  await page.setViewportSize({ width: 1160, height: 780 });
  await openTerminalWorkbench(page);
  await test.step('a session that starts and stops waiting moves no row', async () => {
    const tops = () => page.locator('[data-drag-id]').evaluateAll((nodes) => nodes.map((node) => [(node as HTMLElement).dataset.dragId, Math.round(node.getBoundingClientRect().top)]));
    const output = (text: string) => page.evaluate((value) => (window as unknown as { __output: (text: string, id: string) => void }).__output(value, 's2'), text);
    const before = await tops();
    await expect(page.locator('[data-rail-needs]')).toHaveCount(0);
    await expect(page.locator('[data-rail-summary]')).toContainText('会话列表');
    await output('step\r\n');
    await expect(page.locator('[data-drag-id="s2"]')).toHaveAttribute('data-task', 'working');
    expect(await tops()).toEqual(before);
    await output('\u0007');
    await expect(page.locator('[data-rail-needs]')).toHaveText('需要处理 1');
    expect(await tops()).toEqual(before);
    await page.locator('[data-rail-needs]').click();
    await expect(page.locator('[data-rail-needs]')).toHaveCount(0);
    expect(await tops()).toEqual(before);
  });
  await test.step('a finished session nobody has looked at points to the inbox, and nothing is said only when both are empty', async () => {
    await page.locator('[role="tab"][data-session-id="s1"]').click();
    await expect(page.locator('[data-inbox-trigger]')).toHaveCount(0);
    await expect(needsLine(page)).toHaveCount(0);
    await expect(page.locator('[data-rail-summary]')).not.toContainText(NOTHING);
    await page.evaluate(() => (window as unknown as { __exit: (code: number, id: string) => void }).__exit(0, 's2'));
    await expect(page.locator('[data-inbox-count]').first()).toHaveAttribute('data-inbox-count', '1');
    await expect(needsLine(page)).toHaveText('全局待办 1');
    await needsLine(page).click();
    await page.locator('[data-global-inbox] [data-inbox-mark-all]').click();
    await expect(needsLine(page)).toHaveCount(0);
    await expect(page.locator('[data-rail-summary]')).not.toContainText(NOTHING);
  });
});

// The line at the top speaks for every session of this host; the bell beside it for all hosts.
const needsLine = (page: import('@playwright/test').Page) => page.locator('[data-rail-needs]');
const NOTHING = '没有需要处理的会话';

test('a search hides no waiting session from the count, and batch organizing archives and restores the chosen ones', async ({ page }) => {
  await installAcpMock(page, { conversations: mixedSessions() });
  await page.setViewportSize({ width: 1160, height: 780 });
  await openWorkbench(page);
  await test.step('a search that matches other sessions hides no waiting session from the count, and locating clears it', async () => {
    const search = page.locator('aside input[type="search"]').first();
    const tab = (id: string) => page.locator(`[role="tab"][data-session-id="${id}"]`);
    await expect(needsLine(page)).toHaveText('需要处理 2');
    await expect(page.locator('[data-rail-summary]')).toContainText('正在输出 1');
    await search.fill('orchard row 9');
    await expect(tab('m9')).toBeVisible();
    await expect(tab('m4')).toHaveCount(0);
    await expect(needsLine(page)).toHaveText('需要处理 2');
    await expect(page.locator('[data-rail-summary]')).toContainText('正在输出 1');
    // Same number as the bell, so both say what they count.
    await expect(page.locator('[data-inbox-count]').first()).toHaveAttribute('data-inbox-count', '2');
    await expect(needsLine(page)).toHaveAccessibleName(/此主机需要处理 2 /);
    await expect(needsLine(page)).toHaveAttribute('title', /此主机.*不受搜索/);
    await expect(page.locator('[data-inbox-trigger]').first()).toHaveAccessibleName(/所有主机.*2 项/);
    await expect(page.locator('[data-inbox-trigger]').first()).toHaveAttribute('title', /已完成未看.*待审阅/);

    await needsLine(page).click();
    await expect(search).toHaveValue('');
    const open = page.locator('[role="tab"][aria-selected="true"]');
    await expect(open).toHaveAttribute('data-session-id', /^m[47]$/);
    await expect(open).toBeInViewport({ ratio: 1 });
    const id = await open.getAttribute('data-session-id');
    // An open request never takes the keyboard, so it stays on the row that was found.
    await expect(open).toBeFocused();

    // A search that already shows the next one stays.
    const other = id === 'm4' ? 'm7' : 'm4';
    await search.fill(`orchard row ${other.slice(1)}`);
    await expect(tab(other)).toBeVisible();
    await needsLine(page).click();
    await expect(tab(other)).toHaveAttribute('aria-selected', 'true');
    await expect(search).toHaveValue(`orchard row ${other.slice(1)}`);
  });
  await test.step('the list menu opens batch organizing, which archives and restores the chosen sessions', async () => {
    await page.locator('aside input[type="search"]').first().fill('');
    await expect(page.locator('[data-rail-select]')).toHaveCount(0);
    await page.getByRole('button', { name: '列表选项', exact: true }).focus();
    await page.keyboard.press('Enter');
    await page.getByRole('menuitem', { name: '批量整理', exact: true }).click();
    for (const id of ['m0', 'm3']) await page.locator(`[data-rail-select="${id}"]`).check();
    await page.locator('[data-rail-batch-archive]').click();
    await expect(page.locator('[data-group="archived"] [data-group-toggle="archived"]')).toContainText('2');
    await expect(page.locator('[role="tab"][data-session-id="m3"]')).toHaveCount(0);
    await page.locator('[data-group-toggle="archived"]').click();
    await page.locator('[data-rail-select="m3"]').check();
    await page.locator('[data-rail-batch-restore]').click();
    await expect(page.locator('[data-group="archived"] [data-group-toggle="archived"]')).toContainText('1');
    await page.getByRole('button', { name: '列表选项', exact: true }).click();
    await page.getByRole('menuitem', { name: '完成', exact: true }).click();
    await expect(page.locator('[data-rail-select]')).toHaveCount(0);
  });
});

test('a session waiting on another host is never reported as nothing to handle, and is one step away', async ({ page }) => {
  await installAcpMock(page, { remoteHost: true, conversations: [
    snapshot({ id: 'here', projectId: 'remote:folder', directory: '/srv/repo', info: { title: 'Prune remote row', updatedAt: null, usage: null }, timeline: [agentMessage('h1', 'Reply')] } as never),
    ...mixedSessions().filter((item) => item.id === 'm4'),
  ] });
  await page.setViewportSize({ width: 1160, height: 780 });
  await openWorkbench(page);
  await expect(page.locator('[role="tab"][data-session-id="here"]')).toBeVisible();
  await expect(page.locator('[role="tab"][data-session-id="m4"]')).toHaveCount(0);
  await expect(needsLine(page)).toHaveText('全局待办 1');
  await expect(needsLine(page)).toHaveAccessibleName('此主机需要处理 0 · 全局待办 1');
  await expect(needsLine(page).locator('[data-icon="check"]')).toHaveCount(0);
  await expect(page.getByText(NOTHING)).toHaveCount(0);
  await needsLine(page).click();
  const inbox = page.locator('[data-global-inbox]');
  await expect(inbox.locator('[data-inbox-item="m4"]')).toBeVisible();
  // The same button closes it again, and Escape gives the keyboard back to it.
  await needsLine(page).click();
  await expect(inbox).toHaveCount(0);
  await needsLine(page).click();
  await expect(inbox).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(inbox).toHaveCount(0);
  await expect(needsLine(page)).toBeFocused();
});

for (const locale of ['zh', 'en'] as const) {
  test(`the inbox count stays in the line of a narrow list while another session is writing (${locale})`, async ({ page }) => {
    await page.addInitScript((locale) => {
      localStorage.setItem('cliora:language', locale);
      Object.assign(window, { __moreSessions: Array.from({ length: 14 }, (_, index) => ({ id: `more-${index}`, toolId: 'codex', projectId: null, directory: `C:/work/row-${index}`, mode: 'normal', running: true, exitCode: null, startedAt: Date.now() - 30_000 })) });
    }, locale);
    await installWorkbenchMock(page);
    await page.addInitScript((locale) => {
      const app = window as any;
      const invoke = app.__TAURI_INTERNALS__.invoke;
      app.__TAURI_INTERNALS__.invoke = async (command: string, args: any) => {
        const value = await invoke(command, args);
        return command === 'get_bootstrap' ? { ...value, preferences: { ...value.preferences, language: locale } } : value;
      };
    }, locale);
    await page.setViewportSize({ width: 1160, height: 780 });
    await page.goto('/');
    await expect(page.locator('[data-session-id="more-13"]')).toBeAttached();
    // Twelve finished unseen: a two-digit count, and nothing on this host waits for an answer.
    await page.evaluate(() => { for (let index = 0; index < 12; index++) (window as any).__exit(0, `more-${index}`); });
    const count = page.locator('[data-rail-inbox-count]');
    await expect(count).toHaveText(locale === 'zh' ? '全局待办 12' : 'Inbox 12');
    await expect(needsLine(page)).toHaveAttribute('data-rail-needs', '0');
    await expect(needsLine(page)).toHaveAccessibleName(locale === 'zh' ? '此主机需要处理 0 · 全局待办 12' : '0 to handle here · Inbox 12');
    const summary = page.locator('[data-rail-summary]');
    // Keeps the last one writing while the line is measured.
    await page.evaluate(() => { const write = () => (window as any).__output('step\r\n', 'more-13'); write(); (window as any).__writing = setInterval(write, 300); });
    await expect(summary).toContainText(locale === 'zh' ? '正在输出 1' : '1 working');
    for (const density of ['compact', 'standard', 'relaxed']) for (const width of [216, 248, 288]) {
      await page.evaluate(([density, width]) => new Promise((resolve) => {
        document.documentElement.dataset.density = density as string;
        document.querySelector<HTMLElement>('.shell')!.style.setProperty('--rail-w', `${width}px`);
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      }), [density, width]);
      const where = `${density} ${width}`;
      const line = await summary.evaluate((node) => {
        const outer = node.getBoundingClientRect();
        const within = (el: Element) => { const box = el.getBoundingClientRect(); const button = node.querySelector('button')!.getBoundingClientRect(); return box.width > 0 && box.left >= button.left && box.right <= button.right + .5 && box.top >= outer.top - 1 && box.bottom <= outer.bottom + 1; };
        return { width: Math.round(outer.width), count: within(node.querySelector('[data-rail-inbox-count]')!), overflow: node.scrollWidth - node.clientWidth };
      });
      expect(line.width, where).toBeLessThanOrEqual(width);
      expect(line, where).toMatchObject({ count: true, overflow: 0 });
      await expectReadable(summary, where);
    }
  });
}

test('a search keeps hidden sessions in the tray and badge, and their finished turn is notified once', async ({ page }) => {
  await installAcpMock(page, { conversations: mixedSessions() });
  await page.addInitScript(() => {
    const app = window as any;
    const invoke = app.__TAURI_INTERNALS__.invoke;
    app.__hub = [];
    app.__TAURI_INTERNALS__.invoke = async (command: string, args: any) => {
      if (command === 'sync_attention_snapshot' || command === 'notify_turn_completed') { app.__hub.push({ command, args: structuredClone(args) }); return null; }
      const value = await invoke(command, args);
      return command === 'get_bootstrap' ? { ...value, preferences: { ...value.preferences, notifications: { ...value.preferences.notifications, enabled: true, completed: true } } } : value;
    };
  });
  await page.setViewportSize({ width: 1160, height: 780 });
  await openWorkbench(page);
  const waiting = () => page.evaluate(() => {
    const last = (window as any).__hub.filter((call: any) => call.command === 'sync_attention_snapshot').at(-1);
    return (last?.args.snapshot.sessions ?? []).filter((item: any) => item.reason).map((item: any) => [item.sessionId, item.sinceMs]).sort();
  });
  const finished = () => page.evaluate(() => (window as any).__hub.filter((call: any) => call.command === 'notify_turn_completed').map((call: any) => call.args.sessionId));
  await expect.poll(async () => (await waiting()).map(([id]: [string]) => id)).toEqual(expect.arrayContaining(['m4', 'm7']));
  const before = await waiting();

  const search = page.locator('aside input[type="search"]').first();
  await search.fill('orchard row 9');
  await expect(page.locator('[role="tab"][data-session-id="m1"]')).toHaveCount(0);
  // The turn of a hidden session ends; the sync it causes still carries the hidden requests.
  const synced = await page.evaluate(() => (window as any).__hub.length);
  await page.evaluate(() => (window as any).__acpSessionState('m1', { state: 'ready', foreground: { state: 'idle', stopReason: 'end_turn', insertion: { state: 'none', messageId: null, idempotencyKey: null } } }));
  await expect.poll(finished).toEqual(['m1']);
  await expect.poll(() => page.evaluate(() => (window as any).__hub.length)).toBeGreaterThan(synced);
  expect(await waiting()).toEqual(before);
  // A new start time would make the native side announce the same request again.
  await search.fill('');
  await expect(page.locator('[role="tab"][data-session-id="m1"]')).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  expect(await waiting()).toEqual(before);
  expect(await finished()).toEqual(['m1']);
});

test('an archived session that waits counts here as it does in the inbox', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('cliora:workbench-archived-sessions', JSON.stringify(['m4'])));
  await installAcpMock(page, { conversations: mixedSessions() });
  await page.setViewportSize({ width: 1160, height: 780 });
  await openWorkbench(page);
  await expect(page.locator('[data-group="archived"]')).toBeVisible();
  await expect(page.locator('[role="tab"][data-session-id="m4"]')).toHaveCount(0);
  await expect(page.locator('[data-inbox-count]').first()).toHaveAttribute('data-inbox-count', '2');
  await expect(needsLine(page)).toHaveText('需要处理 2');
  await expect(page.locator('[data-group="archived"] [data-group-needs]')).toHaveAttribute('data-group-needs', '1');
  await needsLine(page).click();
  await needsLine(page).click();
  await expect(page.locator('[role="tab"][data-session-id="m4"]')).toBeVisible();
});

test('an unseen failure stays filled in the folded list, and its exit code and unread state are spoken', async ({ page }) => {
  await page.addInitScript(() => Object.assign(window, { __twoSessions: true }));
  await page.setViewportSize({ width: 1160, height: 780 });
  await openTerminalWorkbench(page);
  const row = page.locator('[data-drag-id="s2"]');
  const tab = row.getByRole('tab');
  await page.evaluate(() => (window as unknown as { __exit: (code: number, id: string) => void }).__exit(7, 's2'));
  await expect(row).toHaveAttribute('data-task', 'error');
  await expect(tab).toHaveAccessibleName(/异常.*退出码 7.*有新输出/);
  await expect(tab).toHaveAttribute('title', /退出码 7/);

  const mark = () => row.evaluate((node) => {
    const icon = node.querySelector<HTMLElement>('[data-rail-icon]')!;
    const dot = icon.querySelector<HTMLElement>('[data-activity-icon]')!;
    const probe = document.body.appendChild(document.createElement('i'));
    probe.style.color = 'var(--danger)';
    const danger = getComputedStyle(probe).color;
    probe.remove();
    return { filled: getComputedStyle(dot).backgroundColor === danger, grey: getComputedStyle(icon).filter !== 'none' };
  });
  await page.getByRole('button', { name: '折叠侧栏', exact: true }).click();
  await expect(page.locator('aside[data-slim]')).toBeVisible();
  await expect.poll(mark).toEqual({ filled: true, grey: false });
  await expect(tab).toHaveAccessibleName(/退出码 7/);
  await tab.click();
  await page.locator('[role="tab"][data-session-id="s1"]').click();
  await expect(tab).toHaveAttribute('aria-selected', 'false');
  await expect.poll(mark).toEqual({ filled: false, grey: true });
  await expect(tab).toHaveAccessibleName(/退出码 7/);
  await expect(tab).not.toHaveAccessibleName(/有新输出/);
});

test('conversation and composer share one line in every density, with the list and the inspector beside them', async ({ page }) => {
  await installAcpMock(page, { conversations: mixedSessions() });
  await page.setViewportSize({ width: 1920, height: 1080 });
  await openWorkbench(page);
  await page.locator('[data-drag-id="m0"]').getByRole('tab').click();
  const box = async (selector: string) => (await page.locator(selector).filter({ visible: true }).first().boundingBox())!;
  const lefts = async () => {
    const [message, composer] = [await box('[data-acp-body="m0"] [data-item-id="t0"]'), await box('[data-acp-body="m0"] [data-acp-composer-card]')];
    return Math.abs(message.x - composer.x);
  };
  const use = async (density: string) => {
    await page.evaluate((value) => {
      localStorage.setItem('cliora:interface-density', value);
      window.dispatchEvent(new StorageEvent('storage', { key: 'cliora:interface-density', newValue: value }));
    }, density);
    await expect(page.locator('html')).toHaveAttribute('data-density', density);
  };
  const densities = ['compact', 'standard', 'relaxed'];
  for (const density of densities) {
    await use(density);
    await expect.poll(lefts, density).toBeLessThanOrEqual(2);
  }
  await page.locator('[data-tool="inspector"]').click();
  await expect(page.locator('[data-acp-inspector]')).toBeVisible();
  for (const density of densities) {
    await use(density);
    await expect.poll(lefts, density).toBeLessThanOrEqual(2);
    const list = await box('aside[aria-label="会话列表"]');
    const message = await box('[data-acp-body="m0"] [data-acp-composer-card]');
    const inspector = await box('[data-acp-inspector]');
    expect(list.x + list.width).toBeLessThanOrEqual(message.x);
    expect(message.x + message.width, density).toBeLessThanOrEqual(inspector.x);
    expect(message.width, density).toBeGreaterThan(700);
  }
  for (const width of [1160, 720]) {
    await page.setViewportSize({ width, height: 780 });
    for (const density of densities) {
      await use(density);
      await expect(page.locator('[data-acp-body="m0"] [data-acp-composer-card]'), density).toBeInViewport();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width} ${density}`).toBe(true);
    }
  }
});
