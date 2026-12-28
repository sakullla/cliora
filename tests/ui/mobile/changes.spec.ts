import { baseUrl, expect, installBridge, test } from './fixtures';

test('R4: changes review scopes, line comments added to draft without auto-send, rewind + undo, and Git delivery high-risk gating', async ({
  page,
}) => {
  // First verify Git write gate blocks when allowPersistentRules is false
  await installBridge(page, { pendingMode: 'none', allowPersistentRules: false });
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();
  await page.getByTestId('chat-changes-btn').click();
  await page.getByTestId('changes-tab-git').click();
  await expect(page.getByTestId('changes-git-permission-banner')).toBeVisible();
  await expect(page.getByTestId('changes-git-stage-all')).toBeDisabled();

  // Now enable control + high-risk write authorization
  await installBridge(page, { pendingMode: 'none', allowPersistentRules: true });
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();
  await page.getByTestId('chat-composer-input').fill('Draft prefix');
  await page.getByTestId('chat-changes-btn').click();

  // Switch review scope to turn, open file diff, add line comment
  await page.getByTestId('changes-scope-turn').click();
  await page.getByTestId('changes-file-src/authz.rs').click();
  await expect(page.getByTestId('changes-diff-view')).toBeVisible();
  await page.locator('[data-testid^="changes-line-comment-btn-"]').first().click();
  await page.getByTestId('changes-comment-input').fill('Please double-check signature expiry');
  await page.getByTestId('changes-comment-save-btn').click();

  // Add comment to draft -> returns to chat with comment appended and ZERO acp_send_prompt calls
  await page.getByTestId('changes-diff-add-draft-btn').click();
  await expect(page.getByTestId('chat-composer-input')).toHaveValue(
    /Draft prefix[\s\S]*Please double-check signature expiry/,
  );
  const autoSent = await page.evaluate(() =>
    (window as any).__MOBILE_TEST__.getRpcLog().some((c: any) => c.method === 'acp_send_prompt'),
  );
  expect(autoSent).toBe(false);

  // Checkpoint rewind preview -> confirm -> undo
  await page.getByTestId('chat-changes-btn').click();
  await page.getByTestId('changes-checkpoint-preview-turn-1').click();
  await expect(page.getByTestId('changes-rewind-preview-files')).toContainText('src/authz.rs');
  await page.getByTestId('changes-rewind-confirm-btn').click();
  await expect(page.getByTestId('changes-undo-banner')).toBeVisible();
  await page.getByTestId('changes-undo-rewind-btn').click();
  await page.getByTestId('changes-rewind-confirm-btn').click();
  await expect
    .poll(async () =>
      page.evaluate(() =>
        (window as any).__MOBILE_TEST__.getRpcLog().some((c: any) => c.method === 'acp_undo_rewind'),
      ),
    )
    .toBe(true);

  // Git delivery: Stage -> Commit -> Push -> Create PR
  await page.getByTestId('changes-tab-git').click();
  await page.getByTestId('changes-git-stage-all').click();
  await page.getByTestId('changes-git-commit-title').fill('feat: harden authz');
  await page.getByTestId('changes-git-commit-btn').click();
  await page.getByTestId('changes-git-push-btn').click();
  await page.getByTestId('changes-git-pr-title').fill('Harden authz middleware');
  await page.getByTestId('changes-git-pr-btn').click();
  await expect(page.getByTestId('changes-git-pr-result')).toContainText('Created PR #42');
  await expect(page.getByTestId('changes-git-pr-link')).toHaveAttribute('href', /pull\/42/);
});
