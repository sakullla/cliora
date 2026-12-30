import type { Page } from '@playwright/test';
import { assertNoHorizontalOverflow, baseUrl, expect, installBridge, test } from './fixtures';
import type { HarnessOptions } from './harness';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const KIB = 1024;
const file = (name: string, size: number, mimeType = 'text/plain') => ({ name, mimeType, buffer: Buffer.alloc(size, name) });

/** `gate.mode` decides what happens to the chunks of an upload from now on. */
async function gateUploads(page: Page) {
  await page.addInitScript(() => {
    const bridge = (window as any).__CLIORA_MOBILE_BRIDGE__;
    const invoke = bridge.invoke;
    const gate = { mode: 'pass', after: 0, held: [] as Array<() => void>, chunks: [] as any[] };
    (window as any).__GATE__ = gate;
    bridge.invoke = async (cmd: string, args: any) => {
      if (args?.request?.method !== 'acp_attachment_upload') return invoke(cmd, args);
      const { upload_id: id, offset, name } = args.request.params;
      gate.chunks.push({ id, offset, name, hostId: args.hostId });
      if (gate.after > 0) gate.after -= 1;
      else if (gate.mode === 'hold') await new Promise<void>((go) => gate.held.push(go));
      else if (gate.mode === 'offline') throw { code: 'host_offline', message: 'Not connected to desktop host (host_offline)', retryable: true };
      return invoke(cmd, args);
    };
  });
}
const gate = (page: Page, mode: 'pass' | 'hold' | 'offline', after = 0) => page.evaluate(([next, count]) => {
  const state = (window as any).__GATE__;
  state.mode = next;
  state.after = count;
  if (next !== 'hold') for (const go of state.held.splice(0)) go();
}, [mode, after] as const);
const chunks = (page: Page): Promise<Array<{ id: string; offset: number; name: string; hostId: string }>> =>
  page.evaluate(() => (window as any).__GATE__.chunks);
const uploads = (page: Page): Promise<Array<{ id: string; name: string; received: number; sent: boolean }>> => page.evaluate(
  () => (window as any).__MOBILE_TEST__.getUploads().map(({ bytes, ...rest }: any) => rest),
);
const calls = (page: Page, method: string) => page.evaluate(
  (name) => (window as any).__MOBILE_TEST__.getRpcLog().filter((call: any) => call.method === name), method,
);

async function openChat(page: Page, options: HarnessOptions = {}) {
  await installBridge(page, { pendingMode: 'none', sessionState: 'ready', ...options });
  await gateUploads(page);
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();
  await expect(page.getByTestId('chat-screen')).toBeVisible();
}
async function openNew(page: Page, options: HarnessOptions = {}) {
  await installBridge(page, { pendingMode: 'none', ...options });
  await gateUploads(page);
  await page.goto(baseUrl);
  await expect(page.getByTestId('conversation-row-acp-main')).toBeVisible();
}
const item = (page: Page, index: number) => page.getByTestId(`draft-file-${index}`);

test('a log of 2 MiB is uploaded in chunks with progress and sent once by its upload id', async ({ page }) => {
  await openChat(page);
  await gate(page, 'hold', 4);
  await page.getByTestId('chat-composer-input').fill('Read this log');
  await page.getByTestId('composer-file-input').setInputFiles(file('服务 日志 50%.log', 2 * 1024 * KIB));
  const progress = item(page, 0).getByRole('progressbar');
  await expect(progress).toHaveAttribute('aria-valuenow', '50');
  await expect(item(page, 0)).toContainText('服务 日志 50%.log');
  await expect(page.getByTestId('composer-send-btn')).toBeDisabled();
  await page.getByTestId('chat-composer-input').press('Control+Enter');
  expect(await calls(page, 'acp_send_prompt')).toHaveLength(0);
  await gate(page, 'pass');
  await expect(item(page, 0)).toHaveAttribute('data-state', 'ready');
  expect((await chunks(page)).map(({ offset }) => offset)).toEqual(Array.from({ length: 8 }, (_, i) => i * 256 * KIB));
  await page.getByTestId('composer-send-btn').click();
  await expect(item(page, 0)).toHaveCount(0);
  const [sent] = await calls(page, 'acp_send_prompt');
  const [stored] = await uploads(page);
  expect(sent.params.attachments).toEqual([{ type: 'uploaded', upload_id: stored.id }]);
  expect(stored).toMatchObject({ name: '服务 日志 50%.log', received: 2 * 1024 * KIB, sent: true });
  await assertNoHorizontalOverflow(page, 'files');
});

test('a broken upload keeps the draft and the other attachments, and goes on where the computer stopped', async ({ page }) => {
  await openChat(page);
  await gate(page, 'offline', 3);
  await page.getByTestId('chat-composer-input').fill('Keep me');
  await page.getByTestId('composer-image-input').setInputFiles({ name: 'shot.png', mimeType: 'image/png', buffer: PNG });
  await expect(page.getByTestId('composer-image-strip').locator('img')).toHaveCount(1);
  await page.getByTestId('composer-file-input').setInputFiles([file('small.txt', 10), file('trace.log', 1024 * KIB)]);
  await expect(item(page, 0)).toHaveAttribute('data-state', 'ready');
  await expect(item(page, 1)).toHaveAttribute('data-state', 'failed');
  await expect(item(page, 1).getByRole('alert')).toContainText('连接中断');
  await expect(page.getByTestId('draft-file-retry-1')).toBeInViewport();
  await expect(page.getByTestId('composer-send-btn')).toBeDisabled();
  await expect(page.getByTestId('chat-composer-input')).toHaveValue('Keep me');
  await gate(page, 'pass');
  const before = (await chunks(page)).length;
  await page.getByTestId('draft-file-retry-1').click();
  await expect(item(page, 1)).toHaveAttribute('data-state', 'ready');
  expect((await chunks(page))[before].offset).toBe(512 * KIB);
  await page.getByTestId('composer-send-btn').click();
  await expect(page.getByTestId('composer-image-strip')).toHaveCount(0);
  const sent = await calls(page, 'acp_send_prompt');
  expect(sent).toHaveLength(1);
  expect(sent[0].params.attachments.map((one: any) => one.type)).toEqual(['image', 'uploaded', 'uploaded']);
});

test('cancelling an upload removes it on the computer too, also in the middle of a chunk', async ({ page }) => {
  await openChat(page);
  await gate(page, 'hold', 1);
  await page.getByTestId('composer-file-input').setInputFiles(file('trace.log', 1024 * KIB));
  await expect(item(page, 0).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '25');
  await page.getByRole('button', { name: '取消上传 trace.log' }).click();
  await expect(item(page, 0)).toHaveCount(0);
  await gate(page, 'pass');
  await expect.poll(() => uploads(page)).toEqual([]);
  expect(await calls(page, 'acp_attachment_discard')).toHaveLength(1);
});

test('files that do not fit are named with their reason and change nothing else', async ({ page }) => {
  await openChat(page);
  const problem = page.getByTestId('composer-image-problem');
  await page.getByTestId('composer-file-input').setInputFiles([
    file('huge.bin', 5 * 1024 * KIB + 1), file('empty.txt', 0), file('fine.txt', 5),
  ]);
  await expect(problem).toContainText('huge.bin：超过 5 MiB');
  await expect(problem).toContainText('empty.txt：文件是空的');
  await expect(item(page, 0)).toContainText('fine.txt');
  await page.getByTestId('composer-image-input').setInputFiles({ name: 'one.png', mimeType: 'image/png', buffer: PNG });
  await expect(page.getByTestId('composer-image-strip').locator('img')).toHaveCount(1);
  // Pictures and files count together, whichever way they are added.
  await page.getByTestId('composer-file-input').setInputFiles([
    ...Array.from({ length: 5 }, (_, i) => file(`n${i}.txt`, 5)),
    { name: 'two.png', mimeType: 'image/png', buffer: PNG }, { name: 'three.png', mimeType: 'image/png', buffer: PNG },
  ]);
  await expect(problem).toContainText('three.png：一条消息最多 8 个图片和文件');
  await expect(page.getByTestId('composer-image-strip').locator('img')).toHaveCount(2);
  await expect(page.locator('[data-kind="file"]')).toHaveCount(6);
  await page.getByTestId('composer-file-input').setInputFiles(file('late.txt', 5));
  await expect(problem).toContainText('late.txt');
  await expect(page.locator('[data-kind="file"]')).toHaveCount(6);
});

test('a file that the computer no longer has is uploaded again before the message is sent', async ({ page }) => {
  await openChat(page);
  await page.getByTestId('chat-composer-input').fill('Read this');
  await page.getByTestId('composer-file-input').setInputFiles(file('old.txt', 20));
  await expect(item(page, 0)).toHaveAttribute('data-state', 'ready');
  const [first] = await uploads(page);
  await page.evaluate((id) => (window as any).__CLIORA_MOBILE_BRIDGE__.invoke('mobile_send_rpc', {
    request: { method: 'acp_attachment_discard', params: { upload_id: id } },
  }), first.id);
  await page.getByTestId('composer-send-btn').click();
  await expect(item(page, 0).getByRole('alert')).toContainText('电脑上已没有这个文件');
  await expect(page.getByTestId('mobile-toast')).not.toContainText('attachment_not_found');
  await expect(page.getByTestId('chat-composer-input')).toHaveValue('Read this');
  await page.getByTestId('draft-file-retry-0').click();
  await expect(item(page, 0)).toHaveAttribute('data-state', 'ready');
  await page.getByTestId('composer-send-btn').click();
  await expect(item(page, 0)).toHaveCount(0);
  const stored = await uploads(page);
  expect(stored).toHaveLength(1);
  expect(stored[0].id).not.toBe(first.id);
  expect(stored[0].sent).toBe(true);
});

const forget = (page: Page, id: string) => page.evaluate((upload_id) => (window as any).__CLIORA_MOBILE_BRIDGE__.invoke('mobile_send_rpc', {
  request: { method: 'acp_attachment_discard', params: { upload_id } },
}), id);
const threeFiles = [file('a.txt', 20), file('gone.log', 300 * KIB), file('c.txt', 20)];
/** One of three files is gone: it alone fails, is uploaded again under a new id, and its old upload is dropped. */
async function onlyTheMissingOne(page: Page, send: string) {
  const files = page.locator('[data-kind="file"]');
  await expect(page.locator('[data-kind="file"][data-state="ready"]')).toHaveCount(3);
  const before = await uploads(page);
  await forget(page, before[1].id);
  await page.getByTestId(send).click();
  await expect(item(page, 1)).toHaveAttribute('data-state', 'failed');
  await expect(item(page, 1).getByRole('alert')).toContainText('电脑上已没有这个文件');
  expect(await files.evaluateAll((all) => all.map((one) => one.getAttribute('data-state')))).toEqual(['ready', 'failed', 'ready']);
  await expect(page.getByTestId(send)).toBeDisabled();
  const sent = (await chunks(page)).length;
  await page.getByTestId('draft-file-retry-1').click();
  await expect(item(page, 1)).toHaveAttribute('data-state', 'ready');
  expect((await chunks(page)).slice(sent).map(({ name }) => name)).toEqual(['gone.log', 'gone.log']);
  expect((await calls(page, 'acp_attachment_discard')).map((call: any) => call.params.upload_id)).toEqual([before[1].id, before[1].id]);
  await page.getByTestId(send).click();
  await expect.poll(async () => (await uploads(page)).map(({ name, sent: used }) => [name, used]).sort())
    .toEqual([['a.txt', true], ['c.txt', true], ['gone.log', true]]);
  expect((await uploads(page)).map(({ id }) => id)).toEqual(expect.arrayContaining([before[0].id, before[2].id]));
}

for (const state of ['ready', 'running'] as const) {
  test(`one of three files is gone: a message to a session that is ${state} asks for that one only`, async ({ page }) => {
    await openChat(page, { sessionState: state });
    await page.getByTestId('chat-composer-input').fill('Compare these');
    await page.getByTestId('composer-file-input').setInputFiles(threeFiles);
    await onlyTheMissingOne(page, state === 'ready' ? 'composer-send-btn' : 'composer-queue-btn');
    await expect(page.locator('[data-kind="file"]')).toHaveCount(0);
  });
}

test('one of three files is gone: a new session asks for that one only', async ({ page }) => {
  await openNew(page);
  await page.getByTestId('home-new-chat-fab').click();
  await page.getByTestId('new-chat-prompt-input').fill('Compare these');
  await page.getByTestId('new-chat-file-input').setInputFiles(threeFiles);
  await onlyTheMissingOne(page, 'new-chat-submit-btn');
  await expect(page.getByTestId('chat-screen')).toBeVisible();
});

test('"add" opens the camera where there is one, and says why a session elsewhere takes no files', async ({ page }) => {
  await page.addInitScript(() => {
    if (!('capture' in HTMLInputElement.prototype)) {
      Object.defineProperty(HTMLInputElement.prototype, 'capture', {
        configurable: true,
        get() { return this.getAttribute('capture') ?? ''; },
        set(value) { this.setAttribute('capture', value); },
      });
    }
  });
  await openChat(page, { snapshot: { transport: {
    kind: 'sshStdio', target: 'remote', name: null, host: 'build', scheme: null, secure: null, auth: 'none',
    generation: 1, phase: 'ready', error: null,
  } } });
  await page.getByTestId('composer-add-btn').click();
  await expect(page.getByTestId('composer-attach-btn')).toHaveText('图片');
  await expect(page.getByTestId('composer-upload-unavailable')).toContainText('SSH 主机和远程端点上的会话不支持文件');
  await expect(page.getByTestId('composer-file-input')).toHaveCount(0);
  await expect(page.getByTestId('composer-camera-input')).toHaveAttribute('capture', 'environment');
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByTestId('composer-photo-btn').click()]);
  await chooser.setFiles({ name: 'photo.png', mimeType: 'image/png', buffer: PNG });
  await expect(page.getByTestId('composer-image-strip').locator('img')).toHaveCount(1);
});

for (const [name, options] of [['an older computer', { legacyHost: true }], ['a computer without a camera to offer', {}]] as const) {
  test(`${name}: only what works is offered`, async ({ page }) => {
    await openChat(page, options);
    await page.getByTestId('composer-add-btn').click();
    await expect(page.getByTestId('composer-attach-btn')).toBeVisible();
    await expect(page.getByTestId('composer-photo-btn')).toHaveCount(0);
    await expect(page.getByTestId('composer-upload-btn')).toHaveCount('legacyHost' in options ? 0 : 1);
    await expect(page.getByTestId('composer-upload-unavailable')).toHaveCount(0);
  });
}

test('a read-only phone cannot add anything', async ({ page }) => {
  await openChat(page, { permission: 'readonly' });
  await expect(page.getByTestId('chat-readonly-strip')).toBeVisible();
  await expect(page.getByTestId('composer-add-btn')).toHaveCount(0);
  await expect(page.getByTestId('composer-file-input')).toHaveCount(0);
});

test('a new session starts with its files, and neither a terminal nor an SSH host drops them in silence', async ({ page }) => {
  await openNew(page, { includeRemoteAndWorktree: true });
  await page.getByTestId('home-new-chat-fab').click();
  await gate(page, 'hold');
  await page.getByTestId('new-chat-prompt-input').fill('Look into this');
  await page.getByTestId('new-chat-file-input').setInputFiles(file('trace.log', 300 * KIB));
  await expect(item(page, 0)).toHaveAttribute('data-state', 'uploading');
  await expect(page.getByTestId('new-chat-submit-btn')).toBeDisabled();
  await gate(page, 'pass');
  await expect(item(page, 0)).toHaveAttribute('data-state', 'ready');

  await page.getByTestId('new-chat-mode').click();
  await page.getByTestId('new-chat-mode-terminal').click();
  await expect(page.getByTestId('new-chat-blocker')).toContainText('终端不支持图片和文件');
  await expect(page.getByTestId('new-chat-submit-btn')).toBeDisabled();
  await page.getByTestId('new-chat-mode').click();
  await page.getByTestId('new-chat-mode-acp').click();

  await page.getByTestId('new-chat-submit-btn').click();
  await expect(page.getByTestId('chat-screen')).toBeVisible();
  const [launch] = await calls(page, 'launch_session');
  const [stored] = await uploads(page);
  expect(launch.params.request.initial_attachments).toEqual([{ type: 'uploaded', upload_id: stored.id }]);
  expect(stored.sent).toBe(true);
  await page.goBack();
  await page.getByTestId('home-new-chat-fab').click();
  await expect(page.locator('[data-kind="file"]')).toHaveCount(0);
});

test('an older computer keeps the direct way to the pictures of a new session', async ({ page }) => {
  await openNew(page, { legacyHost: true });
  await page.getByTestId('home-new-chat-fab').click();
  await expect(page.getByTestId('new-chat-submit-btn')).toBeEnabled();
  await expect(page.getByTestId('new-chat-file-input')).toHaveCount(0);
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByTestId('new-chat-attach-image-btn').click()]);
  await chooser.setFiles({ name: 'a.png', mimeType: 'image/png', buffer: PNG });
  await expect(page.getByTestId('new-chat-attachment-list').locator('img')).toHaveCount(1);
});

test('pictures and files follow to another computer; what does not fit stays in the first draft and is named', async ({ page }) => {
  await openNew(page, { noTerminals: true, hostBSessions: 2, hostBPermission: 'control' });
  const computer = page.getByTestId('new-chat-computer');
  const go = async (id: string) => {
    await computer.click();
    await page.getByTestId(`new-chat-computer-${id}`).click();
    await expect(computer).toContainText(id === 'host-studio' ? 'Studio-Linux' : 'MacMini-Build');
  };
  const files = page.locator('[data-kind="file"]');
  const picker = page.getByTestId('new-chat-file-input');
  await page.getByTestId('host-switcher-pill').click();
  await page.getByTestId('host-switch-all').click();
  await page.getByTestId('home-new-chat-fab').click();
  await expect(computer).toContainText('Studio-Linux');
  await picker.setInputFiles(Array.from({ length: 6 }, (_, i) => file(`first-${i}.txt`, 10)));
  await expect(files.last()).toHaveAttribute('data-state', 'ready');
  const old = (await uploads(page)).map(({ id }) => id);
  await go('host-macmini');
  await expect(files).toHaveCount(6);
  await expect(page.locator('[data-kind="file"][data-state="ready"]')).toHaveCount(6);
  await expect(page.getByTestId('new-chat-attachments-left')).toHaveCount(0);
  const now = await uploads(page);
  expect(now).toHaveLength(6);
  expect(now.filter(({ id }) => old.includes(id))).toEqual([]);
  expect((await chunks(page)).slice(-6).map(({ hostId }) => hostId)).toEqual(Array(6).fill('host-macmini'));

  // The first computer gets a draft of its own again, which meets the six files on the other one.
  const openOn = async (host: string) => {
    await page.goBack();
    await page.getByTestId('host-switcher-pill').click();
    await page.getByTestId(host).click();
    await page.getByTestId('home-new-chat-fab').click();
  };
  await openOn('host-switch-host-studio');
  await expect(files).toHaveCount(0);
  await page.getByTestId('new-chat-image-input').setInputFiles({ name: 'shot.png', mimeType: 'image/png', buffer: PNG });
  await expect(page.getByTestId('new-chat-attachment-list').locator('img')).toHaveCount(1);
  await picker.setInputFiles(Array.from({ length: 3 }, (_, i) => file(`second-${i}.txt`, 10)));
  await expect(files.last()).toHaveAttribute('data-state', 'ready');
  await openOn('host-switch-all');
  await expect(files).toHaveCount(3);
  await go('host-macmini');
  await expect(files).toHaveCount(7);
  await expect(page.getByTestId('new-chat-attachment-list').locator('img')).toHaveCount(1);
  const left = page.getByTestId('new-chat-attachments-left');
  await expect(left).toContainText('仍在 Studio-Linux 的草稿中：second-1.txt · second-2.txt');
  await left.getByRole('button').click();
  await expect(left).toHaveCount(0);
  await openOn('host-switch-host-studio');
  await expect(files).toHaveCount(2);
  await expect(page.locator('[data-kind="file"][data-state="ready"]')).toHaveCount(2);
});

test('a start that the computer refuses because of a used file asks to look first', async ({ page }) => {
  await openNew(page, { rpcErrors: { launch_session: {
    code: 'conflict', message: 'attachment_already_sent: 附件已用于另一个会话', retryable: false,
  } } });
  await page.getByTestId('home-new-chat-fab').click();
  await page.getByTestId('new-chat-file-input').setInputFiles(file('trace.log', 10));
  await expect(item(page, 0)).toHaveAttribute('data-state', 'ready');
  await page.getByTestId('new-chat-submit-btn').click();
  await expect(page.getByTestId('new-chat-problem')).toContainText('会话可能已经启动');
  await expect(page.getByTestId('new-chat-submit-btn')).toBeDisabled();
  await expect(item(page, 0)).toHaveAttribute('data-state', 'failed');
});
