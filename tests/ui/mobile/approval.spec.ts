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
