import type { Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot } from './acpMock';

/* What keeps the window usable beside long or busy conversations. `scripts/measure-acp-stress.mjs`
   measures the times; these cases fix the behavior they come from. */

const chunk = (seq: number, text: string, messageId = 'reply') => ({ sessionId: 'a1', seq, kind: 'chunk', messageId, role: 'agent', text, truncated: false, turnId: 'turn-1', subagent: null });
const send = (page: Page, batch: number, events: unknown[]) => page.evaluate((payload) => (window as any).__acpEmit('cliora:acp-events', payload), { batch, events });
const reply = (page: Page) => page.locator('[data-acp-body="a1"] [data-item-id="reply"]');

async function start(page: Page, first: Record<string, unknown> = {}) {
  await installAcpMock(page, { conversations: [snapshot({ id: 'a1', state: 'running', ...first }), snapshot({ id: 'a2', directory: '/work/two' })] });
  await openWorkbench(page);
  await page.locator('[role="tab"][data-session-id="a1"]').click();
}

test('the window confirms every batch of events it took, in order', async ({ page }) => {
  await start(page);
  await send(page, 1, [chunk(2, '第一段，'), chunk(3, '第二段，')]);
  await send(page, 2, [chunk(4, '第三段。')]);
  await expect(reply(page)).toContainText('第一段，第二段，第三段。');
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.confirmedBatches)).toEqual([1, 2]);
});

test('coming back to the window asks only for conversations it does not hold', async ({ page }) => {
  await start(page, { timeline: [agentMessage('reply', '已有的回复')] });
  await expect(reply(page)).toContainText('已有的回复');
  await page.evaluate(() => {
    const internals = (window as any).__TAURI_INTERNALS__;
    const invoke = internals.invoke;
    (window as any).__reads = [];
    internals.invoke = async (command: string, args: any) => {
      const answer = await invoke(command, args);
      if (command === 'list_acp_sessions') (window as any).__reads.push({ known: args.known, answered: answer.map((item: any) => item.id) });
      return answer;
    };
  });
  await send(page, 1, [chunk(2, '，又来了一段', 'reply')]);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect.poll(() => page.evaluate(() => (window as any).__reads)).toEqual([{ known: { a1: 2, a2: 1 }, answered: [] }]);
  await expect(reply(page)).toContainText('已有的回复，又来了一段');
});

test('a reply of dense unbroken data is shown as written and leaves the rest usable', async ({ page }) => {
  await start(page);
  const data = 'aB3_/x*[('.repeat(20_000);
  await send(page, 1, [chunk(2, `**结果**如下：\n\n${data}`)]);
  await send(page, 2, [chunk(3, '\n\n**完成**')]);
  await expect(reply(page).locator('strong')).toHaveText(['结果', '完成']);
  await expect(reply(page).locator('[data-markdown-literal]')).toHaveText(data);
  await page.locator('[role="tab"][data-session-id="a2"]').click();
  await expect(page.locator('[data-acp-body="a2"]')).toBeVisible();
});

test('a code block keeps its element while the reply below it grows', async ({ page }) => {
  await start(page);
  const text = `${'说明。'.repeat(500)}\n\n\`\`\`ts\nconst kept = 1;\n\`\`\`\n\n${'继续说明。'.repeat(500)}\n\n`;
  await send(page, 1, [chunk(2, text)]);
  const block = reply(page).locator('[data-acp-code]').first();
  await expect(block).toContainText('const kept = 1;');
  await block.evaluate((node) => { (node as any).kept = true; });
  for (let seq = 3; seq < 8; seq += 1) await send(page, seq - 1, [chunk(seq, `第 ${seq} 段${'内容'.repeat(2_000)}\n\n`)]);
  await expect(reply(page)).toContainText('第 7 段');
  expect(await block.evaluate((node) => (node as any).kept)).toBe(true);
});
