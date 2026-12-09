import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';

/**
 * 显示设置 in the conversation (R16/R17): the one shared preference reaches the pane
 * live, the terminal's zoom keys work without an xterm, the reminder rules match the
 * terminal's own, and the reading column keeps its hierarchy and its width at every
 * supported window size. Everything runs on the synthetic host in acpMock.ts.
 */

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
const panelOf = (page: Page, id = 'a1') => page.locator(`[data-acp="true"][data-pane-session="${id}"]`);
const proseOf = (page: Page) => panelOf(page).locator('[data-role="agent"] p').first();
const codeOf = (page: Page) => panelOf(page).locator('[data-acp-code] pre').first();
const tableOf = (page: Page) => panelOf(page).locator('[data-role="agent"] table').first();
const composerOf = (page: Page) => panelOf(page).locator('[data-acp-composer] textarea');
const stageOf = (page: Page) => page.getByRole('region', { name: '当前会话' });
const moreMenuButton = (page: Page) => stageOf(page).getByRole('button', { name: '更多终端操作', exact: true });

const styleOf = (locator: ReturnType<Page['locator']>, property: 'fontSize' | 'lineHeight' | 'backgroundImage') =>
  locator.evaluate((node, name) => (getComputedStyle(node) as unknown as Record<string, string>)[name], property);
const storedFont = (page: Page) => page.evaluate(() => localStorage.getItem('cliora:workbench-font-size'));

const reply = [
  agentMessage('m1', 'The reply body reads at the size the display panel offers.'),
  // One line wider than the reading column at 720px: it must scroll inside its own block.
  agentMessage('m2', "```ts\nconst readAtEverySize = ['twelve', 'fourteen', 'sixteen', 'eighteen', 'twenty'].filter((size) => size.length > 0).join(' · ');\n```"),
  // A table reads at the code size and keeps its own width in a narrow column.
  agentMessage('m3', '| 设置 | 作用 |\n| --- | --- |\n| 会话字号 | 正文字号，代码与说明保持在其下 |\n| 行距 | 紧凑、标准、宽松 |'),
];

async function openConversation(page: Page, extra: Record<string, unknown> = {}) {
  await installAcpMock(page, { conversations: [snapshot({ id: 'a1', timeline: reply as never })], ...extra });
  await openWorkbench(page);
  await expect(panelOf(page)).toBeVisible();
}

async function openDisplayPanel(page: Page) {
  await moreMenuButton(page).click();
  await page.getByRole('menu', { name: '终端操作' }).getByRole('menuitem', { name: '整理与视图', exact: true }).click();
  await page.getByRole('menu', { name: '整理与视图' }).getByRole('menuitem', { name: '阅读与终端外观', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '会话显示' });
  await expect(dialog).toBeVisible();
  return dialog;
}

test('the panel describes a conversation, hides the terminal cursor, and resizes the reply live', async ({ page }) => {
  await openConversation(page);
  await expect.poll(() => styleOf(proseOf(page), 'fontSize')).toBe('14px');
  await expect.poll(() => styleOf(composerOf(page), 'fontSize')).toBe('14px');
  await expect.poll(() => styleOf(codeOf(page), 'fontSize')).toBe('13px');
  await expect.poll(() => styleOf(tableOf(page), 'fontSize')).toBe('13px');

  const dialog = await openDisplayPanel(page);
  // 光标闪烁 is a terminal cursor: the conversation hides that switch and states the limit
  // instead of offering a control that would do nothing.
  await expect(dialog.getByRole('switch', { name: '光标闪烁', exact: true })).toHaveCount(0);
  await expect(dialog.getByRole('switch', { name: '提示音', exact: true })).toBeVisible();
  await expect(dialog).toContainText('光标闪烁只适用于终端会话');
  // ACP conversations follow the native app light/dark theme automatically: independent terminal color pickers are hidden (R1).
  await expect(dialog.getByRole('group', { name: '会话配色', exact: true })).toHaveCount(0);
  await expect(dialog.getByRole('group', { name: '终端配色', exact: true })).toHaveCount(0);
  await expect(dialog).toContainText('对话主题随应用浅色 / 深色模式自动同步');

  await dialog.getByRole('button', { name: '增大会话字号', exact: true }).click();
  await dialog.getByRole('button', { name: '增大会话字号', exact: true }).click();
  // The reply, its code and the draft all follow, with no reopen and no reload.
  await expect.poll(() => styleOf(proseOf(page), 'fontSize')).toBe('16px');
  await expect.poll(() => styleOf(codeOf(page), 'fontSize')).toBe('15px');
  await expect.poll(() => styleOf(tableOf(page), 'fontSize')).toBe('15px');
  await expect.poll(() => styleOf(composerOf(page), 'fontSize')).toBe('16px');
  await expect.poll(() => storedFont(page)).toBe('16');
  // The hierarchy holds at the larger size: meta below code below the body.
  const metaSize = Number.parseFloat(await styleOf(panelOf(page).locator('[data-acp-code] > div').first(), 'fontSize'));
  expect(metaSize).toBe(14);
  expect(metaSize).toBeLessThan(Number.parseFloat(await styleOf(codeOf(page), 'fontSize')));
  expect(Number.parseFloat(await styleOf(codeOf(page), 'fontSize'))).toBeLessThan(Number.parseFloat(await styleOf(proseOf(page), 'fontSize')));

  // The same preference comes back after the app restarts.
  await page.reload();
  await openWorkbench(page);
  await expect(panelOf(page)).toBeVisible();
  await expect.poll(() => styleOf(proseOf(page), 'fontSize')).toBe('16px');
  await expect.poll(() => styleOf(composerOf(page), 'fontSize')).toBe('16px');
});

test('the terminal zoom keys resize the conversation, clamp at both ends, and reset', async ({ page }) => {
  await openConversation(page);
  // The keys work while the draft has the keyboard, the way they do inside a terminal.
  await composerOf(page).click();
  await page.keyboard.press(`${MOD}+=`);
  await expect.poll(() => storedFont(page)).toBe('15');
  await expect.poll(() => styleOf(proseOf(page), 'fontSize')).toBe('15px');
  await page.keyboard.press(`${MOD}+-`);
  await expect.poll(() => storedFont(page)).toBe('14');
  await page.keyboard.press(`${MOD}+0`);
  await expect.poll(() => storedFont(page)).toBe('14');

  for (let step = 0; step < 10; step += 1) await page.keyboard.press(`${MOD}+=`);
  await expect.poll(() => storedFont(page)).toBe('20');
  await expect.poll(() => styleOf(proseOf(page), 'fontSize')).toBe('20px');
  const dialog = await openDisplayPanel(page);
  await expect(dialog.getByRole('button', { name: '增大会话字号', exact: true })).toBeDisabled();
  await page.keyboard.press('Escape');

  for (let step = 0; step < 20; step += 1) await page.keyboard.press(`${MOD}+-`);
  await expect.poll(() => storedFont(page)).toBe('12');
  await expect.poll(() => styleOf(proseOf(page), 'fontSize')).toBe('12px');

  await page.keyboard.press(`${MOD}+0`);
  await expect.poll(() => storedFont(page)).toBe('14');
  await expect.poll(() => styleOf(proseOf(page), 'fontSize')).toBe('14px');
});

test('line spacing and scroll speed reach the conversation without reopening it', async ({ page }) => {
  const timeline = Array.from({ length: 40 }, (_, index) => agentMessage(`m${index}`, `paragraph ${index} of the conversation`));
  await installAcpMock(page, { conversations: [snapshot({ id: 'a1', timeline: timeline as never })] });
  await openWorkbench(page);
  const log = panelOf(page).getByRole('log');
  await expect(log).toBeVisible();

  const dialog = await openDisplayPanel(page);
  await dialog.getByRole('radiogroup', { name: '行距', exact: true }).getByRole('radio', { name: '紧凑', exact: true }).click();
  await expect.poll(() => styleOf(proseOf(page), 'lineHeight')).toBe('19.6px');
  await dialog.getByRole('radiogroup', { name: '行距', exact: true }).getByRole('radio', { name: '宽松', exact: true }).click();
  await expect.poll(() => styleOf(proseOf(page), 'lineHeight')).toBe('24.5px');
  await dialog.getByRole('radiogroup', { name: '滚动速度', exact: true }).getByRole('radio', { name: '快速', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);

  const scrollTop = () => log.evaluate((node) => node.scrollTop);
  const wheelStep = async () => {
    await log.evaluate((node) => { node.scrollTop = 0; });
    await log.hover();
    const before = await scrollTop();
    await page.mouse.wheel(0, 120);
    await expect.poll(scrollTop).toBeGreaterThan(before);
    return (await scrollTop()) - before;
  };
  const fast = await wheelStep();

  const reopened = await openDisplayPanel(page);
  await reopened.getByRole('radiogroup', { name: '滚动速度', exact: true }).getByRole('radio', { name: '慢速', exact: true }).click();
  await page.keyboard.press('Escape');
  const slow = await wheelStep();

  // 标准 leaves the browser's own distance alone; 快速 is about twice 慢速.
  expect(slow).toBeGreaterThan(0);
  expect(fast).toBeGreaterThan(slow * 2);
});

test('the conversation keeps its width and its actions at 720, 1360 and a wide window', async ({ page }) => {
  await openConversation(page);
  const pageOverflow = () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  for (const width of [720, 1360, 2400]) {
    await page.setViewportSize({ width, height: 800 });
    // Nothing on the page scrolls sideways, and the pane body keeps its own width.
    await expect.poll(pageOverflow).toBeLessThanOrEqual(1);
    await expect.poll(() => panelOf(page).locator('[data-acp-body]').evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    // A wide code block scrolls inside itself instead of widening the page.
    const codeScrolls = await codeOf(page).evaluate((node) => node.scrollWidth > node.clientWidth);
    if (width === 720) expect(codeScrolls).toBe(true);
    // Key actions stay reachable and untruncated: the unified top-bar menu, the composer's send
    // action, and the session's own header (with no permanent bottom status bar).
    await expect(stageOf(page).locator('footer')).toHaveCount(0);
    await expect(moreMenuButton(page)).toBeVisible();
    await expect(composerOf(page)).toBeVisible();
    await expect(stageOf(page).locator('header')).toBeVisible();
    await expect.poll(() => moreMenuButton(page).evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    // The reading column keeps a hierarchy rather than shrinking its titles below the body.
    expect(Number.parseFloat(await styleOf(proseOf(page), 'fontSize'))).toBeGreaterThanOrEqual(14);
  }
  // The largest size the panel offers still fits the narrowest window: the widest code
  // line scrolls inside its block and the page keeps its width.
  await page.setViewportSize({ width: 720, height: 800 });
  const dialog = await openDisplayPanel(page);
  const grow = dialog.getByRole('button', { name: '增大会话字号', exact: true });
  for (let step = 0; step < 6; step += 1) await grow.click();
  await expect.poll(() => styleOf(proseOf(page), 'fontSize')).toBe('20px');
  await expect(grow).toBeDisabled();
  await expect.poll(pageOverflow).toBeLessThanOrEqual(1);
  expect(await codeOf(page).evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true);
});

test('the dark theme keeps the same width at both ends of the supported range', async ({ page }) => {
  await openConversation(page, { theme: 'dark' });
  const pageOverflow = () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(panelOf(page)).not.toHaveAttribute('data-term-theme');
  for (const width of [720, 2400]) {
    await page.setViewportSize({ width, height: 800 });
    await expect.poll(pageOverflow).toBeLessThanOrEqual(1);
    await expect.poll(() => panelOf(page).locator('[data-acp-body]').evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    await expect(moreMenuButton(page)).toBeVisible();
  }
});

test('the reading column widens with a wide window, and the timeline and input card share it', async ({ page }) => {
  await openConversation(page);
  const column = () => panelOf(page).evaluate((panel) => {
    const width = (selector: string) => Math.round(panel.querySelector(selector)!.getBoundingClientRect().width);
    const left = (selector: string) => Math.round(panel.querySelector(selector)!.getBoundingClientRect().left);
    return {
      timeline: width('[role="log"] > div'), composer: width('[data-acp-composer]'),
      offset: Math.abs(left('[role="log"] > div') - left('[data-acp-composer]')),
    };
  });
  // An ordinary window keeps the 860px column.
  await page.setViewportSize({ width: 1360, height: 800 });
  await expect.poll(async () => (await column()).timeline).toBeLessThanOrEqual(862);
  // A 1440p-class window gives the conversation more of its width, bounded for reading.
  for (const width of [2560, 3840]) {
    await page.setViewportSize({ width, height: 1400 });
    // Measured once the resize has settled: the column is 60% of the pane, at most 1.6× 860px.
    const expected = Math.min(1376, Math.round((await panelOf(page).locator('[role="log"]').evaluate((node) => node.getBoundingClientRect().width)) * 0.6));
    await expect.poll(async () => (await column()).timeline).toBeGreaterThanOrEqual(expected - 2);
    const measured = await column();
    expect(measured.timeline).toBeGreaterThan(1200);
    expect(measured.timeline).toBeLessThanOrEqual(1377);
    // One column: the input card lines up with the replies.
    expect(Math.abs(measured.composer - measured.timeline)).toBeLessThanOrEqual(1);
    expect(measured.offset).toBeLessThanOrEqual(1);
  }
});

test('a short stage title keeps its state chip beside it at every width, with no reserved gap before the directory', async ({ page }) => {
  await openConversation(page);
  // The conversation has no title of its own: the stage names it by its CLI, which is short.
  const row = stageOf(page).locator('header [data-short]');
  for (const width of [1360, 720]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(row).toBeVisible();
    await expect.poll(() => row.evaluate((node) => node.getBoundingClientRect().right - node.lastElementChild!.getBoundingClientRect().right)).toBeLessThanOrEqual(1);
  }
});

test('the panel is keyboard reachable, named, and free of decorative motion', async ({ page }) => {
  await openConversation(page);
  const trigger = moreMenuButton(page);
  await trigger.focus();
  await page.keyboard.press('Enter');
  const menu = page.getByRole('menu', { name: '终端操作' });
  await expect(menu).toBeVisible();
  await menu.getByRole('menuitem', { name: '整理与视图', exact: true }).click();
  await page.getByRole('menu', { name: '整理与视图' }).getByRole('menuitem', { name: '阅读与终端外观', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '会话显示' });
  await expect(dialog).toBeVisible();

  // Tab walks into the panel, and the focused control shows a ring.
  await page.keyboard.press('Tab');
  expect(await page.evaluate(() => {
    const active = document.activeElement;
    return !!active && !!document.querySelector('dialog[open]')?.contains(active) && active.matches(':focus-visible');
  })).toBe(true);
  expect(await page.evaluate(() => {
    const style = getComputedStyle(document.activeElement as Element);
    return style.outlineStyle !== 'none' || style.boxShadow !== 'none';
  })).toBe(true);
  // Every control inside names itself for a reader.
  expect(await dialog.evaluate((node) => [...node.querySelectorAll<HTMLElement>('button, [role="radio"], [role="switch"], input, textarea')]
    .filter((element) => !(element.getAttribute('aria-label') ?? element.textContent ?? element.getAttribute('title') ?? '').trim()).length)).toBe(0);
  // Escape closes it and hands the keyboard back to the menu button.
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();

  // The suite runs with reduced motion, so nothing in the conversation is left animating
  // for longer than a frame.
  expect(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(true);
  expect(await page.evaluate(() => {
    const moving: string[] = [];
    for (const element of document.querySelectorAll<HTMLElement>('[data-acp="true"], [data-acp="true"] *')) {
      const style = getComputedStyle(element);
      if (style.animationName !== 'none' && (Number.parseFloat(style.animationDuration) || 0) > 0.001) moving.push(style.animationName);
      if ((Number.parseFloat(style.transitionDuration) || 0) > 0.001) moving.push(style.transitionProperty);
    }
    return moving;
  })).toEqual([]);
  // The conversation surfaces are flat: no gradient stands in for a token colour.
  expect(await panelOf(page).evaluate((node) => [node, node.querySelector('[data-acp-body]'), node.querySelector('[role="log"]'), node.querySelector('[data-acp-composer-card]')]
    .filter((element): element is Element => !!element)
    .map((element) => getComputedStyle(element).backgroundImage)
    .filter((value) => value !== 'none'))).toEqual([]);
});

test('a finished turn in the background sounds once, never for the session on screen', async ({ page }) => {
  // The reminder itself is Web Audio; the test records the tones instead of playing them.
  await page.addInitScript(() => {
    const state = window as unknown as { __chimes: string[] };
    state.__chimes = [];
    class SilentContext {
      state = 'running';
      currentTime = 0;
      resume() { return Promise.resolve(); }
      createOscillator() {
        return { type: '', frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {}, start() { state.__chimes.push('tone'); }, stop() {} };
      }
      createGain() { return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }; }
    }
    Object.defineProperty(window, 'AudioContext', { configurable: true, value: SilentContext });
  });
  await installAcpMock(page, { conversations: [snapshot({ id: 'a1', timeline: reply as never }), snapshot({ id: 'a2', timeline: [agentMessage('m9', 'background reply')] as never })] });
  await openWorkbench(page);
  await expect(panelOf(page)).toBeVisible();
  const chimes = () => page.evaluate(() => (window as unknown as { __chimes: string[] }).__chimes.length);
  // 提示音 is the terminal's own reminder setting, and this window has the focus.
  expect(await page.evaluate(() => document.hasFocus())).toBe(true);

  // The session on screen: a finished turn stays silent.
  await page.evaluate(() => (window as any).__acpSessionState('a1', { state: 'running', seq: 20 }));
  await page.evaluate(() => (window as any).__acpSessionState('a1', { state: 'ready', lastTurnReason: 'end_turn', seq: 21 }));
  // A deliberate window in which nothing else may happen: the silence is not a delay.
  await page.waitForTimeout(500);
  expect(await chimes()).toBe(0);

  // A conversation in the background reminds whatever is on screen.
  await page.evaluate(() => (window as any).__acpSessionState('a2', { state: 'running', seq: 22 }));
  // A real turn runs for a while; the view has to have seen it running for its end to be
  // an edge. Sent in the same frame, a busy page may only ever render the final state.
  await expect(page.locator('[data-task]:has(> [role="tab"][data-session-id="a2"]), [data-task]:has([role="tab"][data-session-id="a2"])').first()).toHaveAttribute('data-task', 'working');
  await page.evaluate(() => (window as any).__acpSessionState('a2', { state: 'ready', lastTurnReason: 'end_turn', seq: 23 }));
  await expect.poll(chimes).toBe(1);

  // Waiting for an answer is a reminder too, and a repeat inside the gap is throttled.
  await page.evaluate(() => (window as any).__acpSessionState('a2', { state: 'waiting_permission', pending: ['p1'], seq: 24 }));
  await page.evaluate(() => (window as any).__acpSessionState('a2', { state: 'waiting_permission', pending: ['p1', 'p2'], seq: 25 }));
  await page.waitForTimeout(500);
  expect(await chimes()).toBe(1);

  // Turned off, even a background disconnect says nothing. a1 leaves the screen first, so
  // only the reminder setting can keep it silent.
  await page.locator('[role="tab"][data-session-id="a2"]').click();
  await expect(panelOf(page)).toBeHidden();
  const reopened = await openDisplayPanel(page);
  const soundSwitch = reopened.getByRole('switch', { name: '提示音', exact: true });
  await soundSwitch.click();
  await expect(soundSwitch).toHaveAttribute('aria-checked', 'false');
  await page.keyboard.press('Escape');
  await page.evaluate(() => (window as any).__acpSessionState('a1', { state: 'running', seq: 26 }));
  await page.evaluate(() => (window as any).__acpSessionState('a1', { state: 'closed', endReason: 'exited', seq: 27 }));
  await page.waitForTimeout(500);
  expect(await chimes()).toBe(1);
});

test('a conversation that already finished a turn still reminds about a lost connection', async ({ page }) => {
  // The reminder itself is Web Audio; the test records the tones instead of playing them.
  await page.addInitScript(() => {
    const state = window as unknown as { __chimes: string[] };
    state.__chimes = [];
    class SilentContext {
      state = 'running';
      currentTime = 0;
      resume() { return Promise.resolve(); }
      createOscillator() {
        return { type: '', frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {}, start() { state.__chimes.push('tone'); }, stop() {} };
      }
      createGain() { return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }; }
    }
    Object.defineProperty(window, 'AudioContext', { configurable: true, value: SilentContext });
  });
  // a1 is on screen; a2 has finished a turn and a3 is idle, both in the background later.
  await installAcpMock(page, {
    conversations: [
      snapshot({ id: 'a1', timeline: [agentMessage('m1', 'the conversation on screen')] as never }),
      snapshot({ id: 'a2', timeline: [agentMessage('m2', 'a reply that already finished')] as never }),
      snapshot({ id: 'a3', timeline: [agentMessage('m3', 'an idle conversation')] as never }),
    ],
  });
  await openWorkbench(page);
  await expect(panelOf(page)).toBeVisible();
  expect(await page.evaluate(() => document.hasFocus())).toBe(true);
  const chimes = () => page.evaluate(() => (window as unknown as { __chimes: string[] }).__chimes.length);

  // a2 finishes its turn while the person is reading it: nothing sounds, but the turn
  // is over, so the conversation is idle from here on.
  await page.locator('[role="tab"][data-session-id="a2"]').click();
  await page.evaluate(() => (window as any).__acpSessionState('a2', { state: 'running', seq: 20 }));
  await page.evaluate(() => (window as any).__acpSessionState('a2', { state: 'ready', lastTurnReason: 'end_turn', seq: 21 }));
  // A deliberate window in which nothing else may happen: the silence is not a delay.
  await page.waitForTimeout(500);
  expect(await chimes()).toBe(0);

  // It leaves the screen and its connection then ends on its own. The finished turn must
  // not hide that (R16): an idle conversation that loses its transport is the reminder.
  await page.locator('[role="tab"][data-session-id="a1"]').click();
  await expect(panelOf(page)).toBeVisible();
  await page.evaluate(() => (window as any).__acpSessionState('a2', { state: 'closed', endReason: 'exited', seq: 22 }));
  await expect.poll(chimes).toBe(1);

  // A close the person asked for is not an unexpected end: a3 is in the background, so
  // only its endReason can keep it silent.
  await page.evaluate(() => (window as any).__acpSessionState('a3', { state: 'closed', endReason: 'closed', seq: 23 }));
  await page.waitForTimeout(500);
  expect(await chimes()).toBe(1);
});

// R6: one card radius and one waiting colour across the conversation, in both themes.
for (const theme of ['light', 'dark'] as const) {
  test(`cards share one radius, waiting surfaces share one colour and a lost connection reads neutral in the ${theme} theme`, async ({ page }) => {
    const user = (id: string, text: string) => ({ kind: 'message', id, role: 'user', text, truncated: false, turnId: 'turn-1', subagent: null });
    const permission = { requestId: 'r1', turnId: 'turn-1', options: [{ optionId: 'allow', name: '允许一次', kind: 'allow_once' }, { optionId: 'reject', name: '拒绝', kind: 'reject_once' }] };
    const question = toolItem('q1', { title: '下一步？', toolKind: 'other', status: 'pending',
      permission: { requestId: 'ask-1', turnId: 'turn-1', userQuestion: true, options: [{ optionId: 'c0', name: '继续', kind: 'allow_once' }] } });
    const access = { kind: 'access', id: 'access-1', accessKind: 'read', path: 'D:/outside/notes.md', detail: null, decision: 'pending', requestId: 'acc-1', diff: null, turnId: 'turn-1', subagent: null, userPath: null };
    const url = { kind: 'elicitation', id: 'url-1', mode: 'url', message: '请在浏览器里完成授权', requestedSchema: null, toolCallId: null, elicitationId: 'auth-a', url: 'https://auth.example.test/cb', site: 'auth.example.test', detail: null, decision: 'pending', requestId: null, turnId: 'turn-1', subagent: null };
    await installAcpMock(page, {
      interaction: 'acp',
      theme,
      conversations: [
        snapshot({
          id: 'a1', state: 'waiting_permission', directory: 'C:/work', pending: ['r1', 'acc-1', 'ask-1'],
          plan: [{ content: '改样式', priority: 'high', status: 'in_progress' }],
          timeline: [
            user('u1', '改一下 a.css'),
            toolItem('e1', { title: '编辑 src/a.css', toolKind: 'edit', status: 'completed', content: [{ type: 'diff', path: 'src/a.css', oldText: 'a\n', newText: 'b\n', truncated: false }] }),
            toolItem('c2', { title: '写入 src/b.ts', toolKind: 'edit', status: 'pending', permission }),
            access,
            url,
            question,
          ] as never,
        }),
        snapshot({ id: 'a2', state: 'closed', lastTurnReason: 'disconnected', timeline: [agentMessage('m1', '之前的回复')] }),
      ],
    });
    await openWorkbench(page);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect(page.locator('[data-term-theme]')).toHaveCount(0);
    const panel = panelOf(page);
    // Inspector defaults closed (R6), so the pinned v1 Plan surface is visible for radius inspection.
    await expect(panel.locator('[data-acp-inspector]')).toHaveCount(0);
    const work = panel.locator('[data-acp-process]').first();
    await work.locator('button[aria-expanded]').first().click();
    const surfaces = {
      plan: panel.locator('[data-acp-plan]').first(),
      elicitation: panel.locator('[data-card="url-elicitation"]'),
      ask: panel.locator('[data-acp-ask-dock="expanded"]'),
    };
    for (const locator of Object.values(surfaces)) await expect(locator).toBeVisible();
    await expect(panel.locator('[data-acp-process-files-link]').first()).toBeVisible();
    // Docked tool permission and directory access render compact receipts in the timeline and unify inside the Action Dock.
    await expect(panel.locator('[role="log"] [data-acp-dock-receipt="r1"]')).toBeVisible();
    await expect(panel.locator('[role="log"] [data-acp-dock-receipt="acc-1"]')).toBeVisible();
    const style = (locator: ReturnType<Page['locator']>) => locator.evaluate((node) => {
      const css = getComputedStyle(node);
      return { radius: css.borderTopLeftRadius, border: css.borderTopColor };
    });
    // What a native Quiet Studio token resolves to on the ACP pane.
    const resolve = (property: 'borderTopColor' | 'borderTopLeftRadius', value: string) => panel.evaluate((root, [name, css]) => {
      const probe = document.createElement('div');
      probe.style.border = '1px solid transparent';
      probe.style.setProperty(name === 'borderTopColor' ? 'border-color' : 'border-radius', css);
      root.appendChild(probe);
      const result = (getComputedStyle(probe) as unknown as Record<string, string>)[name];
      probe.remove();
      return result;
    }, [property, value] as const);
    const radius = await resolve('borderTopLeftRadius', 'var(--acp-card-radius)');
    const dockRadius = await resolve('borderTopLeftRadius', 'var(--radius-xl)');
    expect(radius).toBe('12px');
    expect(dockRadius).toBe('16px');
    expect(`plan:${(await style(surfaces.plan)).radius}`).toBe(`plan:${radius}`);
    expect(`elicitation:${(await style(surfaces.elicitation)).radius}`).toBe(`elicitation:${radius}`);
    expect(`ask:${(await style(surfaces.ask)).radius}`).toBe(`ask:${dockRadius}`);
    // Waiting surfaces derive their borders from --acp-waiting: changing the token changes every one of them.
    const waitingLine = await resolve('borderTopColor', 'var(--acp-waiting-line)');
    const askWaitingLine = await resolve('borderTopColor', 'color-mix(in srgb, var(--acp-waiting) 28%, var(--line))');
    expect(`elicitation:${(await style(surfaces.elicitation)).border}`).toBe(`elicitation:${waitingLine}`);
    expect(`ask:${(await style(surfaces.ask)).border}`).toBe(`ask:${askWaitingLine}`);
    await page.evaluate(() => document.documentElement.style.setProperty('--acp-waiting', 'rgb(255, 0, 255)'));
    const magentaLine = await resolve('borderTopColor', 'var(--acp-waiting-line)');
    const magentaAskLine = await resolve('borderTopColor', 'color-mix(in srgb, var(--acp-waiting) 28%, var(--line))');
    expect(magentaLine).not.toBe(waitingLine);
    expect(magentaAskLine).not.toBe(askWaitingLine);
    await expect.poll(async () => `elicitation:${(await style(surfaces.elicitation)).border}`).toBe(`elicitation:${magentaLine}`);
    await expect.poll(async () => `ask:${(await style(surfaces.ask)).border}`).toBe(`ask:${magentaAskLine}`);
    await page.evaluate(() => document.documentElement.style.removeProperty('--acp-waiting'));

    // A lost connection ends on a neutral frame with the same card radius.
    await page.locator('[role="tab"][data-session-id="a2"]').click();
    const ended = panelOf(page, 'a2').locator('[data-acp-ended]');
    await expect(ended).toHaveAttribute('data-disconnected', 'true');
    const endedStyle = await style(ended);
    expect(endedStyle.radius).toBe(radius);
    expect(endedStyle.border).toBe(await resolve('borderTopColor', 'var(--line-strong)'));
    expect(endedStyle.border).not.toBe(await resolve('borderTopColor', 'color-mix(in srgb, var(--warning) 38%, var(--line-strong))'));
  });
}

test('viewing the context of a docked question rings its quiet timeline line', async ({ page }) => {
  const requestedSchema = { type: 'object', properties: { note: { type: 'string', title: '说明' } } };
  const form = { kind: 'elicitation', id: 'e1', message: '补充发布信息', requestedSchema, toolCallId: null, decision: 'pending', requestId: 'q1', turnId: 'turn-1', subagent: null };
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', state: 'waiting_permission', timeline: [agentMessage('m1', '先确认一下'), form] as never, pending: ['q1'] })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const anchor = panel.locator('[data-acp-ask-anchor="q1"]');
  await expect(anchor).toBeVisible();
  // At rest the line is quiet: no frame and no ring.
  expect(await anchor.evaluate((node) => getComputedStyle(node).boxShadow)).toBe('none');
  await panel.locator('[data-acp-ask-dock="expanded"] [data-acp-ask-context]').click();
  await expect(anchor).toHaveAttribute('data-located', 'true');
  // Located, it carries the shared accent ring like every other located item.
  const accent = await anchor.evaluate((node) => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--accent)';
    node.appendChild(probe);
    const value = getComputedStyle(probe).color;
    probe.remove();
    return value;
  });
  // Polled: the ring may ease in.
  await expect.poll(() => anchor.evaluate((node) => getComputedStyle(node).boxShadow)).toContain(`${accent} 0px 0px 0px 2px`);
});

test('Inspector and embedded Diff view scale together with the session font size (R6)', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  const edit = toolItem('e1', {
    title: '编辑 src/demo.ts',
    toolKind: 'edit',
    status: 'completed',
    content: [{
      type: 'diff',
      path: 'src/demo.ts',
      oldText: 'export const count = 1;\n',
      newText: 'export const count = 2;\n',
      truncated: false,
    }],
  });
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1',
      plan: [{ content: '检查字号缩放', priority: 'high', status: 'in_progress' }],
      timeline: [agentMessage('m1', '正文用于对照字号缩放。'), edit] as never,
    })],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  const inspector = panel.locator('[data-acp-inspector]');
  // Inspector defaults collapsed (R6); open it explicitly from the top-bar toggle.
  await expect(inspector).toHaveCount(0);
  await stageOf(page).locator('[data-tool="inspector"]').click();
  await expect(inspector).toBeVisible();

  await inspector.locator('[data-acp-inspector-tab="activity"]').click();
  const inspectorBaseBefore = Number.parseFloat(await styleOf(inspector, 'fontSize'));
  const planStepBefore = Number.parseFloat(await styleOf(inspector.locator('[data-acp-inspector-section="plan"] li').first(), 'fontSize'));

  const dialog = await openDisplayPanel(page);
  for (let i = 0; i < 4; i += 1) {
    await dialog.getByRole('button', { name: '增大会话字号', exact: true }).click();
  }
  await page.keyboard.press('Escape');

  await expect.poll(() => styleOf(proseOf(page), 'fontSize')).toBe('18px');
  await expect.poll(async () => Number.parseFloat(await styleOf(inspector, 'fontSize'))).toBeGreaterThan(inspectorBaseBefore);
  await expect.poll(async () => Number.parseFloat(await styleOf(inspector.locator('[data-acp-inspector-section="plan"] li').first(), 'fontSize'))).toBeGreaterThan(planStepBefore);

  // Switch to Changes tab and open the focused Diff review view; diff rows also inherit the scaled font size.
  await inspector.locator('[data-acp-inspector-tab="changes"]').click();
  await inspector.locator('[data-acp-inspector-file="src/demo.ts"]').click();
  const diffRows = page.locator('[data-acp-diff-drawer] [data-acp-diff-content] [role="table"]').first();
  await expect(diffRows).toBeVisible();
  const scaledDiffSize = Number.parseFloat(await styleOf(diffRows, 'fontSize'));
  expect(scaledDiffSize).toBeGreaterThanOrEqual(15);
});

test('toggling the sidebar app theme switches an active ACP conversation between light and dark live', async ({ page }) => {
  await openConversation(page, { theme: 'light' });
  // Extend the synthetic Tauri bridge with set_theme so the sidebar theme buttons persist into App bootstrap state.
  await page.evaluate(() => {
    const internals = (window as any).__TAURI_INTERNALS__;
    const originalInvoke = internals.invoke;
    let currentTheme = 'light';
    internals.invoke = async (command: string, args: Record<string, unknown> = {}) => {
      if (command === 'set_theme') {
        currentTheme = String(args.theme ?? currentTheme);
        return {
          preferences: { schema_version: 1, managed_tools: ['codex'], theme: currentTheme, remote_ssh_enabled: false },
          tools: [{ id: 'codex', name: 'Codex', installation: 'not_checked', configuration: 'not_checked' }],
        };
      }
      if (command === 'get_bootstrap') {
        const res = await originalInvoke(command, args);
        return res ? { ...res, preferences: { ...res.preferences, theme: currentTheme } } : res;
      }
      return originalInvoke(command, args);
    };
  });

  const panel = panelOf(page);
  const bgOfPanel = () => panel.evaluate((node) => getComputedStyle(node).backgroundColor);
  const themeGroup = page.getByRole('group', { name: '切换主题' });

  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(panel).not.toHaveAttribute('data-term-theme');
  const lightBg = await bgOfPanel();

  await themeGroup.getByRole('button', { name: '深色主题', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(panel).not.toHaveAttribute('data-term-theme');
  await expect.poll(bgOfPanel).not.toBe(lightBg);

  await themeGroup.getByRole('button', { name: '浅色主题', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(panel).not.toHaveAttribute('data-term-theme');
  await expect.poll(bgOfPanel).toBe(lightBg);
});
