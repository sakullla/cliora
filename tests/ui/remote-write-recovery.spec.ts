import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';

async function install(page: Page, revision = 1, mode = 'unknown', session = false) {
  await page.addInitScript(({ revision, mode, session }) => {
    const host = { id: 'recovery-host', name: '恢复主机', host: 'fixture.invalid', port: 22, user: 'fixture', authMethod: 'key', enabled: true, updatedAt: revision, createdAt: 1 };
    const receipt = { id: '7ae443eb-0ac1-4d44-b720-2e519f8f9665', targetId: host.id, targetRevision: 1, identity: 'fixture', outcome: 'committing', items: [
      { path: '$HOME/.cliora/store.json', state: 'committed', before: 'a'.repeat(64), after: 'b'.repeat(64), observed: null },
      { path: '$HOME/.fixture/config.json', state: 'applying', before: 'c'.repeat(64), after: 'd'.repeat(64), observed: null },
    ] };
    const settled = ['committed', 'rolled_back', 'prepare_failed', 'conflict_before_commit'];
    if (mode === 'recovering') receipt.outcome = 'recovering';
    localStorage.setItem('cliora:remote-target', host.id);
    if (!localStorage.getItem('cliora:remote-writes:v1')) localStorage.setItem('cliora:remote-writes:v1', JSON.stringify(mode === 'empty' || mode === 'discovery-failed' ? [] : mode === 'settled' ? settled.map((outcome, index) => ({ ...receipt, id: receipt.id.replace(/.$/, String(index)), outcome })) : [receipt]));
    if (mode === 'discovery-failed') localStorage.setItem('cliora:remote-write-faults:v1', JSON.stringify([{ targetId: host.id, targetRevision: 1 }]));
    const state = { inspections: 0, restores: 0, after: false, fallback: false, listFails: mode === 'discovery-failed', commands: [] as string[] };
    Object.assign(window, { isTauri: true, __recoveryState: state, __TAURI_INTERNALS__: {
      transformCallback: () => 1,
      invoke: async (command: string, args: Record<string, any> = {}) => {
        state.commands.push(command);
        if (command === 'get_bootstrap') return { preferences: { managed_tools: [], theme: 'light', remote_ssh_enabled: true }, tools: [] };
        if (command === 'list_cli_adapters') return { registered: [], managedIds: [], preservedUnknown: [] };
        if (command === 'list_remote_targets') return [host, { ...host, id: 'other-host', name: '另一主机' }];
        if (command === 'list_remote_projects') return [{ id: 'project', targetId: host.id, name: '远程项目', path: '/srv/project', updatedAt: 1 }];
        if (command === 'list_workbench_sessions') return session ? [{ id: 'session', toolId: 'codex', projectId: 'remote:project', directory: '/srv/project', mode: 'normal', running: false, connectionState: 'disconnected', reattachable: true, remoteSessionId: 'owned-session', exitCode: 255, startedAt: 1 }] : [];
        if (command === 'replay_workbench_session') return '';
        if (command === 'list_remote_write_receipts') { if (state.listFails) throw { message: 'fixture journal temporarily unavailable' }; return mode === 'discovery-failed' ? [receipt] : []; }
        if (command === 'inspect_remote_write') {
          state.fallback = args.receipt?.id === receipt.id;
          if (args.rollback) { state.restores++; return { ...receipt, outcome: 'recovery_required', items: receipt.items.map((item, index) => ({ ...item, state: index ? 'conflict' : 'rollback_failed', observed: index ? 'conflict' : 'after' })) }; }
          state.inspections++;
          return { ...receipt, outcome: mode === 'historical-drift' || state.after ? 'committed' : 'recovery_required', items: receipt.items.map((item, index) => ({ ...item, observed: mode === 'historical-drift' ? 'conflict' : state.after || index === 0 ? 'after' : 'before' })) };
        }
        if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [], cliMode: 'normal', projectMode: 'normal' };
        if (command === 'get_tray_status') return { available: false, error: null };
        return [];
      },
    } });
  }, { revision, mode, session });
}

test('write recovery sits beside the resume action and disappears when inspection settles the fault', async ({ page }) => {
  await install(page, 1, 'unknown', true); await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const stage = page.getByRole('region', { name: '当前会话' });
  // An ended session's banner owns its recovery actions; the toolbar repeats none of them.
  const toolbar = page.getByRole('toolbar', { name: '终端操作' });
  await expect(toolbar.getByRole('button', { name: '写入恢复', exact: true })).toHaveCount(0);
  await expect(toolbar.getByRole('button', { name: '继续会话', exact: true })).toHaveCount(0);
  const resume = stage.getByRole('button', { name: '继续会话', exact: true });
  const recovery = resume.locator('..').getByRole('button', { name: '写入恢复', exact: true });
  await expect(recovery).toBeVisible();
  expect(await recovery.getAttribute('class')).toBe(await resume.getAttribute('class'));
  await page.evaluate(() => { (window as any).__recoveryState.after = true; });
  await recovery.click();
  const dialog = page.getByRole('dialog', { name: '远程写入与恢复' });
  await dialog.getByRole('button', { name: '核查实际结果' }).click();
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(page.getByRole('button', { name: '写入恢复', exact: true })).toHaveCount(0);
  await expect(resume).toBeVisible();
});

test('unknown receipts survive restart, inspect actual files, and retain failed recovery evidence', async ({ page }) => {
  await install(page);
  await page.goto('/');
  await page.getByRole('button', { name: '写入恢复', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('提交中或结果未知')).toBeVisible();
  await expect(dialog.getByRole('button', { name: '恢复写入前备份' })).toBeDisabled();
  await page.reload();
  await page.getByRole('button', { name: '写入恢复', exact: true }).click();
  await dialog.getByRole('button', { name: '核查实际结果' }).click();
  await expect(dialog.getByText('实际为提交后版本', { exact: false })).toBeVisible();
  expect(await page.evaluate(() => (window as any).__recoveryState.fallback)).toBe(true);
  await dialog.getByRole('button', { name: '恢复写入前备份' }).click();
  await page.getByRole('dialog').last().getByRole('button', { name: '恢复写入前备份', exact: true }).click();
  await expect(dialog.getByText('恢复失败，备份保留', { exact: false })).toBeVisible();
  await expect(dialog.getByText('实际版本发生冲突', { exact: false })).toBeVisible();
  expect(await page.evaluate(() => (window as any).__recoveryState.restores)).toBe(1);
  await page.reload();
  await page.getByRole('button', { name: '写入恢复', exact: true }).click();
  await expect(dialog.getByText('恢复失败，备份保留', { exact: false })).toBeVisible();
});

