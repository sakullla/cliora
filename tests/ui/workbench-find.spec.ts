import type { Locator, Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot } from './acpMock';

const query = 'PreferencesAndUpdates';

async function openGridFind(page: Page, topology: '2v' | '4c' | '4g') {
  await page.setViewportSize({ width: topology === '4c' ? 1520 : 1360, height: topology === '4g' ? 480 : 620 });
  const conversations = Array.from({ length: 4 }, (_, index) => snapshot({
    id: 'chat-' + index,
    directory: 'C:/work/product/permissions-and-updates-' + index,
    info: { title: 'Review changes to session management ' + index, updatedAt: null, usage: null },
    timeline: [
      agentMessage('prompt', 'Review the startup flow.', { role: 'user', turnId: 'turn-1' }),
      ...Array.from({ length: 6 }, (_, n) => agentMessage('answer-' + n,
        'Confirm that the session update is handled in src/features/sessions/' + query + '.tsx on Windows and Linux. ' + n,
        { turnId: 'turn-1' })),
    ],
  }));
  await installAcpMock(page, { conversations });
  if (topology === '4c') {
    await page.addInitScript(() => { localStorage.setItem('cliora:language', 'en'); });
    await page.goto('/');
    await page.getByRole('navigation').getByRole('button', { name: 'Workbench', exact: true }).click();
    await page.evaluate(() => { document.documentElement.dataset.density = 'relaxed'; });
  } else await openWorkbench(page);
  await page.locator('[data-grid-picker-trigger]').click();
  await page.locator(`[data-grid-topology-option="${topology}"]`).click();
  await expect(page.locator('[data-grid-topology]')).toHaveAttribute('data-grid-topology', topology);
  const pane = page.locator('[data-pane-session]:visible').last();
  await pane.locator('[data-acp-input-wrap] textarea').click();
  await expect(pane).toHaveAttribute('data-focused', 'true');
  await page.keyboard.press('Control+Shift+F');
  const panel = page.locator('[role="search"][data-find-mode]');
  const input = panel.getByRole('searchbox');
  await expect(input).toBeFocused();
  await input.fill(query);
  await expect(panel).toContainText('1 / 6');
  return { pane, panel, input };
}

async function expectFindInside(pane: Locator, panel: Locator) {
  const area = (await pane.boundingBox())!;
  const box = (await panel.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(area.x);
  expect(box.y).toBeGreaterThanOrEqual(area.y + 30);
  expect(box.x + box.width).toBeLessThanOrEqual(area.x + area.width + 1);
  expect(box.y + box.height).toBeLessThanOrEqual(area.y + area.height + 1);
  expect((await panel.getByRole('searchbox').boundingBox())!.width).toBeGreaterThanOrEqual(128);
  expect(await panel.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  await expect(panel.locator('button[title*="Esc"]')).toBeInViewport({ ratio: 1 });
}

async function expectReadable(mark: Locator) {
  await expect(mark).toHaveAttribute('data-find-current', 'true');
  await expect.poll(() => mark.evaluate(node => Array.from(node.getClientRects()).every(rect =>
    node.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))
  ))).toBe(true);
}

for (const layout of ['2v', '4g', '4c'] as const) {
  test(`Find stays inside the focused ${layout} pane with space for the query and matching text`, async ({ page }) => {
    const { pane, panel, input } = await openGridFind(page, layout);
    await expectFindInside(pane, panel);
    await expectReadable(pane.locator('[data-item-id="answer-0"] mark').first());
    await input.press('Enter');
    await expect(panel).toContainText('2 / 6');
    await expectReadable(pane.locator('[data-item-id="answer-1"] mark').first());
    await input.press('Shift+Enter');
    await expect(panel).toContainText('1 / 6');
    await input.fill('nothing matching');
    await expect(panel).toContainText(/无匹配|No matches/);
    await expectFindInside(pane, panel);
    await panel.locator('[data-find-mode-btn="all"]').click();
    await expect(input).toBeFocused();
    await input.fill(query);
    const hits = panel.locator('[data-cross-hit]');
    await expect(hits).toHaveCount(24);
    await expectFindInside(pane, panel);
    const first = hits.first();
    await expect(first.locator('mark')).toHaveText(query);
    await expect(first.locator('mark')).toBeInViewport({ ratio: 1 });
    await input.press('ArrowDown');
    await expect(first).toBeFocused();
    await first.press('ArrowDown');
    await expect(hits.nth(1)).toBeFocused();
    await hits.nth(1).press('ArrowUp');
    await first.press('ArrowUp');
    await expect(input).toBeFocused();
    if (layout === '4g') {
      await first.click();
      await expect(panel).toHaveAttribute('data-find-mode', 'current');
      await expectReadable(pane.locator('[data-item-id="answer-0"] mark').first());
      await input.press('Escape');
    } else {
      await input.press('ArrowDown');
      await first.press('Escape');
    }
    await expect(panel).toHaveCount(0);
    await expect(pane.locator('[data-acp-input-wrap] textarea')).toBeFocused();
  });
}

test('returning from all conversations keeps the chosen match without leaving space for the results', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  const replies = Array.from({ length: 12 }, (_, index) => agentMessage('a' + index,
    'Please review the desktop settings under src/features/sessions/' + query + '.tsx for all platforms. ' + index));
  await installAcpMock(page, { conversations: [snapshot({ id: 'chat', timeline: replies })] });
  await openWorkbench(page);
  const pane = page.locator('[data-pane-session="chat"]');
  await pane.locator('[data-acp-input-wrap] textarea').click();
  await page.keyboard.press('Control+Shift+F');
  const panel = page.locator('[role="search"][data-find-mode]');
  await panel.locator('[data-find-mode-btn="all"]').click();
  await panel.getByRole('searchbox').fill(query);
  await panel.locator('[data-cross-hit]').nth(1).click();
  await expect(panel).toHaveAttribute('data-find-mode', 'all');
  const mark = pane.locator('[data-item-id="a1"] mark').first();
  await expectReadable(mark);
  await panel.locator('[data-find-mode-btn="current"]').click();
  await expect(panel).toContainText('2 / 12');
  await expectReadable(mark);
  await expect.poll(async () => {
    const first = (await pane.locator('[data-item-id="a0"]').boundingBox())!;
    const bar = (await panel.boundingBox())!;
    return first.y - (bar.y + bar.height);
  }).toBeLessThan(40);
});

test('Find reveals each occurrence in a long reply and its independently scrolling code', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 480 });
  const paragraphs = Array.from({ length: 30 }, (_, n) => 'Review change ' + n + ' before applying the new preferences.');
  const code = Array.from({ length: 85 }, (_, n) => n === 72 ? 'const value = ' + query : 'const item' + n + ' = ' + n);
  const reply = [query, ...paragraphs, '~~~js\n' + code.join('\n') + '\n~~~', ...paragraphs, query].join('\n\n');
  await installAcpMock(page, { conversations: [snapshot({ id: 'chat', timeline: [agentMessage('long', reply)] })] });
  await openWorkbench(page);
  const pane = page.locator('[data-pane-session="chat"]');
  await pane.locator('[data-acp-input-wrap] textarea').click();
  await page.keyboard.press('Control+Shift+F');
  const input = page.getByRole('search').getByRole('searchbox');
  await input.fill(query);
  const marks = pane.locator('[data-item-id="long"] mark');
  await expect(marks).toHaveCount(3);
  await expectReadable(marks.first());
  await input.press('Enter');
  await expectReadable(pane.locator('[data-acp-code] mark'));
  await input.press('Enter');
  await expectReadable(marks.last());
  await input.press('Enter');
  await expectReadable(marks.first());
  await expect(input).toBeFocused();
});
