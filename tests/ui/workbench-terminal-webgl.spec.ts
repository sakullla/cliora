import { expect, test, type Page } from '@playwright/test';
import {
  hiddenCursorOutput,
  installPlatformFixture,
  installWorkbenchMock,
  resetWrites,
  writeLog,
  writes,
} from './workbenchMock';

async function openFindViaStageMenu(page: Page) {
  await page.locator('[data-tool="more"]').click();
  const root = page.locator('[data-workbench-menu="root"]');
  await expect(root).toBeVisible();
  await root.locator('[data-stage-menu-find]').click();
}

test.beforeEach(async ({ page }) => {
  await installPlatformFixture(page);
});

const requireSoftwareGpu = () => test.beforeEach(({}, testInfo) => {
  expect(testInfo.project.name, 'WebGL groups must run in the terminal-gpu project').toBe('terminal-gpu');
});

test.describe('product WebGL input integration', () => {
  requireSoftwareGpu();
  test('IME commit insertText is sent once and intentional repeated input remains intact', async ({ page }) => {
    await page.addInitScript(() => Object.defineProperty(navigator, 'webdriver', { get: () => false }));
    await installWorkbenchMock(page);
    await page.goto('/');
    await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
    const input = page.locator('.xterm-helper-textarea:visible');
    await input.focus();
    expect(await input.evaluate(node => {
      const style = getComputedStyle(node);
      return { border: style.borderWidth, boxShadow: style.boxShadow };
    })).toEqual({ border: '0px', boxShadow: 'none' });
    await resetWrites(page);
    const commit = async () => {
      await input.evaluate(node => {
        const textarea = node as HTMLTextAreaElement;
        textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        textarea.value += '覆盖';
        textarea.dispatchEvent(new CompositionEvent('compositionupdate', { data: '覆盖', bubbles: true }));
        // Candidate selection can happen with the mouse, after keyup cleared
        // xterm's keyDownSeen. WebView2 may commit it as insertText.
        textarea.dispatchEvent(new KeyboardEvent('keyup', { key: 'Process', keyCode: 229, bubbles: true }));
        textarea.dispatchEvent(new CompositionEvent('compositionend', { data: '覆盖', bubbles: true }));
        textarea.dispatchEvent(new InputEvent('input', { data: '覆盖', inputType: 'insertText', composed: true, bubbles: true }));
      });
    };
    await commit();
    await expect.poll(async () => (await writes(page)).join('')).toBe('覆盖');
    await commit();
    await expect.poll(async () => (await writes(page)).join('')).toBe('覆盖覆盖');
    // Emoji input without composition must still use xterm's input fallback.
    await input.evaluate(node => node.dispatchEvent(new InputEvent('input', { data: '🙂', inputType: 'insertText', bubbles: true })));
    await expect.poll(async () => (await writes(page)).join('')).toBe('覆盖覆盖🙂');
  });

  // Reproduces evidence/user-reports/2026-11-09-ime-anchor-top-left.png: a full-screen TUI
  // hides the hardware cursor, parks it at 0,0, and draws its caret as a background block.
  test('hidden hardware cursor with a drawn background-block caret keeps the candidate on the caret cell', async ({ page }) => {
    await page.addInitScript(() => Object.defineProperty(navigator, 'webdriver', { get: () => false }));
    await installWorkbenchMock(page);
    await page.goto('/');
    await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
    const input = page.locator('.xterm-helper-textarea:visible');
    await input.focus();
    await hiddenCursorOutput(page, '\x1b[?1049h\x1b[2J\x1b[H\x1b[?25l\x1b[41m!\x1b[49m\x1b[3;1HQoder CLI 1.2.3\x1b[8;10H\x1b[44m \x1b[49m\x1b[1;1H');
    const measure = async () => input.evaluate(node => {
      const textarea = node as HTMLTextAreaElement;
      textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      const screen = textarea.closest('.xterm')?.querySelector('.xterm-screen');
      const screenRect = screen?.getBoundingClientRect();
      const placement = {
        top: Number.parseFloat(textarea.style.top),
        left: Number.parseFloat(textarea.style.left),
        screenHeight: screenRect?.height ?? 0,
      };
      textarea.dispatchEvent(new CompositionEvent('compositionend', { data: '', bubbles: true }));
      return placement;
    });
    const anchor = await measure();
    // The drawn block at row 8, column 10 — not the parked hardware cursor at 0,0.
    expect(anchor.top).toBeGreaterThan(40);
    expect(anchor.top).toBeLessThan(anchor.screenHeight);
    expect(anchor.left).toBeGreaterThan(30);
    // Once the block is gone, the last confirmed input point is kept, not the window origin.
    await hiddenCursorOutput(page, '\x1b[2J\x1b[H\x1b[3;1Hplain output only');
    expect(await measure()).toEqual(anchor);
  });

  test('a composition interrupted by blur or a session switch is never sent later or to the next session', async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => false });
      Object.assign(window, { __twoSessions: true });
    });
    await installWorkbenchMock(page);
    await page.goto('/');
    await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
    const first = page.locator('[data-pane-session="s1"] .xterm-helper-textarea');
    await expect(first).toBeVisible();
    await first.focus();
    await page.evaluate(() => { (window as unknown as { __writeLog: unknown[] }).__writeLog.length = 0; });
    const begin = (locator: typeof first, word: string) => locator.evaluate((node, word) => {
      const textarea = node as HTMLTextAreaElement;
      textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      textarea.value += word;
      textarea.dispatchEvent(new CompositionEvent('compositionupdate', { data: word, bubbles: true }));
    }, word);
    const finish = (locator: typeof first, word: string) => locator.evaluate((node, word) => {
      node.dispatchEvent(new CompositionEvent('compositionend', { data: word, bubbles: true }));
      node.dispatchEvent(new InputEvent('input', { data: word, inputType: 'insertText', composed: true, bubbles: true }));
    }, word);

    // Focus moves to the search field mid-composition; a late end must not type into the CLI.
    await begin(first, 'shengji');
    await page.getByRole('tab', { name: /Codex/ }).focus();
    await finish(first, 'shengji');
    await page.waitForTimeout(50);
    expect(await writeLog(page)).toEqual([]);

    // Switching sessions mid-composition: nothing reaches either session.
    await first.focus();
    await begin(first, '升级');
    await page.getByRole('tab', { name: /Claude Code/ }).click();
    const second = page.locator('[data-pane-session="s2"] .xterm-helper-textarea');
    await expect(second).toBeVisible();
    await finish(first, '升级');
    await page.waitForTimeout(50);
    expect(await writeLog(page)).toEqual([]);

    // The new session's own composition goes only to it, once.
    await second.focus();
    await begin(second, '审计');
    await finish(second, '审计');
    await expect.poll(() => writeLog(page)).toEqual([{ sessionId: 's2', text: '审计' }]);
  });
});


type RendererTimers = Window & { __heldGraceTimers: Map<number, () => void> };

function holdRendererTimers() {
  // A loaded machine can take longer than the 5 s grace period between two switches, and a rebuild
  // is then correct. Hold every 5 s timer so each switch counts as quick. The hidden terminal's
  // scrollback trim also waits 5 s, so a held timer alone does not show that the renderer's grace
  // period is 5 s; running the held timers after the switches does.
  const realSetTimeout = window.setTimeout.bind(window);
  const realClearTimeout = window.clearTimeout.bind(window);
  const held = new Map<number, () => void>();
  (window as unknown as RendererTimers).__heldGraceTimers = held;
  window.setTimeout = ((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
    if (delay !== 5000 || typeof handler !== 'function') return realSetTimeout(handler, delay, ...args);
    const id = realSetTimeout(() => {}, 0);
    held.set(id, () => handler(...args));
    return id;
  }) as typeof window.setTimeout;
  window.clearTimeout = ((id?: number) => {
    if (id !== undefined) held.delete(id);
    realClearTimeout(id);
  }) as typeof window.clearTimeout;
}

test.describe('session switching with the production renderer', () => {
  requireSoftwareGpu();
  test.use({
    deviceScaleFactor: 1.25,
  });

  test('switching warm WebGL terminals preserves the grid at the same layout and releases their contexts on exit', async ({ page }) => {
    type Grid = { sessionId: string; cols: number; rows: number; width: number; height: number; dpr: number };
    type RendererFixture = RendererTimers & { __gridFrames: Grid[]; __webglCreates: number };
    await page.addInitScript(holdRendererTimers);
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => false });
      const frames: Grid[] = [];
      Object.assign(window, {
        __twoSessions: true, __webglCreates: 0, __gridFrames: frames,
        __observeResize: (grid: Pick<Grid, 'sessionId' | 'cols' | 'rows'>) => {
          const host = document.querySelector(`[data-pane-session="${grid.sessionId}"] .xterm`)?.parentElement;
          if (!host) throw new Error('PTY resize without a terminal host');
          frames.push({ ...grid, width: host.clientWidth, height: host.clientHeight, dpr: devicePixelRatio });
        },
      });
      const original = HTMLCanvasElement.prototype.getContext;
      const created = new WeakSet<HTMLCanvasElement>();
      HTMLCanvasElement.prototype.getContext = function (kind: string, ...args: unknown[]) {
        const context = original.call(this, kind as any, ...args);
        if (kind === 'webgl2' && context && !created.has(this)) {
          created.add(this);
          (window as RendererFixture).__webglCreates++;
        }
        return context;
      } as typeof original;
    });
    await installWorkbenchMock(page);
    await page.goto('/');
    await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
    await page.evaluate(() => document.fonts.ready.then(() => {}));
    const canvas = (id: string) => page.locator(`[data-pane-session="${id}"] .xterm-screen canvas:not(.xterm-link-layer)`);
    const fittedGrid = async (id: string): Promise<Grid> => {
      await expect(canvas(id)).toBeVisible();
      const frame = await page.waitForFunction(session => {
        const host = document.querySelector(`[data-pane-session="${session}"] .xterm`)?.parentElement;
        const last = (window as RendererFixture).__gridFrames.findLast(grid => grid.sessionId === session);
        return host && last && host.clientWidth === last.width && host.clientHeight === last.height && last.dpr === devicePixelRatio ? last : null;
      }, id);
      const grid = await frame.jsonValue();
      await frame.dispose();
      return grid!;
    };

    const revealed = [await fittedGrid('s1')];
    const durations: number[] = [];
    for (const id of ['s2', 's1', 's2', 's1', 's2', 's1']) {
      durations.push(await page.evaluate(async session => {
        const start = performance.now();
        document.querySelector<HTMLButtonElement>(`[role="tab"][data-session-id="${session}"]`)!.click();
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
        return performance.now() - start;
      }, id));
      revealed.push(await fittedGrid(id));
    }
    const { frames, creates } = await page.evaluate(() => ({
      frames: (window as RendererFixture).__gridFrames, creates: (window as RendererFixture).__webglCreates,
    }));
    await test.info().attach('session-switch-cost', { body: JSON.stringify({ creates, durations, frames, revealed }), contentType: 'application/json' });
    expect(creates).toBe(2);
    // s2 is hidden and still warm. Its renderer must go exactly when the 5 s timers run: with a shorter
    // grace period it is already gone or stays, with a longer one it stays. Both counts are read in one
    // task, so no other timer can run between them.
    const warmCanvases = await page.evaluate(() => {
      const count = () => document.querySelectorAll('[data-pane-session="s2"] .xterm-screen canvas:not(.xterm-link-layer)').length;
      const before = count();
      const held = (window as unknown as RendererFixture).__heldGraceTimers;
      const due = [...held.values()];
      held.clear();
      for (const run of due) run();
      return { before, after: count() };
    });
    expect(warmCanvases, 'the 5 s grace timer releases the hidden renderer').toEqual({ before: 1, after: 0 });

    // Compare every PTY resize, including startup. A delayed workbench layout can
    // legitimately move from 1004×600 to 966×612; only an unchanged box must retain its grid.
    const geometry = (grid: Grid) => [grid.sessionId, grid.width, grid.height, grid.dpr].join(':');
    const byBox = new Map<string, Grid>();
    const lastSent = new Map<string, Grid>();
    for (const grid of frames) {
      const key = geometry(grid);
      const previous = lastSent.get(grid.sessionId);
      if (previous) expect(geometry(previous), 'another PTY resize with unchanged geometry').not.toBe(key);
      if (byBox.has(key)) expect(grid).toEqual(byBox.get(key));
      byBox.set(key, grid);
      lastSent.set(grid.sessionId, grid);
    }
    for (const id of ['s1', 's2']) {
      const visits = revealed.filter(grid => grid.sessionId === id).map(geometry);
      expect(new Set(visits).size, `expected a repeat visit at the same geometry for ${id}`).toBeLessThan(visits.length);
    }

    // A genuine viewport resize must still reach the PTY and fit the visible renderer.
    const before = revealed.at(-1)!;
    await page.setViewportSize({ width: 1100, height: 640 });
    await expect.poll(async () => (await fittedGrid('s1')).cols).toBeLessThan(before.cols);
    const after = await fittedGrid('s1');
    expect(after.width).toBeLessThan(before.width);
    expect(after.height).toBeLessThan(before.height);
    expect(after.rows).toBeLessThan(before.rows);
    await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '首页', exact: true }).click();
    await expect(page.locator('.xterm-screen canvas:not(.xterm-link-layer)')).toHaveCount(0);
  });

  test('leaving the workbench releases WebGL while retaining output and protocol replies', async ({ page }) => {
    await page.addInitScript(() => Object.defineProperty(navigator, 'webdriver', { get: () => false }));
    await installWorkbenchMock(page);
    await page.goto('/');
    const navigation = page.getByRole('navigation', { name: '页面' });
    const terminal = page.locator('[data-pane-session="s1"]');
    const canvas = terminal.locator('.xterm-screen canvas:not(.xterm-link-layer)');
    for (let cycle = 0; cycle < 3; cycle += 1) {
      await navigation.getByRole('button', { name: '工作台', exact: true }).click();
      await expect(canvas).toBeVisible();
      await expect(terminal.locator('textarea')).toBeEnabled();
      await navigation.getByRole('button', { name: '首页', exact: true }).click();
      await expect(canvas).toHaveCount(0);
      await expect(terminal.locator('textarea')).toBeDisabled();
      await expect(terminal.locator('[data-blink]')).toHaveCount(0);
      await resetWrites(page);
      await page.evaluate(cycle => (window as unknown as { __output: (text: string) => void }).__output(`\r\nhidden-output-${cycle}\r\n\x1b[?12h\x1b[6n`), cycle);
      await expect.poll(() => writes(page)).toContainEqual(expect.stringMatching(/^\x1b\[\d+;\d+R$/));
      await expect(canvas).toHaveCount(0);
    }
    await navigation.getByRole('button', { name: '工作台', exact: true }).click();
    await expect(canvas).toBeVisible();
    await openFindViaStageMenu(page);
    await page.getByRole('searchbox', { name: '在终端输出中查找…' }).fill('hidden-output-');
    await expect(page.getByRole('region', { name: '当前会话' })).toContainText('1 / 3');
    await page.keyboard.press('Escape');
    await terminal.locator('textarea').focus();
    await resetWrites(page);
    await page.keyboard.type('after-return');
    await expect.poll(async () => (await writes(page)).join('')).toBe('after-return');
  });
});
