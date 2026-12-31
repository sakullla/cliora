import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot } from './acpMock';
import { installDesktopFeatureStubs } from './fixtures';

test('compare broadcasts queue busy sessions, preserve drafts and retry only failed sends', async ({ page }) => {
  const sessions = ['draft', 'retry', 'queued', 'uncertain'];
  await installAcpMock(page, {
    conversations: sessions.map((id) => snapshot({
      id, state: id === 'queued' ? 'running' : 'ready', info: { title: id, updatedAt: null, usage: null },
      timeline: [agentMessage('intro-' + id, 'Ready ' + id)],
    })),
  });
  const candidates = sessions.map((sessionId) => ({
    sessionId, id: sessionId, label: sessionId, toolId: 'codex', mode: 'normal', interaction: 'acp', launchError: null,
    branch: sessionId, worktreePath: '/repo/' + sessionId, startedAt: 1, finishedAt: null,
  }));
  await installDesktopFeatureStubs(page, { compareGroups: [{
    id: 'cmp', title: 'Compare', repositoryRoot: '/repo', adoptedCandidateId: null, createdAt: 1, updatedAt: 1,
    data: { prompt: 'Test the result', candidates },
  }] });
  await openWorkbench(page);
  const draft = page.locator('[data-acp-input-wrap] textarea:visible').first();
  await draft.fill('Private draft');
  type TestWindow = Window & {
    __TAURI_INTERNALS__: { invoke: (command: string, args: Record<string, string>) => Promise<unknown> };
    __acpTest: { prompts: string[][]; calls: string[][] };
  };
  await page.evaluate(() => {
    const { __TAURI_INTERNALS__: api, __acpTest: state } = window as TestWindow;
    const original = api.invoke;
    let rejected = false;
    state.calls = [];
    api.invoke = async (command, args) => {
      if (command === 'acp_queue' || command === 'acp_prompt') {
        state.calls.push([command, args.sessionId]);
        if (args.sessionId === 'uncertain') throw { message: 'connection lost' };
        if (args.sessionId === 'retry' && !rejected) {
          rejected = true;
          throw { message: 'busy' };
        }
      }
      return original(command, args);
    };
  });
  await page.locator('[data-compare-group-summary="cmp"]').click();
  const panel = page.locator('[data-compare-broadcast]');
  const input = panel.locator('[data-compare-broadcast-input]');
  await input.fill('Check the boundaries');
  await input.press('Enter');
  await expect(panel.getByRole('status')).toContainText('排队');
  await expect(panel.getByRole('alert')).toContainText('结果未知');
  await expect(input).toHaveValue('Check the boundaries');
  await expect(panel.locator('input:checked')).toHaveCount(1);
  await expect(panel.locator('[data-compare-broadcast-target="retry"]')).toBeChecked();
  await panel.locator('[data-compare-broadcast-send]').click();
  await expect(input).toHaveValue('');
  await expect(panel.getByRole('alert')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(draft).toHaveValue('Private draft');
  const { calls, prompts } = await page.evaluate(() => {
    const { calls, prompts } = (window as TestWindow).__acpTest;
    return { calls, prompts };
  });
  expect(calls.filter(([op]) => op === 'acp_queue')).toEqual([['acp_queue', 'queued']]);
  expect(calls.filter(([op]) => op === 'acp_prompt').map(([, id]) => id).sort()).toEqual(['draft', 'retry', 'retry', 'uncertain']);
  expect(prompts).toEqual([['draft', 'Check the boundaries'], ['retry', 'Check the boundaries']]);
});
