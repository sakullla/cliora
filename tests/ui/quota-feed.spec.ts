import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, snapshot } from './acpMock';

type QuotaWindow = Window & {
  __acpEmit: (name: string, payload: unknown) => void;
  __quotaCheck: {
    reads: number;
    includes: boolean[];
    left: number;
    fail: boolean;
    active: number;
    release?: () => void;
    hold: boolean;
  };
};

test('a passive quota hint merges events, preserves newer alerts and detaches when hidden', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [snapshot({ id: 'quota', timeline: [agentMessage('m1', 'Ready')] })],
  });
  await page.goto('/');
  await page.evaluate(() => {
    const win = window as unknown as QuotaWindow;
    const api = (window as unknown as { __TAURI_INTERNALS__: {
      invoke: (cmd: string, args: { includeBudgets?: boolean; event?: string }) => Promise<unknown>;
    } }).__TAURI_INTERNALS__;
    const original = api.invoke.bind(api);
    const state: QuotaWindow['__quotaCheck'] = { reads: 0, includes: [], left: 85, fail: false, active: 0, hold: false };
    win.__quotaCheck = state;
    api.invoke = async (cmd, args) => {
      if (args?.event === 'cliora:usage-updated') {
        if (cmd === 'plugin:event|listen') state.active++;
        if (cmd === 'plugin:event|unlisten') state.active--;
      }
      if (cmd === 'list_usage_queries') {
        state.reads++;
        if (state.fail) throw new Error('temporary read failure');
        return [{
          id: 'test', generation: 1,
          config: {
            enabled: true, label: 'Plan', refreshIntervalSeconds: 300,
            program: { kind: 'official', tool: 'codex' },
          },
        }];
      }
      if (cmd === 'list_usage_cache') return [{
        queryId: 'test', generation: 1, errors: [], authPaused: false,
        success: {
          measuredAt: new Date().toISOString(),
          result: {
            metrics: [{ label: 'Today', sourcePercent: 100 - state.left, total: 100, used: 100 - state.left, remaining: state.left }],
            errors: [],
          },
        },
      }];
      if (cmd === 'get_registered_tool_workspace') return { binding: null, profiles: [] };
      if (cmd === 'list_quota_alerts') {
        state.includes.push(args.includeBudgets !== false);
        if (state.hold) await new Promise<void>(resolve => { state.release = resolve; });
        return [];
      }
      return original(cmd, args);
    };
  });
  const nav = page.getByRole('navigation', { name: '页面' });
  await nav.getByRole('button', { name: '记录', exact: true }).click();
  await page.getByRole('tab', { name: '额度', exact: true }).click();
  const overview = page.locator('[data-quota-overview]');
  await expect(overview).toContainText('85%');
  const stats = () => page.evaluate(() => {
    const { active, reads, includes } = (window as unknown as QuotaWindow).__quotaCheck;
    return { active, reads, includes };
  });
  await expect.poll(stats).toEqual({ active: 1, reads: 1, includes: [true] });
  const burst = (left: number, fail = false, hold = false) => page.evaluate(({ left, fail, hold }) => {
    const win = window as unknown as QuotaWindow;
    Object.assign(win.__quotaCheck, { left, fail, hold });
    for (let index = 0; index < 60; index++) win.__acpEmit('cliora:usage-updated', { queryId: 'test' });
  }, { left, fail, hold });
  await burst(51);
  await expect(overview).toContainText('51%');
  expect(await stats()).toEqual({ active: 1, reads: 2, includes: [true, false] });
  await burst(20, true);
  await expect.poll(stats).toEqual({ active: 1, reads: 3, includes: [true, false, false] });
  await expect(overview).toContainText('51%');
  await burst(15, false, true);
  await expect.poll(() => page.evaluate(() => Boolean((window as unknown as QuotaWindow).__quotaCheck.release))).toBe(true);
  await page.evaluate(() => {
    const win = window as unknown as QuotaWindow;
    win.__acpEmit('cliora:quota-alert', { key: `quota:low:test:today:${new Date(Date.now() + 3600_000).toISOString()}`, kind: 'low_remaining', queryId: 'test', remainingPct: 15, title: 'Low balance', severity: 'warning', detail: 'Check plan' });
    win.__quotaCheck.release?.();
  });
  await expect(overview.locator('[data-quota-alert]')).toContainText('剩余 15%');
  await expect(overview).not.toContainText('Low balance');
  expect((await stats()).reads).toBe(4);
  await nav.getByRole('button', { name: '首页', exact: true }).click();
  await expect.poll(async () => (await stats()).active).toBe(0);
  await burst(10);
  expect((await stats()).reads).toBe(4);
});
