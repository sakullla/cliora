import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openPaneMenuItem, openWorkbench, snapshot, toolItem } from './acpMock';
import { installDesktopFeatureStubs } from './fixtures';

test('cross-CLI handoff keeps the ending and one changes list, preserves role drafts and links back after launch', async ({ page }) => {
  const files = ['main.ts', 'main.ts', 'file'.repeat(200) + '.ts', ...Array.from({ length: 45 }, (_, n) => 'src/other' + n + '.ts')];
  const conversation = snapshot({
    id: 'upstream', directory: '/repo', info: { title: 'Prior task', updatedAt: null, usage: null },
    timeline: [
      { kind: 'message', role: 'user', id: 'u', turnId: 'turn-1', subagent: null, truncated: false, text: 'Check original goal' },
      toolItem('edit', { toolKind: 'edit', status: 'completed', locations: [{ path: '/repo/main.ts' }] }),
      agentMessage('m', 'API_KEY=hidden-canary\n' + 'progress '.repeat(600) + 'Keep latest verification outcome'),
    ],
  });
  await installAcpMock(page, {
    conversations: [conversation], failLaunch: 'Please retry',
    worktreeChanges: { available: true, branch: 'topic', reason: null, truncated: true, files: files.map(path => ({
      path, oldPath: null, status: 'modify', staged: false, unstaged: true, additions: 1, deletions: 0,
    })) },
  });
  await installDesktopFeatureStubs(page);
  await page.setViewportSize({ width: 720, height: 820 });
  await openWorkbench(page);
  await openPaneMenuItem(page, '交给另一 CLI 审查/续做');
  const dialog = page.locator('[data-quick-handoff-dialog]');
  const draft = dialog.locator('[data-quick-handoff-prompt]');
  const review = await draft.inputValue();
  expect(review).toContain('Check original goal');
  expect(review).toContain('Keep latest verification outcome');
  expect(review).not.toContain('hidden-canary');
  expect(review.split('main.ts')).toHaveLength(2);
  expect(review).toContain('清单有省略');
  expect(review).not.toContain('下一步需求');
  expect(await dialog.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  await draft.fill(review + '\nReview only. Do not edit.');
  await dialog.getByRole('radio', { name: '修复回归' }).click();
  await expect(draft).toHaveValue(/定位并修复/);
  await draft.fill('Different draft');
  await dialog.getByRole('radio', { name: '独立代码审查' }).click();
  await expect(draft).toHaveValue(review + '\nReview only. Do not edit.');
  const submit = page.locator('[data-quick-handoff-launch]');
  await submit.click();
  await expect(dialog.getByRole('alert')).toBeVisible();
  await expect(draft).toHaveValue(review + '\nReview only. Do not edit.');
  type Host = Window & { __acpTest: { failLaunch: string | null; launches: { initialPrompt: string }[] } };
  await page.evaluate(() => { (window as Host).__acpTest.failLaunch = null; });
  await submit.click();
  await expect(dialog).toHaveCount(0);
  const requests = await page.evaluate(() => (window as Host).__acpTest.launches);
  expect(requests).toHaveLength(2);
  expect(requests[1].initialPrompt).toBe(review + '\nReview only. Do not edit.');
  await page.locator('[data-handoff-source-jump="upstream"]').click();
  await expect(page.getByRole('log')).toContainText('Keep latest verification outcome');
});

test('handoff from a message only quotes the chosen excerpt and discloses unavailable changes', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [snapshot({
      id: 'src', timeline: [agentMessage('other', 'Unrelated context'), agentMessage('target', 'Chosen answer, 密码：hidden-canary')],
    })],
    worktreeChanges: { available: false, files: [], reason: 'read_failed', truncated: false, branch: null },
  });
  await installDesktopFeatureStubs(page);
  await openWorkbench(page);
  const row = page.locator('[data-acp-ctx="message"]').filter({ hasText: 'Chosen answer' }).last();
  await row.hover();
  await row.locator('[data-acp-handoff-message]').click();
  const draft = page.locator('[data-quick-handoff-prompt]');
  await expect(draft).toHaveValue(/Chosen answer/);
  await expect(draft).toHaveValue(/未能读取当前 Git 改动/);
  await expect(draft).not.toHaveValue(/hidden-canary|Unrelated context/);
});

test('restore carries SQLite marks and incoming handoff links to the replacement ID without resurrecting old browser names', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('cliora:workbench-session-names', JSON.stringify({ result: 'Obsolete local name' }));
  });
  await installAcpMock(page, {
    restoredSessions: { old: 'live' },
    conversations: [
      snapshot({ id: 'live', nativeSessionId: 'restore-live', timeline: [agentMessage('m', 'Restored source')] }),
      snapshot({ id: 'result', timeline: [agentMessage('r', 'Downstream task')] }),
    ],
  });
  const row = {
    sessionId: 'old', pinned: true, starred: true, sortOrder: 1, archived: false,
    customName: 'Original source name', meta: { starHostId: 'local' }, updatedAt: 1,
    parentSessionId: null, forkAnchorId: null, handoffSourceId: null,
  };
  await installDesktopFeatureStubs(page, {
    legacyMigrated: true,
    sessionMeta: [row, { ...row, sessionId: 'result', customName: null, pinned: false, starred: false, handoffSourceId: 'old' }],
  });
  await openWorkbench(page);
  await expect(page.locator('[data-session-id="live"]')).toContainText('Original source name');
  await expect(page.locator('[data-starred="true"] [data-session-id="live"]')).toBeVisible();
  const downstream = page.locator('[data-session-id="result"]');
  await expect(downstream).not.toContainText('Obsolete local name');
  await downstream.click();
  await page.locator('[data-handoff-source-jump="live"]').click();
  await expect(page.getByRole('log')).toContainText('Restored source');
  type Host = Window & { __featureStubState: { sessionMeta: Map<string, typeof row> } };
  expect(await page.evaluate(() => {
    const { sessionMeta } = (window as Host).__featureStubState;
    return [sessionMeta.has('old'), sessionMeta.get('live')?.starred, sessionMeta.get('result')?.handoffSourceId];
  })).toEqual([false, true, 'live']);
});
