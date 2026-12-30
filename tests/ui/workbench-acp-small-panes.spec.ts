import type { Locator, Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';

const gridSize = { width: 1160, height: 480 };
const main = '[data-acp-body="a1"]';
const input = '[data-acp-input-wrap] textarea';
const draft = '原有草稿。\n'.repeat(14) + '保留结尾';
const files = ['doc.md', 'src.css', 'reference.md', 'schedule.txt', 'readme.md'];
const queueItems = (prefix = 'q') => Array.from({ length: 10 }, (_, index) => ({
  id: `${prefix}${index}`,
  text: `第 ${index + 1} 条消息`,
  attachments: index === 0 ? files.map(name => ({ type: 'file', path: `C:/work/${name}` })) : [],
  labels: index === 0 ? files.map(name => ({ kind: 'file', name })) : [],
}));

function running() {
  return snapshot({
    id: 'a1',
    state: 'running',
    plan: [
      { priority: 'high', content: '整理文件', status: 'completed' },
      { priority: 'medium', content: '核对布局', status: 'in_progress' },
      { priority: 'medium', content: '运行验证', status: 'pending' },
    ],
    timeline: [
      agentMessage('m1', '核对分屏下每个工具的实际操作位置。'),
      toolItem('build', { title: 'npm run build', status: 'in_progress', toolKind: 'execute' }),
    ],
    // The synthetic host accepts full queue entries, then exposes only their attachment labels.
    queue: { items: queueItems() as never, paused: false, error: '' },
  });
}

async function showGrid(page: Page, first = running()) {
  await page.setViewportSize(gridSize);
  await installAcpMock(page, {
    conversations: [first, ...['a2', 'a3', 'a4'].map(id => snapshot({ id, nativeSessionId: `session-${id}` }))],
  });
  await openWorkbench(page);
  await page.evaluate(() => { document.documentElement.dataset.density = 'relaxed'; });
  await page.locator('[data-grid-picker-trigger]').click();
  await page.locator('[data-grid-topology-option="4g"]').click();
  await expect(page.locator('[data-pane-head]')).toHaveCount(4);
  return page.locator(main);
}

async function reachable(control: Locator) {
  await expect(control).toBeVisible();
  await expect.poll(() => control.evaluate(element => {
    const pane = element.closest('[data-pane-session]')!.getBoundingClientRect();
    const rect = element.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    return rect.top >= pane.top - 1 && rect.bottom <= pane.bottom + 1 &&
      rect.left >= pane.left - 1 && rect.right <= pane.right + 1 && element.contains(hit);
  })).toBe(true);
}

test('a short pane keeps the plan, queue, reply and stop button reachable with a long draft and attachment', async ({ page }) => {
  const body = await showGrid(page);
  const textbox = body.locator(input);
  const stop = body.locator('[data-acp-primary] button[data-variant="stop"]');
  const queue = body.locator('[data-acp-queue-toggle]');
  await textbox.fill(draft);
  await expect(queue).toHaveAttribute('aria-haspopup', 'dialog');
  await reachable(stop);
  await reachable(queue);
  const plan = body.locator('[data-acp-plan-anchor] summary');
  await plan.click();
  await expect(page.locator('dialog[open] [data-acp-plan-sheet]')).toContainText('运行验证');
  await page.keyboard.press('Escape');
  await expect(plan).toBeFocused();

  await queue.click();
  const dialog = page.locator('dialog[open]');
  const editor = dialog.locator('[data-acp-queue-editor] textarea');
  await dialog.locator('[data-acp-queue-edit]').first().click();
  const revision = '编辑过的内容\n'.repeat(9) + '请用附件核对。';
  await editor.fill(revision);
  await dialog.locator('.guide-dialog-close').click();
  await expect(queue).toBeFocused();
  await queue.click();
  await expect(editor).toHaveValue(revision);
  await expect(editor).toBeFocused();
  await expect.poll(() => editor.evaluate(el => el.clientHeight)).toBeGreaterThan(54);
  await dialog.locator('[data-acp-queue-to-input]').click();
  await expect(textbox).toHaveValue(`${draft}\n${revision}`);
  await expect(textbox).toBeFocused();
  const tray = body.locator('[data-acp-context-bar]');
  await expect(tray).toContainText('doc.md');
  await expect(tray).toContainText('readme.md');
  await expect.poll(() => tray.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
  await tray.hover();
  await page.mouse.wheel(0, -1000);
  await expect.poll(() => tray.evaluate(el => el.scrollLeft)).toBe(0);
  await page.mouse.wheel(0, 150);
  await expect.poll(() => tray.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
  await expect(queue).toContainText('9');
  await reachable(textbox);
  await reachable(stop);
  await expect.poll(() => body.getByRole('log').evaluate(el => el.clientHeight)).toBeGreaterThanOrEqual(24);
  expect(await page.evaluate(() => (window as any).__acpTest.prompts)).toHaveLength(0);
});

test('a changed queue invalidates the previous clear request, even with the same count', async ({ page }) => {
  const body = await showGrid(page);
  await body.locator('[data-acp-queue-toggle]').click();
  const clear = body.locator('[data-acp-queue-clear]');
  await clear.click();
  await expect(clear).toHaveAttribute('data-confirming', '');
  await page.evaluate(items => (window as any).__acpSessionState('a1', { queue: { items, paused: false, error: '' } }), queueItems('next'));
  await expect(clear).not.toHaveAttribute('data-confirming');
  await clear.click();
  await expect(clear).toHaveAttribute('data-confirming', '');
  await expect(body.locator('[data-acp-queue-item]')).toHaveCount(10);
  await page.keyboard.press('Escape');
  await expect(body.locator('[data-acp-queue-toggle]')).toContainText('10');
});

test('enlarging by button or double click is temporary and preserves pane order, drafts and directional navigation', async ({ page }) => {
  const body = await showGrid(page);
  const canvas = page.locator('[data-grid-topology]');
  const visible = page.locator('[data-pane-session]:visible');
  const storage = () => page.evaluate(() => (window as any).__workbenchGridLayout);
  await expect.poll(storage).toMatchObject({ topology: '4g' });
  const initial = await storage();
  const ids = initial.panes as string[];
  const slot = page.locator(`[data-pane-session="${ids[1]}"]`);
  const positions = () => visible.evaluateAll(elements => elements.map(el => {
    const node = el as HTMLElement;
    return [node.dataset.paneSession, node.style.gridColumn, node.style.gridRow];
  }));
  const before = await positions();
  await body.locator(input).fill('原始窗格');
  await slot.locator(input).fill('旁边窗格');
  await slot.locator('[data-pane-head]').hover();
  await slot.locator('[data-pane-enlarge]').click();
  await expect(canvas).toHaveAttribute('data-grid-enlarged', ids[1]);
  await expect(visible).toHaveCount(1);
  await expect(slot.locator(input)).toHaveValue('旁边窗格');
  await page.locator('[data-restore-panes]').click();
  await expect(canvas).toHaveAttribute('data-grid-topology', '4g');
  await expect(slot).toHaveAttribute('data-focused', 'true');
  await expect.poll(positions).toEqual(before);
  await expect(body.locator(input)).toHaveValue('原始窗格');

  await slot.locator('[data-pane-head] strong').dblclick();
  await expect(canvas).toHaveAttribute('data-grid-enlarged', ids[1]);
  await page.keyboard.press('Control+Alt+ArrowLeft');
  await expect(canvas).toHaveAttribute('data-grid-topology', '4g');
  await expect(page.locator(`[data-pane-session="${ids[0]}"]`)).toHaveAttribute('data-focused', 'true');
  await slot.locator('[data-pane-head] strong').dblclick();
  await page.keyboard.press('Control+Shift+d');
  await expect.poll(positions).toEqual(before);
  await slot.locator('[data-pane-head] strong').dblclick();
  await page.setViewportSize({ width: 720, height: 480 });
  await expect(canvas).toHaveAttribute('data-grid-collapsed', 'true');
  await expect(page.locator('[data-restore-panes]')).toHaveCount(0);
  await page.setViewportSize(gridSize);
  await expect.poll(positions).toEqual(before);
  expect(await storage()).toEqual(initial);
});

test('a short permission pane keeps both decisions available while its long explanation scrolls', async ({ page }) => {
  const permission = {
    requestId: 'check-1', subject: 'git status --short', description: '查看本地文件的改动。'.repeat(60),
    options: [
      { optionId: 'once', name: '允许一次', kind: 'allow_once' },
      { optionId: 'reject', name: '拒绝', kind: 'reject_once' },
    ],
    outcome: null,
  };
  const body = await showGrid(page, snapshot({
    id: 'a1', state: 'waiting_permission', pending: ['check-1'],
    timeline: [toolItem('check', { title: '查看状态', toolKind: 'execute', status: 'pending', permission })],
  }));
  const ask = body.locator('[data-acp-ask-dock="expanded"]');
  const content = ask.locator('[data-acp-ask-body]');
  await expect.poll(() => content.evaluate(node => node.scrollHeight - node.clientHeight)).toBeGreaterThan(0);
  await reachable(ask.locator('[data-option-kind="allow_once"]'));
  await reachable(ask.locator('[data-option-kind="reject_once"]'));
  await content.evaluate(node => { node.scrollTop = node.scrollHeight; });
  await reachable(ask.locator('[data-option-kind="reject_once"]'));
  const head = page.locator('[data-pane-session="a1"] [data-pane-head]');
  await head.hover();
  await head.locator('[data-pane-enlarge]').click();
  await expect(page.locator('[data-grid-enlarged="a1"]')).toBeVisible();
  await reachable(ask.locator('[data-option-kind="allow_once"]'));
  await page.locator('[data-restore-panes]').click();
  await expect(head).toBeVisible();
  await reachable(ask.locator('[data-option-kind="reject_once"]'));
  expect(await page.evaluate(() => (window as any).__acpTest.answers)).toEqual([]);
});
