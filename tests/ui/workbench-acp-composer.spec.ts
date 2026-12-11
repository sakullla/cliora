import { type Locator, type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { installPromptFixtureBridge, installRichPromptFixtures } from '../../scripts/capture-prompt-fixtures.mjs';
import { agentMessage, installAcpMock, openPaneMenuItem, openWorkbench, snapshot } from './acpMock';

/**
 * The conversation's input and session-level controls (T5): Enter and input-method
 * composition, `/` commands, `@` files, image and file attachments, prompt history,
 * mode and configuration selectors, the login panel, elicitation forms and the
 * history dialog. Everything runs on the synthetic host in acpMock.ts; no CLI or
 * model is involved.
 */

const panelOf = (page: Page, id = 'a1') => page.locator(`[data-acp="true"][data-pane-session="${id}"]`);
const inputOf = (panel: Locator) => panel.getByRole('combobox', { name: '给 Codex 的消息', exact: true })
  .or(panel.getByRole('textbox', { name: '给 Codex 的消息', exact: true }));
const testState = (page: Page) => page.evaluate(() => (window as any).__acpTest);
const userMessage = (id: string, text: string) => ({ kind: 'message' as const, id, role: 'user' as const, text, truncated: false, turnId: 'turn-0', subagent: null });
const textAgent = { protocolVersion: 1, agentInfo: null, promptCapabilities: { image: false, audio: false, embeddedContext: false }, sessionCapabilities: { list: false, resume: false, delete: false, close: false }, loadSession: false, authMethods: [] };
const imageAgent = { ...textAgent, promptCapabilities: { image: true, audio: false, embeddedContext: true } };

/** A 1×1 PNG. */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

/** Paste image files (and nothing else) into an input, as a clipboard paste does. */
async function pasteImages(target: Locator, names: string[], bytes = 0) {
  await target.evaluate((node, { names, data, bytes }) => {
    const transfer = new DataTransfer();
    for (const name of names) {
      const body = bytes > 0 ? new Uint8Array(bytes) : Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
      transfer.items.add(new File([body], name, { type: 'image/png' }));
    }
    node.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  }, { names, data: PNG, bytes });
}

async function dropImage(target: Locator, name: string) {
  await target.evaluate((node, { name, data }) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([Uint8Array.from(atob(data), (char) => char.charCodeAt(0))], name, { type: 'image/png' }));
    node.dispatchEvent(new DragEvent('dragover', { dataTransfer: transfer, bubbles: true, cancelable: true }));
    node.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
  }, { name, data: PNG });
}

test('Enter waits for the input method, Shift+Enter adds a line, a running turn keeps the draft, a failed send keeps everything and history comes back', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', agent: imageAgent, timeline: [userMessage('u0', '先读 README'), agentMessage('m0', '读完了。')] })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);
  await expect(input).toBeVisible();

  // While an input method composes, Enter belongs to the composition and sends nothing.
  await input.click();
  await input.evaluate((node) => node.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' })));
  await input.fill('你好');
  await input.evaluate((node) => node.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 229, bubbles: true, cancelable: true, isComposing: true })));
  await input.evaluate((node) => node.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true })));
  expect((await testState(page)).prompts).toEqual([]);
  // The composition ends; the next Enter sends exactly once.
  await input.evaluate((node) => node.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你好' })));
  await input.press('Enter');
  await expect.poll(async () => (await testState(page)).prompts).toEqual([['a1', '你好']]);
  await expect(input).toHaveValue('');

  // Shift+Enter is a new line, not a send.
  await input.pressSequentially('第一行');
  await input.press('Shift+Enter');
  await input.pressSequentially('第二行');
  await expect(input).toHaveValue('第一行\n第二行');
  expect((await testState(page)).prompts).toHaveLength(1);
  await input.press('Enter');
  await expect.poll(async () => (await testState(page)).prompts.at(-1)).toEqual(['a1', '第一行\n第二行']);

  // A running turn: the draft stays editable, Enter queues it instead of sending, and
  // the main button stops the turn.
  await page.evaluate(() => (window as any).__acpSessionState('a1', { state: 'running', seq: 5 }));
  await expect(panel.getByRole('button', { name: '停止', exact: true })).toBeVisible();
  await expect(panel.getByRole('button', { name: '发送', exact: true })).toHaveCount(0);
  await expect(input).toBeEnabled();
  await input.fill('下一步：跑单测');
  await expect(panel.getByRole('button', { name: '加入队列', exact: true })).toBeVisible();
  await input.press('Enter');
  await expect(panel.locator('[data-acp-queue-item]')).toHaveCount(1);
  await expect(input).toHaveValue('');
  expect((await testState(page)).prompts).toHaveLength(2);
  await panel.getByRole('button', { name: '停止', exact: true }).click();
  expect((await testState(page)).cancels).toEqual(['a1']);
  await page.evaluate(() => (window as any).__acpSessionState('a1', { state: 'ready', seq: 6 }));
  // The stop paused the queue: nothing goes out, and the prompt comes back to edit.
  await expect(panel.locator('[data-acp-queue-paused]')).toBeVisible();
  expect((await testState(page)).prompts).toHaveLength(2);
  await panel.locator('[data-acp-queue-edit]').click();
  await panel.locator('[data-acp-queue-to-input]').click();
  await expect(input).toHaveValue('下一步：跑单测');
  await expect(panel.locator('[data-acp-queue]')).toHaveCount(0);

  // A refused send keeps the draft and its attachment and says why.
  await pasteImages(input, ['shot.png']);
  await expect(panel.getByRole('img', { name: '图片 图片 1 · shot.png' })).toBeVisible();
  await expect(input).toHaveValue('下一步：跑单测 [图片 1] ');
  await page.evaluate(() => { (window as any).__acpTest.failPrompt = 'agent 拒绝：上一轮还没结束'; });
  await input.press('Enter');
  await expect(panel.getByRole('alert').filter({ hasText: 'agent 拒绝：上一轮还没结束' })).toBeVisible();
  await expect(input).toHaveValue('下一步：跑单测 [图片 1] ');
  await expect(panel.getByRole('img', { name: '图片 图片 1 · shot.png' })).toBeVisible();
  await page.evaluate(() => { (window as any).__acpTest.failPrompt = null; });
  await panel.getByRole('button', { name: '发送', exact: true }).click();
  await expect.poll(async () => (await testState(page)).prompts.at(-1)).toEqual([
    'a1',
    '下一步：跑单测 [图片 1]',
  ]);
  const sent = (await testState(page)).attachments.at(-1);
  expect(sent).toEqual(['a1', [{ type: 'image', mimeType: 'image/png', dataBase64: PNG }]]);
  await expect(input).toHaveValue('');
  await expect(panel.getByRole('img', { name: '图片 图片 1 · shot.png' })).toHaveCount(0);

  // Up and down on an empty input walk the earlier prompts, newest first, then back to empty.
  // The newest prompt carried a picture that cannot come back with it: its reference goes and
  // the composer says so, instead of pointing the agent at a picture it never received.
  await input.press('ArrowUp');
  await expect(input).toHaveValue('下一步：跑单测');
  await expect(panel.locator('[data-acp-attach-notice]')).toContainText('上一条消息里的图片无法恢复，已移除图片引用');
  await input.press('ArrowUp');
  await expect(input).toHaveValue('第一行\n第二行');
  await input.press('ArrowUp');
  await expect(input).toHaveValue('你好');
  await input.press('ArrowUp');
  await expect(input).toHaveValue('先读 README');
  await input.press('ArrowDown');
  await expect(input).toHaveValue('你好');
  await input.press('ArrowDown');
  await input.press('ArrowDown');
  await input.press('ArrowDown');
  await expect(input).toHaveValue('');
});

test('a prompt that waits for an approval stays stoppable, and a stop keeps the draft and its attachments', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', agent: imageAgent })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);
  await expect(input).toBeVisible();
  await page.evaluate(() => { (window as any).__acpTest.holdPrompt = true; });
  await input.fill('读一下 D:/outside/notes.md');
  await pasteImages(input, ['shot.png']);
  await input.press('Enter');
  // Sending: no second send, the draft is still there.
  await expect(panel.getByRole('button', { name: '正在发送…', exact: true })).toBeDisabled();
  // The host opens the turn while the attachment waits for its card: the main button stops it.
  await page.evaluate(() => (window as any).__acpSessionState('a1', { state: 'running', seq: 2 }));
  const stop = panel.getByRole('button', { name: '停止', exact: true });
  await expect(stop).toBeEnabled();
  await stop.click();
  expect((await testState(page)).cancels).toEqual(['a1']);
  // The host refuses the prompt and removes its provisional message; nothing is lost here.
  await page.evaluate(() => (window as any).__acpReleasePrompt('本轮已停止，提示词没有发送'));
  await page.evaluate(() => (window as any).__acpSessionState('a1', { state: 'ready', seq: 3 }));
  await expect(panel.getByRole('alert').filter({ hasText: '本轮已停止，提示词没有发送' })).toBeVisible();
  await expect(input).toHaveValue('读一下 D:/outside/notes.md [图片 1] ');
  await expect(panel.getByRole('img', { name: '图片 图片 1 · shot.png' })).toBeVisible();
  await panel.getByRole('button', { name: '发送', exact: true }).click();
  await expect.poll(async () => (await testState(page)).prompts).toEqual([
    ['a1', '读一下 D:/outside/notes.md [图片 1]'],
  ]);
});

test('Escape in the input stops a running turn and keeps the draft, but an open list takes it first and an idle or stopping turn ignores it', async ({ page }) => {
  const commands = [{ name: 'review', description: '审查当前改动', hint: null }];
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', commands, timeline: [agentMessage('m0', '读完了。')] })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);
  await expect(input).toBeVisible();

  // Idle: Escape has nothing to stop.
  await input.click();
  await input.press('Escape');
  expect((await testState(page)).cancels).toEqual([]);

  await page.evaluate(() => (window as any).__acpSessionState('a1', { state: 'running', seq: 2 }));
  const stop = panel.getByRole('button', { name: '停止', exact: true });
  await expect(stop).toHaveAttribute('title', '停止本轮（Esc）');

  // An open command list closes on Escape; the turn keeps running.
  await input.pressSequentially('/rev');
  const list = panel.getByRole('listbox', { name: '命令', exact: true });
  await expect(list).toBeVisible();
  await input.press('Escape');
  await expect(list).toHaveCount(0);
  expect((await testState(page)).cancels).toEqual([]);

  // The next Escape stops the turn; what was typed stays in the input.
  await input.press('Escape');
  await expect.poll(async () => (await testState(page)).cancels).toEqual(['a1']);
  await expect(input).toHaveValue('/rev');

  // A turn already stopping is not asked again.
  await page.evaluate(() => (window as any).__acpSessionState('a1', { state: 'stopping', seq: 3 }));
  await expect(panel.getByRole('button', { name: '正在停止…', exact: true })).toBeDisabled();
  await input.press('Escape');
  expect((await testState(page)).cancels).toEqual(['a1']);

  // The workbench's shortcut list (reached via the unified top-bar `⋯` menu) names the conversation's keys.
  await openPaneMenuItem(page, '键盘快捷键');
  const shortcuts = page.getByRole('dialog', { name: '键盘快捷键' });
  await expect(shortcuts.getByRole('heading', { name: '对话', exact: true })).toBeVisible();
  await expect(shortcuts).toContainText('停止正在进行的一轮');
  await expect(shortcuts).toContainText('取回上一条消息');
});

test('the unified telemetry meter fuses live output speed while streaming and clears tok/s when idle, keeping average in details', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1',
      state: 'running',
      timeline: [userMessage('u1', '写一段说明')],
      info: { title: null, updatedAt: null, usage: { used: 24000, size: 200000, cost: { amount: 0.015, currency: 'USD' } } },
    })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  await expect(inputOf(panel)).toBeVisible();
  const telemetry = panel.locator('[data-acp-telemetry]');
  await expect(telemetry).toHaveAttribute('data-acp-telemetry', 'idle');
  await expect(telemetry).not.toContainText('tok/s');

  // 40 characters every 100 ms: about 100 tokens per second, fused live inside the single telemetry pill (R8).
  await page.evaluate(async () => {
    for (let index = 0; index < 16; index += 1) {
      (window as any).__acpEvent({ sessionId: 'a1', seq: 2 + index, kind: 'chunk', messageId: 'm1', role: 'agent', text: 'x'.repeat(40), truncated: false });
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  });
  await expect(telemetry).toHaveAttribute('data-acp-telemetry', 'streaming');
  await expect(telemetry).toHaveAttribute('data-acp-rate', 'live');
  const shown = Number((await telemetry.locator('[data-acp-telemetry-rate]').innerText()).match(/≈([\d.]+) tok\/s/)?.[1]);
  expect(shown).toBeGreaterThan(40);
  expect(shown).toBeLessThan(250);

  // Clicking opens the unified detail card showing context share, cost and live/average speed.
  await telemetry.click();
  const tip = telemetry.locator('[data-acp-telemetry-tip]');
  await expect(tip).toBeVisible();
  await expect(tip).toContainText('本轮平均约');
  await expect(tip).toContainText('0.015');

  // Once the turn finishes (idle), the inline tok/s badge disappears cleanly; details retain turn average.
  await page.evaluate(() => (window as any).__acpSessionState('a1', { state: 'ready', seq: 20 }));
  await expect(telemetry).toHaveAttribute('data-acp-telemetry', 'idle');
  await expect(telemetry.locator('[data-acp-telemetry-rate]')).toHaveCount(0);
  await expect(tip).toContainText(/(本轮|上轮)平均约 [\d.]+ token\/秒/);
});

test('/ opens the declared commands with keyboard completion, plain / stays text, and @ attaches a file from the session directory', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp', files: ['src/main.ts', 'src/lib/native.ts', 'README.md'], conversations: [snapshot({ id: 'a1' })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);
  await expect(input).toBeVisible();

  // No declared commands: `/` is an ordinary character, and the placeholder does not offer it.
  await expect(input).toHaveAttribute('placeholder', '输入消息，@ 引用文件');
  await input.pressSequentially('/tmp');
  await expect(panel.getByRole('listbox')).toHaveCount(0);
  await expect(input).toHaveValue('/tmp');
  await input.fill('');

  await page.evaluate(() => (window as any).__acpEvent({ sessionId: 'a1', seq: 2, kind: 'commands', commands: [
    { name: 'review', description: '审查当前改动', hint: null },
    { name: 'init', description: '生成 AGENTS.md', hint: '目录' },
  ] }));
  await expect(input).toHaveAttribute('placeholder', '输入消息，/ 使用命令、@ 引用文件');
  await input.pressSequentially('/');
  const commands = panel.getByRole('listbox', { name: '命令', exact: true });
  await expect(commands).toBeVisible();
  await expect(commands.getByRole('option')).toHaveCount(2);
  await expect(commands.getByRole('option').first()).toHaveAttribute('aria-selected', 'true');
  await input.press('ArrowDown');
  await expect(commands.getByRole('option').nth(1)).toHaveAttribute('aria-selected', 'true');
  await input.press('Enter');
  await expect(input).toHaveValue('/init ');
  await expect(commands).toHaveCount(0);
  expect((await testState(page)).prompts).toEqual([]);
  // Typing narrows the list; Escape closes it and leaves the text alone.
  await input.fill('');
  await input.pressSequentially('/rev');
  await expect(commands.getByRole('option')).toHaveCount(1);
  await expect(commands.getByRole('option')).toContainText('审查当前改动');
  await input.press('Escape');
  await expect(commands).toHaveCount(0);
  await expect(input).toHaveValue('/rev');
  await input.fill('');

  // A query that matches nothing says so instead of vanishing; Escape closes it and it
  // stays closed for the same query; Enter then sends the text as it is.
  await input.pressSequentially('/xyz');
  await expect(commands).toBeVisible();
  await expect(commands.getByRole('option')).toHaveCount(0);
  await expect(commands).toContainText('没有匹配的命令');
  await input.press('Escape');
  await expect(commands).toHaveCount(0);
  await expect(input).toHaveValue('/xyz');
  await input.press('ArrowLeft');
  await input.press('ArrowRight');
  await expect(commands).toHaveCount(0);
  await input.fill('');
  await input.pressSequentially('/xyz');
  await expect(commands).toContainText('没有匹配的命令');
  await input.press('Enter');
  await expect.poll(async () => (await testState(page)).prompts).toEqual([['a1', '/xyz']]);
  await expect(input).toHaveValue('');
  // A prefix of a declared command is chosen and completed by keyboard.
  await input.pressSequentially('/in');
  await expect(commands.getByRole('option')).toHaveCount(1);
  await input.press('Tab');
  await expect(input).toHaveValue('/init ');
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await input.press('ControlOrMeta+a');
  await input.press('Backspace');
  await expect(input).toHaveValue('');

  // `@` looks up files through acp_list_files; the chosen one becomes a file attachment.
  await input.pressSequentially('看看 @nat');
  const files = panel.getByRole('listbox', { name: '会话目录内的文件', exact: true });
  await expect(files.getByRole('option')).toHaveCount(1);
  await expect(files.getByRole('option')).toHaveText('src/lib/native.ts');
  expect((await testState(page)).fileQueries.at(-1)).toEqual(['a1', 'nat', 50]);
  await input.press('Enter');
  await expect(input).toHaveValue('看看 @src/lib/native.ts ');
  await expect(files).toHaveCount(0);
  await expect(panel.getByRole('list', { name: '已附加的上下文' }).getByRole('listitem')).toHaveText('src/lib/native.ts');
  await input.pressSequentially('的导出');
  await input.press('Enter');
  await expect.poll(async () => (await testState(page)).prompts).toEqual([['a1', '/xyz'], ['a1', '看看 @src/lib/native.ts 的导出']]);
  expect((await testState(page)).attachments).toEqual([['a1', []], ['a1', [{ type: 'file', path: 'src/lib/native.ts' }]]]);
  await expect(panel.getByRole('list', { name: '已附加的上下文' })).toHaveCount(0);
});

test('the command menu scrolls the wrapped selection into view when the arrow keys leave the visible list', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp', files: ['README.md'], conversations: [snapshot({ id: 'a1' })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);
  await expect(input).toBeVisible();

  await page.evaluate(() => (window as any).__acpEvent({ sessionId: 'a1', seq: 2, kind: 'commands', commands: [
    { name: 'plan', description: 'Plan carefully before executing a task.', hint: null },
    { name: 'plan', description: 'Plan carefully before executing a task.', hint: null },
    { name: 'plan', description: '在 workflow 中依据 01 编写 02 技术方案', hint: null },
    ...Array.from({ length: 21 }, (_, index) => ({ name: `cmd-${index}`, description: `说明 ${index}`, hint: null })),
  ] }));
  await input.pressSequentially('/');
  const commands = panel.getByRole('listbox', { name: '命令', exact: true });
  await expect(commands.getByRole('option')).toHaveCount(24);
  // The list is taller than its box, so the first and the last option are not both visible.
  expect(await commands.evaluate((list) => list.scrollHeight > list.clientHeight)).toBe(true);

  /** Where the selected option sits against the list's own visible box. */
  const selection = () => commands.evaluate((list) => {
    const option = list.querySelector<HTMLElement>('[aria-selected="true"]')!;
    const listBox = list.getBoundingClientRect();
    const optionBox = option.getBoundingClientRect();
    return {
      index: Array.from(list.querySelectorAll('[role="option"]')).indexOf(option),
      above: listBox.top - optionBox.top,
      below: optionBox.bottom - listBox.bottom,
    };
  });

  // Up from the first option wraps to the last one, which starts below the box.
  await input.press('ArrowUp');
  await expect(commands.getByRole('option').nth(23)).toHaveAttribute('aria-selected', 'true');
  let at = await selection();
  expect(at.index).toBe(23);
  expect(at.above).toBeLessThanOrEqual(1);
  expect(at.below).toBeLessThanOrEqual(1);

  // Down from the last option wraps back to the first one, which starts above it.
  await input.press('ArrowDown');
  await expect(commands.getByRole('option').first()).toHaveAttribute('aria-selected', 'true');
  at = await selection();
  expect(at.index).toBe(0);
  expect(at.above).toBeLessThanOrEqual(1);
  expect(at.below).toBeLessThanOrEqual(1);

  // A pointer resting over the list must not take the selection back when the
  // keyboard scrolls the rows underneath it.
  await commands.getByRole('option').first().hover();
  await expect(commands.getByRole('option').first()).toHaveAttribute('aria-selected', 'true');
  await input.press('ArrowUp');
  await expect(commands.getByRole('option').nth(23)).toHaveAttribute('aria-selected', 'true');
  at = await selection();
  expect(at.index).toBe(23);
  expect(at.above).toBeLessThanOrEqual(1);
  expect(at.below).toBeLessThanOrEqual(1);

  // A selection the pointer takes on a row that is only partly inside the box is
  // revealed too, whichever way the selection moved.
  await input.press('ArrowDown');
  await expect(commands.getByRole('option').first()).toHaveAttribute('aria-selected', 'true');
  await commands.evaluate((list) => { list.scrollTop = list.scrollHeight - list.clientHeight - 14; });
  const lastBox = (await commands.getByRole('option').nth(23).boundingBox())!;
  await page.mouse.move(lastBox.x + 40, lastBox.y + 5);
  await expect(commands.getByRole('option').nth(23)).toHaveAttribute('aria-selected', 'true');
  at = await selection();
  expect(at.index).toBe(23);
  expect(at.above).toBeLessThanOrEqual(1);
  expect(at.below).toBeLessThanOrEqual(1);
});

test('images follow the agent: refused with a reason for a text-only agent, previewed, removable, sent and bounded otherwise', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', agent: textAgent })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);
  await expect(input).toBeVisible();

  // Text only: a pasted or dropped image is refused and the reason is shown.
  await pasteImages(input, ['shot.png']);
  const notice = panel.locator('[data-acp-attach-notice]');
  await expect(notice).toContainText('Codex 没有声明图片能力');
  await expect(panel.locator('[data-attachment]')).toHaveCount(0);
  await panel.getByRole('button', { name: '关闭提示', exact: true }).click();
  await expect(notice).toHaveCount(0);
  await dropImage(input, 'dropped.png');
  await expect(notice).toContainText('Codex 没有声明图片能力');
  await expect(panel.locator('[data-attachment]')).toHaveCount(0);

  // The agent declares images: previews appear, one can be removed, the rest are sent.
  await page.evaluate((agent) => (window as any).__acpSessionState('a1', { agent, seq: 3 }), imageAgent);
  // The unified `+` context menu gains image support when the declaration is applied.
  await panel.locator('[data-acp-add-context]').click();
  await expect(panel.locator('[data-acp-context-menu] [data-acp-attach-image]')).toContainText('附加文件或图片');
  await page.keyboard.press('Escape');
  await pasteImages(input, ['a.png']);
  await dropImage(input, 'b.png');
  await expect(panel.locator('[data-attachment="image"]')).toHaveCount(2);
  await expect(panel.getByRole('img', { name: '图片 图片 1 · a.png' })).toHaveAttribute('src', /^data:image\/png;base64,/);
  await panel.getByRole('button', { name: '移除附件 图片 1 · a.png', exact: true }).click();
  await expect(panel.locator('[data-attachment="image"]')).toHaveCount(1);
  await input.fill('看这张截图');
  await input.press('Enter');
  await expect.poll(async () => (await testState(page)).attachments).toEqual([['a1', [{ type: 'image', mimeType: 'image/png', dataBase64: PNG }]]]);
  await expect(panel.locator('[data-attachment]')).toHaveCount(0);

  // Past the limits: more than eight images, and one over 5 MiB, are refused with a reason.
  await pasteImages(input, Array.from({ length: 9 }, (_, index) => `many-${index}.png`));
  await expect(panel.locator('[data-attachment="image"]')).toHaveCount(8);
  await expect(notice).toContainText('最多附加 8 张图片');
  await panel.getByRole('button', { name: '移除附件 图片 1 · many-0.png', exact: true }).click();
  await pasteImages(input, ['huge.png'], 5 * 1024 * 1024 + 1);
  await expect(notice).toContainText('图片 huge.png 超过 5 MiB 上限');
  await expect(panel.locator('[data-attachment="image"]')).toHaveCount(7);
});

test('config options alone get value-only selectors named by category that send, show the new value and roll back on refusal; modes alone get one; undeclared ones are absent; narrow panes fold them', async ({ page }) => {
  const choice = (value: string, name: string) => ({ value, name, description: null, group: null });
  const config = {
    // Declared next to the options for older clients: neither gets a selector of its own.
    modes: { currentModeId: 'high', availableModes: [{ id: 'low', name: 'Thinking: low', description: null }, { id: 'high', name: 'Thinking: high', description: null }] },
    models: { currentModelId: 'm1', availableModels: [{ modelId: 'm1', name: 'Model One', description: null }] },
    options: [
      { id: 'effort', name: 'Thinking', description: null, category: 'thought_level', type: 'select' as const, currentValue: 'low', options: [choice('low', '低'), choice('high', '高')] },
      { id: 'model', name: 'Model', description: null, category: 'model', type: 'select' as const, currentValue: 'm1', options: [choice('m1', 'Model One'), choice('m2', 'Model Two')] },
    ],
  };
  const modesOnly = { modes: { currentModeId: 'ask', availableModes: [{ id: 'ask', name: '提问', description: null }, { id: 'code', name: '写代码', description: '可以改文件' }] }, options: [], models: null };
  await installAcpMock(page, { interaction: 'acp', conversations: [
    snapshot({ id: 'a1', config, timeline: [agentMessage('m1', '有设置项')] }),
    snapshot({ id: 'a2', timeline: [agentMessage('m2', '没有设置项')] }),
    snapshot({ id: 'a3', config: modesOnly, timeline: [agentMessage('m3', '只有模式')] }),
  ] });
  await page.setViewportSize({ width: 1360, height: 820 });
  await openWorkbench(page);
  const panel = panelOf(page);
  await expect(panel.locator('[data-item-id="m1"]')).toBeVisible();
  const composer = panel.locator('[data-acp-composer]');
  const triggers = composer.locator('[data-acp-settings] button[aria-haspopup="listbox"]');
  await expect(triggers).toHaveCount(2);
  const model = composer.getByRole('button', { name: '模型', exact: true });
  const effort = composer.getByRole('button', { name: '思考强度', exact: true });
  // The model comes first, then the thought level; each shows only its value.
  expect(await triggers.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('aria-label')))).toEqual(['模型', '思考强度']);
  await expect(model).toHaveAttribute('data-value', 'm1');
  await expect(effort).toHaveAttribute('data-value', 'low');
  await expect(model.locator('span').first()).toHaveText('Model One');
  await expect(effort.locator('span').first()).toHaveText('低');
  await expect(panel.locator('[data-acp-settings]')).not.toContainText('Thinking');
  await expect(panel.locator('[data-acp-settings]')).not.toContainText('模式');
  await expect(model).toHaveAttribute('title', '模型：Model One');
  // The list is the app's own, headed by the setting's name: no system select anywhere.
  await expect(composer.locator('select')).toHaveCount(0);
  await model.click();
  const modelPicker = composer.locator('[data-acp-picker="config:model"]');
  await expect(modelPicker.getByText('模型', { exact: true })).toBeVisible();
  const modelList = composer.getByRole('listbox', { name: '模型', exact: true });
  await expect(modelList).toBeVisible();
  await expect(modelList.getByRole('option')).toHaveCount(2);
  await expect(modelList.getByRole('option', { name: 'Model One', exact: true })).toHaveAttribute('aria-selected', 'true');

  await modelList.getByRole('option', { name: 'Model Two', exact: true }).click();
  await expect.poll(async () => (await testState(page)).configs).toEqual([['a1', 'model', 'm2']]);
  await expect(model).toHaveAttribute('data-value', 'm2');
  await expect(modelList).toHaveCount(0);
  expect((await testState(page)).modes).toEqual([]);

  // A refusal returns to the value it had and names the reason.
  await page.evaluate(() => { (window as any).__acpTest.failSetting = 'agent 拒绝切换思考强度'; });
  await effort.click();
  await composer.getByRole('listbox', { name: '思考强度', exact: true }).getByRole('option', { name: '高', exact: true }).click();
  await expect.poll(async () => (await testState(page)).configs).toEqual([['a1', 'model', 'm2'], ['a1', 'effort', 'high']]);
  await expect(effort).toHaveAttribute('data-value', 'low');
  await expect(panel.getByRole('alert').filter({ hasText: '思考强度 没有切换，已恢复原值：agent 拒绝切换思考强度' })).toBeVisible();
  await page.evaluate(() => { (window as any).__acpTest.failSetting = null; });

  // The host's own config update is what stays.
  await page.evaluate((config) => (window as any).__acpEvent({ sessionId: 'a1', seq: 4, kind: 'config', config: { ...config, options: [config.options[0], { ...config.options[1], currentValue: 'm1' }] } }), config);
  await expect(model).toHaveAttribute('data-value', 'm1');

  // A conversation that declared nothing shows no selector.
  await page.locator('[data-session-id="a2"]').first().click();
  await expect(panelOf(page, 'a2')).toBeVisible();
  await expect(panelOf(page, 'a2').locator('[data-acp-settings]')).toHaveCount(0);

  // Modes alone: one selector named 模式, which switches the mode.
  await page.locator('[data-session-id="a3"]').first().click();
  const third = panelOf(page, 'a3');
  await expect(third.locator('[data-item-id="m3"]')).toBeVisible();
  await expect(third.locator('[data-acp-settings] [data-setting]')).toHaveCount(1);
  const mode = third.getByRole('button', { name: '模式', exact: true });
  await expect(mode).toHaveAttribute('data-value', 'ask');
  await mode.click();
  // An option's accessible name includes its description, so the mode reads with its reason.
  await third.getByRole('listbox', { name: '模式', exact: true }).getByRole('option', { name: '写代码 可以改文件', exact: true }).click();
  await expect.poll(async () => (await testState(page)).modes).toEqual([['a3', 'code']]);

  // A narrow pane folds the selectors into a menu, one named row per setting.
  await page.locator('[data-session-id="a1"]').first().click();
  await expect(panel.locator('[data-item-id="m1"]')).toBeVisible();
  await page.setViewportSize({ width: 720, height: 720 });
  const settings = panel.locator('[data-acp-settings]');
  await expect(settings).toHaveAttribute('data-acp-settings', 'menu');
  const more = panel.getByRole('button', { name: '会话设置', exact: true });
  await more.click();
  await expect(more).toHaveAttribute('aria-expanded', 'true');
  const menu = panel.getByRole('group', { name: '会话设置', exact: true });
  await expect(menu).toContainText('模型');
  await expect(menu).toContainText('思考强度');
  await expect(menu.locator('button[aria-haspopup="listbox"]')).toHaveCount(2);
  await menu.getByRole('button', { name: '模型', exact: true }).click();
  await panel.getByRole('listbox', { name: '模型', exact: true }).getByRole('option', { name: 'Model Two', exact: true }).click();
  await expect.poll(async () => (await testState(page)).configs.at(-1)).toEqual(['a1', 'model', 'm2']);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});

test('a login replaces the input: methods log in, a failure says why and retries, the terminal login opens a terminal in the same directory', async ({ page }) => {
  const agent = { ...textAgent, authMethods: [
    { id: 'oauth', name: '浏览器', description: '在浏览器里完成登录', type: 'agent' },
    { id: 'cli', name: '命令行', description: null, type: 'terminal' },
  ] };
  await installAcpMock(page, { interaction: 'acp', failAuth: 'token 已过期', conversations: [snapshot({ id: 'a1', state: 'auth_required', authError: 'agent 要求先登录', agent })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const login = panel.getByRole('region', { name: 'Codex 需要登录', exact: true });
  await expect(login).toBeVisible();
  await expect(login).toContainText('agent 要求先登录');
  await expect(login).toContainText('命令行：需要在终端里完成');
  await expect(inputOf(panel)).toHaveCount(0);

  const method = login.getByRole('button', { name: '用 浏览器 登录', exact: true });
  await method.click();
  await expect(login.getByRole('alert')).toContainText('登录没有完成：token 已过期');
  await expect(method).toBeEnabled();
  await page.evaluate(() => { (window as any).__acpTest.failAuth = null; });
  await method.click();
  await expect.poll(async () => (await testState(page)).authentications).toEqual([['a1', 'oauth'], ['a1', 'oauth']]);

  // The host reports the login; the input comes back.
  await page.evaluate(() => (window as any).__acpSessionState('a1', { state: 'ready', authError: null, seq: 3 }));
  await expect(login).toHaveCount(0);
  await expect(inputOf(panel)).toBeEnabled();
});

test('the terminal login starts a terminal session in the conversation directory', async ({ page }) => {
  const agent = { ...textAgent, authMethods: [{ id: 'cli', name: '命令行', description: null, type: 'terminal' }] };
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'auth_required', directory: 'C:/work/app', agent })] });
  await openWorkbench(page);
  const login = panelOf(page).getByRole('region', { name: 'Codex 需要登录', exact: true });
  await expect(login).toContainText('Codex 没有声明可以在对话里完成的登录方式');
  await login.getByRole('button', { name: '用终端登录', exact: true }).click();
  // The program, arguments and directory are confirmed before anything opens (R6).
  const confirm = page.locator('dialog.confirmation-dialog');
  await expect(confirm).toBeVisible();
  await expect(confirm.locator('#confirmation-message')).toContainText('C:/work/app');
  await confirm.getByRole('button', { name: '打开终端并登录', exact: true }).click();
  await expect.poll(async () => (await testState(page)).launches.at(-1)).toMatchObject({ toolId: 'codex', interaction: 'terminal', acpTerminalLogin: true, directory: 'C:/work/app', sessionId: null });
  await expect(page.locator('[data-pane-session="t1"] textarea')).toBeVisible();
  await expect(page.locator('[data-pane-session="t1"] textarea')).toBeEnabled();
  await expect(page.getByText('正在读取会话', { exact: true })).toHaveCount(0);
});

test('an elicitation form checks its schema, sends nothing invalid, and declines or cancels with their own answers', async ({ page }) => {
  const requestedSchema = {
    type: 'object',
    properties: {
      name: { type: 'string', title: '名称', minLength: 2 },
      email: { type: 'string', title: '邮箱', format: 'email' },
      count: { type: 'integer', title: '数量', minimum: 1, maximum: 5 },
      color: { type: 'string', title: '颜色', oneOf: [{ const: 'red', title: '红' }, { const: 'blue', title: '蓝' }] },
      tags: { type: 'array', title: '标签', items: { enum: ['ui', 'api', 'docs'] }, minItems: 1 },
      notify: { type: 'boolean', title: '完成后通知', default: true },
    },
    required: ['name', 'color', 'tags'],
  };
  const form = (id: string, requestId: string) => ({ kind: 'elicitation', id, message: '补充发布信息', requestedSchema, toolCallId: null, decision: 'pending', requestId, turnId: 'turn-1', subagent: null });
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'waiting_permission', timeline: [form('e1', 'q1'), form('e2', 'q2'), form('e3', 'q3')] as any, pending: ['q1', 'q2', 'q3'] })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  // Live AskUser forms dock above the composer with lightweight context anchors in the timeline (R7).
  const dock = panel.locator('[data-acp-ask-dock="expanded"]');
  await expect(dock).toBeVisible();
  await expect(dock).toContainText('待回答（3）');
  const anchor = panel.locator('[data-acp-ask-anchor="q1"]');
  await expect(anchor).toBeVisible();
  // The anchor keeps the question's place in the timeline with a single quiet jump to the bottom Action Dock.
  await expect(anchor).toContainText('问题：补充发布信息 · 在下方作答');
  await expect(anchor).not.toContainText('等待回答');
  await expect(anchor.locator('[data-acp-receipt-focus]')).toBeVisible();
  await expect(panel.getByRole('button', { name: '去回答' })).toHaveCount(0);
  const first = dock.locator('form[data-item-id="e1"]');
  await expect(first).toBeVisible();

  await first.getByRole('textbox', { name: '名称' }).fill('a');
  await first.getByRole('textbox', { name: '邮箱' }).fill('not-an-email');
  await first.getByRole('spinbutton', { name: '数量' }).fill('9');
  await first.getByRole('button', { name: '提交', exact: true }).click();
  await expect(first.getByRole('alert')).toContainText('有 5 项需要修改后才能提交');
  await expect(first.getByText('至少 2 个字符')).toBeVisible();
  await expect(first.getByText('请输入有效的邮箱地址')).toBeVisible();
  await expect(first.getByText('不能大于 5')).toBeVisible();
  // Required choices left empty are marked too.
  await expect(first.locator('[data-field="color"]')).toContainText('请填写或选择这一项');
  await expect(first.locator('[data-field="tags"]')).toContainText('请填写或选择这一项');
  await expect(first.getByRole('textbox', { name: '名称' })).toHaveAttribute('aria-invalid', 'true');
  expect((await testState(page)).elicitationAnswers).toEqual([]);

  await first.getByRole('textbox', { name: '名称' }).fill('发布 2.0');
  await first.getByRole('textbox', { name: '邮箱' }).fill('dev@example.com');
  await first.getByRole('spinbutton', { name: '数量' }).fill('3');
  // Single-choice fields use clickable radio option cards instead of native <select> (R7).
  await expect(first.locator('select')).toHaveCount(0);
  await first.getByRole('radiogroup', { name: '颜色' }).getByRole('radio', { name: /蓝/ }).click();
  await first.getByRole('checkbox', { name: 'api' }).check();
  await first.getByRole('checkbox', { name: 'docs' }).check();
  await first.getByRole('button', { name: '提交', exact: true }).click();
  await expect.poll(async () => (await testState(page)).elicitationAnswers).toEqual([
    ['a1', 'q1', 'accept', { name: '发布 2.0', email: 'dev@example.com', count: 3, color: 'blue', tags: ['api', 'docs'], notify: true }],
  ]);

  // Switch between queued questions via dock tabs to decline q2 and cancel q3.
  await dock.locator('[data-ask-tab="q2"]').click();
  await dock.locator('form[data-item-id="e2"]').getByRole('button', { name: '拒绝回答', exact: true }).click();
  await dock.locator('[data-ask-tab="q3"]').click();
  await dock.locator('form[data-item-id="e3"]').getByRole('button', { name: '取消', exact: true }).click();
  await expect.poll(async () => (await testState(page)).elicitationAnswers.slice(1)).toEqual([['a1', 'q2', 'decline', null], ['a1', 'q3', 'cancel', null]]);

  // The host closes an answered form; it settles into a compact timeline record.
  await page.evaluate((item) => (window as any).__acpEvent({ sessionId: 'a1', seq: 5, kind: 'item', item }), { ...form('e2', 'q2'), decision: 'declined', requestId: null });
  await page.evaluate(() => (window as any).__acpEvent({ sessionId: 'a1', seq: 6, kind: 'pending', pending: ['q1', 'q3'] }));
  await expect(panel.locator('[data-item-id="e2"]')).toContainText('已拒绝回答');
  await expect(panel.locator('[data-item-id="e2"]').getByRole('button')).toHaveCount(0);
});

test('the history dialog lists, pages, resumes in a new pane and deletes only after a second confirmation', async ({ page }) => {
  const sessions = [
    { nativeId: 'n1', title: '当前这次', updatedAt: '2026-11-27T08:00:00Z', cwd: 'C:/work', current: true },
    { nativeId: 'n2', title: '修复登录', updatedAt: '2026-11-26T08:00:00Z', cwd: 'C:/work', current: false },
    { nativeId: 'n3', title: '重构终端', updatedAt: '2026-11-25T08:00:00Z', cwd: 'C:/work', current: false },
  ];
  const agent = { ...textAgent, sessionCapabilities: { list: true, resume: true, delete: true, close: false } };
  await installAcpMock(page, { interaction: 'acp', nativeSessions: [sessions, [{ nativeId: 'n4', title: null, updatedAt: null, cwd: null, current: false }]], conversations: [snapshot({ id: 'c1', agent, timeline: [agentMessage('m1', '已有对话')] })] });
  await openWorkbench(page);
  const panel = panelOf(page, 'c1');
  await expect(panel.locator('[data-item-id="m1"]')).toBeVisible();
  // History opens from the pane menu only; the pane itself has no entry for it.
  await expect(panel.getByRole('button', { name: '历史会话…', exact: true })).toHaveCount(0);
  await openPaneMenuItem(page, '历史会话…');
  const dialog = page.getByRole('dialog', { name: 'Codex 的历史会话' });
  await expect(dialog).toBeVisible();
  const rows = dialog.locator('[data-native-id]');
  await expect(rows).toHaveCount(3);
  await expect(rows.first()).toContainText('当前对话');
  await dialog.getByRole('button', { name: '加载更多', exact: true }).click();
  await expect(rows).toHaveCount(4);
  await expect(rows.nth(3)).toContainText('未命名会话');
  await expect(dialog.getByRole('button', { name: '加载更多', exact: true })).toHaveCount(0);
  expect((await testState(page)).historyQueries).toEqual([['c1', null], ['c1', 'page-1']]);

  // Delete asks first; cancelling sends nothing.
  const second = dialog.locator('[data-native-id="n2"]');
  await second.getByRole('button', { name: '删除', exact: true }).click();
  await expect(second).toContainText('删除后无法恢复');
  await second.getByRole('button', { name: '取消', exact: true }).click();
  expect((await testState(page)).deletions).toEqual([]);
  await second.getByRole('button', { name: '删除', exact: true }).click();
  await second.getByRole('button', { name: '确认删除', exact: true }).click();
  await expect.poll(async () => (await testState(page)).deletions).toEqual([['c1', 'n2']]);
  await expect(dialog.locator('[data-native-id="n2"]')).toHaveCount(0);
  // The current conversation cannot be deleted or resumed from here: its row offers neither.
  await expect(rows.first().getByRole('button', { name: '删除', exact: true })).toHaveCount(0);
  await expect(rows.first().getByRole('button', { name: '恢复', exact: true })).toHaveCount(0);

  // Resume opens a new pane that continues the chosen native session.
  await dialog.locator('[data-native-id="n3"]').getByRole('button', { name: '恢复', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(async () => (await testState(page)).launches.at(-1)).toMatchObject({ toolId: 'codex', interaction: 'acp', resumeNativeId: 'n3', sessionId: null, initialPrompt: null });
  await expect(panelOf(page, 'a1')).toBeVisible();
  await expect(panelOf(page, 'a1')).toContainText('已续接上次的原生会话');
});

test('an agent without session listing explains why instead of listing', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', agent: textAgent })] });
  await openWorkbench(page);
  await expect(panelOf(page).locator('[data-acp-composer]')).toBeVisible();
  await openPaneMenuItem(page, '历史会话…');
  const dialog = page.getByRole('dialog', { name: 'Codex 的历史会话' });
  await expect(dialog.locator('[data-acp-history-unsupported]')).toContainText('Codex 没有声明会话列表能力');
  expect((await testState(page)).historyQueries).toEqual([]);
});

test('the unified ACP composer card supports panel-wide drop, explicit @ and image tools, running-turn Enter queueing and Ctrl+Shift+M focus', async ({ page }) => {
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
  await installAcpMock(page, {
    interaction: 'acp',
    files: ['src/main.ts', 'src/lib/native.ts'],
    conversations: [
      snapshot({ id: 'a1', agent: imageAgent }),
      snapshot({ id: 'a2', agent: textAgent }),
    ],
  });
  await openWorkbench(page);
  const stage = page.getByRole('region', { name: '当前会话' });
  const panel = panelOf(page);
  await expect(panel).toBeVisible();
  // ACP mode hides duplicate top-bar quick-input and interrupt controls and never mounts WorkbenchComposer.
  await expect(stage.getByRole('button', { name: '快捷输入', exact: true })).toHaveCount(0);
  await expect(stage.getByRole('button', { name: /发送中断/ })).toHaveCount(0);
  await expect(panel.locator('[data-acp-composer-card]')).toBeVisible();

  // Ctrl/Cmd+Shift+M focuses the ACP composer directly.
  await stage.locator('header').click();
  await page.keyboard.press(`${mod}+Shift+M`);
  const input = inputOf(panel);
  await expect(input).toBeFocused();

  // Panel-wide HTML5 drag-over reveals the full-panel drop overlay; dropping attaches the image.
  const body = panel.locator('[data-acp-body="a1"]');
  await body.evaluate((node, data) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([Uint8Array.from(atob(data), (char) => char.charCodeAt(0))], 'panel-drop.png', { type: 'image/png' }));
    node.dispatchEvent(new DragEvent('dragover', { dataTransfer: transfer, bubbles: true, cancelable: true }));
  }, PNG);
  await expect(panel.locator('[data-acp-drop-overlay]')).toBeVisible();
  await dropImage(body, 'clip.png');
  await expect(panel.locator('[data-acp-drop-overlay]')).toHaveCount(0);
  await expect(panel.locator('[data-attachment="image"]')).toHaveCount(1);

  // Explicit file/image picker menu item is available under the unified `+` context button for local sessions.
  await panel.locator('[data-acp-add-context]').click();
  await expect(panel.locator('[data-acp-context-menu] [data-acp-attach-image]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel.locator('[data-acp-context-menu]')).toHaveCount(0);

  await input.fill('这张图里的报错');
  await input.press('Enter');
  await expect.poll(async () => (await testState(page)).prompts).toEqual([['a1', '这张图里的报错']]);
  expect((await testState(page)).attachments).toEqual([['a1', [{ type: 'image', mimeType: 'image/png', dataBase64: PNG }]]]);
  await expect(panel.locator('[data-attachment]')).toHaveCount(0);

  // Enter while a turn is busy queues the draft (no refusal); once the session is idle it goes out.
  await page.evaluate(() => (window as any).__acpSessionState('a1', { state: 'running', seq: 2 }));
  await expect(panel.getByRole('button', { name: '停止', exact: true })).toBeVisible();
  await input.fill('下一轮内容');
  await input.press('Enter');
  await expect(panel.locator('[data-acp-queue-item]')).toHaveCount(1);
  await expect(input).toHaveValue('');
  expect((await testState(page)).prompts).toHaveLength(1);
  await page.evaluate(() => (window as any).__acpSessionState('a1', { state: 'ready', seq: 3 }));
  await expect.poll(async () => (await testState(page)).prompts).toEqual([['a1', '这张图里的报错'], ['a1', '下一轮内容']]);
  await expect(panel.locator('[data-acp-queue]')).toHaveCount(0);

  // A local text-only agent keeps the unified upload item inside `+` so users can still pick files.
  await page.locator('[data-session-id="a2"]').first().click();
  await panelOf(page, 'a2').locator('[data-acp-add-context]').click();
  await expect(panelOf(page, 'a2').locator('[data-acp-context-menu] [data-acp-attach-image]')).toBeVisible();
});

test('allow always is secondary to allow once, the pane shows one state, and a finished plan folds to its progress', async ({ page }) => {
  const permission = { requestId: 'r1', turnId: 'turn-1', options: [
    { optionId: 'once', name: '允许一次', kind: 'allow_once' },
    { optionId: 'always', name: '总是允许', kind: 'allow_always' },
    { optionId: 'no', name: '拒绝', kind: 'reject_once' },
  ] };
  const tool = { kind: 'tool', id: 'tool:c1', callId: 'c1', title: '写入 a.ts', toolKind: 'edit', status: 'pending', content: [], locations: [], rawInput: null, turnId: 'turn-1', subagent: null, permission };
  const done = [{ content: '读代码', priority: 'medium', status: 'completed' }, { content: '改代码', priority: 'high', status: 'completed' }];
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'waiting_permission', timeline: [tool] as any, pending: ['r1'], plan: done as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const card = panel.getByRole('group', { name: '写入 a.ts' });
  await expect(card.getByRole('button', { name: '允许一次', exact: true })).toHaveAttribute('data-variant', 'primary');
  await expect(card.getByRole('button', { name: '总是允许', exact: true })).toHaveAttribute('data-variant', 'secondary');
  await expect(card.getByRole('button', { name: '拒绝', exact: true })).toHaveAttribute('data-variant', 'quiet');

  // The conversation row keeps its state for assistive tech only; the stage bar shows it.
  const state = panel.locator('[data-acp-state]');
  await expect(state).toHaveText('等你处理');
  expect(await state.evaluate((node) => node.getBoundingClientRect().width)).toBeLessThanOrEqual(1);

  // Every entry done: Inspector starts closed by default (R6), so the pinned plan panel is
  // shown immediately folded to n/n until opened.
  await expect(panel.locator('[data-acp-inspector]')).toHaveCount(0);
  const plan = panel.locator('[data-acp-plan]');
  await expect(plan).toContainText('计划 · 2/2');
  await expect(plan).not.toHaveAttribute('open', '');
  await expect(plan.locator('li').first()).toBeHidden();
  await plan.locator('summary').click();
  await expect(plan.locator('li').first()).toBeVisible();
  await plan.locator('summary').click();
  await expect(plan.locator('li').first()).toBeHidden();
  // An update with unfinished work opens it again.
  await page.evaluate(() => (window as any).__acpEvent({ sessionId: 'a1', seq: 2, kind: 'plan', entries: [
    { content: '读代码', priority: 'medium', status: 'completed' }, { content: '跑测试', priority: 'high', status: 'in_progress' },
  ] }));
  await expect(plan).toContainText('计划 · 1/2');
  await expect(plan.locator('li').nth(1)).toBeVisible();

  // A session waiting for a login has its own state wording.
  await page.evaluate(() => (window as any).__acpSessionState('a1', { state: 'auth_required', pending: [], seq: 3 }));
  await expect(state).toHaveText('需要登录');
});

/** A desktop drop: the webview delivers paths at a physical position over the pane. */
async function dropPaths(page: Page, panel: Locator, paths: string[]) {
  const box = await panel.boundingBox();
  const point = { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 };
  await page.evaluate(({ point, paths }) => {
    const scale = window.devicePixelRatio || 1;
    (window as any).__acpDrop(paths, { x: point.x * scale, y: point.y * scale });
  }, { point, paths });
}

test('a desktop drop of an image path is read by the host, previewed, removable and sent as an image; a refused read says why', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp', images: {
    'C:/work/shot.png': { mimeType: 'image/png', dataBase64: PNG },
    'C:/work/later.png': { mimeType: 'image/png', dataBase64: PNG },
    'C:/work/fake.png': '文件内容与扩展名不符，不是有效的图片',
  }, conversations: [snapshot({ id: 'a1', agent: textAgent })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);
  await expect(input).toBeVisible();
  const notice = panel.locator('[data-acp-attach-notice]');

  // Text only: the dropped picture is refused before anything is read.
  await dropPaths(page, panel, ['C:/work/shot.png']);
  await expect(notice).toContainText('Codex 没有声明图片能力');
  await expect(panel.locator('[data-attachment]')).toHaveCount(0);
  expect((await testState(page)).imageReads).toEqual([]);

  // Images declared: the host reads the file; meanwhile the tray says so and nothing is sent.
  await page.evaluate((agent) => (window as any).__acpSessionState('a1', { agent, seq: 3 }), imageAgent);
  // The declaration applies at the next frame: wait until the unified `+` menu upload item offers images.
  // (The upload item is always there for local files, so its presence proves nothing.)
  await panel.locator('[data-acp-add-context]').click();
  await expect(panel.locator('[data-acp-context-menu] [data-acp-attach-image]')).toContainText('附加文件或图片');
  await page.keyboard.press('Escape');
  await page.evaluate(() => { (window as any).__acpTest.holdImage = true; });
  await dropPaths(page, panel, ['C:/work/shot.png', 'C:/work/notes.md']);
  const reading = panel.locator('[data-attachment="reading"]');
  await expect(reading).toHaveCount(1);
  await expect(reading.getByRole('status', { name: '正在读取图片 shot.png…' })).toBeAttached();
  await expect(panel.locator('[data-attachment="file"]')).toHaveText('notes.md');
  expect((await testState(page)).imageReads).toEqual([['a1', 'C:/work/shot.png']]);
  await input.fill('对照这张截图');
  await expect(panel.getByRole('button', { name: '发送', exact: true })).toBeDisabled();
  await input.press('Enter');
  expect((await testState(page)).prompts).toEqual([]);
  await page.evaluate(() => (window as any).__acpReleaseImage());
  await expect(reading).toHaveCount(0);
  await expect(panel.getByRole('img', { name: '图片 图片 1 · shot.png' })).toHaveAttribute('src', `data:image/png;base64,${PNG}`);
  // The same file dropped again is not read twice.
  await dropPaths(page, panel, ['C:/work/shot.png']);
  await expect(panel.locator('[data-attachment="image"]')).toHaveCount(1);
  expect((await testState(page)).imageReads).toHaveLength(1);

  // A refused read names the reason instead of attaching a plain file.
  await dropPaths(page, panel, ['C:/work/fake.png']);
  await expect(notice).toContainText('无法附加图片 fake.png：文件内容与扩展名不符，不是有效的图片');
  await expect(panel.locator('[data-attachment]')).toHaveCount(2);

  // A read removed while it runs leaves nothing behind.
  await page.evaluate(() => { (window as any).__acpTest.holdImage = true; });
  await dropPaths(page, panel, ['C:/work/later.png']);
  await expect(reading).toHaveCount(1);
  await panel.getByRole('button', { name: '移除附件 later.png', exact: true }).click();
  await expect(reading).toHaveCount(0);
  await page.evaluate(() => (window as any).__acpReleaseImage());
  await expect(panel.locator('[data-attachment="image"]')).toHaveCount(1);

  // Sent as an image block next to the file.
  await panel.getByRole('button', { name: '发送', exact: true }).click();
  await expect.poll(async () => (await testState(page)).prompts).toEqual([
    ['a1', '对照这张截图 [图片 1]'],
  ]);
  expect((await testState(page)).attachments).toEqual([['a1', [{ type: 'file', path: 'C:/work/notes.md' }, { type: 'image', mimeType: 'image/png', dataBase64: PNG }]]]);
  await expect(panel.locator('[data-attachment]')).toHaveCount(0);
});

test('remote SSH conversations attach dropped local images while refusing non-image local paths', async ({ page }) => {
  const localShot = 'C:/Users/alice/2026-10-27T20-24-02.744.png';
  const localNotes = 'C:/Users/alice/notes.md';
  const remoteSession = snapshot({
    id: 'r1',
    projectId: 'remote:folder',
    directory: '/srv/repo',
    agent: imageAgent,
    services: { kind: 'remote', fs: true, terminal: false, files: true, reason: null },
  });
  await installAcpMock(page, {
    interaction: 'acp',
    remoteHost: true,
    images: { [localShot]: { mimeType: 'image/png', dataBase64: PNG } },
    conversations: [remoteSession],
  });
  await openWorkbench(page);

  const remotePanel = panelOf(page, 'r1');
  await remotePanel.locator('[data-acp-add-context]').click();
  await expect(remotePanel.locator('[data-acp-context-menu] [data-acp-attach-image]')).toContainText('附加图片');
  await page.keyboard.press('Escape');
  await dropPaths(page, remotePanel, [localShot, localNotes]);
  await expect(remotePanel.locator('[data-acp-attach-notice]')).toContainText('远端对话无法引用本机文件路径');
  await expect(remotePanel.locator('[data-attachment="file"]')).toHaveCount(0);
  await expect(remotePanel.getByRole('img', { name: '图片 图片 1 · 2026-10-27T20-24-02.744.png' })).toHaveAttribute('src', `data:image/png;base64,${PNG}`);
  await inputOf(remotePanel).press('Enter');
  await expect.poll(async () => (await testState(page)).attachments).toEqual([
    ['r1', [{ type: 'image', mimeType: 'image/png', dataBase64: PNG }]],
  ]);
});

test('endpoint conversations attach dropped local images while refusing non-image local paths', async ({ page }) => {
  const localShot = 'C:/Users/alice/2026-10-27T20-24-02.744.png';
  const localNotes = 'C:/Users/alice/notes.md';
  const endpointSession = snapshot({
    id: 'e1',
    projectId: null,
    directory: '',
    agent: imageAgent,
    services: { kind: 'endpoint', fs: false, terminal: false, files: false, reason: 'endpoint' },
    transport: {
      kind: 'websocket',
      target: 'endpoint',
      name: 'Remote Agent',
      host: 'agent.example.com',
      scheme: 'wss',
      secure: true,
      auth: 'bearer',
      generation: 1,
      phase: 'ready',
      retryAt: null,
      error: null,
    },
  });
  await installAcpMock(page, {
    interaction: 'acp',
    images: { [localShot]: { mimeType: 'image/png', dataBase64: PNG } },
    conversations: [endpointSession],
  });
  await openWorkbench(page);

  const endpointPanel = panelOf(page, 'e1');
  await endpointPanel.locator('[data-acp-add-context]').click();
  await expect(endpointPanel.locator('[data-acp-context-menu] [data-acp-attach-image]')).toContainText('附加图片');
  await page.keyboard.press('Escape');
  await dropPaths(page, endpointPanel, [localShot, localNotes]);
  await expect(endpointPanel.locator('[data-acp-attach-notice]')).toContainText('远端对话无法引用本机文件路径');
  await expect(endpointPanel.locator('[data-attachment="file"]')).toHaveCount(0);
  await expect(endpointPanel.getByRole('img', { name: '图片 图片 1 · 2026-10-27T20-24-02.744.png' })).toHaveAttribute('src', `data:image/png;base64,${PNG}`);
  await inputOf(endpointPanel).press('Enter');
  await expect.poll(async () => (await testState(page)).attachments).toEqual([
    ['e1', [{ type: 'image', mimeType: 'image/png', dataBase64: PNG }]],
  ]);
});

test('Enter while the @ lookup is still running waits for it instead of sending the bare text', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp', files: ['src/lib/native.ts'], conversations: [snapshot({ id: 'a1' })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);
  await expect(input).toBeVisible();
  await page.evaluate(() => { (window as any).__acpTest.holdFiles = true; });
  await input.pressSequentially('看看 @nat');
  const files = panel.getByRole('listbox', { name: '会话目录内的文件', exact: true });
  await expect(files).toContainText('正在查找文件…');
  await expect.poll(async () => (await testState(page)).fileQueries.length).toBeGreaterThan(0);
  await input.press('Enter');
  await expect(input).toHaveValue('看看 @nat');
  expect((await testState(page)).prompts).toEqual([]);
  await page.evaluate(() => (window as any).__acpReleaseFiles());
  await expect(files.getByRole('option')).toHaveText('src/lib/native.ts');
  await input.press('Enter');
  await expect(input).toHaveValue('看看 @src/lib/native.ts ');
  expect((await testState(page)).prompts).toEqual([]);
});

test('without session listing the history dialog offers a new conversation in the same directory', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'c1', agent: textAgent, directory: 'C:/work/app', timeline: [agentMessage('m1', '已有对话')] })] });
  await openWorkbench(page);
  await expect(panelOf(page, 'c1').locator('[data-item-id="m1"]')).toBeVisible();
  await openPaneMenuItem(page, '历史会话…');
  const dialog = page.getByRole('dialog', { name: 'Codex 的历史会话' });
  await expect(dialog.locator('[data-acp-history-unsupported]')).toContainText('Codex 没有声明会话列表能力');
  await dialog.getByRole('button', { name: '新开一个对话', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(async () => (await testState(page)).launches.at(-1)).toMatchObject({ toolId: 'codex', interaction: 'acp', directory: 'C:/work/app', sessionId: null, initialPrompt: null });
  expect((await testState(page)).launches.at(-1).resumeNativeId ?? null).toBeNull();
  expect((await testState(page)).historyQueries).toEqual([]);
});

test('the plan keeps the reader\'s fold while the host republishes the same plan, and decides afresh when it changes', async ({ page }) => {
  const plan = [{ content: '读代码', priority: 'medium', status: 'completed' }, { content: '改代码', priority: 'high', status: 'in_progress' }];
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', plan: plan as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  // Inspector starts closed by default (R6), so the pinned Plan panel is shown at the top right away.
  await expect(panel.locator('[data-acp-inspector]')).toHaveCount(0);
  const planBox = panel.locator('[data-acp-plan]');
  const first = planBox.locator('li').first();
  await expect(first).toBeVisible();
  // The reader folds an unfinished plan; snapshots with the same plan (a new array each
  // time, as the host publishes them) leave it folded.
  await planBox.locator('summary').click();
  await expect(first).toBeHidden();
  await page.evaluate((plan) => (window as any).__acpSessionState('a1', { state: 'running', plan: JSON.parse(JSON.stringify(plan)), seq: 2 }), plan);
  await expect(panel.getByRole('button', { name: '停止', exact: true })).toBeVisible();
  await page.evaluate((plan) => (window as any).__acpSessionState('a1', { state: 'ready', plan: JSON.parse(JSON.stringify(plan)), seq: 3 }), plan);
  await expect(panel.getByRole('button', { name: '发送', exact: true })).toBeVisible();
  await expect(first).toBeHidden();
  // A change of the plan opens it again.
  await page.evaluate(() => (window as any).__acpEvent({ sessionId: 'a1', seq: 4, kind: 'plan', entries: [
    { content: '读代码', priority: 'medium', status: 'completed' }, { content: '改代码', priority: 'high', status: 'completed' }, { content: '跑测试', priority: 'high', status: 'pending' },
  ] }));
  await expect(planBox).toContainText('计划 · 2/3');
  await expect(first).toBeVisible();

  // A finished plan the reader opened stays open through the same republished plan.
  const done = [{ content: '读代码', priority: 'medium', status: 'completed' }, { content: '改代码', priority: 'high', status: 'completed' }];
  await page.evaluate((done) => (window as any).__acpEvent({ sessionId: 'a1', seq: 5, kind: 'plan', entries: done }), done);
  await expect(planBox).toContainText('计划 · 2/2');
  await expect(first).toBeHidden();
  await planBox.locator('summary').click();
  await expect(first).toBeVisible();
  await page.evaluate((done) => (window as any).__acpSessionState('a1', { state: 'running', plan: JSON.parse(JSON.stringify(done)), seq: 6 }), done);
  await expect(panel.getByRole('button', { name: '停止', exact: true })).toBeVisible();
  await page.evaluate((done) => (window as any).__acpSessionState('a1', { state: 'ready', plan: JSON.parse(JSON.stringify(done)), seq: 7 }), done);
  await expect(panel.getByRole('button', { name: '发送', exact: true })).toBeVisible();
  await expect(first).toBeVisible();
});

test('single-choice fields render as keyboard-friendly option cards with descriptions instead of native selects', async ({ page }) => {
  const requestedSchema = { type: 'object', properties: {
    name: { type: 'string', title: '名称' },
    color: {
      type: 'string',
      title: '颜色',
      oneOf: [
        { const: 'red', title: '红', description: '高亮警示色' },
        { const: 'blue', title: '蓝', description: '冷静默认色' },
      ],
    },
  } };
  const form = { kind: 'elicitation', id: 'e1', message: '补充信息', requestedSchema, toolCallId: null, decision: 'pending', requestId: 'q1', turnId: 'turn-1', subagent: null };
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'waiting_permission', timeline: [form] as any, pending: ['q1'] })] });
  await openWorkbench(page);
  const dock = panelOf(page).locator('[data-acp-ask-dock="expanded"]');
  const card = dock.locator('form[data-item-id="e1"]');
  await expect(card.locator('select')).toHaveCount(0);
  const textField = card.getByRole('textbox', { name: '名称' });
  const group = card.getByRole('radiogroup', { name: '颜色' });
  await expect(textField).toBeVisible();
  await expect(group).toBeVisible();
  await expect(group).toContainText('高亮警示色');
  await expect(group).toContainText('冷静默认色');
  const firstRadio = group.getByRole('radio', { name: /红/ });
  const secondRadio = group.getByRole('radio', { name: /蓝/ });
  await firstRadio.focus();
  await firstRadio.press('ArrowDown');
  await expect(secondRadio).toHaveAttribute('aria-checked', 'true');
  const [textBox, groupBox] = await Promise.all([textField.boundingBox(), group.boundingBox()]);
  expect(Math.abs(textBox!.x - groupBox!.x)).toBeLessThanOrEqual(2);
});

test('a dropped outside image waits on its own card without hiding Stop, offers only once or deny, and removing it withdraws the card', async ({ page }) => {
  const outside = 'D:/outside/shot.png';
  const later = 'D:/outside/later.png';
  const card = (id: string, path: string) => ({ kind: 'access', id, accessKind: 'read', path, detail: null, decision: 'pending', requestId: `${id}-request`, diff: null, turnId: '', subagent: null, userPath: path });
  const running = [userMessage('u1', '跑一会儿'), { ...agentMessage('m1', '正在处理…'), turnId: 'turn-1' }];
  await installAcpMock(page, { interaction: 'acp', images: {
    [outside]: { mimeType: 'image/png', dataBase64: PNG },
    [later]: { mimeType: 'image/png', dataBase64: PNG },
  }, conversations: [snapshot({ id: 'a1', agent: imageAgent, state: 'running', timeline: running as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  await expect(inputOf(panel)).toBeVisible();
  const stop = panel.getByRole('button', { name: '停止', exact: true });
  await expect(stop).toBeVisible();

  // The drop during the running turn opens a card of the user's own; the host keeps
  // the turn running, so the main button still stops it.
  await page.evaluate(() => { (window as any).__acpTest.holdImage = true; });
  await dropPaths(page, panel, [outside]);
  await expect(panel.locator('[data-attachment="reading"]')).toHaveCount(1);
  await page.evaluate(({ timeline }) => (window as any).__acpSessionState('a1', { state: 'running', timeline, pending: ['access-9-request'], seq: 3 }), { timeline: [...running, card('access-9', outside)] });
  const approval = panel.locator('[data-card="access"][data-request-id="access-9-request"]');
  await expect(approval).toBeVisible();
  await expect(approval).toHaveAttribute('data-by-user', 'true');
  await expect(approval.getByRole('button', { name: '允许一次', exact: true })).toBeVisible();
  await expect(approval.getByRole('button', { name: '拒绝', exact: true })).toBeVisible();
  await expect(approval.getByRole('button')).toHaveCount(2);
  await expect(approval).toContainText('不会让 Codex 获得目录外的读取权限');
  // The card is in sight above the input, so no pending bar points at it (R3).
  await expect(approval).toBeInViewport();
  await expect(panel.locator('[data-acp-pending]')).toHaveCount(0);
  await expect(stop).toBeVisible();
  await expect(panel.getByRole('button', { name: '发送', exact: true })).toHaveCount(0);

  // Removing the picture withdraws its card, so nothing is left waiting.
  await panel.getByRole('button', { name: '移除附件 shot.png', exact: true }).click();
  await expect(panel.locator('[data-attachment="reading"]')).toHaveCount(0);
  await expect.poll(async () => (await testState(page)).accessAnswers).toEqual([['a1', 'access-9-request', 'deny']]);
  await page.evaluate(() => (window as any).__acpReleaseImage());
  await expect(panel.locator('[data-attachment]')).toHaveCount(0);
  await expect(stop).toBeVisible();
  await stop.click();
  await expect.poll(async () => (await testState(page)).cancels).toEqual(['a1']);

  // A card published only after its picture was removed is withdrawn too.
  await page.evaluate(({ timeline }) => (window as any).__acpSessionState('a1', { state: 'ready', timeline, pending: [], seq: 4 }), { timeline: [...running, { ...card('access-9', outside), decision: 'denied', requestId: null }] });
  await expect(panel.getByRole('button', { name: '发送', exact: true })).toBeVisible();
  await page.evaluate(() => { (window as any).__acpTest.holdImage = true; });
  await dropPaths(page, panel, [later]);
  await expect(panel.locator('[data-attachment="reading"]')).toHaveCount(1);
  await panel.getByRole('button', { name: '移除附件 later.png', exact: true }).click();
  await page.evaluate(({ timeline }) => (window as any).__acpSessionState('a1', { state: 'ready', timeline, pending: ['access-10-request'], seq: 5 }), { timeline: [...running, card('access-10', later)] });
  await expect.poll(async () => (await testState(page)).accessAnswers).toEqual([['a1', 'access-9-request', 'deny'], ['a1', 'access-10-request', 'deny']]);
  await page.evaluate(() => (window as any).__acpReleaseImage());
  await expect(panel.locator('[data-attachment]')).toHaveCount(0);
});

test('the same outside image dropped and removed twice withdraws both of its cards, each once', async ({ page }) => {
  const outside = 'D:/outside/twice.png';
  const card = (id: string) => ({ kind: 'access', id, accessKind: 'read', path: outside, detail: null, decision: 'pending', requestId: `${id}-request`, diff: null, turnId: '', subagent: null, userPath: outside });
  const base = [userMessage('u1', '看图')];
  await installAcpMock(page, { interaction: 'acp', images: { [outside]: { mimeType: 'image/png', dataBase64: PNG } },
    conversations: [snapshot({ id: 'a1', agent: imageAgent, timeline: base as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  await expect(inputOf(panel)).toBeVisible();
  const reading = panel.locator('[data-attachment="reading"]');
  const remove = panel.getByRole('button', { name: '移除附件 twice.png', exact: true });

  // Dropped, removed, dropped again and removed again while both reads still wait.
  await page.evaluate(() => { (window as any).__acpTest.holdImage = true; });
  await dropPaths(page, panel, [outside]);
  await expect(reading).toHaveCount(1);
  await remove.click();
  await expect(reading).toHaveCount(0);
  await page.evaluate(() => { (window as any).__acpTest.holdImage = true; });
  await dropPaths(page, panel, [outside]);
  await expect(reading).toHaveCount(1);
  await remove.click();
  await expect(reading).toHaveCount(0);
  expect((await testState(page)).imageReads).toEqual([['a1', outside], ['a1', outside]]);

  // The first card is withdrawn as soon as it is published.
  await page.evaluate(({ timeline }) => (window as any).__acpSessionState('a1', { state: 'ready', timeline, pending: ['twice-1-request'], seq: 3 }), { timeline: [...base, card('twice-1')] });
  await expect.poll(async () => (await testState(page)).accessAnswers).toEqual([['a1', 'twice-1-request', 'deny']]);
  // A snapshot that still lists the first card next to the second one withdraws the
  // second, without answering the first again.
  await page.evaluate(({ timeline }) => (window as any).__acpSessionState('a1', { state: 'ready', timeline, pending: ['twice-1-request', 'twice-2-request'], seq: 4 }), { timeline: [...base, card('twice-1'), card('twice-2')] });
  await expect.poll(async () => (await testState(page)).accessAnswers).toEqual([['a1', 'twice-1-request', 'deny'], ['a1', 'twice-2-request', 'deny']]);
  await page.evaluate(() => (window as any).__acpReleaseImage());
  await expect(panel.locator('[data-attachment]')).toHaveCount(0);
  expect((await testState(page)).accessAnswers).toHaveLength(2);
});

test('a turn the agent answers with an error ends as failed, keeps the session ready and gives the prompt back; a login it asks for keeps the draft', async ({ page }) => {
  const agent = { ...textAgent, authMethods: [{ id: 'oauth', name: '浏览器', description: null, type: 'agent' }] };
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', agent })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);
  const state = panel.locator('[data-acp-state]');
  await input.fill('帮我看看 README');
  await input.press('Enter');
  await expect.poll(async () => (await testState(page)).prompts).toEqual([['a1', '帮我看看 README']]);
  await expect(input).toHaveValue('');

  // The host: the agent answered session/prompt with a JSON-RPC error. The turn
  // ends as failed, the session stays ready and the agent's reason is shown.
  const failedTurn = (n: number, text: string) => [
    userMessage(`u${n}`, text),
    { kind: 'notice', id: `notice-${n}`, level: 'error', code: 'prompt_failed', text: 'agent 未能完成本轮：Invalid API key or the key has expired', turnId: `turn-${n}` },
    { kind: 'turn', id: `turn-${n}-end`, turnId: `turn-${n}`, reason: 'failed' },
  ];
  await page.evaluate((timeline) => (window as any).__acpSessionState('a1', { state: 'ready', lastTurnReason: 'failed', timeline, seq: 5 }), failedTurn(1, '帮我看看 README'));
  await expect(panel.locator('[data-code="prompt_failed"]')).toContainText('Invalid API key');
  await expect(panel.locator('[data-reason="failed"]')).toContainText('本轮未完成');
  await expect(panel.locator('[data-reason="failed"]')).toContainText('可修改提示后再次发送');
  await expect(panel.locator('[data-reason="failed"]')).toContainText('Invalid API key');
  await expect(panel.locator('[data-code="prompt_failed"]')).toHaveCount(1);
  await expect(panel).not.toContainText('与 agent 的连接已断开');
  await expect(state).toHaveText('可以输入');
  await expect(input).toHaveValue('帮我看看 README');
  await expect(input).toBeEnabled();

  // Sent again, the agent now asks for a login: the login panel stands in for the
  // input and the prompt comes back once it is done.
  await input.press('Enter');
  await expect.poll(async () => (await testState(page)).prompts.length).toBe(2);
  await expect(input).toHaveValue('');
  await page.evaluate((timeline) => (window as any).__acpSessionState('a1', {
    state: 'auth_required', authError: 'Authentication required', lastTurnReason: 'failed', timeline, seq: 6,
  }), [...failedTurn(1, '帮我看看 README'), ...failedTurn(2, '帮我看看 README').filter((item) => item.kind !== 'notice')]);
  const login = panel.getByRole('region', { name: 'Codex 需要登录', exact: true });
  await expect(login).toBeVisible();
  await expect(inputOf(panel)).toHaveCount(0);
  await login.getByRole('button', { name: '用 浏览器 登录', exact: true }).click();
  await expect.poll(async () => (await testState(page)).authentications).toEqual([['a1', 'oauth']]);
  await page.evaluate(() => (window as any).__acpSessionState('a1', { state: 'ready', authError: null, seq: 7 }));
  await expect(login).toHaveCount(0);
  await expect(input).toBeEnabled();
  await expect(input).toHaveValue('帮我看看 README');
});

test('compact prompt picker inside the ACP composer inserts into the draft and restores focus', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', agent: textAgent })] });
  await page.addInitScript(installPromptFixtureBridge);
  await page.addInitScript(installRichPromptFixtures);
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);
  await input.fill('上下文：');

  await panel.locator('[data-acp-add-context]').click();
  await panel.locator('[data-acp-context-menu] [data-acp-context-item="prompts"]').click();
  const picker = page.getByRole('dialog', { name: '查找提示词' });
  await expect(picker).toBeVisible();
  await picker.getByRole('radio', { name: '全部提示词', exact: true }).click();
  await picker.getByRole('textbox', { name: '搜索提示词标题或完整正文' }).fill('项目 B 发布');
  await picker.getByRole('button', { name: '项目 B 发布', exact: true }).click();
  await expect(picker.locator('pre')).toHaveText('B-only-secret-scope');
  await picker.getByRole('button', { name: '插入草稿', exact: true }).click();

  await expect(picker).toHaveCount(0);
  await expect(input).toHaveValue('上下文：\nB-only-secret-scope');
  await expect(input).toBeFocused();
  expect((await testState(page)).prompts).toEqual([]);
});

test('starting and ready empty states, ended recovery banner and copyable diagnostics work', async ({ page }) => {
  await page.addInitScript(() => {
    const copied: string[] = [];
    Object.assign(window, { __copied: copied });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value: string) => { copied.push(value); } } });
  });
  await installAcpMock(page, {
    interaction: 'acp',
    files: ['README.md'],
    conversations: [snapshot({
      id: 'a1',
      state: 'starting',
      directory: 'C:/work/app',
      commands: [{ name: 'review', description: '审查改动', hint: null }],
    })],
  });
  await openWorkbench(page);
  const stage = page.getByRole('region', { name: '当前会话' });
  const stageIcon = stage.locator('[data-stage-icon]');
  const railRow = page.locator('[data-session-id="a1"]').first();
  const panel = panelOf(page);

  // Starting state: shows connecting card, blocks sending, and reports "正在连接" (not "等待输入") in stage bar & rail.
  await expect(panel.locator('[data-acp-empty="starting"]')).toContainText('正在连接 Codex…');
  await expect(stageIcon).toHaveAttribute('title', /正在连接/);
  await expect(railRow).toContainText('正在连接');
  await expect(railRow).not.toContainText('等待输入');
  await expect(panel.getByRole('button', { name: '发送', exact: true })).toHaveCount(0);
  // Connecting is said by the empty card and the input's placeholder; the action row holds no text.
  await expect(inputOf(panel)).toHaveAttribute('placeholder', '正在连接，就绪后即可发送；可先编辑草稿');
  await expect(panel.locator('[data-acp-composer]')).not.toContainText('正在连接');
  await inputOf(panel).fill('试着发送');
  await inputOf(panel).press('Enter');
  await expect(panel.locator('[data-acp-busy-hint]')).toContainText('会话正在连接初始化，就绪后再发送。');
  await expect(panel.locator('[data-acp-busy-hint]')).toHaveAttribute('data-acp-busy-hint', 'starting');
  expect((await testState(page)).prompts).toEqual([]);
  await inputOf(panel).fill('');

  // Stopping and auth_required states report their own ACP labels rather than falling back to "等待输入".
  await page.evaluate(() => (window as any).__acpSessionState('a1', { state: 'stopping', seq: 2 }));
  await expect(stageIcon).toHaveAttribute('title', /正在停止/);
  await expect(railRow).toContainText('正在停止');
  await page.evaluate(() => (window as any).__acpSessionState('a1', { state: 'auth_required', seq: 3 }));
  await expect(stageIcon).toHaveAttribute('title', /需要登录/);
  await expect(railRow).toContainText('需要登录');

  // Ready empty state: shows welcome guidance with quick trigger actions.
  await page.evaluate(() => (window as any).__acpSessionState('a1', { state: 'ready', seq: 4 }));
  const readyEmpty = panel.locator('[data-acp-empty="ready"]');
  await expect(readyEmpty).toContainText('Codex 已就绪');
  await expect(stageIcon).toHaveAttribute('title', /等待输入/);
  await readyEmpty.getByRole('button', { name: /@ 引用文件/ }).click();
  await expect(inputOf(panel)).toHaveValue('@');

  // Failed state reports "启动失败" (not "已结束") before closed state renders recovery banner.
  await page.evaluate(() => (window as any).__acpSessionState('a1', {
    state: 'failed',
    diagnostics: ['agent stderr: unexpected EOF'],
    seq: 5,
  }));
  await expect(stageIcon).toHaveAttribute('title', /启动失败/);
  await expect(railRow).toContainText('启动失败');

  // Disconnected/ended state: replaces composer with AcpEndedBar and offers copyable diagnostics + recovery actions.
  await page.evaluate(() => (window as any).__acpSessionState('a1', {
    state: 'closed',
    lastTurnReason: 'disconnected',
    diagnostics: ['agent stderr: unexpected EOF'],
    seq: 6,
  }));
  const ended = panel.locator('[data-acp-ended]');
  await expect(ended).toBeVisible();
  await expect(inputOf(panel)).toHaveCount(0);
  await expect(ended).toContainText('对话已结束');
  await expect(ended.getByRole('button', { name: '历史会话', exact: true })).toHaveCount(0);
  await expect(ended.getByRole('button', { name: '继续会话', exact: true })).toHaveCount(0);

  const diag = panel.locator('[data-acp-diagnostics]');
  await expect(diag).toBeVisible();
  await diag.getByRole('button', { name: '复制诊断信息', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__copied.at(-1))).toBe('agent stderr: unexpected EOF');

  // "改用终端启动" opens a terminal in the same directory; "在同一目录新开对话" launches a fresh ACP conversation.
  await ended.getByRole('button', { name: '改用终端启动', exact: true }).click();
  await expect.poll(async () => (await testState(page)).launches.at(-1)).toMatchObject({ toolId: 'codex', interaction: 'terminal', directory: 'C:/work/app', sessionId: null });
  await page.locator('[data-session-id="a1"]').first().click();
  await ended.getByRole('button', { name: '在同一目录新开对话', exact: true }).click();
  await expect.poll(async () => (await testState(page)).launches.at(-1)).toMatchObject({ toolId: 'codex', interaction: 'acp', directory: 'C:/work/app', sessionId: null });
});

test('a proxy reset retries the hosted ACP session and manual recovery replaces the old tab', async ({ page }) => {
  const original = snapshot({ id: 'before-reset', projectId: 'remote:folder', directory: '/srv/repo', hasSshOwner: true,
    timeline: [userMessage('previous', '保留这条消息')], nativeSessionId: 'same-agent' });
  await installAcpMock(page, { remoteHost: true, conversations: [original] });
  await page.addInitScript(() => {
    const w = window as any;
    const invoke = w.__TAURI_INTERNALS__.invoke;
    w.restoreAttempts = [];
    w.__TAURI_INTERNALS__.invoke = async (cmd: string, args: { sessionId: string }) => {
      if (cmd !== 'restore_workbench_session') return invoke(cmd, args);
      w.restoreAttempts.push(args.sessionId);
      if (w.restoreAttempts.length === 1) throw new Error('SSH temporarily unavailable');
      const replacement = { ...w.__acpTest.conversations[0], id: 'reattached', state: 'ready', endReason: '', resume: 'resumed' };
      w.__acpTest.conversations.splice(0, 1, replacement);
      return { restored: { [args.sessionId]: replacement.id }, failures: [] };
    };
  });
  await openWorkbench(page);
  await expect(panelOf(page, original.id)).toBeVisible();
  await hostState(page, { seq: 10, state: 'closed', endReason: 'exited', lastTurnReason: 'disconnected' }, original.id);
  await expect.poll(() => page.evaluate(() => (window as any).restoreAttempts)).toEqual([original.id]);
  await expect(panelOf(page, original.id)).toContainText('SSH 连接已断开');
  await panelOf(page, original.id).getByRole('button', { name: '继续会话', exact: true }).click();
  await expect(panelOf(page, 'reattached')).toContainText('保留这条消息');
  await page.evaluate(({ id, snapshot }) => (window as any).__acpEvent({ kind: 'snapshot', seq: 99, sessionId: id, snapshot }), { id: original.id, snapshot: original });
  await expect(page.locator('[role="tab"][data-session-id="reattached"]')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('[role="tab"][data-session-id="before-reset"]')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).restoreAttempts)).toEqual([original.id, original.id]);
  const state = await testState(page);
  expect(state.prompts).toEqual([]);
  expect(state.launches).toEqual([]);
});

test('an ended SSH conversation continues its native session in the same remote directory', async ({ page }) => {
  const original = snapshot({
    id: 'acp-ended',
    projectId: 'remote:folder',
    directory: '/srv/repo/subdir',
    mode: 'yolo',
    state: 'closed',
    endReason: 'exited',
    lastTurnReason: 'disconnected',
    nativeSessionId: 'original-native-session',
    agent: { ...snapshot({ id: 'defaults' }).agent, loadSession: true },
  });
  await installAcpMock(page, { remoteHost: true, conversations: [original], failLaunch: '恢复暂时失败' });
  await openWorkbench(page);
  const ended = panelOf(page, original.id).locator('[data-acp-ended]');
  await expect(ended.getByRole('button', { name: '历史会话', exact: true })).toHaveCount(0);
  await expect(ended.getByRole('button', { name: '在同一目录新开对话', exact: true })).toHaveCount(0);
  // R9: resumable ended conversations keep both "继续会话" (primary) and "新建对话" (secondary).
  await expect(ended.getByRole('button', { name: '新建对话', exact: true })).toBeVisible();
  const resume = ended.getByRole('button', { name: '继续会话', exact: true });
  await resume.click();
  await expect(ended.getByRole('alert')).toContainText('恢复暂时失败');
  await expect(resume).toBeEnabled();
  await page.evaluate(() => { (window as any).__acpTest.failLaunch = null; });
  await resume.click();
  await expect(page.locator('[data-pane-session="a1"]')).toBeVisible();
  await expect(page.locator('[role="tab"][data-session-id="acp-ended"]')).toHaveCount(0);
  const { launches, prompts } = await testState(page);
  expect(launches).toHaveLength(2);
  for (const launch of launches) expect(launch).toMatchObject({
    toolId: 'codex', interaction: 'acp', resumeNativeId: 'original-native-session',
    projectId: 'remote:folder', directory: '/srv/repo/subdir', mode: 'yolo',
    protocol: 'v1', sessionId: null, initialPrompt: null,
  });
  expect(prompts).toEqual([]);
});

/* The queue (R11). The host's view changes by whole snapshots here: a turn's end and the
   state it settles in arrive together, and each step waits for what it shows before
   the next one, since the store applies events at the next frame. */

const userTurn = (turnId: string, text: string, extra: Record<string, unknown> = {}) => ({ kind: 'message' as const, id: `${turnId}-user`, role: 'user' as const, text, truncated: false, turnId, subagent: null, ...extra });
const turnEnd = (turnId: string, reason: string) => ({ kind: 'turn' as const, id: `${turnId}-end`, turnId, reason });
const hostState = (page: Page, patch: Record<string, unknown>, id = 'a1') => page.evaluate(({ id, patch }) => (window as any).__acpSessionState(id, patch), { id, patch });

/** A conversation whose first turn is running, and its queue. */
async function runningConversation(page: Page, extra: Record<string, unknown> = {}) {
  const timeline: any[] = [userTurn('turn-1', '开始')];
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'running', timeline, ...extra })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);
  await expect(panel.getByRole('button', { name: '停止', exact: true })).toBeVisible();
  return { panel, input, timeline, queue: panel.locator('[data-acp-queue-item]'), primary: panel.locator('[data-acp-primary]') };
}

test('while a turn runs, Enter queues prompts, and each normal turn end sends the next one exactly once', async ({ page }) => {
  const { panel, input, timeline, queue, primary } = await runningConversation(page);
  // With a draft the main button queues and a stop icon stays next to it.
  await input.fill('第一条');
  const enqueue = primary.getByRole('button', { name: '加入队列', exact: true });
  await expect(enqueue).toBeVisible();
  await expect(enqueue).toHaveAttribute('title', /(Ctrl|⌘)\+Enter/);
  await expect(primary.getByRole('button', { name: '停止', exact: true })).toBeVisible();
  await input.press('Enter');
  await expect(queue).toHaveCount(1);
  await input.fill('第二条');
  await enqueue.click();
  await expect(queue).toHaveCount(2);
  await expect(queue.nth(0)).toContainText('第一条');
  await expect(queue.nth(1)).toContainText('第二条');
  await expect(input).toHaveValue('');
  // An empty draft: the main button is Stop again.
  await expect(primary.getByRole('button')).toHaveText('停止');
  expect((await testState(page)).prompts).toEqual([]);

  // Turn 1 ends normally: the first prompt goes out, the second waits for its turn.
  timeline.push(turnEnd('turn-1', 'end_turn'));
  await hostState(page, { state: 'ready', timeline, seq: 2 });
  await expect.poll(async () => (await testState(page)).prompts).toEqual([['a1', '第一条']]);
  await expect(queue).toHaveCount(1);
  timeline.push(userTurn('turn-2', '第一条'));
  await hostState(page, { state: 'running', timeline, seq: 3 });
  await expect(panel.locator('[data-item-id="turn-2-user"]')).toBeVisible();
  expect((await testState(page)).prompts).toHaveLength(1);
  timeline.push(turnEnd('turn-2', 'end_turn'));
  await hostState(page, { state: 'ready', timeline, seq: 4 });
  await expect.poll(async () => (await testState(page)).prompts).toEqual([['a1', '第一条'], ['a1', '第二条']]);
  await expect(panel.locator('[data-acp-queue]')).toHaveCount(0);
  timeline.push(userTurn('turn-3', '第二条'));
  await hostState(page, { state: 'running', timeline, seq: 5 });
  await expect(panel.locator('[data-item-id="turn-3-user"]')).toBeVisible();
  timeline.push(turnEnd('turn-3', 'end_turn'));
  await hostState(page, { state: 'ready', timeline, seq: 6 });
  const send = panel.getByRole('button', { name: '发送', exact: true });
  await expect(send).toBeVisible();
  expect((await testState(page)).prompts).toHaveLength(2);
  // The send button's hover text names both keys.
  await expect(send).toHaveAttribute('title', /Enter 发送（进行中时加入队列）.*(Ctrl|⌘)\+Enter 立即发送/);
});

test('Ctrl+Enter stops the turn and sends that prompt once the turn is cancelled; the other entries stay', async ({ page }) => {
  const { panel, input, timeline, queue } = await runningConversation(page);
  await input.fill('排队的');
  await input.press('Enter');
  await expect(queue).toHaveCount(1);
  await input.fill('马上做');
  await input.press('ControlOrMeta+Enter');
  await expect.poll(async () => (await testState(page)).cancels).toEqual(['a1']);
  await expect(queue).toHaveCount(2);
  await expect(queue.nth(0)).toContainText('马上做');
  await expect(queue.nth(0)).toHaveAttribute('data-immediate', 'true');
  await expect(queue.nth(1)).toContainText('排队的');
  await expect(input).toHaveValue('');
  expect((await testState(page)).prompts).toEqual([]);

  await hostState(page, { state: 'stopping', seq: 2 });
  await expect(panel.getByRole('button', { name: '正在停止…', exact: true })).toBeVisible();
  expect((await testState(page)).prompts).toEqual([]);
  timeline.push(turnEnd('turn-1', 'cancelled'));
  await hostState(page, { state: 'ready', timeline, seq: 3 });
  await expect.poll(async () => (await testState(page)).prompts).toEqual([['a1', '马上做']]);
  await expect(queue).toHaveCount(1);
  await expect(queue.nth(0)).toContainText('排队的');
  await expect(panel.locator('[data-acp-queue-paused]')).toHaveCount(0);
  expect((await testState(page)).cancels).toEqual(['a1']);

  // The prompt sent now runs its turn; when it ends, the rest of the queue follows.
  timeline.push(userTurn('turn-2', '马上做'));
  await hostState(page, { state: 'running', timeline, seq: 4 });
  await expect(panel.locator('[data-item-id="turn-2-user"]')).toBeVisible();
  // "Send now" on a queued entry stops the turn the same way.
  await queue.nth(0).locator('[data-acp-queue-now]').click();
  await expect.poll(async () => (await testState(page)).cancels).toEqual(['a1', 'a1']);
  await expect(queue.nth(0)).toHaveAttribute('data-immediate', 'true');
  timeline.push(turnEnd('turn-2', 'cancelled'));
  await hostState(page, { state: 'ready', timeline, seq: 5 });
  await expect.poll(async () => (await testState(page)).prompts).toEqual([['a1', '马上做'], ['a1', '排队的']]);
  await expect(panel.locator('[data-acp-queue]')).toHaveCount(0);
});

test('a failed turn pauses the queue until "continue sending"; a refused send stays first with its reason', async ({ page }) => {
  const { panel, input, timeline, queue } = await runningConversation(page);
  await input.fill('修好再跑');
  await input.press('Enter');
  await expect(queue).toHaveCount(1);
  timeline.push(turnEnd('turn-1', 'failed'));
  await hostState(page, { state: 'ready', timeline, seq: 2 });
  const paused = panel.locator('[data-acp-queue-paused]');
  await expect(paused).toContainText('队列已暂停');
  await expect(panel.getByRole('button', { name: '发送', exact: true })).toBeVisible();
  expect((await testState(page)).prompts).toEqual([]);

  // Continuing on an idle session sends at once; the host refuses it: it stays first, paused, with the reason.
  await page.evaluate(() => { (window as any).__acpTest.failPrompt = 'agent 拒绝：额度已用完'; });
  await paused.getByRole('button', { name: '继续发送', exact: true }).click();
  await expect(panel.locator('[data-acp-queue-error]')).toContainText('发送失败：agent 拒绝：额度已用完');
  await expect(queue).toHaveCount(1);
  await expect(queue.nth(0)).toContainText('修好再跑');
  expect((await testState(page)).prompts).toEqual([]);
  await page.evaluate(() => { (window as any).__acpTest.failPrompt = null; });
  await paused.getByRole('button', { name: '继续发送', exact: true }).click();
  await expect.poll(async () => (await testState(page)).prompts).toEqual([['a1', '修好再跑']]);
  await expect(panel.locator('[data-acp-queue]')).toHaveCount(0);
});

test('a turn that fails while its queued prompt is still being sent pauses the queue; nothing else goes out', async ({ page }) => {
  const { panel, input, timeline, queue } = await runningConversation(page);
  for (const text of ['先发这条', '再发这条']) {
    await input.fill(text);
    await input.press('Enter');
  }
  await expect(queue).toHaveCount(2);
  // The host takes the head but does not answer the send yet.
  await page.evaluate(() => { (window as any).__acpTest.holdPrompt = true; });
  timeline.push(turnEnd('turn-1', 'end_turn'));
  await hostState(page, { state: 'ready', timeline, seq: 2 });
  await expect(queue).toHaveCount(1);
  await expect.poll(() => page.evaluate(() => typeof (window as any).__acpReleasePrompt)).toBe('function');
  // Its turn runs and fails before the send returns.
  timeline.push(userTurn('turn-2', '先发这条'), turnEnd('turn-2', 'failed'));
  await hostState(page, { state: 'ready', timeline, lastTurnReason: 'failed', seq: 3 });
  await expect(panel.locator('[data-item-id="turn-2-user"]')).toBeVisible();
  const paused = panel.locator('[data-acp-queue-paused]');
  await expect(paused).toContainText('队列已暂停');
  // The send returns: the queue stays paused and the next prompt waits.
  await page.evaluate(() => (window as any).__acpReleasePrompt());
  await expect.poll(async () => (await testState(page)).prompts).toEqual([['a1', '先发这条']]);
  await expect(panel.getByRole('button', { name: '发送', exact: true })).toBeVisible();
  await expect(paused).toBeVisible();
  await expect(queue).toHaveCount(1);
  await expect(queue.nth(0)).toContainText('再发这条');
  await page.waitForTimeout(150);
  expect((await testState(page)).prompts).toEqual([['a1', '先发这条']]);
  // Continuing on the idle session sends it at once, exactly once.
  await paused.getByRole('button', { name: '继续发送', exact: true }).click();
  await expect.poll(async () => (await testState(page)).prompts).toEqual([['a1', '先发这条'], ['a1', '再发这条']]);
  await expect(panel.locator('[data-acp-queue]')).toHaveCount(0);
});

test('a turn that fails while its pane is hidden behind another session leaves the queue paused when it shows again', async ({ page }) => {
  const timeline: any[] = [userTurn('turn-1', '开始')];
  await installAcpMock(page, { interaction: 'acp', conversations: [
    snapshot({ id: 'a1', state: 'running', timeline }),
    snapshot({ id: 'a2', state: 'ready' }),
  ] });
  await openWorkbench(page);
  await page.locator('[data-session-id="a1"]').first().click();
  const panel = panelOf(page, 'a1');
  const input = inputOf(panel);
  await expect(panel.getByRole('button', { name: '停止', exact: true })).toBeVisible();
  await input.fill('等它结束');
  await input.press('Enter');
  const queue = panel.locator('[data-acp-queue-item]');
  await expect(queue).toHaveCount(1);

  // Another session takes the stage; the first pane is hidden while its turn fails.
  await page.locator('[data-session-id="a2"]').first().click();
  await expect(panelOf(page, 'a2')).toBeVisible();
  await expect(panel).toBeHidden();
  timeline.push(turnEnd('turn-1', 'failed'));
  await hostState(page, { state: 'ready', timeline, lastTurnReason: 'failed', seq: 2 });
  // The hidden pane's scheduler acts on the failure as it arrives.
  await expect(panel.locator('[data-acp-queue-paused]')).toBeAttached();

  await page.locator('[data-session-id="a1"]').first().click();
  await expect(panel).toBeVisible();
  await expect(panel.locator('[data-acp-queue-paused]')).toContainText('队列已暂停');
  await expect(queue).toHaveCount(1);
  await expect(panel.getByRole('button', { name: '发送', exact: true })).toBeVisible();
  await page.waitForTimeout(150);
  expect((await testState(page)).prompts).toEqual([]);
  // Switching away and back again does not act on the old failure a second time.
  await panel.locator('[data-acp-queue-paused]').getByRole('button', { name: '继续发送', exact: true }).click();
  await expect.poll(async () => (await testState(page)).prompts).toEqual([['a1', '等它结束']]);
  await expect(panel.locator('[data-acp-queue]')).toHaveCount(0);
});

test('ten queued and ten unsent prompts scroll inside their own areas at 720px; the timeline keeps its room', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 720 });
  const { panel, input, queue } = await runningConversation(page);
  for (let index = 1; index <= 10; index += 1) {
    await input.fill(`排队第 ${index} 条`);
    await input.press('Enter');
    await expect(queue).toHaveCount(index);
  }
  const log = panel.getByRole('log');
  const bounded = async (area: Locator) => area.locator(':scope > ol').evaluate((node) => ({
    scrolls: node.scrollHeight > node.clientHeight + 1 && getComputedStyle(node).overflowY === 'auto',
    height: node.getBoundingClientRect().height,
  }));
  const list = await bounded(panel.locator('[data-acp-queue]'));
  expect(list.scrolls).toBe(true);
  expect(list.height).toBeLessThanOrEqual(140);
  // The edge that still has rows beyond it says so, and stops saying it once it is reached.
  const queueList = panel.locator('[data-acp-queue] > ol');
  await expect(queueList).toHaveAttribute('data-overflow', 'more');
  // The last entry is reachable by scrolling the queue itself.
  await queue.nth(9).scrollIntoViewIfNeeded();
  await expect(queue.nth(9)).toBeInViewport();
  await expect(queueList).toHaveAttribute('data-overflow', 'start');
  expect((await log.boundingBox())!.height).toBeGreaterThanOrEqual(220);

  await hostState(page, { state: 'closed', lastTurnReason: 'disconnected', seq: 2 });
  const unsent = panel.locator('[data-acp-unsent]');
  await expect(unsent).toContainText('未发送的消息（10 条）');
  const ended = await bounded(unsent);
  expect(ended.scrolls).toBe(true);
  expect(ended.height).toBeLessThanOrEqual(220);
  await expect(unsent.getByRole('button', { name: '全部复制', exact: true })).toBeInViewport();
  expect((await log.boundingBox())!.height).toBeGreaterThanOrEqual(160);
  const overflow = await panel.evaluate((node) => node.scrollWidth - node.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});

test('deleting and editing queued prompts changes exactly what is sent, and an edit keeps its place', async ({ page }) => {
  const { panel, input, timeline, queue } = await runningConversation(page);
  for (const text of ['甲', '乙', '丙']) {
    await input.fill(text);
    await input.press('Enter');
  }
  await expect(queue).toHaveCount(3);
  await queue.filter({ hasText: '乙' }).locator('[data-acp-queue-delete]').click();
  await expect(queue).toHaveCount(2);
  // Editing opens the row in place: the prompt keeps its place, nothing moves into the input.
  await queue.filter({ hasText: '甲' }).locator('[data-acp-queue-edit]').click();
  const editor = panel.getByRole('textbox', { name: '编辑排队的消息', exact: true });
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue('甲');
  await expect(input).toHaveValue('');
  await expect(queue).toHaveCount(2);

  // While the head is open in its editor the queue waits at it instead of sending it or
  // skipping past it.
  timeline.push(turnEnd('turn-1', 'end_turn'));
  await hostState(page, { state: 'ready', timeline, seq: 2 });
  await expect(panel.getByRole('button', { name: '发送', exact: true })).toBeVisible();
  // A deliberate window: nothing may go out while the head is being edited.
  await page.waitForTimeout(300);
  expect((await testState(page)).prompts).toEqual([]);

  // Escape keeps the old text: the head goes out as it was, first, once the editor closes.
  await editor.press('End');
  await editor.pressSequentially('（草稿）');
  await editor.press('Escape');
  await expect.poll(async () => (await testState(page)).prompts).toEqual([['a1', '甲']]);
  // The second entry is edited while the first one's turn runs, and is sent after it.
  timeline.push(userTurn('turn-2', '甲'));
  await hostState(page, { state: 'running', timeline, seq: 3 });
  await expect(panel.locator('[data-item-id="turn-2-user"]')).toBeVisible();
  await queue.filter({ hasText: '丙' }).getByText('丙', { exact: true }).dblclick();
  await expect(editor).toHaveValue('丙');
  await editor.press('End');
  await editor.pressSequentially('（改）');
  await editor.press('Enter');
  await expect(editor).toHaveCount(0);
  await expect(queue).toHaveCount(1);
  await expect(queue.nth(0)).toContainText('丙（改）');
  // The keyboard returns to the row it edited.
  await expect(queue.nth(0).locator('[data-acp-queue-edit]')).toBeFocused();
  timeline.push(turnEnd('turn-2', 'end_turn'));
  await hostState(page, { state: 'ready', timeline, seq: 4 });
  await expect.poll(async () => (await testState(page)).prompts).toEqual([['a1', '甲'], ['a1', '丙（改）']]);
});

test('a login pauses the queue; after it the queue is back, still paused, until the person continues', async ({ page }) => {
  const { panel, input, queue } = await runningConversation(page);
  await input.fill('登录后再发');
  await input.press('Enter');
  await expect(queue).toHaveCount(1);
  await hostState(page, { state: 'auth_required', seq: 2 });
  await expect(panel.locator('[data-acp-auth]')).toBeVisible();
  await expect(panel.locator('[data-acp-queue]')).toBeHidden();
  await hostState(page, { state: 'ready', seq: 3 });
  await expect(panel.locator('[data-acp-queue-paused]')).toBeVisible();
  await expect(queue).toHaveCount(1);
  await expect(panel.getByRole('button', { name: '发送', exact: true })).toBeVisible();
  expect((await testState(page)).prompts).toEqual([]);
  await panel.getByRole('button', { name: '继续发送', exact: true }).click();
  await expect.poll(async () => (await testState(page)).prompts).toEqual([['a1', '登录后再发']]);
});

test('prompts still queued when the conversation ends stay readable and copyable, never sent', async ({ page }) => {
  await page.addInitScript(() => {
    const copied: string[] = [];
    Object.assign(window, { __copied: copied });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value: string) => { copied.push(value); } } });
  });
  const { panel, input, queue } = await runningConversation(page);
  const long = Array.from({ length: 10 }, (_, index) => `第 ${index + 1} 行：很长的说明`).join('\n');
  await input.fill('短的那条');
  await input.press('Enter');
  await input.fill(long);
  await input.press('Enter');
  await expect(queue).toHaveCount(2);
  await hostState(page, { state: 'closed', lastTurnReason: 'disconnected', seq: 2 });
  await expect(panel.locator('[data-acp-ended]')).toBeVisible();
  const unsent = panel.locator('[data-acp-unsent]');
  await expect(unsent).toContainText('未发送的消息（2 条）');
  const items = unsent.locator('[data-acp-unsent-item]');
  await expect(items).toHaveCount(2);
  await expect(items.nth(0)).toContainText('短的那条');
  // A long prompt folds until expanded.
  await expect(items.nth(1)).toHaveAttribute('data-folded', 'true');
  await items.nth(1).getByRole('button', { name: '展开', exact: true }).click();
  await expect(items.nth(1)).not.toHaveAttribute('data-folded', 'true');
  await items.nth(1).getByRole('button', { name: '复制这条消息', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__copied.at(-1))).toBe(long);
  await unsent.getByRole('button', { name: '全部复制', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__copied.at(-1))).toBe(`短的那条\n\n${long}`);
  // Nothing edits or sends them any more.
  await expect(unsent.getByRole('button', { name: /继续发送|立即发送|编辑/ })).toHaveCount(0);
  expect((await testState(page)).prompts).toEqual([]);
});

test('a draft typed before the conversation ends stays on screen and copyable, and is never sent', async ({ page }) => {
  await page.addInitScript(() => {
    const copied: string[] = [];
    Object.assign(window, { __copied: copied });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value: string) => { copied.push(value); } } });
  });
  const { panel, input } = await runningConversation(page);
  await input.fill('还没发出去的那条');
  await hostState(page, { state: 'closed', lastTurnReason: 'disconnected', seq: 2 });
  await expect(panel.locator('[data-acp-ended]')).toBeVisible();
  // The input goes with the session, but what it held does not: the bar says so, and the one
  // action that needs no live session can still take it.
  const draft = panel.locator('[data-acp-ended-draft]');
  await expect(draft).toBeVisible();
  await expect(draft).toContainText('还没发出去的那条');
  await draft.getByRole('button', { name: '复制草稿', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__copied.at(-1))).toBe('还没发出去的那条');
  // Nothing presses it any more: the ended panel owns the state and offers no primary action.
  await expect(panel.locator('[data-acp-primary]')).toHaveCount(0);
  expect((await testState(page)).prompts).toEqual([]);
});

/* Pictures in the person's own messages (R12). */

test('finding "png" counts what the bubble shows, never the media type of a picture', async ({ page }) => {
  const timeline = [
    userTurn('turn-1', '这是 png 截图', { attachments: [{ type: 'image', name: 'image/png', delivery: null }, { type: 'file', name: 'docs/logo.png', delivery: 'link' }] }),
    turnEnd('turn-1', 'end_turn'),
  ];
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', agent: imageAgent, timeline: timeline as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  await expect(panel.locator('[data-item-id="turn-1-user"] [data-acp-image-placeholder]')).toHaveCount(1);
  await page.keyboard.press(`${process.platform === 'darwin' ? 'Meta' : 'Control'}+Shift+F`);
  const stage = page.getByRole('region', { name: '当前会话' });
  const search = stage.getByRole('searchbox', { name: '在对话内容中查找…', exact: true });
  await expect(search).toBeFocused();
  await search.fill('png');
  // The text and the file name; the picture's label is not on screen and not counted.
  await expect(stage.getByRole('search')).toContainText('1 / 2');
  await expect(panel.locator('[data-item-id="turn-1-user"] mark')).toHaveText(['png', 'png']);
  await search.fill('image/');
  await expect(stage.getByRole('search')).toContainText('无匹配');
});

test('sent pictures show as thumbnails that open full size; without data a named placeholder shows; closing releases them', async ({ page }) => {
  await page.addInitScript(() => {
    const revoked: string[] = [];
    Object.assign(window, { __revoked: revoked });
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.revokeObjectURL = (url: string) => { revoked.push(url); revoke(url); };
  });
  const replayed = [
    userTurn('turn-1', '上次的截图 [图片 1]\n\n附图对应：#1 [图片 1] (图片 1 · screenshot.png)', { attachments: [{ type: 'image', name: 'image/png', delivery: null }, { type: 'file', name: 'src/a.ts', delivery: 'link' }] }),
    turnEnd('turn-1', 'end_turn'),
  ];
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', agent: imageAgent, timeline: replayed as any })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);

  // A replayed message has no picture data in this run: a named placeholder, no media type.
  const replayedBubble = panel.locator('[data-item-id="turn-1-user"]');
  await expect(replayedBubble.locator('[data-acp-image-placeholder]')).toHaveCount(1);
  await expect(replayedBubble.locator('[data-acp-image-placeholder]')).toContainText('图片');
  await expect(replayedBubble).toContainText('上次的截图 [图片 1]');
  await expect(replayedBubble).not.toContainText('附图对应');
  await expect(replayedBubble).toContainText('src/a.ts');
  await expect(replayedBubble).not.toContainText('image/png');

  // One pasted PNG without a file name and one dropped photo.jpg.
  await pasteImages(input, ['']);
  await input.evaluate((node, data) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([Uint8Array.from(atob(data), (char) => char.charCodeAt(0))], 'photo.jpg', { type: 'image/jpeg' }));
    node.dispatchEvent(new DragEvent('dragover', { dataTransfer: transfer, bubbles: true, cancelable: true }));
    node.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
  }, PNG);
  await expect(panel.locator('[data-attachment="image"]')).toHaveCount(2);
  await input.fill('看这两张图');
  await input.press('Enter');
  await expect.poll(async () => (await testState(page)).prompts).toEqual([
    ['a1', '看这两张图'],
  ]);
  // The host publishes the message with image labels (media types only) and runs the turn.
  const timeline = [...replayed, userTurn('turn-2', '看这两张图', { attachments: [{ type: 'image', name: 'image/png', delivery: null }, { type: 'image', name: 'image/jpeg', delivery: null }] })];
  await hostState(page, { state: 'running', timeline, seq: 2 });
  const bubble = panel.locator('[data-item-id="turn-2-user"]');
  const thumbs = bubble.locator('[data-acp-image-thumb]');
  await expect(thumbs).toHaveCount(2);
  await expect(bubble.locator('[data-acp-image-placeholder]')).toHaveCount(0);
  await expect(bubble).not.toContainText('image/png');
  await expect(bubble).not.toContainText('image/jpeg');
  await expect(thumbs.nth(0).locator('img')).toHaveAttribute('alt', '图片 1');
  await expect(thumbs.nth(1).locator('img')).toHaveAttribute('alt', '图片 2 · photo.jpg');
  const urls = await thumbs.locator('img').evaluateAll((nodes) => nodes.map((node) => (node as HTMLImageElement).src));
  expect(urls.every((url) => url.startsWith('blob:'))).toBe(true);
  await expect.poll(() => thumbs.nth(1).locator('img').evaluate((node) => (node as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);

  // A thumbnail opens the full picture; Escape closes it and focus returns to the thumbnail.
  await thumbs.nth(1).click();
  const preview = page.getByRole('dialog', { name: '图片 2 · photo.jpg' });
  await expect(preview).toBeVisible();
  await expect(preview.locator('[data-acp-image-preview] img')).toHaveAttribute('src', urls[1]);
  await page.keyboard.press('Escape');
  await expect(preview).toHaveCount(0);
  await expect(thumbs.nth(1)).toBeFocused();

  // Closing the conversation revokes its picture URLs.
  await hostState(page, { state: 'closed', timeline, seq: 3 });
  // The top bar unified `⋯` menu holds the close action: the ended bar offers only ways to carry on (R1/R2).
  await expect(panel.locator('[data-acp-ended]').getByRole('button', { name: /关闭/ })).toHaveCount(0);
  await page.getByRole('region', { name: '当前会话' }).getByRole('button', { name: '更多终端操作', exact: true }).click();
  await page.getByRole('menu').locator('[data-acp-menu-close]').click();
  await expect.poll(async () => (await testState(page)).closes).toEqual(['a1']);
  await expect.poll(() => page.evaluate(() => (window as any).__revoked)).toEqual(expect.arrayContaining(urls));
});

test('composer tray image opens full-size preview and double-clicking a queued prompt returns it to the draft', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({ id: 'a1', state: 'running', agent: imageAgent, timeline: [userTurn('turn-1', '先跑检查')] as any })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);

  // Paste an image into the composer tray and click its thumbnail to open the preview dialog.
  await pasteImages(input, ['shot.png']);
  const thumbBtn = panel.locator('[data-attachment="image"] button[aria-label="查看大图：图片 1 · shot.png"]');
  await expect(thumbBtn).toBeVisible();
  await thumbBtn.click();
  const dialog = page.getByRole('dialog', { name: '图片 1 · shot.png' });
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);

  // Enqueue a prompt while the turn runs, double-click its text to edit it in place, then
  // take it back into the input from its editor.
  await input.fill('稍后检查深色主题');
  await input.press('Enter');
  const queued = panel.locator('[data-acp-queue-item]').first();
  await expect(queued).toContainText('稍后检查深色主题');
  await queued.getByText('稍后检查深色主题').dblclick();
  await expect(queued.getByRole('textbox', { name: '编辑排队的消息', exact: true })).toHaveValue('稍后检查深色主题');
  await queued.getByRole('button', { name: '放回输入框', exact: true }).click();
  await expect(panel.locator('[data-acp-queue-item]')).toHaveCount(0);
  await expect(input).toHaveValue('稍后检查深色主题');
});

test('bottom-docked AskUser stays pinned during streaming/scrolling, isolates concurrent drafts, minimizes on Esc, localizes bridge copy, and expires gracefully', async ({ page }) => {
  const history = Array.from({ length: 24 }, (_, index) => agentMessage(`h${index}`, `历史上下文第 ${index} 段。`.repeat(3)));
  const q1 = {
    kind: 'elicitation',
    id: 'e1',
    message: 'Codex keeps working while you answer. Your answer continues the conversation.\n选择部署策略？',
    toolCallId: null,
    decision: 'pending',
    requestId: 'req-1',
    turnId: 'turn-1',
    subagent: null,
    requestedSchema: {
      type: 'object',
      required: ['strategy'],
      properties: {
        strategy: {
          type: 'string',
          title: '部署策略',
          oneOf: [
            { const: 'canary', title: '灰度发布', description: '先放量 10%' },
            { const: 'full', title: '全量发布', description: '直接全量上线' },
          ],
        },
        note: { type: 'string', title: 'Additional answer or note' },
      },
    },
  };
  const q2 = {
    kind: 'elicitation',
    id: 'e2',
    message: '确认是否需要生成变更日志？',
    toolCallId: null,
    decision: 'pending',
    requestId: 'req-2',
    turnId: 'turn-1',
    subagent: null,
    requestedSchema: {
      type: 'object',
      properties: {
        changelog: { type: 'string', title: '变更日志说明' },
      },
    },
  };
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({ id: 'a1', state: 'running', timeline: [...history, q1, q2] as any, pending: ['req-1', 'req-2'] })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  const dock = panel.locator('[data-acp-ask-dock="expanded"]');
  await expect(dock).toBeVisible();
  await expect(dock).toContainText('待回答（2）');
  // A long history above must not squeeze the dock: the question keeps real room, and its
  // answer buttons stay in reach at the bottom of the dock while the form scrolls.
  expect((await dock.locator('[data-acp-ask-body]').boundingBox())!.height).toBeGreaterThan(120);
  const submitInsideBody = () => dock.locator('[data-acp-ask-body]').evaluate((body) => {
    const submit = [...body.querySelectorAll('button')].find((node) => node.textContent?.trim() === '提交')!;
    const outer = body.getBoundingClientRect();
    const box = submit.getBoundingClientRect();
    return box.top >= outer.top - 1 && box.bottom <= outer.bottom + 1;
  });
  await dock.locator('[data-acp-ask-body]').evaluate((node) => { node.scrollTop = 0; });
  expect(await submitInsideBody()).toBe(true);
  // Upstream bridge English wrapper copy is localized naturally in zh (R7).
  await expect(dock).toContainText('对话仍在后台推进，提交后自动继续');
  await expect(dock).toContainText('补充说明（可选）');
  await expect(dock).not.toContainText('Additional answer or note');
  // Main composer & Stop button stay usable (non-blocking dock).
  await expect(panel.getByRole('button', { name: '停止', exact: true })).toBeEnabled();

  // Fill draft in q1, switch to q2 and fill draft, stream new output and scroll timeline up: dock stays pinned and drafts survive.
  await dock.getByRole('radio', { name: /灰度发布/ }).click();
  await dock.getByRole('textbox', { name: /补充说明/ }).fill('保留灰度草稿');
  await dock.locator('[data-ask-tab="req-2"]').click();
  await dock.getByRole('textbox', { name: '变更日志说明' }).fill('子任务草稿');
  await page.evaluate(() => (window as any).__acpEvent({
    sessionId: 'a1', seq: 2, kind: 'chunk', messageId: 'stream-1', role: 'agent', text: '后台持续输出新内容…', truncated: false,
  }));
  await panel.getByRole('log').evaluate((node) => { node.scrollTop = 0; node.dispatchEvent(new Event('scroll')); });
  await expect(dock).toBeVisible();
  await dock.locator('[data-ask-tab="req-1"]').click();
  await expect(dock.getByRole('radio', { name: /灰度发布/ })).toHaveAttribute('aria-checked', 'true');
  await expect(dock.getByRole('textbox', { name: /补充说明/ })).toHaveValue('保留灰度草稿');

  // Escape minimizes the dock into a single-line bar without sending cancel/decline, and expanding keeps the draft.
  await dock.getByRole('textbox', { name: /补充说明/ }).press('Escape');
  const minimized = panel.locator('[data-acp-ask-dock="minimized"]');
  await expect(minimized).toBeVisible();
  expect((await testState(page)).elicitationAnswers).toEqual([]);
  await minimized.locator('[data-acp-ask-expand]').click();
  await expect(dock).toBeVisible();
  await expect(dock.getByRole('textbox', { name: /补充说明/ })).toHaveValue('保留灰度草稿');

  // Viewing context scrolls to the timeline anchor without losing draft.
  await dock.locator('[data-acp-ask-context]').click();
  await expect(panel.locator('[data-acp-ask-anchor="req-1"]')).toHaveAttribute('data-located', 'true');
  await expect(dock.getByRole('textbox', { name: /补充说明/ })).toHaveValue('保留灰度草稿');

  // Asynchronous withdrawal of req-2 removes only req-2 and shows a lightweight expiry notice while preserving req-1's draft.
  await page.evaluate(() => (window as any).__acpEvent({ sessionId: 'a1', seq: 3, kind: 'pending', pending: ['req-1'] }));
  await expect(dock).toContainText('待回答（1）');
  await expect(dock.locator('[data-acp-ask-expired]')).toBeVisible();
  await expect(dock.getByRole('textbox', { name: /补充说明/ })).toHaveValue('保留灰度草稿');
});

test('six negotiated ACP options fold extras into More settings, label generic Off values, and keep Send on one row', async ({ page }) => {
  const choice = (value: string, name: string) => ({ value, name, description: null, group: null });
  const config = {
    modes: null,
    models: null,
    options: [
      { id: 'mode', name: '权限模式', description: null, category: 'mode', type: 'select' as const, currentValue: 'code', options: [choice('ask', '提问'), choice('code', '写代码')] },
      { id: 'model', name: 'Model', description: null, category: 'model', type: 'select' as const, currentValue: 'gpt-5', options: [choice('gpt-5', 'GPT-5 Codex'), choice('gpt-5-mini', 'GPT-5 mini')] },
      { id: 'effort', name: '思考强度', description: null, category: 'thought_level', type: 'select' as const, currentValue: 'high', options: [choice('low', '低'), choice('high', '高')] },
      { id: 'fast', name: 'Fast mode', description: null, category: null, type: 'select' as const, currentValue: 'off', options: [choice('off', 'Off'), choice('on', 'On')] },
      { id: 'ultra', name: 'Ultracode', description: null, category: null, type: 'select' as const, currentValue: 'on', options: [choice('off', 'Off'), choice('on', 'On')] },
      { id: 'web', name: '联网搜索', description: null, category: null, type: 'boolean' as const, currentValue: true, options: [] },
    ],
  };
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1',
      config,
      info: { title: null, updatedAt: null, usage: { used: 32000, size: 200000, cost: null } },
    })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  // At 1360px, core settings (mode / model / thought_level) are directly clickable inline (R5),
  // while non-core options fold into the compact `更多配置` icon button with an active count badge.
  await expect(panel.locator('[data-setting="config:mode"]')).toBeVisible();
  await expect(panel.locator('[data-setting="config:model"]')).toBeVisible();
  await expect(panel.locator('[data-setting="config:effort"]')).toBeVisible();
  const more = panel.locator('[data-acp-settings-more]');
  await expect(more).toBeVisible();
  await expect(more).toHaveAttribute('aria-label', '更多配置');
  await expect(more).toHaveAttribute('data-active-count', '2');
  // No unlabeled generic "Off" pill appears inline.
  const inlineLabels = await panel.locator('[data-acp-settings="inline"] [data-setting]').allInnerTexts();
  expect(inlineLabels.some((label) => /^(off|on|default)$/i.test(label.trim()))).toBe(false);

  // Opening More settings shows the folded options with explicit names.
  await more.click();
  const popover = panel.locator('[data-acp-settings-popover]');
  await expect(popover).toBeVisible();
  await expect(popover).toContainText('Fast mode');
  await expect(popover).toContainText('Ultracode');
  await expect(popover).toContainText('联网搜索');
  await page.keyboard.press('Escape');
  await expect(popover).toHaveCount(0);

  // Action bar tools, settings, telemetry and Send button share one single row with zero horizontal overflow.
  const rowAlignment = await panel.evaluate((node) => {
    const tools = node.querySelector<HTMLElement>('[data-acp-add-context]') ?? node.querySelector<HTMLElement>('[data-acp-composer-card] button');
    const send = [...node.querySelectorAll<HTMLButtonElement>('[data-acp-composer-card] button')].find((btn) => btn.textContent?.trim() === '发送');
    if (!tools || !send) return null;
    const tRect = tools.getBoundingClientRect();
    const sRect = send.getBoundingClientRect();
    return {
      verticalDiff: Math.abs((tRect.top + tRect.height / 2) - (sRect.top + sRect.height / 2)),
      overflow: node.scrollWidth - node.clientWidth,
    };
  });
  expect(rowAlignment).not.toBeNull();
  expect(rowAlignment!.verticalDiff).toBeLessThanOrEqual(8);
  expect(rowAlignment!.overflow).toBeLessThanOrEqual(1);

  // Also stays single-row with zero horizontal overflow at 720px narrow viewport.
  await page.setViewportSize({ width: 720, height: 720 });
  await expect.poll(() => panel.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
});

test('mixed text+image clipboard paste keeps images, auto-numbers generic screenshots, syncs inline [图片 N] refs, and rejects 0-byte images', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', agent: imageAgent })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);
  await expect(input).toBeVisible();

  // Paste clipboard containing BOTH text/plain and image/png: image is never silently dropped (R9).
  await input.evaluate((node, data) => {
    const transfer = new DataTransfer();
    transfer.setData('text/plain', 'Clipboard caption');
    const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
    transfer.items.add(new File([bytes], 'image.png', { type: 'image/png', lastModified: 1 }));
    // The two projections of one clipboard entry can disagree on file metadata.
    Object.defineProperty(transfer, 'files', { value: [new File([bytes], 'image.png', { type: 'image/png', lastModified: 2 })] });
    node.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  }, PNG);
  await pasteImages(input, ['image.png']);

  const items = panel.locator('[data-attachment="image"]');
  await expect(items).toHaveCount(2);
  // Generic clipboard names auto-number as 图片 1 and 图片 2 instead of repeating image.png.
  await expect(items.nth(0)).toContainText('图片 1');
  await expect(items.nth(0)).not.toContainText('image.png');
  await expect(items.nth(1)).toContainText('图片 2');
  await expect(input).toHaveValue('[图片 1] [图片 2] ');

  // Removing 图片 1 from the tray cleans [图片 1] from the draft text while keeping 图片 2 intact.
  await panel.getByRole('button', { name: '移除附件 图片 1', exact: true }).click();
  await expect(items).toHaveCount(1);
  await expect(input).toHaveValue('[图片 2] ');

  // Deleting [图片 2] text in the draft keeps 图片 2 in the tray; clicking "插入引用" re-inserts [图片 2].
  await input.fill('请看截图：');
  await expect(items).toHaveCount(1);
  await panel.locator('[data-acp-insert-ref="2"]').click();
  await expect(input).toHaveValue('请看截图： [图片 2] ');

  // Pasting a 0-byte image is rejected with an explicit notice instead of a broken thumbnail.
  await input.evaluate((node) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([], 'empty.png', { type: 'image/png' }));
    node.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  });
  await expect(panel.locator('[data-acp-attach-notice]')).toContainText('内容为空');
  await expect(items).toHaveCount(1);
});

for (const theme of ['light', 'dark'] as const) {
  test(`multi-field AskUser dock with pinned plan keeps Stop, composer and timeline unclipped at 720x720 (${theme})`, async ({ page }) => {
    const multiFieldForm = {
      kind: 'elicitation',
      id: 'e-tall',
      message: '发布前请补充版本信息。',
      toolCallId: null,
      decision: 'pending',
      requestId: 'q-tall',
      turnId: 'turn-1',
      subagent: null,
      requestedSchema: {
        type: 'object',
        required: ['version', 'channel'],
        properties: {
          version: { type: 'string', title: '版本号', description: '例如 0.5.0', minLength: 5 },
          channel: {
            type: 'string',
            title: '发布渠道',
            oneOf: [
              { const: 'stable', title: '稳定版', description: '面向全部用户发布' },
              { const: 'beta', title: '测试版', description: '仅面向预览用户' },
            ],
          },
          notes: { type: 'array', title: '附带内容', items: { enum: ['更新日志', '迁移说明'] } },
          notify: { type: 'boolean', title: '完成后通知', default: true },
        },
      },
    };
    const plan = [
      { content: '读取工具栏样式与令牌', priority: 'high' as const, status: 'completed' as const },
      { content: '把固定像素换成令牌相加', priority: 'high' as const, status: 'completed' as const },
      { content: '运行样式检查', priority: 'medium' as const, status: 'completed' as const },
    ];
    await installAcpMock(page, {
      interaction: 'acp',
      theme,
      conversations: [snapshot({
        id: 'a1',
        state: 'waiting_permission',
        pending: ['q-tall'],
        plan,
        timeline: [
          userMessage('u1', '把终端工具栏的间距改成令牌相加，并跑一次样式检查。'),
          agentMessage('m1', '间距来自两处固定像素值：工具栏内边距和按钮之间的 gap。'),
          multiFieldForm,
        ] as any,
      })],
    });
    await page.setViewportSize({ width: 720, height: 720 });
    await openWorkbench(page);
    const panel = panelOf(page);
    const main = panel.locator('[data-acp-main]');
    const log = panel.getByRole('log');
    const dock = panel.locator('[data-acp-ask-dock="expanded"]');
    const dockBody = dock.locator('[data-acp-ask-body]');
    const composerCard = panel.locator('[data-acp-composer-card]');
    const stopButton = panel.getByRole('button', { name: '停止', exact: true });

    await expect(dock).toBeVisible();
    await expect(composerCard).toBeVisible();
    await expect(stopButton).toBeVisible();

    const geometry = await page.evaluate(() => {
      const mainEl = document.querySelector<HTMLElement>('[data-acp-main]')!;
      const logEl = mainEl.querySelector<HTMLElement>('[role="log"]')!;
      const dockEl = mainEl.querySelector<HTMLElement>('[data-acp-ask-dock="expanded"]')!;
      const dockBodyEl = dockEl.querySelector<HTMLElement>('[data-acp-ask-body]')!;
      const cardEl = mainEl.querySelector<HTMLElement>('[data-acp-composer-card]')!;
      const stopEl = [...cardEl.querySelectorAll<HTMLButtonElement>('button')].find((btn) => btn.textContent?.trim() === '停止')!;
      const m = mainEl.getBoundingClientRect();
      const l = logEl.getBoundingClientRect();
      const d = dockEl.getBoundingClientRect();
      const c = cardEl.getBoundingClientRect();
      const s = stopEl.getBoundingClientRect();
      return {
        mainTop: m.top,
        mainBottom: m.bottom,
        logHeight: l.height,
        logTop: l.top,
        dockBottom: d.bottom,
        dockScrolls: dockBodyEl.scrollHeight > dockBodyEl.clientHeight,
        composerBottom: c.bottom,
        stopBottom: s.bottom,
        stopHeight: s.height,
        overflowX: Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, mainEl.scrollWidth - mainEl.clientWidth),
      };
    });
    // Timeline keeps readable height, AskUser dock scrolls internally, and composer + Stop stay fully inside .acpMain (R7, R11).
    expect(geometry.logHeight).toBeGreaterThanOrEqual(80);
    expect(geometry.dockScrolls).toBe(true);
    expect(geometry.composerBottom).toBeLessThanOrEqual(geometry.mainBottom + 1);
    expect(geometry.stopBottom).toBeLessThanOrEqual(geometry.mainBottom + 1);
    expect(geometry.stopHeight).toBeGreaterThanOrEqual(24);
    expect(geometry.overflowX).toBeLessThanOrEqual(1);
    await expect(dockBody).toBeVisible();
  });
}

/** The end of the last turn, and the prompt that opened it, as the host publishes them. */
const failedRound = (n: number, text: string, reason = 'failed', extra: Record<string, unknown> = {}) => [
  { ...userMessage(`u${n}`, text), turnId: `turn-${n}`, ...extra },
  ...(reason === 'failed' ? [{ kind: 'notice', id: `notice-${n}`, level: 'error', code: 'prompt_failed', text: 'agent 未能完成本轮：rate limited', turnId: `turn-${n}` }] : []),
  { kind: 'turn', id: `turn-${n}-end`, turnId: `turn-${n}`, reason },
];

test('a failed last turn offers retry and edit-and-send: retry sends the same prompt once, edit only fills the input, a running turn hides both', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', agent: textAgent })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);
  await input.fill('帮我看看 README');
  await input.press('Enter');
  await expect.poll(async () => (await testState(page)).prompts).toEqual([['a1', '帮我看看 README']]);

  await hostState(page, { state: 'ready', lastTurnReason: 'failed', timeline: failedRound(1, '帮我看看 README'), seq: 5 });
  const actions = panel.locator('[data-reason="failed"] [data-acp-turn-retry]');
  await expect(actions).toBeVisible();
  const retry = actions.getByRole('button', { name: '重试', exact: true });
  const edit = actions.getByRole('button', { name: '编辑后发送', exact: true });
  await expect(retry).toBeEnabled();
  await expect(edit).toBeEnabled();
  // The failed prompt came back into the input; retrying sends it and clears it.
  await expect(input).toHaveValue('帮我看看 README');
  await retry.click();
  await expect.poll(async () => (await testState(page)).prompts).toEqual([['a1', '帮我看看 README'], ['a1', '帮我看看 README']]);
  expect((await testState(page)).attachments.at(-1)).toEqual(['a1', []]);
  await expect(input).toHaveValue('');
  await expect(panel.locator('[data-acp-attach-notice]')).toHaveCount(0);

  // While the retried turn runs, neither action is offered.
  await hostState(page, { state: 'running', timeline: [...failedRound(1, '帮我看看 README'), { ...userMessage('u2', '帮我看看 README'), turnId: 'turn-2' }], seq: 6 });
  await expect(panel.locator('[data-acp-turn-retry]')).toHaveCount(0);

  // It fails again: edit-and-send puts the prompt into the input and sends nothing.
  await hostState(page, { state: 'ready', lastTurnReason: 'failed', timeline: [...failedRound(1, '帮我看看 README'), ...failedRound(2, '帮我看看 README')], seq: 7 });
  await expect(panel.locator('[data-acp-turn-retry]')).toHaveCount(1);
  await expect(panel.locator(`[data-item-id="turn-1-end"] [data-acp-turn-retry]`)).toHaveCount(0);
  await input.fill('');
  await panel.locator('[data-item-id="turn-2-end"]').getByRole('button', { name: '编辑后发送', exact: true }).click();
  await expect(input).toHaveValue('帮我看看 README');
  await expect(input).toBeFocused();
  expect((await testState(page)).prompts).toHaveLength(2);
});

test('retry and edit-and-send show only on the last turn that ended at a limit, with an unknown reason or failed', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', agent: textAgent })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);
  await expect(input).toBeVisible();
  const actions = panel.locator('[data-acp-turn-retry]');

  let seq = 2;
  for (const reason of ['limit', 'unknown']) {
    await hostState(page, { state: 'ready', lastTurnReason: reason, timeline: failedRound(1, `再试一次 ${reason}`, reason), seq: seq++ });
    await expect(panel.locator(`[data-reason="${reason}"]`)).toBeVisible();
    await expect(actions).toHaveCount(1);
    await actions.getByRole('button', { name: '重试', exact: true }).click();
    await expect.poll(async () => (await testState(page)).prompts.at(-1)).toEqual(['a1', `再试一次 ${reason}`]);
  }
  await input.fill('');
  await actions.getByRole('button', { name: '编辑后发送', exact: true }).click();
  await expect(input).toHaveValue('再试一次 unknown');
  expect((await testState(page)).prompts).toHaveLength(2);

  for (const reason of ['end_turn', 'cancelled', 'refusal']) {
    await hostState(page, { state: 'ready', lastTurnReason: reason, timeline: failedRound(1, '一切正常', reason), seq: seq++ });
    await expect(panel.locator(`[data-reason="${reason}"]`)).toHaveCount(1);
    await expect(actions).toHaveCount(0);
  }
  // A failed turn that is no longer the last one offers nothing.
  await hostState(page, { state: 'ready', lastTurnReason: 'end_turn', timeline: [...failedRound(1, '旧的失败'), ...failedRound(2, '新的一轮', 'end_turn')], seq: seq++ });
  await expect(panel.locator('[data-reason="failed"]')).toBeVisible();
  await expect(actions).toHaveCount(0);
  // An ended conversation cannot send: nothing is offered either.
  await hostState(page, { state: 'closed', endReason: 'exited', lastTurnReason: 'failed', timeline: failedRound(1, '断开前失败'), seq: seq++ });
  await expect(panel.locator('[data-reason="failed"]')).toBeVisible();
  await expect(actions).toHaveCount(0);
});

test('retry resends the pictures this input still holds from the failed send; without them it refills the prompt and lists the missing attachments instead of sending silently', async ({ page }) => {
  const imageLabel = { attachments: [{ type: 'image', name: 'image/png', delivery: null }] };
  await installAcpMock(page, { interaction: 'acp', conversations: [
    snapshot({ id: 'a1', agent: imageAgent }),
    snapshot({ id: 'a2', agent: imageAgent, state: 'ready', lastTurnReason: 'failed', timeline: failedRound(1, '看这张图 [图片 1]', 'failed', imageLabel) }),
  ] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);
  await input.fill('看这张图 ');
  await pasteImages(input, ['shot.png']);
  await expect(input).toHaveValue('看这张图 [图片 1] ');
  await input.press('Enter');
  await expect.poll(async () => (await testState(page)).prompts).toEqual([['a1', '看这张图 [图片 1]']]);
  await expect(panel.locator('[data-attachment="image"]')).toHaveCount(0);

  await hostState(page, { state: 'ready', lastTurnReason: 'failed', timeline: failedRound(1, '看这张图 [图片 1]', 'failed', imageLabel), seq: 5 });
  // The failed send came back: its text and its picture.
  await expect(panel.locator('[data-attachment="image"]')).toHaveCount(1);
  await panel.locator('[data-acp-turn-retry]').getByRole('button', { name: '重试', exact: true }).click();
  await expect.poll(async () => (await testState(page)).prompts.length).toBe(2);
  const state = await testState(page);
  expect(state.prompts.at(-1)).toEqual(['a1', '看这张图 [图片 1]']);
  expect(state.attachments.at(-1)).toEqual(['a1', [{ type: 'image', mimeType: 'image/png', dataBase64: PNG }]]);
  await expect(panel.locator('[data-attachment="image"]')).toHaveCount(0);
  await expect(input).toHaveValue('');
  await expect(panel.locator('[data-acp-attach-notice]')).toHaveCount(0);

  // A conversation this input never sent from (restored, reopened) holds no picture (R4):
  // retry must NOT silently send incomplete text; it refills the prompt, focuses the input,
  // and lists the lost attachment names until the user explicitly sends.
  await page.locator('[data-session-id="a2"]').first().click();
  const other = panelOf(page, 'a2');
  const otherInput = inputOf(other);
  await expect(other).toBeVisible();
  await other.locator('[data-acp-turn-retry]').getByRole('button', { name: '重试', exact: true }).click();
  await expect(otherInput).toHaveValue('看这张图 [图片 1]');
  await expect(otherInput).toBeFocused();
  await expect(other.locator('[data-acp-attach-notice]')).toContainText('image/png');
  await expect(other.locator('[data-acp-attach-notice]')).toContainText('原提示词已回填到输入框');
  expect((await testState(page)).prompts.length).toBe(2);

  // Only an explicit Send delivers the text-only prompt.
  await otherInput.press('Enter');
  await expect.poll(async () => (await testState(page)).prompts.at(-1)).toEqual(['a2', '看这张图 [图片 1]']);
  expect((await testState(page)).attachments.at(-1)).toEqual(['a2', []]);
});

test('retry leaves out a restored picture the user removed from the tray, and says nothing was lost', async ({ page }) => {
  const imageLabel = { attachments: [{ type: 'image', name: 'image/png', delivery: null }] };
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', agent: imageAgent })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);
  await input.fill('看这张图 ');
  await pasteImages(input, ['shot.png']);
  await input.press('Enter');
  await expect.poll(async () => (await testState(page)).prompts).toEqual([['a1', '看这张图 [图片 1]']]);

  await hostState(page, { state: 'ready', lastTurnReason: 'failed', timeline: failedRound(1, '看这张图 [图片 1]', 'failed', imageLabel), seq: 5 });
  await expect(panel.locator('[data-attachment="image"]')).toHaveCount(1);
  await panel.getByRole('button', { name: /^移除附件 图片 1/ }).click();
  await expect(panel.locator('[data-attachment="image"]')).toHaveCount(0);

  await panel.locator('[data-acp-turn-retry]').getByRole('button', { name: '重试', exact: true }).click();
  await expect.poll(async () => (await testState(page)).prompts.length).toBe(2);
  const state = await testState(page);
  // The removed picture's reference leaves the prompt with it, and the restored draft goes.
  expect(state.prompts.at(-1)).toEqual(['a1', '看这张图']);
  expect(state.attachments.at(-1)).toEqual(['a1', []]);
  await expect(input).toHaveValue('');
  await expect(panel.locator('[data-acp-attach-notice]')).toHaveCount(0);
});

test('retry after removing the first of two restored pictures sends one reference, numbered for the picture that is left, and empties the input', async ({ page }) => {
  const twoImages = { attachments: [{ type: 'image', name: 'image/png', delivery: null }, { type: 'image', name: 'image/png', delivery: null }] };
  const sentText = '先看 [图片 1] 再对比 [图片 2]';
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', agent: imageAgent })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);
  await input.fill('先看 ');
  await pasteImages(input, ['first.png']);
  await expect(input).toHaveValue('先看 [图片 1] ');
  await input.press('End');
  await input.pressSequentially('再对比 ');
  await pasteImages(input, ['second.png']);
  await expect(input).toHaveValue('先看 [图片 1] 再对比 [图片 2] ');
  await input.press('Enter');
  await expect.poll(async () => (await testState(page)).prompts).toEqual([['a1', sentText]]);

  await hostState(page, { state: 'ready', lastTurnReason: 'failed', timeline: failedRound(1, sentText, 'failed', twoImages), seq: 5 });
  await expect(panel.locator('[data-attachment="image"]')).toHaveCount(2);
  await panel.getByRole('button', { name: /^移除附件 图片 1/ }).click();
  await expect(panel.locator('[data-attachment="image"]')).toHaveCount(1);
  await expect(input).toHaveValue('先看 再对比 [图片 2]');

  await panel.locator('[data-acp-turn-retry]').getByRole('button', { name: '重试', exact: true }).click();
  await expect.poll(async () => (await testState(page)).prompts.length).toBe(2);
  const state = await testState(page);
  expect(state.prompts.at(-1)).toEqual(['a1', '先看 再对比 [图片 1]']);
  expect(state.attachments.at(-1)).toEqual(['a1', [{ type: 'image', mimeType: 'image/png', dataBase64: PNG }]]);
  await expect(panel.locator('[data-attachment="image"]')).toHaveCount(0);
  await expect(input).toHaveValue('');
  await expect(panel.locator('[data-acp-attach-notice]')).toHaveCount(0);
});

test('a retried turn that fails before its send resolves can be retried again with the same picture', async ({ page }) => {
  const imageLabel = { attachments: [{ type: 'image', name: 'image/png', delivery: null }] };
  const sentImage = [{ type: 'image', mimeType: 'image/png', dataBase64: PNG }];
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', agent: imageAgent })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);
  await input.fill('看这张图 ');
  await pasteImages(input, ['shot.png']);
  await input.press('Enter');
  await expect.poll(async () => (await testState(page)).prompts).toEqual([['a1', '看这张图 [图片 1]']]);
  await hostState(page, { state: 'ready', lastTurnReason: 'failed', timeline: failedRound(1, '看这张图 [图片 1]', 'failed', imageLabel), seq: 5 });
  await expect(panel.locator('[data-attachment="image"]')).toHaveCount(1);

  // The retried send is held; its turn fails and is published before acp_prompt answers.
  await page.evaluate(() => { (window as any).__acpTest.holdPrompt = true; });
  await panel.locator('[data-acp-turn-retry]').getByRole('button', { name: '重试', exact: true }).click();
  await expect.poll(() => page.evaluate(() => typeof (window as any).__acpReleasePrompt)).toBe('function');
  const twoRounds = [...failedRound(1, '看这张图 [图片 1]', 'failed', imageLabel), ...failedRound(2, '看这张图 [图片 1]', 'failed', imageLabel)];
  await hostState(page, { state: 'ready', lastTurnReason: 'failed', timeline: twoRounds, seq: 6 });
  await expect(panel.locator('[data-item-id="turn-2-end"]')).toBeVisible();
  await page.evaluate(() => (window as any).__acpReleasePrompt());
  await expect.poll(async () => (await testState(page)).prompts.length).toBe(2);
  expect((await testState(page)).attachments.at(-1)).toEqual(['a1', sentImage]);

  // The second retry still has the picture: it goes again and nothing is reported lost.
  const again = panel.locator('[data-item-id="turn-2-end"] [data-acp-turn-retry]').getByRole('button', { name: '重试', exact: true });
  await expect(again).toBeEnabled();
  await again.click();
  await expect.poll(async () => (await testState(page)).prompts.length).toBe(3);
  const state = await testState(page);
  expect(state.prompts.at(-1)).toEqual(['a1', '看这张图 [图片 1]']);
  expect(state.attachments.at(-1)).toEqual(['a1', sentImage]);
  await expect(panel.locator('[data-acp-attach-notice]')).toHaveCount(0);
});

test('the prompt and upload tools are named and titled, the composer fits 720px, and ↑ with the @ list open never recalls history', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp', files: ['src/main.ts', 'src/lib/native.ts', 'README.md'], conversations: [snapshot({ id: 'a1', agent: imageAgent })] });
  await page.addInitScript(installPromptFixtureBridge);
  await page.addInitScript(installRichPromptFixtures);
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);
  await expect(input).toBeVisible();

  // R5: the unified `+` context trigger carries a non-empty accessible name and hover title,
  // and opens the menu containing both upload and prompt-library actions.
  const addTrigger = panel.locator('[data-acp-add-context]');
  await expect(addTrigger).toBeVisible();
  expect((await addTrigger.getAttribute('aria-label'))?.trim()).toBeTruthy();
  expect((await addTrigger.getAttribute('title'))?.trim()).toBeTruthy();
  await addTrigger.click();
  await expect(panel.locator('[data-acp-context-menu] [data-acp-attach-image]')).toBeVisible();
  await expect(panel.locator('[data-acp-context-menu] [data-acp-context-item="prompts"]')).toBeVisible();
  await page.keyboard.press('Escape');

  await page.setViewportSize({ width: 720, height: 720 });
  await expect.poll(() => panel.locator('[data-acp-composer-card]').evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  await expect.poll(() => panel.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  const box = await addTrigger.boundingBox();
  const card = await panel.locator('[data-acp-composer-card]').boundingBox();
  expect(box && card && box.x >= card.x - 1 && box.x + box.width <= card.x + card.width + 1).toBe(true);

  // R10: history holds two prompts; ↑ on an empty input recalls the newest, which opens
  // the @ list at its end (matching nothing). A ↑ while that list is open is the input's
  // own key, never another recall; once the list has closed, ↑ walks history again.
  await input.fill('第一条');
  await input.press('Enter');
  await expect.poll(async () => (await testState(page)).prompts).toEqual([['a1', '第一条']]);
  await input.pressSequentially('看看 @zzz');
  const files = panel.getByRole('listbox', { name: '会话目录内的文件', exact: true });
  await expect(files.locator('[data-acp-files-empty]')).toBeVisible();
  await input.press('Enter');
  await expect.poll(async () => (await testState(page)).prompts.at(-1)).toEqual(['a1', '看看 @zzz']);
  await expect(input).toHaveValue('');

  await input.press('ArrowUp');
  await expect(input).toHaveValue('看看 @zzz');
  await expect(files).toBeVisible();
  await input.press('ArrowUp');
  await expect(input).toHaveValue('看看 @zzz');
  expect((await testState(page)).prompts).toHaveLength(2);
  // The caret left the @ token, so the list is closed and ↑ recalls the older prompt.
  await expect(files).toHaveCount(0);
  await input.press('ArrowUp');
  await expect(input).toHaveValue('第一条');
});

test('a slow enqueue with an image shows an intermediate loading card, blocks duplicate submits, and clears on settle', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({ id: 'a1', state: 'running', agent: imageAgent })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);
  await expect(input).toBeVisible();

  // Hold the next acp_queue add call so we can inspect the intermediate loading state.
  await page.evaluate(() => {
    const internals = (window as any).__TAURI_INTERNALS__;
    const origInvoke = internals.invoke.bind(internals);
    (window as any).__queueAddCalls = 0;
    internals.invoke = (command: string, args: any) => {
      if (command === 'acp_queue' && args?.op?.op === 'add') {
        (window as any).__queueAddCalls += 1;
        return new Promise((resolve, reject) => {
          (window as any).__releaseQueueAdd = (failMessage?: string) => {
            if (failMessage) { reject({ message: failMessage }); return; }
            Promise.resolve(origInvoke(command, args)).then(resolve, reject);
          };
        });
      }
      return origInvoke(command, args);
    };
  });

  // Attach a small valid PNG image and type a follow-up prompt.
  await pasteImages(input, ['shot.png']);
  await expect(panel.locator('[data-attachment="image"]')).toHaveCount(1);
  // Inserting the [图片 1] reference places the caret in the next animation frame. Let that
  // frame run first, or it can collapse fill's select-all and keep the reference in the draft.
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  await input.fill('帮我检查这张截图');

  const enqueueButton = panel.locator('[data-acp-enqueue]');
  await expect(enqueueButton).toBeEnabled();
  await enqueueButton.click();

  // Intermediate loading card appears with attachment metadata, preview text, and busy button.
  const pendingCard = panel.locator('[data-acp-queue-pending="queue"]');
  await expect(pendingCard).toBeVisible();
  await expect(pendingCard).toHaveAttribute('data-has-attachments', 'true');
  await expect(pendingCard).toContainText('正在上传附件并加入队列');
  await expect(pendingCard).toContainText('1 张图片');
  await expect(pendingCard).toContainText('帮我检查这张截图');
  await expect(enqueueButton).toBeDisabled();
  await expect(enqueueButton).toHaveAttribute('aria-busy', 'true');

  // Pressing Enter while the enqueue is in flight must not double-submit.
  await input.press('Enter');
  expect(await page.evaluate(() => (window as any).__queueAddCalls)).toBe(1);

  // If the slow enqueue fails, the loading box clears and the draft + image stay intact for retry.
  await page.evaluate(() => (window as any).__releaseQueueAdd('SSH 传输超时'));
  await expect(pendingCard).toHaveCount(0);
  await expect(panel.getByRole('alert')).toContainText('SSH 传输超时');
  await expect(input).toHaveValue('帮我检查这张截图');
  await expect(panel.locator('[data-attachment="image"]')).toHaveCount(1);

  // Retry succeeds: loading box disappears, prompt lands in queue, draft & image clear.
  await enqueueButton.click();
  await expect(pendingCard).toBeVisible();
  await page.evaluate(() => (window as any).__releaseQueueAdd());
  await expect(pendingCard).toHaveCount(0);
  await expect(panel.locator('[data-acp-queue] [data-acp-queue-item]')).toHaveCount(1);
  await expect(input).toHaveValue('');
  await expect(panel.locator('[data-attachment="image"]')).toHaveCount(0);
});

test('docked permission card shows target/params/diff preview and deduplicates waiting status pill (R9)', async ({ page }) => {
  const permission = {
    requestId: 'perm-1',
    turnId: 'turn-1',
    options: [
      { optionId: 'allow', name: '允许一次', kind: 'allow_once' },
      { optionId: 'reject', name: '拒绝', kind: 'reject_once' },
    ],
  };
  const editTool = {
    kind: 'tool',
    id: 'tool:edit-perm',
    callId: 'edit-perm',
    title: '写入 src/config.ts',
    toolKind: 'edit',
    status: 'pending',
    locations: [{ path: 'C:/work/src/config.ts', line: 12 }],
    rawInput: JSON.stringify({ path: 'src/config.ts', mode: 'replace', strict: true }),
    content: [{
      type: 'diff',
      path: 'C:/work/src/config.ts',
      oldText: 'export const timeout = 1000;\nexport const retries = 1;\n',
      newText: 'export const timeout = 5000;\nexport const retries = 3;\nexport const backoff = true;\n',
      truncated: false,
      change: 'modify',
      oldPath: null,
      isBinary: false,
      partial: false,
    }],
    capabilities: [],
    turnId: 'turn-1',
    subagent: null,
    permission,
  };
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1',
      directory: 'C:/work',
      state: 'waiting_permission',
      pending: ['perm-1'],
      timeline: [userMessage('u1', '更新超时配置'), editTool] as any,
    })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  const dock = panel.locator('[data-acp-ask-dock="expanded"]');
  await expect(dock).toBeVisible();

  // Expanded Action Dock suppresses the duplicate flashing waiting status pill above it.
  await expect(panel.locator('[data-acp-status]')).toHaveCount(0);

  // Target path, parameter digest, and diff delta stats are immediately visible inside the docked card.
  const preview = dock.locator('[data-permission-preview]');
  await expect(preview).toBeVisible();
  await expect(preview).toContainText('src/config.ts:12');
  await expect(preview.locator('[data-permission-params]')).toContainText('mode=replace');
  await expect(preview.locator('[data-permission-diff-stats]')).toContainText('+3');
  await expect(preview.locator('[data-permission-diff-stats]')).toContainText('−2');

  // Expanding details shows the bounded diff snippet and formatted parameters without jumping to timeline.
  const toggle = preview.locator('[data-permission-preview-toggle]');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const details = preview.locator('[data-permission-preview-details]');
  await expect(details).toBeVisible();
  await expect(details).toContainText('export const backoff = true;');
  await expect(details).toContainText('"strict": true');

  // Minimizing the dock keeps the waiting state in the minimized dock pill without duplicating AcpRunStatus (R5).
  await dock.locator('[data-acp-ask-minimize]').click();
  await expect(panel.locator('[data-acp-ask-dock="minimized"]')).toBeVisible();
  await expect(panel.locator('[data-acp-status]')).toHaveCount(0);

  // A pending permission with only empty-valued JSON rawInput and no locations/diffs renders no blank preview box.
  const emptyTool = {
    kind: 'tool',
    id: 'tool:empty-perm',
    callId: 'empty-perm',
    title: '执行检查',
    toolKind: 'other',
    status: 'pending',
    locations: [],
    rawInput: JSON.stringify({ cwd: '' }),
    content: [],
    capabilities: [],
    turnId: 'turn-1',
    subagent: null,
    permission: { requestId: 'perm-empty', turnId: 'turn-1', options: [{ optionId: 'allow', name: '允许一次', kind: 'allow_once' }] },
  };
  await hostState(page, { state: 'waiting_permission', pending: ['perm-empty'], timeline: [userMessage('u1', '检查'), emptyTool], seq: 4 }, 'a1');
  const expandedDock = panel.locator('[data-acp-ask-dock="expanded"]');
  if (await panel.locator('[data-acp-ask-expand]').isVisible()) {
    await panel.locator('[data-acp-ask-expand]').click();
  }
  await expect(expandedDock).toBeVisible();
  await expect(expandedDock.locator('[data-permission-preview]')).toHaveCount(0);
});

test('ended resumable ACP conversation offers both resume and new conversation actions side by side (R9)', async ({ page }) => {
  const endedSnap = snapshot({
    id: 'acp-ended-local',
    directory: 'C:/work/app',
    state: 'closed',
    endReason: 'closed',
    nativeSessionId: 'native-local-1',
    agent: { ...snapshot({ id: 'defaults' }).agent, loadSession: true },
    timeline: [userMessage('u1', '上次任务'), agentMessage('m1', '已完成。')],
  });
  await installAcpMock(page, { interaction: 'acp', conversations: [endedSnap] });
  await openWorkbench(page);
  const ended = panelOf(page, endedSnap.id).locator('[data-acp-ended]');
  await expect(ended).toBeVisible();

  const resumeBtn = ended.locator('[data-acp-ended-resume]');
  const newBtn = ended.locator('[data-acp-ended-new]');
  await expect(resumeBtn).toBeVisible();
  await expect(resumeBtn).toHaveAttribute('data-variant', 'primary');
  await expect(resumeBtn).toContainText('继续会话');
  await expect(newBtn).toBeVisible();
  await expect(newBtn).toHaveAttribute('data-variant', 'secondary');
  await expect(newBtn).toContainText('新建对话');

  await newBtn.click();
  await expect.poll(async () => (await testState(page)).launches.at(-1)).toMatchObject({
    toolId: 'codex',
    interaction: 'acp',
    directory: 'C:/work/app',
    sessionId: null,
  });
});

test('ACP plain-text draft persists in localStorage across reloads and clears on send or enqueue (R9)', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({ id: 'a1', state: 'ready', timeline: [agentMessage('m1', '准备好了')] })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);

  const multilineDraft = '第一段待发送说明\n第二段补充细节';
  await input.fill(multilineDraft);
  await expect.poll(() => page.evaluate(() => {
    const raw = localStorage.getItem('cliora:acp-drafts');
    return raw ? JSON.parse(raw).a1 : null;
  })).toBe(multilineDraft);

  // Reloading restores the draft automatically for the same session id.
  await page.reload();
  await openWorkbench(page);
  const reloadedPanel = panelOf(page);
  const reloadedInput = inputOf(reloadedPanel);
  await expect(reloadedInput).toHaveValue(multilineDraft);

  // Sending clears the stored draft immediately so a subsequent reload starts empty.
  await reloadedInput.press('Enter');
  await expect(reloadedInput).toHaveValue('');
  await expect.poll(() => page.evaluate(() => {
    const raw = localStorage.getItem('cliora:acp-drafts');
    return raw ? JSON.parse(raw).a1 ?? null : null;
  })).toBeNull();

  await page.reload();
  await openWorkbench(page);
  await expect(inputOf(panelOf(page))).toHaveValue('');

  // While a turn is running, enqueueing a new draft also clears localStorage.
  await hostState(page, { state: 'running', seq: 10 }, 'a1');
  const queuedDraft = '下一轮排队提示词';
  await inputOf(panelOf(page)).fill(queuedDraft);
  await expect.poll(() => page.evaluate(() => {
    const raw = localStorage.getItem('cliora:acp-drafts');
    return raw ? JSON.parse(raw).a1 : null;
  })).toBe(queuedDraft);
  await panelOf(page).locator('[data-acp-enqueue]').click();
  await expect(inputOf(panelOf(page))).toHaveValue('');
  await expect.poll(() => page.evaluate(() => {
    const raw = localStorage.getItem('cliora:acp-drafts');
    return raw ? JSON.parse(raw).a1 ?? null : null;
  })).toBeNull();
});

test('critical-width streaming with live tok/s and changing context usage does not oscillate composer setting pills (R12)', async ({ page }) => {
  const choice = (value: string, name: string) => ({ value, name, description: null, group: null });
  const config = {
    modes: null,
    models: null,
    options: [
      { id: 'mode', name: '权限模式', description: null, category: 'mode', type: 'select' as const, currentValue: 'bypass', options: [choice('ask', '提问'), choice('bypass', 'Bypass permissions')] },
      { id: 'model', name: 'Model', description: null, category: 'model', type: 'select' as const, currentValue: 'opus', options: [choice('opus', 'Claude Opus 4.6'), choice('sonnet', 'Claude Sonnet')] },
      { id: 'effort', name: '思考强度', description: null, category: 'thought_level', type: 'select' as const, currentValue: 'high', options: [choice('low', '低'), choice('high', '高')] },
      { id: 'fast', name: 'Fast mode', description: null, category: null, type: 'select' as const, currentValue: 'off', options: [choice('off', 'Off'), choice('on', 'On')] },
    ],
  };
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1',
      state: 'running',
      commands: [{ name: 'review', description: '审查', hint: null }],
      config,
      timeline: [userMessage('u1', '持续输出测试')],
      plan: [{ content: '检查稳定性', priority: 'medium', status: 'in_progress' }],
      info: { title: null, updatedAt: null, usage: { used: 18400, size: 200000, cost: null } },
    })],
  });
  await page.setViewportSize({ width: 1480, height: 820 });
  await openWorkbench(page);
  const panel = panelOf(page);
  await expect(inputOf(panel)).toBeVisible();

  const resizeAndSettle = async (width: number) => {
    await page.setViewportSize({ width, height: 820 });
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(width);
    await panel.evaluate(async (node) => {
      const composer = node.querySelector<HTMLElement>('[data-acp-composer]');
      const raf = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      let prev = -1;
      for (let step = 0; step < 6; step += 1) {
        await raf();
        const current = composer?.clientWidth ?? 0;
        if (step >= 2 && current > 0 && current === prev) break;
        prev = current;
      }
    });
  };

  // Open docked Inspector so the composer sits in the real critical-width range.
  const inspectorToggle = page.locator('[data-tool="inspector"]');
  const inspector = panel.locator('[data-acp-inspector]');
  await expect(inspectorToggle).toBeVisible();
  if ((await inspectorToggle.getAttribute('aria-pressed')) !== 'true') {
    await inspectorToggle.click();
  }
  await expect(inspector).toBeVisible();
  await expect(inspector).toHaveAttribute('data-layout', 'docked');

  // Keep the binary search strictly above AcpConversation's docked-inspector breakpoint
  // (`bodyWidth >= 860`) so Inspector stays docked and inlineCount(width) is strictly monotonic.
  const settings = panel.locator('[data-acp-settings]');
  const inlineCount = () => settings.locator('[data-setting]').count();
  const minDockedViewport = await panel.evaluate((node) => {
    const bodyWidth = node.getBoundingClientRect().width;
    const chromeOverhead = Math.max(0, window.innerWidth - bodyWidth);
    return Math.ceil(chromeOverhead + 872);
  });
  let low = Math.max(1160, minDockedViewport);
  let high = 1480;
  await resizeAndSettle(high);
  await expect(inspector).toHaveAttribute('data-layout', 'docked');
  await expect.poll(inlineCount).toBeGreaterThanOrEqual(2);
  while (high - low > 4) {
    const mid = Math.floor((low + high) / 2);
    // Reset wide before each probe so fittedInlineBudget hysteresis does not skew the collapse threshold.
    await resizeAndSettle(1480);
    await resizeAndSettle(mid);
    if ((await inlineCount()) >= 2) high = mid;
    else low = mid;
  }
  // Land just inside the 2-pill side of the docked-Inspector critical boundary (where old +5px meta jump oscillated).
  const criticalWidth = high + 2;
  await resizeAndSettle(1480);
  await resizeAndSettle(criticalWidth);
  await expect(inspector).toBeVisible();
  await expect(inspector).toHaveAttribute('data-layout', 'docked');
  await expect(settings.locator('[data-setting]')).toHaveCount(2);

  // Verify context usage numbers use tabular-nums to prevent digit-width jitter.
  const usageFontNumeric = await panel.locator('[data-acp-telemetry] span').first().evaluate(
    (node) => getComputedStyle(node).fontVariantNumeric,
  );
  expect(usageFontNumeric).toContain('tabular-nums');

  // Install a MutationObserver tracking every inline-pill count or mode change during streaming.
  await panel.evaluate((node) => {
    const target = node.querySelector('[data-acp-settings]')!;
    const snapshotLayout = () => `${target.getAttribute('data-acp-settings')}:${target.querySelectorAll('[data-setting]').length}`;
    const changes: string[] = [snapshotLayout()];
    const observer = new MutationObserver(() => {
      const current = snapshotLayout();
      if (changes[changes.length - 1] !== current) changes.push(current);
    });
    observer.observe(target, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-acp-settings', 'data-setting'] });
    (window as any).__r12Observer = { observer, changes };
  });

  // Stream chunks and mutate context usage numbers repeatedly across streaming -> ready -> running cycles.
  await page.evaluate(async () => {
    const usages = [18400, 19800, 24100, 31900, 48700, 62300, 77900, 88200];
    let seq = 10;
    for (let index = 0; index < 16; index += 1) {
      (window as any).__acpEvent({
        sessionId: 'a1',
        seq: (seq += 1),
        kind: 'chunk',
        messageId: 'm-stream',
        role: 'agent',
        text: 'x'.repeat(40),
        truncated: false,
      });
      if (index % 2 === 0) {
        const used = usages[Math.floor(index / 2) % usages.length];
        (window as any).__acpEvent({
          sessionId: 'a1',
          seq: (seq += 1),
          kind: 'info',
          info: { title: null, updatedAt: null, usage: { used, size: 200000, cost: null } },
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
  });

  const telemetry = panel.locator('[data-acp-telemetry]');
  await expect(telemetry).toHaveAttribute('data-acp-telemetry', 'streaming');
  await expect(telemetry).toHaveAttribute('aria-valuenow', '88200');
  await expect(telemetry.locator('[data-acp-telemetry-sep]')).toHaveCount(1);
  await expect(telemetry.locator('[data-acp-telemetry-rate]')).toHaveCount(1);

  // Toggle idle -> running -> streaming again to confirm showLiveRate start/stop never shakes settings.
  await page.evaluate(() => (window as any).__acpSessionState('a1', {
    state: 'ready',
    info: { title: null, updatedAt: null, usage: { used: 88200, size: 200000, cost: null } },
    seq: 60,
  }));
  await expect(telemetry).toHaveAttribute('data-acp-telemetry', 'idle');
  await page.evaluate(async () => {
    (window as any).__acpSessionState('a1', {
      state: 'running',
      info: { title: null, updatedAt: null, usage: { used: 88200, size: 200000, cost: null } },
      seq: 61,
    });
    for (let index = 0; index < 14; index += 1) {
      (window as any).__acpEvent({
        sessionId: 'a1',
        seq: 62 + index,
        kind: 'chunk',
        messageId: 'm-stream-2',
        role: 'agent',
        text: 'y'.repeat(40),
        truncated: false,
      });
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
  });
  await expect(telemetry).toHaveAttribute('data-acp-telemetry', 'streaming');
  await page.waitForTimeout(160);

  const recordedChanges = await page.evaluate(() => {
    const tracker = (window as any).__r12Observer;
    tracker.observer.disconnect();
    return tracker.changes as string[];
  });
  // Layout stays rock-solid throughout streaming, rate compacting, and usage changes (zero oscillation).
  expect(recordedChanges).toEqual(['inline:2']);

  // Shrinking smoothly across the fold threshold collapses monotonically with zero horizontal overflow.
  for (const width of [criticalWidth - 24, 960, 720]) {
    await resizeAndSettle(width);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(1);
  }
});

test('SessionRail inline rename preserves external click focus on blur while restoring row focus on Enter (R4)', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({ id: 'a1', state: 'ready', timeline: [agentMessage('m1', '你好')] })],
  });
  await page.setViewportSize({ width: 1360, height: 820 });
  await openWorkbench(page);
  const panel = panelOf(page);
  const composerInput = inputOf(panel);
  await expect(composerInput).toBeVisible();

  const row = page.locator('[data-session-id="a1"]').first();
  await row.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '重命名会话', exact: true }).click();
  const renameInput = page.locator('[data-session-rename-input="a1"]');
  await expect(renameInput).toBeVisible();
  await renameInput.fill('失焦提交标题');

  // Clicking the ACP composer blurs the rename input: it commits the new name without stealing focus back.
  await composerInput.click();
  await expect(renameInput).toHaveCount(0);
  await expect(page.locator('[data-session-id="a1"]').first()).toContainText('失焦提交标题');
  // Wait two animation frames to prove no deferred rAF focus steal occurred.
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(composerInput).toBeFocused();

  // Confirming via Enter commits the name and returns keyboard focus to the rail row button.
  await page.locator('[data-session-id="a1"]').first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: '重命名会话', exact: true }).click();
  await expect(renameInput).toBeVisible();
  await renameInput.fill('回车确认标题');
  await renameInput.press('Enter');
  await expect(renameInput).toHaveCount(0);
  await expect(page.locator('[data-session-id="a1"]').first()).toContainText('回车确认标题');
  await expect(page.locator('[data-session-id="a1"]').first()).toBeFocused();
});

test('prompt_suggestions_update chips render only while idle and Ctrl/Cmd+Click sends plain text without sweeping tray attachments (R8)', async ({ page }) => {
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({ id: 'a1', state: 'ready', agent: imageAgent, timeline: [agentMessage('m1', '已完成。')] })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);
  await expect(panel.locator('[data-acp-suggestions]')).toHaveCount(0);

  // Push a live suggestions update event from the host.
  await page.evaluate(() => (window as any).__acpEvent({
    sessionId: 'a1',
    seq: 2,
    kind: 'suggestions',
    suggestions: [
      { label: '运行单测', prompt: '请运行全部单元测试并汇报结果' },
      { label: '生成变更摘要', prompt: '总结本轮改动要点' },
    ],
  }));
  const bar = panel.locator('[data-acp-suggestions]');
  await expect(bar).toBeVisible();
  await expect(bar.locator('[data-acp-suggestion-chip]')).toHaveCount(2);

  // Keep a draft + pasted image in the composer tray, then Ctrl/Cmd+Click a suggestion chip:
  // it sends ONLY the suggestion plain text without sweeping the pasted image or clearing the draft.
  await input.fill('未发送草稿');
  await pasteImages(input, ['tray.png']);
  await expect(panel.getByRole('img', { name: '图片 图片 1 · tray.png' })).toBeVisible();
  await bar.locator('[data-acp-suggestion-chip]').first().click({ modifiers: [mod] });
  await expect.poll(async () => (await testState(page)).prompts).toEqual([['a1', '请运行全部单元测试并汇报结果']]);
  expect((await testState(page)).attachments).toEqual([['a1', []]]);
  await expect(input).toHaveValue('未发送草稿 [图片 1] ');
  await expect(panel.getByRole('img', { name: '图片 图片 1 · tray.png' })).toBeVisible();

  // While a turn is running, suggestions hide automatically.
  await page.evaluate(() => (window as any).__acpSessionState('a1', { state: 'running', seq: 3 }));
  await expect(bar).toHaveCount(0);
});

test('composer action bar popovers (+ menu, inline picker, and overflow settings) stay anchored to their trigger buttons when the composer grows tall', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 860 });
  const config = {
    modes: null,
    models: null,
    options: [
      {
        id: 'mode', name: '模式', description: null, category: 'mode', type: 'select' as const, currentValue: 'bypass',
        options: [
          { value: 'ask', name: 'Ask', description: null, group: null },
          { value: 'bypass', name: 'Bypass permissions', description: null, group: null },
        ],
      },
      {
        id: 'model', name: '模型', description: null, category: 'model', type: 'select' as const, currentValue: 'opus-5-5',
        options: [
          { value: 'opus-5-5', name: 'Opus 5.5', description: null, group: null },
          { value: 'sonnet-4-5', name: 'Sonnet 4.5', description: null, group: null },
        ],
      },
      {
        id: 'effort', name: '思考深度', description: null, category: 'thought_level', type: 'select' as const, currentValue: 'high',
        options: [
          { value: 'low', name: 'Low', description: null, group: null },
          { value: 'high', name: 'High', description: null, group: null },
        ],
      },
      {
        id: 'fast', name: 'Fast mode', description: null, category: null, type: 'boolean' as const, currentValue: true,
        options: [],
      },
    ],
  };
  await installAcpMock(page, {
    interaction: 'acp',
    files: ['src/main.ts', 'README.md'],
    conversations: [snapshot({ id: 'a1', state: 'ready', agent: imageAgent, config })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);
  await expect(input).toBeVisible();

  // Grow the composer card tall with an image attachment and a multi-line draft.
  await pasteImages(input, ['shot.png']);
  await expect(panel.getByRole('img', { name: '图片 图片 1 · shot.png' })).toBeVisible();
  await input.fill('100057483\n第一行说明\n第二行说明\n\n帮看下这个页面\n第六行\n第七行\n[图片 1]');

  const cardBox = (await panel.locator('[data-acp-composer-card]').boundingBox())!;
  const addTrigger = panel.locator('[data-acp-add-context]');
  const addBox = (await addTrigger.boundingBox())!;
  // Precondition: the composer card is genuinely tall so the old cardTop bug would float >120px away.
  expect(addBox.y - cardBox.y).toBeGreaterThan(120);

  // 1) `+` context menu anchors right above the `+` button.
  await addTrigger.click();
  const contextMenu = panel.locator('[data-acp-context-menu]');
  await expect(contextMenu).toBeVisible();
  const menuBox = (await contextMenu.boundingBox())!;
  expect(addBox.y - (menuBox.y + menuBox.height)).toBeGreaterThanOrEqual(4);
  expect(addBox.y - (menuBox.y + menuBox.height)).toBeLessThanOrEqual(14);
  expect(menuBox.y).toBeGreaterThanOrEqual(0);
  await page.keyboard.press('Escape');
  await expect(contextMenu).toHaveCount(0);

  // 2) Inline setting listbox anchors right above its trigger pill.
  const modelTrigger = panel.locator('[data-setting="config:model"]');
  const modelBox = (await modelTrigger.boundingBox())!;
  await modelTrigger.click();
  const modelPicker = panel.locator('[data-acp-picker="config:model"]');
  await expect(modelPicker).toBeVisible();
  const pickerBox = (await modelPicker.boundingBox())!;
  expect(modelBox.y - (pickerBox.y + pickerBox.height)).toBeGreaterThanOrEqual(4);
  expect(modelBox.y - (pickerBox.y + pickerBox.height)).toBeLessThanOrEqual(14);
  expect(pickerBox.y).toBeGreaterThanOrEqual(0);
  await page.keyboard.press('Escape');
  await expect(modelPicker).toHaveCount(0);

  // 3) Overflow `...` settings popover anchors right above the overflow button.
  const moreTrigger = panel.locator('[data-acp-settings-more]');
  const moreBox = (await moreTrigger.boundingBox())!;
  await moreTrigger.click();
  const popover = panel.locator('[data-acp-settings-popover]');
  await expect(popover).toBeVisible();
  const popoverBox = (await popover.boundingBox())!;
  expect(moreBox.y - (popoverBox.y + popoverBox.height)).toBeGreaterThanOrEqual(4);
  expect(moreBox.y - (popoverBox.y + popoverBox.height)).toBeLessThanOrEqual(14);
  expect(popoverBox.y).toBeGreaterThanOrEqual(0);
  await page.keyboard.press('Escape');
  await expect(popover).toHaveCount(0);
});

test('queued and send-now prompts prepare local {{cliora-secret:...}} references with aliases and broker instructions, while endpoint sessions keep them untouched', async ({ page }) => {
  const secretA = 'bb6becee-97b9-4991-a38c-2a3e3a2a1d19';
  const secretB = '63ccb8cc-c5b9-4156-9837-f824931bac51';
  const tokenA = `{{cliora-secret:${secretA}}}`;
  const tokenB = `{{cliora-secret:${secretB}}}`;
  await installAcpMock(page, {
    interaction: 'acp',
    secretAccessOptions: {
      referenceAliases: { [secretA]: 'Archery 只读账号', [secretB]: 'Archery 只读密码' },
      installations: [{ id: 'ai-direct', label: 'AI 专用通道', kind: 'cli', targetId: null, revoked: false, directReadOnly: true }],
      directReads: [
        { installationId: 'ai-direct', secretId: secretA, alias: 'Archery 只读账号' },
        { installationId: 'ai-direct', secretId: secretB, alias: 'Archery 只读密码' },
      ],
    },
    conversations: [
      snapshot({ id: 'a1', state: 'running', timeline: [agentMessage('m1', '正在排查')] }),
      snapshot({
        id: 'e1',
        toolId: 'endpoint',
        state: 'running',
        projectId: null,
        transport: { kind: 'ws', target: 'endpoint', label: 'Remote Agent' },
        timeline: [agentMessage('em1', '远端运行中')],
      }),
    ],
  });
  await openWorkbench(page);
  const panel = panelOf(page, 'a1');
  const input = inputOf(panel);
  await expect(input).toBeVisible();

  // 1) `+ 加入队列` prepares secret references on a local running session.
  await input.fill(`查询数据库 ${tokenA} 与 ${tokenB}`);
  await panel.locator('[data-acp-enqueue]').click();
  await expect(panel.locator('[data-acp-queue-item]')).toHaveCount(1);
  const queuedItem = await page.evaluate(() => (window as any).__acpTest.conversations.find((c: any) => c.id === 'a1').queue.items[0]);
  expect(queuedItem.text).toContain('查询数据库 Archery 只读账号 与 Archery 只读密码');
  expect(queuedItem.text).not.toContain(tokenA);
  expect(queuedItem.text).not.toContain(tokenB);
  expect(queuedItem.text).toContain(`--secret ${secretA} --secret ${secretB}`);

  // 2) `↑ 立即发送` prepares secret references too before placing at queue head.
  await input.fill(`立即检查 ${tokenA}`);
  await panel.locator('[data-acp-send-now]').click();
  await expect(panel.locator('[data-acp-queue-item]')).toHaveCount(2);
  const immediateItem = await page.evaluate(() => (window as any).__acpTest.conversations.find((c: any) => c.id === 'a1').queue.items[0]);
  expect(immediateItem.immediate).toBe(true);
  expect(immediateItem.text).toContain('立即检查 Archery 只读账号');
  expect(immediateItem.text).not.toContain(tokenA);
  expect(immediateItem.text).toContain(`--secret ${secretA}`);

  // 3) Inline editing a queued entry with a newly pasted secret prepares it too.
  await panel.locator('[data-acp-queue-item]').first().locator('[data-acp-queue-edit]').click();
  const editor = panel.locator('[data-acp-queue-editor] textarea');
  await expect(editor).toBeVisible();
  await editor.fill(`改用 ${tokenB} 查询`);
  await panel.locator('[data-acp-queue-save]').click();
  await expect(panel.locator('[data-acp-queue-editor]')).toHaveCount(0);
  const editedItem = await page.evaluate(() => (window as any).__acpTest.conversations.find((c: any) => c.id === 'a1').queue.items[0]);
  expect(editedItem.text).toContain('改用 Archery 只读密码 查询');
  expect(editedItem.text).not.toContain(tokenB);
  expect(editedItem.text).toContain(`--secret ${secretB}`);

  // 4) Endpoint session never queries local secret_access_options and keeps tokens untouched.
  const queriesBeforeEndpoint = await page.evaluate(() => (window as any).__acpTest.secretAccessQueries.length);
  await page.locator('[role="tab"][data-session-id="e1"]').click();
  const epPanel = panelOf(page, 'e1');
  const epInput = epPanel.getByRole('combobox').or(epPanel.getByRole('textbox')).first();
  await expect(epInput).toBeVisible();
  await epInput.fill(`远端校验 ${tokenA}`);
  await epPanel.locator('[data-acp-enqueue]').click();
  await expect(epPanel.locator('[data-acp-queue-item]')).toHaveCount(1);
  const endpointItem = await page.evaluate(() => (window as any).__acpTest.conversations.find((c: any) => c.id === 'e1').queue.items[0]);
  expect(endpointItem.text).toBe(`远端校验 ${tokenA}`);
  expect(await page.evaluate(() => (window as any).__acpTest.secretAccessQueries.length)).toBe(queriesBeforeEndpoint);
});
