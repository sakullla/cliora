import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot } from './acpMock';

test('accepting a template cannot collapse a newer composer selection on the next paint', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [snapshot({ id: 'template-selection', timeline: [agentMessage('m', 'Ready')] })],
    promptFixtures: [{ id: 'tpl', version: 1, title: 'Example', body: 'Check {{module:all}}', tags: [] }],
  });
  await openWorkbench(page);
  await page.locator('[data-acp-add-context]').click();
  await page.locator('[data-acp-context-item="prompts"]').click();
  await page.locator('[data-prompt-pick]', { hasText: 'Example' }).dblclick();
  const param = page.locator('[data-template-var="module"]');
  await param.fill('billing');
  // Select the inserted text as soon as the dialog closes, before the next
  // paint. A deferred caret callback must not override the reader's choice.
  await page.evaluate(() => {
    const box = document.querySelector<HTMLTextAreaElement>('[data-acp-composer] textarea')!;
    const observer = new MutationObserver(() => {
      if (document.querySelector('[data-prompt-template-dialog]') || box.value !== 'Check billing') return;
      observer.disconnect();
      box.focus();
      box.select();
      requestAnimationFrame(() => { box.dataset.selectedOnPaint = box.value.slice(box.selectionStart, box.selectionEnd); });
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
  await param.press('Enter');
  const draft = page.locator('[data-acp-composer] textarea');
  await expect(draft).toHaveAttribute('data-selected-on-paint', 'Check billing');
  await draft.press('Backspace');
  await expect(draft).toHaveValue('');
});

test('template expansion checks repeated bytes, masks the preview and allows correction without losing parameters', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [snapshot({ id: 'large-parameters', timeline: [agentMessage('m1', 'Ready')] })],
    promptFixtures: [{ id: 'large', version: 1, title: 'Repeated', body: '{{repo:src}}'.repeat(1000) + '\n{{password}}', tags: [] }],
  });
  await openWorkbench(page);
  await page.locator('[data-acp-add-context]').click();
  await page.locator('[data-acp-context-item="prompts"]').click();
  await page.locator('[data-prompt-pick]', { hasText: 'Repeated' }).dblclick();
  const name = page.locator('[data-template-var="repo"]');
  await name.fill('库'.repeat(334));
  await expect(page.locator('[data-template-too-large]')).toBeVisible();
  await expect(page.locator('[data-prompt-template-confirm]')).toBeDisabled();
  await name.press('Enter');
  await expect(name).toBeVisible();
  await name.fill('src');
  const secret = page.locator('[data-template-var="password"]');
  await secret.fill('example-canary');
  await expect(page.locator('[data-template-plain-secret-warning]')).toBeVisible();
  await expect(page.locator('[data-template-preview]')).not.toContainText('example-canary');
  await secret.fill('{{cliora-secret:11111111-1111-4111-8111-111111111111}}');
  await expect(page.locator('[data-template-plain-secret-warning]')).toHaveCount(0);
  await expect(page.locator('[data-prompt-template-confirm]')).toBeEnabled();
  await secret.press('Enter');
  await expect(page.locator('[data-acp-composer] textarea')).toHaveValue('src'.repeat(1000) + '\n{{cliora-secret:11111111-1111-4111-8111-111111111111}}');
});
