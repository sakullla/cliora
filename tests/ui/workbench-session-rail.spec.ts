import type { Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot } from './acpMock';
import { openGridPicker } from './stageMenu';

const conversation = (id: string, title: string, folder: string, text = '') => snapshot({
  id, directory: `C:/sample/${folder}`,
  info: { title, updatedAt: null, usage: null },
  timeline: text ? [agentMessage(`msg-${id}`, text)] : [],
});
const closed = (page: Page) => page.evaluate(() => (window as any).__acpTest.closes as string[]);
const tab = (page: Page, id: string) => page.locator(`[role="tab"][data-session-id="${id}"]`);
const menu = (page: Page) => page.locator('[data-rail-summary] button[aria-haspopup=menu]');

test('search combines folder, title and message, preserves IME input and hands focus back explicitly', async ({ page }) => {
  await installAcpMock(page, { conversations: [
    conversation('a', '修复登录页', 'one', 'Reduce latency'),
    conversation('b', '整理报告', 'two', 'Reduce latency'),
    conversation('c', '整理报告', 'two', 'Update docs'),
  ] });
  await openWorkbench(page);
  await tab(page, 'a').click();
  const query = page.locator('[data-rail-search]');
  await query.fill('tWo 整理 LaTeNcY');
  await expect(tab(page, 'b').locator('strong mark')).toHaveText('整理');
  await expect(page.locator('[data-rail-match-count]')).toHaveText(/1/);
  await query.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await expect(query).toBeFocused();
  await expect(page.locator('[data-acp-body=a]')).toBeVisible();
  await query.press('ArrowUp');
  await expect(tab(page, 'b')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(query).toBeFocused();
  await query.press('Enter');
  await expect(tab(page, 'b')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('[data-acp-body=b] [data-acp-input-wrap] textarea')).toBeFocused();
  await query.fill('missing-folder');
  await page.locator('aside').getByRole('button', { name: '显示全部会话', exact: true }).last().click();
  await expect(query).toBeFocused();
  await expect(page.locator('[data-drag-id]')).toHaveCount(3);
});

test('the list menu exposes filters, clearing a search preserves the filter and folding resets it', async ({ page }) => {
  await installAcpMock(page, { conversations: [
    conversation('a', '修复登录页', 'one'),
    conversation('b', '整理报告', 'two'),
  ] });
  await openWorkbench(page);
  await tab(page, 'b').click({ button: 'right' });
  await page.locator('[data-session-menu-star]').click();
  await menu(page).click();
  await page.locator('[data-rail-filter=star]').click();
  await expect(tab(page, 'a')).toHaveCount(0);
  await expect(tab(page, 'b')).toBeVisible();
  const query = page.locator('[data-rail-search]');
  await query.fill('no-match');
  await expect(page.locator('[data-drag-id]')).toHaveCount(0);
  await query.press('Escape');
  await expect(tab(page, 'b')).toBeVisible();
  await expect(tab(page, 'a')).toHaveCount(0);
  await query.press('Escape');
  await expect(tab(page, 'a')).toBeVisible();
  await menu(page).click();
  await page.locator('[data-rail-filter=star]').click();
  await page.keyboard.press('ControlOrMeta+Shift+b');
  await expect(tab(page, 'a')).toBeVisible();
  await expect(query).toBeHidden();
});

test('batch archive only uses visible selections when a folder is collapsed', async ({ page }) => {
  await installAcpMock(page, { conversations: [
    conversation('a', '登录页', 'one'),
    conversation('b', '整理报告', 'two'),
    conversation('c', '发布文档', 'three'),
  ] });
  await openWorkbench(page);
  await tab(page, 'a').click();
  await menu(page).click();
  await page.locator('[data-rail-organize]').click();
  await page.locator('[data-rail-select=b]').check();
  await page.locator('[data-rail-select=c]').check();
  await page.locator('[data-group-kind]').filter({ has: tab(page, 'c') }).getByRole('button', { name: /three/ }).first().click();
  await expect(tab(page, 'c')).toHaveCount(0);
  await expect(page.locator('[data-rail-batch-archive]')).toContainText('(1)');
  await page.locator('[data-rail-batch-archive]').click();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('cliora:workbench-archived-sessions') ?? '[]'))).toEqual(['b']);
  expect(await closed(page)).toEqual([]);
});

test('cleaning a filtered ended group leaves hidden and pinned sessions alone', async ({ page }) => {
  const ended = (id: string, title: string) => snapshot({
    ...conversation(id, title, 'one'), state: 'closed', endReason: 'closed',
  });
  await installAcpMock(page, { conversations: [
    conversation('a', '登录页', 'one'), ended('b', '整理报告'), ended('c', '发布指南'), ended('d', '整理文档'),
  ] });
  await page.addInitScript(() => localStorage.setItem('cliora:workbench-rail-arrange', JSON.stringify({ pinned: ['d'], order: [] })));
  await openWorkbench(page);
  const query = page.locator('[data-rail-search]');
  await query.fill('整理');
  await expect(page.locator('[data-group=ended] [data-drag-id]')).toHaveCount(1);
  await page.locator('[data-group=ended]').getByRole('button', { name: '清理已结束', exact: true }).click();
  await expect.poll(() => closed(page)).toEqual(['b']);
  await query.fill('指南');
  await expect(tab(page, 'c')).toBeVisible();
  await query.fill('文档');
  await expect(tab(page, 'd')).toBeVisible();
});

test('an archived process needs its own confirmation and can be kept after cancelling cleanup', async ({ page }) => {
  await installAcpMock(page, { conversations: [
    conversation('a', '登录页', 'one'), conversation('b', '整理报告', 'two'), conversation('c', '发布文档', 'three'),
  ] });
  await page.addInitScript(() => localStorage.setItem('cliora:workbench-archived-sessions', JSON.stringify(['b', 'c'])));
  await openWorkbench(page);
  await page.locator('[data-rail-search]').fill('报告');
  await page.locator('[data-clear-archived]').click();
  await page.getByRole('button', { name: '开始清理' }).click();
  await expect(page.getByRole('button', { name: '结束进程' })).toBeVisible();
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await expect(tab(page, 'b')).toBeVisible();
  expect(await closed(page)).toEqual([]);
  await page.locator('[data-clear-archived]').click();
  await page.getByRole('button', { name: '开始清理' }).click();
  await page.getByRole('button', { name: '结束进程' }).click();
  await expect.poll(() => closed(page)).toEqual(['b']);
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('cliora:workbench-archived-sessions') ?? '[]'))).toEqual(['c']);
});

test('the split picker searches by project, adds an exact session, swaps and replaces without losing drafts', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 690 });
  await installAcpMock(page, { conversations: [
    conversation('a', '登录页', 'one'), conversation('b', '整理报告', 'two'),
    conversation('c', '整理报告', 'three'), conversation('d', '发布指南', 'four'),
  ] });
  await openWorkbench(page);
  const add = page.locator('[data-grid-add-pane]');
  const search = page.locator('[data-pane-picker] input');
  const draft = (id: string) => page.locator(`[data-acp-body="${id}"] [data-acp-input-wrap] textarea`);
  const pane = (id: string) => page.locator(`[data-pane-session="${id}"] [data-pane-index]`);
  await tab(page, 'a').click();
  await draft('a').fill('保留这份草稿');
  await openGridPicker(page);
  await add.click();
  await expect(search).toBeFocused();
  await expect(page.locator('[data-pane-choice=a]')).toHaveCount(0);
  await search.fill('报告 tHree');
  await expect(page.locator('[data-pane-choice]')).toHaveCount(1);
  await search.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await expect(search).toBeFocused();
  await search.press('Enter');
  await expect(pane('a')).toHaveText('1');
  await expect(pane('c')).toHaveText('2');
  await expect(draft('c')).toBeFocused();
  await expect(page.locator('[data-acp-body=a]')).toHaveCSS('opacity', '1');
  await openGridPicker(page);
  const replace = page.locator('[data-grid-replace=a]');
  await replace.click();
  await search.fill('no match');
  await expect(page.locator('[data-pane-choice]')).toHaveCount(0);
  await search.press('Escape');
  await expect(search).toHaveValue('');
  await search.press('Escape');
  await expect(replace).toBeFocused();
  await replace.press('Enter');
  await page.locator('[data-pane-choice=c]').click();
  await expect(pane('a')).toHaveText('2');
  await expect(pane('c')).toHaveText('1');
  await openGridPicker(page);
  await replace.click();
  await search.fill('指南');
  await search.press('ArrowDown');
  await expect(page.locator('[data-pane-choice=d]')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(pane('d')).toHaveText('2');
  await expect(draft('d')).toBeFocused();
  await expect(pane('c')).toHaveText('1');
  await tab(page, 'a').click();
  await expect(draft('a')).toHaveValue('保留这份草稿');
  expect(await closed(page)).toEqual([]);
});
