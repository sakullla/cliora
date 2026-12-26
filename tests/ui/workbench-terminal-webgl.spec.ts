import { expect, test, type Page } from '@playwright/test';
import {
  hiddenCursorOutput,
  installPlatformFixture,
  installWorkbenchMock,
  readScroll,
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

  test('composition retains its text and anchor while the real renderer receives output', async ({ page }) => {
    await page.addInitScript(() => Object.defineProperty(navigator, 'webdriver', { get: () => false }));
    await installWorkbenchMock(page);
    await page.goto('/');
    await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
    await expect(page.locator('.xterm-screen canvas:not(.xterm-link-layer)')).toBeVisible();
    const textarea = page.locator('.xterm-helper-textarea:visible');
    await textarea.focus();
    await resetWrites(page);
    const before = await textarea.evaluate(input => {
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      (input as HTMLTextAreaElement).value = '你好7，';
      input.dispatchEvent(new CompositionEvent('compositionupdate', { data: '你好7，', bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Process', keyCode: 229, isComposing: true, bubbles: true }));
      return { left: (input as HTMLElement).style.left, top: (input as HTMLElement).style.top };
    });
    await page.evaluate(() => (window as unknown as { __output: (text: string) => void }).__output('\x1b[10;20Hbackground redraw'));
    await expect(textarea).toHaveValue('你好7，');
    expect(await textarea.evaluate(input => ({ left: (input as HTMLElement).style.left, top: (input as HTMLElement).style.top }))).toEqual(before);
    expect(await writes(page)).toEqual([]);
    await textarea.dispatchEvent('compositionend', { data: '你好7，' });
    await expect.poll(async () => (await writes(page)).join('')).toBe('你好7，');
    expect(await textarea.evaluate(input => document.activeElement === input)).toBe(true);
  });

  test('confirming an IME candidate sends each word once and keeps the candidate on the input cell', async ({ page }) => {
    await page.addInitScript(() => Object.defineProperty(navigator, 'webdriver', { get: () => false }));
    await installWorkbenchMock(page);
    await page.goto('/');
    await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
    const input = page.locator('.xterm-helper-textarea:visible');
    await input.focus();
    await resetWrites(page);
    const commit = (word: string, key: string, keyCode: number) => input.evaluate((node, payload) => {
      const textarea = node as HTMLTextAreaElement;
      textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      textarea.value += payload.word;
      textarea.dispatchEvent(new CompositionEvent('compositionupdate', { data: payload.word, bubbles: true }));
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: payload.key, keyCode: payload.keyCode, bubbles: true }));
      textarea.dispatchEvent(new CompositionEvent('compositionend', { data: payload.word, bubbles: true }));
      textarea.dispatchEvent(new InputEvent('input', { data: payload.word, inputType: 'insertText', bubbles: true }));
    }, { word, key, keyCode });
    await commit('升级', ' ', 32);
    await expect.poll(async () => (await writes(page)).join('')).toBe('升级');
    await commit('审计', '1', 49);
    await expect.poll(async () => (await writes(page)).join('')).toBe('升级审计');
    await commit('哈', ' ', 32);
    await commit('哈', ' ', 32);
    await expect.poll(async () => (await writes(page)).join('')).toBe('升级审计哈哈');

    await hiddenCursorOutput(page, '\x1b[?25l\x1b[3;1H\x1b[7mHIGHLIGHT\x1b[0m\x1b[8;10H\x1b[7m \x1b[0m\x1b[1;1H');
    const anchor = await input.evaluate(node => {
      const textarea = node as HTMLTextAreaElement;
      textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      const screen = textarea.closest('.xterm')?.querySelector('.xterm-screen');
      const screenRect = screen?.getBoundingClientRect();
      const style = getComputedStyle(textarea);
      return {
        top: Number.parseFloat(textarea.style.top),
        left: Number.parseFloat(textarea.style.left),
        screenHeight: screenRect?.height ?? 0,
        opacity: style.opacity,
        zIndex: textarea.style.zIndex,
      };
    });
    expect(anchor.opacity).toBe('1');
    expect(anchor.zIndex).not.toBe('-5');
    expect(anchor.screenHeight).toBeGreaterThan(80);
    // Row 8, column 10 of the hidden-cursor screen, not the parked hardware cursor at 0,0.
    expect(anchor.top).toBeGreaterThan(40);
    expect(anchor.top).toBeLessThan(anchor.screenHeight);
    expect(anchor.left).toBeGreaterThan(30);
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

  test('hidden cursor with no drawn caret anchors the candidate in the bottom-left prompt area, never the window origin', async ({ page }) => {
    await page.addInitScript(() => Object.defineProperty(navigator, 'webdriver', { get: () => false }));
    await installWorkbenchMock(page);
    await page.goto('/');
    await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
    const input = page.locator('.xterm-helper-textarea:visible');
    await input.focus();
    await hiddenCursorOutput(page, '\x1b[?1049h\x1b[2J\x1b[H\x1b[?25l\x1b[41m!\x1b[49m\x1b[3;1HQoder CLI 1.2.3\r\n\x1b[20;1H> 帮我改一个 bug');
    const anchor = await input.evaluate(node => {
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
    expect(anchor.screenHeight).toBeGreaterThan(80);
    // The prompt lives at the bottom-left of the viewport; the parked hardware cursor does not.
    expect(anchor.top).toBeGreaterThan(anchor.screenHeight / 2);
    expect(anchor.top).toBeLessThan(anchor.screenHeight);
    expect(anchor.left).toBeLessThan(20);
  });

  // The two orders below sent 升级升级 before the transaction rewrite (evidence/ime-before.json).
  // 30 ms only moves an event to a later task; it is a test interval, not a product threshold.
  test('candidate commits that span event turns send each confirmed word exactly once', async ({ page }) => {
    await page.addInitScript(() => Object.defineProperty(navigator, 'webdriver', { get: () => false }));
    await installWorkbenchMock(page);
    await page.goto('/');
    await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
    const input = page.locator('.xterm-helper-textarea:visible');
    await expect(page.locator('[data-ime-bridge]').first()).toHaveAttribute('data-ime-bridge', 'ready');
    await input.focus();
    const commit = (word: string, order: string, key = ' ', keyCode = 32) => input.evaluate(async (node, payload) => {
      const wait = () => new Promise(resolve => setTimeout(resolve, 30));
      const textarea = node as HTMLTextAreaElement;
      textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      textarea.value += payload.word;
      textarea.dispatchEvent(new CompositionEvent('compositionupdate', { data: payload.word, bubbles: true }));
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: payload.key, keyCode: payload.keyCode, bubbles: true }));
      if (payload.order === 'delayed-end') await wait();
      textarea.dispatchEvent(new CompositionEvent('compositionend', { data: payload.word, bubbles: true }));
      if (payload.order === 'delayed-trailing-input') {
        await wait();
        textarea.dispatchEvent(new KeyboardEvent('keyup', { key: 'Process', keyCode: 229, bubbles: true }));
      }
      textarea.dispatchEvent(new InputEvent('input', { data: payload.word, inputType: 'insertText', composed: true, bubbles: true }));
      await wait();
    }, { word, order, key, keyCode });
    for (const order of ['same-turn', 'delayed-end', 'delayed-trailing-input']) {
      await resetWrites(page);
      await commit('升级', order);
      expect(await writes(page), order).toEqual(['升级']);
      // A second confirmation of the same word is the user's input, never a duplicate.
      await commit('升级', order, '1', 49);
      expect(await writes(page), order).toEqual(['升级', '升级']);
    }
    // English and emoji still take their own paths after a commit.
    await resetWrites(page);
    await input.press('a');
    await input.evaluate(node => node.dispatchEvent(new InputEvent('input', { data: '🙂', inputType: 'insertText', bubbles: true })));
    await expect.poll(async () => (await writes(page)).join('')).toBe('a🙂');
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

  test('the anchor stays inside a shrunken screen, skips a collapsed layout and returns with it', async ({ page }) => {
    await page.addInitScript(() => Object.defineProperty(navigator, 'webdriver', { get: () => false }));
    await installWorkbenchMock(page);
    await page.goto('/');
    await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
    const input = page.locator('.xterm-helper-textarea:visible');
    await input.focus();
    // Put the input cell on the last row, then hold it in a composition.
    await page.evaluate(async () => {
      (window as unknown as { __output: (text: string) => void }).__output('\x1b[999;60H');
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined))));
    });
    const box = () => input.evaluate(node => {
      const screen = node.closest('.xterm')!.querySelector('.xterm-screen')!.getBoundingClientRect();
      const field = node.getBoundingClientRect();
      return { top: field.top - screen.top, bottom: screen.bottom - field.bottom, left: field.left - screen.left, right: screen.right - field.right, styleTop: (node as HTMLElement).style.top, height: screen.height, fieldHeight: field.height, cellHeight: Number.parseFloat((node as HTMLElement).style.height) };
    });
    await input.evaluate(node => {
      node.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      (node as HTMLTextAreaElement).value += '升级';
      node.dispatchEvent(new CompositionEvent('compositionupdate', { data: '升级', bubbles: true }));
    });
    const tall = await box();
    // The field is exactly one cell tall, not the shared 36px control height.
    expect(Math.abs(tall.fieldHeight - tall.cellHeight)).toBeLessThan(1);
    expect(tall.bottom).toBeGreaterThanOrEqual(-1);
    await page.setViewportSize({ width: 900, height: 520 });
    await expect.poll(async () => (await box()).height).toBeLessThan(tall.height);
    await expect.poll(async () => { const now = await box(); return now.bottom >= -1 && now.top >= -1 && now.right >= -1 && now.left >= -1; }).toBe(true);
    await input.evaluate(node => node.dispatchEvent(new CompositionEvent('compositionend', { data: '升级', bubbles: true })));
    await expect.poll(async () => (await writes(page)).join('')).toContain('升级');

    // A collapsed workbench keeps the last valid anchor instead of writing a zero-size one.
    const valid = (await box()).styleTop;
    await page.evaluate(() => { Object.assign(document.querySelector<HTMLElement>('[data-pane-session="s1"] .xterm')!.parentElement!.style, { flex: '0 0 0px', height: '0px' }); });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined)))));
    expect(await input.evaluate(node => (node as HTMLElement).style.top)).toBe(valid);
    await page.evaluate(() => { Object.assign(document.querySelector<HTMLElement>('[data-pane-session="s1"] .xterm')!.parentElement!.style, { flex: '', height: '' }); });
    await expect.poll(async () => { const now = await box(); return now.top >= -1 && now.bottom >= -1; }).toBe(true);
  });

  test('the pre-edit text sits in the terminal cell without a floating panel', async ({ page }) => {
    await page.addInitScript(() => Object.defineProperty(navigator, 'webdriver', { get: () => false }));
    await installWorkbenchMock(page);
    await page.goto('/');
    await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
    const input = page.locator('.xterm-helper-textarea:visible');
    await input.focus();
    await input.evaluate(node => {
      node.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      (node as HTMLTextAreaElement).value += 'sheng';
      node.dispatchEvent(new CompositionEvent('compositionupdate', { data: 'sheng', bubbles: true }));
    });
    const view = page.locator('[data-pane-session="s1"] .composition-view');
    await expect(view).toHaveClass(/active/);
    const style = await view.evaluate(node => {
      const css = getComputedStyle(node);
      return { shadow: css.boxShadow, radius: css.borderRadius, padding: css.paddingLeft, background: css.backgroundColor };
    });
    expect(style.shadow).toBe('none');
    expect(style.radius).toBe('0px');
    expect(style.padding).toBe('0px');
    expect(style.background).not.toBe('rgba(0, 0, 0, 0)');
    await input.evaluate(node => {
      (node as HTMLTextAreaElement).value = (node as HTMLTextAreaElement).value.replace(/sheng$/, '');
      node.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true }));
      node.dispatchEvent(new CompositionEvent('compositionend', { data: '', bubbles: true }));
    });
    await expect(view).not.toHaveClass(/active/);
    await page.waitForTimeout(50);
    expect(await writes(page)).not.toContainEqual(expect.stringContaining('sheng'));
    expect(await writes(page)).not.toContain('\x1b');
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

function releaseRendererTimers() {
  const held = (window as unknown as RendererTimers).__heldGraceTimers;
  const due = [...held.values()];
  held.clear();
  for (const run of due) run();
}

test.describe('session switching with the production renderer', () => {
  requireSoftwareGpu();
  test('switching hosts in either direction never measures a hidden terminal cell by cell', async ({ page }) => {
    await page.addInitScript(holdRendererTimers);
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => false });
      Object.assign(window, {
        __sshEnabled: true,
        __remoteTargets: [{ id: 'alpha', name: '甲机', host: 'alpha.example', user: 'dev', port: 22, enabled: true }],
        __moreSessions: [{ id: 'ssh', toolId: 'codex', projectId: 'remote:project', directory: '/srv', mode: 'normal', running: true, exitCode: null, startedAt: 1 }],
        __replayOverride: btoa(('0123456789'.repeat(8) + '\r\n').repeat(100)),
      });
    });
    await installWorkbenchMock(page);
    await page.addInitScript(() => {
      const w = window as any;
      const invoke = w.__TAURI_INTERNALS__.invoke;
      w.__TAURI_INTERNALS__.invoke = (command: string, args: unknown) => {
        if (command === 'list_remote_projects') return Promise.resolve([{ id: 'project', targetId: 'alpha', name: 'Project', path: '/srv' }]);
        if (command === 'list_remote_sessions') return new Promise(() => {});
        return invoke(command, args);
      };
      const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth')!;
      w.__hiddenMeasures = {};
      Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
        ...width,
        get() {
          const value = width.get!.call(this);
          // Only the fixture's digits, excluding xterm's single font spacing probe ('W').
          if (value === 0 && this.parentElement?.classList.contains('xterm-width-cache-measure-container') && /^\d/.test(this.textContent)) {
            const id = this.closest('[data-pane-session]')?.dataset.paneSession;
            w.__hiddenMeasures[id] = (w.__hiddenMeasures[id] ?? 0) + 1;
          }
          return value;
        },
      });
    });
    await page.goto('/');
    const canvas = (id: string) => page.locator(`[data-pane-session="${id}"] .xterm-screen canvas:not(.xterm-link-layer)`);
    await expect(canvas('s1')).toBeVisible();
    const local = await canvas('s1').elementHandle();
    await page.evaluate(() => { (window as any).__hiddenMeasures = {}; });
    for (const [name, id, expire] of [['甲机', 'ssh', false], ['本机', 's1', true], ['甲机', 'ssh', true]] as const) {
      await page.locator('.sidebar-host .host-switcher-trigger').click();
      await page.getByRole('option', { name: new RegExp(name) }).first().click();
      await expect(canvas(id)).toBeVisible();
      // Return immediately once, then expire the hidden renderer in each direction.
      if (id === 's1') expect(await local!.evaluate(node => node.isConnected)).toBe(true);
      if (expire) {
        await page.evaluate(releaseRendererTimers);
        await expect(canvas(id === 's1' ? 'ssh' : 's1')).toHaveCount(0);
        await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      }
    }
    expect(await page.evaluate(() => (window as any).__hiddenMeasures)).toEqual({});
  });

  test('synchronized TUI redraws keep status motion lightweight and avoid redundant frame scheduling', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => false });
      const request = window.requestAnimationFrame.bind(window);
      (window as any).__requestedFrames = 0;
      window.requestAnimationFrame = callback => {
        (window as any).__requestedFrames++;
        return request(callback);
      };
    });
    await installWorkbenchMock(page);
    await page.goto('/');
    await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
    await expect(page.locator('.xterm-screen canvas:not(.xterm-link-layer)')).toBeVisible();
    await resetWrites(page);
    const frames = await page.evaluate(async () => {
      const w = window as any;
      w.__requestedFrames = 0;
      for (let index = 0; index < 30; index++) {
        // CodeBuddy 2.181 uses this DEC synchronized-update envelope and a
        // 30 FPS render limit. The fixture contains no user's terminal content.
        w.__output(`\x1b[?2026h\x1b[?25l\r\x1b[2Ktask ${index}\r\n\x1b[2Kstatus\x1b[1A\r\x1b[?25h\x1b[?2026l`);
        await new Promise(resolve => setTimeout(resolve, 16));
      }
      await new Promise(resolve => setTimeout(resolve, 60));
      return w.__requestedFrames as number;
    });
    expect(frames).toBeLessThan(30 * 4);
    for (const icon of await page.locator('[data-activity-icon="live"] svg').all()) {
      await expect(icon).toHaveCSS('animation-name', /wbActivity/);
    }
    const motion = await page.evaluate(async () => {
      const running = () => document.getAnimations().filter(animation => animation.effect?.getTiming().iterations === Infinity);
      // The status moves only while output arrives, and a slow machine gets here after it stopped.
      // Redraw with a new status line, as the same text is no activity, until the motion is there to be read.
      let animations = running();
      for (const end = performance.now() + 8000; !animations.length && performance.now() < end; animations = running()) {
        (window as any).__output(`\x1b[?2026h\x1b[?25l\r\x1b[2Ktask 29\r\n\x1b[2Kstatus ${Math.round(performance.now())}\x1b[1A\r\x1b[?25h\x1b[?2026l`);
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      const paintProperties = new Set(['boxShadow', 'backgroundPosition', 'backgroundColor', 'borderColor', 'width', 'height', 'top', 'left']);
      return {
        count: animations.length,
        heavy: [...new Set(animations.flatMap(animation => (animation.effect?.getKeyframes() ?? []).flatMap(frame => Object.keys(frame).filter(key => paintProperties.has(key)))))],
      };
    });
    expect(motion.count).toBeGreaterThan(0);
    expect(motion.heavy).toEqual([]);
    await page.evaluate(() => (window as any).__output('\x1b[6n'));
    await expect.poll(() => writes(page)).toContainEqual(expect.stringMatching(/^\x1b\[\d+;\d+R$/));
    await openFindViaStageMenu(page);
    await page.getByRole('searchbox', { name: '在终端输出中查找…' }).fill('task 29');
    await expect(page.getByRole('region', { name: '当前会话' })).toContainText('1 / 1');
  });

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

  test('moving between display scales keeps the wheel anchored to the same history row', async ({ page }) => {
    await page.addInitScript(() => Object.defineProperty(navigator, 'webdriver', { get: () => false }));
    await installWorkbenchMock(page);
    await page.goto('/');
    await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
    const pane = page.locator('[data-pane-session="s1"]');
    const viewport = pane.locator('.xterm-scrollable-element');
    await expect(pane.locator('.xterm-screen canvas:not(.xterm-link-layer)')).toBeVisible();
    await page.evaluate(() => (window as unknown as { __output: (s: string) => void }).__output('scrollback\r\n'.repeat(1600) + '\x1b[?1000h'));
    await expect.poll(async () => (await readScroll(viewport)).max).toBeGreaterThan(1500);
    const scrollbar = pane.getByRole('scrollbar');
    const box = (await scrollbar.boundingBox())!;
    const clickY = Math.floor(box.y + box.height / 2);
    const start = Math.round((clickY - box.y) / box.height * (await readScroll(viewport)).max);
    await page.mouse.click(box.x + box.width / 2, clickY);
    await expect.poll(async () => (await readScroll(viewport)).top).toBe(start);
    const size = page.viewportSize()!;
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setDeviceMetricsOverride', { ...size, deviceScaleFactor: 1.5, mobile: false });
    await page.evaluate(() => window.dispatchEvent(new Event('resize')));
    await expect.poll(() => page.evaluate(() => window.devicePixelRatio)).toBe(1.5);
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    // Shift+wheel reads local history even when the TUI owns ordinary wheel reports.
    await viewport.evaluate(node => {
      const grids = (window as unknown as { __resizes: { sessionId: string; rows: number }[] }).__resizes;
      const rows = grids.filter(grid => grid.sessionId === 's1').at(-1)!.rows;
      node.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, shiftKey: true,
        deltaY: -Math.ceil(node.clientHeight / rows / 2) }));
    });
    await expect.poll(async () => (await readScroll(viewport)).top).toBe(start - 1);
    await cdp.detach();
  });

  test('hiding the document releases WebGL and resumes the same terminal without losing replies', async ({ page }) => {
    await page.addInitScript(() => Object.defineProperty(navigator, 'webdriver', { get: () => false }));
    await installWorkbenchMock(page);
    await page.goto('/');
    await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
    const terminal = page.locator('[data-pane-session="s1"]');
    const canvas = terminal.locator('.xterm-screen canvas:not(.xterm-link-layer)');
    for (let cycle = 0; cycle < 3; cycle++) {
      await expect(canvas).toBeVisible();
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await expect(canvas).toHaveCount(0);
      await expect(terminal.locator('[data-blink]')).toHaveCount(0);
      await resetWrites(page);
      await page.evaluate(() => (window as any).__output('\r\nhidden-window-output\r\n\x1b[6n'));
      await expect.poll(() => writes(page)).toContainEqual(expect.stringMatching(/^\x1b\[\d+;\d+R$/));
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
        document.dispatchEvent(new Event('visibilitychange'));
      });
    }
    await expect(canvas).toBeVisible();
    await openFindViaStageMenu(page);
    await page.getByRole('searchbox', { name: '在终端输出中查找…' }).fill('hidden-window-output');
    await expect(page.getByRole('region', { name: '当前会话' })).toContainText('1 / 3');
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
