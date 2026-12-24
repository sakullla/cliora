import type { Page } from '@playwright/test';
import { expect, freshPage, test } from './sharedPage';
import { installPlatformFixture, installWorkbenchMock } from './workbenchMock';

// Invented screens around the status-line wording Antigravity ships. The fake clock makes pauses
// of several seconds exact, whatever the load of the machine.
const AGENT = 'agy';
const working = (step: string) => `${step}\r\n> \r\nesc to cancel`;
const resting = 'All done.\r\n> \r\n? for shortcuts';
const approval = 'Run this command?\r\n  make example\r\n> 1. Yes, allow once\r\n  2. No, deny\r\nesc to cancel';
const clock = freshPage('uses page.clock');

type Recorder = { tasks: string[]; inbox: string[] };

async function send(page: Page, text: string, id = AGENT) {
  await page.evaluate(({ text, id }) => (window as unknown as { __output: (text: string, id: string) => void }).__output(text, id), { text, id });
  // Write batch, hidden-terminal parse and screen read.
  await page.clock.runFor(700);
}

const paint = (page: Page, screen: string, id = AGENT) => send(page, `\x1b[2J\x1b[H${screen}`, id);
const row = (page: Page, id = AGENT) => page.locator(`[data-drag-id="${id}"]`);

async function open(page: Page, toolId = 'antigravity') {
  await installPlatformFixture(page);
  await page.clock.install();
  await page.addInitScript(({ id, toolId }) => Object.assign(window, {
    __moreSessions: [{ id, toolId, projectId: null, directory: 'C:/example', mode: 'normal', running: true, exitCode: null, startedAt: Date.now() }],
  }), { id: AGENT, toolId });
  await installWorkbenchMock(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect(row(page)).toBeVisible();
  // Let the replayed history settle before anything is recorded.
  await page.clock.runFor(20_000);
}

async function record(page: Page) {
  await page.evaluate((id) => {
    const seen: Recorder = { tasks: [], inbox: [] };
    const push = (list: string[], value: string) => { if (list.at(-1) !== value) list.push(value); };
    const read = () => {
      push(seen.tasks, document.querySelector(`[data-drag-id="${id}"]`)?.getAttribute('data-task') ?? 'none');
      push(seen.inbox, document.querySelector('[data-inbox-count]')?.getAttribute('data-inbox-count') ?? '0');
    };
    read();
    new MutationObserver(read).observe(document.body, { subtree: true, childList: true, attributes: true });
    Object.assign(window, { __seen: seen });
  }, AGENT);
}
const seen = (page: Page) => page.evaluate(() => (window as unknown as { __seen: Recorder }).__seen);

test('a hidden agent that pauses for seconds stays working and reminds once', clock, async ({ page }) => {
  await open(page);
  await record(page);
  for (let step = 0; step < 5; step += 1) {
    await paint(page, working(`step ${'abcde'[step]}`));
    await page.clock.runFor(4000);
  }
  await expect(row(page)).toHaveAttribute('data-task', 'working');
  expect(await seen(page)).toEqual({ tasks: ['unknown', 'working'], inbox: ['0'] });
  await paint(page, resting);
  await expect(row(page)).toHaveAttribute('data-task', 'unknown');
  await page.clock.runFor(20_000);
  expect(await seen(page)).toEqual({ tasks: ['unknown', 'working', 'unknown'], inbox: ['0', '1'] });
});

test('done reports between steps do not interrupt a screen that is still working', clock, async ({ page }) => {
  await open(page);
  await paint(page, working('step') + '\x1b]7501;state=working\x07');
  await expect(row(page)).toHaveAttribute('data-task', 'working');
  await record(page);
  for (let step = 0; step < 4; step += 1) {
    await send(page, '\x1b]7501;state=done\x07');
    await page.clock.runFor(2000);
    await send(page, '\x1b]7501;state=working\x07');
  }
  expect(await seen(page)).toEqual({ tasks: ['working'], inbox: ['0'] });
  await send(page, '\x1b]7501;state=blocked:kind=permission\x07');
  await expect(row(page)).toHaveAttribute('data-task', 'needsYou');
  await send(page, '\x1b]7501;state=error\x07');
  await expect(row(page)).toHaveAttribute('data-task', 'error');
  await paint(page, resting + '\x1b]7501;state=done\x07');
  await expect(row(page)).toHaveAttribute('data-task', 'unknown');
});

test('an approval replaces working at once, and the answered turn works again', clock, async ({ page }) => {
  await open(page);
  await paint(page, working('step'));
  await expect(row(page)).toHaveAttribute('data-task', 'working');
  await paint(page, approval);
  await expect(row(page)).toHaveAttribute('data-task', 'needsYou');
  await page.clock.runFor(10_000);
  await expect(row(page)).toHaveAttribute('data-task', 'needsYou');
  await paint(page, working('next'));
  await expect(row(page)).toHaveAttribute('data-task', 'working');
});

test('a submitted prompt works as soon as the status line says so', clock, async ({ page }) => {
  await open(page);
  await row(page).click();
  await paint(page, resting);
  await expect(row(page)).toHaveAttribute('data-task', 'unknown');
  await page.locator('.xterm-helper-textarea:visible').focus();
  await page.keyboard.type('go');
  await page.keyboard.press('Enter');
  await paint(page, working('Thinking...'));
  await expect(row(page)).toHaveAttribute('data-task', 'working');
});

for (const visible of [false, true]) test(`a ${visible ? 'visible' : 'hidden'} process that exits silently is not left working after it comes back`, clock, async ({ page }) => {
  await open(page);
  if (visible) await row(page).click();
  await paint(page, working('step'));
  await expect(row(page)).toHaveAttribute('data-task', 'working');
  const state = (running: boolean) => page.evaluate(({ id, running }) => (window as unknown as { __sessionState: (id: string, patch: object) => void }).__sessionState(id, { running, exitCode: running ? null : 0 }), { id: AGENT, running });
  await state(false);
  await expect(row(page)).toHaveAttribute('data-task', 'ended');
  await state(true);
  await expect(row(page)).toHaveAttribute('data-task', 'unknown');
});

test('another CLI settles quickly after one burst and stops flipping while it keeps pausing', clock, async ({ page }) => {
  await open(page, 'claude_code');
  await record(page);
  await send(page, 'single\r\n');
  await expect(row(page)).toHaveAttribute('data-task', 'working');
  await page.clock.runFor(1600);
  await expect(row(page)).toHaveAttribute('data-task', 'unknown');
  await page.clock.runFor(20_000);
  await record(page);
  for (let step = 0; step < 8; step += 1) {
    await send(page, `step ${step}\r\n`);
    await page.clock.runFor(2500);
  }
  await page.clock.runFor(10_000);
  await expect(row(page)).toHaveAttribute('data-task', 'unknown');
  expect((await seen(page)).tasks).toEqual(['unknown', 'working', 'unknown', 'working', 'unknown', 'working', 'unknown']);
});

const inbox = (page: Page) => page.locator(`[data-inbox-count]`);
const change = (page: Page, patch: object) => page.evaluate(({ id, patch }) => (window as unknown as { __sessionState: (id: string, patch: object) => void }).__sessionState(id, patch), { id: AGENT, patch });

async function workInView(page: Page, screen = working('step')) {
  await open(page);
  await row(page).click();
  await paint(page, screen);
  await expect(row(page)).toHaveAttribute('data-task', 'working');
}

/** A turn keeps drawing: this CLI's working screen is doubted after standing still for 15 seconds. */
async function keepWorking(page: Page) {
  for (let step = 0; step < 5; step += 1) { await paint(page, working(`step ${'abcde'[step]}`)); await page.clock.runFor(4000); }
}

for (const end of ['screen', 'report'] as const) {
  test(`a turn that began in view and ends in the background reminds once (${end})`, clock, async ({ page }) => {
    // The second case has no recognizable screen, only the program's own report.
    await workInView(page, end === 'screen' ? undefined : 'custom layout\x1b]7501;state=working\x07');
    if (end === 'screen') await keepWorking(page); else await page.clock.runFor(20_000);
    await row(page, 's1').click();
    await page.clock.runFor(2000);
    await expect(inbox(page)).toHaveCount(0);
    await record(page);
    if (end === 'screen') await paint(page, resting); else await send(page, '\x1b]7501;state=done\x07');
    await expect(row(page)).toHaveAttribute('data-task', 'unknown');
    await page.clock.runFor(5000);
    expect(await seen(page)).toEqual({ tasks: ['working', 'unknown'], inbox: ['0', '1'] });
    // Once handled, a repaint of the same resting screen does not bring it back.
    await page.locator('[data-inbox-trigger]').first().click();
    await page.locator(`[data-inbox-mark-read="${AGENT}"]`).click();
    await expect(inbox(page)).toHaveCount(0);
    await paint(page, resting);
    await page.clock.runFor(5000);
    await expect(inbox(page)).toHaveCount(0);
  });
}

test('a turn that ends in view does not remind, also after leaving and a repaint', clock, async ({ page }) => {
  await workInView(page);
  await paint(page, resting);
  await expect(row(page)).toHaveAttribute('data-task', 'unknown');
  await row(page, 's1').click();
  await paint(page, resting);
  await page.clock.runFor(5000);
  await expect(inbox(page)).toHaveCount(0);
});

test('switching away and back, or losing the transport, ends no turn', clock, async ({ page }) => {
  await workInView(page);
  await record(page);
  for (const id of ['s1', AGENT, 's1']) { await row(page, id).click(); await page.clock.runFor(3000); }
  expect(await seen(page)).toEqual({ tasks: ['working'], inbox: ['0'] });
  // Disconnected, not confirmed as ended: the remote CLI may still be working.
  await change(page, { running: false, exitCode: null, projectId: 'remote:example', remoteSessionId: 'example', connectionState: 'disconnected' });
  await expect(page.locator(`[data-pane-session="${AGENT}"][data-running]`)).toHaveCount(0);
  await page.clock.runFor(5000);
  await expect(inbox(page)).toHaveCount(0);
});

test('a background exit reminds at most once', clock, async ({ page }) => {
  await workInView(page);
  await row(page, 's1').click();
  await record(page);
  await page.evaluate((id) => (window as unknown as { __exit: (code: number, id: string) => void }).__exit(0, id), AGENT);
  await expect(row(page)).toHaveAttribute('data-task', 'ended');
  await page.clock.runFor(5000);
  expect((await seen(page)).inbox).toEqual(['0', '1']);
});

test('an unnumbered question with a cancel hint needs a person at once', clock, async ({ page }) => {
  await open(page);
  await paint(page, working('step'));
  await paint(page, 'Question 1/2: Which color?\r\n  Blue\r\n  Green\r\nesc to cancel');
  await expect(row(page)).toHaveAttribute('data-task', 'needsYou');
});

// The session stays selected in the workbench while the user reads another page. The session panel
// is not mounted there; the hidden workbench keeps the inbox count, which is what it reports.
const goTo = (page: Page, name: string) => page.getByRole('navigation', { name: '页面' }).getByRole('button', { name, exact: true }).click();

for (const end of ['screen', 'report'] as const) {
  test(`a selected session that ends its turn behind another page reminds once (${end})`, clock, async ({ page }) => {
    await workInView(page, end === 'screen' ? undefined : 'custom layout\x1b]7501;state=working\x07');
    if (end === 'screen') await keepWorking(page); else await page.clock.runFor(20_000);
    await goTo(page, '首页');
    await page.clock.runFor(2000);
    await expect(inbox(page)).toHaveCount(0);
    await record(page);
    if (end === 'screen') await paint(page, resting); else await send(page, '\x1b]7501;state=done\x07');
    await expect(inbox(page)).toHaveAttribute('data-inbox-count', '1');
    await page.clock.runFor(5000);
    await paint(page, end === 'screen' ? resting : 'custom layout');
    await page.clock.runFor(5000);
    expect((await seen(page)).inbox).toEqual(['0', '1']);
    // Coming back shows the session itself, which settles the reminder.
    await goTo(page, '工作台');
    await expect(row(page).getByRole('tab')).toHaveAttribute('aria-selected', 'true');
    await expect(inbox(page)).toHaveCount(0);
  });
}

test('a bell behind another page asks for the selected session, in view it does not', clock, async ({ page }) => {
  await workInView(page);
  await page.locator('.xterm-helper-textarea:visible').focus();
  await send(page, '\x07');
  await expect(inbox(page)).toHaveCount(0);
  await goTo(page, '首页');
  await send(page, '\x07');
  await expect(inbox(page)).toHaveAttribute('data-inbox-count', '1');
  await goTo(page, '工作台');
  await expect(row(page)).not.toHaveAttribute('data-attention');
  await expect(inbox(page)).toHaveCount(0);
});

test('a CLI that only animates its title shows the moving mark, a still one does not', clock, async ({ page }) => {
  await open(page, 'claude_code');
  const mark = row(page).locator('[data-rail-moving-glyph]');
  const title = (glyph: string) => send(page, `\x1b]0;${glyph} prune the hedge\x07`);
  await title('\u2733');
  await page.clock.runFor(10_000);
  await expect(row(page).locator('strong')).toHaveText(/^prune the hedge$/);
  await expect(mark).toHaveCount(0);
  // Only the window title moves: the screen says nothing, so the task stays unclaimed.
  for (const glyph of ['\u280b', '\u2819', '\u2839']) await title(glyph);
  await expect(row(page)).toHaveAttribute('data-task', 'unknown');
  await expect(mark).toHaveText('\u2839');
  await expect(row(page).locator('strong')).toHaveText(/^prune the hedge$/);
  await page.clock.runFor(5000);
  await expect(mark).toHaveCount(0);
});

for (const kept of ['pinned', 'starred'] as const) {
  test(`the moving title mark takes the place of a ${kept} mark, so a row has two icons at most`, clock, async ({ page }) => {
    await page.addInitScript(({ id, kept }) => {
      if (kept === 'pinned') localStorage.setItem('cliora:workbench-rail-arrange', JSON.stringify({ pinned: [id], order: [] }));
      else localStorage.setItem('cliora:workbench-task-stars:v1', JSON.stringify([JSON.stringify(['local', id])]));
    }, { id: AGENT, kept });
    await open(page, 'claude_code');
    const icons = row(page).getByRole('tab').locator('[data-rail-icon], [data-rail-moving-glyph], [data-rail-pinned], [data-rail-starred], [data-activity-icon]').filter({ visible: true });
    const keep = row(page).locator(`[data-rail-${kept}]`);
    await expect(keep).toBeVisible();
    await expect(icons).toHaveCount(2);
    for (const glyph of ['\u280b', '\u2819', '\u2839']) await send(page, `\x1b]0;${glyph} prune the hedge\x07`);
    await expect(row(page).locator('[data-rail-moving-glyph]')).toBeVisible();
    await expect(keep).toBeHidden();
    await expect(icons).toHaveCount(2);
    // It comes back once the title stands still.
    await page.clock.runFor(5000);
    await expect(keep).toBeVisible();
    await expect(icons).toHaveCount(2);
  });
}

const commitMessage = 'Enter a commit message\r\n> \r\nesc to cancel';
const longList = '  main\r\n  release\r\n  Load more branches...\r\nesc to cancel';
for (const [kind, screen] of Object.entries({ commitMessage, longList })) for (const start of ['hidden', 'in view'] as const) {
  test(`a prompt that looks like work asks for the user within seconds (${kind}, ${start})`, clock, async ({ page }) => {
    if (start === 'hidden') await open(page); else await workInView(page);
    if (start === 'hidden') await paint(page, working('step')); else await row(page, 's1').click();
    await paint(page, screen);
    await page.clock.runFor(16_000);
    await expect(row(page)).toHaveAttribute('data-task', 'unknown');
    await expect(inbox(page)).toHaveAttribute('data-inbox-count', '1');
  });
}

test('a CLI without reports that ends in the background reminds once, whoever started the work', clock, async ({ page }) => {
  await open(page, 'claude_code');
  await row(page).click();
  for (let step = 0; step < 6; step += 1) { await send(page, `front ${step}\r\n`); await page.clock.runFor(1700); }
  await row(page, 's1').click();
  await record(page);
  for (let step = 0; step < 6; step += 1) { await send(page, `back ${step}\r\n`); await page.clock.runFor(1700); }
  await page.clock.runFor(20_000);
  await expect(row(page)).toHaveAttribute('data-task', 'unknown');
  expect((await seen(page)).inbox).toEqual(['0', '1']);
});

for (const rest of ['All done.\r\n> \r\n? for shortcuts', 'Pick a branch\r\n> main\r\n  release\r\n? for shortcuts']) {
  test(`a new resting screen in the background reminds (${rest.slice(0, 8)})`, clock, async ({ page }) => {
    await workInView(page, 'step\r\n> a draft\r\nesc to cancel');
    await row(page, 's1').click();
    await page.clock.runFor(9000);
    await expect(inbox(page)).toHaveCount(0);
    await paint(page, rest);
    await expect(inbox(page)).toHaveAttribute('data-inbox-count', '1');
    await page.clock.runFor(20_000);
    await expect(inbox(page)).toHaveAttribute('data-inbox-count', '1');
  });
}

test('an end the user has seen is not reminded of after switching away', clock, async ({ page }) => {
  await open(page, 'claude_code');
  await row(page).click();
  await page.locator('.xterm-helper-textarea:visible').focus();
  await page.keyboard.press('Enter');
  await send(page, 'answer\x1b]7501;state=working\x07');
  await send(page, '\x1b]7501;state=done\x07');
  await row(page, 's1').click();
  await page.clock.runFor(20_000);
  await expect(inbox(page)).toHaveCount(0);
  // Ended in the background: reminded once, looked at for a moment, and not again.
  await send(page, 'more\x1b]7501;state=working\x07');
  await send(page, 'end\x1b]7501;state=done\x07');
  await expect(inbox(page)).toHaveAttribute('data-inbox-count', '1');
  await row(page).click();
  await page.clock.runFor(100);
  await row(page, 's1').click();
  await page.clock.runFor(20_000);
  await expect(inbox(page)).toHaveCount(0);
});

test('a clock in the status line does not hide a prompt that looks like work', clock, async ({ page }) => {
  await open(page);
  await paint(page, working('step'));
  for (let second = 0; second < 30; second += 5) { await paint(page, `${commitMessage}\r\nclock 10:00:${10 + second}`); await page.clock.runFor(4300); }
  await expect(row(page)).toHaveAttribute('data-task', 'unknown');
  await expect(inbox(page)).toHaveAttribute('data-inbox-count', '1');
});

for (const [kind, body, title] of [['title', 'custom layout', true], ['silent tool', 'Working (esc to interrupt)', false]] as const) {
  test(`Codex keeps working while its text stands still (${kind})`, clock, async ({ page }) => {
    await open(page, 'codex');
    await record(page);
    await send(page, `${title ? '\x1b]0;\u280b task\x07' : ''}${body}`);
    for (let second = 0; second < 40; second += 1) {
      if (title) await send(page, `\x1b]0;${'\u280b\u2819\u2839'[second % 3]} task\x07`);
      await page.clock.runFor(title ? 300 : 1000);
    }
    await expect(row(page)).toHaveAttribute('data-task', 'working');
    expect((await seen(page)).inbox).toEqual(['0']);
  });
}
