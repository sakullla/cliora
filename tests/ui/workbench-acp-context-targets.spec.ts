import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';

/**
 * A right-click in a conversation names what it landed on (ADR-6, R10): a code block, a
 * tool card, a terminal, a file path, an agent dispatch and a message each lead with
 * their own entries, the conversation's own entries stay after a divider, and a place
 * that is none of these keeps the menu it always had. The floating selection bar and the
 * menu never show together.
 */

const SENDER = 'main-0123456789abcdef';
const RECIPIENT = 'worker-fedcba9876543210';

const panelOf = (page: Page) => page.locator('[data-acp="true"][data-pane-session="a1"]');
const menu = (page: Page) => page.getByRole('menu', { name: '对话菜单' });
const firstItem = (page: Page) => menu(page).getByRole('menuitem').first();
const item = (page: Page, name: string) => menu(page).getByRole('menuitem', { name, exact: true });
const testState = (page: Page) => page.evaluate(() => (window as any).__acpTest);
const copied = (page: Page) => page.evaluate(() => (window as any).__copied as string[]);

async function openConversation(page: Page, state = 'ready') {
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1',
      directory: 'C:/work',
      state: state as never,
      terminals: [{
        terminalId: 't1',
        command: 'npm run build',
        cwd: 'C:/work',
        output: 'compiling\ndone\n',
        truncated: false,
        exitStatus: null,
        released: false,
        agentOwned: false,
      }] as never,
      timeline: [
        { kind: 'message', id: 'u1', role: 'user', text: '构建一下', truncated: false, turnId: 'turn-1', subagent: null },
        // Inside the turn's work process: a tool step with its terminal and the place it touched.
        toolItem('run', {
          title: 'npm run build',
          toolKind: 'execute',
          status: 'completed',
          content: [{ type: 'terminal', terminalId: 't1' }],
          locations: [{ path: 'C:/work/src/app.ts', line: 3 }],
        }),
        // The reply after the last tool call: a code block, an agent dispatch, a plain message.
        agentMessage('code-reply', '下面是脚本：\n\n```bash\necho hello\n```\n'),
        { kind: 'message', id: 'dispatch', role: 'session', text: 'role: reviewer\ndecision: proceed\n审查通过，可以合并', truncated: false, turnId: 'turn-1', subagent: null, sender: SENDER, recipient: RECIPIENT },
        agentMessage('link-reply', '入口在 [main.ts](src/main.ts) 里。'),
        agentMessage('final', 'plain reply text'),
      ] as never,
    })],
  });
  await openWorkbench(page);
  await expect(panelOf(page)).toBeVisible();
  // Copies are recorded instead of reaching the system clipboard.
  await page.evaluate(() => {
    (window as any).__copied = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (value: string) => { (window as any).__copied.push(value); } },
    });
  });
  await settled(page);
}

/** The finished turn folds its work process; the step is inside it. */
async function openProcess(page: Page) {
  const process = panelOf(page).getByRole('region', { name: '工作过程' }).getByRole('button', { name: /^工作过程/ });
  await process.click();
  await expect(panelOf(page).locator('[data-item-id="tool:run"]')).toBeVisible();
  await settled(page);
}

/** A trigger-less menu closes on any scroll, so a right-click waits until the timeline
 *  has finished following what an expanded step added. */
async function settled(page: Page) {
  const log = panelOf(page).getByRole('log');
  let last = '';
  await expect.poll(async () => {
    const now = await log.evaluate((node) => `${node.scrollTop}:${node.scrollHeight}`);
    const same = now === last;
    last = now;
    return same;
  }, { intervals: [120, 120, 120, 240, 240] }).toBe(true);
}

async function closeMenu(page: Page) {
  await page.keyboard.press('Escape');
  await expect(menu(page)).toBeHidden();
}

test('a code block offers copy, quote and wrap first', async ({ page }) => {
  await openConversation(page);
  const code = panelOf(page).locator('[data-item-id="code-reply"] [data-acp-ctx="code"]');
  await expect(code).toContainText('echo hello');
  await code.locator('pre').click({ button: 'right' });
  await expect(menu(page)).toBeVisible();
  await expect(firstItem(page)).toHaveAccessibleName('复制代码');
  await expect(item(page, '引用代码到输入框')).toBeVisible();
  // The conversation's own entries stay below the part's.
  await expect(item(page, '会话操作…')).toBeVisible();

  await item(page, '自动换行').click();
  await expect(menu(page)).toBeHidden();
  await expect(code).toHaveAttribute('data-wrap', 'true');

  await code.locator('pre').click({ button: 'right' });
  await item(page, '复制代码').click();
  await expect.poll(() => copied(page)).toEqual(['echo hello']);

  await code.locator('pre').click({ button: 'right' });
  await item(page, '引用代码到输入框').click();
  await expect(panelOf(page).locator('[data-acp-composer] textarea')).toHaveValue('> ```\n> echo hello\n> ```\n\n');
});

test('a tool step offers its command, output and fold, and a terminal inside can be stopped', async ({ page }) => {
  await openConversation(page);
  await openProcess(page);
  const step = panelOf(page).locator('[data-acp-ctx="tool"][data-item-id="tool:run"]');
  const toggle = step.locator('[aria-expanded]').first();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click({ button: 'right' });
  await expect(firstItem(page)).toHaveAccessibleName('复制命令');
  await item(page, '复制输出').click();
  await expect.poll(() => copied(page)).toEqual(['compiling\ndone\n']);

  // Folding goes through the step's own state.
  await toggle.click({ button: 'right' });
  await item(page, '展开').click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await settled(page);

  // The terminal inside answers for itself, with a stop while it runs.
  const terminal = step.locator('[data-acp-ctx="terminal"][data-terminal-id="t1"]');
  await terminal.locator('pre').click({ button: 'right' });
  await expect(firstItem(page)).toHaveAccessibleName('复制命令');
  await item(page, '停止').click();
  await expect.poll(async () => (await testState(page)).kills).toEqual([['a1', 't1']]);

  await toggle.click({ button: 'right' });
  await item(page, '收起').click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
});

test('a file path copies, mentions and opens the whole path', async ({ page }) => {
  await openConversation(page);
  await openProcess(page);
  await panelOf(page).locator('[data-item-id="tool:run"] [aria-expanded]').first().click();
  const path = panelOf(page).locator('[data-acp-ctx="path"][data-acp-ctx-path="C:/work/src/app.ts"]');
  await expect(path).toBeVisible();
  await settled(page);
  await path.click({ button: 'right' });
  await expect(firstItem(page)).toHaveAccessibleName('复制文件路径');
  await expect(item(page, '引用为 @ 文件')).toBeVisible();
  await item(page, '在外部打开').click();
  await expect.poll(async () => (await testState(page)).opens).toEqual([['a1', 'C:/work/src/app.ts:3']]);

  await path.click({ button: 'right' });
  await item(page, '复制文件路径').click();
  await expect.poll(() => copied(page)).toEqual(['C:/work/src/app.ts']);

  // 引用为 @ 文件 visibly lands in the composer: an attachment chip for the whole path,
  // marked as just arrived; asking again does not add a second chip but marks it again.
  const chip = panelOf(page).locator('[data-acp-composer] [data-attachment="file"][data-attachment-path="C:/work/src/app.ts"]');
  await expect(chip).toHaveCount(0);
  await path.click({ button: 'right' });
  await item(page, '引用为 @ 文件').click();
  await expect(menu(page)).toHaveCount(0);
  await expect(chip).toBeVisible();
  await expect(chip).toContainText('app.ts');
  await expect(chip).toHaveAttribute('data-arrived', '');
  await expect(chip).not.toHaveAttribute('data-arrived', /.*/, { timeout: 4000 });
  await path.click({ button: 'right' });
  await item(page, '引用为 @ 文件').click();
  await expect(chip).toHaveCount(1);
  await expect(chip).toHaveAttribute('data-arrived', '');
});

test('a file link in a reply copies, mentions and opens its path', async ({ page }) => {
  await openConversation(page);
  const link = panelOf(page).locator('[data-item-id="link-reply"] [data-acp-ctx="path"][data-acp-ctx-path="src/main.ts"]');
  await expect(link).toBeVisible();
  await link.locator('a').click({ button: 'right' });
  await expect(menu(page)).toBeVisible();
  await expect(firstItem(page)).toHaveAccessibleName('复制文件路径');
  await expect(item(page, '引用为 @ 文件')).toBeVisible();
  // The conversation's own entries stay below the link's.
  await expect(item(page, '会话操作…')).toBeVisible();
  await item(page, '在外部打开').click();
  await expect.poll(async () => (await testState(page)).opens).toEqual([['a1', 'src/main.ts']]);

  await link.locator('a').click({ button: 'right' });
  await item(page, '复制文件路径').click();
  await expect.poll(() => copied(page)).toEqual(['src/main.ts']);

  await link.locator('a').click({ button: 'right' });
  await item(page, '引用为 @ 文件').click();
  await expect(panelOf(page).locator('[data-acp-composer] [data-attachment="file"][data-attachment-path="src/main.ts"]')).toBeVisible();
});

test('an agent dispatch copies its whole session id and its content', async ({ page }) => {
  await openConversation(page);
  const entry = panelOf(page).locator('[data-acp-ctx="agent"][data-item-id="dispatch"]');
  await expect(entry).toBeVisible();
  await entry.locator('[data-acp-meta-chip="role"]').click({ button: 'right' });
  await expect(firstItem(page)).toHaveAccessibleName('复制完整会话 ID');
  await expect(item(page, '复制派发内容')).toBeVisible();
  await expect(item(page, '展开')).toBeVisible();
  await item(page, '复制完整会话 ID').click();
  await expect.poll(() => copied(page)).toEqual([SENDER]);

  await entry.locator('[data-acp-meta-chip="role"]').click({ button: 'right' });
  await item(page, '展开').click();
  await expect(entry).toHaveAttribute('data-open', 'true');
});

test('a message copies or quotes itself; elsewhere the menu stays as it was', async ({ page }) => {
  await openConversation(page);
  const reply = panelOf(page).locator('[data-acp-ctx="message"][data-item-id="final"]');
  await expect(reply).toContainText('plain reply text');
  await reply.getByText('plain reply text').click({ button: 'right' });
  await expect(firstItem(page)).toHaveAccessibleName('复制消息');
  await item(page, '引用这条消息').click();
  await expect(panelOf(page).locator('[data-acp-composer] textarea')).toHaveValue('> plain reply text\n\n');

  // The open area of the timeline is no part: the conversation's own menu, never an empty one.
  await settled(page);
  const log = panelOf(page).getByRole('log');
  await log.evaluate((node) => {
    const box = node.getBoundingClientRect();
    node.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: box.left + 40, clientY: box.top + 40 }));
  });
  await expect(menu(page)).toBeVisible();
  await expect(firstItem(page)).toHaveAccessibleName(/^查找对话内容/);
  await expect(menu(page).locator('[data-acp-ctx-item]')).toHaveCount(0);
  await closeMenu(page);
});

test('the selection bar gives way to the menu and stays away once it closes', async ({ page }) => {
  await openConversation(page);
  const reply = panelOf(page).locator('[data-acp-ctx="message"][data-item-id="final"]');
  const text = reply.getByText('plain reply text');
  await expect(text).toBeVisible();
  const bar = panelOf(page).locator('[data-acp-selection-bar]');
  // The reply's Markdown loads lazily and can replace the plain body under a selection,
  // so the drag and the right-click are retried together until both land on one body.
  await expect(async () => {
    if (await menu(page).isVisible()) await closeMenu(page);
    const box = (await text.boundingBox())!;
    // A primary-button drag over the words shows the floating bar.
    await page.mouse.move(box.x + 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2, { steps: 4 });
    await page.mouse.up();
    await expect(bar).toBeVisible({ timeout: 1000 });

    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { button: 'right' });
    await expect(menu(page)).toBeVisible({ timeout: 1000 });
    // The selection leads, the message's entries follow.
    await expect(firstItem(page)).toHaveAccessibleName(/^复制 /, { timeout: 1000 });
  }).toPass();
  await expect(bar).toBeHidden();
  await expect(item(page, '复制消息')).toBeVisible();
  await closeMenu(page);
  // Nothing brings the bar back over the text once the menu is gone.
  await expect(bar).toBeHidden();
});
