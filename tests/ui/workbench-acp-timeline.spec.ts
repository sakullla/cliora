import { type Page } from '@playwright/test';
import { expect, freshPage, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, planItem, snapshot, toolCall, toolItem } from './acpMock';

/**
 * The conversation body (T4): rich replies, tool cards, plan and session bar,
 * cards that wait for the person, following new output, and the pane layout in
 * both themes and narrow widths. Everything runs on the synthetic host in
 * acpMock.ts; no CLI or model is involved.
 */

const send = (page: Page, event: Record<string, unknown>) => page.evaluate((value) => (window as any).__acpEvent(value), event);
const panelOf = (page: Page, id = 'a1') => page.locator(`[data-acp="true"][data-pane-session="${id}"]`);
const userMessage = (id: string, text: string) => ({ kind: 'message' as const, id, role: 'user' as const, text, truncated: false, turnId: 'turn-1', subagent: null });

async function noHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(() => {
    const page = document.documentElement.scrollWidth - window.innerWidth;
    const panes = [...document.querySelectorAll<HTMLElement>('[data-acp="true"]')].filter((node) => !node.hidden);
    const inner = Math.max(0, ...panes.flatMap((pane) => [...pane.querySelectorAll<HTMLElement>('[data-acp-body], [role="log"]')].map((node) => node.scrollWidth - node.clientWidth)));
    return Math.max(page, inner);
  });
  expect(overflow).toBeLessThanOrEqual(1);
}

test('a user question shows the wire choices and sends only the selected option', async ({ page }) => {
  const question = toolItem('pi-ui-123', { title: '下一步怎么处理？', toolKind: 'other', status: 'pending',
    permission: { requestId: 'select-1', turnId: 'turn-1', userQuestion: true, options: [
      { optionId: 'choice-0', name: '开始研发', kind: 'allow_once' }, { optionId: 'choice-1', name: '仅保存', kind: 'allow_once' },
    ] } });
  await installAcpMock(page, { conversations: [snapshot({ id: 'a1', state: 'waiting_permission', mode: 'yolo', pending: ['select-1'], timeline: [question] as any })] });
  await openWorkbench(page);
  const dock = page.locator('[data-acp-ask-dock="expanded"]');
  await expect(dock).toBeVisible();
  await expect(dock).toContainText('待回答（1）');
  const card = dock.locator('[data-card="question"]');
  await expect(card).toBeVisible();
  expect(await page.evaluate(() => (window as any).__acpTest.answers)).toEqual([]);
  await card.getByRole('button', { name: '仅保存' }).click();
  expect(await page.evaluate(() => (window as any).__acpTest.answers)).toEqual([['a1', 'select-1', 'choice-1']]);
});

test('background conversations defer Markdown until selected', async ({ page }) => {
  const conversations = Array.from({ length: 24 }, (_, index) => snapshot({ id: `a${index}`, timeline: [agentMessage('message', `## reply ${index}`)] }));
  await installAcpMock(page, { conversations });
  await openWorkbench(page);
  const rendered = page.locator('[data-role="agent"] h2');
  await expect(rendered).toHaveCount(1);
  await expect(page.locator('[data-acp="true"] [role="log"]')).toHaveCount(1);
  await page.locator('[role="tab"][data-session-id="a12"]').click();
  await expect(rendered).toHaveCount(1);
  await expect(rendered).toHaveText('reply 12');
});

test('a reply renders Markdown, copies a code block as its source and keeps HTML and escapes as text', async ({ page }) => {
  await page.addInitScript(() => {
    const copied: string[] = [];
    Object.assign(window, { __copied: copied });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value: string) => { copied.push(value); } } });
  });
  const code = 'const answer: number = 42;\nconsole.log("<b>", answer);';
  const reply = [
    '## 结果', '',
    '| 文件 | 状态 |', '|---|---|', '| a.ts | 已改 |', '',
    '见 [文档](https://example.com/docs)。', '',
    '```ts', code, '```', '',
    '<script>window.__xss = 1</script><img src=x onerror="window.__xss = 2">', '',
    'osc \u001b]0;pwned\u0007 end',
  ].join('\n');
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', timeline: [userMessage('u1', '改一下 a.ts'), agentMessage('m1', reply)] })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const message = panel.locator('[data-item-id="m1"]');
  await expect(message.getByRole('heading', { name: '结果' })).toBeVisible();
  await expect(message.getByRole('table')).toContainText('已改');
  await expect(message.getByRole('link', { name: '文档' })).toBeVisible();
  // The fenced block names its language and highlights statically.
  const block = message.locator('[data-acp-code]');
  await expect(block).toHaveAttribute('data-language', 'ts');
  await expect(block).toContainText('const answer');
  await expect(block.locator('.tok-keyword').first()).toBeVisible();
  await block.getByRole('button', { name: '复制代码' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__copied)).toEqual([code]);
  // HTML stays literal text: nothing ran, no element was created.
  await expect(message).toContainText('<script>window.__xss = 1</script>');
  // The agent's name carries its CLI icon; the reply body itself creates no element.
  await expect(message.locator('script, img:not([data-acp-agent-mark] img)')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__xss)).toBeUndefined();
  // An OSC sequence reads as visible control pictures and never acts.
  await expect(message).toContainText('osc \u241b]0;pwned\u2407 end');
  // The whole message copies as it arrived.
  await message.hover();
  await message.getByRole('button', { name: '复制这条消息' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__copied.at(-1))).toBe(reply);
  // The person's own message is plain text on the right.
  await expect(panel.locator('[data-item-id="u1"]')).toHaveAttribute('data-role', 'user');
});

test('long user messages collapse without losing copy, refill, attachments or find navigation', async ({ page }) => {
  const longText = [
    ...Array.from({ length: 12 }, (_, index) => `第 ${index + 1} 行：检查长提示词的阅读与操作。`),
    `src/${'very-long-token-'.repeat(30)}`,
    '最后一行定位锚点',
  ].join('\n');
  await page.addInitScript(() => {
    Object.assign(window, { __copied: [] });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value: string) => { (window as any).__copied.push(value); } } });
  });
  await installAcpMock(page, { interaction: 'acp', conversations: [
    snapshot({ id: 'a1', state: 'ready', timeline: [
      ...Array.from({ length: 90 }, (_, index) => agentMessage(`history-${index}`, `历史回复 ${index}`)),
      { ...userMessage('u-long', longText), attachments: [{ type: 'file', name: 'requirements.md' }] },
      userMessage('u-short', '短消息保持原样'),
      agentMessage('m1', '已收到完整要求。'),
    ] as any }),
    snapshot({ id: 'a2', state: 'ready', timeline: [agentMessage('other', '另一个会话')] }),
  ] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const message = panel.locator('[data-item-id="u-long"]');
  const body = message.locator('[data-acp-user-text]');
  const toggle = message.locator('[data-acp-user-expand]');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(body).toHaveAttribute('data-collapsed', '');
  await expect.poll(() => body.evaluate((node) => node.clientHeight < node.scrollHeight)).toBe(true);
  await expect(message.locator('[data-type="file"]')).toContainText('requirements.md');
  await expect(panel.locator('[data-item-id="u-short"] [data-acp-user-expand]')).toHaveCount(0);

  await message.hover();
  await message.getByRole('button', { name: '复制这条消息' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__copied.at(-1))).toBe(longText);

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(body).not.toHaveAttribute('data-collapsed', '');
  await page.locator('[role="tab"][data-session-id="a2"]').click();
  await page.locator('[role="tab"][data-session-id="a1"]').click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('ControlOrMeta+Shift+F');
  const search = page.getByRole('search').getByRole('searchbox');
  await search.fill('最后一行定位锚点');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(body).not.toHaveAttribute('data-collapsed', '');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  // The row stays mounted only while its toggle holds focus; Enter moves focus to the
  // find box first, so the row can unmount between the reveal and its next frame.
  await panel.getByRole('log').evaluate((node) => { node.scrollTop = 0; });
  await search.press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect.poll(async () => {
    const logBox = await panel.getByRole('log').boundingBox();
    const markBox = await message.locator('mark').first().boundingBox();
    return !!logBox && !!markBox && markBox.y >= logBox.y && markBox.y + markBox.height <= logBox.y + logBox.height;
  }).toBe(true);
  await search.press('Escape');

  await message.hover();
  await message.locator('[data-acp-reuse]').click();
  await expect(panel.locator('[data-acp-composer] textarea')).toHaveValue(longText);
  await noHorizontalOverflow(page);
});

/** The first item whose top is inside the viewport, and that top relative to the log. */
const readingItem = (panel: ReturnType<typeof panelOf>) => panel.evaluate((node) => {
  const log = node.querySelector<HTMLElement>('[role="log"]')!;
  const top = log.getBoundingClientRect().top;
  const item = [...node.querySelectorAll<HTMLElement>('[data-item-id]')].find((element) => element.getBoundingClientRect().top >= top + 4);
  return { id: item?.dataset.itemId ?? null, top: item ? item.getBoundingClientRect().top - top : 0, scrollTop: log.scrollTop };
});
const itemTop = (panel: ReturnType<typeof panelOf>, id: string) => panel.evaluate((node, id) => {
  const log = node.querySelector<HTMLElement>('[role="log"]')!;
  const item = node.querySelector<HTMLElement>(`[data-item-id="${id}"]`);
  return item ? item.getBoundingClientRect().top - log.getBoundingClientRect().top : null;
}, id);

/** A switch-back conversation: 90 short replies, one expanded long prompt, a reply, read
 *  300px above the bottom. */
async function switchBackConversation(page: Page) {
  const longText = Array.from({ length: 14 }, (_, index) => `第 ${index + 1} 行：检查长提示词的阅读与操作。`).join('\n');
  await installAcpMock(page, { interaction: 'acp', conversations: [
    snapshot({ id: 'a1', state: 'ready', timeline: [
      ...Array.from({ length: 90 }, (_, index) => agentMessage(`history-${index}`, `历史回复 ${index}`)),
      userMessage('u-long', longText),
      agentMessage('m1', '已收到完整要求。'),
    ] as any }),
    snapshot({ id: 'a2', state: 'ready', timeline: [agentMessage('other', '另一个会话')] }),
  ] });
  await openWorkbench(page);
  const panel = panelOf(page);
  // Replies render their Markdown (a lazy chunk) before any position is taken: a row
  // that changes from its plain fallback moves what follows it.
  await expect(panel.locator('[data-item-id="m1"] [data-tone="chat"]')).toBeAttached();
  const toggle = panel.locator('[data-item-id="u-long"] [data-acp-user-expand]');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const log = panel.getByRole('log');
  await log.evaluate((node) => { node.scrollTop = node.scrollHeight - node.clientHeight - 300; node.dispatchEvent(new Event('scroll')); });
  // The reading position once rows stop moving: the same item at the same place for three samples.
  let previous = '';
  let stable = 0;
  let before = await readingItem(panel);
  await expect.poll(async () => {
    before = await readingItem(panel);
    const key = JSON.stringify(before);
    stable = before.id && key === previous ? stable + 1 : 0;
    previous = key;
    return stable;
  }, { intervals: [100] }).toBeGreaterThanOrEqual(2);
  expect(before.scrollTop).toBeGreaterThan(1000);
  return { panel, log, toggle, before };
}

test('a conversation left within a moment of scrolling comes back at the reading position, not the top (R4)', async ({ page }) => {
  const { panel, log, toggle, before } = await switchBackConversation(page);
  // The reader scrolls and switches within the same moment: the virtualizer's scroll-end
  // read falls while the pane is hidden (display:none reads scrollTop 0). This happened
  // under CPU load whenever a switch followed a scroll by less than 150ms.
  await log.evaluate((node) => {
    node.scrollTop -= 1;
    node.dispatchEvent(new Event('scroll'));
    document.querySelector<HTMLElement>('[role="tab"][data-session-id="a2"]')!.click();
  });
  await expect(panel).toBeHidden();
  // Deliberate window: the scroll-end read runs while the pane is hidden.
  await page.waitForTimeout(300);
  await page.locator('[role="tab"][data-session-id="a1"]').click();
  await expect(panel).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect.poll(async () => Math.abs(((await itemTop(panel, before.id!)) ?? 1e6) - (before.top + 1))).toBeLessThanOrEqual(2);
  // Nothing moves it afterwards.
  await page.waitForTimeout(300);
  expect(Math.abs(((await itemTop(panel, before.id!)) ?? 1e6) - (before.top + 1))).toBeLessThanOrEqual(2);
  expect(await log.evaluate((node) => node.scrollTop)).toBeGreaterThan(1000);
});

test('a conversation shown before its pane is laid out restores once the pane has a size (R4)', async ({ page }) => {
  const { panel, log, toggle, before } = await switchBackConversation(page);
  await page.locator('[role="tab"][data-session-id="a2"]').click();
  await expect(panel).toBeHidden();
  // The pane comes back with no height for a while, as a layout that lags the switch would.
  await page.addStyleTag({ content: '[data-pane-session="a1"] [role="log"] { max-height: 0 !important; padding-block: 0 !important; }' });
  await page.locator('[role="tab"][data-session-id="a1"]').click();
  await expect(panel).toBeVisible();
  await expect.poll(() => log.evaluate((node) => node.clientHeight)).toBe(0);
  await page.evaluate(() => document.querySelectorAll('style').forEach((style) => { if (style.textContent?.includes('max-height: 0 !important')) style.remove(); }));
  await expect.poll(() => log.evaluate((node) => node.clientHeight)).toBeGreaterThan(0);
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect.poll(async () => Math.abs(((await itemTop(panel, before.id!)) ?? 1e6) - before.top)).toBeLessThanOrEqual(2);
  expect(await log.evaluate((node) => node.scrollTop)).toBeGreaterThan(1000);
});

test('streaming with find open keeps a folded match folded and the reader at the latest', async ({ page }) => {
  const longText = [
    ...Array.from({ length: 14 }, (_, index) => `第 ${index + 1} 行：很长的需求说明。`),
    '流式查找尾行锚点',
  ].join('\n');
  await installAcpMock(page, { interaction: 'acp', conversations: [
    snapshot({ id: 'a1', state: 'running', timeline: [
      userMessage('u-long', longText),
      ...Array.from({ length: 60 }, (_, index) => agentMessage(`r${index}`, `第 ${index} 段较长的回复，用来撑满对话区域。`.repeat(3))),
    ] as any }),
  ] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const log = panel.getByRole('log');
  const message = panel.locator('[data-item-id="u-long"]');
  const toggle = message.locator('[data-acp-user-expand]');
  const distance = () => log.evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight);
  await expect(panel.locator('[data-item-id="r59"]')).toBeVisible();

  await page.keyboard.press('ControlOrMeta+Shift+F');
  const search = page.getByRole('search').getByRole('searchbox');
  await search.fill('流式查找尾行锚点');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');

  // Back at the latest, output keeps streaming while the find bar stays open.
  await log.evaluate((node) => { node.scrollTop = node.scrollHeight; node.dispatchEvent(new Event('scroll')); });
  await expect.poll(distance).toBeLessThanOrEqual(2);
  let seq = 2;
  for (let index = 0; index < 6; index += 1) {
    await send(page, { sessionId: 'a1', seq: seq++, kind: 'chunk', messageId: 'live', role: 'agent', text: `流式片段 ${index}，继续输出更多内容。\n\n`, truncated: false, turnId: 'turn-1', subagent: null });
    // Let the find bar's refresh (about 140ms after output) land before the next chunk.
    await page.waitForTimeout(200);
    expect(await distance()).toBeLessThanOrEqual(2);
  }
  await expect(panel.locator('[data-item-id="live"]')).toContainText('流式片段 5');
  await expect.poll(distance).toBeLessThanOrEqual(2);
  await expect(panel.locator('[data-acp-jump]')).toHaveCount(0);
  await expect(page.getByRole('search')).toBeVisible();
  // The refreshes landed on the match the reader folded; none of them reopened it.
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');

  // Enter is a deliberate step: it reveals the same match again and reopens it.
  await search.press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect.poll(async () => {
    const logBox = await log.boundingBox();
    const markBox = await message.locator('mark').first().boundingBox();
    return !!logBox && !!markBox && markBox.y >= logBox.y && markBox.y + markBox.height <= logBox.y + logBox.height;
  }).toBe(true);
});

test('a folded find match stays folded when virtualization unmounts and remounts its row', async ({ page }) => {
  const longText = [
    ...Array.from({ length: 14 }, (_, index) => `第 ${index + 1} 行：很长的需求说明。`),
    '虚拟化查找尾行锚点',
  ].join('\n');
  // More than 80 segments (FULL_RENDER_MAX_SEGMENTS) turns on virtualization.
  await installAcpMock(page, { interaction: 'acp', conversations: [
    snapshot({ id: 'a1', state: 'ready', timeline: [
      userMessage('u-long', longText),
      ...Array.from({ length: 120 }, (_, index) => agentMessage(`r${index}`, `第 ${index} 段较长的回复，用来撑满对话区域。`.repeat(3))),
    ] as any }),
  ] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const log = panel.getByRole('log');
  const message = panel.locator('[data-item-id="u-long"]');
  const toggle = message.locator('[data-acp-user-expand]');
  await expect(panel.locator('[data-item-id="r119"]')).toBeVisible();

  await page.keyboard.press('ControlOrMeta+Shift+F');
  const search = page.getByRole('search').getByRole('searchbox');
  await search.fill('虚拟化查找尾行锚点');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  // Focus leaves the toggle, so nothing keeps the row mounted once it scrolls away.
  await search.focus();

  await log.evaluate((node) => { node.scrollTop = node.scrollHeight; node.dispatchEvent(new Event('scroll')); });
  await expect(message).toHaveCount(0);
  await log.evaluate((node) => { node.scrollTop = 0; node.dispatchEvent(new Event('scroll')); });
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(message.locator('[data-acp-user-text]')).toHaveAttribute('data-collapsed', '');
  await expect(page.getByRole('search')).toBeVisible();

  // A deliberate step still reveals it again, mounted or not.
  await log.evaluate((node) => { node.scrollTop = node.scrollHeight; node.dispatchEvent(new Event('scroll')); });
  await expect(message).toHaveCount(0);
  await search.press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
});

test('a folded find match stays folded when the reader visits another session with find open', async ({ page }) => {
  const longText = [
    ...Array.from({ length: 14 }, (_, index) => `第 ${index + 1} 行：很长的需求说明。`),
    '切换会话查找锚点',
  ].join('\n');
  await installAcpMock(page, { interaction: 'acp', conversations: [
    snapshot({ id: 'a1', state: 'ready', timeline: [userMessage('u-long', longText), agentMessage('m1', '收到。')] as any }),
    snapshot({ id: 'a2', seq: 1, state: 'ready', timeline: [userMessage('u-other', '另一个会话'), agentMessage('m2', '好的。')] as any }),
  ] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const message = panel.locator('[data-item-id="u-long"]');
  const toggle = message.locator('[data-acp-user-expand]');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');

  const search = await openFind(page);
  await search.fill('切换会话查找锚点');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');

  // Away and back with find still open: the match is shown again, the fold is kept.
  await page.locator('[role="tab"][data-session-id="a2"]').click();
  await expect(panelOf(page, 'a2').locator('[data-item-id="u-other"]')).toBeVisible();
  await expect(message.locator('mark')).toHaveCount(0);
  await page.locator('[role="tab"][data-session-id="a1"]').click();
  await expect(page.getByRole('search')).toBeVisible();
  await expect(message.locator('mark').first()).toHaveText('切换会话查找锚点');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');

  // A deliberate step still reopens it.
  await search.press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
});

test('a long user message folds only when it runs past the folded height', async ({ page }) => {
  // Both pass the character threshold; only the one that really runs past 9em folds.
  const narrow = 'ill lil '.repeat(82).trim();
  const prose = 'Short words fill one wide paragraph without line breaks. '.repeat(12).trim();
  expect(narrow.length).toBeGreaterThan(640);
  expect(prose.length).toBeGreaterThan(640);
  await installAcpMock(page, { interaction: 'acp', conversations: [
    snapshot({ id: 'a1', state: 'ready', timeline: [userMessage('u-narrow', narrow), userMessage('u-prose', prose), agentMessage('m1', '收到。')] as any }),
  ] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const folded = (node: HTMLElement) => Number.parseFloat(getComputedStyle(node).fontSize) * 9;
  const narrowMessage = panel.locator('[data-item-id="u-narrow"]');
  const narrowBody = narrowMessage.locator('[data-acp-user-text]');
  await expect(narrowBody).toBeVisible();
  expect(await narrowBody.evaluate((node, limit) => node.scrollHeight <= limit + 1, await narrowBody.evaluate(folded))).toBe(true);
  await expect(narrowMessage.locator('[data-acp-user-expand]')).toHaveCount(0);
  await expect(narrowBody).not.toHaveAttribute('data-collapsed', '');

  const proseMessage = panel.locator('[data-item-id="u-prose"]');
  const proseBody = proseMessage.locator('[data-acp-user-text]');
  await expect(proseMessage.locator('[data-acp-user-expand]')).toHaveAttribute('aria-expanded', 'false');
  await expect(proseBody).toHaveAttribute('data-collapsed', '');
  await expect.poll(() => proseBody.evaluate((node) => node.clientHeight < node.scrollHeight)).toBe(true);

  // A narrower bubble wraps the short-word message past the fold, which then offers it.
  await narrowBody.evaluate((node) => { (node.parentElement as HTMLElement).style.maxWidth = '180px'; });
  await expect(narrowMessage.locator('[data-acp-user-expand]')).toHaveAttribute('aria-expanded', 'false');
  await expect(narrowBody).toHaveAttribute('data-collapsed', '');
  await noHorizontalOverflow(page);
});

test('scrolling up stops following, counts new items and returns on "back to latest"', async ({ page }) => {
  const history = Array.from({ length: 40 }, (_, index) => agentMessage(`h${index}`, `第 ${index} 段较长的历史回复，用来撑满对话区域。`.repeat(3)));
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'running', timeline: history })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const log = panel.getByRole('log');
  await expect(panel.locator('[data-item-id="h39"]')).toBeVisible();
  const distance = () => log.evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight);
  await expect.poll(distance).toBeLessThanOrEqual(2);

  // Streaming at the bottom keeps following.
  let seq = 2;
  for (let index = 0; index < 6; index += 1) {
    await send(page, { sessionId: 'a1', seq: seq++, kind: 'chunk', messageId: 'live', role: 'agent', text: `流式片段 ${index}，继续输出更多内容。\n\n`, truncated: false, turnId: 'turn-1', subagent: null });
  }
  await expect(panel.locator('[data-item-id="live"]')).toContainText('流式片段 5');
  await expect.poll(distance).toBeLessThanOrEqual(2);
  await expect(panel.locator('[data-acp-jump]')).toHaveCount(0);

  // A reader who scrolled up is not moved by new output.
  await log.evaluate((node) => { node.scrollTop = 0; node.dispatchEvent(new Event('scroll')); });
  const jump = panel.locator('[data-acp-jump]');
  await expect(jump).toBeVisible();
  await send(page, { sessionId: 'a1', seq: seq++, kind: 'chunk', messageId: 'live', role: 'agent', text: '更多。', truncated: false, turnId: 'turn-1', subagent: null });
  for (let index = 0; index < 3; index += 1) {
    await send(page, { sessionId: 'a1', seq: seq++, kind: 'tool', call: toolCall(`n${index}`, { title: `新工具 ${index}`, toolKind: 'read', status: 'in_progress' }) });
  }
  await expect(panel.locator('[data-item-id="tool:n2"]')).toHaveCount(1);
  expect(await log.evaluate((node) => node.scrollTop)).toBe(0);
  await expect(jump).toContainText('回到最新');
  await expect(jump).toContainText('3');

  await jump.click();
  await expect.poll(distance).toBeLessThanOrEqual(2);
  await expect(jump).toHaveCount(0);
  // Following again: the next output stays in view.
  await send(page, { sessionId: 'a1', seq: seq++, kind: 'chunk', messageId: 'tail', role: 'agent', text: '最后一段。'.repeat(40), truncated: false, turnId: 'turn-1', subagent: null });
  await expect(panel.locator('[data-item-id="tail"]')).toBeVisible();
  await expect.poll(distance).toBeLessThanOrEqual(2);
  // Reduced motion: the streaming cursor does not blink.
  const cursor = panel.getByRole('img', { name: '正在输出' });
  await expect(cursor).toBeVisible();
  expect(await cursor.evaluate((node) => getComputedStyle(node).animationName)).toBe('none');
});

test('output that lands between the follow scroll and its scroll event keeps a reader at the latest', async ({ page }) => {
  const history = Array.from({ length: 30 }, (_, index) => agentMessage(`h${index}`, `第 ${index} 段较长的历史回复，用来撑满对话区域。`.repeat(3)));
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'running', timeline: history })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const log = panel.getByRole('log');
  const distance = () => log.evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight);
  await expect.poll(distance).toBeLessThanOrEqual(2);

  // The column grows by far more than the follow slack and the scroll event the browser
  // queued for the previous follow arrives before the observer catches up: the position did
  // not move up, so the reader never left the latest output.
  await log.evaluate((node) => {
    const inner = node.firstElementChild as HTMLElement;
    const grown = document.createElement('div');
    grown.style.height = '600px';
    grown.dataset.testGrowth = '';
    inner.appendChild(grown);
    node.dispatchEvent(new Event('scroll'));
  });
  await expect.poll(distance).toBeLessThanOrEqual(2);
  await expect(panel.locator('[data-acp-jump]')).toHaveCount(0);
  await log.evaluate((node) => node.querySelector('[data-test-growth]')?.remove());

  // Scrolling up with the wheel still leaves the bottom at once.
  await log.hover();
  await page.mouse.wheel(0, -800);
  await expect(panel.locator('[data-acp-jump]')).toBeVisible();
});

test('auto-follow recovers when content shrinks to bottom or the reader scrolls down at bottom', async ({ page }) => {
  // Start with an open multi-step running process plus a long diff so the timeline overflows.
  const oldText = Array.from({ length: 80 }, (_, index) => `const before${index} = ${index};`).join('\n');
  const newText = Array.from({ length: 80 }, (_, index) => `const after${index} = ${index};`).join('\n');
  const initial = [
    userMessage('u1', '检查改动'),
    toolItem('edit-1', {
      title: '编辑 src/app.ts',
      toolKind: 'edit',
      status: 'completed',
      content: [{ type: 'diff', path: 'src/app.ts', oldText, newText, truncated: false }],
    }),
    toolItem('run-1', { title: 'npm run build', toolKind: 'execute', status: 'in_progress' }),
  ];
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'running', timeline: initial as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const log = panel.getByRole('log');
  const jump = panel.locator('[data-acp-jump]');
  const distance = () => log.evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight);

  // Open the long diff so the timeline scrolls, then scroll to the top to pause auto-follow.
  const editStep = panel.locator('[data-item-id="tool:edit-1"]');
  await editStep.getByRole('button', { name: /编辑 src\/app\.ts/ }).click();
  await expect(editStep.locator('[data-content="diff"]')).toBeVisible();
  await log.evaluate((node) => { node.scrollTop = 0; node.dispatchEvent(new Event('scroll')); });
  await expect(jump).toBeVisible();

  // Fold the diff while scrollTop is already 0: scrollHeight shrinks below clientHeight with
  // no scroll event firing, yet the reader is now at the bottom and auto-follow must recover.
  await editStep.getByRole('button', { name: /编辑 src\/app\.ts/ }).first().click();
  await expect(editStep.locator('[data-content="diff"]')).toHaveCount(0);
  await expect(jump).toHaveCount(0);

  // New streaming output keeps following automatically once recovered.
  let seq = 2;
  for (let index = 0; index < 20; index += 1) {
    await send(page, { sessionId: 'a1', seq: seq++, kind: 'chunk', messageId: 'live', role: 'agent', text: `后续输出行 ${index}，用来撑出滚动条。\n\n`, truncated: false, turnId: 'turn-1', subagent: null });
  }
  await expect(panel.locator('[data-item-id="live"]')).toContainText('后续输出行 19');
  await expect.poll(distance).toBeLessThanOrEqual(2);
  await expect(jump).toHaveCount(0);

  // Wheeling down when already at the bottom (no scrollTop change) also recovers if paused.
  await log.hover();
  await page.mouse.wheel(0, -600);
  await expect(jump).toBeVisible();
  await log.evaluate((node) => { node.scrollTop = node.scrollHeight; });
  await page.mouse.wheel(0, 240);
  await expect(jump).toHaveCount(0);
});

/** A running turn with a long diff and a long interim note, both opened, so its row is
 *  far taller than any row estimate the virtualizer could start from. */
function longDiffTurn() {
  const oldText = Array.from({ length: 400 }, (_, index) => `const before${index} = ${index};`).join('\n');
  const newText = Array.from({ length: 420 }, (_, index) => `const after${index} = ${index};`).join('\n');
  const note = `${'中间的说明文字，描述这一步的改动。\n'.repeat(400)}`;
  const steps = [
    ...Array.from({ length: 8 }, (_, index) => toolItem(`s${index}`, { title: `读取 src/f${index}.ts`, toolKind: 'read', status: 'completed', locations: [{ path: `src/f${index}.ts`, line: null }] })),
    toolItem('long-diff', { title: '编辑 src/app.ts', toolKind: 'edit', status: 'completed',
      content: [{ type: 'diff', path: 'src/app.ts', oldText, newText, truncated: false }] }),
    thoughtItem('long-thought', note),
    toolItem('s8', { title: '读取 src/f8.ts', toolKind: 'read', status: 'completed', locations: [{ path: 'src/f8.ts', line: null }] }),
    toolItem('s9', { title: '读取 src/f9.ts', toolKind: 'read', status: 'completed', locations: [{ path: 'src/f9.ts', line: null }] }),
  ];
  return { steps };
}

const longHistory = Array.from({ length: 200 }, (_, index) => agentMessage(`h${index}`, `第 ${index} 段较长的历史回复，用来撑满对话区域。`.repeat(3), { turnId: 'turn-0' }));

/** Opens the long diff and the long note inside the process: the row grows by thousands of pixels. */
const openLongSteps = async (panel: ReturnType<typeof panelOf>) => {
  const step = panel.locator('[data-item-id="tool:long-diff"]');
  await expect(step).toBeVisible();
  // Prepare the expanded layout without Playwright scrolling a step into view.
  // The user action under test starts after the log has followed the resize.
  await step.getByRole('button', { name: /编辑 src\/app\.ts/ }).evaluate((button) => (button as HTMLButtonElement).click());
  const diff = step.locator('[data-content="diff"]');
  await expect(diff).toBeVisible();
  // 400 diff rows are drawn, each of them a line the row estimate knew nothing about.
  await expect(diff.locator('[data-op]')).toHaveCount(400);
  // A thought step opened in place is as tall as its lines: nothing clamps it.
  const note = panel.locator('[data-item-id="long-thought"]');
  await expect(note).toBeVisible();
  await note.getByRole('button').first().evaluate((button) => (button as HTMLButtonElement).click());
  await expect(note).toHaveAttribute('data-open', 'true');
  const height = await panel.locator('[role="log"] [data-acp-row]').evaluateAll((rows) => Math.max(...rows.map((row) => row.getBoundingClientRect().height)));
  // At least one row is now far taller than the 334px a process row is estimated at.
  expect(height).toBeGreaterThan(3000);
};

const scrollToTop = async (log: ReturnType<ReturnType<typeof panelOf>['getByRole']>) => log.evaluate((node) => {
  node.dispatchEvent(new WheelEvent('wheel', { deltaY: -1, bubbles: true, cancelable: true }));
  node.scrollTop = 0;
  node.dispatchEvent(new Event('scroll'));
});

test('"back to latest" reaches the real bottom with a long diff open in the running process', async ({ page }) => {
  const { steps } = longDiffTurn();
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'running',
    timeline: [userMessage('u0', '先看一下项目'), ...longHistory, userMessage('u1', '把工具卡片补齐'), ...steps] as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const log = panel.getByRole('log');
  const distance = () => log.evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight);
  await openLongSteps(panel);
  // The long rows are measured; the reader still sits at the bottom.
  await expect.poll(distance).toBeLessThanOrEqual(2);

  // The reader goes back to the top and new output arrives while they are away.
  await scrollToTop(log);
  const jump = panel.locator('[data-acp-jump]');
  await expect(jump).toBeVisible();
  let seq = 2;
  for (let index = 0; index < 4; index += 1) {
    await send(page, { sessionId: 'a1', seq: seq++, kind: 'tool', call: toolCall(`n${index}`, { title: `新工具 ${index}`, toolKind: 'read', status: 'completed' }) });
  }
  await expect(jump).toContainText('4');
  await expect.poll(() => log.evaluate((node) => node.scrollTop)).toBe(0);

  // The jump runs on press: streaming keeps resizing the button, and a target that
  // moved before release would swallow a click. Holding the button still lands.
  const box = (await jump.boundingBox())!;
  await page.mouse.move(box.x + 14, box.y + box.height / 2);
  await page.mouse.down();
  await expect.poll(distance, { timeout: 5000 }).toBeLessThanOrEqual(2);
  await page.mouse.up();
  await expect(panel.locator('[data-item-id="tool:n3"]')).toBeInViewport();
  await expect(panel.locator('[data-acp-activity]')).toBeInViewport();
  await expect(jump).toHaveCount(0);

  // Output that arrives right after the click stays followed, without the button returning.
  await send(page, { sessionId: 'a1', seq: seq++, kind: 'chunk', messageId: 'tail', role: 'agent', text: '继续输出。'.repeat(30), truncated: false, turnId: 'turn-1', subagent: null });
  await expect(panel.locator('[data-item-id="tail"]')).toBeVisible();
  await expect.poll(distance).toBeLessThanOrEqual(2);
  await expect(panel.locator('[data-acp-jump]')).toHaveCount(0);
});

test('the keyboard "back to latest" lands the same way and output arriving during the jump is followed', async ({ page }) => {
  const { steps } = longDiffTurn();
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'running',
    timeline: [userMessage('u0', '先看一下项目'), ...longHistory, userMessage('u1', '把工具卡片补齐'), ...steps] as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const log = panel.getByRole('log');
  const distance = () => log.evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight);
  await openLongSteps(panel);
  await expect.poll(distance).toBeLessThanOrEqual(2);
  await scrollToTop(log);
  const jump = panel.locator('[data-acp-jump]');
  await expect(jump).toBeVisible();
  let seq = 2;
  await send(page, { sessionId: 'a1', seq: seq++, kind: 'tool', call: toolCall('before', { title: '跳到之前', toolKind: 'read', status: 'completed' }) });
  await expect(jump).toContainText('1');
  // Enter on the focused button, with output arriving in the same instant.
  await jump.focus();
  await expect(jump).toBeFocused();
  await page.keyboard.press('Enter');
  for (let index = 0; index < 3; index += 1) {
    await send(page, { sessionId: 'a1', seq: seq++, kind: 'tool', call: toolCall(`during${index}`, { title: `同时到达 ${index}`, toolKind: 'read', status: 'completed' }) });
  }
  await expect.poll(distance, { timeout: 5000 }).toBeLessThanOrEqual(2);
  await expect(panel.locator('[data-item-id="tool:during2"]')).toBeInViewport();
  await expect(panel.locator('[data-acp-jump]')).toHaveCount(0);
  await send(page, { sessionId: 'a1', seq: seq++, kind: 'chunk', messageId: 'tail', role: 'agent', text: '之后的输出。'.repeat(20), truncated: false, turnId: 'turn-1', subagent: null });
  await expect(panel.locator('[data-item-id="tail"]')).toBeVisible();
  await expect.poll(distance).toBeLessThanOrEqual(2);
});

test('"back to latest" also lands when the browser animates scrolling', freshPage('the smooth-scroll path runs only with motion enabled'), async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const { steps } = longDiffTurn();
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'running',
    timeline: [userMessage('u0', '先看一下项目'), ...longHistory, userMessage('u1', '把工具卡片补齐'), ...steps] as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const log = panel.getByRole('log');
  const distance = () => log.evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight);
  await openLongSteps(panel);
  await expect.poll(distance).toBeLessThanOrEqual(2);
  await scrollToTop(log);
  const jump = panel.locator('[data-acp-jump]');
  await expect(jump).toBeVisible();
  let seq = 2;
  for (let index = 0; index < 3; index += 1) {
    await send(page, { sessionId: 'a1', seq: seq++, kind: 'tool', call: toolCall(`n${index}`, { title: `新工具 ${index}`, toolKind: 'read', status: 'completed' }) });
  }
  await expect(jump).toContainText('3');
  await jump.click();
  await expect.poll(distance, { timeout: 6000 }).toBeLessThanOrEqual(2);
  await expect(panel.locator('[data-item-id="tool:n2"]')).toBeInViewport();
  await expect(panel.locator('[data-acp-jump]')).toHaveCount(0);
  await send(page, { sessionId: 'a1', seq: seq++, kind: 'chunk', messageId: 'tail', role: 'agent', text: '继续输出。'.repeat(30), truncated: false, turnId: 'turn-1', subagent: null });
  await expect(panel.locator('[data-item-id="tail"]')).toBeVisible();
  await expect.poll(distance).toBeLessThanOrEqual(2);
  await expect(panel.locator('[data-acp-jump]')).toHaveCount(0);
});

test('"back to latest" floats as an overlay inside the timeline without shifting log height', async ({ page }) => {
  const history = Array.from({ length: 40 }, (_, index) => agentMessage(`h${index}`, `第 ${index} 段较长的历史回复，用来撑满对话区域。`.repeat(3)));
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'running', timeline: history })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const log = panel.getByRole('log');
  const distance = () => log.evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight);
  await expect(panel.locator('[data-item-id="h39"]')).toBeVisible();
  const heightBefore = await log.evaluate((node) => node.clientHeight);
  await log.evaluate((node) => { node.scrollTop = Math.round(node.scrollHeight / 2); node.dispatchEvent(new Event('scroll')); });
  const jump = panel.locator('[data-acp-jump]');
  await expect(jump).toBeVisible();

  // It floats as an overlay inside the timeline frame and never changes the log's layout height (R3).
  const heightWithJump = await log.evaluate((node) => node.clientHeight);
  expect(heightWithJump).toBe(heightBefore);
  const logBox = (await log.boundingBox())!;
  const jumpBox = (await jump.boundingBox())!;
  expect(jumpBox.y).toBeGreaterThanOrEqual(logBox.y);
  expect(jumpBox.y + jumpBox.height).toBeLessThanOrEqual(logBox.y + logBox.height + 1);

  await jump.click();
  await expect.poll(distance).toBeLessThanOrEqual(2);
  await expect(jump).toHaveCount(0);
  expect(await log.evaluate((node) => node.clientHeight)).toBe(heightBefore);
  const inside = await panel.locator('[data-item-id="h39"]').evaluate((node) => {
    const log = node.closest('[role="log"]')!;
    const row = node.getBoundingClientRect();
    const box = log.getBoundingClientRect();
    return { below: row.bottom <= box.bottom + 1, above: row.top >= box.top - 1 };
  });
  expect(inside).toEqual({ below: true, above: true });
});

test('"back to latest" floats in the dock above the input: it never meets the input card or the context chip, and the last line stays clear (ADR-3)', async ({ page }) => {
  const history = Array.from({ length: 40 }, (_, index) => agentMessage(`h${index}`, `第 ${index} 段较长的历史回复，用来撑满对话区域。`.repeat(3)));
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({
    id: 'a1',
    state: 'running',
    commands: [{ name: 'compact', description: 'Compact', hint: null }],
    info: { title: null, updatedAt: null, usage: { used: 170000, size: 200000, cost: null } },
    timeline: history,
  })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const log = panel.getByRole('log');
  const distance = () => log.evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight);
  await expect(panel.locator('[data-item-id="h39"]')).toBeVisible();
  const chip = panel.locator('[data-acp-context-chip]');
  await expect(chip).toBeVisible();
  // The near-limit notice is a chip on the action row, not a row above the input.
  await expect(panel.locator('[data-acp-actions] [data-acp-context-notice]')).toHaveCount(1);

  await log.evaluate((node) => { node.scrollTop = Math.round(node.scrollHeight / 2); node.dispatchEvent(new Event('scroll')); });
  const jump = panel.locator('[data-acp-jump-latest]');
  await expect(jump).toBeVisible();
  // It lives in the float dock between the timeline and the rows under it, not in the log.
  await expect(panel.locator('[data-acp-float-dock] [data-acp-jump-latest]')).toHaveCount(1);
  await expect(panel.locator('[data-acp-timeline-frame] [data-acp-jump-latest]')).toHaveCount(0);

  type Box = { x: number; y: number; width: number; height: number };
  const meets = (a: Box, b: Box) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
  const jumpBox = (await jump.boundingBox())!;
  const composerBox = (await panel.locator('[data-acp-composer]').boundingBox())!;
  const chipBox = (await chip.boundingBox())!;
  const logBox = (await log.boundingBox())!;
  expect(meets(jumpBox, composerBox)).toBe(false);
  expect(meets(jumpBox, chipBox)).toBe(false);
  expect(jumpBox.y + jumpBox.height).toBeLessThanOrEqual(composerBox.y);
  expect(jumpBox.y + jumpBox.height).toBeLessThanOrEqual(logBox.y + logBox.height + 1);
  // The pill is the topmost thing at its centre: nothing paints over it.
  const onTop = await jump.evaluate((node) => {
    const rect = node.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return !!hit && node.contains(hit);
  });
  expect(onTop).toBe(true);

  await jump.click();
  await expect.poll(distance).toBeLessThanOrEqual(2);
  await expect(jump).toHaveCount(0);
  // At the bottom the last line sits above where the pill floated: the tail clears it.
  const lastBottom = await panel.locator('[data-item-id="h39"]').evaluate((node) => node.getBoundingClientRect().bottom);
  expect(lastBottom).toBeLessThanOrEqual(jumpBox.y + 1);
});

test('an MCP call whose result came only in rawOutput shows that result, and a failed one says why on its line', async ({ page }) => {
  const input = JSON.stringify({ server: 'toolbox', tool: 'execute_sql', arguments: { sql: 'SELECT id FROM plan' } });
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'ready', directory: 'C:/work', timeline: [
    userMessage('u1', '查一下'),
    toolItem('q1', { title: 'mcp.toolbox.execute_sql', toolKind: 'execute', status: 'completed', rawInput: input, output: { text: 'id\n193729', error: false, truncated: false } }),
    toolItem('q2', { title: 'mcp.toolbox.execute_sql', toolKind: 'execute', status: 'failed', rawInput: input, output: { text: 'unable to execute query: Error 1146', error: true, truncated: false } }),
    turnItem('turn-1', 'end_turn'),
  ] as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const work = panel.locator('[data-acp-process]');
  await work.locator('[class*="processHead"] > button[aria-expanded]').click();
  const done = work.locator('[data-item-id="tool:q1"]');
  await done.locator('> button[aria-expanded]').click();
  const result = done.locator('[data-acp-tool-output]');
  await expect(result).toContainText('结果');
  await expect(result.locator('pre')).toHaveText('id\n193729');
  // The failed call names the error on its folded line and labels its result as a failure.
  const failed = work.locator('[data-item-id="tool:q2"]');
  await expect(failed.locator('> button[aria-expanded]')).toContainText('unable to execute query: Error 1146');
  await failed.locator('> button[aria-expanded]').click();
  await expect(failed.locator('[data-acp-tool-output]')).toHaveAttribute('data-error', 'true');
  await expect(failed.locator('[data-acp-tool-output]')).toContainText('调用失败');
});

test('a step shows its structured result first, names a path once and keeps the raw input folded', async ({ page }) => {
  await page.addInitScript(() => {
    const copied: string[] = [];
    Object.assign(window, { __copied: copied });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value: string) => { copied.push(value); } } });
  });
  const raw = JSON.stringify({ command: 'npm run build', cwd: 'C:/work', env: { CI: '1' } }, null, 2);
  const command = `npm run build --workspace src-tauri --features ${'very-long-feature-'.repeat(4)}`;
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'running', directory: 'C:/work', timeline: [
    userMessage('u1', '跑一下构建'),
    toolItem('t1', {
      title: command, toolKind: 'execute', status: 'in_progress', rawInput: raw,
      content: [{ type: 'diff', path: 'src/a.ts', oldText: 'one\ntwo\n', newText: 'one\n2\n', truncated: false }],
      // The same place reported three times, and once without a line: the diff names it.
      locations: [{ path: 'src/a.ts', line: null }, { path: 'src/a.ts', line: 2 }, { path: 'src/a.ts', line: 2 }],
    }),
  ] as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const step = panel.locator('[data-item-id="tool:t1"]');
  const toggle = step.locator('> button[aria-expanded]');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  // The step line stays one line and cuts the long command instead of wrapping it.
  const line = await toggle.locator('[data-mono]').evaluate((node) => ({ cut: node.scrollWidth > node.clientWidth + 1, one: node.getBoundingClientRect().height < 20, text: node.textContent }));
  expect({ cut: line.cut, one: line.one }).toEqual({ cut: true, one: true });
  expect(line.text).toBe(command);

  // Opening it: the structured result comes first, the whole command is there and copies.
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const title = step.locator('[data-acp-tool-title]');
  await expect(title.locator('code')).toHaveText(command);
  await title.getByRole('button', { name: '复制命令', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__copied.at(-1))).toBe(command);
  await expect(step.locator('[data-content="diff"]')).toBeVisible();
  // A path appears once: `src/a.ts:2` under the diff that already says `修改 src/a.ts`.
  const locations = step.getByRole('list', { name: '涉及的位置' });
  await expect(locations.getByRole('button')).toHaveCount(1);
  await expect(locations).toContainText('src/a.ts:2');
  await expect(locations).not.toContainText(/src\/a\.ts$/);

  // The agent's own input stays folded, and only rendering it when asked costs nothing before.
  const rawInput = step.locator('[data-acp-raw-input]');
  const rawToggle = rawInput.getByRole('button', { name: '原始输入', exact: true });
  await expect(rawToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(rawInput.locator('pre')).toHaveCount(0);
  await rawToggle.click();
  await expect(rawToggle).toHaveAttribute('aria-expanded', 'true');
  // Read as fields: one row per key, a string value as written, a nested value as JSON.
  await expect(rawInput.locator('dt')).toHaveText(['command', 'cwd', 'env']);
  await expect(rawInput.locator('dd pre').first()).toHaveText('npm run build');
  await expect(rawInput.locator('dd pre').last()).toHaveText(JSON.stringify({ CI: '1' }, null, 2));
  // The copy keeps the input exactly as the agent sent it.
  await rawInput.getByRole('button', { name: '复制原始输入', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__copied.at(-1))).toBe(raw);
});

test('a path inside the session directory reads relative on the step, the link and the diff; the whole path stays in reach', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'running', directory: 'C:\\work', timeline: [
    userMessage('u1', '看一下样式'),
    toolItem('r1', { title: 'read_file', toolKind: 'read', status: 'completed', locations: [{ path: 'C:\\work\\src\\a.css', line: 86 }] }),
    toolItem('r2', { title: 'read_shared', toolKind: 'read', status: 'completed', locations: [{ path: 'D:\\shared\\tokens.css', line: null }] }),
    toolItem('e1', { title: 'edit_file', toolKind: 'edit', status: 'in_progress', content: [{ type: 'diff', path: 'C:\\work\\src\\b.css', oldText: 'a\n', newText: 'b\n', truncated: false }] }),
  ] as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const read = panel.locator('[data-item-id="tool:r1"]');
  // The folded line names the place relative to the session; the hover text keeps it whole.
  const summary = read.getByText('src/a.css:86', { exact: true });
  await expect(summary).toBeVisible();
  await expect(summary).toHaveAttribute('title', 'C:\\work\\src\\a.css:86');
  // A place outside the session directory is never shortened.
  await expect(panel.locator('[data-item-id="tool:r2"]')).toContainText('D:\\shared\\tokens.css');

  // Opened, the link reads relative too, while opening it still targets the whole path.
  await read.getByRole('button', { name: /read_file/ }).click();
  const link = read.getByRole('list', { name: '涉及的位置' }).getByRole('button');
  await expect(link).toHaveText('src/a.css:86');
  await expect(link).toHaveAttribute('title', /C:\\work\\src\\a\.css:86/);

  // The diff heading says the change in words and sets only the path in mono.
  const edit = panel.locator('[data-item-id="tool:e1"]');
  if (await edit.locator('[data-content="diff"]').count() === 0) await edit.getByRole('button', { name: /edit_file/ }).click();
  const heading = edit.locator('[data-content="diff"]').getByRole('button', { expanded: true }).first();
  await expect(heading).toContainText('修改 src/b.css');
  await expect(heading.locator('[class*="diffPathName"]')).toHaveText('src/b.css');
  await expect(heading.locator('[class*="diffPath"][title]')).toHaveAttribute('title', 'C:\\work\\src\\b.css');
});

test('a step says how long it ran, counting while it runs and keeping the number once it ends', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'running', timeline: [
    userMessage('u1', '跑测试'),
    toolItem('t1', { title: 'npm test', toolKind: 'execute', status: 'in_progress' }),
  ] as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const took = panel.locator('[data-item-id="tool:t1"] [data-acp-took]');
  await expect(took).toBeVisible();
  // A running call counts up; it does not claim a number it cannot know.
  await expect.poll(async () => Number(await took.getAttribute('data-acp-took')), { timeout: 6000 }).toBeGreaterThanOrEqual(1);
  await expect(took).toHaveText(/^\d+s$/);
  await send(page, { sessionId: 'a1', seq: 2, kind: 'tool', call: toolCall('t1', { title: 'npm test', toolKind: 'execute', status: 'completed' }) });
  await expect(panel.locator('[data-item-id="tool:t1"]')).toHaveAttribute('data-step-status', 'completed');
  const settled = await took.getAttribute('data-acp-took');
  expect(Number(settled)).toBeGreaterThanOrEqual(1);
  expect(await took.getAttribute('title')).toContain('耗时');
  // A deliberate window: a settled call must not keep counting after it ended.
  await page.waitForTimeout(1500);
  await expect(took).toHaveAttribute('data-acp-took', settled!);
});

test('the work process clock advances without events, catches up on return and settles interrupted steps', freshPage('page.clock'), async ({ page }) => {
  await page.clock.install();
  await installAcpMock(page, { conversations: [
    snapshot({ id: 'a1', state: 'running', timeline: [
      userMessage('u1', '执行检查'),
      toolItem('t1', { toolKind: 'execute', status: 'in_progress' }),
    ] as any }),
    snapshot({ id: 'a2' }),
  ] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const process = panel.locator('[data-acp-process]');
  const duration = process.locator('[data-acp-process-time]');
  const step = process.locator('[data-acp-took]');
  await expect(step).toBeVisible();
  await page.clock.fastForward(190_000);
  await expect(duration).toHaveText(/^3m \d+s$/);

  await page.locator('[role="tab"][data-session-id="a2"]').click();
  await expect(process).toHaveCount(0);
  await page.clock.fastForward(3_600_000);
  await page.locator('[role="tab"][data-session-id="a1"]').click();
  await expect(duration).toHaveText(/^1h 3m \d+s$/);
  const resumed = await duration.innerText();
  await page.clock.fastForward(2000);
  await expect(duration).not.toHaveText(resumed);

  await send(page, { sessionId: 'a1', seq: 2, kind: 'item', item: turnItem('turn-1', 'cancelled') });
  await expect(process).toHaveAttribute('data-state', 'interrupted');
  const settledStep = await step.innerText();
  const settledProcess = await duration.innerText();
  await page.clock.fastForward(65_000);
  await expect(step).toHaveText(settledStep);
  await expect(duration).toHaveText(settledProcess);
});

test('a kind opens its latest step across pages, counts stay in the header and changed files open their diff', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'ready', directory: 'C:/work', lastTurnReason: 'end_turn', timeline: [
    userMessage('u1', '改样式再跑测试'),
    thoughtItem('th0', '先看样式'),
    toolItem('r0', { title: '读取 src/a.css', toolKind: 'read', status: 'completed', locations: [{ path: 'src/a.css', line: 1 }] }),
    toolItem('e1', { title: '编辑 src/a.css', toolKind: 'edit', status: 'completed', content: [{ type: 'diff', path: 'src/a.css', oldText: 'a\n', newText: 'b\n', truncated: false }] }),
    toolItem('e2', { title: '编辑 b.css', toolKind: 'edit', status: 'completed', content: [{ type: 'diff', path: 'D:/elsewhere/b.css', oldText: 'a\n', newText: 'b\n', truncated: false }] }),
    toolItem('s1', { title: '搜索 .btn', toolKind: 'search', status: 'completed' }),
    toolItem('x1', { title: 'npm test', toolKind: 'execute', status: 'completed' }),
    toolItem('x2', { title: 'npm run build', toolKind: 'execute', status: 'completed' }),
    ...Array.from({ length: 200 }, (_, i) => toolItem('later' + i, { title: 'read ' + i, toolKind: 'read', status: 'completed' })),
    agentMessage('m1', '改好了。'),
    turnItem('turn-1', 'end_turn'),
  ] as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const work = panel.locator('[data-acp-process]');
  const toggle = work.locator('[class*="processHead"] > button[aria-expanded]');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  await expect(toggle).toContainText('执行 2');
  await expect(toggle).toContainText('读取 201');
  const execute = work.locator('[data-acp-process-jump="execute"]');
  await expect(execute).toContainText('执行');
  await expect(execute).toContainText('2');
  await execute.click();
  await expect(execute).toHaveAttribute('aria-pressed', 'true');
  // Clicking a kind chip filters steps in-place to show only matching items.
  await expect(work.locator('[data-item-id="tool:x2"]')).toBeVisible();
  await expect(work.locator('[data-item-id="tool:x1"]')).toBeVisible();
  await expect(work.locator('[data-item-id^="tool:r"]')).toHaveCount(0);
  // Clicking again clears the filter back to the full process list.
  await execute.click();
  await expect(execute).toHaveAttribute('aria-pressed', 'false');

  const changedFilesLink = work.locator('[data-acp-process-files-link]');
  await expect(changedFilesLink).toBeVisible();
  await changedFilesLink.click();
  const drawer = panel.locator('[data-acp-diff-drawer]');
  await expect(drawer).toBeVisible();
  await expect(drawer).toContainText('a.css');
  await expect(drawer.locator('[data-content="diff"]')).toBeVisible();
  // External open is triggered from the drawer header for files inside the session directory.
  await drawer.locator('[data-acp-diff-drawer-open-external]').click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.opens)).toEqual([['a1', 'src/a.css']]);

  // Switching to a file outside the session directory keeps its Diff viewable, reports an explicit error on external open,
  // and locates its edit step cleanly (auto-closing overlay when pane width < 1040px).
  await drawer.locator('[data-acp-diff-drawer-file="D:/elsewhere/b.css"]').click();
  await expect(drawer).toContainText('b.css');
  await drawer.locator('[data-acp-diff-drawer-open-external]').click();
  await expect(drawer.locator('[data-acp-diff-drawer-error]')).toBeVisible();
  await drawer.locator('[data-acp-diff-drawer-locate]').click();
  await expect(work.locator('[data-item-id="tool:e2"]')).toHaveAttribute('data-located', 'true');
  await expect(work.locator('[data-item-id="tool:e2"]')).toBeInViewport();
  if (await drawer.count()) {
    await drawer.press('Escape');
    await expect(drawer).toHaveCount(0);
  }
});

test('a short work process lists its steps without kind chips and keeps its changed files', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'ready', directory: 'C:/work', lastTurnReason: 'end_turn', timeline: [
    userMessage('u1', '改一下样式'),
    thoughtItem('th0', '先看样式'),
    toolItem('e1', { title: '编辑 src/styles/a.css', toolKind: 'edit', status: 'completed', content: [{ type: 'diff', path: 'C:/work/src/styles/a.css', oldText: 'a\n', newText: 'b\n', truncated: false }] }),
    agentMessage('m1', '改好了。'),
    turnItem('turn-1', 'end_turn'),
  ] as any })] });
  await openWorkbench(page);
  const work = panelOf(page).locator('[data-acp-process]');
  await work.locator('[class*="processHead"] > button[aria-expanded]').click();
  await expect(work.locator('[data-acp-process-jumps] [data-acp-process-jump]')).toHaveCount(0);
  // The changed files summarize into a compact inline link on the process header (R4),
  // opening the focused Diff overlay to inspect `a.css` in `src/styles`.
  const filesLink = work.locator('[data-acp-process-files-link]');
  await expect(filesLink).toBeVisible();
  await expect(filesLink).toContainText('改动 1 个文件');
  await filesLink.click();
  const drawer = panelOf(page).locator('[data-acp-diff-drawer]');
  await expect(drawer).toBeVisible();
  await expect(drawer).toContainText('a.css');
  await expect(drawer).toContainText('src/styles');
});

test('opening the earlier steps keeps the lines being read where they are', async ({ page }) => {
  const history = Array.from({ length: 40 }, (_, index) => agentMessage(`h${index}`, `第 ${index} 段较长的历史回复，用来撑满对话区域。`.repeat(3), { turnId: 'turn-0' }));
  const note = '这一步的判断说明，交代为什么先改样式。\n'.repeat(30);
  const steps = [
    ...Array.from({ length: 13 }, (_, index) => toolItem(`s${index}`, { title: `读取 src/f${index}.ts`, toolKind: 'read', status: 'completed', locations: [{ path: `src/f${index}.ts`, line: 1 }] })),
    { kind: 'message' as const, id: 'note', role: 'thought' as const, text: note, truncated: false, turnId: 'turn-1', subagent: null },
    ...Array.from({ length: 7 }, (_, index) => toolItem(`s${index + 13}`, { title: `读取 src/g${index}.ts`, toolKind: 'read', status: 'completed', locations: [{ path: `src/g${index}.ts`, line: 1 }] })),
  ];
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'running', timeline: [userMessage('u0', '整理历史'), ...history, userMessage('u1', '看这些文件'), ...steps] as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const log = panel.getByRole('log');
  const work = panel.locator('[data-acp-process]');
  // The short conversation has finished joining its rows above the viewport (idle slices).
  await expect(panel.locator('[data-acp-partial]')).toHaveCount(0);
  // Replies render their Markdown (a lazy chunk) before any position is taken. Under load
  // it can land after the log looked settled: each reply then grows by its paragraph margin
  // (538px in all), the scroll below is measured against the shorter layout, leaves the
  // earlier line under the viewport, and the click scrolls it back into view by itself.
  await expect(panel.locator('[data-item-id="h39"] [data-tone="chat"]')).toBeAttached();
  // The long note is opened, so the part below the earlier line is taller than the viewport.
  const noteStep = work.locator('[data-item-id="note"]');
  await noteStep.getByRole('button').first().click();
  await expect(noteStep).toHaveAttribute('data-open', 'true');
  const earlier = work.getByRole('button', { name: '更早的 13 步' });
  await expect(earlier).toBeVisible();
  // Every read below waits for the log to settle: the opened note is measured and the
  // follow has finished, so a reading and the action after it see the same layout.
  let lastLayout = '';
  const settled = () => expect.poll(async () => {
    const next = JSON.stringify(await log.evaluate((node) => [node.scrollTop, node.scrollHeight, node.clientHeight]));
    const same = next === lastLayout;
    lastLayout = next;
    return same;
  }).toBe(true);
  await settled();
  // Scroll so the earlier line sits near the top: what is being read is the steps below it.
  const buttonBox = (await earlier.boundingBox())!;
  const logBox = (await log.boundingBox())!;
  // An upward wheel first, as a reader's scroll starts, so the move counts as leaving the
  // bottom rather than as a layout shift that follow would undo.
  await log.evaluate((node, delta) => {
    node.dispatchEvent(new WheelEvent('wheel', { deltaY: -1, bubbles: true, cancelable: true }));
    node.scrollTop += delta;
    node.dispatchEvent(new Event('scroll'));
  }, buttonBox.y - logBox.y - 16);
  await expect(panel.locator('[data-acp-jump]')).toBeVisible();
  const lastStep = work.locator('[data-item-id="tool:s19"]');
  await settled();
  const before = (await lastStep.boundingBox())!;

  await earlier.click();
  await expect(work.locator('[data-item-id]')).toHaveCount(21);
  // The inserted steps take the room above; the line that was under the eyes stays put.
  await expect.poll(async () => Math.abs((await lastStep.boundingBox())!.y - before.y)).toBeLessThanOrEqual(1);
  // And it was the compensation, not the bottom pin: the reader was not following.
  await expect(panel.locator('[data-acp-jump]')).toBeVisible();
});

test('Markdown that lands after the reader scrolled up keeps the earlier steps where they are read', freshPage('holds the lazily loaded Markdown chunk, which a reused page may already have in memory'), async ({ page }) => {
  // R4, load-independent: the Markdown chunk is held until the reader has scrolled up, so
  // every reply above them grows by its paragraph margin while they read. The line they read
  // stays put, and opening the earlier steps afterwards keeps the steps below it in place.
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/assets/MarkdownView-*.js', async (route) => {
    await held;
    await route.continue();
  });
  const history = Array.from({ length: 40 }, (_, index) => agentMessage(`h${index}`, `第 ${index} 段较长的历史回复，用来撑满对话区域。`.repeat(3), { turnId: 'turn-0' }));
  const note = '这一步的判断说明，交代为什么先改样式。\n'.repeat(30);
  const steps = [
    ...Array.from({ length: 13 }, (_, index) => toolItem(`s${index}`, { title: `读取 src/f${index}.ts`, toolKind: 'read', status: 'completed', locations: [{ path: `src/f${index}.ts`, line: 1 }] })),
    { kind: 'message' as const, id: 'note', role: 'thought' as const, text: note, truncated: false, turnId: 'turn-1', subagent: null },
    ...Array.from({ length: 7 }, (_, index) => toolItem(`s${index + 13}`, { title: `读取 src/g${index}.ts`, toolKind: 'read', status: 'completed', locations: [{ path: `src/g${index}.ts`, line: 1 }] })),
  ];
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'running', timeline: [userMessage('u0', '整理历史'), ...history, userMessage('u1', '看这些文件'), ...steps] as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const log = panel.getByRole('log');
  const work = panel.locator('[data-acp-process]');
  const rendered = panel.locator('[data-item-id="h39"] [data-tone="chat"]');
  await expect(panel.locator('[data-acp-partial]')).toHaveCount(0);
  const noteStep = work.locator('[data-item-id="note"]');
  await noteStep.getByRole('button').first().click();
  await expect(noteStep).toHaveAttribute('data-open', 'true');
  const earlier = work.getByRole('button', { name: '更早的 13 步' });
  await expect(earlier).toBeVisible();
  let lastLayout = '';
  const settled = () => expect.poll(async () => {
    const next = JSON.stringify(await log.evaluate((node) => [node.scrollTop, node.scrollHeight, node.clientHeight]));
    const same = next === lastLayout;
    lastLayout = next;
    return same;
  }).toBe(true);
  await settled();
  // The replies still show their plain fallback.
  await expect(rendered).toHaveCount(0);
  const buttonBox = (await earlier.boundingBox())!;
  const logBox = (await log.boundingBox())!;
  await log.evaluate((node, delta) => {
    node.dispatchEvent(new WheelEvent('wheel', { deltaY: -1, bubbles: true, cancelable: true }));
    node.scrollTop += delta;
    node.dispatchEvent(new Event('scroll'));
  }, buttonBox.y - logBox.y - 16);
  await expect(panel.locator('[data-acp-jump]')).toBeVisible();
  await settled();
  const read = (await earlier.boundingBox())!;
  expect(read.y - logBox.y).toBeGreaterThan(0);
  // A deliberate window: for 150ms after the last scroll event the virtualizer counts the
  // reader as still scrolling up and, by design, does not fight that scroll by moving rows
  // above. The Markdown here lands once the reader has stopped and is reading.
  await page.waitForTimeout(300);

  // The Markdown lands: the replies above grow, the line being read does not move.
  const grownFrom = await log.evaluate((node) => node.scrollHeight);
  release();
  await expect(rendered).toBeAttached();
  await expect.poll(() => log.evaluate((node) => node.scrollHeight)).toBeGreaterThan(grownFrom);
  await settled();
  await expect.poll(async () => Math.abs((await earlier.boundingBox())!.y - read.y)).toBeLessThanOrEqual(1);
  await expect(panel.locator('[data-acp-jump]')).toBeVisible();

  // Opening the earlier steps keeps the steps below the line where they are.
  const lastStep = work.locator('[data-item-id="tool:s19"]');
  const before = (await lastStep.boundingBox())!;
  await earlier.click();
  await expect(work.locator('[data-item-id]')).toHaveCount(21);
  await expect.poll(async () => Math.abs((await lastStep.boundingBox())!.y - before.y)).toBeLessThanOrEqual(1);
  await expect(panel.locator('[data-acp-jump]')).toBeVisible();
});

test('opening the earlier steps while following stops following, so streaming output leaves them in place', async ({ page }) => {
  // R4: the reader at the bottom asks for the earlier steps; the steps that were on
  // screen keep their place, and output that keeps streaming does not pull them away.
  const steps = Array.from({ length: 20 }, (_, index) => toolItem(`s${index}`, { title: `读取 src/f${index}.ts`, toolKind: 'read', status: 'completed', locations: [{ path: `src/f${index}.ts`, line: 1 }] }));
  const history = Array.from({ length: 20 }, (_, index) => agentMessage(`h${index}`, `第 ${index} 段较长的历史回复，用来撑满对话区域。`.repeat(3), { turnId: 'turn-0' }));
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'running', timeline: [userMessage('u0', '整理历史'), ...history, userMessage('u1', '看这些文件'), ...steps] as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const log = panel.getByRole('log');
  const work = panel.locator('[data-acp-process]');
  await expect(panel.locator('[data-acp-partial]')).toHaveCount(0);
  const earlier = work.getByRole('button', { name: '更早的 12 步' });
  await expect(earlier).toBeInViewport();
  await expect(panel.locator('[data-acp-jump]')).toHaveCount(0);
  await expect.poll(() => log.evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight)).toBeLessThanOrEqual(2);
  const firstShown = work.locator('[data-item-id="tool:s12"]');
  const before = (await firstShown.boundingBox())!;

  await earlier.click();
  await expect(work.locator('[data-item-id]')).toHaveCount(20);
  await expect.poll(async () => Math.abs((await firstShown.boundingBox())!.y - before.y)).toBeLessThanOrEqual(1);
  // Output streams below the process: the steps being read stay where they are.
  let seq = 2;
  for (let index = 0; index < 8; index += 1) {
    await send(page, { sessionId: 'a1', seq: seq++, kind: 'chunk', messageId: 'live', role: 'agent', text: `第 ${index} 段输出，继续说明读取结果。\n\n`.repeat(3), truncated: false, turnId: 'turn-1', subagent: null });
  }
  await expect(panel.locator('[data-item-id="live"]')).toContainText('第 7 段输出');
  await page.waitForTimeout(200);
  expect(Math.abs((await firstShown.boundingBox())!.y - before.y)).toBeLessThanOrEqual(1);
  expect(await log.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
  await expect(panel.locator('[data-acp-jump]')).toBeVisible();
  // "Back to latest" follows again.
  await panel.locator('[data-acp-jump]').click();
  await expect.poll(() => log.evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight)).toBeLessThanOrEqual(2);
  await expect(panel.locator('[data-acp-jump]')).toHaveCount(0);
});

test('a diff heading takes the focus ring only from the keyboard', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'running', directory: 'C:/work', timeline: [
    userMessage('u1', '改一下 a.ts'),
    toolItem('t1', { title: '编辑 src/a.ts', toolKind: 'edit', status: 'in_progress', content: [{ type: 'diff', path: 'src/a.ts', oldText: 'one\n', newText: 'two\n', truncated: false }] }),
  ] as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const step = panel.locator('[data-item-id="tool:t1"]');
  await step.getByRole('button', { name: /编辑 src\/a\.ts/ }).click();
  const heading = step.locator('[data-content="diff"]').getByRole('button', { name: /修改 src\/a\.ts/ });
  const ring = () => heading.evaluate((node) => { const style = getComputedStyle(node); return { style: style.outlineStyle, width: parseFloat(style.outlineWidth) }; });
  // Reduced motion settles transitions at once; the click leaves no ring behind.
  await heading.click();
  await expect(heading).toBeFocused();
  await expect.poll(async () => (await ring()).style).toBe('none');
  // From the keyboard the same heading gets a thin, visible line.
  await page.keyboard.press('Tab');
  await expect(heading).not.toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(heading).toBeFocused();
  await expect.poll(ring).toEqual({ style: 'solid', width: 2 });
});

test('every tool kind has its glyph and words, completed calls fold, diffs, terminals and locations work', async ({ page }) => {
  const kinds = ['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other'];
  const words = ['读取', '编辑', '删除', '移动', '搜索', '执行', '思考', '获取', '切换模式', '其他'];
  const calls = kinds.map((kind, index) => toolItem(`k${index}`, { title: `工具 ${kind}`, toolKind: kind, status: 'in_progress' }));
  // A call without a kind or a title reads as the generic glyph and its call id.
  const bare = { ...toolItem('bare-call', { title: '' }), toolKind: undefined };
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1', state: 'running', directory: 'C:/work',
      timeline: [...calls, bare as any],
      terminals: [{ terminalId: 'term-1', command: 'npm test', cwd: 'C:/work', output: '\u001b[32mok\u001b[0m 3 passed\n', truncated: false, exitStatus: null, released: false, subagent: null, agentOwned: false }],
    })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  for (const [index, kind] of kinds.entries()) {
    const card = panel.locator(`[data-item-id="tool:k${index}"]`);
    await expect(card).toHaveAttribute('data-tool-kind', kind);
    await expect(card).toContainText(words[index]);
    await expect(card).toContainText('执行中');
    await expect(card.locator('button[aria-expanded]').first()).toHaveAttribute('aria-expanded', 'true');
  }
  const bareCard = panel.locator('[data-item-id="tool:bare-call"]');
  await expect(bareCard).toHaveAttribute('data-tool-kind', 'other');
  await expect(bareCard).toContainText('bare-call');
  await expect(bareCard).toContainText('等待执行');

  // One call id moves pending → running → completed in one place, title included; completed folds.
  let seq = 2;
  const edit = (extra: Record<string, unknown>) => send(page, { sessionId: 'a1', seq: seq++, kind: 'tool', call: toolCall('k1', { title: '工具 edit', toolKind: 'edit', ...extra }) });
  const diff = { type: 'diff', path: 'src/a.ts', oldText: 'one\ntwo\nthree\n', newText: 'one\n2\nthree\nfour\n', truncated: false };
  await edit({ status: 'pending', content: [diff], locations: [{ path: 'src/a.ts', line: 2 }, { path: 'D:/elsewhere/b.ts', line: null }] });
  const editCard = panel.locator('[data-item-id="tool:k1"]');
  await expect(editCard).toContainText('等待执行');
  await edit({ status: 'in_progress', title: '编辑 a.ts', content: [diff], locations: [{ path: 'src/a.ts', line: 2 }, { path: 'D:/elsewhere/b.ts', line: null }] });
  await expect(editCard).toContainText('编辑 a.ts');
  const diffView = editCard.locator('[data-content="diff"]');
  await expect(diffView).toContainText('修改 src/a.ts');
  await expect(diffView).toContainText('+2');
  await expect(diffView).toContainText('−1');
  await expect(diffView.locator('[data-op="insert"]')).toHaveCount(2);
  await expect(diffView.locator('[data-op="delete"]')).toHaveCount(1);
  // A location inside the directory opens through the host; one outside is only shown.
  await editCard.getByRole('button', { name: /src\/a\.ts:2/ }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.opens)).toEqual([['a1', 'src/a.ts:2']]);
  await expect(editCard.getByRole('button', { name: /elsewhere/ })).toHaveCount(0);
  await expect(editCard.locator('[data-outside]')).toContainText('D:/elsewhere/b.ts');

  await edit({ status: 'completed', title: '编辑 a.ts', content: [diff], locations: [{ path: 'src/a.ts', line: 2 }] });
  await expect(panel.locator('[data-item-id="tool:k1"]')).toHaveCount(1);
  const toggle = editCard.locator('button[aria-expanded]').first();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(editCard.getByRole('img', { name: '已完成' })).toBeVisible();
  await expect(editCard).toContainText('src/a.ts:2');
  await expect(editCard.locator('[data-content="diff"]')).toHaveCount(0);
  // The keyboard opens a folded card.
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(editCard.locator('[data-content="diff"]')).toBeVisible();

  // A failed call stays compact and folded by default, revealing what the agent reported on click (R4).
  await send(page, { sessionId: 'a1', seq: seq++, kind: 'tool', call: toolCall('k2', { title: '工具 delete', toolKind: 'delete', status: 'failed', content: [{ type: 'text', text: '权限不足：无法删除', truncated: false }] }) });
  const failed = panel.locator('[data-item-id="tool:k2"]');
  await expect(failed).toContainText('失败');
  const failedToggle = failed.locator('button[aria-expanded]').first();
  await expect(failedToggle).toHaveAttribute('aria-expanded', 'false');
  await failedToggle.click();
  await expect(failedToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(failed).toContainText('权限不足：无法删除');

  // An embedded terminal shows its live output without color codes, its exit and a stop.
  await send(page, { sessionId: 'a1', seq: seq++, kind: 'tool', call: toolCall('k5', { title: '工具 execute', toolKind: 'execute', status: 'in_progress', content: [{ type: 'terminal', terminalId: 'term-1' }] }) });
  const terminal = panel.locator('[data-item-id="tool:k5"] [data-content="terminal"]');
  await expect(terminal).toContainText('npm test');
  await expect(terminal).toContainText('ok 3 passed');
  await expect(terminal).not.toContainText('[32m');
  await expect(terminal).toContainText('运行中');
  await terminal.getByRole('button', { name: '终止' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.kills)).toEqual([['a1', 'term-1']]);
  await send(page, { sessionId: 'a1', seq: seq++, kind: 'terminalOutput', terminalId: 'term-1', text: 'stopped\n', dropped: 0, truncated: false, exitStatus: { exitCode: 1, signal: null }, released: false });
  await expect(terminal).toContainText('退出码 1');
  await expect(terminal).toContainText('stopped');
  await expect(terminal.getByRole('button', { name: '终止' })).toHaveCount(0);
});

test('a command the agent ran itself streams into its card read-only; a terminal without output says whether output is expected', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'running', directory: 'C:/work', timeline: [agentMessage('m0', '开始')] })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  await expect(panel.locator('[data-item-id="m0"]')).toBeVisible();
  let seq = 2;
  const tool = (callId: string, title: string, status: string) => send(page, { sessionId: 'a1', seq: seq++, kind: 'tool',
    call: toolCall(callId, { title, toolKind: 'execute', status, content: [{ type: 'terminal', terminalId: callId }] }) });
  const output = (terminalId: string, text: string, exitStatus: unknown = null, released = false) =>
    send(page, { sessionId: 'a1', seq: seq++, kind: 'terminalOutput', terminalId, text, dropped: 0, truncated: false, exitStatus, released });
  const agentTerminal = (terminalId: string, command: string) => send(page, { sessionId: 'a1', seq: seq++, kind: 'terminal',
    terminal: { terminalId, command, cwd: 'C:/work', output: '', truncated: false, exitStatus: null, released: false, subagent: null, agentOwned: true } });
  const open = async (callId: string, title: string) => {
    const toggle = panel.locator(`[data-item-id="tool:${callId}"]`).getByRole('button', { name: new RegExp(title) }).first();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  };

  // What the host makes of a pi-acp bash call: the record first, then the card, then output deltas and the exit.
  await agentTerminal('call-1', 'ls -la');
  await tool('call-1', 'ls -la', 'in_progress');
  const terminal = panel.locator('[data-item-id="tool:call-1"] [data-content="terminal"]');
  await expect(terminal).toHaveAttribute('data-agent-owned', 'true');
  await expect(terminal.locator('[data-terminal-state]')).toHaveText('等待输出');
  await expect(terminal).toContainText('运行中');
  await expect(terminal.getByRole('button', { name: '终止' })).toHaveCount(0);
  await output('call-1', 'line one\n');
  await output('call-1', 'line two\n');
  await expect(terminal.locator('pre')).toHaveText('line one\nline two\n');
  await expect(terminal.getByRole('button', { name: '终止' })).toHaveCount(0);
  await output('call-1', '', { exitCode: 0, signal: null }, true);
  await expect(terminal).toContainText('退出码 0');
  await tool('call-1', 'ls -la', 'completed');
  await expect(panel.locator('[data-item-id="tool:call-1"]')).toHaveAttribute('data-status', 'completed');
  await open('call-1', 'ls -la');
  await expect(terminal).toContainText('退出码 0');
  await expect(terminal.locator('pre')).toHaveText('line one\nline two\n');
  await expect(terminal.getByRole('button', { name: '终止' })).toHaveCount(0);

  // A finished command that printed nothing.
  await agentTerminal('call-2', 'true');
  await tool('call-2', 'true', 'in_progress');
  const quiet = panel.locator('[data-item-id="tool:call-2"] [data-content="terminal"]');
  await expect(quiet.locator('[data-terminal-state]')).toHaveText('等待输出');
  await output('call-2', '', { exitCode: 0, signal: null }, true);
  await expect(quiet).toContainText('退出码 0');
  await tool('call-2', 'true', 'completed');
  await expect(panel.locator('[data-item-id="tool:call-2"]')).toHaveAttribute('data-status', 'completed');
  await open('call-2', 'true');
  await expect(quiet).toContainText('退出码 0');
  await expect(quiet.locator('[data-terminal-state]')).toHaveText('没有输出');

  // A card whose terminal never arrived: waiting while it runs, nothing once it ended; never its id.
  await tool('call-9', 'make', 'in_progress');
  const missing = panel.locator('[data-item-id="tool:call-9"] [data-content="terminal"]');
  await expect(missing.locator('[data-terminal-state]')).toHaveText('等待输出');
  await expect(missing).not.toContainText('call-9');
  await tool('call-9', 'make', 'completed');
  await expect(panel.locator('[data-item-id="tool:call-9"]')).toHaveAttribute('data-status', 'completed');
  await open('call-9', 'make');
  await expect(missing.locator('[data-terminal-state]')).toHaveText('没有输出');
  await expect(missing).not.toContainText('call-9');
  await expect(panel).not.toContainText('输出暂不可用');
  expect(await page.evaluate(() => (window as any).__acpTest.kills)).toEqual([]);
});

test('an agent command whose call ended without an exit stops waiting; a dropped terminal record says its output was omitted', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'running', directory: 'C:/work', timeline: [agentMessage('m0', '开始')] })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  await expect(panel.locator('[data-item-id="m0"]')).toBeVisible();
  let seq = 2;
  const bash = (callId: string, status: string) => toolCall(callId, { title: `run ${callId}`, toolKind: 'execute', status, content: [{ type: 'terminal', terminalId: callId }] });
  const tool = (callId: string, status: string) => send(page, { sessionId: 'a1', seq: seq++, kind: 'tool', call: bash(callId, status) });
  const record = (terminalId: string, output = '') => ({ terminalId, command: `run ${terminalId}`, cwd: 'C:/work', output, truncated: false, exitStatus: null, released: false, subagent: null, agentOwned: true });
  const open = async (callId: string) => {
    const toggle = panel.locator(`[data-item-id="tool:${callId}"]`).getByRole('button', { name: new RegExp(`run ${callId}`) }).first();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  };
  // Events reach the view on the next frame; an update with no visible change waits for two.
  const frames = () => page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

  // The agent never reports an exit: once the call completes the card stops waiting,
  // even before the host's release reaches the view.
  await send(page, { sessionId: 'a1', seq: seq++, kind: 'terminal', terminal: record('quiet') });
  await tool('quiet', 'in_progress');
  const quiet = panel.locator('[data-item-id="tool:quiet"] [data-content="terminal"]');
  await expect(quiet.locator('[data-terminal-state]')).toHaveText('等待输出');
  await expect(quiet).toContainText('运行中');
  await tool('quiet', 'completed');
  await expect(panel.locator('[data-item-id="tool:quiet"]')).toHaveAttribute('data-status', 'completed');
  await open('quiet');
  await expect(quiet.locator('[data-terminal-state]')).toHaveText('没有输出');
  await expect(quiet).toContainText('已结束');
  await expect(quiet).not.toContainText('运行中');
  await expect(quiet).not.toContainText('等待输出');
  // The host's release without an exit status says the same.
  await send(page, { sessionId: 'a1', seq: seq++, kind: 'terminalOutput', terminalId: 'quiet', text: '', dropped: 0, truncated: false, exitStatus: null, released: true });
  await frames();
  await expect(quiet.locator('[data-terminal-state]')).toHaveText('没有输出');
  await expect(quiet).toContainText('已结束');

  // The host dropped two finished records past its retention bound: their cards stay,
  // the snapshot names them as omitted, and neither claims the command printed nothing.
  const timeline = [agentMessage('m0', '开始'), ...['old-1', 'old-2', 'kept', 'never'].map((id) => ({ kind: 'tool' as const, ...bash(id, 'completed') }))];
  const kept = { ...record('kept', 'still here\n'), exitStatus: { exitCode: 0, signal: null }, released: true };
  await page.evaluate(({ timeline, kept, seq }) => (window as any).__acpSessionState('a1', {
    timeline, terminals: [kept], omittedTerminalIds: ['old-1', 'old-2'], seq,
  }), { timeline, kept, seq: seq++ });
  // The snapshot replaces the timeline at once: the new cards are there, completed and folded.
  for (const id of ['old-1', 'old-2', 'kept', 'never']) {
    await expect(panel.locator(`[data-item-id="tool:${id}"]`)).toHaveAttribute('data-status', 'completed');
  }
  for (const id of ['old-1', 'old-2']) {
    await open(id);
    const card = panel.locator(`[data-item-id="tool:${id}"] [data-content="terminal"]`);
    await expect(card.locator('[data-terminal-state]')).toHaveAttribute('data-terminal-state', 'omitted');
    await expect(card).toContainText('较早的输出已省略');
    await expect(card).not.toContainText('没有输出');
    await expect(card).not.toContainText(id);
  }
  await open('kept');
  await expect(panel.locator('[data-item-id="tool:kept"] pre')).toHaveText('still here\n');
  // A card whose record never existed and was never dropped still says no output.
  await open('never');
  await expect(panel.locator('[data-item-id="tool:never"] [data-terminal-state]')).toHaveText('没有输出');
});

test('the plan follows its updates and disappears when empty; the title and usage follow the agent', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'running', timeline: [agentMessage('m1', '开始')] })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  await expect(panel.locator('[data-item-id="m1"]')).toBeVisible();
  await expect(panel.locator('[data-acp-plan]')).toHaveCount(0);
  await expect(panel.locator('[data-acp-usage]')).toHaveCount(0);
  const plan = (statuses: string[]) => statuses.map((status, index) => ({ content: `步骤 ${index + 1}`, priority: index === 0 ? 'high' : 'medium', status }));
  await send(page, { sessionId: 'a1', seq: 2, kind: 'plan', entries: plan(['in_progress', 'pending', 'pending']) });
  // Inspector starts closed by default (R6), so the pinned v1 Plan is immediately visible at the top;
  // opening Inspector deduplicates it into the Activity tab and closing restores it.
  await expect(panel.locator('[data-acp-inspector]')).toHaveCount(0);
  const panelPlan = panel.locator('[data-acp-plan]');
  await expect(panelPlan).toBeVisible();
  await page.locator('[data-tool="inspector"]').click();
  await panel.locator('[data-acp-inspector-tab="activity"]').click();
  await expect(panel.locator('[data-acp-inspector-section="plan"]')).toBeVisible();
  await expect(panel.locator('[data-acp-plan]')).toHaveCount(0);
  await panel.locator('[data-acp-inspector-close]').click();
  await expect(panelPlan).toContainText('计划 · 0/3');
  await expect(panelPlan.locator('li').nth(0)).toHaveAttribute('data-status', 'in_progress');
  await expect(panelPlan.locator('li').nth(0)).toContainText('进行中');
  await expect(panelPlan.locator('li').nth(0)).toContainText('高优先');
  // Folding an active plan keeps a single-line current step summary in the header.
  await panelPlan.locator('summary').click();
  await expect(panelPlan.locator('summary')).toContainText('当前：步骤 1');
  await panelPlan.locator('summary').click();
  await send(page, { sessionId: 'a1', seq: 3, kind: 'plan', entries: plan(['completed', 'completed', 'in_progress']) });
  await expect(panelPlan).toContainText('计划 · 2/3');
  await expect(panelPlan.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '2');
  await expect(panelPlan.locator('li').nth(1)).toContainText('已完成');
  await send(page, { sessionId: 'a1', seq: 4, kind: 'plan', entries: [] });
  await expect(panel.locator('[data-acp-plan]')).toHaveCount(0);

  // A reported title names the stage bar and the rail without repeating in the pane; usage shows
  // only once reported, in the input card and in K/M/B.
  await send(page, { sessionId: 'a1', seq: 5, kind: 'info', info: { title: '重构工具栏间距', updatedAt: null, usage: { used: 12000, size: 200000, cost: null } } });
  await expect(panel.locator('[data-acp-actions] [data-acp-usage]')).toHaveText(/^12K \/ 200K/);
  await expect(panel.locator('[data-acp-usage]')).toHaveCount(1);
  await expect(panel.locator('[data-acp-body]')).not.toContainText('重构工具栏间距');
  await expect(page.locator('[data-session-id="a1"]').first()).toContainText('重构工具栏间距');
  await expect(page.getByRole('heading', { name: /重构工具栏间距/ }).first()).toBeVisible();
});

test('cards wait near their tool, the pending bar locates them, grants revoke and YOLO records stay visible', async ({ page }) => {
  const permission = { requestId: 'r1', turnId: 'turn-1', options: [{ optionId: 'allow', name: '允许一次', kind: 'allow_once' }, { optionId: 'reject', name: '拒绝', kind: 'reject_once' }] };
  const access = { kind: 'access', id: 'access-1', accessKind: 'read', path: 'D:/outside/notes.md', detail: null, decision: 'pending', requestId: 'access-1-request', diff: null, turnId: 'turn-1', subagent: null };
  const history = Array.from({ length: 24 }, (_, index) => agentMessage(`h${index}`, `历史回复 ${index}。`.repeat(6)));
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1', state: 'waiting_permission', grants: ['write'],
      timeline: [toolItem('c1', { title: '写入 src/a.ts', toolKind: 'edit', permission }), access as any, ...history],
      pending: ['r1', 'access-1-request'],
    })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  // Pending approvals unify in the bottom Action Dock while timeline items keep compact waiting receipts.
  const dock = panel.locator('[data-acp-ask-dock="expanded"]');
  await expect(dock).toBeVisible();
  await expect(dock).toContainText('待处理（2）');
  await expect(panel.locator('[role="log"] [data-item-id="tool:c1"] [data-acp-dock-receipt="r1"]')).toBeAttached();
  // The sidebar counts this conversation as waiting for approval.
  await expect(page.locator('[data-session-id="a1"]').first()).toContainText('等待批准');

  // "View context" jumps to the first waiting item in the timeline.
  await dock.locator('[data-acp-ask-context]').click();
  await expect(panel.locator('[role="log"] [data-item-id="tool:c1"]')).toBeInViewport();
  // Switching to the second pending tab shows the directory access approval and jumps to its timeline anchor.
  await dock.getByRole('tab').nth(1).click();
  const card = dock.getByRole('group', { name: '需要你的审批：读取会话目录外的文件' });
  await expect(card).toBeVisible();
  await expect(card).toContainText('D:/outside/notes.md');
  await dock.locator('[data-acp-ask-context]').click();
  await expect(panel.locator('[role="log"] [data-item-id="access-1"]')).toBeInViewport();
  // Keyboard answers the card: Tab to "allow for this session", Enter.
  await card.getByRole('button', { name: '允许一次' }).focus();
  await expect(card.getByRole('button', { name: '允许一次' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(card.getByRole('button', { name: '本会话都允许读取' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.accessAnswers)).toEqual([['a1', 'access-1-request', 'session']]);
  await send(page, { sessionId: 'a1', seq: 2, kind: 'item', item: { ...access, decision: 'allowed_session', requestId: null } });
  await send(page, { sessionId: 'a1', seq: 3, kind: 'pending', pending: ['r1'] });
  await expect(card).toHaveCount(0);
  await expect(panel.locator('[role="log"] [data-item-id="access-1"]')).toContainText('已允许（本会话）');
  await expect(dock).toContainText('待处理（1）');

  // The session grant is a shield in the input card that revokes itself.
  const grant = panel.locator('[data-acp-actions]').getByRole('button', { name: '撤销本会话的写入放行' });
  await expect(grant).toHaveAttribute('title', /本会话已放行写入/);
  await expect(grant).toContainText('写入');
  await grant.click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.revokes)).toEqual([['a1', ['write']]]);
  await page.evaluate(() => (window as any).__acpSessionState('a1', { grants: [], pending: ['r1'], seq: 4 }));
  await expect(panel.locator('[data-badge="grant"]')).toHaveCount(0);

  // Answering the last card clears the Action Dock.
  await dock.getByRole('group', { name: '写入 src/a.ts' }).getByRole('button', { name: '允许一次' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.answers)).toEqual([['a1', 'r1', 'allow']]);
  await send(page, { sessionId: 'a1', seq: 5, kind: 'pending', pending: [] });
  await expect(panel.locator('[data-acp-ask-dock]')).toHaveCount(0);
});

test('a YOLO conversation shows its badge without single-pane duplication and records automatic approvals', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [
      snapshot({
        id: 'a1', mode: 'yolo', state: 'running', info: { title: 'YOLO 对话', updatedAt: null, usage: null },
        timeline: [
          { kind: 'access', id: 'access-1', accessKind: 'write', path: 'D:/outside/out.txt', detail: null, decision: 'yolo', requestId: null, diff: null, turnId: 'turn-1', subagent: null } as any,
          { kind: 'notice', id: 'n1', level: 'info', code: 'yolo_allowed', text: '已自动允许：运行 npm test（允许一次）', turnId: 'turn-1' },
          { kind: 'access', id: 'access-2', accessKind: 'write', path: 'C:/work/src/a.ts', detail: null, decision: 'inside', requestId: null, diff: { path: 'src/a.ts', oldText: 'a\n', newText: 'b\n', truncated: false, previousOmitted: false }, turnId: 'turn-1', subagent: null } as any,
          { kind: 'access', id: 'access-3', accessKind: 'write', path: 'D:/outside/gen.md', detail: null, decision: 'yolo', requestId: null, diff: { path: 'D:/outside/gen.md', oldText: null, newText: '# gen\n', truncated: false, previousOmitted: false }, turnId: 'turn-1', subagent: null } as any,
          { kind: 'access', id: 'access-4', accessKind: 'write', path: 'D:/outside/notes.md', detail: null, decision: 'allowed_once', requestId: null, diff: { path: 'D:/outside/notes.md', oldText: 'a\n', newText: 'b\n', truncated: false, previousOmitted: false }, turnId: 'turn-1', subagent: null } as any,
          { kind: 'access', id: 'access-5', accessKind: 'write', path: 'D:/outside/granted.md', detail: null, decision: 'granted', requestId: null, diff: { path: 'D:/outside/granted.md', oldText: 'a\n', newText: 'c\n', truncated: false, previousOmitted: false }, turnId: 'turn-1', subagent: null } as any,
        ],
      }),
      snapshot({ id: 'a2', mode: 'normal', info: { title: '普通对话', updatedAt: null, usage: null }, timeline: [agentMessage('m2', '普通的回答')] }),
    ],
  });
  await page.setViewportSize({ width: 1360, height: 820 });
  await openWorkbench(page);
  const panel = panelOf(page);
  // Single pane: stage bar holds the YOLO chip; the pane does not repeat it.
  await expect(page.getByRole('region', { name: '当前会话' }).locator('header [data-mode="yolo"]')).toBeVisible();
  await expect(panel.locator('[data-badge="yolo"]')).toHaveCount(0);
  await expect(panel.locator('[data-item-id="access-1"]')).toContainText('已自动允许（YOLO）');
  await expect(panel.locator('[data-item-id="access-1"]')).toContainText('D:/outside/out.txt');
  await expect(panel.locator('[data-item-id="n1"]')).toContainText('已自动允许：运行 npm test');
  // A write the host made keeps its diff and says who wrote it.
  const wrote = panel.locator('[data-item-id="access-2"]');
  await expect(wrote).toContainText('Codex 通过栖点写入 src/a.ts');
  await expect(wrote.locator('[data-op="insert"]')).toHaveCount(1);
  // The path reads once, in the diff heading; the decision is a badge there (R5).
  const occurrences = (text: string, needle: string) => text.split(needle).length - 1;
  expect(occurrences(await wrote.innerText(), 'src/a.ts')).toBe(1);
  await expect(wrote.locator('[data-content="diff"] [data-access-badge]')).toHaveText('会话目录内');
  await expect(wrote.locator('[data-access-badge]')).toHaveAttribute('data-tone', 'neutral');
  // A write outside the session directory keeps a warning tone, an unasked YOLO write a danger one.
  for (const [id, path, tone, decision] of [
    ['access-3', 'D:/outside/gen.md', 'danger', '已自动允许（YOLO）'],
    ['access-4', 'D:/outside/notes.md', 'warning', '已允许一次'],
    ['access-5', 'D:/outside/granted.md', 'warning', '已按本会话放行自动允许'],
  ] as const) {
    const outside = panel.locator(`[data-item-id="${id}"]`);
    expect(occurrences(await outside.innerText(), path)).toBe(1);
    const badge = outside.locator('[data-content="diff"] [data-access-badge]');
    await expect(badge).toHaveAttribute('data-tone', tone);
    await expect(badge).toHaveText(`目录外 · ${decision}`);
    const color = await badge.evaluate((node) => getComputedStyle(node).color);
    const expected = await badge.evaluate((node, token) => {
      const probe = document.createElement('span');
      probe.style.color = `var(${token})`;
      node.parentElement!.appendChild(probe);
      const value = getComputedStyle(probe).color;
      probe.remove();
      return value;
    }, tone === 'danger' ? '--acp-failed' : '--acp-waiting');
    expect(color).toBe(expected);
  }
  await expect(panel.locator('[data-acp-pending]')).toHaveCount(0);
  // Split view: each pane's shared head names its own conversation, so the panes stay distinct
  // without a strip inside either; the YOLO state stays on the shared stage bar for the pane in front.
  await page.getByRole('button', { name: '分屏', exact: true }).first().click();
  const other = panelOf(page, 'a2');
  await expect(other).toBeVisible();
  await expect(panel.locator('[class*="paneHead"]')).toContainText('YOLO 对话');
  await expect(other.locator('[class*="paneHead"]')).toContainText('普通对话');
  await expect(other.locator('[class*="paneHead"]')).not.toContainText('YOLO 对话');
  await expect(panel.locator('[data-badge="yolo"]')).toHaveCount(0);
  await expect(other.locator('[data-badge="yolo"]')).toHaveCount(0);
  await expect(page.getByRole('region', { name: '当前会话' }).locator('header [data-mode="yolo"]')).toBeVisible();
});

// Horizontal fit does not depend on the theme; the light run covers it.
for (const theme of ['light'] as const) {
  test(`the conversation fits a 720px window and a split in the ${theme} theme`, async ({ page }) => {
    await page.setViewportSize({ width: 720, height: 720 });
    const busy = snapshot({
      id: 'a1', state: 'waiting_permission', directory: 'C:/work/a-very-long-directory-name-that-keeps-going/and-going-further',
      plan: [{ content: '一个很长的计划条目，'.repeat(6), priority: 'high', status: 'in_progress' }],
      info: { title: '一个很长很长的会话标题，'.repeat(4), updatedAt: null, usage: { used: 120000, size: 200000, cost: { amount: 0.42, currency: 'USD' } } },
      grants: ['read', 'write', 'execute'],
      timeline: [
        userMessage('u1', '请检查 ' + 'very-long-token-without-spaces-'.repeat(8)),
        agentMessage('m1', '```rust\nfn main() { println!("' + 'x'.repeat(240) + '"); }\n```\n\n| a | b |\n|---|---|\n| ' + 'long-cell-'.repeat(20) + ' | 2 |'),
        toolItem('c1', { title: '读取 ' + 'deep/'.repeat(30) + 'file.ts', toolKind: 'read', status: 'in_progress', rawInput: JSON.stringify({ path: 'deep/'.repeat(40) }), locations: [{ path: 'src/' + 'nested/'.repeat(30) + 'a.ts', line: 1 }], content: [{ type: 'diff', path: 'src/' + 'nested/'.repeat(30) + 'a.ts', oldText: 'a\n', newText: 'b'.repeat(300) + '\n', truncated: false }] }),
        { kind: 'access', id: 'access-1', accessKind: 'execute', path: 'D:/' + 'outside/'.repeat(30), detail: 'npm run ' + 'x'.repeat(200), decision: 'pending', requestId: 'access-1-request', diff: null, turnId: 'turn-1', subagent: null } as any,
      ],
      pending: ['access-1-request'],
    });
    await installAcpMock(page, { interaction: 'acp', theme, conversations: [busy, snapshot({ id: 'a2', timeline: [agentMessage('m2', '第二个对话')] })] });
    await openWorkbench(page);
    const panel = panelOf(page);
    await expect(panel).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    // Both expanded and minimized Action Dock deduplicate the waiting status pill (R5).
    await expect(panel.locator('[data-acp-ask-dock="expanded"]')).toBeVisible();
    await expect(panel.locator('[data-acp-status]')).toHaveCount(0);
    await panel.locator('[data-acp-ask-minimize]').click();
    await expect(panel.locator('[data-acp-ask-dock="minimized"]')).toBeVisible();
    await expect(panel.locator('[data-acp-status]')).toHaveCount(0);
    await panel.locator('[data-acp-ask-expand]').click();
    await noHorizontalOverflow(page);

    await page.setViewportSize({ width: 1360, height: 820 });
    await page.getByRole('button', { name: '分屏', exact: true }).first().click();
    await expect(panelOf(page, 'a2')).toBeVisible();
    await expect(panel).toBeVisible();
    await noHorizontalOverflow(page);
  });
}

test('consecutive completed lightweight tools fold into a summary group and break out when status or content changes', async ({ page }) => {
  // No prompt opens a round here (as in a replay without one, or a subagent's calls), so
  // there is no work process: the lightweight-call grouping still applies.
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1',
      state: 'running',
      timeline: [
        toolItem('g1', { title: '读取 package.json', toolKind: 'read', status: 'completed', locations: [{ path: 'package.json', line: null }] }),
        toolItem('g2', { title: '读取 tsconfig.json', toolKind: 'read', status: 'completed', locations: [{ path: 'tsconfig.json', line: null }] }),
        toolItem('g3', { title: '搜索 AcpTimeline', toolKind: 'search', status: 'completed', content: [{ type: 'text', text: '3 matches', truncated: false }] }),
        agentMessage('m1', '已经看完配置。'),
        toolItem('solo', { title: '读取 README.md', toolKind: 'read', status: 'completed' }),
      ],
    })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);

  // Consecutive completed lightweight tools (>= 2) collapse into one summary group; singleton stays standalone.
  const group = panel.locator('[data-acp-tool-group]');
  await expect(group).toHaveCount(1);
  await expect(group).toContainText('已完成 3 步');
  await expect(group).toContainText('读取 2');
  await expect(group).toContainText('搜索 1');
  await expect(panel.locator('[data-item-id="tool:g1"]')).toHaveCount(0);
  await expect(panel.locator('[data-item-id="tool:solo"]')).toHaveCount(1);

  // Expanding reveals each original tool card in order.
  const toggle = group.locator('button[aria-expanded]').first();
  await expect(toggle).toHaveAccessibleName('展开这 3 条工具步骤');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(toggle).toHaveAccessibleName('收起这 3 条工具步骤');
  await expect(panel.locator('[data-item-id="tool:g1"]')).toBeVisible();
  await expect(panel.locator('[data-item-id="tool:g2"]')).toBeVisible();
  await expect(panel.locator('[data-item-id="tool:g3"]')).toBeVisible();

  // If the middle tool transitions to failed, it breaks out of the group and leaves no 2+ run;
  // failed calls stay compact and folded by default, revealing their error text on click (R4).
  await send(page, { sessionId: 'a1', seq: 2, kind: 'tool', call: toolCall('g2', { title: '读取 tsconfig.json', toolKind: 'read', status: 'failed', content: [{ type: 'text', text: '读取失败', truncated: false }] }) });
  await expect(panel.locator('[data-acp-tool-group]')).toHaveCount(0);
  const failedCard = panel.locator('[data-item-id="tool:g2"]');
  await expect(failedCard).toHaveAttribute('data-status', 'failed');
  await expect(failedCard.locator('button[aria-expanded]').first()).toHaveAttribute('aria-expanded', 'false');
  await failedCard.locator('button[aria-expanded]').first().click();
  await expect(failedCard).toContainText('读取失败');
});

test('code wrap toggle, diff copy/line-numbers/incremental expand, thought preview and user message refill work', async ({ page }) => {
  await page.addInitScript(() => {
    const copied: string[] = [];
    Object.assign(window, { __copied: copied });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value: string) => { copied.push(value); } } });
  });
  const manyLines = Array.from({ length: 460 }, (_, index) => `line-${index + 1}`).join('\n') + '\n';
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1',
      state: 'ready',
      directory: 'C:/work',
      timeline: [
        userMessage('u1', '帮我重构工具栏样式'),
        toolItem('d1', {
          title: '更新 src/large.ts',
          toolKind: 'edit',
          status: 'in_progress',
          content: [{ type: 'diff', path: 'src/large.ts', oldText: null, newText: manyLines, truncated: false }],
        }),
        // After the reply has started: a thought and the rest of the reply, outside the
        // process (a thought right after the last tool call would join the process).
        agentMessage('m0', '先看一下现有写法。'),
        { kind: 'message', id: 'th1', role: 'thought', text: '先检查现有 token\n再替换像素值', truncated: false, turnId: 'turn-1', subagent: null },
        agentMessage('m1', '```ts\nconst veryLongVariableName = "hello world";\n```'),
      ],
    })],
  });
  await page.setViewportSize({ width: 1360, height: 820 });
  await openWorkbench(page);
  const panel = panelOf(page);

  // Wide viewport centers timeline content within the 860px reading column.
  const innerWidth = await panel.locator('[role="log"] > div').first().evaluate((node) => node.getBoundingClientRect().width);
  expect(innerWidth).toBeLessThanOrEqual(862);

  // Folded thought displays single-line preview and expands cleanly.
  const thought = panel.locator('[data-item-id="th1"]');
  await expect(thought.locator('summary')).toContainText('先检查现有 token');
  await thought.locator('summary').click();
  await expect(thought).toContainText('再替换像素值');

  // Code block wrap toggle flips aria-pressed and data-wrap.
  const codeBlock = panel.locator('[data-acp-code]');
  const wrapBtn = codeBlock.getByRole('button', { name: '自动换行', exact: true });
  await expect(wrapBtn).toHaveAttribute('aria-pressed', 'false');
  await wrapBtn.click();
  await expect(wrapBtn).toHaveAttribute('aria-pressed', 'true');
  await expect(codeBlock).toHaveAttribute('data-wrap', 'true');

  // Diff renders line numbers, copies updated text, opens inside-directory path, and expands remaining rows incrementally.
  // The edit is a step of the turn's process; the turn ended while it ran, so the
  // process stays open and the step says it was interrupted. Opening the step shows the diff.
  const step = panel.locator('[data-item-id="tool:d1"]');
  await expect(step).toHaveAttribute('data-step-status', 'interrupted');
  await step.getByRole('button', { name: /更新 src\/large\.ts/ }).click();
  const diff = panel.locator('[data-item-id="tool:d1"] [data-content="diff"]');
  await expect(diff.locator('[data-op="insert"]')).toHaveCount(400);
  await diff.getByRole('button', { name: '复制修改后内容', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__copied.at(-1))).toBe(manyLines);
  const showMore = diff.getByRole('button', { name: /展开更多行（剩余 60 行）/ });
  await expect(showMore).toBeVisible();
  await showMore.click();
  await expect(diff.locator('[data-op="insert"]')).toHaveCount(460);
  await expect(showMore).toHaveCount(0);

  // User message refill populates the composer draft without sending; ended conversation hides refill.
  const userMsg = panel.locator('[data-item-id="u1"]');
  await userMsg.hover();
  await userMsg.getByRole('button', { name: '回填到输入框', exact: true }).click();
  const input = panel.locator('[data-acp-composer] textarea');
  await expect(input).toHaveValue('帮我重构工具栏样式');
  await expect(input).toBeFocused();
  expect(await page.evaluate(() => (window as any).__acpTest.prompts)).toEqual([]);

  await page.evaluate(() => (window as any).__acpSessionState('a1', { state: 'closed', seq: 2 }));
  await expect(userMsg.getByRole('button', { name: '回填到输入框', exact: true })).toHaveCount(0);
});

/* R4 / R14: startup info, one name per round, quiet turn ends and the work process. */
const thoughtItem = (id: string, text: string, turnId = 'turn-1') => ({ kind: 'message' as const, id, role: 'thought' as const, text, truncated: false, turnId, subagent: null });
const turnItem = (turnId: string, reason: string) => ({ kind: 'turn' as const, id: `${turnId}-end`, turnId, reason });
const openFind = async (page: Page) => {
  await page.keyboard.press(`${process.platform === 'darwin' ? 'Meta' : 'Control'}+Shift+F`);
  const search = page.getByRole('region', { name: '当前会话' }).getByRole('searchbox', { name: '在对话内容中查找…', exact: true });
  await expect(search).toBeFocused();
  return search;
};

test('startup messages fold into one line, the agent is named once per round and a normal end says nothing', async ({ page }) => {
  const startup = agentMessage('s1', '## Context\n\n- AGENTS.md\n- docs/requirements\n\n## Extensions\n\n- pi-acp-bridge', { turnId: '' });
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'ready', lastTurnReason: 'end_turn', timeline: [
    startup,
    userMessage('u1', 'hi'),
    thoughtItem('th1', 'The user greets me.'),
    agentMessage('m1', 'Hello! What would you like to work on?\n\n## Next\n\nTell me the task.'),
    turnItem('turn-1', 'end_turn'),
  ] as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const log = panel.getByRole('log');
  await expect(panel.locator('[data-item-id="m1"]')).toContainText('Hello!');
  // The startup message is one folded line: its headings are not drawn until opened.
  const group = panel.locator('[data-acp-startup]');
  await expect(group).toHaveCount(1);
  await expect(group.getByRole('button', { name: /会话启动信息/ })).toHaveAttribute('aria-expanded', 'false');
  await expect(group).toContainText('Context');
  await expect(log.getByRole('heading', { name: 'Context' })).toHaveCount(0);
  // One name for the whole round, above its first agent content (the thought).
  await expect(log.locator('[data-acp-agent-head]')).toHaveCount(1);
  await expect(log.getByText('Codex', { exact: true })).toHaveCount(1);
  expect(await log.locator('[data-acp-agent-head], [data-item-id]').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-item-id') ?? 'head'))).toEqual(['u1', 'head', 'th1', 'm1', 'turn-1-end']);
  // A normal end draws neither a rule nor words.
  await expect(log).not.toContainText('本轮结束');
  await expect(panel.locator('[data-reason="end_turn"]')).toHaveText('');
  // Reply headings use quiet stepped hierarchy above body size, without a rule under them.
  const heading = panel.locator('[data-item-id="m1"]').getByRole('heading', { name: 'Next' });
  await expect(heading).toBeVisible();
  const body = panel.locator('[data-item-id="m1"] p').filter({ hasText: 'Tell me the task.' });
  const sizes = await Promise.all([heading, body].map((node) => node.evaluate((element) => parseFloat(getComputedStyle(element).fontSize))));
  expect(sizes[0]).toBeGreaterThan(sizes[1]);
  expect(sizes[0] - sizes[1]).toBeLessThanOrEqual(4);
  expect(await heading.evaluate((element) => getComputedStyle(element).borderBottomWidth)).toBe('0px');

  // Finding text inside the folded startup info opens it and highlights the match.
  const search = await openFind(page);
  await search.fill('Extensions');
  await expect(group.locator(':scope > button[aria-expanded]')).toHaveAttribute('aria-expanded', 'true');
  await expect(group.locator('mark').first()).toHaveText('Extensions');
  await expect(group.locator('[data-item-id="s1"]')).toHaveAttribute('data-find-hit', 'active');
  // Clicking the startup group's left collapse rail folds it cleanly.
  await group.locator('[data-acp-collapse-rail]').click();
  await expect(group.locator(':scope > button[aria-expanded]')).toHaveAttribute('aria-expanded', 'false');
});

test('a folded startup group holding the find match stays folded when virtualization remounts it', async ({ page }) => {
  // More than 80 segments (FULL_RENDER_MAX_SEGMENTS) turns on virtualization.
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'ready', timeline: [
    agentMessage('s1', '## Context\n\n- 启动查找锚点', { turnId: '' }),
    userMessage('u1', 'hi'),
    ...Array.from({ length: 120 }, (_, index) => agentMessage(`r${index}`, `第 ${index} 段较长的回复，用来撑满对话区域。`.repeat(3))),
  ] as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const log = panel.getByRole('log');
  const group = panel.locator('[data-acp-startup]');
  const toggle = group.locator(':scope > button[aria-expanded]');
  await expect(panel.locator('[data-item-id="r119"]')).toBeVisible();

  const search = await openFind(page);
  await search.fill('启动查找锚点');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  // Focus leaves the toggle, so nothing keeps the row mounted once it scrolls away.
  await search.focus();

  await log.evaluate((node) => { node.scrollTop = node.scrollHeight; node.dispatchEvent(new Event('scroll')); });
  await expect(group).toHaveCount(0);
  await log.evaluate((node) => { node.scrollTop = 0; node.dispatchEvent(new Event('scroll')); });
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');

  // A deliberate step still reveals it again.
  await search.press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(group.locator('mark').first()).toHaveText('启动查找锚点');
});

test('a stopped turn ends with a quiet mark, a failed one still explains itself', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'ready', lastTurnReason: 'failed', timeline: [
    userMessage('u1', '先停一下'),
    agentMessage('m1', '好的，正在读取……'),
    turnItem('turn-1', 'cancelled'),
    { ...userMessage('u2', '再试一次'), turnId: 'turn-2' },
    { kind: 'notice', id: 'n2', level: 'error', code: 'prompt_failed', text: 'agent 未能完成本轮：网络错误', turnId: 'turn-2' },
    turnItem('turn-2', 'failed'),
  ] as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const stopped = panel.locator('[data-reason="cancelled"]');
  await expect(stopped).toHaveText('已停止');
  // No rule across the column and a quieter color than the reply.
  const style = await stopped.evaluate((node) => ({
    before: getComputedStyle(node, '::before').content,
    after: getComputedStyle(node, '::after').content,
    color: getComputedStyle(node).color,
    width: node.getBoundingClientRect().width,
    column: node.parentElement!.getBoundingClientRect().width,
  }));
  expect(style.before).toBe('none');
  expect(style.after).toBe('none');
  expect(style.width).toBeLessThan(style.column / 2);
  const reply = await panel.locator('[data-item-id="m1"] [class*="agentBody"]').evaluate((node) => getComputedStyle(node).color);
  expect(style.color).not.toBe(reply);
  await expect(panel.locator('[data-reason="failed"]')).toContainText('本轮未完成');
  await expect(panel.locator('[data-reason="failed"]')).toContainText('网络错误');
  await expect(panel.locator('[data-reason="failed"] svg').first()).toBeVisible();
  // Unified failed-turn card merges the prompt_failed notice into one card instead of two stacked error banners.
  await expect(panel.locator('[data-code="prompt_failed"]')).toHaveCount(1);
  await expect(panel.locator('[data-reason="failed"] [data-code="prompt_failed"]')).toHaveCount(1);
});

test('a running turn shows its work as compact steps and folds into a summary when it ends', async ({ page }) => {
  // Five thoughts, six executions, one read and one interim note, then the reply.
  const timeline = [
    userMessage('u1', '把 R13 补进需求，然后跑一遍检查'),
    thoughtItem('th0', '先看需求文档的结构'),
    toolItem('x0', { title: 'git status', toolKind: 'execute', status: 'completed' }),
    thoughtItem('th1', '需要确认 R13 的编号'),
    toolItem('r0', { title: '读取 docs/requirements.md', toolKind: 'read', status: 'completed' }),
    toolItem('x1', { title: 'rg -n R13 docs', toolKind: 'execute', status: 'completed' }),
    thoughtItem('th2', '编号没有冲突'),
    toolItem('x2', { title: 'node scripts/check.mjs', toolKind: 'execute', status: 'completed' }),
    agentMessage('note', 'Now I\'ll add R13 to the requirement.'),
    thoughtItem('th3', '写完后跑测试'),
    toolItem('x3', { title: 'npm run lint', toolKind: 'execute', status: 'completed' }),
    toolItem('x4', { title: 'npm test', toolKind: 'execute', status: 'completed' }),
    thoughtItem('th4', '最后构建一次'),
    toolItem('x5', { title: 'npm run build', toolKind: 'execute', status: 'in_progress' }),
  ];
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'running', timeline: timeline as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const log = panel.getByRole('log');
  const work = panel.locator('[data-acp-process]');
  const toggle = work.locator('[class*="processHead"] > button[aria-expanded]');
  await expect(work).toHaveAttribute('data-state', 'running');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  // The newest eight steps show; five older ones fold into one line.
  await expect(work.locator('[data-item-id]')).toHaveCount(8);
  const earlier = work.getByRole('button', { name: '更早的 5 步' });
  await expect(earlier).toBeVisible();
  // One line per step, no card frame, and no "completed" words.
  const step = work.locator('[data-item-id="tool:x3"]');
  expect(await step.evaluate((node) => getComputedStyle(node).borderTopWidth)).toBe('0px');
  expect((await step.boundingBox())!.height).toBeLessThan(32);
  await expect(work).not.toContainText('已完成');
  await expect(step.getByRole('img', { name: '已完成' })).toHaveCount(1);
  // The command reads in a monospace face and only the newest step shows activity.
  expect(await step.locator('[data-mono]').evaluate((node) => getComputedStyle(node).fontFamily)).toMatch(/mono|consol|courier/i);
  await expect(work.locator('[data-active]')).toHaveCount(1);
  await expect(work.locator('[data-item-id="tool:x5"] [data-active]')).toContainText('执行中');
  // What the turn does now is said once, in the status line above the input.
  await expect(work.locator('[data-acp-activity]')).toHaveCount(0);
  await expect(panel.locator('[data-acp-status] [data-acp-activity="running"]')).toHaveText('正在执行 npm run build');
  await expect(panel.locator('[data-acp-status]')).not.toContainText('等待 Codex 回复');
  // The interim note is a plain line of the process, without the agent's name.
  await expect(work.locator('[data-item-id="note"]')).toHaveText('Now I\'ll add R13 to the requirement.');
  await expect(log.locator('[data-acp-agent-head]')).toHaveCount(1);
  await expect(work.locator('[data-acp-agent-head]')).toHaveCount(0);
  // The folded earlier steps open on request.
  await earlier.click();
  await expect(work.locator('[data-item-id]')).toHaveCount(13);

  // The turn ends: the last call completes, the reply streams, the turn ends normally.
  await send(page, { sessionId: 'a1', seq: 2, kind: 'tool', call: toolCall('x5', { title: 'npm run build', toolKind: 'execute', status: 'completed' }) });
  await send(page, { sessionId: 'a1', seq: 3, kind: 'chunk', messageId: 'reply', role: 'agent', text: 'R13 已补进需求，检查和构建都通过了。', truncated: false, turnId: 'turn-1', subagent: null });
  await expect(panel.locator('[data-acp-activity="replying"]')).toHaveText('正在回复');
  await send(page, { sessionId: 'a1', seq: 4, kind: 'item', item: turnItem('turn-1', 'end_turn') });
  // The host's own snapshot of the ended turn arrives too.
  const ended = [...timeline.slice(0, -1), toolItem('x5', { title: 'npm run build', toolKind: 'execute', status: 'completed' }), agentMessage('reply', 'R13 已补进需求，检查和构建都通过了。'), turnItem('turn-1', 'end_turn')];
  await page.evaluate((timeline) => (window as any).__acpSessionState('a1', { state: 'ready', lastTurnReason: 'end_turn', timeline, seq: 5 }), ended);
  await expect(work).toHaveAttribute('data-state', 'ended');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toHaveText(/^工作过程 · 12 步：执行 6 · 读取 1 · 思考 5( · \d+s)?$/);
  await expect(work.locator('[data-item-id]')).toHaveCount(0);
  await expect(panel.locator('[data-acp-activity]')).toHaveCount(0);
  const reply = panel.locator('[data-item-id="reply"]');
  await expect(reply).toContainText('R13 已补进需求');
  await expect(reply.locator('[data-acp-agent-head]')).toHaveCount(0);
  await expect(log.locator('[data-acp-agent-head]')).toHaveCount(1);
  // The reader may open the whole process again, all steps at once.
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(work.locator('[data-item-id]')).toHaveCount(13);
});

test('a failed step stays hidden behind the folded summary badge and folds by default once expanded', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'ready', lastTurnReason: 'end_turn', timeline: [
    userMessage('u1', '修一下样式再跑测试'),
    thoughtItem('th0', '先改样式'),
    toolItem('e1', { title: '编辑 a.css', toolKind: 'edit', status: 'completed', content: [{ type: 'diff', path: 'src/a.css', oldText: 'a', newText: 'b', truncated: false }] }),
    toolItem('f1', { title: 'npm test', toolKind: 'execute', status: 'failed', content: [{ type: 'text', text: '2 tests failed', truncated: false }] }),
    agentMessage('m1', '测试有两个失败，需要你看一下。'),
    turnItem('turn-1', 'end_turn'),
  ] as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const work = panel.locator('[data-acp-process]');
  const toggle = work.locator('[class*="processHead"] > button[aria-expanded]');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toContainText('工作过程 · 3 步');
  await expect(toggle).toContainText('1 个失败');
  // The changed-files strip under the summary counts the files; the summary does not repeat it.
  await expect(toggle).not.toContainText('改动 1 个文件');
  await expect(work).toContainText('改动 1 个文件');
  // Collapsed process hides all steps (including failed ones) outside the fold (R4).
  await expect(work.locator('[data-acp-process-failures]')).toHaveCount(0);
  await expect(work.locator('[data-item-id="tool:f1"]')).toHaveCount(0);
  await expect(work.locator('[data-item-id="tool:e1"]')).toHaveCount(0);
  await expect(panel.locator('[data-item-id="m1"]')).toContainText('测试有两个失败');

  // Expanding the process reveals the failed step in compact collapsed state; clicking opens its output.
  await toggle.click();
  const failed = work.locator('[data-item-id="tool:f1"]');
  await expect(failed).toBeVisible();
  await expect(failed).toContainText('失败');
  await expect(failed).not.toHaveAttribute('data-open', 'true');
  await failed.locator('button[aria-expanded]').click();
  await expect(failed).toHaveAttribute('data-open', 'true');
  await expect(failed).toContainText('2 tests failed');
});

test('the pending bar shows only while a waiting card is out of sight, and brings it back', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  const permission = { requestId: 'r1', turnId: 'turn-1', options: [{ optionId: 'allow', name: '允许一次', kind: 'allow_once' }, { optionId: 'reject', name: '拒绝', kind: 'reject_once' }] };
  const history = Array.from({ length: 24 }, (_, index) => agentMessage(`h${index}`, `历史回复 ${index}。`.repeat(6)));
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'waiting_permission', pending: ['r1'], timeline: [
    ...history,
    userMessage('u1', '改一下 a.ts'),
    toolItem('c2', { title: '写入 src/a.ts', toolKind: 'edit', status: 'pending', permission }),
  ] as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const dock = panel.locator('[data-acp-ask-dock="expanded"]');
  const receipt = panel.locator('[role="log"] [data-item-id="tool:c2"] [data-acp-dock-receipt="r1"]');
  const log = panel.getByRole('log');
  // Approval stays focused in the bottom Action Dock with no duplicate pending bar.
  await expect(dock).toBeVisible();
  await expect(receipt).toBeInViewport();
  await expect(panel.locator('[data-acp-pending]')).toHaveCount(0);
  // Scrolling away keeps the Action Dock accessible; "View context" scrolls back to the receipt.
  await log.evaluate((node) => { node.scrollTop = 0; node.dispatchEvent(new Event('scroll')); });
  await expect(receipt).not.toBeInViewport();
  await expect(dock).toBeVisible();
  await dock.locator('[data-acp-ask-context]').click();
  await expect(receipt).toBeInViewport();
  // Minimizing the dock collapses it cleanly, and clicking the timeline receipt's "去处理" re-expands it.
  await dock.locator('[data-acp-ask-minimize]').click();
  await expect(panel.locator('[data-acp-ask-dock="minimized"]')).toContainText('待处理（1）');
  await receipt.locator('[data-acp-receipt-focus]').click();
  await expect(dock).toBeVisible();
});

test('the pending bar walks three far-apart waiting cards in order without skipping one', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  const permission = (requestId: string) => ({ requestId, turnId: 'turn-1', options: [{ optionId: 'allow', name: '允许一次', kind: 'allow_once' }, { optionId: 'reject', name: '拒绝', kind: 'reject_once' }] });
  const history = (prefix: string) => Array.from({ length: 16 }, (_, index) => agentMessage(`${prefix}${index}`, `历史回复 ${prefix}${index}。`.repeat(6)));
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'waiting_permission', pending: ['ra', 'rb', 'rc'], timeline: [
    toolItem('ca', { title: '写入 src/a.ts', toolKind: 'edit', status: 'pending', permission: permission('ra') }),
    ...history('x'),
    toolItem('cb', { title: '写入 src/b.ts', toolKind: 'edit', status: 'pending', permission: permission('rb') }),
    ...history('y'),
    toolItem('cc', { title: '写入 src/c.ts', toolKind: 'edit', status: 'pending', permission: permission('rc') }),
    ...history('z'),
  ] as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const dock = panel.locator('[data-acp-ask-dock="expanded"]');
  const receiptOf = (id: string) => panel.locator(`[role="log"] [data-item-id="tool:${id}"]`);
  await expect(dock).toContainText('待处理（3）');
  // Switching tabs walks all three waiting items in timeline order and jumps to each context without skipping one.
  const targets = [
    { index: 0, id: 'ca', title: '写入 src/a.ts' },
    { index: 1, id: 'cb', title: '写入 src/b.ts' },
    { index: 2, id: 'cc', title: '写入 src/c.ts' },
    { index: 0, id: 'ca', title: '写入 src/a.ts' },
  ];
  for (const target of targets) {
    await dock.getByRole('tab').nth(target.index).click();
    await expect(dock.getByRole('group', { name: target.title })).toBeVisible();
    await dock.locator('[data-acp-ask-context]').click();
    await expect(receiptOf(target.id)).toBeInViewport();
  }
});

test('a waiting card showing only a sliver at the edge of the log still counts as out of sight', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  const permission = { requestId: 'r1', turnId: 'turn-1', options: [{ optionId: 'allow', name: '允许一次', kind: 'allow_once' }, { optionId: 'reject', name: '拒绝', kind: 'reject_once' }] };
  const history = Array.from({ length: 24 }, (_, index) => agentMessage(`h${index}`, `历史回复 ${index}。`.repeat(6)));
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'waiting_permission', pending: ['r1'], timeline: [
    ...history,
    userMessage('u1', '改一下 a.ts'),
    toolItem('c2', { title: '写入 src/a.ts', toolKind: 'edit', status: 'pending', permission }),
  ] as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const dock = panel.locator('[data-acp-ask-dock="expanded"]');
  const receipt = panel.locator('[role="log"] [data-item-id="tool:c2"]');
  const log = panel.getByRole('log');
  await expect(dock).toBeVisible();
  await expect(receipt).toBeInViewport();
  // The short conversation has finished joining its rows above the viewport (idle slices).
  await expect(panel.locator('[data-acp-partial]')).toHaveCount(0);
  // Even when only a sliver of the tool row peeks into the log, the Action Dock stays fully visible and "View context" restores it.
  await log.evaluate((node, selector) => {
    const target = node.querySelector<HTMLElement>(selector)!;
    const box = node.getBoundingClientRect();
    const rect = target.getBoundingClientRect();
    node.scrollTop += rect.top - box.bottom + 6;
    node.dispatchEvent(new Event('scroll'));
  }, '[data-item-id="tool:c2"]');
  await expect(dock).toBeVisible();
  await dock.locator('[data-acp-ask-context]').click();
  await expect(receipt).toBeInViewport();
});

test('a waiting authorization card stays outside the running process and answers from the keyboard', async ({ page }) => {
  const permission = { requestId: 'r1', turnId: 'turn-1', options: [{ optionId: 'allow', name: '允许一次', kind: 'allow_once' }, { optionId: 'reject', name: '拒绝', kind: 'reject_once' }] };
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'waiting_permission', pending: ['r1'], timeline: [
    userMessage('u1', '改一下 a.ts'),
    thoughtItem('th0', '先读文件'),
    toolItem('r0', { title: '读取 a.ts', toolKind: 'read', status: 'completed' }),
    toolItem('c2', { title: '写入 src/a.ts', toolKind: 'edit', status: 'pending', permission }),
  ] as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const work = panel.locator('[data-acp-process]');
  await expect(work).toHaveCount(1);
  await expect(work.locator('[data-item-id="tool:r0"]')).toBeVisible();
  // The call that asks stays outside the running process, with a waiting receipt in the timeline and its decision in the Action Dock.
  await expect(work.locator('[data-item-id="tool:c2"]')).toHaveCount(0);
  await expect(panel.locator('[role="log"] [data-item-id="tool:c2"] [data-acp-dock-receipt="r1"]')).toBeVisible();
  const card = panel.locator('[data-acp-ask-dock="expanded"]').getByRole('group', { name: '写入 src/a.ts' });
  await expect(card).toBeVisible();
  // Both expanded and minimized Action Dock suppress the duplicate waiting status pill (R5).
  await expect(panel.locator('[data-acp-status]')).toHaveCount(0);
  await expect(panel.locator('[data-acp-pending]')).toHaveCount(0);
  await panel.locator('[data-acp-ask-minimize]').click();
  await expect(panel.locator('[data-acp-ask-dock="minimized"]')).toBeVisible();
  await expect(panel.locator('[data-acp-status]')).toHaveCount(0);
  await panel.locator('[data-acp-ask-expand]').click();
  await expect(card).toBeVisible();
  // The keyboard reaches its first answer; Enter answers it.
  await card.getByRole('button', { name: '允许一次' }).focus();
  await expect(card.getByRole('button', { name: '允许一次' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.answers)).toEqual([['a1', 'r1', 'allow']]);
  // Once answered, the call rejoins the process as a step.
  await send(page, { sessionId: 'a1', seq: 2, kind: 'tool', call: toolCall('c2', { title: '写入 src/a.ts', toolKind: 'edit', status: 'in_progress' }) });
  await send(page, { sessionId: 'a1', seq: 3, kind: 'pending', pending: [] });
  await expect(work.locator('[data-item-id="tool:c2"]')).toHaveAttribute('data-step', 'tool');
  await expect(panel.getByRole('group', { name: '写入 src/a.ts' })).toHaveCount(0);
});

test('an approval answers its one-off options by digit and Escape, never a lasting one, and never from the input', async ({ page }) => {
  const permission = { requestId: 'r1', turnId: 'turn-1', options: [
    { optionId: 'always', name: '总是允许', kind: 'allow_always' },
    { optionId: 'session', name: '本会话允许', kind: 'allow_session' },
    { optionId: 'allow', name: '允许一次', kind: 'allow_once' },
    { optionId: 'reject', name: '拒绝', kind: 'reject_once' },
  ] };
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'waiting_permission', pending: ['r1'], timeline: [
    userMessage('u1', '改一下 a.ts'),
    toolItem('c2', { title: '写入 src/a.ts', toolKind: 'edit', status: 'pending', permission }),
  ] as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const dock = panel.locator('[data-acp-ask-dock="expanded"]');
  const card = dock.locator('[data-card="permission"]');
  const answers = () => page.evaluate(() => (window as any).__acpTest.answers);
  await expect(card).toBeVisible();
  // Numbers follow the one-off options in order; lasting options (allow_always / allow_session) never get a digit or shortcut.
  const always = card.getByRole('button', { name: '总是允许', exact: true });
  const session = card.getByRole('button', { name: '本会话允许', exact: true });
  const once = card.getByRole('button', { name: '允许一次', exact: true });
  const reject = card.getByRole('button', { name: '拒绝', exact: true });
  await expect(always.locator('kbd')).toHaveCount(0);
  await expect(always).not.toHaveAttribute('aria-keyshortcuts', /.+/);
  await expect(session.locator('kbd')).toHaveCount(0);
  await expect(session).not.toHaveAttribute('aria-keyshortcuts', /.+/);
  await expect(once.locator('kbd')).toHaveText('1');
  await expect(reject.locator('kbd')).toHaveText('2');
  await expect(card.locator('kbd')).toHaveCount(2);

  // A digit typed in the input stays in the input.
  const input = panel.locator('[data-acp-composer] textarea');
  await input.focus();
  await page.keyboard.press('1');
  await expect(input).toHaveValue('1');
  // Deliberately waits: nothing may reach the host within this window.
  await page.waitForTimeout(150);
  expect(await answers()).toEqual([]);

  // With focus in the dock card, 1 answers the first one-off option by its own id, never a lasting one.
  await always.focus();
  await page.keyboard.press('1');
  await expect.poll(answers).toEqual([['a1', 'r1', 'allow']]);
  await expect(once).toBeEnabled();
  // 2 is the next one-off option; no digit reaches any lasting option.
  await once.focus();
  await page.keyboard.press('2');
  await expect.poll(answers).toEqual([['a1', 'r1', 'allow'], ['a1', 'r1', 'reject']]);
  await expect(once).toBeEnabled();
  await once.focus();
  await page.keyboard.press('3');
  // Escape minimizes the Action Dock without accidentally denying or cancelling the pending request.
  await page.keyboard.press('Escape');
  await expect(panel.locator('[data-acp-ask-dock="minimized"]')).toBeVisible();
  // Deliberately waits: Escape must never send null/deny to the host.
  await page.waitForTimeout(150);
  expect(await answers()).toEqual([['a1', 'r1', 'allow'], ['a1', 'r1', 'reject']]);
});

test('finding a command inside a folded process opens it and highlights the step', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'ready', lastTurnReason: 'end_turn', timeline: [
    userMessage('u1', '检查一下'),
    thoughtItem('th0', '跑检查'),
    toolItem('x0', { title: 'npm run lint-special', toolKind: 'execute', status: 'completed', rawInput: '{"command":"npm run lint-special"}' }),
    agentMessage('m1', '检查通过。'),
    turnItem('turn-1', 'end_turn'),
  ] as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const work = panel.locator('[data-acp-process]');
  const toggle = work.locator('[class*="processHead"] > button[aria-expanded]');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(panel.locator('[data-item-id="tool:x0"]')).toHaveCount(0);
  const search = await openFind(page);
  await search.fill('lint-special');
  await expect(page.getByRole('region', { name: '当前会话' }).getByRole('search')).toContainText('1 / 2');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const step = panel.locator('[data-item-id="tool:x0"]');
  await expect(step).toHaveAttribute('data-find-hit', 'active');
  await expect(step.locator('> button[aria-expanded]')).toHaveAttribute('aria-expanded', 'true');
  await expect(step.locator('mark').first()).toHaveText('lint-special');
  // The reader's own fold choice holds once find moves on.
  await search.press('Escape');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
});

test('a plan with its own id shows once, in the timeline, not twice', async ({ page }) => {
  const entries = [
    { content: '读代码', priority: 'high' as const, status: 'completed' as const },
    { content: '改代码', priority: 'medium' as const, status: 'in_progress' as const },
  ];
  const plan = planItem('p1', entries);
  // v2 keys plans by id: the plan is a timeline entry, and the pinned panel stays
  // out of the way so the same plan is never drawn twice.
  await installAcpMock(page, { conversations: [snapshot({
    id: 'a1',
    timeline: [userMessage('u1', '按计划改'), plan, agentMessage('m1', '已完成第一步。')] as any,
    plans: [plan] as any,
    plan: entries,
  })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  await expect(panel.locator('[data-acp-plan]')).toHaveCount(1);
  const item = panel.locator('[data-plan-id="p1"]');
  await expect(item).toHaveCount(1);
  await expect(item.locator('[data-acp-plan]')).toHaveCount(1);
  // The pinned panel, a direct child of the main column outside the timeline, is gone.
  await expect(panel.locator('[data-acp-main] > [data-acp-plan]')).toHaveCount(0);
});

test('a v1 plan keeps the pinned panel and adds no timeline entry', async ({ page }) => {
  const entries = [{ content: '读代码', priority: 'high' as const, status: 'in_progress' as const }];
  await installAcpMock(page, { conversations: [snapshot({
    id: 'a1',
    timeline: [userMessage('u1', '按计划改'), agentMessage('m1', '第一步。')] as any,
    plans: [],
    plan: entries,
  })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  // Inspector starts closed by default (R6), so the pinned v1 Plan panel renders at the top with no timeline entry;
  // opening the docked Inspector moves Plan into the Activity tab without duplicating it.
  await expect(panel.locator('[data-acp-inspector]')).toHaveCount(0);
  await expect(panel.locator('[data-acp-plan]')).toHaveCount(1);
  await expect(panel.locator('[data-acp-main] > [data-acp-plan]')).toHaveCount(1);
  await expect(panel.locator('[data-plan-id]')).toHaveCount(0);
  await page.locator('[data-tool="inspector"]').click();
  await panel.locator('[data-acp-inspector-tab="activity"]').click();
  await expect(panel.locator('[data-acp-inspector-section="plan"]')).toBeVisible();
  await expect(panel.locator('[data-acp-plan]')).toHaveCount(0);
  await panel.locator('[data-acp-inspector-close]').click();
  await expect(panel.locator('[data-acp-plan]')).toHaveCount(1);
  await expect(panel.locator('[data-acp-main] > [data-acp-plan]')).toHaveCount(1);
  await expect(panel.locator('[data-plan-id]')).toHaveCount(0);
});

test('interim steps render inline code chips, agent replies offer one-click quote, and empty directory copies on click', async ({ page }) => {
  await page.addInitScript(() => {
    const copied: string[] = [];
    Object.assign(window, { __copied: copied });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value: string) => { copied.push(value); } } });
  });
  await installAcpMock(page, {
    conversations: [
      snapshot({ id: 'a1', directory: '/repo/demo', state: 'ready', timeline: [] }),
    ],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  const emptyDir = panel.locator('[data-acp-empty="ready"] button', { hasText: '/repo/demo' });
  await expect(emptyDir).toBeVisible();
  await emptyDir.click();
  await expect.poll(() => page.evaluate(() => (window as any).__copied.at(-1))).toBe('/repo/demo');

  // Switch to a conversation with an interim note containing backticks and a settled agent reply.
  await send(page, {
    sessionId: 'a1',
    seq: 2,
    kind: 'snapshot',
    snapshot: snapshot({
      id: 'a1',
      seq: 2,
      directory: '/repo/demo',
      state: 'ready',
      timeline: [
        userMessage('u1', '检查样式'),
        toolItem('t1', { title: 'npm run lint', toolKind: 'execute', status: 'completed' }),
        agentMessage('m-interim', '还剩 `AcpStep.tsx` 里一处 `gap` 待调。'),
        toolItem('t2', { title: 'npm run build', toolKind: 'execute', status: 'completed' }),
        agentMessage('m-final', '全部样式已收口。'),
        { kind: 'turn', id: 'turn-1-end', turnId: 'turn-1', reason: 'end_turn' },
      ] as any,
    }),
  });
  // Expand the folded process and verify inline code renders as <code> chips without raw backticks.
  const processToggle = panel.locator('[data-acp-process] [class*="processHead"] > button[aria-expanded]');
  await processToggle.click();
  const interim = panel.locator('[data-item-id="m-interim"]');
  await expect(interim.locator('code')).toHaveText(['AcpStep.tsx', 'gap']);
  await expect(interim).not.toContainText('`');

  // Hover the final agent reply and click its quote action to populate the composer draft.
  const reply = panel.locator('[data-item-id="m-final"]');
  await reply.hover();
  await reply.locator('[data-acp-quote]').click();
  await expect(panel.locator('[data-acp-composer] textarea')).toHaveValue('> 全部样式已收口。\n\n');

  // Standalone thoughts and tool text outputs both offer one-click copy.
  await send(page, {
    sessionId: 'a1',
    seq: 3,
    kind: 'snapshot',
    snapshot: snapshot({
      id: 'a1',
      seq: 3,
      directory: '/repo/demo',
      state: 'ready',
      timeline: [
        userMessage('u2', '检查输出'),
        { kind: 'message', id: 'th-1', role: 'thought', text: '先核对错误日志', truncated: false, turnId: 'turn-2', subagent: null },
        toolItem('t-fail', { title: '运行检查', toolKind: 'execute', status: 'failed', content: [{ type: 'text', text: 'Error: token mismatch', truncated: false }] }),
        { kind: 'turn', id: 'turn-2-end', turnId: 'turn-2', reason: 'end_turn' },
      ] as any,
    }),
  });
  await panel.locator('[data-acp-process] [class*="processHead"] > button[aria-expanded]').click();
  const failedStep = panel.locator('[data-item-id="tool:t-fail"]');
  await expect(failedStep).toBeVisible();
  await failedStep.locator('button[aria-expanded]').click();
  await expect(failedStep).toHaveAttribute('data-open', 'true');
  await failedStep.getByRole('button', { name: '复制工具输出', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__copied.at(-1))).toBe('Error: token mismatch');

  // Standalone thought (outside a tool process) copies cleanly once opened.
  await send(page, {
    sessionId: 'a1',
    seq: 4,
    kind: 'snapshot',
    snapshot: snapshot({
      id: 'a1',
      seq: 4,
      directory: '/repo/demo',
      state: 'ready',
      timeline: [
        userMessage('u3', '只思考'),
        { kind: 'message', id: 'th-only', role: 'thought', text: '只做分析不调工具', truncated: false, turnId: 'turn-3', subagent: null },
        agentMessage('m-3', '完成。'),
        { kind: 'turn', id: 'turn-3-end', turnId: 'turn-3', reason: 'end_turn' },
      ] as any,
    }),
  });
  const thought = panel.locator('[data-item-id="th-only"]');
  await thought.locator('summary').click();
  await thought.getByRole('button', { name: '复制思考内容', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__copied.at(-1))).toBe('只做分析不调工具');
});

test('auto-follow survives height shrinkage and inner-box upward wheel, and wheel chains out of inner scroll boxes at edges', async ({ page }) => {
  const longCode = '```ts\n' + Array.from({ length: 60 }, (_, index) => `export const line${index} = ${index};`).join('\n') + '\n```';
  const history = [
    ...Array.from({ length: 24 }, (_, index) => agentMessage(`h${index}`, `第 ${index} 条对话记录，用于撑高时间线。`.repeat(3), { turnId: `t-${index}` })),
    userMessage('u-live', '展示一段很长的代码'),
    agentMessage('m-code', longCode, { turnId: 'turn-live' }),
  ];
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'running', timeline: history as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const log = panel.getByRole('log');
  const codePre = panel.locator('[data-item-id="m-code"] pre').first();
  await expect(codePre).toBeVisible();
  const distance = () => log.evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight);
  await expect.poll(distance).toBeLessThanOrEqual(24);

  // Scroll the inner code block down partway, then wheel up inside it: main timeline stays following (R3).
  await codePre.evaluate((node) => { node.scrollTop = 120; });
  await codePre.dispatchEvent('wheel', { deltaY: -40, bubbles: true, cancelable: true });
  await expect(panel.locator('[data-acp-jump]')).toHaveCount(0);

  // With custom scroll speed (fast), wheeling past the top of an inner code block chains to the main timeline.
  await page.evaluate(() => {
    localStorage.setItem('cliora:workbench-scroll-speed', 'fast');
    window.dispatchEvent(new StorageEvent('storage', { key: 'cliora:workbench-scroll-speed', newValue: 'fast' }));
  });
  await codePre.evaluate((node) => { node.scrollTop = 0; });
  const beforeTop = await log.evaluate((node) => node.scrollTop);
  expect(beforeTop).toBeGreaterThan(100);
  await codePre.dispatchEvent('wheel', { deltaY: -80, bubbles: true, cancelable: true });
  await expect.poll(() => log.evaluate((node) => node.scrollTop)).toBeLessThan(beforeTop);

  // Wheeling directly over an inline SVG icon/path inside the timeline still uses custom scroll scaling.
  const svgPath = panel.locator('[data-item-id="m-code"] svg path').first();
  if (await svgPath.count()) {
    const beforeSvgTop = await log.evaluate((node) => node.scrollTop);
    await svgPath.dispatchEvent('wheel', { deltaY: -40, bubbles: true, cancelable: true });
    await expect.poll(() => log.evaluate((node) => node.scrollTop)).toBeLessThan(beforeSvgTop);
  }
});

test('thought and think tools merge without duplicate labels, left rail collapses expanded blocks, and outer fences strip cleanly', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1',
      state: 'ready',
      lastTurnReason: 'end_turn',
      timeline: [
        userMessage('u1', '分析并运行检查'),
        thoughtItem('th1', '第一段模型思考'),
        toolItem('tk1', { title: '深度推理', toolKind: 'think', status: 'completed', content: [{ type: 'text', text: '思考工具输出', truncated: false }] }),
        toolItem('ex1', { title: '运行检查', toolKind: 'execute', status: 'completed', content: [{ type: 'text', text: '```console\nall checks passed\n```', truncated: false }] }),
        toolItem('rd1', { title: '读取 a.ts', toolKind: 'read', status: 'completed' }),
        toolItem('rd2', { title: '读取 b.ts', toolKind: 'read', status: 'completed' }),
        toolItem('rd3', { title: '读取 c.ts', toolKind: 'read', status: 'completed' }),
        toolItem('rd4', { title: '读取 d.ts', toolKind: 'read', status: 'completed' }),
        agentMessage('a1', '检查完成。'),
        turnItem('turn-1', 'end_turn'),
      ] as any,
    })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  const work = panel.locator('[data-acp-process]');
  const toggle = work.locator('[class*="processHead"] > button[aria-expanded]');
  // Summary counts thought + think under a single "思考 2" label (no duplicate "思考").
  await expect(toggle).toContainText('思考 2');
  const toggleText = await toggle.innerText();
  expect(toggleText.match(/思考/g)?.length ?? 0).toBe(1);

  await toggle.click();
  // Seven steps: the summary line already counts each kind, so no jump chips repeat it.
  await expect(work.locator('[data-acp-process-jump]')).toHaveCount(0);

  // Expanding the execute step strips outer ```console ... ``` fence from its plain text output (R4).
  const execStep = work.locator('[data-item-id="tool:ex1"]');
  await execStep.locator('> button[aria-expanded]').click();
  await expect(execStep).toContainText('all checks passed');
  await expect(execStep).not.toContainText('```console');
  // Clicking the step's left-border collapse rail folds the step.
  await execStep.locator('[data-acp-collapse-rail]').click();
  await expect(execStep.locator('> button[aria-expanded]')).toHaveAttribute('aria-expanded', 'false');

  // Clicking the process body's left-border collapse rail folds the entire work process.
  await work.locator('[data-acp-collapse-rail]').first().click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
});

test('built-in diff drawer switches files by keyboard, supports overlay mode at 720px, and repeats locate on the same step', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1',
      state: 'ready',
      directory: 'C:/work',
      lastTurnReason: 'end_turn',
      timeline: [
        userMessage('u1', '修改两个文件'),
        toolItem('e1', { title: '编辑 src/a.ts', toolKind: 'edit', status: 'completed', content: [{ type: 'diff', path: 'C:/work/src/a.ts', oldText: 'const a = 1;\n', newText: 'const a = 2;\n', truncated: false }] }),
        toolItem('e2', { title: '编辑 src/b.ts', toolKind: 'edit', status: 'completed', content: [{ type: 'diff', path: 'C:/work/src/b.ts', oldText: 'const b = 1;\n', newText: 'const b = 2;\n', truncated: false }] }),
        agentMessage('m1', '两个文件均已修改。'),
        turnItem('turn-1', 'end_turn'),
      ] as any,
    })],
  });
  await page.setViewportSize({ width: 720, height: 720 });
  await openWorkbench(page);
  const panel = panelOf(page);
  const work = panel.locator('[data-acp-process]');
  // Compact changed-files link on the process header opens the focused Diff overlay even when folded.
  await work.locator('[data-acp-process-files-link]').click();
  const drawer = panel.locator('[data-acp-diff-drawer]');
  await expect(drawer).toBeVisible();
  await expect(drawer).toContainText('a.ts');
  await noHorizontalOverflow(page);
  // The full-width overlay Diff has no width to adjust, so it offers no separator.
  await expect(panel.locator('[data-acp-inspector]')).toHaveAttribute('data-layout', 'overlay');
  await expect(panel.locator('[data-acp-inspector-resizer]')).toHaveCount(0);

  // ArrowDown switches to the second file; ArrowUp switches back.
  await drawer.press('ArrowDown');
  await expect(drawer).toContainText('b.ts');
  await drawer.press('ArrowUp');
  await expect(drawer).toContainText('a.ts');

  // Locating from the narrow overlay closes the overlay and highlights the step; opening and locating the same step a second time still highlights it.
  await drawer.locator('[data-acp-diff-drawer-locate]').click();
  await expect(drawer).toHaveCount(0);
  await expect(work.locator('[data-item-id="tool:e1"]')).toHaveAttribute('data-located', 'true');
  await work.locator('[class*="processHead"] > button[aria-expanded]').click();
  await expect(work.locator('[class*="processHead"] > button[aria-expanded]')).toHaveAttribute('aria-expanded', 'false');

  await work.locator('[data-acp-process-files-link]').click();
  await expect(drawer).toBeVisible();
  await drawer.locator('[data-acp-diff-drawer-locate]').click();
  await expect(work.locator('[class*="processHead"] > button[aria-expanded]')).toHaveAttribute('aria-expanded', 'true');
  await expect(work.locator('[data-item-id="tool:e1"]')).toHaveAttribute('data-located', 'true');
});

test('subagent events nest inside a live expandable card and session/command/skill messages fold into structured cards', async ({ page }) => {
  const longDispatch = '请审查工作台样式与滚动逻辑，重点核对以下四项：\n1. 自动跟随防抖动\n2. 左侧边框一键收起\n3. Diff 抽屉响应式\n4. 零横向溢出\n' + '详细上下文说明。'.repeat(20);
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1',
      state: 'running',
      timeline: [
        { kind: 'message', id: 'u-skill', role: 'user', text: '/$sakullla-dev:using-workflow\n' + '执行详细步骤说明。\n'.repeat(6), truncated: false, turnId: 'turn-1', subagent: null },
        { kind: 'message', id: 'sess-1', role: 'session', text: longDispatch, truncated: false, turnId: 'turn-1', subagent: null, sender: 'main', recipient: 'worker-ui' },
        { kind: 'subagent', id: 'subagent:child-1', sessionId: 'child-1', parent: null, title: '子代理 · 样式审查', description: '检查双主题令牌', state: 'running', stopReason: null, summary: '正在执行 style-tokens 检查', cwd: null, additionalDirectories: null, plan: [{ content: '核对令牌', priority: 'high', status: 'in_progress' }], config: [], usage: null, turnId: 'turn-1', capabilities: [] },
        { kind: 'tool', id: 'tool:child-t1', callId: 'child-t1', title: '运行 style-tokens', toolKind: 'execute', status: 'in_progress', content: [], locations: [], rawInput: null, turnId: 'turn-1', subagent: 'child-1', permission: null },
        { kind: 'message', id: 'child-m1', role: 'agent', text: '正在扫描 CSS 模块文件。', truncated: false, turnId: 'turn-1', subagent: 'child-1' },
      ] as any,
    })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);

  // Skill invocation and role=session dispatch render as structured collapsible cards (collapsed by default).
  const skillMsg = panel.locator('[data-item-id="u-skill"]');
  await expect(skillMsg).toContainText('Skill');
  await expect(skillMsg).toContainText('/$sakullla-dev:using-workflow');
  const sessionMsg = panel.locator('[data-item-id="sess-1"]');
  await expect(sessionMsg).toContainText('Agent 派发');
  await expect(sessionMsg).toContainText('main → worker-ui');
  await expect(sessionMsg.locator('button[aria-expanded]')).toHaveAttribute('aria-expanded', 'false');
  await sessionMsg.locator('button[aria-expanded]').click();
  await expect(sessionMsg.locator('button[aria-expanded]')).toHaveAttribute('aria-expanded', 'true');
  await expect(sessionMsg).toContainText('详细上下文说明');

  // Subagent card shows live running state & active step while collapsed and keeps child events nested inside.
  const subCard = panel.locator('[data-item-id="subagent:child-1"]');
  await expect(subCard).toBeVisible();
  await expect(subCard).toHaveAttribute('data-subagent-status', 'running');
  await expect(subCard).toContainText('子代理 · 样式审查');
  await expect(subCard).toContainText('运行 style-tokens');
  await expect(panel.locator('[data-item-id="tool:child-t1"]')).toHaveCount(0);

  await subCard.locator('> button[aria-expanded]').click();
  await expect(subCard.locator('[data-item-id="tool:child-t1"]')).toBeVisible();
  await expect(subCard.locator('[data-item-id="child-m1"]')).toBeVisible();
  await expect(subCard).toContainText('核对令牌');
  await subCard.locator('[data-acp-collapse-rail]').first().click();
  await expect(subCard.locator('> button[aria-expanded]')).toHaveAttribute('aria-expanded', 'false');
});

test('a review dispatch reads by role and decision chips with short ids that copy the whole session id', async ({ page }) => {
  const owner = 'owner-0f3c1a2b-9d8e-4c1f-a7b1-5566';
  const reviewer = '7f9e2c1d-4b3a-4e5f-9a8b-112233445566';
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1',
      state: 'running',
      timeline: [
        { kind: 'message', id: 'sess-review', role: 'session', text: 'role: reviewer decision: proceed 审查通过，可以合并\n\n' + '评审细节。'.repeat(40), truncated: false, turnId: 'turn-1', subagent: null, sender: owner, recipient: reviewer },
        { kind: 'message', id: 'sess-blocked', role: 'session', text: 'role: reviewer\ndecision: blocked\n滚动恢复仍会跳顶', truncated: false, turnId: 'turn-1', subagent: null, sender: reviewer, recipient: owner },
      ] as any,
    })],
  });
  await openWorkbench(page);
  await page.evaluate(() => {
    const copied: string[] = [];
    Object.assign(window, { __copied: copied });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value: string) => { copied.push(value); } } });
  });
  const panel = panelOf(page);
  const entry = panel.locator('[data-item-id="sess-review"]');
  await expect(entry).toContainText('Agent 派发');
  await expect(entry.locator('[data-acp-meta-chip="role"]')).toHaveText('reviewer');
  await expect(entry.locator('[data-acp-meta-chip="verdict"]')).toHaveText('proceed');
  await expect(entry.locator('[data-acp-meta-chip="verdict"]')).toHaveAttribute('data-tone', 'success');
  await expect(entry).toContainText('审查通过，可以合并');
  // The route shows short ids, never the long raw ids, and still folds the card on its own toggle.
  const route = entry.locator('[data-acp-message-route]');
  await expect(route).toHaveText('owner-0f → 7f9e2c1d');
  await expect(entry).not.toContainText(reviewer);
  await expect(entry).not.toContainText(owner);
  await route.locator(`[data-acp-session-id="${reviewer}"]`).click();
  await expect.poll(() => page.evaluate(() => (window as any).__copied.at(-1))).toBe(reviewer);
  const toggle = entry.locator('button[aria-expanded]');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(entry).toContainText('评审细节');

  const blocked = panel.locator('[data-item-id="sess-blocked"]');
  await expect(blocked.locator('[data-acp-meta-chip="verdict"]')).toHaveText('blocked');
  await expect(blocked.locator('[data-acp-meta-chip="verdict"]')).toHaveAttribute('data-tone', 'danger');
  await expect(blocked).toContainText('滚动恢复仍会跳顶');
  await noHorizontalOverflow(page);
});

test('tool cards tell running, succeeded, failed and long output apart; a non-zero exit stays on the head', async ({ page }) => {
  const longOutput = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`).join('\n') + '\n';
  const terminal = (terminalId: string, output: string, exitStatus: unknown) => ({ terminalId, command: `run ${terminalId}`, cwd: 'C:/work', output, truncated: false, exitStatus, released: !!exitStatus, subagent: null, agentOwned: false });
  const call = (id: string, status: string) => toolItem(id, { title: `run ${id}`, toolKind: 'execute', status, content: [{ type: 'terminal', terminalId: id }] });
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1', state: 'running', directory: 'C:/work',
      timeline: [call('t-run', 'in_progress'), call('t-ok', 'completed'), call('t-fail', 'failed'), call('t-long', 'completed')] as any,
      terminals: [
        terminal('t-run', 'building…\n', null),
        terminal('t-ok', 'ok\n', { exitCode: 0, signal: null }),
        terminal('t-fail', 'boom\n', { exitCode: 2, signal: null }),
        terminal('t-long', longOutput, { exitCode: 0, signal: null }),
      ],
    })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  const item = (id: string) => panel.locator(`[data-item-id="tool:${id}"]`);
  const open = async (id: string) => {
    const toggle = item(id).locator('button[aria-expanded]').first();
    if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  };

  // Folded, a failed call carries its exit on the status chip; success and running read differently.
  await expect(item('t-fail').locator('[data-acp-tool-exit="2"]')).toContainText('失败 · 退出码 2');
  await expect(item('t-ok')).toHaveAttribute('data-status', 'completed');
  await expect(item('t-ok').locator('[data-acp-tool-exit]')).toHaveCount(0);

  await open('t-run');
  const running = item('t-run').locator('[data-content="terminal"]');
  await expect(running).toHaveAttribute('data-state', 'running');
  await expect(running.locator('[role="status"]')).toContainText('运行中');

  await open('t-fail');
  const failed = item('t-fail').locator('[data-content="terminal"]');
  await expect(failed).toHaveAttribute('data-state', 'failed');
  // A non-zero exit is always visible: no hover needed.
  const exitChip = failed.locator('[role="status"]');
  await expect(exitChip).toHaveText('退出码 2');
  expect(await exitChip.evaluate((node) => getComputedStyle(node).opacity)).toBe('1');

  await open('t-ok');
  await expect(item('t-ok').locator('[data-content="terminal"]')).toHaveAttribute('data-state', 'succeeded');

  // A long log folds at 16 lines with a fade, and opens to all of them.
  await open('t-long');
  const long = item('t-long').locator('[data-content="terminal"]');
  const pre = long.locator('pre');
  await expect(pre).toHaveAttribute('data-folded', 'true');
  const expand = long.locator('[data-acp-terminal-expand]');
  await expect(expand).toHaveText('展开全部 40 行');
  const foldedHeight = await pre.evaluate((node) => node.clientHeight);
  await expand.click();
  await expect(expand).toHaveAttribute('aria-expanded', 'true');
  await expect(pre).not.toHaveAttribute('data-folded', 'true');
  await expect.poll(() => pre.evaluate((node) => node.clientHeight)).toBeGreaterThan(foldedHeight);

  // Wrap and copy are a quiet group: hidden at rest, shown on hover or focus and still usable.
  const tools = long.locator('[data-acp-hover-tools]');
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.mouse.move(0, 0);
  await expect.poll(() => tools.evaluate((node) => getComputedStyle(node).opacity)).toBe('0');
  await long.hover();
  await expect.poll(() => tools.evaluate((node) => getComputedStyle(node).opacity)).toBe('1');
  const wrap = long.locator('[data-acp-terminal-wrap]');
  await expect(wrap).toHaveAttribute('aria-pressed', 'true');
  await wrap.click();
  await expect(wrap).toHaveAttribute('aria-pressed', 'false');
  await expect(long.getByRole('button', { name: '复制输出', exact: true })).toBeVisible();
  await noHorizontalOverflow(page);
});

test('hovering a headless code-first agent reply keeps message footer actions clear of code block header controls', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1',
      state: 'ready',
      lastTurnReason: 'end_turn',
      timeline: [
        userMessage('u1', '给我一段代码'),
        agentMessage('m0', '先看这段实现：', { turnId: 'turn-1' }),
        agentMessage('m1', '```ts\nexport function hello(name: string) {\n  return `hello ${name}`;\n}\n```', { turnId: 'turn-1' }),
        turnItem('turn-1', 'end_turn'),
      ] as any,
    })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  const reply = panel.locator('[data-item-id="m1"]');
  await reply.hover();
  const quoteBtn = reply.locator('[data-acp-quote]');
  const codeCopyBtn = reply.locator('[data-acp-code] button').last();
  await expect(quoteBtn).toBeVisible();
  await expect(codeCopyBtn).toBeVisible();
  const [quoteBox, codeBox] = await Promise.all([quoteBtn.boundingBox(), codeCopyBtn.boundingBox()]);
  expect(quoteBox).not.toBeNull();
  expect(codeBox).not.toBeNull();
  // Headless agent reply places message actions in the bottom footer, completely below the code block header (R10).
  expect(quoteBox!.y).toBeGreaterThanOrEqual(codeBox!.y + codeBox!.height - 1);
});

test('clicking Markdown file links, inline code paths and external URLs in ACP replies opens them like terminal links', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1',
      state: 'ready',
      lastTurnReason: 'end_turn',
      timeline: [
        userMessage('u1', '给出文档与代码位置'),
        agentMessage(
          'm1',
          [
            '已保存 [《需求文档》](/work/docs/%E9%9C%80%E6%B1%82.md) 与 [源码片段](file:///work/src/app.ts#L10-L20)。',
            '也可以查看 `src/utils.ts:42`（不要误把 `window.open` 当路径），或者访问 [官网](https://example.com/docs)。',
          ].join('\n\n'),
          { turnId: 'turn-1' },
        ),
        turnItem('turn-1', 'end_turn'),
      ] as any,
    })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  const reply = panel.locator('[data-item-id="m1"]');

  await reply.getByRole('link', { name: '《需求文档》' }).click();
  await reply.getByRole('link', { name: '源码片段' }).click();
  await reply.getByRole('link', { name: 'src/utils.ts:42' }).click();
  await reply.getByRole('link', { name: '官网' }).click();

  // Plain JS identifiers in inline code must stay non-link code spans.
  await expect(reply.getByRole('link', { name: 'window.open' })).toHaveCount(0);

  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.opens)).toEqual([
    ['a1', '/work/docs/需求.md'],
    ['a1', 'file:///work/src/app.ts'],
    ['a1', 'src/utils.ts:42'],
  ]);
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.externalUrls)).toEqual([
    'https://example.com/docs',
  ]);
});

test('failed ACP v2 turn with trailing prompt_failed notice merges into one concise error card', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1',
      state: 'ready',
      lastTurnReason: 'failed',
      timeline: [
        { ...userMessage('u1', '看看界面'), turnId: 'turn-1' },
        // ACP v2 order: state_update settles turn-1 as failed before the RPC prompt error notice arrives.
        turnItem('turn-1', 'failed'),
        { kind: 'notice', id: 'n-trailing', level: 'error', code: 'prompt_failed', text: 'agent 未能完成本轮：Request cancelled: The prompt ended before Codex recorded the user message', turnId: '' },
      ] as any,
    })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  const card = panel.locator('[data-reason="failed"]');
  await expect(card).toHaveCount(1);
  await expect(card).toContainText('本轮未完成');
  await expect(card).toContainText('Request cancelled: The prompt ended before Codex recorded the user message');
  await expect(card).not.toContainText('原因见上方提示');
  // The notice is merged inside the failed-turn card; no standalone duplicate notice pill exists.
  await expect(panel.locator('[data-code="prompt_failed"]')).toHaveCount(1);
  await expect(card.locator('[data-code="prompt_failed"]')).toHaveCount(1);
});

test('a lost connection reads as one card with the host reason, and a whole command is not "receiving input"', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'closed', endReason: 'exited', lastTurnReason: 'disconnected', timeline: [
    userMessage('u1', '跑一次检查'),
    toolItem('c1', { title: 'npm test', toolKind: 'execute', status: 'failed', rawInput: '{"command":"npm test"}' }),
    { kind: 'notice', id: 'n-exit', level: 'error', code: '', text: 'agent 进程已退出（退出码 1），连接已断开', turnId: 'turn-1' },
    turnItem('turn-1', 'disconnected'),
  ] as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const card = panel.locator('[data-item-id="turn-1-end"][data-reason="disconnected"]');
  await expect(card).toContainText('本轮未完成');
  await expect(card).toContainText('与 agent 的连接已断开');
  await expect(card).toContainText('agent 进程已退出（退出码 1）');
  // The host's line is inside the card, not a second red banner above it.
  await expect(panel.locator('[data-item-id="n-exit"]')).toHaveCount(1);
  await expect(card.locator('[data-item-id="n-exit"]')).toHaveCount(1);
  await expect(panel).not.toContainText('本轮未完成。');
});

test('the status line and a waiting approval do not repeat a verb or claim input still arrives', async ({ page }) => {
  const permission = { requestId: 'r1', turnId: 'turn-1', options: [{ optionId: 'allow', name: '允许一次', kind: 'allow_once' }] };
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'running', timeline: [
    userMessage('u1', '构建一下'),
    toolItem('b1', { title: '运行 npm run build', toolKind: 'execute', status: 'in_progress', rawInput: '{"command":"npm run build"}' }),
  ] as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  await expect(panel.locator('[data-acp-status] [data-acp-activity="running"]')).toHaveText('正在执行 npm run build');
  await expect(panel.locator('[data-acp-raw-progress]')).toHaveCount(0);
  // A call waiting for approval already holds its whole input.
  await page.evaluate((timeline) => (window as any).__acpSessionState('a1', { state: 'waiting_permission', pending: ['r1'], timeline, seq: 5 }), [
    userMessage('u1', '构建一下'),
    toolItem('v1', { title: '运行 npm run verify', toolKind: 'execute', status: 'pending', rawInput: '{"command":"npm run verify"}', permission }),
  ]);
  await expect(panel.locator('[data-acp-ask-dock="expanded"] [data-request-id="r1"]')).toBeVisible();
  await expect(panel.locator('[data-acp-raw-progress]')).toHaveCount(0);
});

test('a long plan keeps its head and the step in progress in view, and only says what the glyphs do not', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 720 });
  const plan = Array.from({ length: 8 }, (_, index) => ({
    content: '步骤 ' + index,
    priority: index === 6 ? 'high' as const : index === 0 ? 'high' as const : 'medium' as const,
    status: index < 5 ? 'completed' as const : index === 5 ? 'in_progress' as const : 'pending' as const,
  }));
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'running', plan, timeline: [userMessage('u1', '开始')] as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const box = panel.locator('[data-acp-plan]');
  const current = box.locator('li[data-status="in_progress"]');
  await expect(current).toBeVisible();
  const inside = (row: string) => box.evaluate((node, selector) => {
    const outer = node.getBoundingClientRect();
    const inner = node.querySelector(selector)!.getBoundingClientRect();
    return inner.top >= outer.top - 1 && inner.bottom <= outer.bottom + 1;
  }, row);
  await expect.poll(() => inside('li[data-status="in_progress"]')).toBe(true);
  // The head (count and progress) stays at the top of the scrolled panel, opaque.
  expect(await inside('summary')).toBe(true);
  expect(await box.locator('summary').evaluate((node) => getComputedStyle(node).backgroundColor)).not.toBe('rgba(0, 0, 0, 0)');
  await expect(box.locator('summary')).toContainText('5/8');
  // Words only where the glyph is not enough: "进行中" and a high priority still to do;
  // the rest stays for assistive tech only.
  const shownWords = await box.evaluate((node) => [...node.querySelectorAll('li span')]
    .filter((span) => span.children.length === 0 && span.getBoundingClientRect().width > 2 && span.textContent!.trim())
    .map((span) => span.textContent!.trim())
    .filter((text) => !text.startsWith('步骤')));
  expect(shownWords.sort()).toEqual(['进行中', '高优先'].sort());
  await expect(current).toContainText('进行中');
});

test('long YOLO auto-approval notices render as compact single-line expandable rows inside the work process', async ({ page }) => {
  const longCommand = [
    'echo "=== PWD & /srv/project ==="',
    'pwd && ls -la /srv/project && du -sh /srv/project/* 2>/dev/null || true',
    'echo "=== DISK USAGE ===" && df -h && du -sh ~/.cargo/* ~/.rustup/* 2>/dev/null || true',
  ].join('\n');
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1',
      mode: 'yolo',
      state: 'running',
      timeline: [
        userMessage('u1', '清理缓存'),
        toolItem('exec-1', { title: 'echo "=== PWD & /srv/project ==="', toolKind: 'execute', status: 'completed' }),
        { kind: 'notice', id: 'n-auto-long', level: 'info', code: 'yolo_allowed', text: `已自动允许：${longCommand}（Allow）`, turnId: 'turn-1' },
        { kind: 'message', id: 'th-after', role: 'thought', text: '正在分析目录占用…', truncated: false, turnId: 'turn-1', subagent: null },
      ] as any,
    })],
  });
  await page.setViewportSize({ width: 1360, height: 820 });
  await openWorkbench(page);
  const panel = panelOf(page);
  const process = panel.locator('[data-acp-process]');
  await expect(process).toBeVisible();

  // Both the trailing auto-approval and the thought after it stay inside the work process container.
  const row = process.locator('[data-item-id="n-auto-long"]');
  await expect(row).toBeVisible();
  await expect(process.locator('[data-item-id="th-after"]')).toBeVisible();

  // Collapsed by default into a single compact line (not a multi-line amber wall).
  const collapsedHeight = await row.evaluate((node) => node.getBoundingClientRect().height);
  expect(collapsedHeight).toBeLessThan(44);
  await expect(row.locator('[data-auto-approve-body]')).toHaveCount(0);
  await expect(row).toContainText('已自动允许');
  await expect(row).toContainText('Allow');

  // Clicking expands the full multi-line command with a copy action, and clicking again collapses it.
  const toggle = row.getByRole('button').first();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const body = row.locator('[data-auto-approve-body]');
  await expect(body).toBeVisible();
  await expect(body).toContainText('DISK USAGE');
  await expect(body.getByRole('button', { name: '复制已自动允许的内容' })).toBeVisible();
  await toggle.click();
  await expect(body).toHaveCount(0);
});

test('text selection inside a reply offers floating quick-quote, and multi-turn chats jump turns via Alt+Arrow without a floating turns pill', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1',
      state: 'ready',
      lastTurnReason: 'end_turn',
      timeline: [
        userMessage('u1', '第一轮：检查主题配色'),
        agentMessage('m1', '第一段结论：深浅主题的暖灰与品牌青绿已同步，建议继续核对代码块边框。', { turnId: 'turn-1' }),
        turnItem('turn-1', 'end_turn'),
        userMessage('u2', '第二轮：核对代码块与差异抽屉'),
        agentMessage('m2', '第二段结论：改动预览已支持拖拽宽度与路径复制。', { turnId: 'turn-2' }),
        turnItem('turn-2', 'end_turn'),
      ] as any,
    })],
  });
  await page.setViewportSize({ width: 1360, height: 820 });
  await openWorkbench(page);
  const panel = panelOf(page);

  // No floating right-side turns pill clutters the timeline; Alt+ArrowUp jumps turns cleanly.
  await expect(panel.locator('[data-acp-outline-toggle]')).toHaveCount(0);
  const log = panel.getByRole('log');
  await log.focus();
  await page.keyboard.press('Alt+ArrowUp');
  await expect(panel.locator('[data-item-id="u1"]')).toHaveAttribute('data-located', 'true');
  await page.keyboard.press('Alt+ArrowDown');
  await expect(panel.locator('[data-item-id="u2"]')).toHaveAttribute('data-located', 'true');

  // Selecting an excerpt inside a reply shows the floating selection toolbar and quotes only the chosen text.
  const reply = panel.locator('[data-item-id="m2"]');
  await reply.evaluate((node) => {
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    let textNode: Text | null = null;
    while (walker.nextNode()) {
      const current = walker.currentNode as Text;
      if (current.data.includes('拖拽宽度')) {
        textNode = current;
        break;
      }
    }
    if (!textNode) throw new Error('target text node not found');
    const start = textNode.data.indexOf('拖拽宽度');
    const range = document.createRange();
    range.setStart(textNode, start);
    range.setEnd(textNode, start + 4);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    node.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  const selBar = panel.locator('[data-acp-selection-bar]');
  await expect(selBar).toBeVisible();
  await selBar.locator('[data-acp-selection-quote]').click();
  await expect(selBar).toHaveCount(0);
  await expect(panel.locator('[data-acp-composer] textarea')).toHaveValue('> 拖拽宽度\n\n');
});

test('multi-file changed strip review action opens diff drawer with file counter, path copy and resizer; long drafts toggle composer height', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1',
      state: 'ready',
      lastTurnReason: 'end_turn',
      directory: '/work',
      timeline: [
        userMessage('u1', '批量调整两个样式文件'),
        toolItem('edit-1', {
          title: '编辑 src/a.css',
          toolKind: 'edit',
          status: 'completed',
          content: [{ type: 'diff', path: '/work/src/a.css', oldText: 'gap: 4px;\n', newText: 'gap: 8px;\n', truncated: false }],
        }),
        toolItem('edit-2', {
          title: '编辑 src/b.css',
          toolKind: 'edit',
          status: 'completed',
          content: [{ type: 'diff', path: '/work/src/b.css', oldText: 'padding: 2px;\n', newText: 'padding: 6px;\n', truncated: false }],
        }),
        agentMessage('m1', '两处样式均已调整。', { turnId: 'turn-1' }),
        turnItem('turn-1', 'end_turn'),
      ] as any,
    })],
  });
  await page.setViewportSize({ width: 1360, height: 820 });
  await openWorkbench(page);
  const panel = panelOf(page);

  const reviewBtn = panel.locator('[data-acp-changed-files-review]');
  await expect(reviewBtn).toBeVisible();
  await reviewBtn.click();

  const drawer = panel.locator('[data-acp-diff-drawer]');
  await expect(drawer).toBeVisible();
  await expect(drawer.locator('[data-acp-diff-drawer-counter]')).toHaveText('1 / 2');
  // R6: Focused Diff opens as a spacious full-width overlay (no narrow docked resizer) with zero horizontal overflow.
  await expect(panel.locator('[data-acp-inspector]')).toHaveAttribute('data-layout', 'overlay');
  await expect(panel.locator('[data-acp-inspector]')).toHaveAttribute('data-diff-overlay', 'true');
  await expect(panel.locator('[data-acp-inspector-resizer]')).toHaveCount(0);
  await noHorizontalOverflow(page);
  await drawer.locator('[data-acp-diff-drawer-next]').click();
  await expect(drawer.locator('[data-acp-diff-drawer-counter]')).toHaveText('2 / 2');
  await drawer.locator('[data-acp-diff-drawer-close]').click();
  await expect(drawer).toHaveCount(0);

  // A long multi-line draft reveals the composer expand toggle and expands the textarea.
  const input = panel.locator('[data-acp-composer] textarea');
  await input.fill(Array.from({ length: 16 }, (_, i) => `第 ${i + 1} 行长提示词说明`).join('\n'));
  const expandBtn = panel.locator('[data-acp-composer-expand]');
  await expect(expandBtn).toBeVisible();
  const compactHeight = (await input.boundingBox())!.height;
  await expandBtn.click();
  await expect(expandBtn).toHaveAttribute('aria-pressed', 'true');
  const expandedHeight = (await input.boundingBox())!.height;
  expect(expandedHeight).toBeGreaterThan(compactHeight);
});

for (const theme of ['light', 'dark'] as const) {
  test(`overview Inspector separator is reachable by Tab, resizes within its range and shows a clear focus ring in the ${theme} theme`, async ({ page }) => {
    await installAcpMock(page, {
      interaction: 'acp',
      theme,
      conversations: [snapshot({
        id: 'a1',
        state: 'ready',
        lastTurnReason: 'end_turn',
        directory: '/work',
        timeline: [
          userMessage('u1', '调整样式'),
          toolItem('edit-1', { title: '编辑 src/a.css', toolKind: 'edit', status: 'completed', content: [{ type: 'diff', path: '/work/src/a.css', oldText: 'gap: 4px;\n', newText: 'gap: 8px;\n', truncated: false }] }),
          agentMessage('m1', '样式已调整。', { turnId: 'turn-1' }),
          turnItem('turn-1', 'end_turn'),
        ] as any,
      })],
    });
    await page.setViewportSize({ width: 1360, height: 820 });
    await openWorkbench(page);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    const panel = panelOf(page);
    await page.locator('[data-tool="inspector"]').click();
    const inspector = panel.locator('[data-acp-inspector]');
    await expect(inspector).toHaveAttribute('data-mode', 'overview');
    await expect(inspector).toHaveAttribute('data-layout', 'docked');
    const resizer = inspector.locator('[data-acp-inspector-resizer]');
    await expect(resizer).toHaveAttribute('role', 'separator');
    await expect(resizer).toHaveAttribute('aria-orientation', 'vertical');
    // Overview width is bounded by the fixed Overview limits (the pane is wide enough for the full max).
    await expect(resizer).toHaveAttribute('aria-valuemin', '260');
    await expect(resizer).toHaveAttribute('aria-valuemax', '440');
    const initialWidth = Number(await resizer.getAttribute('aria-valuenow'));
    expect(initialWidth).toBe(320);

    // The separator is in the Tab sequence: Tab leaves it and Shift+Tab comes back by keyboard.
    await resizer.focus();
    await page.keyboard.press('Tab');
    await expect(resizer).not.toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(resizer).toBeFocused();
    // Read the ring once the focus styles settle; a keyboard focus can be sampled mid-style-update.
    const ring = () => resizer.evaluate((node) => {
      const style = getComputedStyle(node);
      const probe = document.createElement('span');
      probe.style.color = 'var(--accent)';
      node.parentElement!.appendChild(probe);
      const accent = getComputedStyle(probe).color;
      probe.remove();
      const outlineColor = style.outlineColor;
      return {
        focusVisible: node.matches(':focus-visible'),
        outline: `${style.outlineStyle} ${style.outlineWidth}`,
        accentRing: outlineColor === accent,
        distinctFromPanel: outlineColor !== getComputedStyle(node.parentElement!).backgroundColor,
        accentLine: getComputedStyle(node, '::after').backgroundColor === accent,
      };
    });
    await expect.poll(ring).toEqual({ focusVisible: true, outline: 'solid 2px', accentRing: true, distinctFromPanel: true, accentLine: true });

    // Arrow keys step by 16px, Home/End jump to the advertised limits, and the rendered width follows.
    await page.keyboard.press('ArrowLeft');
    await expect(resizer).toHaveAttribute('aria-valuenow', String(initialWidth + 16));
    await expect.poll(async () => Math.round((await inspector.boundingBox())!.width)).toBe(initialWidth + 16);
    await page.keyboard.press('ArrowRight');
    await expect(resizer).toHaveAttribute('aria-valuenow', String(initialWidth));
    await page.keyboard.press('Home');
    await expect(resizer).toHaveAttribute('aria-valuenow', '260');
    await page.keyboard.press('ArrowRight');
    await expect(resizer).toHaveAttribute('aria-valuenow', '260');
    await page.keyboard.press('End');
    await expect(resizer).toHaveAttribute('aria-valuenow', '440');
    await page.keyboard.press('ArrowLeft');
    await expect(resizer).toHaveAttribute('aria-valuenow', '440');
    await expect.poll(async () => Math.round((await inspector.boundingBox())!.width)).toBe(440);

    // Pointer dragging shares the same limits.
    const box = (await resizer.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + 40);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 600, box.y + 40, { steps: 4 });
    await page.mouse.up();
    await expect(resizer).toHaveAttribute('aria-valuenow', '260');
    // Dragging far past the other end stops at the same maximum the keyboard reaches.
    const narrowBox = (await resizer.boundingBox())!;
    await page.mouse.move(narrowBox.x + narrowBox.width / 2, narrowBox.y + 40);
    await page.mouse.down();
    await page.mouse.move(narrowBox.x + narrowBox.width / 2 - 900, narrowBox.y + 40, { steps: 4 });
    await page.mouse.up();
    await expect(resizer).toHaveAttribute('aria-valuenow', '440');

    // Double-click restores the default width.
    await resizer.dblclick();
    await expect(resizer).toHaveAttribute('aria-valuenow', String(initialWidth));
  });
}

test('execute tool renders structured mini-console card with parsed exit code, duration, wrap toggle and no ligatures, and composer disables spellcheck/autocorrect', async ({ page }) => {
  const command = 'grep -nE "background|border-color|--bg|--sidebar|--surface" src/styles/shell.css | head -n 45';
  const rawOutput = [
    'Created At: 2026-12-03T00:16:59Z',
    'Completed At: 2026-12-03T00:17:01Z',
    'Command exited with code 0.',
    '',
    'Command output:',
    '11:  background: var(--sidebar);',
    '18::root { --chrome-h: 50px; }',
  ].join('\n');
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1',
      state: 'ready',
      timeline: [
        userMessage('u1', '检查样式变量'),
        toolItem('exec-1', {
          title: command,
          toolKind: 'execute',
          status: 'completed',
          content: [{ type: 'text', text: rawOutput, truncated: false }],
        }),
        agentMessage('m1', '检查完成。'),
        turnItem('turn-1', 'end_turn'),
      ] as any,
    })],
  });
  await openWorkbench(page);
  await page.evaluate(() => {
    const copied: string[] = [];
    Object.assign(window, { __copied: copied });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value: string) => { copied.push(value); } } });
  });
  const panel = panelOf(page);

  // Composer textarea disables macOS spellcheck / autocorrect.
  const input = panel.locator('[data-acp-composer] textarea');
  await expect(input).toHaveAttribute('spellcheck', 'false');
  await expect(input).toHaveAttribute('autocorrect', 'off');
  await expect(input).toHaveAttribute('autocapitalize', 'off');

  // Expand the process and the execute step.
  await panel.locator('[data-acp-process] [class*="processHead"] > button[aria-expanded]').click();
  const step = panel.locator('[data-item-id="tool:exec-1"]');
  const monoTitle = step.locator('[data-mono]').first();
  expect(await monoTitle.evaluate((el) => getComputedStyle(el).fontVariantLigatures)).toBe('none');
  await step.locator('> button[aria-expanded]').click();

  const card = step.locator('[data-acp-command-output]');
  await expect(card).toBeVisible();
  await expect(card.locator('[data-acp-command-exit="0"]')).toContainText('退出码 0');
  await expect(card.locator('[data-acp-command-duration]')).toHaveText('2s');
  await expect(card.locator('[data-acp-command-lines]')).toHaveText('2 行');
  // No noisy "Created At:" header in the body; copy button copies clean output body.
  await expect(card.locator('pre')).not.toContainText('Created At:');
  await expect(card.locator('pre')).toContainText('11:  background: var(--sidebar);');

  const wrapBtn = card.locator('[data-acp-command-wrap]');
  await expect(wrapBtn).toHaveAttribute('aria-pressed', 'true');
  await wrapBtn.click();
  await expect(wrapBtn).toHaveAttribute('aria-pressed', 'false');

  await card.getByRole('button', { name: '复制工具输出', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__copied.at(-1))).toBe(
    '11:  background: var(--sidebar);\n18::root { --chrome-h: 50px; }',
  );
});

test('jump-to-latest works immediately while AI is actively streaming and sending a new turn resumes auto-follow', async ({ page }) => {
  const history = Array.from({ length: 24 }, (_, index) => agentMessage(`h${index}`, `历史段落 ${index}：用来撑满时间线滚动区。`.repeat(3)));
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({ id: 'a1', state: 'running', timeline: [...history, userMessage('u1', '开始输出')] })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  const log = panel.getByRole('log');
  const jump = panel.locator('[data-acp-jump]');
  const distance = () => log.evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight);
  await expect.poll(distance).toBeLessThanOrEqual(2);

  // Scroll up to pause auto-follow while AI streams rapid chunks.
  await log.evaluate((node) => { node.scrollTop = 0; node.dispatchEvent(new Event('scroll')); });
  await expect(jump).toBeVisible();

  let seq = 2;
  await send(page, { sessionId: 'a1', seq: seq++, kind: 'chunk', messageId: 'stream-1', role: 'agent', text: '正在输出第一段。\n\n', truncated: false, turnId: 'turn-1', subagent: null });
  await send(page, { sessionId: 'a1', seq: seq++, kind: 'chunk', messageId: 'stream-1', role: 'agent', text: '正在输出第二段。\n\n', truncated: false, turnId: 'turn-1', subagent: null });

  // Clicking "回到最新" while streaming snaps straight to bottom and keeps following subsequent chunks.
  await jump.click();
  await expect(jump).toHaveCount(0);
  await expect.poll(distance).toBeLessThanOrEqual(2);

  for (let i = 0; i < 6; i += 1) {
    await send(page, { sessionId: 'a1', seq: seq++, kind: 'chunk', messageId: 'stream-1', role: 'agent', text: `后续流式内容 ${i}，确保自动跟随稳定。\n\n`, truncated: false, turnId: 'turn-1', subagent: null });
  }
  await expect(panel.locator('[data-item-id="stream-1"]')).toContainText('后续流式内容 5');
  await expect.poll(distance).toBeLessThanOrEqual(2);
  await expect(jump).toHaveCount(0);

  // Scroll up again, then submit a new prompt via the composer: auto-follow resumes automatically.
  await send(page, { sessionId: 'a1', seq: seq++, kind: 'snapshot', snapshot: snapshot({ id: 'a1', state: 'ready', seq, timeline: [...history, userMessage('u1', '开始输出'), agentMessage('stream-1', '输出完毕')] }) });
  await log.evaluate((node) => { node.scrollTop = 0; node.dispatchEvent(new Event('scroll')); });
  await expect(jump).toBeVisible();
  const input = panel.locator('[data-acp-composer] textarea');
  await input.fill('下一轮问题');
  await input.press('Enter');
  await expect(jump).toHaveCount(0);
  await expect.poll(distance).toBeLessThanOrEqual(2);
});

test('session-wide changed files pill opens a live Diff drawer with wrap toggle, and access cards answer keyboard shortcuts', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  const edit1 = toolItem('e1', {
    title: '编辑 src/one.ts',
    toolKind: 'edit',
    status: 'completed',
    content: [{ type: 'diff', path: 'src/one.ts', oldText: 'const a = 1;\n', newText: 'const a = 2;\n', truncated: false }],
  });
  const access = {
    kind: 'access',
    id: 'acc-kbd',
    accessKind: 'read',
    path: 'D:/outside/secret.txt',
    detail: null,
    decision: 'pending',
    requestId: 'req-acc-1',
    diff: null,
    turnId: 'turn-1',
    subagent: null,
  };
  const timeline: any[] = [userMessage('u1', '修改文件'), edit1, agentMessage('m1', '改完第一个'), turnItem('turn-1', 'end_turn'), access];
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1',
      state: 'waiting_permission',
      directory: 'C:/work',
      timeline,
      pending: ['req-acc-1'],
    })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);

  // R6: Right-hand Inspector starts closed by default, surfacing the lightweight bottom session-files pill immediately.
  const inspector = panel.locator('[data-acp-inspector]');
  await expect(inspector).toHaveCount(0);

  // Session-wide changed-files pill in the status dock opens the live Diff overlay inside the Inspector.
  const pill = panel.locator('[data-acp-session-files]');
  await expect(pill).toBeVisible();
  await expect(pill).toContainText('共改动 1 个文件');
  await pill.click();
  const drawer = panel.locator('[data-acp-diff-drawer]');
  await expect(drawer).toBeVisible();
  await expect(drawer).toContainText('one.ts');

  // Diff wrap toggle switches between wrapped and horizontal-scroll rows.
  const wrapBtn = drawer.locator('[data-diff-wrap]').first();
  await expect(wrapBtn).toHaveAttribute('aria-pressed', 'true');
  await wrapBtn.click();
  await expect(wrapBtn).toHaveAttribute('aria-pressed', 'false');
  await expect(drawer.locator('[data-nowrap]')).toHaveCount(1);

  // Live streaming edits update the already-open Diff drawer automatically.
  const edit2 = toolItem('e2', {
    title: '编辑 src/two.ts',
    toolKind: 'edit',
    status: 'completed',
    content: [{ type: 'diff', path: 'src/two.ts', oldText: null, newText: 'export const two = 2;\n', truncated: false }],
  });
  await send(page, {
    sessionId: 'a1',
    seq: 2,
    kind: 'snapshot',
    snapshot: snapshot({
      id: 'a1',
      state: 'waiting_permission',
      directory: 'C:/work',
      seq: 2,
      timeline: [...timeline, edit2],
      pending: ['req-acc-1'],
    }),
  });
  await expect(drawer.locator('[data-acp-diff-drawer-file="src/two.ts"]')).toBeVisible();
  await drawer.locator('[data-acp-diff-drawer-close]').click();
  await expect(drawer).toHaveCount(0);
  if (await inspector.count()) {
    await inspector.locator('[data-acp-inspector-close]').click();
  }
  await expect(pill).toContainText('共改动 2 个文件');

  // Pressing `1` while the pending AcpAccessCard is docked in the bottom Action Dock answers "allow once".
  const card = panel.locator('[data-acp-ask-dock="expanded"] [data-card="access"][data-request-id="req-acc-1"]');
  await card.locator('button').first().focus();
  await page.keyboard.press('1');
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.accessAnswers)).toEqual([['a1', 'req-acc-1', 'once']]);
});

test('Alt+ArrowUp/Down preserves native cursor movement in ACP composer while jumping turns outside inputs (R3)', async ({ page }) => {
  const filler = (label: string) => Array.from({ length: 8 }, (_, i) => `${label} 回复段落 ${i}：撑出足够滚动距离。`.repeat(3)).join('\n\n');
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1',
      state: 'ready',
      timeline: [
        userMessage('u1', '第一轮问题'),
        agentMessage('m1', filler('第一轮')),
        userMessage('u2', '第二轮问题'),
        agentMessage('m2', filler('第二轮')),
        userMessage('u3', '第三轮问题'),
        agentMessage('m3', filler('第三轮')),
      ],
    })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  const log = panel.getByRole('log');
  const input = panel.locator('[data-acp-composer] textarea');

  // Focusing the composer textarea and pressing Alt+ArrowUp must NOT jump turns or exit auto-follow.
  await input.fill('第一行内容\n第二行内容');
  await input.focus();
  await expect(panel.locator('[data-item-id="m3"]')).toBeVisible();
  await expect.poll(() => log.evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight)).toBeLessThanOrEqual(4);
  await expect(panel.locator('[data-acp-jump]')).toHaveCount(0);
  await page.keyboard.press('Alt+ArrowUp');
  await expect(input).toBeFocused();
  await expect(panel.locator('[data-acp-jump]')).toHaveCount(0);
  await expect.poll(() => log.evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight)).toBeLessThanOrEqual(4);
  const scrollBeforeJump = await log.evaluate((node) => node.scrollTop);
  expect(scrollBeforeJump).toBeGreaterThan(200);

  // Moving focus out of editable inputs to the timeline log preserves Alt+ArrowUp turn jumping.
  await log.focus();
  await page.keyboard.press('Alt+ArrowUp');
  await expect(panel.locator('[data-acp-jump]')).toBeVisible();
  await expect.poll(() => log.evaluate((node) => node.scrollTop)).toBeLessThan(scrollBeforeJump - 80);
});

test('timeline scrollspy highlights active turn in Inspector and docked overview deduplicates v1 Plan (R6)', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  const filler = (label: string) => Array.from({ length: 12 }, (_, i) => `${label} 长段落 ${i}：确保每轮高度超过半屏。`.repeat(3)).join('\n\n');
  const edit = toolItem('e1', {
    title: '编辑 src/plan.ts',
    toolKind: 'edit',
    status: 'completed',
    content: [{ type: 'diff', path: 'src/plan.ts', oldText: 'const a = 1;\n', newText: 'const a = 2;\n', truncated: false }],
  });
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1',
      state: 'ready',
      plan: [{ content: '整理架构', priority: 'high', status: 'in_progress' }],
      timeline: [
        { ...userMessage('u1', '第一轮目标'), turnId: 'turn-1' },
        { ...agentMessage('m1', filler('第一轮')), turnId: 'turn-1' },
        { ...userMessage('u2', '第二轮目标'), turnId: 'turn-2' },
        { ...edit, turnId: 'turn-2' },
        { ...agentMessage('m2', filler('第二轮')), turnId: 'turn-2' },
        { ...userMessage('u3', '第三轮目标'), turnId: 'turn-3' },
        { ...agentMessage('m3', filler('第三轮')), turnId: 'turn-3' },
      ] as any,
    })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  const log = panel.getByRole('log');
  const inspector = panel.locator('[data-acp-inspector]');
  // R6: Inspector stays closed across 3 ordinary turns until explicitly opened.
  await expect(inspector).toHaveCount(0);
  await page.locator('[data-tool="inspector"]').click();
  await expect(inspector).toBeVisible();

  // Docked Inspector overview suppresses top pinned v1 Plan; Plan & Turn Outline live on the Activity tab.
  await expect(panel.locator('[data-acp-plan]')).toHaveCount(0);
  await inspector.locator('[data-acp-inspector-tab="activity"]').click();
  await expect(inspector.locator('[data-acp-inspector-section="plan"]')).toBeVisible();

  // Switching to Changes tab and opening Diff mode restores the pinned top v1 Plan.
  await inspector.locator('[data-acp-inspector-tab="changes"]').click();
  await inspector.locator('[data-acp-inspector-file="src/plan.ts"]').click();
  await expect(inspector.locator('[data-acp-diff-drawer]')).toBeVisible();
  await expect(panel.locator('[data-acp-plan]')).toHaveCount(1);

  // Returning to overview hides the duplicate top v1 Plan again.
  await inspector.locator('[data-acp-inspector-back]').click();
  await expect(panel.locator('[data-acp-plan]')).toHaveCount(0);

  // Scrolling from bottom to top updates aria-current="location" on the Turn Outline in Activity tab.
  await inspector.locator('[data-acp-inspector-tab="activity"]').click();
  const turn1 = inspector.locator('[data-acp-inspector-turn="turn-1"]');
  const turn3 = inspector.locator('[data-acp-inspector-turn="turn-3"]');
  await expect(turn3).toHaveAttribute('aria-current', 'location');
  await log.evaluate((node) => { node.scrollTop = 0; node.dispatchEvent(new Event('scroll')); });
  await expect(turn1).toHaveAttribute('aria-current', 'location');
  await expect(turn3).not.toHaveAttribute('aria-current', 'location');
});

test('clicking a turn in the Inspector outline highlights that exact turn instead of the previous turn, even while streaming', async ({ page }) => {
  const longBlock = (label: string) => Array.from({ length: 14 }, (_, i) => `${label} 第 ${i + 1} 段说明：用于撑高单轮内容以便测试跳转与滚动高亮。`).join('\n\n');
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1',
      state: 'running',
      timeline: [
        { ...userMessage('u1', '第 1 轮问题'), turnId: 'turn-1' },
        { ...agentMessage('m1', longBlock('第一轮回复')), turnId: 'turn-1' },
        { ...userMessage('u2', '第 2 轮问题'), turnId: 'turn-2' },
        { ...agentMessage('m2', longBlock('第二轮回复')), turnId: 'turn-2' },
        { ...userMessage('u3', '第 3 轮问题（MQ + Redis 合并 + 分布式锁）'), turnId: 'turn-3' },
        { ...agentMessage('m3', longBlock('第三轮长输出')), turnId: 'turn-3' },
      ] as any,
    })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  const log = panel.getByRole('log');
  await page.locator('[data-tool="inspector"]').click();
  const inspector = panel.locator('[data-acp-inspector]');
  await expect(inspector).toBeVisible();
  await inspector.locator('[data-acp-inspector-tab="activity"]').click();

  const turn1 = inspector.locator('[data-acp-inspector-turn="turn-1"]');
  const turn2 = inspector.locator('[data-acp-inspector-turn="turn-2"]');
  const turn3 = inspector.locator('[data-acp-inspector-turn="turn-3"]');

  // Start scrolled at the top so clicking turn-3 must jump down into a long conversation.
  await log.evaluate((node) => { node.scrollTop = 0; node.dispatchEvent(new Event('scroll')); });
  await expect(turn1).toHaveAttribute('aria-current', 'location');

  // Clicking turn-3 must highlight turn-3 (never turn-2), and land u3 near the top of the timeline.
  await turn3.click();
  await expect(turn3).toHaveAttribute('aria-current', 'location');
  await expect(turn2).not.toHaveAttribute('aria-current', 'location');
  await expect.poll(async () => {
    const logBox = (await log.boundingBox())!;
    const u3Box = (await panel.locator('[data-item-id="u3"]').boundingBox())!;
    return Math.round(u3Box.y - logBox.y);
  }).toBeLessThanOrEqual(48);

  // Appending live streaming output to turn-3 must not pull the highlight back to turn-2.
  await page.evaluate(() => (window as any).__acpEvent({
    sessionId: 'a1',
    seq: 2,
    kind: 'chunk',
    messageId: 'm3',
    role: 'agent',
    text: '\n\n追加流式输出一段内容',
    truncated: false,
    turnId: 'turn-3',
    subagent: null,
  }));
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(turn3).toHaveAttribute('aria-current', 'location');
  await expect(turn2).not.toHaveAttribute('aria-current', 'location');

  // Clicking turn-2 must highlight turn-2 (never turn-1).
  await turn2.click();
  await expect(turn2).toHaveAttribute('aria-current', 'location');
  await expect(turn1).not.toHaveAttribute('aria-current', 'location');
  await expect(turn3).not.toHaveAttribute('aria-current', 'location');

  // Scrolling manually back to the top releases the pinned selection and highlights turn-1.
  await log.evaluate((node) => { node.scrollTop = 0; node.dispatchEvent(new Event('scroll')); });
  await expect(turn1).toHaveAttribute('aria-current', 'location');
  await expect(turn2).not.toHaveAttribute('aria-current', 'location');
});

test('multi-match find marks only the current occurrence with data-find-current and streaming unread counts anchor growth (R7)', async ({ page }) => {
  const repeated = '第一处 alpha 命中，中间间隔一段说明，第二处 alpha 命中，再间隔一段，第三处 alpha 命中。';
  const filler = Array.from({ length: 22 }, (_, i) => agentMessage(`h${i}`, `历史消息 ${i}：撑满滚动容器。`.repeat(3)));
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1',
      state: 'running',
      timeline: [...filler, userMessage('u1', '检查关键词'), agentMessage('m-multi', repeated)],
    })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  const log = panel.getByRole('log');

  // Search "alpha" inside a single message with 3 occurrences.
  await log.focus();
  await page.keyboard.press('ControlOrMeta+Shift+F');
  const search = page.getByRole('search').getByRole('searchbox');
  await expect(search).toBeVisible();
  await search.fill('alpha');

  const marks = panel.locator('[data-item-id="m-multi"] mark');
  await expect(marks).toHaveCount(3);
  await expect(marks.nth(0)).toHaveAttribute('data-find-current', 'true');
  await expect(marks.nth(1)).not.toHaveAttribute('data-find-current', 'true');
  await expect(marks.nth(2)).not.toHaveAttribute('data-find-current', 'true');

  // Verify the current mark has distinct highlight styling compared to non-current marks.
  const bg0 = await marks.nth(0).evaluate((el) => getComputedStyle(el).backgroundColor);
  const bg1 = await marks.nth(1).evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(bg0).not.toBe(bg1);

  // Stepping with Enter moves data-find-current cleanly to occurrence 1 and then 2.
  await search.press('Enter');
  await expect(marks.nth(0)).not.toHaveAttribute('data-find-current', 'true');
  await expect(marks.nth(1)).toHaveAttribute('data-find-current', 'true');
  await search.press('Enter');
  await expect(marks.nth(1)).not.toHaveAttribute('data-find-current', 'true');
  await expect(marks.nth(2)).toHaveAttribute('data-find-current', 'true');
  await search.press('Escape');

  // Streaming unread: scroll up while the SAME last message continues receiving chunks.
  await log.evaluate((node) => { node.scrollTop = 0; node.dispatchEvent(new Event('scroll')); });
  const jump = panel.locator('[data-acp-jump]');
  await expect(jump).toBeVisible();
  await expect(jump).not.toHaveAttribute('data-has-unread', 'true');

  await send(page, { sessionId: 'a1', seq: 2, kind: 'chunk', messageId: 'm-multi', role: 'agent', text: '\n新增流式片段。', truncated: false, turnId: 'turn-1', subagent: null });
  await expect(jump).toHaveAttribute('data-has-unread', 'true');
  await expect(jump).toContainText('1');
  await expect(jump).toContainText('新输出');

  await send(page, { sessionId: 'a1', seq: 3, kind: 'chunk', messageId: 'm-multi', role: 'agent', text: '继续输出更多字符。'.repeat(60), truncated: false, turnId: 'turn-1', subagent: null });
  await expect(jump).toContainText(/约 \d+ 字/);

  await jump.click();
  await expect(jump).toHaveCount(0);
});

test('embedded Diff expands skipped context, applies syntax highlighting, copies unified patch, and keeps narrow file filter (R8)', async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, { __copied: [] });
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (value: string) => { (window as any).__copied.push(value); } },
    });
  });

  const beforeLines = Array.from({ length: 42 }, (_, i) => `export const value${i + 1} = ${i + 1};`);
  const afterLines = [...beforeLines];
  afterLines[1] = 'export const value2 = 200;';
  afterLines[39] = 'export const value40 = 4000;';

  const manyDiffs = [
    toolItem('e-main', {
      title: '编辑 src/calc.ts',
      toolKind: 'edit',
      status: 'completed',
      content: [{
        type: 'diff',
        path: 'src/calc.ts',
        oldText: beforeLines.join('\n') + '\n',
        newText: afterLines.join('\n') + '\n',
        truncated: false,
      }],
    }),
    toolItem('e-partial', {
      title: '局部补丁 src/partial.ts',
      toolKind: 'edit',
      status: 'completed',
      content: [{
        type: 'diff',
        path: 'src/partial.ts',
        oldText: beforeLines.join('\n') + '\n',
        newText: afterLines.join('\n') + '\n',
        truncated: false,
        change: 'patch',
        partial: true,
      }],
    }),
    ...Array.from({ length: 13 }, (_, idx) => toolItem(`e-extra-${idx}`, {
      title: `编辑 src/file-${idx}.ts`,
      toolKind: 'edit',
      status: 'completed',
      content: [{
        type: 'diff',
        path: `src/file-${idx}.ts`,
        oldText: `export const n = ${idx};\n`,
        newText: `export const n = ${idx + 1};\n`,
        truncated: false,
      }],
    })),
  ];

  await page.setViewportSize({ width: 1360, height: 820 });
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({ id: 'a1', directory: 'C:/work', timeline: [userMessage('u1', '批量重构'), ...manyDiffs] as any })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  await page.locator('[data-tool="inspector"]').click();
  const inspector = panel.locator('[data-acp-inspector]');
  await expect(inspector).toBeVisible();

  // Open src/calc.ts in embedded Diff view.
  await inspector.locator('[data-acp-inspector-file="src/calc.ts"]').click();
  const drawer = inspector.locator('[data-acp-diff-drawer]');
  await expect(drawer).toBeVisible();

  // Syntax highlighting tokens render asynchronously for .ts files.
  await expect.poll(() => drawer.locator('[data-content="diff"] .tok-keyword').count()).toBeGreaterThan(0);

  // Clicking the skipped context bar expands adjacent unchanged lines.
  const skipBtn = drawer.locator('[data-diff-skip-expand]').first();
  await expect(skipBtn).toBeVisible();
  const rowsBefore = await drawer.locator('[data-content="diff"] [data-op]').count();
  await skipBtn.click();
  await expect.poll(() => drawer.locator('[data-content="diff"] [data-op]').count()).toBeGreaterThan(rowsBefore);

  // Copy Patch emits standard unified diff text.
  await drawer.locator('[data-diff-copy-patch]').first().click();
  await expect.poll(() => page.evaluate(() => (window as any).__copied.at(-1))).toContain('--- a/src/calc.ts');
  const copiedPatch = await page.evaluate(() => (window as any).__copied.at(-1) as string);
  expect(copiedPatch).toContain('+++ b/src/calc.ts');
  expect(copiedPatch).toContain('@@ ');
  expect(copiedPatch).toContain('-export const value2 = 2;');
  expect(copiedPatch).toContain('+export const value2 = 200;');

  // Partial patch diff must NOT offer expandable skip buttons.
  await drawer.locator('[data-acp-diff-drawer-file="src/partial.ts"]').click();
  await expect(drawer.locator('[data-diff-skip-expand]')).toHaveCount(0);

  // Narrow viewport (< 460px drawer width via 720px window overlay) keeps file filter above .diffFileStrip.
  await page.setViewportSize({ width: 440, height: 760 });
  const stripFilter = drawer.locator('[data-acp-diff-strip-filter]');
  await expect(stripFilter).toBeVisible();
  await stripFilter.fill('file-11');
  const pills = drawer.locator('[data-acp-diff-file-strip] [role="tab"]');
  await expect(pills).toHaveCount(1);
  await expect(pills.first()).toContainText('file-11.ts');
});

test('inline standalone timeline Diff cards disable skip expansion for partial patches and preserve oldPath on copy patch (R8)', async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, { __copied: [] });
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (value: string) => { (window as any).__copied.push(value); } },
    });
  });

  const beforeLines = Array.from({ length: 30 }, (_, i) => `export const item${i + 1} = ${i + 1};`);
  const afterLines = [...beforeLines];
  afterLines[1] = 'export const item2 = 22;';
  afterLines[27] = 'export const item28 = 288;';

  const partialTool = toolItem('t-partial', {
    title: '局部应用 src/snippet.ts',
    toolKind: 'edit',
    status: 'completed',
    content: [{
      type: 'diff',
      path: 'src/snippet.ts',
      oldText: beforeLines.join('\n') + '\n',
      newText: afterLines.join('\n') + '\n',
      truncated: false,
      change: 'patch',
      oldPath: null,
      isBinary: false,
      partial: true,
    }],
  });
  const renameTool = toolItem('t-rename', {
    title: '重命名 src/newName.ts',
    toolKind: 'move',
    status: 'completed',
    content: [{
      type: 'diff',
      path: 'src/newName.ts',
      oldText: 'export const legacy = 1;\n',
      newText: 'export const legacy = 2;\n',
      truncated: false,
      change: 'rename',
      oldPath: 'src/oldName.ts',
      isBinary: false,
      partial: false,
    }],
  });

  // Omit leading user message so both tool calls render standalone inline in the timeline (AcpToolBody).
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({ id: 'a1', directory: 'C:/work', timeline: [partialTool, renameTool] as any })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);

  // Open the inline partial diff card: skip bar must stay non-expandable (no button).
  const partialCard = panel.locator('[data-item-id="tool:t-partial"]');
  await partialCard.getByRole('button', { name: /局部应用 src\/snippet\.ts/ }).click();
  await expect(partialCard.locator('[data-content="diff"]')).toBeVisible();
  await expect(partialCard.locator('[data-diff-skip-expand]')).toHaveCount(0);
  await expect(partialCard.locator('[data-content="diff"]')).toContainText('行未改动');

  // Open the inline renamed diff card and copy its unified patch: headers must preserve oldPath -> path.
  const renameCard = panel.locator('[data-item-id="tool:t-rename"]');
  await renameCard.getByRole('button', { name: /重命名 src\/newName\.ts/ }).click();
  await expect(renameCard.locator('[data-content="diff"]')).toBeVisible();
  await renameCard.locator('[data-diff-copy-patch]').click();
  await expect.poll(() => page.evaluate(() => (window as any).__copied.at(-1))).toContain('--- a/src/oldName.ts');
  const patch = await page.evaluate(() => (window as any).__copied.at(-1) as string);
  expect(patch).toContain('+++ b/src/newName.ts');
  expect(patch).toContain('-export const legacy = 1;');
  expect(patch).toContain('+export const legacy = 2;');
});

test('inline timeline diff comments synchronize with Inspector and invalid Mermaid falls back safely to source (R4, R7)', async ({ page }) => {
  const diffTool = toolItem('t-edit', {
    title: '编辑 src/demo.ts',
    toolKind: 'edit',
    status: 'completed',
    content: [{
      type: 'diff',
      path: 'src/demo.ts',
      oldText: 'export const x = 1;\n',
      newText: 'export const x = 2;\n',
      truncated: false,
      change: 'modify',
      oldPath: null,
      isBinary: false,
      partial: false,
    }],
  });
  const badMermaid = agentMessage('m-bad-mermaid', [
    '下面是一个无效图表：',
    '',
    '```mermaid',
    'flowchart TD',
    '  A --> --> --> {{{invalid',
    '```',
  ].join('\n'));
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({ id: 'a1', directory: 'C:/work', timeline: [diffTool, badMermaid] as any })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);

  // Invalid Mermaid degrades gracefully to source mode without crashing or rendering unsafe nodes.
  const mermaid = panel.locator('[data-item-id="m-bad-mermaid"] [data-acp-mermaid]');
  await expect(mermaid).toBeVisible();
  await expect(mermaid).toHaveAttribute('data-mermaid-mode', 'source');
  await expect(mermaid).toContainText('A --> --> --> {{{invalid');
  await expect(mermaid.locator('script')).toHaveCount(0);

  // Adding a comment inside the inline timeline diff card syncs immediately to the Inspector comments bar.
  const card = panel.locator('[data-item-id="tool:t-edit"]');
  await card.getByRole('button', { name: /编辑 src\/demo\.ts/ }).click();
  await expect(card.locator('[data-content="diff"]')).toBeVisible();
  await card.locator('[data-diff-comment-add]').first().click();
  await card.locator('[data-diff-comment-input]').fill('内联批注同步验证');
  await card.locator('[data-diff-comment-save]').click();
  await expect(card.locator('[data-diff-comment-count="1"]')).toBeVisible();
  await page.locator('[data-tool="inspector"]').click();
  await expect(panel.locator('[data-acp-inspector-comments-count="1"]')).toBeVisible();
});
