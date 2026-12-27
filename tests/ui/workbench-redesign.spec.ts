import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';

function tasks() {
  return [
    snapshot({ id: 'a1', timeline: [agentMessage('m1', 'Auth boundary review\ntoken=hidden_test_value')] }),
    snapshot({ id: 'a2', timeline: [agentMessage('m2', 'Pagination results')] }),
  ];
}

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

// The line at the top speaks for every session of this host; the bell beside it for all hosts.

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
