import type { Page } from '@playwright/test';
import { assertNoHorizontalOverflow, baseUrl, expect, installBridge, test } from './fixtures';
import type { HarnessOptions } from './harness';

/*
 * A message never lies on something that can be tapped below it: the buttons of a request, the message box, the
 * button at the bottom. The boxes on the screen are compared, not the styles.
 */

const LONG = {
  'zh-CN': '命令行工具已经退出，这个请求不再有效。请在电脑上重新打开会话，查看最后一次运行的输出，然后再决定是否重试。',
  en: 'The command line tool has already exited, so this request is no longer valid. Open the session on the computer, look at the output of the last run and then decide whether to try again.',
};
const SIZES = [[360, 640], [390, 844], [900, 800], [1200, 800]] as const;
const LOCALES = ['zh-CN', 'en'] as const;

const command = (requestId: string) => ({
  kind: 'tool', id: 'tool-main', callId: 'call-main', title: 'Run', toolKind: 'execute', status: 'pending',
  content: [], locations: [], rawInput: '{"command":"npm run first"}', output: null, capabilities: [], turnId: 'turn-1', subagent: null,
  permission: { requestId, turnId: 'turn-1', options: [
    { optionId: 'allow', name: '允许一次', kind: 'allow_once' },
    { optionId: 'reject', name: '拒绝', kind: 'reject_once' },
  ] },
});

/** The main session waits, `acp-extra-1` waits as well and `acp-extra-2` does not. Answers of a held method come on `finish`. */
async function open(page: Page, locale: string, held: string, options: HarnessOptions = {}) {
  await page.addInitScript((value) => localStorage.setItem('cliora.mobile.locale', value), locale === 'en' ? 'en' : 'zh-CN');
  await installBridge(page, {
    pendingMode: 'none', sessionState: 'waiting_permission', snapshot: { pending: ['req-main'] }, timeline: [command('req-main')],
    extraSessions: 2, extraWaiting: 1, ...options,
  });
  await page.addInitScript((method) => {
    const bridge = (window as any).__CLIORA_MOBILE_BRIDGE__;
    const invoke = bridge.invoke;
    bridge.invoke = async (cmd: string, args: any) => {
      if (args?.request?.method !== method || (window as any).finished) return invoke(cmd, args);
      const failure = await new Promise((done) => { (window as any).finish = done; });
      (window as any).finished = true;
      if (failure) throw failure;
      return invoke(cmd, args);
    };
  }, held);
  await page.goto(baseUrl);
}
const finish = async (page: Page, failure: unknown = null) => {
  await page.waitForFunction(() => Boolean((window as any).finish));
  await page.evaluate((value) => (window as any).finish(value), failure);
};
const row = (page: Page, id: string) => page.getByTestId(`conversation-row-${id}`);
const leave = async (page: Page) => {
  if (page.viewportSize()!.width < 900) await page.getByTestId('chat-back-btn').click();
};

/** Answers the main session, goes to another page, and only then the answer fails with a long message. */
async function failAfterLeaving(page: Page, locale: (typeof LOCALES)[number], go: () => Promise<unknown>) {
  await row(page, 'acp-main').click();
  await expect(page.getByTestId('approve-once-req-main')).toBeVisible();
  await page.waitForTimeout(350); // Taps are ignored for 300 ms after a request appears.
  await page.getByTestId('approve-once-req-main').click();
  await page.waitForFunction(() => Boolean((window as any).finish));
  await leave(page);
  await go();
  await finish(page, { code: 'invalid_request', message: LONG[locale] });
  await expect(page.getByTestId('mobile-toast')).toContainText(LONG[locale].slice(0, 12));
}

const AREAS = ['chat-approval-dock', 'approve-once-', 'reject-once-', 'approval-write-btn', 'chat-composer', 'composer-', 'slash-menu',
  'home-new-chat-fab', 'new-chat-prompt-input', 'new-chat-submit-btn', 'new-chat-voice-btn', 'terminal-keybar', 'terminal-input'];

/** The areas whose box meets the box of the message, and whether the message is inside the window. */
const collisions = (page: Page) => page.evaluate((names) => {
  const own = document.querySelector('[data-testid="mobile-toast"]')!.getBoundingClientRect();
  const view = (window.visualViewport?.height ?? window.innerHeight) + (window.visualViewport?.offsetTop ?? 0);
  const found = names.flatMap((name) => [...document.querySelectorAll(`[data-testid^="${name}"]`)])
    .filter((el) => {
      const box = el.getBoundingClientRect();
      return box.width > 0 && box.height > 0 && getComputedStyle(el).visibility !== 'hidden'
        && box.left < own.right && box.right > own.left && box.top < own.bottom && box.bottom > own.top;
    })
    .map((el) => el.getAttribute('data-testid'));
  if (own.top < 0 || own.left < 0 || own.right > window.innerWidth || own.bottom > view) found.push('outside the window');
  return found;
}, AREAS);

const answers = (page: Page) => page.evaluate(() => (window as any).__MOBILE_TEST__.getRpcLog()
  .filter((call: any) => call.method === 'acp_respond_permission' && call.params.session_id !== 'acp-main').length);

const center = async (page: Page, testId: string) => {
  const box = (await page.getByTestId(testId).boundingBox())!;
  return [box.x + box.width / 2, box.y + box.height / 2] as const;
};

for (const [width, height] of SIZES) {
  for (const locale of LOCALES) {
    test(`a long message leaves an open request free at ${width}x${height} in ${locale}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await open(page, locale, 'acp_respond_permission');
      await failAfterLeaving(page, locale, () => row(page, 'acp-extra-1').click());
      const allow = page.getByTestId('approve-once-req-acp-extra-1');
      await expect(allow).toBeVisible();
      expect(await collisions(page)).toEqual([]);
      await assertNoHorizontalOverflow(page, `toast-${width}-${locale}`);
      // Both buttons get their own taps.
      for (const id of ['approve-once-req-acp-extra-1', 'reject-once-req-acp-extra-1']) {
        const [x, y] = await center(page, id);
        expect(await page.evaluate(([px, py]) => document.elementFromPoint(px, py)?.closest('button')?.getAttribute('data-testid'), [x, y])).toBe(id);
      }
      // The second tap on the closing button, and one a moment later, meet no button of the request.
      await page.waitForTimeout(350);
      const [x, y] = await center(page, 'mobile-toast-close');
      await page.mouse.click(x, y);
      await page.mouse.click(x, y);
      await expect(page.getByTestId('mobile-toast')).toHaveCount(0);
      await page.waitForTimeout(350);
      await page.mouse.click(x, y);
      expect(await answers(page)).toBe(0);
      await expect(allow).toBeVisible();
    });

    test(`a message with a way to go leaves an open request free at ${width}x${height} in ${locale}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await open(page, locale, 'launch_session');
      await page.getByTestId('home-new-chat-fab').click();
      await page.getByTestId('new-chat-prompt-input').fill('In the background');
      await page.getByTestId('new-chat-submit-btn').click();
      await page.waitForFunction(() => Boolean((window as any).finish));
      if (width < 900) await page.goBack();
      await row(page, 'acp-extra-1').click();
      await expect(page.getByTestId('approve-once-req-acp-extra-1')).toBeVisible();
      await finish(page);
      const action = page.getByTestId('mobile-toast-action');
      await expect(action).toBeVisible();
      expect(await collisions(page)).toEqual([]);
      const [x, y] = await center(page, 'mobile-toast-action');
      await page.waitForTimeout(350);
      await page.mouse.click(x, y);
      await page.mouse.click(x, y);
      expect(await answers(page)).toBe(0);
    });

    test(`a long message leaves the message box, a new session and home free at ${width}x${height} in ${locale}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await open(page, locale, 'acp_respond_permission');
      await failAfterLeaving(page, locale, () => row(page, 'acp-extra-2').click());
      await expect(page.getByTestId('chat-composer')).toBeVisible();
      expect(await collisions(page)).toEqual([]);
      await leave(page);
      await expect(page.getByTestId('home-new-chat-fab')).toBeVisible();
      expect(await collisions(page)).toEqual([]);
      await page.getByTestId('home-new-chat-fab').click();
      await expect(page.getByTestId('new-chat-prompt-input')).toBeVisible();
      expect(await collisions(page)).toEqual([]);
      // The page takes its room back.
      const before = (await page.getByTestId('new-chat-prompt-input').boundingBox())!.height;
      await page.getByTestId('mobile-toast-close').click();
      await expect.poll(async () => (await page.getByTestId('new-chat-prompt-input').boundingBox())!.height).toBeGreaterThan(before);
    });
  }
}

test('a tap where a message has just run out answers nothing', async ({ page }) => {
  await page.clock.install();
  await open(page, 'zh-CN', 'acp_respond_permission');
  await row(page, 'acp-main').click();
  await page.clock.runFor(400);
  await page.getByTestId('approve-once-req-main').click();
  await page.getByTestId('chat-back-btn').click();
  await row(page, 'acp-extra-1').click();
  await expect(page.getByTestId('approve-once-req-acp-extra-1')).toBeVisible();
  await finish(page, { code: 'invalid_request', message: LONG['zh-CN'] });
  const box = (await page.getByTestId('mobile-toast').boundingBox())!;
  await page.clock.runFor(16_000);
  await expect(page.getByTestId('mobile-toast')).toHaveCount(0);
  // Where the message was, from side to side and from top to bottom.
  for (const x of [0.1, 0.35, 0.6, 0.95]) {
    for (const y of [0.1, 0.5, 0.95]) await page.mouse.click(box.x + box.width * x, box.y + box.height * y);
  }
  expect(await answers(page)).toBe(0);
  await expect(page.getByTestId('approve-once-req-acp-extra-1')).toBeVisible();
});

test('a message moves with a request that comes, with the message box and with the keyboard, in every frame', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  // The short replies give their room to the draft, so the box would not grow with the first lines.
  await page.addInitScript(() => localStorage.setItem('cliora.mobile.quickReplies', '{"enabled":false,"items":null}'));
  await page.addInitScript(() => addEventListener('error', (event) => { (window as any).seen = event.message; }));
  await open(page, 'zh-CN', 'acp_respond_permission', { mockVisualViewport: true });
  await failAfterLeaving(page, 'zh-CN', () => row(page, 'acp-extra-2').click());
  const toast = page.getByTestId('mobile-toast');
  const top = async () => (await toast.boundingBox())!.y;
  await page.evaluate(() => {
    const win = window as any;
    win.frames = 0;
    win.met = [];
    const look = () => {
      const own = document.querySelector('[data-testid="mobile-toast"]')?.getBoundingClientRect();
      if (own) {
        win.frames += 1;
        for (const el of document.querySelectorAll('[data-testid="chat-composer"], [data-testid="chat-approval-dock"], [data-testid="slash-menu"]')) {
          const box = el.getBoundingClientRect();
          if (box.height > 0 && box.top < own.bottom - 0.5 && box.bottom > own.top) win.met.push([el.getAttribute('data-testid'), box.top, own.bottom]);
        }
      }
      // After the observers of the frame, before the next one.
      requestAnimationFrame(() => setTimeout(look));
    };
    look();
  });

  const idle = await top();
  const input = page.getByTestId('chat-composer-input');
  await input.fill('one\ntwo\nthree\nfour');
  await expect.poll(top).toBeLessThan(idle);
  await input.fill('/');
  await expect(page.getByTestId('slash-menu')).toBeVisible();
  expect(await collisions(page)).toEqual([]);
  await input.fill('');
  await expect.poll(top).toBe(idle);

  await page.evaluate(() => (window as any).__SET_VISUAL_VIEWPORT__(480));
  await expect.poll(top).toBeLessThan(idle - 300);
  expect(await collisions(page)).toEqual([]);
  await page.evaluate(() => (window as any).__SET_VISUAL_VIEWPORT__(844));
  await expect.poll(top).toBe(idle);

  await page.evaluate((call) => {
    const send = (seq: number, data: any) => (window as any).__MOBILE_TEST__.emitEvent({ kind: 'remote_event', payload: { host_id: 'host-studio', seq,
      event: { event: 'acp_event', data: { session_id: 'acp-extra-2', seq, payload: { sessionId: 'acp-extra-2', seq, ...data } } } } });
    send(20, { kind: 'tool', call });
    send(21, { kind: 'pending', pending: ['req-new'] });
  }, { ...command('req-new'), id: 'tool-new', callId: 'call-new' });
  await expect(page.getByTestId('approve-once-req-new')).toBeVisible();
  await expect(toast).toBeVisible();
  expect(await collisions(page)).toEqual([]);
  await expect.poll(() => page.evaluate(() => (window as any).frames)).toBeGreaterThan(10);
  const seen = await page.evaluate(() => ({ met: (window as any).met, error: (window as any).seen }));
  expect(seen.met).toEqual([]);
  expect([...errors, ...(seen.error ? [seen.error] : [])]).toEqual([]);
});

test('with the keyboard open on a small phone a long English message leaves the text of a new session free', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await open(page, 'en', 'acp_respond_permission', { mockVisualViewport: true });
  await failAfterLeaving(page, 'en', () => page.getByTestId('home-new-chat-fab').click());
  await page.evaluate(() => (window as any).__SET_VISUAL_VIEWPORT__(340));
  await expect(page.getByTestId('new-chat-submit-btn')).toBeInViewport();
  const boxes = await page.evaluate(() => {
    const box = (el: Element) => { const { top, bottom } = el.getBoundingClientRect(); return { top, bottom }; };
    return {
      toast: box(document.querySelector('[data-testid="mobile-toast"]')!),
      room: box(document.querySelector('[data-testid="new-chat-prompt-input"]')!.closest('[data-toast-room]')!),
      start: box(document.querySelector('[data-testid="new-chat-submit-btn"]')!),
    };
  });
  // What is left of the text ends above the message, and the message above the button.
  expect(boxes.room.bottom).toBeLessThanOrEqual(boxes.toast.top);
  expect(boxes.toast.bottom).toBeLessThanOrEqual(boxes.start.top);
});

test('the list of several requests keeps its confirmation free of a message', async ({ page }) => {
  await open(page, 'en', 'acp_respond_permission', { extraSessions: 0, extraWaiting: 0,
    snapshot: { pending: ['req-main', 'req-two', 'req-three'] },
    timeline: ['req-main', 'req-two', 'req-three'].map((id) => ({ ...command(id), id: `tool-${id}`, callId: `call-${id}` })) });
  await row(page, 'acp-main').click();
  await page.waitForTimeout(350);
  await page.getByTestId('approve-once-req-main').click();
  // Another device settles it meanwhile, so the failure comes as a message.
  await page.waitForFunction(() => Boolean((window as any).finish));
  await page.evaluate(() => (window as any).__MOBILE_TEST__.emitEvent({ kind: 'remote_event', payload: { host_id: 'host-studio', seq: 20,
    event: { event: 'acp_event', data: { session_id: 'acp-main', seq: 20, payload: { sessionId: 'acp-main', seq: 20, kind: 'pending', pending: ['req-two', 'req-three'] } } } } }));
  await finish(page, { code: 'invalid_request', message: LONG.en });
  await expect(page.getByTestId('mobile-toast')).toBeVisible();
  await page.getByTestId('approval-more').click();
  await page.getByTestId('approval-more-allow-all').click();
  const confirm = page.getByTestId('batch-preview-confirm-btn');
  await expect(confirm).toBeVisible();
  const [toast, button] = [(await page.getByTestId('mobile-toast').boundingBox())!, (await confirm.boundingBox())!];
  expect(toast.y + toast.height).toBeLessThanOrEqual(button.y);
});

for (const [width, height] of SIZES) {
  test(`the end of the conversation stays above a long message at ${width}x${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await open(page, 'en', 'acp_respond_permission');
    await failAfterLeaving(page, 'en', () => row(page, 'acp-extra-2').click());
    const gap = () => page.evaluate(() => {
      const list = document.querySelector('[data-testid="chat-scroll-container"]')!;
      const toast = document.querySelector('[data-testid="mobile-toast"]')!.getBoundingClientRect();
      const fromEnd = list.scrollHeight - list.clientHeight - list.scrollTop;
      return list.getBoundingClientRect().bottom <= toast.top && fromEnd <= 1;
    });
    await expect.poll(gap).toBe(true);
    // The conversation takes the room back and is still at its end.
    const size = () => page.getByTestId('chat-scroll-container').evaluate((list) => list.clientHeight);
    const before = await size();
    await page.getByTestId('mobile-toast-close').click();
    await expect.poll(size).toBeGreaterThan(before);
    await expect.poll(() => page.getByTestId('chat-scroll-container')
      .evaluate((list) => list.scrollHeight - list.clientHeight - list.scrollTop)).toBeLessThanOrEqual(1);
  });
}
