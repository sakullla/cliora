import type { Page } from '@playwright/test';
import { assertNoHorizontalOverflow, baseUrl, closeSheet, expect, installBridge, test } from './fixtures';
import type { HarnessOptions } from './harness';

/** Taps are ignored for 300 ms after a request or a list appears. */
const TAP_GUARD_PASSED = 350;

async function openRequest(page: Page, options: HarnessOptions) {
  await installBridge(page, options);
  await page.goto(baseUrl);
  await page.getByTestId('pending-item-attn-1').click();
  await expect(page.getByTestId('approval-dock-card')).toBeVisible();
}

const calls = (page: Page, method: string) => page.evaluate(
  (name) => (window as any).__MOBILE_TEST__.getRpcLog().filter((call: any) => call.method === name),
  method,
);

async function confirmBatch(page: Page) {
  await expect(page.getByTestId('batch-preview-confirm-btn')).toBeVisible();
  await page.waitForTimeout(TAP_GUARD_PASSED);
  await page.getByTestId('batch-preview-confirm-btn').click();
}

test('Chat timeline: default-collapsed 1-line process capsule, inline expand, step detail, and one-tap approval dock', async ({
  page,
}) => {
  await installBridge(page, { pendingMode: 'permissions', includeSecretNotice: true });
  await page.goto(baseUrl);

  await page.getByTestId('pending-item-attn-1').click();
  await expect(page.getByTestId('chat-screen')).toBeVisible();
  await expect(page.getByTestId('chat-title')).toContainText('Authz Refactor');

  // Process capsule starts collapsed as 1 quiet line
  const toggle = page.locator('[data-testid^="process-toggle-"]').first();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');

  // Tap an expanded step -> opens Step Detail sheet
  await page.getByTestId('process-step-tool-read-1').click();
  await expect(page.getByTestId('step-detail-sheet')).toBeVisible();
  await expect(page.getByTestId('step-detail-sheet')).toContainText('check_policy');
  await closeSheet(page, 'step-detail-sheet');

  // Prompt Secrets notice inside Chat stays strictly read-only (zero buttons)
  const chatSecret = page.getByTestId('chat-secret-readonly-notice');
  await expect(chatSecret).toBeVisible();
  await expect(chatSecret.locator('button')).toHaveCount(0);

  // One-tap batch preview & confirm + single approval directly in bottom dock (R1)
  await expect(page.getByTestId('approval-dock-card')).toBeVisible();
  await expect(page.getByTestId('approve-once-req-perm-1')).toBeVisible();
  await page.getByTestId('approval-more').click();
  await page.getByTestId('approval-more-allow-all').click();
  await expect(page.getByTestId('batch-preview-panel')).toBeVisible();
  await confirmBatch(page);
  await expect(page.getByTestId('approval-dock-card')).toBeHidden();

  await assertNoHorizontalOverflow(page, 'chat-390');
});

test('R1: batch approval preview excludes Prompt Secrets, shows partial failure breakdown, retries failed only, and gates persistent rule', async ({
  page,
}) => {
  await installBridge(page, {
    pendingMode: 'three_permissions',
    includeSecretNotice: true,
    batchPartialFailure: true,
    allowPersistentRules: true,
  });
  await page.goto(baseUrl);
  await page.getByTestId('pending-item-attn-1').click();

  // Prompt Secrets stays strictly read-only with zero action buttons
  const secretCard = page.getByTestId('chat-secret-readonly-notice');
  await expect(secretCard).toBeVisible();
  await expect(secretCard.locator('button')).toHaveCount(0);

  // Persistent rule button is available when high-risk rules are allowed
  await page.getByTestId('approval-more').click();
  await expect(page.getByTestId('approval-more-rule')).toBeEnabled();
  await expect(page.getByTestId('approval-more-always')).toBeEnabled();

  // Open batch preview -> contains 3 standard permissions, zero Prompt Secrets
  await page.getByTestId('approval-more-allow-all').click();
  const preview = page.getByTestId('batch-preview-panel');
  await expect(preview).toBeVisible();
  await expect(preview.locator('[data-testid^="batch-preview-item-"]')).toHaveCount(3);
  await expect(preview).not.toContainText('PROD_API_KEY');

  // Confirm batch -> partial result panel shows 1 settled, 1 already_settled, 1 failed
  await confirmBatch(page);
  await expect(page.getByTestId('batch-result-panel')).toBeVisible();
  await expect(page.getByTestId('batch-result-settled')).toBeVisible();
  await expect(page.getByTestId('batch-result-already-settled')).toBeVisible();
  await expect(page.getByTestId('batch-result-failed')).toBeVisible();

  // Retry failed opens preview for ONLY the 1 remaining failed item
  await page.getByTestId('batch-retry-failed-btn').click();
  await expect(preview).toBeVisible();
  await expect(preview.locator('[data-testid^="batch-preview-item-"]')).toHaveCount(1);
  await expect(page.getByTestId('batch-preview-item-req-perm-3')).toBeVisible();
  await confirmBatch(page);

  // Last batch call contained only req-perm-3
  const batchCalls = await page.evaluate(() =>
    (window as any).__MOBILE_TEST__
      .getRpcLog()
      .filter((c: any) => c.method === 'acp_respond_batch_permission'),
  );
  expect(batchCalls).toHaveLength(2);
  expect(batchCalls[1].params.decisions).toHaveLength(1);
  expect(batchCalls[1].params.decisions[0].request_id).toBe('req-perm-3');
});

const editRequest = (id: string, content: unknown[]) => ({
  kind: 'tool', id: `tool-${id}`, callId: `call-${id}`, title: 'Edit src/authz.rs', toolKind: 'edit', status: 'pending',
  content, locations: [{ path: '/srv/project/cliora/src/authz.rs', line: 1 }], rawInput: null, output: null,
  capabilities: [], turnId: 'turn-1', subagent: null,
  permission: { requestId: id, turnId: 'turn-1', options: [
    { optionId: 'allow', name: '允许一次', kind: 'allow_once' },
    { optionId: 'reject', name: '拒绝', kind: 'reject_once' },
  ] },
});
const diff = (extra: Record<string, unknown> = {}) => ({
  type: 'diff', path: '/srv/project/cliora/src/authz.rs', oldPath: null, change: 'modify', isBinary: false, truncated: false,
  oldText: 'fn check() {\n  false\n}\n', newText: 'fn check() {\n  verify()\n}\n', ...extra,
});

async function openEdit(page: Page, content: unknown[]) {
  await installBridge(page, {
    pendingMode: 'none', sessionState: 'waiting_permission',
    snapshot: { pending: ['req-edit'] }, timeline: [editRequest('req-edit', content)],
  });
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();
  await expect(page.getByTestId('approval-dock-card')).toBeVisible();
}

test('an edit shows its change before it is allowed, and says when that is missing or cut', async ({ page }) => {
  await openEdit(page, [diff()]);
  await expect(page.getByTestId('approval-diff')).toContainText('verify()');
  await expect(page.getByTestId('approval-diff')).toContainText('false');
  await expect(page.getByTestId('diff-note')).toHaveCount(0);

  await openEdit(page, [diff({ truncated: true })]);
  await expect(page.getByTestId('approval-diff')).toContainText('verify()');
  await expect(page.getByTestId('diff-note')).toContainText('只有一部分');

  await openEdit(page, []);
  await expect(page.getByTestId('approval-diff')).toHaveCount(0);
  await expect(page.getByTestId('approval-diff-missing')).toContainText('CLI 没有提供改动内容');
});

test('a write outside the working directory names the path and says that no change can be shown', async ({ page }) => {
  await installBridge(page, {
    pendingMode: 'none', sessionState: 'waiting_permission', snapshot: { pending: ['req-out'] },
    timeline: [{
      kind: 'access', id: 'acc-out', accessKind: 'write', path: '/etc/cliora/extra.toml', detail: null,
      decision: 'pending', requestId: 'req-out', turnId: 'turn-1', subagent: null,
    }],
  });
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();
  await expect(page.getByTestId('approval-dock-card')).toContainText('/etc/cliora/extra.toml');
  await expect(page.getByTestId('approval-diff-missing')).toContainText('工作目录之外');
});

test('a long change scrolls inside the area, which keeps its buttons on screen and stays below 60%', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  const lines = (word: string) => Array.from({ length: 60 }, (_, i) => `${word} line ${i}`).join('\n');
  await openEdit(page, [diff({ oldText: lines('old'), newText: lines('new') })]);
  const area = (await page.getByTestId('chat-approval-dock').boundingBox())!;
  expect(area.height).toBeLessThanOrEqual(640 * 0.6 + 1);
  await expect(page.getByTestId('approve-once-req-edit')).toBeInViewport({ ratio: 1 });
  await expect(page.getByTestId('reject-once-req-edit')).toBeInViewport({ ratio: 1 });
  await assertNoHorizontalOverflow(page, 'approval-360');
});

test('fast taps on allow answer one request; the next one takes a tap only after 300 ms', async ({ page }) => {
  await openRequest(page, { pendingMode: 'three_permissions' });
  await page.waitForTimeout(TAP_GUARD_PASSED);
  // Taps in one place: whatever button is there gets them, as with a finger.
  const box = (await page.getByTestId('approve-once-req-perm-1').boundingBox())!;
  await page.evaluate(async ([x, y]) => {
    const until = performance.now() + 5000;
    const card = () => document.querySelector('[data-testid="approval-dock-card"]')?.getAttribute('data-request-id');
    const tap = () => (document.elementFromPoint(x, y)?.closest('button') as HTMLButtonElement | null)?.click();
    while (card() === 'req-perm-1' && performance.now() < until) {
      tap();
      await new Promise(requestAnimationFrame);
    }
    for (let i = 0; i < 5; i += 1) tap();
  }, [box.x + box.width / 2, box.y + box.height / 2] as const);
  await expect(page.getByTestId('approval-dock-card')).toHaveAttribute('data-request-id', 'req-perm-2');
  expect((await calls(page, 'acp_respond_permission')).map((call: any) => call.params.request_id)).toEqual(['req-perm-1']);

  await page.waitForTimeout(TAP_GUARD_PASSED);
  await page.getByTestId('approve-once-req-perm-2').click();
  await expect(page.getByTestId('approval-dock-card')).toHaveAttribute('data-request-id', 'req-perm-3');
  expect(await calls(page, 'acp_respond_permission')).toHaveLength(2);
});

test('lasting permission stays locked until the computer allows it', async ({ page }) => {
  await openRequest(page, { pendingMode: 'permissions', allowPersistentRules: false });
  await page.getByTestId('approval-more').click();
  await expect(page.getByTestId('approval-more-always')).toBeDisabled();
  await expect(page.getByTestId('approval-more-rule')).toBeDisabled();
  await expect(page.getByTestId('approval-more-sheet')).toContainText('永久授权需先在电脑上开启');
});

test('a read-only connection shows the request without any way to decide or write', async ({ page }) => {
  await openRequest(page, { pendingMode: 'permissions', permission: 'readonly' });
  await expect(page.getByTestId('approval-readonly-note')).toBeVisible();
  await expect(page.locator('[data-testid^="approve-once-"], [data-testid^="reject-once-"]')).toHaveCount(0);
  await expect(page.getByTestId('approval-write-btn')).toHaveCount(0);
  await expect(page.getByTestId('chat-composer')).toHaveCount(0);
  await page.getByTestId('approval-more').click();
  await expect(page.getByTestId('approval-more-details')).toBeVisible();
  await expect(page.locator('[data-testid="approval-more-allow-all"], [data-testid="approval-more-reject-all"], [data-testid="approval-more-always"], [data-testid="approval-more-rule"]')).toHaveCount(0);
});

/** Keeps back the answers of a method until `release`; the desktop has done its part by then. */
async function holdAnswers(page: Page) {
  await page.addInitScript(() => {
    const bridge = (window as any).__CLIORA_MOBILE_BRIDGE__;
    const invoke = bridge.invoke;
    const held = new Map<string, Array<() => void>>();
    (window as any).__HOLD__ = {
      start: (call: string) => held.set(call, []),
      count: (call: string) => held.get(call)?.length ?? 0,
      release: (call: string) => {
        held.get(call)?.forEach((go) => go());
        held.delete(call);
      },
    };
    bridge.invoke = async (cmd: string, args: any) => {
      const { method, params } = args?.request ?? {};
      const waiting = held.get(method) ?? held.get(`${method}:${params?.session_id}`);
      const result = await invoke(cmd, args);
      if (waiting) await new Promise<void>((go) => waiting.push(go));
      return result;
    };
  });
}
const hold = (page: Page, call: string) => page.evaluate((name) => (window as any).__HOLD__.start(name), call);
const heldBack = (page: Page, call: string) => expect.poll(
  () => page.evaluate((name) => (window as any).__HOLD__.count(name), call),
).toBeGreaterThan(0);
const release = (page: Page, call: string) => page.evaluate((name) => (window as any).__HOLD__.release(name), call);

/** An event of the main session as the desktop sends it. */
const emit = (page: Page, seq: number, event: Record<string, unknown>) => page.evaluate(
  ([at, data]) => (window as any).__MOBILE_TEST__.emitEvent({
    kind: 'remote_event',
    payload: { host_id: 'host-studio', seq: at, event: { event: 'acp_event', data: {
      session_id: 'acp-main', seq: at, payload: { sessionId: 'acp-main', seq: at, ...data },
    } } },
  }),
  [seq, event] as const,
);

const command = (id: string, requestId: string, text: string) => ({
  ...editRequest(requestId, []), id, callId: id, title: 'Run', toolKind: 'execute', locations: [], rawInput: JSON.stringify({ command: text }),
});

async function openCommand(page: Page, requestId: string, options: HarnessOptions = {}) {
  await installBridge(page, {
    pendingMode: 'none', sessionState: 'waiting_permission',
    snapshot: { pending: [requestId] }, timeline: [command('tool-first', requestId, 'npm run first')], ...options,
  });
  await holdAnswers(page);
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();
  await expect(page.getByTestId('approval-command')).toContainText('npm run first');
  await page.waitForTimeout(TAP_GUARD_PASSED);
}

test('a later request with the id of an answered one is shown and can be answered', async ({ page }) => {
  await openCommand(page, '0');
  await page.getByTestId('approve-once-0').click();
  await expect(page.getByTestId('approval-dock-card')).toHaveCount(0);

  await emit(page, 20, { kind: 'tool', call: command('tool-second', '0', 'npm run second') });
  await emit(page, 21, { kind: 'pending', pending: ['0'] });
  await expect(page.getByTestId('approval-command')).toContainText('npm run second');
  await page.waitForTimeout(TAP_GUARD_PASSED);
  await page.getByTestId('approve-once-0').click();
  await expect.poll(async () => (await calls(page, 'acp_respond_permission')).length).toBe(2);
});

test('a receipt that comes after the next request with the same id does not hide it', async ({ page }) => {
  await openCommand(page, '0');
  await hold(page, 'acp_respond_permission');
  await page.getByTestId('approve-once-0').click();
  await heldBack(page, 'acp_respond_permission');
  await emit(page, 20, { kind: 'pending', pending: [] });
  await expect(page.getByTestId('approval-dock-card')).toHaveCount(0);
  await expect(page.getByText('这一项已在别处处理或已失效')).toHaveCount(0);
  await emit(page, 21, { kind: 'pending', pending: ['0'] });
  await expect(page.getByTestId('approval-dock-card')).toBeVisible();
  // The desktop keeps the request open from now on, whoever asks.
  await hold(page, 'acp_get_snapshot');
  await release(page, 'acp_respond_permission');
  await expect(page.getByTestId('approve-once-0')).toBeEnabled();
});

test('a request that is being answered cannot be answered again after leaving and coming back', async ({ page }) => {
  await openCommand(page, 'req-one');
  const reopen = async () => {
    await page.getByTestId('chat-back-btn').click();
    await page.getByTestId('conversation-row-acp-main').click();
    await expect(page.getByTestId('chat-screen')).toBeVisible();
  };
  // Nothing newer than the open request reaches the phone.
  await hold(page, 'acp_get_snapshot');
  await hold(page, 'workbench_summary');
  await hold(page, 'acp_respond_permission');
  await page.getByTestId('approve-once-req-one').click();
  await heldBack(page, 'acp_respond_permission');
  await reopen();
  await expect(page.getByTestId('approve-once-req-one')).toBeDisabled();
  await expect(page.getByTestId('reject-once-req-one')).toBeDisabled();

  await release(page, 'acp_respond_permission');
  await expect(page.getByTestId('approval-dock-card')).toHaveCount(0);
  await reopen();
  await expect(page.getByTestId('chat-composer')).toBeVisible();
  await expect(page.getByTestId('approval-dock-card')).toHaveCount(0);
  expect(await calls(page, 'acp_respond_permission')).toHaveLength(1);
});

test('an answer that arrives in another conversation leaves a request with the same id there', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openCommand(page, 'req-acp-extra-1', { extraSessions: 1, extraWaiting: 1 });
  await hold(page, 'acp_respond_permission');
  await page.getByTestId('approve-once-req-acp-extra-1').click();
  await heldBack(page, 'acp_respond_permission');
  await page.locator('[data-testid="wide-left-rail"]').getByText('Fix the flaky upload test').first().click();
  await expect(page.getByTestId('approval-command')).toContainText('npm run build');
  await expect(page.getByTestId('approve-once-req-acp-extra-1')).toBeEnabled();
  const read = (await calls(page, 'acp_get_snapshot')).length;
  await release(page, 'acp_respond_permission');
  await expect.poll(async () => (await calls(page, 'acp_get_snapshot')).length).toBeGreaterThan(read);
  await expect(page.getByTestId('approval-command')).toContainText('npm run build');
  await expect(page.getByTestId('approve-once-req-acp-extra-1')).toBeEnabled();
});

test('every change is named by its own file, also when one file has several', async ({ page }) => {
  const at = (name: string, word: string) => diff({ path: `/srv/project/cliora/src/${name}`, newText: `fn check() {\n  ${word}()\n}\n` });
  await openEdit(page, [at('a.ts', 'one'), at('a.ts', 'two'), at('b.ts', 'three')]);
  const changes = page.getByTestId('approval-diff');
  await expect(changes).toHaveCount(3);
  for (const [index, name, word] of [[0, 'src/a.ts', 'one'], [1, 'src/a.ts', 'two'], [2, 'src/b.ts', 'three']] as const) {
    await expect(changes.nth(index)).toContainText(word);
    await expect(changes.nth(index).getByText(name, { exact: true })).toHaveCount(1);
  }
});

test('content that was cut is called cut, not unchanged or too large', async ({ page }) => {
  const note = page.getByTestId('diff-note');
  await openEdit(page, [diff({ truncated: true, oldText: 'same', newText: 'same' })]);
  await expect(note).toContainText('只收到一部分');
  const lines = (word: string) => Array.from({ length: 9000 }, (_, i) => `${word} ${i}`).join('\n');
  await openEdit(page, [diff({ truncated: true, oldText: lines('old'), newText: lines('new') })]);
  await expect(note).toContainText('一部分');
  await expect(note).not.toContainText('改动过大');
  await openEdit(page, [diff({ oldText: 'same', newText: 'same' })]);
  await expect(note).toContainText('没有可显示的内容变化');
});

test('a cut input or text is told in the request, its full view and the list of several requests', async ({ page }) => {
  const other = (id: string, extra: Record<string, unknown>) => ({
    ...editRequest(id, []), title: `Send ${id}`, toolKind: 'other', locations: [], ...extra,
  });
  const cutInput = `{"body":"${'word '.repeat(790)}…`;
  await installBridge(page, {
    pendingMode: 'none', sessionState: 'waiting_permission', snapshot: { pending: ['r-input', 'r-text', 'r-full'] },
    timeline: [
      other('r-input', { rawInput: cutInput }),
      other('r-text', { content: [{ type: 'text', text: 'A plan to agree to', truncated: true }] }),
      other('r-full', { rawInput: '{"body":"short"}' }),
    ],
  });
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();
  const cut = page.getByTestId('approval-content-cut');
  await expect(cut).toContainText('只有一部分');
  await expect(cut).toBeInViewport({ ratio: 1 });
  await page.getByTestId('approval-more').click();
  await page.getByTestId('approval-more-details').click();
  await page.getByTestId('step-raw-toggle').click();
  await expect(page.getByTestId('step-detail-sheet')).toContainText('只有一部分');
  await closeSheet(page, 'step-detail-sheet');

  await page.getByTestId('approval-more').click();
  await page.getByTestId('approval-more-allow-all').click();
  await expect(page.getByTestId('batch-preview-item-r-input')).toContainText('只有一部分');
  await expect(page.getByTestId('batch-preview-item-r-text')).toContainText('只有一部分');
  await expect(page.getByTestId('batch-preview-item-r-full')).not.toContainText('只有一部分');
  await closeSheet(page, 'batch-preview-panel');

  await page.getByTestId('approval-next').click();
  await expect(cut).toBeVisible();
  await page.getByTestId('approval-next').click();
  await expect(page.getByTestId('approval-dock-card')).toContainText('short');
  await expect(cut).toHaveCount(0);
});

test('an answer that fails after its conversation was left is told, with the name of the conversation', async ({ page }) => {
  await openCommand(page, 'req-one');
  await page.evaluate(() => {
    const bridge = (window as any).__CLIORA_MOBILE_BRIDGE__;
    const invoke = bridge.invoke;
    bridge.invoke = async (cmd: string, args: any) => {
      if (args?.request?.method !== 'acp_respond_permission') return invoke(cmd, args);
      await new Promise<void>((done) => { (window as any).fail = done; });
      throw { code: 'invalid_request', message: 'The CLI is gone' };
    };
  });
  await page.getByTestId('approve-once-req-one').click();
  await page.waitForFunction(() => Boolean((window as any).fail));
  await page.getByTestId('chat-back-btn').click();
  await expect(page.getByTestId('home-screen')).toBeVisible();
  await page.evaluate(() => (window as any).fail());
  await expect(page.getByTestId('mobile-toast')).toContainText('The CLI is gone');
  await expect(page.getByTestId('mobile-toast')).toContainText('Authz Refactor');
});

test('a cut change is marked in the list of several requests, and arguments beside a text are mentioned', async ({ page }) => {
  await installBridge(page, {
    pendingMode: 'none', sessionState: 'waiting_permission', snapshot: { pending: ['r-diff', 'r-args'] },
    timeline: [
      editRequest('r-diff', [diff({ truncated: true })]),
      { ...editRequest('r-args', [{ type: 'text', text: 'Send the report', truncated: false }]), id: 't-args', callId: 'args',
        title: 'Send', toolKind: 'other', locations: [], rawInput: '{"to":"everyone@example.com"}' },
    ],
  });
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();
  await page.getByTestId('approval-more').click();
  await page.getByTestId('approval-more-allow-all').click();
  await expect(page.getByTestId('batch-preview-item-r-diff')).toContainText('只有一部分');
  await expect(page.getByTestId('batch-preview-item-r-args')).not.toContainText('只有一部分');
  await closeSheet(page, 'batch-preview-panel');
  await expect(page.getByTestId('approval-input-hidden')).toHaveCount(0);
  await page.getByTestId('approval-next').click();
  await expect(page.getByTestId('approval-input-hidden')).toContainText('查看完整请求');
});

const question = (requestId: string, title: string) => ({
  ...editRequest(requestId, []), id: `tool-${requestId}`, callId: requestId, title, toolKind: 'other', locations: [], rawInput: null,
  permission: { requestId, turnId: 'turn-1', userQuestion: true, description: title,
    options: [{ optionId: `${requestId}-yes`, name: 'Yes', kind: 'allow_once' }, { optionId: `${requestId}-no`, name: 'No', kind: 'allow_once' }] },
});

/** Answers two questions together. The n-th answer fails with `failures[n]`. */
async function answerTwoQuestions(page: Page, failures: unknown[]) {
  await installBridge(page, {
    pendingMode: 'none', sessionState: 'waiting_permission', snapshot: { pending: ['q-one', 'q-two'] },
    timeline: [question('q-one', 'First?'), question('q-two', 'Second?')],
  });
  await page.addInitScript((list) => {
    const bridge = (window as any).__CLIORA_MOBILE_BRIDGE__;
    const invoke = bridge.invoke;
    const left = [...list];
    bridge.invoke = async (cmd: string, args: any) => {
      const failure = args?.request?.method === 'acp_respond_permission' ? left.shift() : null;
      if (failure) throw failure;
      return invoke(cmd, args);
    };
  }, failures);
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();
  await page.getByText('Yes', { exact: true }).click();
  await page.getByTestId('ask-user-next-btn').click();
  await page.getByText('No', { exact: true }).click();
  await page.waitForTimeout(TAP_GUARD_PASSED);
  await page.getByTestId('ask-user-submit-btn').click();
}

const TIMEOUT = { code: 'rpc_timeout', message: 'Desktop RPC request timed out', retryable: true };
const LINE_LOST = { code: 'internal_error', message: 'heartbeat timeout', retryable: true };

for (const failure of [TIMEOUT, LINE_LOST]) {
  test(`several answers without a result (${failure.message}) are called unknown, in the language of the app`, async ({ page }) => {
    await answerTwoQuestions(page, [failure, failure]);
    await expect(page.getByTestId('approval-error')).toHaveText('提交结果不明，请核对后再试');
  });
}

test('several answers: the reason of the computer is kept beside an answer without a result', async ({ page }) => {
  await answerTwoQuestions(page, [{ code: 'invalid_request', message: '该问题已关闭' }, TIMEOUT]);
  await expect(page.getByTestId('approval-error')).toHaveText('该问题已关闭 提交结果不明，请核对后再试');
});

for (const failure of [TIMEOUT, LINE_LOST]) {
  test(`an answer without a result (${failure.message}) is not called failed after its conversation was left`, async ({ page }) => {
    await openCommand(page, 'req-one');
    await page.evaluate((error) => {
      const bridge = (window as any).__CLIORA_MOBILE_BRIDGE__;
      const invoke = bridge.invoke;
      bridge.invoke = async (cmd: string, args: any) => {
        if (args?.request?.method !== 'acp_respond_permission') return invoke(cmd, args);
        await new Promise<void>((done) => { (window as any).fail = done; });
        throw error;
      };
    }, failure);
    await page.getByTestId('approve-once-req-one').click();
    await page.waitForFunction(() => Boolean((window as any).fail));
    await page.getByTestId('chat-back-btn').click();
    await page.evaluate(() => (window as any).fail());
    const toast = page.getByTestId('mobile-toast');
    await expect(toast).toHaveText('Authz Refactor · 回答的结果不明，可能已经生效。请打开会话核对。');
    await expect(toast).not.toContainText('没有成功');
  });
}
