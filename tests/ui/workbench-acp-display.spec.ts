import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot } from './acpMock';

/**
 * 显示设置 in the conversation (R16/R17): the one shared preference reaches the pane
 * live, the terminal's zoom keys work without an xterm, the reminder rules match the
 * terminal's own, and the reading column keeps its hierarchy and its width at every
 * supported window size. Everything runs on the synthetic host in acpMock.ts.
 */

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
const panelOf = (page: Page) => page.locator('[data-acp="true"][data-pane-session="a1"]');
const proseOf = (page: Page) => panelOf(page).locator('[data-role="agent"] p').first();
const codeOf = (page: Page) => panelOf(page).locator('[data-acp-code] pre').first();
const tableOf = (page: Page) => panelOf(page).locator('[data-role="agent"] table').first();
const composerOf = (page: Page) => panelOf(page).getByRole('textbox', { name: '给 Codex 的消息', exact: true });
const stageOf = (page: Page) => page.getByRole('region', { name: '当前会话' });
const displayButton = (page: Page) => stageOf(page).locator('footer').getByRole('button', { name: '会话显示', exact: true });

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
  await displayButton(page).click();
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
  // The wording follows the session kind: colours and size are the conversation's own.
  await expect(dialog.getByRole('group', { name: '会话配色', exact: true })).toBeVisible();
  await expect(dialog.getByRole('group', { name: '终端配色', exact: true })).toHaveCount(0);
  // The colour choices name a palette, not a terminal the conversation does not have.
  await expect(dialog.getByRole('button', { name: '深色', exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: '浅色', exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: '深色终端', exact: true })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: '浅色终端', exact: true })).toHaveCount(0);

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
    // Key actions stay reachable and untruncated: the display panel, the composer's send
    // action, and the session's own header.
    await expect(displayButton(page)).toBeVisible();
    await expect(composerOf(page)).toBeVisible();
    await expect(stageOf(page).locator('header')).toBeVisible();
    await expect.poll(() => displayButton(page).evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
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
  await expect(page.locator('[data-term-theme]')).toHaveAttribute('data-term-theme', 'dark');
  for (const width of [720, 2400]) {
    await page.setViewportSize({ width, height: 800 });
    await expect.poll(pageOverflow).toBeLessThanOrEqual(1);
    await expect.poll(() => panelOf(page).locator('[data-acp-body]').evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    await expect(displayButton(page)).toBeVisible();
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
  const trigger = displayButton(page);
  await trigger.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: '会话显示' });
  await expect(dialog).toBeVisible();

  // Tab walks into the panel, and the focused control shows a ring.
  await page.keyboard.press('Tab');
  expect(await page.evaluate(() => {
    const active = document.activeElement;
    return !!active && !!document.querySelector('#terminal-appearance-panel')?.contains(active) && active.matches(':focus-visible');
  })).toBe(true);
  expect(await page.evaluate(() => {
    const style = getComputedStyle(document.activeElement as Element);
    return style.outlineStyle !== 'none' || style.boxShadow !== 'none';
  })).toBe(true);
  // Every control inside names itself for a reader.
  expect(await dialog.evaluate((node) => [...node.querySelectorAll<HTMLElement>('button, [role="radio"], [role="switch"], input, textarea')]
    .filter((element) => !(element.getAttribute('aria-label') ?? element.textContent ?? element.getAttribute('title') ?? '').trim()).length)).toBe(0);
  // Escape closes it and hands the keyboard back to its button.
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
