import type { Page } from '@playwright/test';
import { assertNoHorizontalOverflow, baseUrl, closeSheet, expect, installBridge, test } from './fixtures';
import type { HarnessOptions } from './harness';

test('R3: terminal dual width mode, latched Ctrl+C, font size controls, and 2-step close', async ({
  page,
}) => {
  await installBridge(page, { pendingMode: 'none' });
  await page.goto(baseUrl);
  await page.getByTestId('terminal-row-pty-hidden').click();
  await expect(page.getByTestId('terminal-screen')).toBeVisible();

  // Default desktop width mode does not spam pty_resize on open
  const initialResizes = await page.evaluate(
    () => (window as any).__MOBILE_TEST__.getRpcLog().filter((c: any) => c.method === 'pty_resize').length,
  );
  expect(initialResizes).toBe(0);

  // Switch to mobile width mode -> triggers pty_set_width_mode(take_control: true)
  await page.getByTestId('terminal-more-btn').click();
  await page.getByTestId('terminal-width-toggle').click();
  await expect
    .poll(async () =>
      page.evaluate(() =>
        (window as any).__MOBILE_TEST__
          .getRpcLog()
          .some((c: any) => c.method === 'pty_set_width_mode' && c.params.take_control === true),
      ),
    )
    .toBe(true);

  // Font size larger / smaller updates readout
  const fontReadout = page.getByTestId('terminal-font-size');
  const beforeFont = await fontReadout.textContent();
  await page.getByTestId('terminal-font-larger').click();
  await expect(fontReadout).not.toHaveText(beforeFont ?? '');
  await closeSheet(page, 'terminal-more-sheet');

  // Latched Ctrl + c sends \x03 immediately and auto-releases latch
  await page.getByTestId('terminal-key-ctrl').click();
  await expect(page.getByTestId('terminal-key-ctrl')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('terminal-input').fill('c');
  await expect(page.getByTestId('terminal-key-ctrl')).toHaveAttribute('aria-pressed', 'false');
  await expect
    .poll(async () =>
      page.evaluate(() =>
        (window as any).__MOBILE_TEST__
          .getRpcLog()
          .some((c: any) => c.method === 'pty_write_input' && c.params.data_base64 === btoa('\x03')),
      ),
    )
    .toBe(true);

  // 2-step terminal close confirmation -> calls pty_close and returns home
  await page.getByTestId('terminal-more-btn').click();
  await page.getByTestId('terminal-close-btn').click();
  await expect(page.getByTestId('terminal-close-confirm-btn')).toBeVisible();
  await page.getByTestId('terminal-close-confirm-btn').click();
  await expect(page.getByTestId('home-screen')).toBeVisible();
  const closed = await page.evaluate(() =>
    (window as any).__MOBILE_TEST__.getRpcLog().some((c: any) => c.method === 'pty_close'),
  );
  expect(closed).toBe(true);
});

for (const viewport of [{ width: 390, height: 844 }, { width: 360, height: 640 }]) {
  test(`the terminal fills three quarters of a ${viewport.width}x${viewport.height} screen, with one line above it`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await installBridge(page, { pendingMode: 'none' });
    await page.goto(baseUrl);
    await page.getByTestId('terminal-row-pty-hidden').click();
    await expect(page.getByTestId('terminal-input')).toBeEnabled();
    const box = (await page.getByTestId('terminal-viewport').boundingBox())!;
    expect(box.y).toBeLessThanOrEqual(52);
    expect(box.height).toBeGreaterThanOrEqual(viewport.height * 0.75);
    await assertNoHorizontalOverflow(page, 'terminal');
  });
}

test('the hint about wide lines shows once, copying confirms itself, and reload asks for the screen again', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: (text: string) => { (window as any).copied = text; return Promise.resolve(); },
    } });
  });
  await installBridge(page, { pendingMode: 'none' });
  await page.goto(baseUrl);
  const open = () => page.getByTestId('terminal-row-pty-hidden').click();
  const note = page.getByTestId('terminal-note');
  await open();
  await expect(note).toContainText('左右滑动');
  await page.getByTestId('terminal-back').click();
  await open();
  await expect(page.getByTestId('terminal-input')).toBeEnabled();
  await expect(note).toBeEmpty();

  await page.getByTestId('terminal-more-btn').click();
  await page.getByTestId('terminal-copy-btn').click();
  await expect(note).toContainText('已复制');
  expect(await page.evaluate(() => (window as any).copied)).toContain('ready>');

  const replays = () => page.evaluate(() =>
    (window as any).__MOBILE_TEST__.getRpcLog().filter((c: any) => c.method === 'pty_replay').length);
  const before = await replays();
  await page.getByTestId('terminal-more-btn').click();
  await page.getByTestId('terminal-refresh-btn').click();
  await expect.poll(replays).toBe(before + 1);
});

test('finding wrapped output pans to the actual cells, copies the logical line and follows new results', async ({ page }) => {
  const line = '检查'.repeat(18) + '    Needle crosses the line';
  const output = [line, 'needle again', ...Array.from({ length: 40 }, (_, i) => 'Contents of line ' + i)].join('\r\n');
  const end = Buffer.byteLength(output);
  await page.setViewportSize({ width: 360, height: 640 });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: (text: string) => { (window as any).copied = text; return Promise.resolve(); },
    } });
  });
  await installBridge(page, { pendingMode: 'none', mockVisualViewport: true, rpcResults: {
    pty_replay: { kind: 'pty_replay', payload: {
      session_id: 'pty-hidden', data_base64: Buffer.from(output).toString('base64'), start_offset: 0, end_offset: end,
      cols: 80, rows: 24, owner: { mode: 'desktop' }, truncated: false,
    } },
  } });
  await page.goto(baseUrl);
  await page.getByTestId('terminal-row-pty-hidden').click();
  const input = page.getByTestId('terminal-input');
  await input.fill('keep the draft');
  await expect(page.getByTestId('terminal-dimensions')).toContainText('80 × 24');
  await input.press('Control+f');
  const find = page.getByTestId('terminal-search-input');
  const count = page.getByTestId('terminal-search-count');
  await page.evaluate(() => (window as any).__SET_VISUAL_VIEWPORT__(320));
  await find.fill('Needle');
  await expect(count).toHaveText('1/2');
  const viewport = page.getByTestId('terminal-viewport');
  await expect.poll(() => viewport.evaluate(el => el.scrollLeft)).toBeGreaterThan(150);
  await expect(viewport.locator('.xterm-selection > div').first()).toBeInViewport();
  await page.getByTestId('terminal-search-copy').click();
  await expect.poll(() => page.evaluate(() => (window as any).copied)).toBe(line);
  await page.getByTestId('terminal-search-case').click();
  await expect(count).toHaveText('1/1');
  await page.evaluate(offset => (window as any).__MOBILE_TEST__.emitEvent({
    kind: 'remote_event', payload: { host_id: 'host-studio', seq: 20, event: { event: 'pty_output', data: {
      session_id: 'pty-hidden', offset, data_base64: btoa('\r\nNeedle on the next line'),
    } } },
  }), end);
  await expect(count).toHaveText('1/2');
  await find.press('Enter');
  await expect(count).toHaveText('2/2');
  await expect(viewport.locator('.xterm-selection > div').first()).toBeInViewport();
  await page.getByTestId('terminal-search-copy').click();
  await expect.poll(() => page.evaluate(() => (window as any).copied)).toBe('Needle on the next line');
  await find.press('Escape');
  await expect(find).toHaveValue('');
  await find.press('Escape');
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('keep the draft');
  await assertNoHorizontalOverflow(page, 'find in a wide terminal');
});

test('terminal command history filters, fills without sending, and clears locally', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  await page.goto(baseUrl);
  await page.getByTestId('terminal-row-pty-hidden').click();
  const input = page.getByTestId('terminal-input');
  for (const command of ['git status --short', 'git diff']) {
    await input.fill(command);
    await input.press('Enter');
    await expect(input).toHaveValue('');
  }
  await page.getByTestId('terminal-history-btn').click();
  const search = page.getByTestId('terminal-history-search');
  await search.fill('short git');
  await expect(page.getByTestId('terminal-history-item-1').locator('mark')).toHaveCount(2);
  await search.press('Enter');
  await expect(input).toHaveValue('git status --short');
  await page.getByTestId('terminal-history-btn').click();
  await page.getByTestId('terminal-history-clear').click();
  await expect(page.getByTestId('terminal-history-btn')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__MOBILE_TEST__.getRpcLog()
    .filter((item: any) => item.method === 'pty_write_input').length)).toBe(2);
});

/** Opens the terminal with this output on its screen. */
async function openTerminal(page: Page, output = 'ready> ', options: HarnessOptions = {}) {
  await installBridge(page, { pendingMode: 'none', ...options, rpcResults: {
    pty_replay: { kind: 'pty_replay', payload: {
      session_id: 'pty-hidden', data_base64: Buffer.from(output).toString('base64'), start_offset: 0,
      end_offset: Buffer.byteLength(output), cols: 80, rows: 24, owner: { mode: 'desktop' }, truncated: false,
    } },
    ...options.rpcResults,
  } });
  await page.goto(baseUrl);
  await page.getByTestId('terminal-row-pty-hidden').click();
  await expect(page.getByTestId('terminal-input')).toBeEnabled();
  return page.getByTestId('terminal-input');
}

const written = (page: Page) => page.evaluate(() => (window as any).__MOBILE_TEST__.getRpcLog()
  .filter((item: any) => item.method === 'pty_write_input')
  .map((item: any) => new TextDecoder().decode(Uint8Array.from(atob(item.params.data_base64), (c) => c.charCodeAt(0)))));

const paste = (page: Page, text: string) => page.getByTestId('terminal-input').evaluate((el, value) => {
  (el as HTMLElement).focus();
  const clipboardData = new DataTransfer();
  clipboardData.setData('text/plain', value);
  el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
}, text);

const FIVE = 'one\n  two\n\tthree\nfour\nfive';
const BRACKETED = '\x1b[?2004hready> ';

test('five pasted lines are one submission where the terminal takes a paste as one piece', async ({ page }) => {
  // The mode comes at the end of a long screen: it counts only once all of it was parsed.
  const input = await openTerminal(page, 'line of output\r\n'.repeat(20_000) + BRACKETED);
  await paste(page, FIVE.replaceAll('\n', '\r\n'));
  await expect(input).toHaveValue(FIVE);
  await page.getByTestId('terminal-send').click();
  await expect(input).toHaveValue('');
  expect(await written(page)).toEqual([`\x1b[200~${FIVE}\x1b[201~\r`]);
  await expect(page.getByTestId('terminal-lines-sheet')).toHaveCount(0);
});

test('without that mode the lines wait for a confirmation, and cancelling keeps them', async ({ page }) => {
  const input = await openTerminal(page, `${BRACKETED}\x1b[?2004l`);
  await paste(page, FIVE);
  await input.press('Enter');
  const sheet = page.getByTestId('terminal-lines-sheet');
  await expect(sheet).toContainText('将逐行执行 5 行');
  await page.getByTestId('terminal-lines-cancel-btn').click();
  await expect(sheet).toHaveCount(0);
  await expect(input).toHaveValue(FIVE);
  expect(await written(page)).toEqual([]);
  await input.press('Enter');
  await page.getByTestId('terminal-lines-run-btn').click();
  await expect(input).toHaveValue('');
  expect(await written(page)).toEqual([`${FIVE.replaceAll('\n', '\r')}\r`]);
});

test('a paste loses its control characters with a note, can be undone, and cannot end the paste early', async ({ page }) => {
  const input = await openTerminal(page, BRACKETED);
  await input.fill('echo ');
  await paste(page, 'pwd\n');
  await expect(input).toHaveValue('echo pwd');
  await expect(page.getByTestId('terminal-note')).not.toContainText('控制字符');
  await input.press('ControlOrMeta+z');
  await expect(input).toHaveValue('echo ');
  await paste(page, 'a\n\x1b[201~\x07b');
  await expect(page.getByTestId('terminal-note')).toContainText('已移除控制字符');
  await expect(input).toHaveValue('echo a\n[201~b');
  await input.press('Enter');
  await expect(input).toHaveValue('');
  expect(await written(page)).toEqual(['\x1b[200~echo a\n[201~b\x1b[201~\r']);
});

test('one pasted character does not become a shortcut of a held key', async ({ page }) => {
  const input = await openTerminal(page);
  await page.getByTestId('terminal-key-ctrl').click();
  await paste(page, 'c');
  await expect(input).toHaveValue('c');
  await expect(page.getByTestId('terminal-key-ctrl')).toHaveAttribute('aria-pressed', 'false');
  expect(await written(page)).toEqual([]);
});

for (const viewport of [{ width: 390, height: 844 }, { width: 360, height: 640 }]) {
  test(`the input grows to a quarter of a ${viewport.width}x${viewport.height} screen and then scrolls`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const input = await openTerminal(page);
    const height = async () => (await input.boundingBox())!.height;
    expect(await height()).toBe(44);
    await input.press('Shift+Enter');
    await expect(input).toHaveValue('\n');
    await expect.poll(height).toBe(66);
    await input.fill(Array.from({ length: 40 }, (_, n) => `line ${n}`).join('\n'));
    await expect.poll(height).toBeCloseTo(viewport.height / 4, 0);
    expect(await input.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    await assertNoHorizontalOverflow(page, 'many lines');
    // It wraps at another place after a rotation.
    await input.fill('a long command '.repeat(6));
    await page.setViewportSize({ width: 900, height: 844 });
    await expect.poll(() => input.evaluate((el) => el.scrollHeight - el.clientHeight)).toBe(0);
    await input.fill('');
    await expect.poll(height).toBe(44);
  });
}

test('Enter does not send while a word is composed or from the keyboard on the screen', async ({ page }) => {
  const input = await openTerminal(page, 'ready> ', { mockVisualViewport: true });
  await input.fill('ni');
  await input.evaluate((el) => {
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
    el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    // Safari ends the composition before the key that ended it.
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 229, bubbles: true, cancelable: true }));
    // Android names no key.
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: '', bubbles: true, cancelable: true }));
  });
  await page.evaluate(() => (window as any).__SET_VISUAL_VIEWPORT__(420));
  await expect(page.locator('html')).toHaveAttribute('data-keyboard-open', 'true');
  await input.press('Enter');
  await expect(input).toHaveValue('ni\n');
  expect(await written(page)).toEqual([]);
  await page.evaluate(() => (window as any).__SET_VISUAL_VIEWPORT__(844));
  await expect(page.locator('html')).toHaveAttribute('data-keyboard-open', 'false');
  await input.press('Enter');
  await expect(input).toHaveValue('');
  expect(await written(page)).toEqual(['ni\r']);
});

test('the arrows move through the lines first and through the history at their ends', async ({ page }) => {
  const input = await openTerminal(page, BRACKETED);
  for (const command of ['first', 'a\nb']) {
    await input.fill(command);
    await input.press('Enter');
    await expect(input).toHaveValue('');
  }
  await input.fill('draft');
  await input.press('ArrowUp');
  await expect(input).toHaveValue('a\nb');
  await input.press('ArrowUp');
  await expect(input).toHaveValue('a\nb');
  await input.press('ArrowUp');
  await expect(input).toHaveValue('first');
  await input.press('ArrowDown');
  await input.press('ArrowDown');
  await expect(input).toHaveValue('draft');
});

test('prompts and dictation fill the input only, and a prompt with a secret says why it cannot', async ({ page }) => {
  await page.addInitScript(() => {
    (window as any).SpeechRecognition = class {
      onresult: any; onend: any;
      start() { (window as any).heard = (transcript: string, isFinal: boolean) =>
        this.onresult?.({ resultIndex: 0, results: [Object.assign([{ transcript }], { isFinal })] }); }
      stop() {}
      abort() {}
    };
  });
  const base = { tags: [], favorite: false, updated_at: 1 };
  const input = await openTerminal(page, BRACKETED, { rpcResults: {
    prompts_list: { kind: 'prompts_list', payload: { total: 2, items: [
      { ...base, id: 'plain', title: 'Check', preview: 'Check it', has_secret_refs: false },
      { ...base, id: 'secret', title: 'Deploy', preview: 'x', has_secret_refs: true },
    ] } },
    prompts_get: { kind: 'prompts_get', payload: { ...base, id: 'plain', title: 'Check', body: 'Check it\nthen stop', has_secret_refs: false } },
  } });
  await input.fill('now');
  await page.getByTestId('terminal-add-btn').click();
  await page.getByTestId('terminal-prompts-btn').click();
  await expect(page.getByTestId('prompt-insert-secret')).toBeDisabled();
  await expect(page.getByTestId('prompt-insert-secret')).toContainText('请在电脑上使用');
  await page.getByTestId('prompt-insert-plain').click();
  await expect(input).toHaveValue('now\nCheck it\nthen stop');

  await page.getByTestId('terminal-add-btn').click();
  await page.getByTestId('terminal-voice-btn').click();
  await page.evaluate(() => (window as any).heard('and report', false));
  await expect(page.getByTestId('terminal-voice-strip')).toContainText('and report');
  await expect(page.getByTestId('terminal-send')).toBeDisabled();
  await page.getByTestId('terminal-voice-stop').click();
  await expect(input).toHaveValue('now\nCheck it\nthen stop and report');
  await expect(page.getByTestId('terminal-send')).toBeEnabled();
  expect(await written(page)).toEqual([]);
});

test('an unsent command survives leaving the page, is never stored, and ends with a reload or the terminal', async ({ page }) => {
  const input = await openTerminal(page);
  const reopen = async () => {
    await page.getByTestId('terminal-back').click();
    await page.getByTestId('terminal-row-pty-hidden').click();
    await expect(input).toBeEnabled();
  };
  await input.fill('hunter2\nsecond line');
  await page.getByTestId('terminal-back').click();
  await page.getByTestId('conversation-row-acp-main').click();
  await expect(page.getByTestId('chat-composer-input')).toBeVisible();
  await expect(page.getByTestId('chat-composer-input')).toHaveValue('');
  await page.getByTestId('chat-back-btn').click();
  await page.getByTestId('terminal-row-pty-hidden').click();
  await expect(input).toHaveValue('hunter2\nsecond line');
  await expect.poll(async () => (await input.boundingBox())!.height).toBe(66);
  expect(await page.evaluate(async () => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]))).not.toContain('hunter2');
  await page.reload();
  await page.getByTestId('terminal-row-pty-hidden').click();
  await expect(input).toBeEnabled();
  await expect(input).toHaveValue('');

  // The process ends while another page is open, and a terminal of the same id starts again.
  await input.fill('hunter2');
  await reopen();
  await expect(input).toHaveValue('hunter2');
  await page.getByTestId('terminal-back').click();
  const emit = (seq: number, event: unknown) => page.evaluate(([n, value]) => (window as any).__MOBILE_TEST__.emitEvent({
    kind: 'remote_event', payload: { host_id: 'host-studio', seq: n, event: value },
  }), [seq, event] as const);
  const session = await page.evaluate(async () => (await (window as any).__CLIORA_MOBILE_BRIDGE__.invoke('mobile_send_rpc', {
    request: { method: 'workbench_summary', params: {} }, hostId: 'host-studio',
  })).payload.pty_sessions[0]);
  const restart = (seq: number) => emit(seq, { event: 'pty_state', data: { session_id: 'pty-hidden', session } });
  await emit(20, { event: 'pty_exit', data: { session_id: 'pty-hidden', exit_code: 0 } });
  await restart(21);
  await page.getByTestId('terminal-row-pty-hidden').click();
  await expect(input).toBeEnabled();
  await expect(input).toHaveValue('');

  // The same when it is closed from here.
  await input.fill('hunter2');
  await page.getByTestId('terminal-more-btn').click();
  await page.getByTestId('terminal-close-btn').click();
  await page.getByTestId('terminal-close-confirm-btn').click();
  await expect(page.getByTestId('home-screen')).toBeVisible();
  await restart(22);
  await page.getByTestId('terminal-row-pty-hidden').click();
  await expect(input).toBeEnabled();
  await expect(input).toHaveValue('');
});

test('a read-only terminal offers no input, no width change and no closing', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none', permission: 'readonly' });
  await page.goto(baseUrl);
  await page.getByTestId('terminal-row-pty-hidden').click();
  await expect(page.getByTestId('terminal-blocked')).toContainText('只读');
  await expect(page.getByTestId('terminal-input')).toHaveCount(0);
  await expect(page.getByTestId('terminal-keybar')).toHaveCount(0);
  await page.getByTestId('terminal-more-btn').click();
  await expect(page.getByTestId('terminal-copy-btn')).toBeVisible();
  await expect(page.getByTestId('terminal-width-toggle')).toHaveCount(0);
  await expect(page.getByTestId('terminal-close-btn')).toHaveCount(0);
});

test('an open terminal follows a change of the system theme', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await installBridge(page, { pendingMode: 'none' });
  await page.goto(baseUrl);
  await page.getByTestId('terminal-row-pty-hidden').click();
  await expect(page.getByTestId('terminal-input')).toBeEnabled();
  const colors = () => page.evaluate(() => {
    const viewport = document.querySelector('[data-testid="terminal-viewport"]')!;
    const drawn = viewport.querySelector('.xterm-scrollable-element')!;
    return [getComputedStyle(viewport.parentElement!).backgroundColor, getComputedStyle(drawn).backgroundColor];
  });
  const [light, drawnLight] = await colors();
  expect(drawnLight).toBe(light);
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect.poll(async () => (await colors())[1]).not.toBe(light);
  const [dark, drawnDark] = await colors();
  expect(drawnDark).toBe(dark);
});

test('a line typed while the last one is being sent is kept', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  await page.addInitScript(() => {
    const win = window as any;
    const bridge = win.__CLIORA_MOBILE_BRIDGE__;
    const invoke = bridge.invoke;
    bridge.invoke = async (cmd: string, args: any) => {
      if (args?.request?.method === 'pty_write_input') await new Promise<void>((resolve) => { win.finishSending = resolve; });
      return invoke(cmd, args);
    };
  });
  await page.goto(baseUrl);
  await page.getByTestId('terminal-row-pty-hidden').click();
  const input = page.getByTestId('terminal-input');
  const send = page.getByTestId('terminal-send');
  const finish = async () => {
    await page.waitForFunction(() => (window as any).finishSending);
    await page.evaluate(() => { (window as any).finishSending(); (window as any).finishSending = null; });
  };
  await input.fill('ls');
  await send.click();
  await input.fill('pwd');
  await finish();
  await expect(send).toBeEnabled();
  await expect(input).toHaveValue('pwd');
  await send.click();
  await finish();
  await expect(input).toHaveValue('');
});

for (const scheme of ['light', 'dark'] as const) test(`output coloured for the other theme stays readable on a ${scheme} phone`, async ({ page }) => {
  await page.emulateMedia({ colorScheme: scheme });
  await installBridge(page, { pendingMode: 'none' });
  await page.addInitScript(() => {
    const bridge = (window as any).__CLIORA_MOBILE_BRIDGE__;
    const invoke = bridge.invoke;
    // A pale and a dark block, both with the default text colour, as tools paint their command output.
    const text = '\x1b[48;2;238;240;238mPALE\x1b[0m \x1b[48;2;30;34;40mDEEP\x1b[0m \x1b[97mWHITE\x1b[0m \x1b[30mBLACK\x1b[0m';
    bridge.invoke = async (cmd: string, args: any) => {
      const result = await invoke(cmd, args);
      if (args?.request?.method === 'pty_replay') Object.assign(result.payload, { data_base64: btoa(text), end_offset: text.length });
      return result;
    };
  });
  await page.goto(baseUrl);
  await page.getByTestId('terminal-row-pty-hidden').click();
  const rows = page.locator('.xterm-rows');
  await expect(rows).toContainText('BLACK');
  const contrast = () => rows.evaluate((node) => {
    const light = (color: string) => {
      const [r, g, b] = color.match(/[\d.]+/g)!.map(Number).map((v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const ground = getComputedStyle(document.querySelector('[data-testid="terminal-viewport"]')!.parentElement!).backgroundColor;
    return Object.fromEntries([...node.querySelectorAll('span')].filter((span) => /PALE|DEEP|WHITE|BLACK/.test(span.textContent!)).map((span) => {
      const style = getComputedStyle(span);
      const [a, b] = [light(style.color), light(/, 0\)$/.test(style.backgroundColor) ? ground : style.backgroundColor)].sort((x, y) => y - x);
      return [span.textContent!.trim(), (a + 0.05) / (b + 0.05)];
    }));
  });
  await expect.poll(async () => Object.keys(await contrast()).length).toBe(4);
  await expect.poll(async () => Math.min(...Object.values(await contrast()))).toBeGreaterThanOrEqual(4.4);
});

test.describe('with a finger', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  const openWith = async (page: any, prefix: string) => {
    await installBridge(page, { pendingMode: 'none' });
    await page.addInitScript((head: string) => {
      const bridge = (window as any).__CLIORA_MOBILE_BRIDGE__;
      const invoke = bridge.invoke;
      // As the desktop sends it: the lines, the whole screen below them, then that screen drawn in place.
      const lines = Array.from({ length: 5000 }, (_, n) => `\x1b[32mline ${n}\x1b[m\r\n`).join('');
      const screen = Array.from({ length: 24 }, (_, n) => `screen ${n}`).join('\r\n');
      const text = `${lines}${screen}\x1b[?25h\x1b[m\x1b[H\x1b[J${screen}${head}`;
      (window as any).written = '';
      bridge.invoke = async (cmd: string, args: any) => {
        if (args?.request?.method === 'pty_write_input') (window as any).written += atob(args.request.params.data_base64);
        const result = await invoke(cmd, args);
        if (args?.request?.method === 'pty_replay') Object.assign(result.payload, { data_base64: btoa(text), end_offset: text.length });
        return result;
      };
    }, prefix);
    await page.goto(baseUrl);
    await page.getByTestId('terminal-row-pty-hidden').click();
    await expect(page.locator('.xterm-rows > div').last()).toHaveText('screen 23');
    await expect(page.getByTestId('terminal-input')).toBeEnabled();
    const cdp = await page.context().newCDPSession(page);
    return async (from: number, to: number, ms: number) => {
      const touch = (type: string, y?: number, at = 0) => cdp.send('Input.dispatchTouchEvent', {
        type: type as any, touchPoints: y === undefined ? [] : [{ x: 150, y }], timestamp: start + at / 1000,
      });
      const start = Date.now() / 1000;
      await touch('touchStart', from);
      for (let i = 1; i <= 10; i += 1) await touch('touchMove', from + ((to - from) * i) / 10, (ms * i) / 10);
      // Long after the last movement the finger does not throw the page.
      await touch('touchEnd', undefined, ms + (ms > 200 ? 500 : 1));
    };
  };

  test('dragging reaches every line the desktop kept, and one tap returns to the latest', async ({ page }) => {
    const drag = await openWith(page, '');
    const first = page.locator('.xterm-rows > div').first();
    const top = async () => Number(/^line (\d+)/.exec((await first.textContent())!)?.[1] ?? 5000);
    await expect(first).toHaveText('screen 0');
    await expect(page.getByTestId('terminal-jump-btn')).toHaveCount(0);

    // A slow drag follows the finger, back and forth.
    await drag(200, 400, 1000);
    await expect.poll(top).toBeLessThan(4995);
    const slow = await top();
    expect(slow).toBeGreaterThan(4980);
    await drag(300, 200, 1000);
    await expect.poll(top).toBeGreaterThan(slow);

    // Quick ones glide on.
    await expect.poll(async () => { await drag(150, 550, 60); return top(); }, { timeout: 20_000 }).toBeLessThan(4800);
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(done)));

    await page.getByTestId('terminal-jump-btn').click();
    await expect(first).toHaveText('screen 0');
    await expect(page.getByTestId('terminal-jump-btn')).toHaveCount(0);
    expect(await page.evaluate(() => (window as any).written)).toBe('');
  });

  test('a tool that reads the mouse gets the drag as wheel reports', async ({ page }) => {
    const drag = await openWith(page, '\x1b[?1000h\x1b[?1006h');
    await drag(200, 400, 1000);
    const written = () => page.evaluate(() => (window as any).written as string);
    await expect.poll(written).toMatch(/^(\x1b\[<64;\d+;\d+M)+$/);
    await expect(page.locator('.xterm-rows > div').first()).toHaveText('screen 0');
    // Input still goes through the field only.
    await expect(page.locator('.xterm-helper-textarea')).toHaveJSProperty('readOnly', true);
  });
});
