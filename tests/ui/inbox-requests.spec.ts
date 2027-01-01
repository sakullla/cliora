import type { Page } from '@playwright/test';
import { agentMessage, installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';
import { installDesktopFeatureStubs } from './fixtures';
import { expect, test } from './sharedPage';

const allow = { optionId: 'yes', name: 'Allow once', kind: 'allow_once' };
const deny = { optionId: 'no', name: 'Deny once', kind: 'reject_once' };
type Item = ReturnType<typeof toolItem>;
type TestWindow = Window & {
  __acpTest: { answers: string[][]; failPermissionRequests: Record<string, string> };
  __acpReleasePermission(): void;
  __acpSessionState(id: string, patch: Record<string, unknown>): void;
};

function ask(id: string, input: unknown, extra: Record<string, unknown> = {}, permission: Record<string, unknown> = {}) {
  return toolItem(id, {
    title: 'Step ' + id, toolKind: 'execute', rawInput: typeof input === 'string' ? input : JSON.stringify(input),
    permission: { requestId: id, turnId: 'turn-1', options: [allow, deny], ...permission }, ...extra,
  });
}
const run = (id: string) => ask(id, { command: 'npm run ' + id });

async function openInbox(page: Page, timeline: Item[], config: Record<string, unknown> = {}, names?: string[]) {
  await installAcpMock(page, {
    ...config,
    conversations: [
      snapshot({ id: 'front', info: { title: 'Front session', updatedAt: null, usage: null }, timeline: [agentMessage('m1', 'Current conversation')] }),
      snapshot({ id: 'back', state: 'waiting_permission', info: { title: 'Back session', updatedAt: null, usage: null },
        pending: timeline.map((item) => item.callId), timeline }),
    ],
  });
  await installDesktopFeatureStubs(page);
  if (names) {
    await page.goto('/');
    await page.getByRole('navigation', { name: names[0] }).getByRole('button', { name: names[1], exact: true }).click();
  } else await openWorkbench(page);
  await expect(page.getByRole('log')).toContainText('Current conversation');
  await page.locator('[data-inbox-trigger]').first().click();
  await expect(page.locator('[data-global-inbox]')).toBeFocused();
}
const row = (page: Page, id: string) => page.locator(`[data-global-inbox] [data-inbox-request="${id}"]`);
const opener = (page: Page, id: string) => row(page, id).locator('[data-inbox-open]');
const answers = (page: Page) => page.evaluate(() => (window as unknown as TestWindow).__acpTest.answers);
/** The host publishes another state of the waiting session. */
async function publish(page: Page, timeline: Item[], seq: number) {
  await page.evaluate(({ items, next }) => (window as unknown as TestWindow).__acpSessionState('back', {
    timeline: items, pending: items.map((item) => item.callId), seq: next, state: items.length ? 'waiting_permission' : 'ready',
  }), { items: timeline, next: seq });
}
/** Two frames: every update that is on its way has been drawn, and moved the focus if it does. */
const settle = (page: Page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));

test('three requests are settled by keyboard, the session in front stays, and a failed one can be tried again', async ({ page }) => {
  await openInbox(page, [run('one'), run('two'), run('three')], { failPermissionRequests: { two: 'Blocked by host' } });
  const inbox = page.locator('[data-global-inbox]');
  await expect(inbox.locator('[data-inbox-counts]')).toHaveCount(0);
  await expect(inbox.locator('[data-inbox-keys]')).toHaveCount(0);
  await expect(row(page, 'one').locator('[data-request-content]')).toHaveAttribute('data-compact', 'true');
  await expect(row(page, 'one')).toContainText('Back session');
  await expect(row(page, 'one').locator('[data-request-field="command"] pre')).toHaveText('npm run one');
  await expect(inbox).not.toContainText('"command"');
  await expect(inbox).not.toContainText('0 条未读通知');
  // Without a current row the decision keys do nothing.
  await page.keyboard.press('ControlOrMeta+Enter');
  await page.keyboard.press('ArrowDown');
  await expect(opener(page, 'one')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(opener(page, 'two')).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(row(page, 'one')).toHaveCount(0);
  await expect(opener(page, 'two')).toBeFocused();
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(row(page, 'two').locator('[data-inbox-error]')).toContainText('Blocked by host');
  await expect(opener(page, 'two')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ControlOrMeta+Backspace');
  await expect(row(page, 'three')).toHaveCount(0);
  await expect(row(page, 'two').locator('[data-inbox-error]')).toBeVisible();
  await expect(opener(page, 'two')).toBeFocused();
  await page.evaluate(() => { (window as unknown as TestWindow).__acpTest.failPermissionRequests = {}; });
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(row(page, 'two')).toHaveCount(0);
  await expect(page.getByRole('log')).toContainText('Current conversation');
  await expect(page.locator('[data-session-id="front"]')).toHaveAttribute('aria-selected', 'true');
  expect(await answers(page)).toEqual([['back', 'one', 'yes'], ['back', 'two', 'yes'], ['back', 'three', 'no'], ['back', 'two', 'yes']]);
});

test('secrets, questions and hidden values cannot be approved by mouse or keyboard, and say why', async ({ page }) => {
  await openInbox(page, [
    ask('secret', { command: 'cliora-secret read canary-1' }),
    ask('question', { question: 'Use token: canary-2 ?' }, { title: 'Pick one' }, { userQuestion: true }),
    ask('masked', { command: 'curl -H "Authorization: Bearer canary-3-value" example.test' }),
  ]);
  const inbox = page.locator('[data-global-inbox]');
  await expect(inbox.locator('[data-inbox-inline-approve]')).toHaveCount(0);
  await expect(row(page, 'secret').locator('[data-inbox-jump-only]')).toContainText('密钥');
  await expect(row(page, 'question').locator('[data-inbox-jump-only]')).toContainText('问答');
  await expect(row(page, 'question').locator('[data-request-field="question"]').first()).toContainText('Pick one');
  await expect(row(page, 'masked').locator('[data-request-masked]')).toContainText('进入会话');
  for (const id of ['secret', 'question', 'masked']) {
    await opener(page, id).focus();
    await page.keyboard.press('ControlOrMeta+Enter');
    await expect(row(page, id).locator('[data-inbox-error]')).toBeVisible();
  }
  await expect(row(page, 'masked').locator('[data-inbox-error]')).toContainText('疑似密钥');
  await expect(row(page, 'masked').locator('[data-inbox-inline-deny]')).toBeEnabled();
  for (const id of ['secret', 'question']) {
    await opener(page, id).focus();
    await page.keyboard.press('ControlOrMeta+Backspace');
  }
  await settle(page);
  expect(await answers(page)).toEqual([]);
  // The session itself shows the request in full, which is why it has to be opened.
  await expect(inbox).not.toContainText('canary');
  await opener(page, 'question').focus();
  await page.keyboard.press('Enter');
  await expect(inbox).toHaveCount(0);
  await expect(page.locator('[data-session-id="back"]')).toHaveAttribute('aria-selected', 'true');
});

test('a command approval and a secret approval fit without scrolling or redundant chrome', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 860 });
  await openInbox(page, [
    ask('cmd', { command: 'npm run test:unit' }, { title: 'Run' }),
    ask('secret', { command: 'cliora-secret read canary-secret' }),
  ]);
  const inbox = page.locator('[data-global-inbox]');
  await expect(inbox.locator('[data-inbox-counts]')).toHaveCount(0);
  await expect(inbox.locator('[data-inbox-keys]')).toHaveCount(0);
  await expect(row(page, 'cmd').locator('[data-request-content]')).toHaveAttribute('data-compact', 'true');
  await expect(row(page, 'cmd').locator('[data-request-field="command"] pre')).toHaveText('npm run test:unit');
  await expect(row(page, 'cmd').locator('[data-inbox-inline-approve]')).toBeVisible();
  await expect(row(page, 'cmd').locator('[data-inbox-inline-deny]')).toBeVisible();
  await expect(row(page, 'secret').locator('[data-inbox-jump-only]')).toBeVisible();
  await expect(row(page, 'secret').locator('[data-inbox-inline-approve]')).toHaveCount(0);
  const bodyOverflows = await inbox.locator('[data-inbox-section="blocking"]').evaluate((node) => {
    const scroller = node.parentElement!;
    return scroller.scrollHeight > scroller.clientHeight + 1;
  });
  expect(bodyOverflows).toBe(false);
});

test('a held key answers one request, also when the system sends it as new presses', async ({ page }) => {
  await openInbox(page, [run('one'), run('two'), run('three')]);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.down('ControlOrMeta');
  await page.keyboard.down('Enter');
  await expect(opener(page, 'two')).toBeFocused();
  await page.keyboard.down('Enter');
  await page.evaluate(() => {
    const mac = /Mac/.test(navigator.platform);
    for (const key of ['Enter', 'Backspace']) {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, metaKey: mac, ctrlKey: !mac }));
    }
  });
  await page.keyboard.up('ControlOrMeta');
  // Enter alone, still held, would open the session that has the focus now.
  await page.keyboard.down('Enter');
  await settle(page);
  await expect(opener(page, 'two')).toBeFocused();
  expect(await answers(page)).toEqual([['back', 'one', 'yes']]);
  await page.keyboard.up('Enter');
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(row(page, 'two')).toHaveCount(0);
  // The same for the button: Enter approves, and held on it does not open the next session.
  await row(page, 'three').locator('[data-inbox-inline-deny]').focus();
  await page.keyboard.press('ControlOrMeta+Enter');
  await settle(page);
  expect(await answers(page)).toHaveLength(2);
});

test('text being composed and other input fields never decide', async ({ page }) => {
  await openInbox(page, [run('one')]);
  await page.keyboard.press('ArrowDown');
  await page.evaluate(() => {
    const mac = /Mac/.test(navigator.platform);
    const init = { key: 'Enter', bubbles: true, cancelable: true, metaKey: mac, ctrlKey: !mac };
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { ...init, isComposing: true }));
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { ...init, keyCode: 229 } as KeyboardEventInit));
    // A field inside the inbox, as a later version may have one.
    const field = document.createElement('input');
    document.querySelector('[data-inbox-row] [data-inbox-open]')!.append(field);
    field.dispatchEvent(new KeyboardEvent('keydown', init));
    field.remove();
  });
  await page.locator('textarea:visible').first().focus();
  await page.keyboard.press('ControlOrMeta+Enter');
  await settle(page);
  expect(await answers(page)).toEqual([]);
  await opener(page, 'one').focus();
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect.poll(() => answers(page)).toHaveLength(1);
});

test('a request that leaves or changes under the key hands the decision to no other one', async ({ page }) => {
  await openInbox(page, [run('one'), run('two'), run('three')]);
  await page.keyboard.press('ArrowDown');
  await publish(page, [run('two'), run('three')], 2);
  await expect(row(page, 'one')).toHaveCount(0);
  await expect(page.locator('[data-global-inbox]')).toBeFocused();
  await page.keyboard.press('ControlOrMeta+Enter');
  await settle(page);
  expect(await answers(page)).toEqual([]);
  // The arrow goes on from the place of the one that left.
  await page.keyboard.press('ArrowDown');
  await expect(opener(page, 'two')).toBeFocused();
  // The same request id with another command.
  await publish(page, [ask('two', { command: 'npm publish' }), run('three')], 3);
  await expect(row(page, 'two')).toContainText('npm publish');
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(row(page, 'two').locator('[data-inbox-error]')).toContainText('变化');
  expect(await answers(page)).toEqual([]);
  // The mouse button went down on the old command and comes up on the new one.
  await row(page, 'three').locator('[data-inbox-inline-approve]').hover();
  await page.mouse.down();
  await publish(page, [ask('two', { command: 'npm publish' }), ask('three', { command: 'rm three' })], 4);
  await expect(row(page, 'three')).toContainText('rm three');
  await page.mouse.up();
  await expect(row(page, 'three').locator('[data-inbox-error]')).toBeVisible();
  expect(await answers(page)).toEqual([]);
  // Read again, it can be answered.
  await opener(page, 'two').focus();
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect.poll(() => answers(page)).toEqual([['back', 'two', 'yes']]);
});

test('an answer that arrives late does not take the focus from the row the user went to', async ({ page }) => {
  await openInbox(page, [run('one'), run('two'), run('three')], { holdPermission: true });
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ControlOrMeta+Enter');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  // One answer at a time.
  await page.keyboard.press('ControlOrMeta+Enter');
  await page.evaluate(() => (window as unknown as TestWindow).__acpReleasePermission());
  await expect(row(page, 'one')).toHaveCount(0);
  await settle(page);
  await expect(opener(page, 'three')).toBeFocused();
  expect(await answers(page)).toEqual([['back', 'one', 'yes']]);
});

const LONG = { command: 'node scripts/build.mjs ' + '--flag value '.repeat(60) + '&& rm -rf out', cwd: '/srv/app', env: { MODE: 'release' },
  with_escalated_permissions: true, extra: { nested: [1, 2] } };

test('a request that arrived only in part is refused here or answered in its session', async ({ page }) => {
  await openInbox(page, [ask('cut', '{"command":"npm test && ' + 'x'.repeat(3970) + '…')]);
  const cut = row(page, 'cut');
  await expect(cut.locator('[data-request-incomplete]')).toContainText('不能在这里批准');
  await expect(cut.locator('[data-inbox-inline-approve]')).toHaveCount(0);
  await expect(cut.locator('[data-inbox-inline-deny]')).toBeVisible();
  await cut.locator('[data-inbox-open]').focus();
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(cut.locator('[data-inbox-error]')).toBeVisible();
  await expect(cut).toBeVisible();
});

test('long commands open in full, and other parameters are named', async ({ page }) => {
  await openInbox(page, [ask('long', LONG), ask('spoof', { command: 'echo \u202esafe\u202c' }), ask('broken', '{"command":"npm test"')]);
  const long = row(page, 'long');
  await expect(long.locator('[data-request-clipped]')).toBeVisible();
  await expect(long.locator('[data-request-field="command"]')).toContainText('rm -rf out');
  await expect(long.locator('[data-request-field="cwd"]')).toContainText('/srv/app');
  await expect(long.locator('[data-request-field="env"]')).toContainText('MODE=release');
  await expect(long.locator('[data-request-field="elevated"]')).toContainText('with_escalated_permissions');
  await expect(long.locator('[data-request-rest]')).toContainText('extra');
  await long.locator('[data-request-toggle]').click();
  await expect(long.locator('[data-request-field="command"] pre')).toHaveText(LONG.command);
  await expect(long.locator('[data-request-key="extra"]')).toBeVisible();
  await expect(row(page, 'spoof')).toContainText('⟨U+202E⟩safe');
  await expect(row(page, 'spoof').locator('[data-request-marked]')).toBeVisible();
  await expect(row(page, 'broken').locator('[data-request-field="raw"]')).toContainText('{"command":"npm test"');
});

test('unread parameters, a command in parts and other content are shown, and the unread one is refused here', async ({ page }) => {
  await openInbox(page, [
    ask('broken', '{"env":{"DB_PASSWORD_PROD":"canary-1"},"command":"npm test"'),
    ask('parts', { command: { program: 'rm', args: ['-rf', 'out'] } }, { title: 'Run it', content: [{ type: 'image', mimeType: 'image/png', mediaId: null }] }),
  ]);
  const broken = row(page, 'broken');
  await expect(broken.locator('[data-request-unread]')).toContainText('不能在这里批准');
  await expect(broken.locator('[data-request-field="raw"]')).toContainText('npm test');
  await expect(broken).not.toContainText('canary');
  await expect(broken.locator('[data-inbox-inline-approve]')).toHaveCount(0);
  await expect(broken.locator('[data-inbox-inline-deny]')).toBeVisible();
  const parts = row(page, 'parts');
  await expect(parts.locator('[data-request-field="title"]')).toContainText('Run it');
  await expect(parts.locator('[data-request-field="command"]')).toContainText('rm');
  await expect(parts.locator('[data-request-field="command"]')).toContainText('out');
  await parts.locator('[data-request-toggle]').click();
  await expect(parts.locator('[data-request-field="command"]')).toContainText('-rf');
  await expect(parts.locator('[data-request-field="image"]')).toContainText('图片');
  await opener(page, 'broken').focus();
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(broken.locator('[data-inbox-error]')).toBeVisible();
  expect(await answers(page)).toEqual([]);
});

// CLIORA_LAYOUT_SCAN=<folder> covers every width, theme, language and density, with a picture of each.
const scanFolder = process.env.CLIORA_LAYOUT_SCAN;
const layouts = scanFolder
  ? [720, 900, 1360, 1920, 2560].flatMap((width) => (['light', 'dark'] as const).flatMap((theme) => ['zh', 'en'].flatMap((language) =>
    ['compact', 'standard', 'relaxed'].map((density) => ({ width, theme, language, density })))))
  : [
    { width: 720, theme: 'light' as const, language: 'zh', density: 'standard' },
    { width: 720, theme: 'dark' as const, language: 'en', density: 'relaxed' },
    { width: 1360, theme: 'dark' as const, language: 'en', density: 'compact' },
  ];
for (const { width, theme, language, density } of layouts) {
  test(`the inbox fits: ${width} ${theme} ${language} ${density}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript((values) => {
      localStorage.setItem('cliora:language', values.language);
      localStorage.setItem('cliora:interface-density', values.density);
    }, { language, density });
    await openInbox(page, [run('one'), ask('broken', '{"env":{"DB_PASSWORD_PROD":"canary"},"command":"npm test"', { content: [{ type: 'image', mimeType: 'image/png', mediaId: null }] }), ask('long', LONG), ask('secret', 'read_secret x'), ask('q', { question: 'Which one?' }, {}, { userQuestion: true })],
      { theme }, language === 'en' ? ['Pages', 'Workbench'] : undefined);
    await expect(page.locator('html')).toHaveAttribute('data-density', density);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    if (scanFolder) {
      await page.keyboard.press('ArrowDown');
      await page.screenshot({ path: `${scanFolder}/inbox-${width}-${theme}-${language}-${density}.png` });
    }
    await row(page, 'long').locator('[data-request-toggle]').click();
    const wide = await page.locator('[data-global-inbox]').evaluate((panel) => {
      const box = panel.getBoundingClientRect();
      return [...panel.querySelectorAll('*')].filter((node) => {
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && (rect.right > box.right + 0.5 || rect.left < box.left - 0.5
          || (node.matches('pre, button, dl, li') && node.scrollWidth > node.clientWidth + 1));
      }).map((node) => node.outerHTML.slice(0, 120)).concat(box.right > innerWidth || box.left < 0 || box.bottom > innerHeight ? ['panel'] : []);
    });
    expect(wide).toEqual([]);
  });
}
