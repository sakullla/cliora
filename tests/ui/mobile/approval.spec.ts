import { assertNoHorizontalOverflow, baseUrl, closeSheet, expect, installBridge, test } from './fixtures';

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
  await expect(page.getByTestId('approve-all-batch-btn')).toBeVisible();
  await page.getByTestId('approve-all-batch-btn').click();
  await expect(page.getByTestId('batch-preview-panel')).toBeVisible();
  await page.getByTestId('batch-preview-confirm-btn').click();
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
  await expect(page.getByTestId('add-permission-rule-req-perm-1')).toBeVisible();

  // Open batch preview -> contains 3 standard permissions, zero Prompt Secrets
  await page.getByTestId('approve-all-batch-btn').click();
  const preview = page.getByTestId('batch-preview-panel');
  await expect(preview).toBeVisible();
  await expect(preview.locator('[data-testid^="batch-preview-item-"]')).toHaveCount(3);
  await expect(preview).not.toContainText('PROD_API_KEY');

  // Confirm batch -> partial result panel shows 1 settled, 1 already_settled, 1 failed
  await page.getByTestId('batch-preview-confirm-btn').click();
  await expect(page.getByTestId('batch-result-panel')).toBeVisible();
  await expect(page.getByTestId('batch-result-settled')).toBeVisible();
  await expect(page.getByTestId('batch-result-already-settled')).toBeVisible();
  await expect(page.getByTestId('batch-result-failed')).toBeVisible();

  // Retry failed opens preview for ONLY the 1 remaining failed item
  await page.getByTestId('batch-retry-failed-btn').click();
  await expect(preview).toBeVisible();
  await expect(preview.locator('[data-testid^="batch-preview-item-"]')).toHaveCount(1);
  await expect(page.getByTestId('batch-preview-item-req-perm-3')).toBeVisible();
  await page.getByTestId('batch-preview-confirm-btn').click();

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
