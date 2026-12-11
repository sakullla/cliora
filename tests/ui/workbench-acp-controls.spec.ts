import { type Locator, type Page } from '@playwright/test';
import { expect, freshPage, test } from './sharedPage';
import { agentMessage, installAcpMock, openPaneMenuItem, openWorkbench, snapshot, toolItem } from './acpMock';

/**
 * The conversation's controls after T8 (R19–R22): the app's own popup listbox for the
 * session settings, the `@` file list with its references, the prompt queue's order and
 * its remaining entries, a history read that can be cancelled or retried, the restoring
 * note that fades, and the one phase every surface words the same way. The selectors are
 * driven from the keyboard at both widths, in a long list with a filter and in the short
 * list a real agent usually declares. Everything runs on the synthetic host in
 * acpMock.ts: no CLI, no model, no network.
 */

const panelOf = (page: Page, id = 'a1') => page.locator(`[data-acp="true"][data-pane-session="${id}"]`);
const stageOf = (page: Page) => page.getByRole('region', { name: '当前会话' });
const inputOf = (panel: Locator) => panel.getByRole('combobox', { name: '给 Codex 的消息', exact: true })
  .or(panel.getByRole('textbox', { name: '给 Codex 的消息', exact: true }));
const testState = (page: Page) => page.evaluate(() => (window as any).__acpTest);
const userMessage = (id: string, text: string) => ({ kind: 'message' as const, id, role: 'user' as const, text, truncated: false, turnId: 'turn-0', subagent: null });
const textAgent = { protocolVersion: 1, agentInfo: null, promptCapabilities: { image: false, audio: false, embeddedContext: false }, sessionCapabilities: { list: false, resume: false, delete: false, close: false }, loadSession: false, authMethods: [] };

/** Twenty models over four suppliers: enough that the list carries a filter. */
const MODELS = [
  { value: 'opus-4-5', name: 'Claude Opus 4.5', description: '上一代旗舰', group: 'Anthropic' },
  { value: 'opus-5-5', name: 'Claude Opus 5.5', description: '当前旗舰', group: 'Anthropic' },
  { value: 'sonnet-4-5', name: 'Claude Sonnet 4.5', description: '速度与质量平衡', group: 'Anthropic' },
  { value: 'haiku-4', name: 'Claude Haiku 4', description: '最便宜', group: 'Anthropic' },
  { value: 'gpt-5', name: 'GPT-5', description: '通用', group: 'OpenAI' },
  { value: 'gpt-5-mini', name: 'GPT-5 mini', description: '便宜', group: 'OpenAI' },
  { value: 'gpt-5-codex', name: 'GPT-5 Codex', description: '写代码', group: 'OpenAI' },
  { value: 'gpt-4-1', name: 'GPT-4.1', description: '上一代', group: 'OpenAI' },
  { value: 'o3', name: 'o3', description: '推理', group: 'OpenAI' },
  { value: 'o4-mini', name: 'o4-mini', description: '快速推理', group: 'OpenAI' },
  { value: 'gemini-2-5-pro', name: 'Gemini 2.5 Pro', description: '长上下文', group: 'Google' },
  { value: 'gemini-2-5-flash', name: 'Gemini 2.5 Flash', description: '低延迟', group: 'Google' },
  { value: 'gemini-2-0-pro', name: 'Gemini 2.0 Pro', description: '稳定', group: 'Google' },
  { value: 'gemini-1-5-pro', name: 'Gemini 1.5 Pro', description: '旧版', group: 'Google' },
  { value: 'glm-4-6', name: 'GLM 4.6', description: '本地可用', group: 'Others' },
  { value: 'qwen-3', name: 'Qwen 3', description: '开源', group: 'Others' },
  { value: 'kimi-k2', name: 'Kimi K2', description: '长文', group: 'Others' },
  { value: 'deepseek-v3', name: 'DeepSeek V3', description: '便宜推理', group: 'Others' },
  { value: 'mistral-large', name: 'Mistral Large', description: '欧洲', group: 'Others' },
  { value: 'llama-4', name: 'Llama 4', description: '自托管', group: 'Others' },
];

const modelConfig = (currentValue = 'opus-5-5') => ({
  modes: null,
  models: null,
  options: [{ id: 'model', name: 'Model', description: null, category: 'model', type: 'select' as const, currentValue, options: MODELS }],
});

const FILES = ['src/main.ts', 'src/lib/native.ts', 'src/lib/other.ts', 'README.md', 'docs/guide.md'];

/** Three models: what an agent usually declares, and fewer than the eight the filter
 *  starts at, so the list has no field of its own to hold the keyboard. */
const SHORT_MODELS = [
  { value: 'fast', name: 'Fast', description: '最快', group: null },
  { value: 'balanced', name: 'Balanced', description: '默认', group: null },
  { value: 'deep', name: 'Deep', description: '最慢', group: null },
];

const shortConfig = (currentValue = 'balanced') => ({
  modes: null,
  models: null,
  options: [{ id: 'model', name: 'Model', description: null, category: 'model', type: 'select' as const, currentValue, options: SHORT_MODELS }],
});

/** A conversation whose only selector declares three options. */
async function openShortList(page: Page, size: { width: number; height: number }) {
  await page.setViewportSize(size);
  await installAcpMock(page, { interaction: 'acp', theme: 'light', conversations: [snapshot({ id: 'a1', config: shortConfig(), timeline: [agentMessage('m1', '有三个模型')] })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  await expect(panel.locator('[data-item-id="m1"]')).toBeVisible();
  return panel;
}

async function openModelList(page: Page, theme: 'light' | 'dark', currentValue = 'opus-5-5', size = { width: 1360, height: 820 }) {
  await page.setViewportSize(size);
  await installAcpMock(page, { interaction: 'acp', theme, conversations: [snapshot({ id: 'a1', config: modelConfig(currentValue), timeline: [agentMessage('m1', '有设置项')] })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  await expect(panel.locator('[data-item-id="m1"]')).toBeVisible();
  const trigger = panel.getByRole('button', { name: '模型', exact: true });
  await trigger.click();
  const picker = panel.locator('[data-acp-picker="config:model"]');
  await expect(picker).toBeVisible();
  return { panel, trigger, picker };
}

for (const theme of ['light', 'dark'] as const) {
  test(`the model list is the app's own popup in the ${theme} theme: filter, groups, current mark, keyboard, and a button that keeps the version`, async ({ page }) => {
    const { panel, trigger, picker } = await openModelList(page, theme);
    const list = panel.getByRole('listbox', { name: '模型', exact: true });

    // Never a system select: the popup, its head and its colours are the app's own.
    await expect(panel.locator('select')).toHaveCount(0);
    await expect(picker.locator('[data-acp-picker]')).toHaveCount(0);
    const paint = await picker.evaluate((node) => {
      const own = getComputedStyle(node);
      const option = getComputedStyle(node.querySelector('[role="option"]') as Element);
      return { background: own.backgroundColor, border: own.borderTopColor, text: option.color };
    });
    expect(paint.background).not.toBe('rgba(0, 0, 0, 0)');
    expect(paint.background).not.toBe(paint.text);
    if (theme === 'dark') expect(paint.background).not.toBe('rgb(255, 255, 255)');
    else expect(paint.background).not.toBe('rgb(0, 0, 0)');

    // Every option, grouped by the supplier the agent declared, the current one marked.
    await expect(list.getByRole('option')).toHaveCount(MODELS.length);
    expect(await picker.locator('p[role="presentation"]').evaluateAll((nodes) => nodes.map((node) => node.textContent)))
      .toEqual(['Anthropic', 'OpenAI', 'Google', 'Others']);
    const current = list.getByRole('option', { name: 'Claude Opus 5.5 当前旗舰', exact: true });
    await expect(current).toHaveAttribute('aria-selected', 'true');
    await expect(list.getByRole('option', { name: /^Claude Opus 4\.5/ })).toHaveAttribute('aria-selected', 'false');
    // The full name and the description are readable on hover, not cut away.
    await expect(current.locator('[title="Claude Opus 5.5"]')).toBeVisible();
    await expect(current.locator('[title="当前旗舰"]')).toBeVisible();

    // Typing filters at once, marks what matched, and says so when nothing does.
    const filter = picker.getByRole('combobox', { name: '筛选模型', exact: true });
    await expect(filter).toBeFocused();
    await filter.fill('son');
    await expect(list.getByRole('option')).toHaveCount(1);
    const sonnet = list.getByRole('option', { name: /^Claude Sonnet 4\.5/ });
    await expect(sonnet.locator('mark')).toHaveText('Son');
    await filter.fill('zzz');
    await expect(list.getByRole('option')).toHaveCount(0);
    await expect(picker.getByRole('status')).toHaveText('没有匹配的选项');
    await filter.fill('');
    await expect(list.getByRole('option')).toHaveCount(MODELS.length);

    // Keyboard: the active row starts on the current value, the arrows move it, Enter
    // chooses it, and the list closes on the value it chose.
    await expect(picker.locator('[data-active="true"]')).toContainText('Claude Opus 5.5');
    await page.keyboard.press('ArrowUp');
    await expect(picker.locator('[data-active="true"]')).toContainText('Claude Opus 4.5');
    await page.keyboard.press('Enter');
    await expect.poll(async () => (await testState(page)).configs).toEqual([['a1', 'model', 'opus-4-5']]);
    await expect(list).toHaveCount(0);
    // The keyboard comes back to the button the list belonged to, not to the page body.
    await expect(trigger).toBeFocused();
    await expect(trigger).toHaveAttribute('data-value', 'opus-4-5');
    // The button keeps the part that tells two versions apart, and the full name is a hover away.
    await expect(trigger.locator('span').first()).toHaveText('Opus 4.5');
    await expect(trigger).toHaveAttribute('title', /^模型：Claude Opus 4\.5/);

    // Escape closes without choosing and gives the keyboard back to the button.
    await trigger.focus();
    await page.keyboard.press('ArrowDown');
    await expect(list).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(list).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect((await testState(page)).configs).toHaveLength(1);
  });
}

test('in the filter field Home and End move the caret, never the highlighted option', async ({ page }) => {
  const { panel, picker } = await openModelList(page, 'light');
  const list = panel.getByRole('listbox', { name: '模型', exact: true });
  const filter = picker.getByRole('combobox', { name: '筛选模型', exact: true });

  // Four options match, and the active row is the current one: End must not jump to the
  // last of them, because in a text the key means the end of that text.
  await filter.fill('claude');
  await expect(list.getByRole('option')).toHaveCount(4);
  await expect(picker.locator('[data-active="true"]')).toContainText('Claude Opus 5.5');
  await filter.press('End');
  expect(await filter.evaluate((node) => (node as HTMLInputElement).selectionStart)).toBe(6);
  await expect(picker.locator('[data-active="true"]')).toContainText('Claude Opus 5.5');
  await filter.press('Home');
  expect(await filter.evaluate((node) => (node as HTMLInputElement).selectionStart)).toBe(0);
  await expect(picker.locator('[data-active="true"]')).toContainText('Claude Opus 5.5');
  await expect(filter).toHaveValue('claude');
  expect((await testState(page)).configs).toEqual([]);
});

test('in a filtered list the close button is one Shift+Tab from the filter field, and Enter there closes without choosing', async ({ page }) => {
  const { panel, trigger, picker } = await openModelList(page, 'light');
  const list = panel.getByRole('listbox', { name: '模型', exact: true });
  const filter = picker.getByRole('combobox', { name: '筛选模型', exact: true });
  const close = picker.getByRole('button', { name: '关闭列表', exact: true });

  await filter.fill('opus');
  await expect(list.getByRole('option')).toHaveCount(2);
  await expect(filter).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(close).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(list).toHaveCount(0);
  // A choice that was never made: no request, and the button still holds its value.
  expect((await testState(page)).configs).toEqual([]);
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute('data-value', 'opus-5-5');
});

test('while the filter composes, Enter belongs to the input method: the list stays, nothing is chosen, and the next Enter after the composition chooses once', async ({ page }) => {
  const { panel, trigger, picker } = await openModelList(page, 'light');
  const list = panel.getByRole('listbox', { name: '模型', exact: true });
  const filter = picker.getByRole('combobox', { name: '筛选模型', exact: true });

  // The highlighted row is one the composition must not choose: Opus 4.5, not the current 5.5.
  await filter.fill('opus');
  await expect(list.getByRole('option')).toHaveCount(2);
  await expect(picker.locator('[data-active="true"]')).toContainText('Claude Opus 5.5');
  await filter.press('ArrowDown');
  await expect(picker.locator('[data-active="true"]')).toContainText('Claude Opus 4.5');

  // Typing "opus" through an input method: the Enter that confirms the candidate is the
  // composition's, not the list's. The list stays open, the row stays highlighted, and
  // no request goes out for the value it would have chosen.
  await filter.evaluate((node) => node.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' })));
  await filter.fill('opus');
  await filter.evaluate((node) => node.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 229, bubbles: true, cancelable: true, isComposing: true })));
  await expect(list).toBeVisible();
  await expect(picker).toBeVisible();
  await expect(picker.locator('[data-active="true"]')).toContainText('Claude Opus 4.5');
  expect((await testState(page)).configs).toEqual([]);
  expect((await testState(page)).modes).toEqual([]);
  await expect(trigger).toHaveAttribute('data-value', 'opus-5-5');

  // The composition ends; the very next Enter is the list's and chooses exactly once.
  await filter.evaluate((node) => node.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: 'opus' })));
  await expect(filter).toBeFocused();
  await filter.press('Enter');
  await expect.poll(async () => (await testState(page)).configs).toEqual([['a1', 'model', 'opus-4-5']]);
  await expect(list).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute('data-value', 'opus-4-5');
  expect((await testState(page)).modes).toEqual([]);
});

test('a list with no room below opens upward at the window edge, inside the window and scrolling inside itself', async ({ page }) => {
  const { panel, trigger, picker } = await openModelList(page, 'light', 'opus-5-5', { width: 1360, height: 600 });
  const list = panel.getByRole('listbox', { name: '模型', exact: true });
  await expect(list).toBeVisible();
  const box = (await picker.boundingBox())!;
  const anchor = (await trigger.boundingBox())!;
  expect(await picker.getAttribute('data-placement')).toBe('above');
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(anchor.y + 1);
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(1360);
  // Twenty options do not fit in 520px: the list keeps its room and scrolls inside it.
  await expect(list).toHaveCSS('overflow-y', 'auto');
  const scrolls = await list.evaluate((node) => node.scrollHeight > node.clientHeight);
  expect(scrolls).toBe(true);
  // Scrolling down repeatedly inside the listbox must never grow the popup or drop its scrollbar.
  const initialHeight = Math.round(box.height);
  for (const offset of [40, 120, 220, 400]) {
    await list.evaluate((node, top) => {
      node.scrollTop = top;
      node.dispatchEvent(new Event('scroll'));
    }, offset);
  }
  const afterScroll = (await picker.boundingBox())!;
  expect(Math.round(afterScroll.height)).toBe(initialHeight);
  expect(await list.evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
});

test('hovering a clipped setting leaves the list scroll position alone', async ({ page }) => {
  const { picker } = await openModelList(page, 'light');
  const list = picker.getByRole('listbox');
  const scroll = await list.evaluate((node) => {
    node.scrollTop = node.scrollHeight - node.clientHeight - 20;
    return node.scrollTop;
  });
  const last = list.getByRole('option', { name: /Llama 4/ });
  const row = (await last.boundingBox())!;
  const bounds = (await list.boundingBox())!;
  expect(row.y).toBeLessThan(bounds.y + bounds.height);
  expect(row.y + row.height).toBeGreaterThan(bounds.y + bounds.height);
  await page.mouse.move(row.x + 20, (row.y + bounds.y + bounds.height) / 2);
  await expect(last).toHaveAttribute('data-active', 'true');
  expect(await list.evaluate((node) => node.scrollTop)).toBe(scroll);

  await page.keyboard.press('ArrowDown');
  await expect(list.getByRole('option').first()).toHaveAttribute('data-active', 'true');
  expect(await list.evaluate((node) => node.scrollTop)).toBeLessThan(scroll);
});

test('a three-option list with no filter is driven from the keyboard: focus enters it, arrows, Home and End move, a letter jumps, Enter chooses and Escape gives the button back', async ({ page }) => {
  const panel = await openShortList(page, { width: 1360, height: 820 });
  const trigger = panel.getByRole('button', { name: '模型', exact: true });
  const picker = panel.locator('[data-acp-picker="config:model"]');
  const list = panel.getByRole('listbox', { name: '模型', exact: true });

  await trigger.focus();
  await page.keyboard.press('ArrowDown');
  await expect(list).toBeVisible();
  // Fewer than eight options: no filter field. The keyboard is in the list itself, so
  // the arrows, Home and End, Enter and Escape reach it instead of the button.
  await expect(picker.getByRole('combobox')).toHaveCount(0);
  await expect(list).toBeFocused();
  // A list the keyboard opened is itself visibly focused.
  const ring = await list.evaluate((node) => { const style = getComputedStyle(node); return { style: style.outlineStyle, width: Number.parseFloat(style.outlineWidth) }; });
  expect(ring.style).toBe('solid');
  expect(ring.width).toBeGreaterThan(1);
  await expect(picker.getByRole('option')).toHaveCount(3);
  await expect(picker.locator('[data-active="true"]')).toContainText('Balanced');

  await page.keyboard.press('ArrowDown');
  await expect(picker.locator('[data-active="true"]')).toContainText('Deep');
  await page.keyboard.press('ArrowDown');
  await expect(picker.locator('[data-active="true"]')).toContainText('Fast');
  await page.keyboard.press('End');
  await expect(picker.locator('[data-active="true"]')).toContainText('Deep');
  await page.keyboard.press('Home');
  await expect(picker.locator('[data-active="true"]')).toContainText('Fast');
  // A first letter jumps to the next option that starts with it.
  await page.keyboard.press('d');
  await expect(picker.locator('[data-active="true"]')).toContainText('Deep');
  await page.keyboard.press('b');
  await expect(picker.locator('[data-active="true"]')).toContainText('Balanced');

  // Enter chooses the active option; the list closes and the keyboard is back on the button.
  await page.keyboard.press('ArrowDown');
  await expect(picker.locator('[data-active="true"]')).toContainText('Deep');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await testState(page)).configs).toEqual([['a1', 'model', 'deep']]);
  await expect(list).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute('data-value', 'deep');
  await expect(trigger.locator('span').first()).toHaveText('Deep');

  // Escape closes without choosing and gives the keyboard back.
  await page.keyboard.press('ArrowDown');
  await expect(list).toBeVisible();
  await expect(list).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
  await expect(trigger).toBeFocused();

  // A press outside closes it too, even though no menu was ever open in this width.
  await page.keyboard.press('ArrowDown');
  await expect(list).toBeVisible();
  await panel.locator('[data-item-id="m1"]').click();
  await expect(list).toHaveCount(0);
  expect((await testState(page)).configs).toHaveLength(1);
});

test('the list\'s own close button closes on Enter and on Space, and neither press changes the setting', async ({ page }) => {
  const panel = await openShortList(page, { width: 1360, height: 820 });
  const trigger = panel.getByRole('button', { name: '模型', exact: true });
  const picker = panel.locator('[data-acp-picker="config:model"]');
  const list = panel.getByRole('listbox', { name: '模型', exact: true });
  const close = picker.getByRole('button', { name: '关闭列表', exact: true });

  // The head's close button is one Shift+Tab from the list. Its Enter used to bubble to
  // the list's own key handler and choose the highlighted option, changing the session's
  // setting; the button's own press must close the list and send nothing.
  for (const press of ['Enter', 'Space'] as const) {
    await trigger.focus();
    await page.keyboard.press('ArrowDown');
    await expect(list).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(close).toBeFocused();
    await page.keyboard.press(press);
    await expect(list).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await expect(trigger).toHaveAttribute('data-value', 'balanced');
    await expect(trigger.locator('span').first()).toHaveText('Balanced');
    expect((await testState(page)).configs).toEqual([]);
  }
  // The list can still be chosen from where it belongs, and then only the one request goes out.
  await trigger.focus();
  await page.keyboard.press('ArrowDown');
  await expect(list).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await testState(page)).configs).toEqual([['a1', 'model', 'deep']]);
});

test('at 720px the list opened from the folded menu closes on the close button\'s Enter and Space without choosing', async ({ page }) => {
  const panel = await openShortList(page, { width: 720, height: 720 });
  const more = panel.getByRole('button', { name: '会话设置', exact: true });
  const picker = panel.locator('[data-acp-picker="config:model"]');
  const list = panel.getByRole('listbox', { name: '模型', exact: true });
  const close = picker.getByRole('button', { name: '关闭列表', exact: true });

  for (const press of ['Enter', 'Space'] as const) {
    await more.click();
    await expect(more).toHaveAttribute('aria-expanded', 'true');
    await panel.getByRole('button', { name: '模型', exact: true }).focus();
    await page.keyboard.press('ArrowDown');
    await expect(list).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(close).toBeFocused();
    await page.keyboard.press(press);
    await expect(list).toHaveCount(0);
    // The menu closed with the list; the keyboard goes back to the menu's own button.
    await expect(more).toBeFocused();
    await expect(more).toHaveAttribute('data-summary', 'Balanced');
    expect((await testState(page)).configs).toEqual([]);
  }
});

test('at 720px a short list opened from the 会话设置 menu takes the keyboard, and Escape returns it to the menu button', async ({ page }) => {
  const panel = await openShortList(page, { width: 720, height: 720 });
  const more = panel.getByRole('button', { name: '会话设置', exact: true });
  await expect(panel.locator('[data-acp-settings]')).toHaveAttribute('data-acp-settings', 'menu');
  await more.focus();
  await page.keyboard.press('Enter');
  await expect(more).toHaveAttribute('aria-expanded', 'true');

  const trigger = panel.getByRole('button', { name: '模型', exact: true });
  const picker = panel.locator('[data-acp-picker="config:model"]');
  const list = panel.getByRole('listbox', { name: '模型', exact: true });
  await trigger.focus();
  await page.keyboard.press('ArrowDown');
  await expect(picker).toBeVisible();
  // The menu closed with the list, but the keyboard went into the list, not to the page body.
  await expect(list).toBeFocused();
  await expect(picker.locator('[data-active="true"]')).toContainText('Balanced');
  // It stays inside the window even though the button it belongs to left with the menu.
  const box = (await picker.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(720);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(720);

  // A first letter jumps and Enter chooses; the keyboard lands on the menu's own button.
  await page.keyboard.press('f');
  await expect(picker.locator('[data-active="true"]')).toContainText('Fast');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await testState(page)).configs).toEqual([['a1', 'model', 'fast']]);
  await expect(list).toHaveCount(0);
  await expect(more).toBeFocused();
  await expect(more).toHaveAttribute('data-summary', 'Fast');

  // Opening it again and pressing Escape closes only the list, and the keyboard goes back
  // to the menu's button, not to the top of the page.
  await page.keyboard.press('Enter');
  await expect(more).toHaveAttribute('aria-expanded', 'true');
  await panel.getByRole('button', { name: '模型', exact: true }).focus();
  await page.keyboard.press('ArrowDown');
  await expect(list).toBeVisible();
  await expect(list).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
  await expect(more).toBeFocused();
  expect((await testState(page)).configs).toHaveLength(1);

  // A press elsewhere closes an open list as well.
  await page.keyboard.press('Enter');
  await panel.getByRole('button', { name: '模型', exact: true }).focus();
  await page.keyboard.press('ArrowDown');
  await expect(list).toBeVisible();
  await panel.locator('[data-item-id="m1"]').click();
  await expect(list).toHaveCount(0);
  await expect(more).not.toHaveAttribute('aria-expanded', 'true');
});

test('at 720px a refused change says why at once, outside the menu that already closed, and keeps the value it had', async ({ page }) => {
  const panel = await openShortList(page, { width: 720, height: 720 });
  const more = panel.getByRole('button', { name: '会话设置', exact: true });
  await more.click();
  await panel.getByRole('button', { name: '模型', exact: true }).click();
  const picker = panel.locator('[data-acp-picker="config:model"]');
  await expect(picker).toBeVisible();
  await page.evaluate(() => { (window as any).__acpTest.failSetting = 'agent 拒绝切换模型'; });

  await picker.getByRole('option', { name: /^Deep/ }).click();
  await expect.poll(async () => (await testState(page)).configs).toEqual([['a1', 'model', 'deep']]);
  // The menu closed with the button that opened the list; the reason is still read at
  // once, without visiting the menu again, and it is an alert for a screen reader.
  await expect(more).not.toHaveAttribute('aria-expanded', 'true');
  const alert = panel.locator('[data-acp-setting-error]');
  await expect(alert).toBeVisible();
  await expect(alert).toHaveRole('alert');
  await expect(alert).toHaveText('模型 没有切换，已恢复原值：agent 拒绝切换模型');
  const box = (await alert.boundingBox())!;
  expect(box.width).toBeGreaterThan(0);
  expect(box.height).toBeGreaterThan(0);
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(720);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(720);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
  // The value is the one it had, where the selectors fold into one menu.
  await expect(more).toHaveAttribute('data-summary', 'Balanced');

  // Opening the menu again shows the value it kept, not the one it tried.
  await more.click();
  await expect(panel.getByRole('button', { name: '模型', exact: true })).toHaveAttribute('data-value', 'balanced');
  await page.evaluate(() => { (window as any).__acpTest.failSetting = null; });
});

test('a change still on its way keeps the keyboard on the button the list gave it back to', async ({ page }) => {
  const panel = await openShortList(page, { width: 1360, height: 820 });
  const trigger = panel.getByRole('button', { name: '模型', exact: true });
  const list = panel.getByRole('listbox', { name: '模型', exact: true });

  await page.evaluate(() => { (window as any).__acpTest.holdSetting = true; });
  await trigger.focus();
  await page.keyboard.press('ArrowDown');
  await expect(list).toBeVisible();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await testState(page)).configs).toEqual([['a1', 'model', 'deep']]);
  // The answer is not back yet: the button says it is working and keeps the keyboard, so
  // the person is still on the control instead of at the top of the page.
  await expect(trigger).toHaveAttribute('aria-busy', 'true');
  await expect(trigger).toHaveAttribute('aria-disabled', 'true');
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute('data-value', 'deep');

  await page.evaluate(() => (window as any).__acpReleaseSetting());
  await expect(trigger).not.toHaveAttribute('aria-busy', 'true');
  await expect(trigger).not.toHaveAttribute('aria-disabled', 'true');
  await expect(trigger).toBeFocused();
});

test('a boolean setting keeps the keyboard while its change is on its way, refuses a second press, and is usable when the answer returns', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1',
      config: { modes: null, models: null, options: [{ id: 'notify', name: 'Notify', description: null, category: null, type: 'boolean' as const, currentValue: false, options: [] }] },
      timeline: [agentMessage('m1', '有一个开关')],
    })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  const toggle = panel.locator('[data-setting="config:notify"] input[role="switch"]');
  await expect(toggle).toBeVisible();
  await expect(toggle).not.toBeChecked();

  await page.evaluate(() => { (window as any).__acpTest.holdSetting = true; });
  await toggle.focus();
  await page.keyboard.press('Space');
  await expect.poll(async () => (await testState(page)).configs).toEqual([['a1', 'notify', true]]);
  // The answer is out: the switch says it is busy and stays under the keyboard, like the
  // selectors' trigger, instead of turning into a disabled box that drops the focus.
  await expect(toggle).toHaveAttribute('aria-busy', 'true');
  await expect(toggle).toHaveAttribute('aria-disabled', 'true');
  await expect(toggle).toBeFocused();
  await expect(toggle).toBeChecked();
  // A press that arrives meanwhile changes nothing and sends nothing.
  await page.keyboard.press('Space');
  await expect(toggle).toBeChecked();
  expect((await testState(page)).configs).toHaveLength(1);

  await page.evaluate(() => (window as any).__acpReleaseSetting());
  await expect(toggle).not.toHaveAttribute('aria-busy', 'true');
  await expect(toggle).not.toHaveAttribute('aria-disabled', 'true');
  await expect(toggle).toBeFocused();
  await page.keyboard.press('Space');
  await expect.poll(async () => (await testState(page)).configs).toEqual([['a1', 'notify', true], ['a1', 'notify', false]]);
});

test('@ lists files and folders as it is typed, marks the match, inserts a reference that can be taken back, and keeps the text on Escape', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  await installAcpMock(page, { interaction: 'acp', files: FILES, conversations: [snapshot({ id: 'a1', timeline: [agentMessage('m1', '可以引用文件')] })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);
  const menu = panel.locator('[data-acp-menu="files"]');

  await input.click();
  await expect(input).toHaveRole('combobox');
  await expect(input).toHaveAttribute('aria-expanded', 'false');
  await input.pressSequentially('看看 @');
  await expect(menu).toBeVisible();
  await expect(input).toHaveAttribute('aria-expanded', 'true');
  await expect(input).toHaveAttribute('aria-controls', await menu.getByRole('listbox').getAttribute('id') ?? '');
  await expect(menu.getByRole('option').first()).toBeVisible();
  await input.press('End');
  const lastOption = menu.getByRole('option').last();
  await expect(lastOption).toHaveAttribute('aria-selected', 'true');
  await expect(input).toHaveAttribute('aria-activedescendant', await lastOption.getAttribute('id') ?? '');
  await expect(input).toBeFocused();
  await input.press('Home');
  const firstOption = menu.getByRole('option').first();
  await expect(firstOption).toHaveAttribute('aria-selected', 'true');
  await expect(input).toHaveAttribute('aria-activedescendant', await firstOption.getAttribute('id') ?? '');
  // Folders first, so a tree is walked a segment at a time; then the top-level files.
  await expect(menu.getByRole('option').first()).toHaveAttribute('data-mention-kind', 'directory');
  await expect(menu.getByRole('option', { name: 'src/', exact: true })).toBeVisible();
  await expect(menu.getByRole('option', { name: 'docs/', exact: true })).toBeVisible();
  await expect(menu.getByRole('option', { name: 'README.md', exact: true })).toBeVisible();
  // A nested file is not listed before the reader opens its folder.
  await expect(menu.getByText('src/lib/native.ts', { exact: true })).toHaveCount(0);

  // Typing filters at once and marks the characters typed.
  await input.pressSequentially('nat');
  await expect(menu.getByRole('option')).toHaveCount(1);
  const native = menu.getByRole('option', { name: 'src/lib/native.ts', exact: true });
  await expect(native.locator('mark')).toHaveText('nat');
  await expect(native).toHaveAttribute('data-mention-kind', 'file');

  // Choosing a folder narrows the query instead of attaching anything.
  await input.fill('看看 @');
  await menu.getByRole('option', { name: 'src/', exact: true }).click();
  await expect(input).toHaveValue('看看 @src/');
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('option', { name: 'src/lib/', exact: true })).toHaveAttribute('data-mention-kind', 'directory');
  await menu.getByRole('option', { name: 'src/lib/', exact: true }).click();
  await expect(input).toHaveValue('看看 @src/lib/');
  await input.pressSequentially('native');
  await expect(menu.getByRole('option')).toHaveCount(1);
  await menu.getByRole('option', { name: 'src/lib/native.ts', exact: true }).click();
  await expect(input).toHaveValue('看看 @src/lib/native.ts ');
  await expect(menu).toHaveCount(0);
  // The chosen file is an attachment on the prompt, and the input says where it is.
  const tray = panel.locator('[data-attachment="file"]');
  await expect(tray).toHaveCount(1);
  await expect(tray).toContainText('src/lib/native.ts');

  // Bidirectional sync: removing the file attachment also cleans its `@path` from the
  // draft in one click instead of leaving a duplicate chip in the references strip.
  await panel.getByRole('button', { name: '移除附件 src/lib/native.ts', exact: true }).click();
  await expect(tray).toHaveCount(0);
  await expect(panel.locator('[data-acp-references] [data-reference]')).toHaveCount(0);
  await expect(input).toHaveValue('看看');

  // Re-attaching via the unified `+` context menu and erasing `@path` in text also detaches it.
  await panel.locator('[data-acp-add-context]').click();
  await panel.locator('[data-acp-context-menu] [data-acp-context-item="files"]').click();
  await expect(menu).toBeVisible();
  await input.pressSequentially('nat');
  await menu.getByRole('option', { name: /src\/lib\/native\.ts/ }).click();
  await expect(tray).toHaveCount(1);
  await expect(tray).toContainText('src/lib/native.ts');
  await input.fill('看看');
  await expect(tray).toHaveCount(0);

  // Escape closes the list and keeps every character typed; the keyboard inserts too.
  await input.fill('看看 @rea');
  await expect(menu.getByRole('option', { name: 'README.md', exact: true })).toBeVisible();
  await input.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(input).toHaveAttribute('aria-expanded', 'false');
  await expect(input).not.toHaveAttribute('aria-controls', /./);
  await expect(input).not.toHaveAttribute('aria-activedescendant', /./);
  await expect(input).toHaveValue('看看 @rea');
  await input.fill('看看 @README');
  await expect(menu.getByRole('option')).toHaveCount(1);
  await input.press('Enter');
  await expect(input).toHaveValue('看看 @README.md ');
  expect((await testState(page)).prompts).toEqual([]);
});

test('the @ list says what it is doing: reading, no match with the way forward, a too-large directory, and a failed read that can be retried', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  await installAcpMock(page, { interaction: 'acp', files: ['src/main.ts'], filesTruncated: true, conversations: [snapshot({ id: 'a1', timeline: [agentMessage('m1', '本地会话')] })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);
  const menu = panel.locator('[data-acp-menu="files"]');

  // While the read is on its way the list says it is reading, not that nothing matched.
  await page.evaluate(() => { (window as any).__acpTest.holdFiles = true; });
  await input.fill('@src');
  await expect(menu.getByRole('status')).toHaveText('正在查找文件…');
  await page.evaluate(() => (window as any).__acpReleaseFiles());
  await expect(menu.getByRole('option', { name: 'src/main.ts', exact: true })).toBeVisible();

  // No match: the row says so and says where to look next, without dropping the text.
  await input.fill('@srczzz');
  const empty = menu.locator('[data-acp-files-empty]');
  await expect(empty).toBeVisible();
  await expect(empty).toContainText('没有匹配的文件');
  await expect(empty).toContainText('换个更具体的名字');
  await expect(input).toHaveValue('@srczzz');

  // A read that fails names the reason and offers a retry that works.
  await page.evaluate(() => { (window as any).__acpTest.failFiles = '目录不可读'; });
  await input.fill('@src/main');
  await expect(menu.getByRole('alert')).toContainText('无法列出文件：目录不可读');
  await page.evaluate(() => { (window as any).__acpTest.failFiles = null; });
  await menu.getByRole('button', { name: '重试', exact: true }).click();
  await expect(menu.getByRole('option', { name: 'src/main.ts', exact: true })).toBeVisible();

  // A host that returned only part of a large directory says so instead of pretending.
  await input.fill('@src/zzz');
  await expect(menu.locator('[data-acp-files-empty]')).toContainText('文件较多，只列出部分结果');
});

test('the @ picker previews the active row in a fixed pane beside the list (below it when narrow), never over the list or the input, without native titles', async ({ page }) => {
  const longCommand = `node scripts/run-every-suite.mjs ${'--with-a-very-long-flag '.repeat(12)}`.trim();
  const output = Array.from({ length: 40 }, (_, index) => `line ${index + 1} ${'x'.repeat(index === 39 ? 260 : 20)}`).join('\n');
  await page.setViewportSize({ width: 1360, height: 820 });
  await installAcpMock(page, {
    interaction: 'acp',
    files: FILES,
    conversations: [snapshot({
      id: 'a1',
      terminals: [
        { terminalId: 't-short', command: 'npm test', cwd: 'C:/work', output: 'ok\n', truncated: false, exitStatus: { exitCode: 0, signal: null }, released: false },
        { terminalId: 't-long', command: longCommand, cwd: 'C:/work/deep/nested/directory', output, truncated: false, exitStatus: { exitCode: 1, signal: null }, released: false },
      ] as never,
      timeline: [agentMessage('m1', '可以引用终端')],
    })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);
  const menu = panel.locator('[data-acp-menu="files"]');
  const list = menu.getByRole('listbox');
  const preview = menu.locator('[data-acp-mention-preview]');
  const intersects = (a: { x: number; y: number; width: number; height: number }, b: { x: number; y: number; width: number; height: number }) =>
    a.x < b.x + b.width - 0.5 && b.x < a.x + a.width - 0.5 && a.y < b.y + b.height - 0.5 && b.y < a.y + a.height - 0.5;

  const check = async (layout: 'side' | 'below') => {
    await input.fill('@');
    await expect(menu).toBeVisible();
    // The category control is a segmented strip and the key hint is a footer row.
    await menu.getByRole('tab', { name: '终端', exact: true }).click();
    await expect(menu.getByRole('tab', { name: '终端', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(menu.locator('[data-acp-menu-keys]')).toHaveText('↑↓ 选择 · Enter 确认 · Esc 关闭');
    // Most recent terminal first: the long one is active and previewed in full.
    const options = menu.getByRole('option');
    await expect(options).toHaveCount(2);
    await expect(options.first()).toHaveAttribute('aria-selected', 'true');
    await expect(options.first()).toHaveAttribute('data-mention-path', 'terminal:t-long');
    expect(await menu.locator('[role="option"][title]').count()).toBe(0);
    await expect(preview.locator('[data-acp-mention-preview-title]')).toHaveText(longCommand);
    await expect(preview).toContainText('C:/work/deep/nested/directory');
    await expect(preview).toContainText('exit 1');
    const lines = preview.locator('[data-acp-mention-preview-lines]');
    await expect(lines).toContainText('line 40');
    await expect(lines).not.toContainText('line 34 ');
    await expect(lines).toContainText('line 35');

    const [listBox, previewBox, inputBox, menuBox] = await Promise.all([list.boundingBox(), preview.boundingBox(), input.boundingBox(), menu.boundingBox()]);
    expect(listBox && previewBox && inputBox && menuBox).toBeTruthy();
    expect(intersects(listBox!, previewBox!)).toBe(false);
    expect(intersects(previewBox!, inputBox!)).toBe(false);
    expect(intersects(menuBox!, inputBox!)).toBe(false);
    // Inside the popover, which stays inside the window.
    expect(previewBox!.x).toBeGreaterThanOrEqual(menuBox!.x - 0.5);
    expect(previewBox!.x + previewBox!.width).toBeLessThanOrEqual(menuBox!.x + menuBox!.width + 0.5);
    expect(menuBox!.y).toBeGreaterThanOrEqual(0);
    expect(menuBox!.x + menuBox!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
    if (layout === 'side') {
      expect(Math.round(previewBox!.width)).toBe(240);
      expect(previewBox!.x).toBeGreaterThanOrEqual(listBox!.x + listBox!.width - 0.5);
    } else {
      expect(previewBox!.height).toBeLessThanOrEqual(96.5);
      expect(previewBox!.y).toBeGreaterThanOrEqual(listBox!.y + listBox!.height - 0.5);
    }
    // The long content scrolls inside the pane rather than growing it.
    const scroll = await preview.evaluate((node) => ({ scrollHeight: node.scrollHeight, clientHeight: node.clientHeight, overflowY: getComputedStyle(node).overflowY }));
    expect(scroll.overflowY).toBe('auto');
    expect(scroll.scrollHeight).toBeGreaterThan(scroll.clientHeight);

    // Keyboard behaviour is unchanged: arrows move the active row and the preview follows,
    // Enter attaches, Escape closes and keeps the text.
    // The active option is described by the preview pane, so a screen reader reads the whole
    // command; only the active option carries the relation.
    const previewId = await preview.getAttribute('id');
    expect(previewId).toBeTruthy();
    await expect(options.first()).toHaveAttribute('aria-describedby', previewId!);
    await expect(options.nth(1)).not.toHaveAttribute('aria-describedby', /.+/);
    await expect(options.first()).toHaveAccessibleDescription(/node scripts\/run-every-suite\.mjs --with-a-very-long-flag/);
    await input.press('ArrowDown');
    await expect(options.nth(1)).toHaveAttribute('aria-selected', 'true');
    await expect(preview.locator('[data-acp-mention-preview-title]')).toHaveText('npm test');
    await expect(options.nth(1)).toHaveAttribute('aria-describedby', previewId!);
    await expect(options.first()).not.toHaveAttribute('aria-describedby', /.+/);
    await input.press('ArrowUp');
    await expect(preview.locator('[data-acp-mention-preview-title]')).toHaveText(longCommand);
    await input.press('Enter');
    await expect(menu).toHaveCount(0);
    await expect(panel.locator('[data-attachment="context"][data-context-kind="terminal"]')).toHaveCount(1);
    await panel.locator('[data-attachment="context"][data-context-kind="terminal"] button').last().click();
    await expect(panel.locator('[data-attachment="context"]')).toHaveCount(0);
    await input.fill('看 @np');
    await expect(menu).toBeVisible();
    await input.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(input).toHaveValue('看 @np');
    await input.fill('');
  };

  await check('side');
  // At the 720px window minimum the conversation column still gives the popover 560px.
  await page.setViewportSize({ width: 720, height: 720 });
  await check('side');
  // A narrower popover (a split pane's composer) puts the preview under the list.
  await page.addStyleTag({ content: '[data-acp-menu] { width: 460px !important; }' });
  await check('below');
});

test('a target that cannot read its directory says why instead of a local list, and the draft still goes out', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  await installAcpMock(page, {
    interaction: 'acp',
    files: ['src/main.ts'],
    conversations: [snapshot({
      id: 'a1',
      services: { kind: 'endpoint', fs: true, terminal: false, files: false, reason: 'endpointTransportNoTargetAccess' },
      timeline: [agentMessage('m1', '端点会话')],
    })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);
  // No file tool is offered for this target.
  await expect(panel.locator('[data-acp-attach-file]')).toHaveCount(0);
  await input.fill('@src');
  const notice = panel.locator('[data-acp-files-unavailable]');
  await expect(notice).toBeVisible();
  await expect(notice).toContainText('这个端点连接没有目标目录访问能力');
  await expect(notice).toContainText('仍可以把文件拖进对话');
  await expect(panel.locator('[data-acp-menu="files"]')).toHaveCount(0);
  // Nothing was read anywhere, and the message is still sendable.
  expect((await testState(page)).fileQueries).toEqual([]);
  await expect(input).toHaveValue('@src');
  await input.press('Enter');
  await expect.poll(async () => (await testState(page)).prompts).toEqual([['a1', '@src']]);
});

test('a prompt queued while the turn runs lands in one ordered list: edit, delete, move, send now, and only the rest follow the turn', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', timeline: [userMessage('u1', '开始'), agentMessage('m1', '正在做')], state: 'running' })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);
  const queue = panel.locator('[data-acp-queue]');
  const items = () => queue.locator('[data-acp-queue-item]');
  const texts = () => items().evaluateAll((nodes) => nodes.map((node) => node.querySelector('[title]')?.getAttribute('title')));

  // While the turn runs, the button and its hint both say the prompt waits for it.
  await input.fill('第一件');
  const enqueue = panel.locator('[data-acp-enqueue]');
  await expect(enqueue).toHaveAccessibleName('加入队列');
  await expect(enqueue).toHaveAttribute('title', /本轮结束后/);
  await input.press('Enter');
  await expect(queue.locator('[data-acp-queue-hint]')).toHaveText('本轮结束后按以下顺序发出');
  await expect(items()).toHaveCount(1);
  await expect(input).toHaveValue('');
  for (const text of ['第二件', '第三件']) {
    await input.fill(text);
    await input.press('Enter');
  }
  await expect.poll(texts).toEqual(['第一件', '第二件', '第三件']);

  // R5: each queue row keeps 3 clean actions (edit, send now, delete) without crowded move arrows.
  await expect(queue.getByRole('button', { name: '前移：第三件', exact: true })).toHaveCount(0);
  await expect(queue.getByRole('button', { name: '后移：第二件', exact: true })).toHaveCount(0);

  // Editing opens the entry in place: it keeps its place in the order, the input stays empty.
  await queue.getByRole('button', { name: '编辑：第一件', exact: true }).click();
  const editor = queue.getByRole('textbox', { name: '编辑排队的消息', exact: true });
  await expect(editor).toHaveValue('第一件');
  await expect(input).toHaveValue('');
  await editor.fill('第一件改过');
  await queue.getByRole('button', { name: '保存', exact: true }).click();
  await expect(editor).toHaveCount(0);
  await expect.poll(texts).toEqual(['第一件改过', '第二件', '第三件']);

  // Deleting removes exactly one entry.
  await queue.getByRole('button', { name: '删除：第一件改过', exact: true }).click();
  await expect(items()).toHaveCount(2);
  await expect.poll(texts).toEqual(['第二件', '第三件']);

  // Stop is the same size and the same kind of target as Send (R20).
  const stopBox = (await panel.getByRole('button', { name: '停止', exact: true }).boundingBox())!;

  // Send now marks one entry as next and stops the running turn.
  await queue.getByRole('button', { name: '立即发送：第三件', exact: true }).click();
  await expect.poll(async () => (await testState(page)).cancels).toEqual(['a1']);
  await expect.poll(texts).toEqual(['第三件', '第二件']);
  await expect(items().first()).toContainText('停止后发送');
  await expect(queue.getByRole('button', { name: '立即发送：第三件', exact: true })).toHaveCount(0);

  // The stopped turn ends: exactly the marked entry goes out, once.
  await page.evaluate((timeline) => (window as any).__acpSessionState('a1', {
    state: 'ready',
    lastTurnReason: 'cancelled',
    timeline,
    seq: 9,
  }), [userMessage('u1', '开始'), agentMessage('m1', '做了一半'), { kind: 'turn', id: 'turn-1-end', turnId: 'turn-1', reason: 'cancelled' }]);
  await expect.poll(async () => (await testState(page)).prompts).toEqual([['a1', '第三件']]);
  await expect.poll(texts).toEqual(['第二件']);

  // Send is the same size as the Stop that stood in its place.
  const sendBox = (await panel.getByRole('button', { name: '发送', exact: true }).boundingBox())!;
  expect(Math.abs(stopBox.height - sendBox.height)).toBeLessThanOrEqual(1);
  expect(Math.abs(stopBox.width - sendBox.width)).toBeLessThanOrEqual(2);

  // A turn that ended normally sends what is still queued, in the order shown, and
  // nothing a second time.
  await page.evaluate((timeline) => (window as any).__acpSessionState('a1', {
    state: 'ready',
    lastTurnReason: 'end_turn',
    timeline,
    seq: 10,
  }), [
    userMessage('u1', '开始'), agentMessage('m1', '做完了'),
    { kind: 'turn', id: 'turn-1-end', turnId: 'turn-1', reason: 'cancelled' },
    { kind: 'turn', id: 'turn-2-end', turnId: 'turn-2', reason: 'end_turn' },
  ]);
  await expect.poll(async () => (await testState(page)).prompts).toEqual([['a1', '第三件'], ['a1', '第二件']]);
  await expect(panel.locator('[data-acp-queue]')).toHaveCount(0);
  const prompts = (await testState(page)).prompts.map(([, text]: [string, string]) => text);
  expect(prompts.filter((text: string) => text === '第二件')).toHaveLength(1);
});

test('the history dialog shows list-shaped rows while it reads, names the agent and host, cancels a slow read and retries a failed one without touching the conversation', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  const agent = { ...textAgent, sessionCapabilities: { list: true, resume: true, delete: true, close: true } };
  await installAcpMock(page, {
    interaction: 'acp',
    nativeSessions: [[{ nativeId: 'n1', title: '上一次会话', updatedAt: null, cwd: '/srv/repo', current: false }]],
    conversations: [snapshot({ id: 'a1', agent, timeline: [agentMessage('m1', '可以打开历史')] })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);
  await expect(panel.locator('[data-item-id="m1"]')).toBeVisible();

  // Reading: rows shaped like the list that is coming, the agent and the host named, and
  // a cancel that gives up on the read.
  await page.evaluate(() => { (window as any).__acpTest.holdHistory = true; });
  await openPaneMenuItem(page, '历史会话…');
  const dialog = page.getByRole('dialog', { name: 'Codex 的历史会话' });
  await expect(dialog).toBeVisible();
  const reading = dialog.locator('[data-acp-history-reading]');
  await expect(reading).toContainText('正在读取 Codex 在本机的历史会话');
  await expect(dialog.locator('[data-acp-history-skeleton] li')).toHaveCount(3);
  await reading.getByRole('button', { name: '取消读取', exact: true }).click();
  await expect(dialog.locator('[data-acp-history-reading]')).toHaveCount(0);
  await expect(dialog.locator('[data-acp-history-cancelled]')).toContainText('已取消读取');
  // The late answer is ignored, and the conversation behind the dialog is untouched.
  await page.evaluate(() => (window as any).__acpReleaseHistory());
  await expect(dialog.locator('[data-native-id]')).toHaveCount(0);
  expect((await testState(page)).prompts).toEqual([]);
  expect((await testState(page)).cancels).toEqual([]);
  await expect(panel.locator('[data-acp-state]')).toHaveAttribute('data-acp-state', 'ready');

  // Retry reads again and lists the answer.
  await dialog.getByRole('button', { name: '重试', exact: true }).click();
  await expect(dialog.locator('[data-native-id="n1"]')).toContainText('上一次会话');
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(dialog).toHaveCount(0);

  // A failed read says why and can be retried there too.
  await page.evaluate(() => { (window as any).__acpTest.holdHistory = true; });
  await openPaneMenuItem(page, '历史会话…');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-acp-history-reading]')).toBeVisible();
  await page.evaluate(() => (window as any).__acpReleaseHistory('agent 不支持列出会话'));
  await expect(dialog.getByRole('alert')).toContainText('读取失败：agent 不支持列出会话');
  await dialog.getByRole('button', { name: '重试', exact: true }).click();
  await expect(dialog.locator('[data-native-id="n1"]')).toBeVisible();

  // Closing mid-read cancels it and leaves the conversation usable. A loaded list is
  // read again with 刷新列表.
  await page.evaluate(() => { (window as any).__acpTest.holdHistory = true; });
  await dialog.getByRole('button', { name: '刷新列表', exact: true }).click();
  await expect(dialog.locator('[data-acp-history-reading]')).toBeVisible();
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await input.fill('继续');
  await input.press('Enter');
  await expect.poll(async () => (await testState(page)).prompts).toEqual([['a1', '继续']]);
});

test('the restoring note fades once the conversation moves on, and can be dismissed at once', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', resume: 'loaded', timeline: [agentMessage('m1', '接着上次')] })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const note = panel.locator('[data-resume="loaded"]');
  await expect(note).toContainText('已恢复上次的原生会话');
  // It reads with the conversation, above the input card rather than inside it.
  const noteBox = (await note.boundingBox())!;
  const cardBox = (await panel.locator('[data-acp-composer-card]').boundingBox())!;
  expect(noteBox.y + noteBox.height).toBeLessThanOrEqual(cardBox.y + 1);

  // New activity fades it out, so the note is not a permanent line.
  await page.evaluate((timeline) => (window as any).__acpSessionState('a1', {
    state: 'running',
    timeline,
    seq: 2,
  }), [agentMessage('m1', '接着上次'), agentMessage('m2', '继续做')]);
  await expect(note).toHaveCount(0, { timeout: 3000 });

  // A later restore note shows again, and can be dismissed at once.
  await page.evaluate(() => (window as any).__acpSessionState('a1', { resume: 'resumed', state: 'ready', seq: 3 }));
  const again = panel.locator('[data-resume="resumed"]');
  await expect(again).toContainText('已续接上次的原生会话');
  await again.getByRole('button', { name: '关闭提示', exact: true }).click();
  await expect(again).toHaveCount(0);
});

test('the phase is one word everywhere: output, waiting for an answer, waiting for approval, idle and disconnected', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'running', timeline: [userMessage('u1', '开始'), agentMessage('m1', '做点什么')] })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const status = panel.locator('[data-acp-status]');
  const primary = panel.locator('[data-acp-primary]');
  const state = () => panel.locator('[data-acp-state]').getAttribute('data-acp-state');
  // The slimmed stage icon tooltip and composer status line share one consistent phase wording (R1/R4).
  const stageIcon = stageOf(page).locator('[data-stage-icon]');

  // Running: the line says what it waits for; the button stops.
  await expect(status).toHaveAttribute('data-acp-status', 'output');
  await expect(status).toContainText('正在输出');
  await expect(status).toContainText('等待 Codex 回复');
  await expect(primary).toHaveAttribute('data-phase', 'output');
  await expect(panel.getByRole('button', { name: '停止', exact: true })).toBeVisible();
  await expect(stageIcon).toHaveAttribute('title', /正在输出/);
  expect(await state()).toBe('running');

  // A form is a question, not an approval.
  // Both expanded and minimized Action Dock own the waiting state without duplicating AcpRunStatus (R5).
  const form = { kind: 'elicitation', id: 'el1', message: '怎么继续？', requestedSchema: { type: 'object', properties: { note: { type: 'string', title: '备注' } } }, toolCallId: null, decision: 'pending', requestId: 'req-2', turnId: 'turn-1', subagent: null };
  await page.evaluate((timeline) => (window as any).__acpSessionState('a1', { state: 'waiting_permission', pending: ['req-2'], timeline, seq: 6 }), [userMessage('u1', '开始'), form]);
  await expect(panel.locator('[data-acp-ask-dock="expanded"]')).toBeVisible();
  await expect(status).toHaveCount(0);
  await panel.locator('[data-acp-ask-minimize]').click();
  await expect(panel.locator('[data-acp-ask-dock="minimized"]')).toBeVisible();
  await expect(status).toHaveCount(0);
  await expect(primary).toHaveAttribute('data-phase', 'waiting_answer');
  await expect(panel.getByRole('button', { name: '停止', exact: true })).toBeVisible();
  await expect(stageIcon).toHaveAttribute('title', /等待回答/);

  // A card that authorizes something is an approval.
  const card = toolItem('c1', { title: '写入 a.ts', permission: { requestId: 'req-1', options: [{ optionId: 'once', name: '允许一次', kind: 'allow_once' }] } });
  await page.evaluate((timeline) => (window as any).__acpSessionState('a1', { state: 'waiting_permission', pending: ['req-1'], timeline, seq: 7 }), [userMessage('u1', '开始'), card]);
  await expect(panel.locator('[data-acp-ask-dock="minimized"]')).toBeVisible();
  await expect(status).toHaveCount(0);
  await expect(primary).toHaveAttribute('data-phase', 'waiting_permission');
  await expect(panel.getByRole('button', { name: '停止', exact: true })).toBeVisible();
  await expect(stageIcon).toHaveAttribute('title', /等待批准/);

  // Idle: the line has nothing to add, and the button sends.
  await page.evaluate((timeline) => (window as any).__acpSessionState('a1', {
    state: 'ready', pending: [], lastTurnReason: 'end_turn', seq: 8,
    timeline,
  }), [userMessage('u1', '开始'), agentMessage('m1', '做完了'), { kind: 'turn', id: 'turn-1-end', turnId: 'turn-1', reason: 'end_turn' }]);
  await expect(status).toHaveCount(0);
  await expect(primary).toHaveAttribute('data-phase', 'idle');
  await expect(panel.getByRole('button', { name: '发送', exact: true })).toBeVisible();
  await expect(stageIcon).toHaveAttribute('title', /等待输入/);

  // Disconnected: the ended panel owns the state, and there is no button to press.
  await page.evaluate(() => (window as any).__acpSessionState('a1', { state: 'closed', endReason: 'exited', seq: 9 }));
  await expect(panel.locator('[data-acp-ended]')).toBeVisible();
  await expect(status).toHaveCount(0);
  await expect(primary).toHaveCount(0);
  await expect(stageIcon).toHaveAttribute('title', /已结束/);
  expect(await state()).toBe('closed');
});

test('a wait that lasts says how long it has waited, and stops saying so once output arrives', freshPage('page.clock'), async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', timeline: [userMessage('u1', '开始')] })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  await expect(inputOf(panel)).toBeVisible();
  // The clock starts before the wait does, so the figure is the wait's own.
  await page.clock.install();
  await page.evaluate(() => (window as any).__acpSessionState('a1', { state: 'running', seq: 3 }));
  const status = panel.locator('[data-acp-status]');
  await expect(status).toContainText('等待 Codex 回复');
  // A short pause is not worth a figure.
  await page.clock.runFor(5_000);
  await expect(panel.locator('[data-acp-waited]')).toHaveCount(0);
  // Past ten seconds the line counts, in seconds and then in minutes.
  await page.clock.runFor(6_000);
  await expect(panel.locator('[data-acp-waited]')).toHaveText('已等待 11 秒');
  await page.clock.runFor(50_000);
  await expect(panel.locator('[data-acp-waited]')).toHaveText('已等待 1 分 1 秒');
  // Output arriving starts the count over.
  await page.evaluate((item) => (window as any).__acpEvent({ sessionId: 'a1', seq: 4, kind: 'item', item }), agentMessage('m1', '继续'));
  await expect(panel.locator('[data-acp-waited]')).toHaveCount(0);
});

test('a reply stops looking like it is typing once it goes quiet or its turn settles', freshPage('page.clock'), async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'running', timeline: [userMessage('u1', '开始')] })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  await expect(inputOf(panel)).toBeVisible();
  await page.clock.install();
  const chunk = (seq: number, text: string) => page.evaluate((event) => (window as any).__acpEvent(event), { sessionId: 'a1', seq, kind: 'chunk', messageId: 'm1', role: 'agent', text, truncated: false, turnId: 'turn-1', subagent: null });
  await chunk(3, '正在并行取证');
  const cursor = panel.getByRole('img', { name: '正在输出' });
  await expect(cursor).toBeVisible();
  // Ten quiet seconds: the reply no longer types, the line says what the turn waits for.
  await page.clock.runFor(11_000);
  await expect(cursor).toHaveCount(0);
  await expect(panel.locator('[data-acp-activity]')).toHaveCount(0);
  await expect(panel.locator('[data-acp-status]')).toContainText('等待 Codex 回复');
  // A new chunk types again.
  await chunk(4, '，继续');
  await expect(cursor).toBeVisible();
  // The host settles the turn with a status event alone: the indicator goes for good.
  await page.evaluate(() => (window as any).__acpEvent({
    sessionId: 'a1', seq: 5, kind: 'status',
    status: { state: 'ready', foreground: { state: 'unknown', stopReason: null, insertion: { state: 'none', messageId: null, idempotencyKey: null } }, background: { known: false, items: [] }, pending: [], lastTurnReason: 'end_turn', endReason: '' },
  }));
  await expect(cursor).toHaveCount(0);
  await expect(panel.locator('[data-acp-status]')).toHaveCount(0);
});

test('every new control is reachable by keyboard at 720px, keeps a visible focus ring, and honours reduced motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 720, height: 720 });
  await installAcpMock(page, { interaction: 'acp', files: FILES, conversations: [snapshot({ id: 'a1', config: modelConfig('opus-4-5'), state: 'running', timeline: [userMessage('u1', '开始'), agentMessage('m1', '在做')] })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  await expect(panel.locator('[data-item-id="m1"]')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);

  // The selectors fold into one named menu; its rows open the same list, and Escape
  // gives the keyboard back to the menu's own button.
  await expect(panel.locator('[data-acp-settings]')).toHaveAttribute('data-acp-settings', 'menu');
  const more = panel.getByRole('button', { name: '会话设置', exact: true });
  await more.focus();
  await page.keyboard.press('Enter');
  await expect(more).toHaveAttribute('aria-expanded', 'true');
  const trigger = panel.getByRole('button', { name: '模型', exact: true });
  await trigger.focus();
  const ring = await trigger.evaluate((node) => { const style = getComputedStyle(node); return { style: style.outlineStyle, width: Number.parseFloat(style.outlineWidth) }; });
  expect(ring.style).not.toBe('none');
  expect(ring.width).toBeGreaterThan(0);
  await page.keyboard.press('ArrowDown');
  const list = panel.getByRole('listbox', { name: '模型', exact: true });
  await expect(list).toBeVisible();
  const box = (await panel.locator('[data-acp-picker="config:model"]').boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(720);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(720);
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
  await expect(more).toBeFocused();

  // The queue's own buttons are named (R5: edit, delete, send now).
  const input = inputOf(panel);
  await input.fill('排队一条');
  await input.press('Enter');
  const queue = panel.locator('[data-acp-queue]');
  await expect(queue.getByRole('button', { name: '编辑：排队一条', exact: true })).toBeVisible();
  await expect(queue.getByRole('button', { name: '删除：排队一条', exact: true })).toBeVisible();
  await expect(queue.getByRole('button', { name: '立即发送：排队一条', exact: true })).toBeVisible();

  // Reduced motion: the waiting pulse holds still.
  const animation = await panel.locator('[data-acp-status] span').first().evaluate((node) => getComputedStyle(node).animationName);
  expect(animation).toBe('none');
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
});

test('an open setting list rises above the timeline edge, and a long running command keeps the status on one line beside its pulse', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 760 });
  const command = 'cd C:/Users/12976/project/cliora; CLIORA_CAPTURE_OUT=/tmp/acp-before; node scripts/capture-workbench.mjs --theme light --size 1360 --only workbench-acp-conversation*';
  const steps = Array.from({ length: 10 }, (_, index) => toolItem('c' + index, {
    title: index === 9 ? command : 'node --test tests/native/style-tokens.test.mjs --module ' + index,
    toolKind: 'execute', status: index === 9 ? 'in_progress' : 'completed', turnId: 'turn-0',
  }));
  const thinking = ['low', 'medium', 'high', 'xhigh', 'max'].map((value) => ({ value, name: 'Thinking: ' + value, description: null, group: null }));
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({
    id: 'a1', state: 'running',
    config: { modes: null, models: null, options: [{ id: 'think', name: 'Thinking', description: null, category: null, type: 'select', currentValue: 'high', options: thinking }] },
    timeline: [userMessage('u1', '跑一遍截图'), ...steps] as never,
  })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const status = panel.locator('[data-acp-status]');
  await expect(status.locator('[data-acp-activity]')).toContainText('cd C:/Users/12976/project/cliora');
  // The long command shrinks to an ellipsis beside the pulse instead of dropping below it.
  const line = await status.evaluate((node) => {
    const pulse = node.firstElementChild!.getBoundingClientRect();
    const label = node.querySelector('[data-acp-activity]')!;
    const box = label.getBoundingClientRect();
    return { sameLine: Math.abs((pulse.top + pulse.bottom) / 2 - (box.top + box.bottom) / 2) <= 4, clipped: label.scrollWidth > label.clientWidth };
  });
  expect(line).toEqual({ sameLine: true, clipped: true });

  // The list opens upward over the end of the timeline; the timeline's edge fade and its
  // "back to latest" bar stack below the input that holds the list.
  await panel.locator('[data-setting="config:think"]').click();
  await expect(page.getByRole('listbox', { name: 'Thinking', exact: true })).toBeVisible();
  const layers = await panel.evaluate((node) => {
    const log = node.querySelector('[role="log"]')!;
    return {
      composer: Number(getComputedStyle(node.querySelector('[data-acp-composer]')!).zIndex),
      fade: Number(getComputedStyle(log.parentElement!, '::after').zIndex),
    };
  });
  expect(layers.composer).toBeGreaterThan(Math.max(layers.fade, 3));
});

test('UX refinements: picker filter clears cleanly without double composer ring, active @mention waits to chip, running draft shows queue keys, and long history filters', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  const historyRows = Array.from({ length: 6 }, (_, index) => ({
    nativeId: `nat-${index}`,
    title: index === 0 ? '当前样式收口' : index === 3 ? '修复远程 SSH 连接' : `历史对话 ${index}`,
    updatedAt: `2026-11-2${index}T10:00:00Z`,
    cwd: index === 3 ? '/srv/remote-app' : '/repo/cliora',
    current: index === 0,
  }));
  await installAcpMock(page, {
    interaction: 'acp',
    files: ['src/lib/native.ts', 'README.md'],
    nativeSessions: [historyRows],
    conversations: [snapshot({
      id: 'a1',
      state: 'ready',
      agent: { ...textAgent, sessionCapabilities: { list: true, resume: true, delete: false, close: false } },
      config: {
        modes: null,
        models: null,
        options: [{ id: 'model', name: 'Model', description: null, category: 'model', type: 'select', currentValue: 'opus-5-5', options: MODELS }],
      },
      timeline: [agentMessage('m1', '就绪')],
    })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);

  // 1) Active @mention fragment does not create a premature reference chip while the picker is open;
  // dismissing the picker with Escape turns the typed @token into a removable reference chip.
  await input.fill('看看 @src/li');
  await expect(panel.locator('[data-acp-menu="files"]')).toBeVisible();
  await expect(panel.locator('[data-acp-references]')).toHaveCount(0);
  await input.press('Escape');
  await expect(panel.locator('[data-acp-menu="files"]')).toHaveCount(0);
  await expect(panel.locator('[data-acp-references] [data-reference="src/li"]')).toHaveCount(1);
  await input.fill('');

  // 2) Setting picker filter clears with its own button and keeps focus inside the filter field.
  await panel.locator('[data-setting="config:model"]').click();
  const picker = panel.locator('[data-acp-picker="config:model"]');
  const filter = picker.getByRole('combobox', { name: '筛选模型', exact: true });
  await expect(filter).toBeFocused();
  await filter.fill('sonnet');
  await expect(picker.getByRole('option')).toHaveCount(1);
  const clear = picker.locator('[data-acp-picker-clear]');
  await expect(clear).toBeVisible();
  await clear.click();
  await expect(filter).toHaveValue('');
  await expect(filter).toBeFocused();
  await expect(picker.getByRole('option')).toHaveCount(MODELS.length);
  await page.keyboard.press('Escape');

  // 3) History dialog offers a quick filter when 5+ sessions are listed.
  await openPaneMenuItem(page, '历史会话…');
  const dialog = page.getByRole('dialog', { name: 'Codex 的历史会话', exact: true });
  const historyFilter = dialog.locator('[data-acp-history-filter] input');
  await expect(historyFilter).toBeVisible();
  await expect(dialog.locator('[data-native-id]')).toHaveCount(6);
  await historyFilter.fill('SSH');
  await expect(dialog.locator('[data-native-id]')).toHaveCount(1);
  await expect(dialog.locator('[data-native-id="nat-3"]')).toBeVisible();
  await historyFilter.fill('不存在的会话');
  await expect(dialog.locator('[data-acp-history-filter-empty]')).toBeVisible();
  await dialog.locator('[data-acp-history-filter-clear]').click();
  await expect(dialog.locator('[data-native-id]')).toHaveCount(6);
  await page.keyboard.press('Escape');

  // 4) While a turn runs and a draft is typed, the queue shortcut hint appears beside the primary buttons.
  await page.evaluate(() => (window as any).__acpSessionState('a1', { state: 'running', seq: 2 }));
  await input.fill('下一条跟进');
  await expect(panel.locator('[data-acp-key-hint="queue"]')).toBeVisible();
});

test('custom ACP options inside More settings render direct switches and inline choices inside the viewport without bottom clipping', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 640 });
  const opt = (value: string, name: string, description: string | null = null) => ({ value, name, description, group: null });
  await installAcpMock(page, {
    interaction: 'acp',
    theme: 'dark',
    conversations: [snapshot({
      id: 'a1',
      config: {
        modes: null,
        models: null,
        options: [
          { id: 'mode', name: 'Mode', description: null, category: 'mode', type: 'select', currentValue: 'full', options: [opt('ask', 'Ask'), opt('full', 'Full access')] },
          { id: 'model', name: 'Model', description: null, category: 'model', type: 'select', currentValue: 'astra', options: [opt('astra', '6.2 Astra'), opt('mini', '6.2 Mini')] },
          { id: 'effort', name: 'Thought', description: null, category: 'thought_level', type: 'select', currentValue: 'high', options: [opt('low', 'Low'), opt('high', 'High')] },
          { id: 'fast_mode', name: 'Fast mode', description: 'Prefer lower latency turns', category: null, type: 'select', currentValue: 'off', options: [opt('off', 'Off'), opt('on', 'On')] },
          { id: 'collab', name: 'Collaboration mode', description: null, category: null, type: 'select', currentValue: 'default', options: [
            opt('default', 'Default', 'Apply edits directly in this session'),
            opt('plan', 'Plan', 'Propose a step-by-step plan before editing'),
          ] },
          { id: 'tone', name: 'Tone', description: null, category: null, type: 'select', currentValue: 'balanced', options: [
            opt('concise', 'Concise'),
            opt('balanced', 'Balanced'),
            opt('detailed', 'Detailed'),
          ] },
          { id: 'preset', name: 'Preset', description: null, category: null, type: 'select', currentValue: 'p1', options: [
            opt('p1', 'Preset 1', 'First preset'),
            opt('p2', 'Preset 2', 'Second preset'),
            opt('p3', 'Preset 3', 'Third preset'),
            opt('p4', 'Preset 4', 'Fourth preset'),
            opt('p5', 'Preset 5', 'Fifth preset'),
          ] },
        ],
      },
      timeline: [agentMessage('m1', '有自定义 ACP 配置项')],
    })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  const more = panel.locator('[data-acp-settings-more]');
  await expect(more).toBeVisible();
  await more.click();

  const popover = panel.locator('[data-acp-settings-popover]');
  await expect(popover).toBeVisible();
  const popBox = (await popover.boundingBox())!;
  const moreBox = (await more.boundingBox())!;
  // Anchored cleanly above the More button and completely inside the viewport.
  expect(popBox.y).toBeGreaterThanOrEqual(0);
  expect(popBox.y + popBox.height).toBeLessThanOrEqual(moreBox.y + 1);
  expect(popBox.x).toBeGreaterThanOrEqual(0);
  expect(popBox.x + popBox.width).toBeLessThanOrEqual(1360);

  // 1) Binary Off/On select renders as a direct 1-click switch (no nested dropdown).
  const fastSwitch = popover.locator('[data-setting="config:fast_mode"][data-control="switch"] input[role="switch"]');
  await expect(fastSwitch).toBeVisible();
  await expect(fastSwitch).not.toBeChecked();
  await fastSwitch.click();
  await expect.poll(async () => (await testState(page)).configs).toEqual([['a1', 'fast_mode', 'on']]);
  await expect(popover).toBeVisible();
  await expect(panel.locator('[data-acp-picker]')).toHaveCount(0);

  // 2) Described 2-option select renders inline choice cards (no nested clipped dropdown).
  const planCard = popover.locator('[data-setting="config:collab"][data-control="cards"] [role="radio"][data-value="plan"]');
  await expect(planCard).toBeVisible();
  await planCard.click();
  await expect.poll(async () => (await testState(page)).configs).toEqual([
    ['a1', 'fast_mode', 'on'],
    ['a1', 'collab', 'plan'],
  ]);
  await expect(panel.locator('[data-acp-picker]')).toHaveCount(0);

  // 3) Short 3-option select renders an inline segmented control.
  const detailedSeg = popover.locator('[data-setting="config:tone"][data-control="segment"] [role="radio"][data-value="detailed"]');
  await expect(detailedSeg).toBeVisible();
  await detailedSeg.click();
  await expect.poll(async () => (await testState(page)).configs).toEqual([
    ['a1', 'fast_mode', 'on'],
    ['a1', 'collab', 'plan'],
    ['a1', 'tone', 'detailed'],
  ]);

  // 4) 5+ option custom select opens a viewport-safe listbox that never clips off the bottom.
  await popover.locator('[data-setting="config:preset"] button[aria-haspopup="listbox"]').click();
  const picker = panel.locator('[data-acp-picker="config:preset"]');
  await expect(picker).toBeVisible();
  const pickerBox = (await picker.boundingBox())!;
  expect(pickerBox.y).toBeGreaterThanOrEqual(0);
  expect(pickerBox.y + pickerBox.height).toBeLessThanOrEqual(640);
  expect(pickerBox.x).toBeGreaterThanOrEqual(0);
  expect(pickerBox.x + pickerBox.width).toBeLessThanOrEqual(1360);
});

test('dense More settings popover supports filtering and grouped agent pickers with back navigation', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 760 });
  const opt = (value: string, name: string, description: string | null = null, group: string | null = null) => ({ value, name, description, group });
  const agents = [
    ...Array.from({ length: 6 }, (_, i) => opt(`builtin-${i}`, `Built-in Agent ${i + 1}`, `Core helper ${i + 1}`, 'Built-in')),
    ...Array.from({ length: 6 }, (_, i) => opt(`custom-${i}`, `Project Specialist ${i + 1}`, `Repo workflow ${i + 1}`, 'Project')),
  ];
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1',
      config: {
        modes: null,
        models: null,
        options: [
          { id: 'mode', name: 'Mode', description: null, category: 'mode', type: 'select', currentValue: 'default', options: [opt('default', 'Default')] },
          { id: 'model', name: 'Model', description: null, category: 'model', type: 'select', currentValue: 'opus', options: [opt('opus', 'Opus 4.6')] },
          { id: 'fast_mode', name: 'Fast mode', description: '1.5x speed', category: null, type: 'boolean', currentValue: false, options: [] },
          { id: 'web_search', name: 'Web search', description: 'Allow live search', category: null, type: 'boolean', currentValue: true, options: [] },
          { id: 'compact_mode', name: 'Auto compact', description: 'Compact long context', category: null, type: 'boolean', currentValue: false, options: [] },
          { id: 'sandbox', name: 'Sandbox', description: 'Isolate shell commands', category: null, type: 'boolean', currentValue: true, options: [] },
          { id: 'collab', name: 'Collaboration mode', description: 'How turns collaborate', category: null, type: 'select', currentValue: 'default', options: [
            opt('default', 'Default', 'Edit directly'),
            opt('plan', 'Plan', 'Plan before edits'),
          ] },
          { id: 'agent', name: 'Active agent', description: 'Choose specialist agent', category: null, type: 'select', currentValue: 'builtin-0', options: agents },
        ],
      },
      timeline: [agentMessage('m1', '超多配置项与多 Agent 测试')],
    })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  await panel.locator('[data-acp-settings-more]').click();
  const popover = panel.locator('[data-acp-settings-popover]');
  await expect(popover).toBeVisible();

  // Dense popover (6+ overflow settings) shows a live settings filter without spellcheck.
  const filter = popover.locator('[data-acp-settings-filter]');
  await expect(filter).toBeVisible();
  await expect(filter).toHaveAttribute('spellcheck', 'false');
  await expect(filter).toHaveAttribute('autocorrect', 'off');
  await filter.fill('agent');
  await expect(popover.locator('[data-setting="config:agent"][data-control="listbox"]')).toBeVisible();
  await expect(popover.locator('[data-setting="config:fast_mode"]')).toHaveCount(0);

  // Open the grouped agent picker: group chips narrow the list and back button returns to More settings.
  await popover.locator('[data-setting="config:agent"] button[aria-haspopup="listbox"]').click();
  const picker = panel.locator('[data-acp-picker="config:agent"]');
  await expect(picker).toBeVisible();
  const groups = picker.locator('[data-acp-picker-groups]');
  await expect(groups).toBeVisible();
  await groups.getByRole('button', { name: 'Project', exact: true }).click();
  await expect(picker.locator('[role="option"]')).toHaveCount(6);
  await picker.locator('[data-acp-picker-back]').click();
  await expect(popover).toBeVisible();
});

test('clicking Stop on a stale running view re-syncs from host ready snapshot without leaving a stuck error', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1',
      state: 'running',
      timeline: [userMessage('u1', '权限改了'), agentMessage('m1', '已完成。')],
    })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  const stopBtn = panel.getByRole('button', { name: '停止', exact: true });
  await expect(stopBtn).toBeVisible();

  // Simulate the host having already finished the turn without the frontend receiving the transition.
  await page.evaluate(() => {
    (window as any).__acpSetHostSnapshot('a1', { state: 'ready', seq: 4, lastTurnReason: 'end_turn' });
    (window as any).__acpTest.failCancel = '当前没有进行中的轮次';
  });

  await stopBtn.click();
  await expect(panel.getByRole('button', { name: '发送', exact: true })).toBeVisible();
  await expect(panel.getByRole('button', { name: '停止', exact: true })).toHaveCount(0);
  await expect(panel.locator('[role="alert"]')).toHaveCount(0);
});
