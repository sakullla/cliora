import { type Locator, type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { installAcpMock, openWorkbench, snapshot } from './acpMock';

/**
 * R6 / ADR-6: a long paste folds into a block the tray holds while the draft shows its
 * reference; expanding it gives the text back, × removes it, and a send or a queued
 * prompt carries the whole text. The pictures and files a draft carries are kept by the
 * host across a reload; a kept file that no longer exists is marked and can be removed.
 * Synthetic IPC only: the host's storage and its export/sync exclusion are covered by
 * the Rust tests in src-tauri/src/acp/drafts.rs.
 */

const panelOf = (page: Page, id = 'a1') => page.locator(`[data-acp="true"][data-pane-session="${id}"]`);
const inputOf = (panel: Locator) => panel.getByRole('combobox', { name: '给 Codex 的消息', exact: true })
  .or(panel.getByRole('textbox', { name: '给 Codex 的消息', exact: true }));
const testState = (page: Page) => page.evaluate(() => (window as any).__acpTest);
const textAgent = { protocolVersion: 1, agentInfo: null, promptCapabilities: { image: false, audio: false, embeddedContext: false }, sessionCapabilities: { list: false, resume: false, delete: false, close: false }, loadSession: false, authMethods: [] };
const imageAgent = { ...textAgent, promptCapabilities: { image: true, audio: false, embeddedContext: true } };
/** A 1×1 PNG. */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

/** A build log: 30 lines, with a tab, a Windows line break and things shaped like references. */
const LOG = [
  ...Array.from({ length: 27 }, (_, index) => `[build] step ${index + 1}\tok`),
  'error: [图片 1] is not a picture\r',
  'see [粘贴文本 1 · 3 行] in the notes',
  '  done  ',
].join('\n');

/** Paste plain text as a clipboard paste does; resolves to whether the input took it over. */
function pasteText(target: Locator, text: string): Promise<boolean> {
  return target.evaluate((node, text) => {
    const transfer = new DataTransfer();
    transfer.setData('text/plain', text);
    return !node.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  }, text);
}

async function pasteImage(target: Locator, name: string) {
  await target.evaluate((node, { name, data }) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([Uint8Array.from(atob(data), (char) => char.charCodeAt(0))], name, { type: 'image/png' }));
    node.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  }, { name, data: PNG });
}

test('a long paste folds into a block that expands back into text, is removed with ×, and is sent whole', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', agent: textAgent })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);
  await expect(input).toBeVisible();
  const blocks = panel.locator('[data-attachment="text"]');

  await input.fill('请分析：');
  expect(await pasteText(input, LOG)).toBe(true);
  await expect(input).toHaveValue('请分析： [粘贴文本 1 · 30 行] ');
  await expect(blocks).toHaveCount(1);
  await expect(blocks.first()).toContainText('粘贴文本 1');
  await expect(blocks.first()).toContainText('[build] step 1');
  await expect(blocks.first()).toContainText('30 行');
  // The reference is marked under the draft like an image reference.
  await expect(panel.locator('[data-acp-draft-marks] mark[data-kind="text"]')).toHaveText('[粘贴文本 1 · 30 行]');

  // A second, long single line is block 2; removing block 1 numbers it 1.
  const wide = 'x'.repeat(2500);
  expect(await pasteText(input, wide)).toBe(true);
  await expect(input).toHaveValue('请分析： [粘贴文本 1 · 30 行] [粘贴文本 2 · 1 行] ');
  await panel.getByRole('button', { name: '移除附件 粘贴文本 1', exact: true }).click();
  await expect(input).toHaveValue('请分析： [粘贴文本 1 · 1 行] ');
  await expect(blocks).toHaveCount(1);
  // Expanding it puts the text back as ordinary text.
  await panel.locator('[data-acp-text-expand="1"]').click();
  await expect(input).toHaveValue(`请分析： ${wide} `);
  await expect(blocks).toHaveCount(0);

  // Sent, the block's text goes out exactly as it was pasted.
  await input.fill('请分析：');
  await pasteText(input, LOG);
  await expect(blocks).toHaveCount(1);
  await input.press('Enter');
  await expect.poll(async () => (await testState(page)).prompts).toEqual([['a1', `请分析： ${LOG}`]]);
  await expect(input).toHaveValue('');
  await expect(blocks).toHaveCount(0);
  // The draft was never saved with a reference standing for the text.
  const drafts = await page.evaluate(() => localStorage.getItem('cliora:acp-drafts') ?? '');
  expect(drafts).not.toContain('[粘贴文本');
});

test('a draft with a folded paste is saved expanded and a queued prompt carries the whole text', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', agent: textAgent, state: 'running', timeline: [{ kind: 'message', id: 'turn-1-user', role: 'user', text: '开始', truncated: false, turnId: 'turn-1', subagent: null }] as never })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);
  await expect(panel.getByRole('button', { name: '停止', exact: true })).toBeVisible();

  await input.fill('排队：');
  await pasteText(input, LOG);
  await expect(input).toHaveValue('排队： [粘贴文本 1 · 30 行] ');
  // The saved draft holds the text the reference stands for.
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('cliora:acp-drafts') || '{}').a1 ?? '')).toBe(`排队： ${LOG} `);
  await input.press('Enter');
  await expect.poll(async () => (await testState(page)).conversations.find((item: any) => item.id === 'a1').queue?.items?.[0]?.text).toBe(`排队： ${LOG}`);
  await expect(input).toHaveValue('');
  await expect(panel.locator('[data-attachment="text"]')).toHaveCount(0);
});

test('a short paste stays typed text, and Enter, Shift+Enter and Ctrl+Enter keep their meaning', async ({ page }) => {
  await installAcpMock(page, { interaction: 'acp', conversations: [snapshot({ id: 'a1', agent: textAgent })] });
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);
  await expect(input).toBeVisible();

  // Below both bounds the browser pastes as usual: the input does not take it over.
  expect(await pasteText(input, Array.from({ length: 19 }, (_, index) => `line ${index}`).join('\n'))).toBe(false);
  expect(await pasteText(input, 'y'.repeat(1999))).toBe(false);
  await expect(panel.locator('[data-attachment="text"]')).toHaveCount(0);

  await input.fill('第一行');
  await input.press('Shift+Enter');
  await input.pressSequentially('第二行');
  await expect(input).toHaveValue('第一行\n第二行');
  await input.press('Enter');
  await expect.poll(async () => (await testState(page)).prompts).toEqual([['a1', '第一行\n第二行']]);
  await expect(input).toHaveValue('');
  await input.fill('立即发送');
  await input.press('Control+Enter');
  await expect.poll(async () => (await testState(page)).prompts.length).toBe(2);
  expect((await testState(page)).prompts[1]).toEqual(['a1', '立即发送']);
});

test('a draft picture survives a reload, and a kept file that no longer exists is marked and removable', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({ id: 'a1', agent: imageAgent }), snapshot({ id: 'b1', agent: textAgent, nativeSessionId: 'native-b1' })],
    draftAttachments: {
      b1: [
        { type: 'file', name: 'gone.md', path: 'C:/work/gone.md' },
        { type: 'file', name: 'kept.md', path: 'C:/work/kept.md' },
      ],
    },
    missingPaths: ['C:/work/gone.md'],
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);
  await expect(input).toBeVisible();

  await pasteImage(input, 'image.png');
  await expect(panel.locator('[data-attachment="image"]')).toHaveCount(1);
  await expect(input).toHaveValue('[图片 1] ');
  // The host keeps the picture (bytes included) for this draft.
  await expect.poll(async () => {
    const writes = (await testState(page)).draftAttachmentWrites as Array<[string, any[] | null]>;
    const last = writes.filter(([key]) => key === 'a1').at(-1);
    return last?.[1]?.map((item) => [item.type, item.index, item.dataBase64 === PNG]) ?? null;
  }).toEqual([['image', 1, true]]);

  await page.reload();
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const again = panelOf(page);
  await expect(inputOf(again)).toHaveValue('[图片 1] ');
  const image = again.locator('[data-attachment="image"]');
  await expect(image).toHaveCount(1);
  await expect(image).toContainText('图片 1');
  await expect(image.locator('img')).toHaveAttribute('src', `data:image/png;base64,${PNG}`);
  // Sent, the draft keeps nothing any more.
  await inputOf(again).press('Enter');
  await expect.poll(async () => (await testState(page)).attachments.at(-1)).toEqual(['a1', [{ type: 'image', mimeType: 'image/png', dataBase64: PNG }]]);
  await expect.poll(async () => ((await testState(page)).draftAttachmentWrites as Array<[string, unknown]>).filter(([key]) => key === 'a1').at(-1)).toEqual(['a1', null]);

  // The other conversation kept two files; one of them is gone.
  await page.locator('[role="tab"][data-session-id="b1"]').click();
  const other = panelOf(page, 'b1');
  await expect(other).toBeVisible();
  const files = other.locator('[data-attachment="file"]');
  await expect(files).toHaveCount(2);
  const gone = other.locator('[data-attachment="file"][data-missing]');
  await expect(gone).toHaveCount(1);
  await expect(gone).toContainText('gone.md');
  await expect(gone).toContainText('已失效');
  // It is not sent; the person is told to remove it.
  const otherInput = inputOf(other);
  await otherInput.fill('看看这两个文件');
  await otherInput.press('Enter');
  await expect(other.getByText('附件 gone.md 已失效，请移除后再发送')).toBeVisible();
  expect((await testState(page)).prompts.filter(([id]: [string]) => id === 'b1')).toEqual([]);
  await other.getByRole('button', { name: '移除附件 gone.md', exact: true }).click();
  await expect(files).toHaveCount(1);
  await otherInput.press('Enter');
  await expect.poll(async () => (await testState(page)).attachments.at(-1)).toEqual(['b1', [{ type: 'file', path: 'C:/work/kept.md' }]]);
});

test('R6 / ADR-10: oversized draft attachments warn visibly without silent loss, stay sendable and removable', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({ id: 'a1', agent: imageAgent })],
    // One 1x1 PNG entry serializes to ~215 bytes; two exceed 320 bytes so the host refuses like >24 MiB.
    draftAttachmentMaxBytes: 320,
  });
  await openWorkbench(page);
  const panel = panelOf(page);
  const input = inputOf(panel);
  await expect(input).toBeVisible();

  // First image fits and saves cleanly with no unsaved warning.
  await pasteImage(input, 'first.png');
  await expect(panel.locator('[data-attachment="image"]')).toHaveCount(1);
  await expect.poll(async () => ((await testState(page)).draftAttachmentWrites as Array<[string, any[] | null]>).filter(([k]) => k === 'a1').length).toBe(1);
  await expect(panel.locator('[data-acp-draft-unsaved]')).toHaveCount(0);

  // Second image pushes over the save limit: visible warning appears, both stay in tray, no silent delete.
  await pasteImage(input, 'second.png');
  await expect(panel.locator('[data-attachment="image"]')).toHaveCount(2);
  const unsavedNotice = panel.locator('[data-acp-draft-unsaved]');
  await expect(unsavedNotice).toBeVisible();
  await expect(unsavedNotice).toContainText('附件未保存，重启后不会保留');
  const deletes = ((await testState(page)).draftAttachmentWrites as Array<[string, unknown]>).filter(([k, v]) => k === 'a1' && v === null);
  expect(deletes).toEqual([]);

  // Reloading keeps the earlier saved image and explicitly notifies about the unsaved oversized attachments.
  await page.reload();
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const reloaded = panelOf(page);
  await expect(reloaded.locator('[data-attachment="image"]')).toHaveCount(1);
  const reloadNotice = reloaded.locator('[data-acp-draft-unsaved="reloaded"]');
  await expect(reloadNotice).toBeVisible();
  await expect(reloadNotice).toContainText('未保存');

  // Adding a second image again brings back the live unsaved warning; removing it clears the warning.
  const reloadedInput = inputOf(reloaded);
  await pasteImage(reloadedInput, 'second-again.png');
  await expect(reloaded.locator('[data-attachment="image"]')).toHaveCount(2);
  await expect(reloaded.locator('[data-acp-draft-unsaved]')).toContainText('附件未保存，重启后不会保留');
  await reloaded.locator('[data-attachment="image"]').nth(1).locator('button[aria-label^="移除附件"]').click();
  await expect(reloaded.locator('[data-attachment="image"]')).toHaveCount(1);
  await expect(reloaded.locator('[data-acp-draft-unsaved]')).toHaveCount(0);

  // Oversized attachments remain sendable; sending delivers all of them and clears the warning.
  await pasteImage(reloadedInput, 'send-both.png');
  await expect(reloaded.locator('[data-acp-draft-unsaved]')).toContainText('附件未保存，重启后不会保留');
  await reloadedInput.press('Enter');
  await expect.poll(async () => (await testState(page)).attachments.at(-1)?.[1]?.length ?? 0).toBe(2);
  await expect(reloaded.locator('[data-acp-draft-unsaved]')).toHaveCount(0);
});

test('R6 / ADR-10: unsaved attachment notice survives restore id remapping and clears on plain-text send with an empty tray', async ({ page }) => {
  // Simulate desktop restart where saved session old-a1 had oversized unsaved attachments
  // and restore_workbench_sessions assigns it new session id new-a1.
  await page.addInitScript(() => {
    if (!sessionStorage.getItem('__t7b_seeded_unsaved')) {
      sessionStorage.setItem('__t7b_seeded_unsaved', '1');
      localStorage.setItem('cliora:acp-draft-unsaved', JSON.stringify(['old-a1']));
    }
  });
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({ id: 'new-a1', agent: imageAgent })],
    restoredSessions: { 'old-a1': 'new-a1' },
  });
  await openWorkbench(page);
  const panel = panelOf(page, 'new-a1');
  const input = inputOf(panel);
  await expect(input).toBeVisible();

  // Remapping old-a1 -> new-a1 preserves the unsaved flag and surfaces the reload notice on new-a1.
  const reloadNotice = panel.locator('[data-acp-draft-unsaved="reloaded"]');
  await expect(reloadNotice).toBeVisible();
  await expect(reloadNotice).toContainText('未保存');
  await expect(panel.locator('[data-attachment="image"]')).toHaveCount(0);

  // Sending a plain-text prompt with an empty tray clears both the notice and persisted flag.
  await input.fill('继续处理无附件消息');
  await input.press('Enter');
  await expect.poll(async () => (await testState(page)).prompts).toEqual([['new-a1', '继续处理无附件消息']]);
  await expect(reloadNotice).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => localStorage.getItem('cliora:acp-draft-unsaved'))).toBeNull();

  // A subsequent reload does not resurrect the cleared notice.
  await page.reload();
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect(inputOf(panelOf(page, 'new-a1'))).toBeVisible();
  await expect(panelOf(page, 'new-a1').locator('[data-acp-draft-unsaved]')).toHaveCount(0);
});
