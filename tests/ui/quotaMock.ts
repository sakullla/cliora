import type { Page } from '@playwright/test';
import type { QuotaAlert } from '../../src/types/usage';

/** One CLI pair with saved configurations and quotas; every read and write is recorded in `window.__quota`. */
export type QuotaMockOptions = {
  locale?: 'zh' | 'en';
  theme?: 'light' | 'dark';
  /** Percent used of the five-hour limit of the configuration in use. */
  used?: number;
  threshold?: number;
  /** What the saved reading of the first quota looks like. */
  reading?: 'ok' | 'error' | 'auth' | 'expired' | 'none' | 'unknown';
  alerts?: Array<'low' | 'depletion' | 'backup' | 'daily'>;
  /** No quota query exists. */
  empty?: boolean;
  /** The selected session runs on an SSH host. */
  remote?: boolean;
  /** The session's project has its own configuration. */
  project?: boolean;
  /** The project has a selected configuration that was never applied there. */
  selected?: boolean;
  /** Where the session runs; the project's folder by default. */
  directory?: string;
  /** An official quota without a configuration, of this account. */
  officialAccount?: string;
  /** Saved configurations exist, but none was applied: the CLI uses its own login. */
  unapplied?: boolean;
  dailyBudget?: number;
  /** The first configuration signs in with this account; the state of another one is always `expired`. */
  account?: string;
  /** What the CLI itself has wrong. */
  trouble?: Array<'missing' | 'dependency' | 'recovery' | 'context' | 'rebind' | 'readonly'>;
  /** The quota of a configuration cannot be looked up. */
  lookupFails?: boolean;
};

type Mock = {
  calls: Array<{ command: string; args: Record<string, unknown> }>;
  alerts: QuotaAlert[];
  applyError: unknown;
  /** The applied records by scope key, as the backend keeps them. */
  applied: Record<string, string>;
  /** Commands that fail from now on. */
  broken: string[];
  /** Milliseconds that an answer, made at once, stays on its way. */
  slow: number;
  resetsAt: number;
  emit: (event: string, payload: unknown) => void;
};
type MockWindow = Window & { __quota: Mock };

export async function installQuotaMock(page: Page, options: QuotaMockOptions = {}) {
  await page.addInitScript((init: QuotaMockOptions) => {
    const now = Date.now();
    const iso = (ms: number) => new Date(ms).toISOString();
    const stored = Number(sessionStorage.getItem('mock:reset'));
    const resetsAt = stored || now + 2 * 3_600_000;
    sessionStorage.setItem('mock:reset', String(resetsAt));
    const tools = [['codex', 'Codex'], ['claude', 'Claude Code']].map(([id, name]) => ({
      id, name, interfaceFormats: [], yoloAvailable: true, resumeLatestAvailable: false, projectModelOverride: false, launchForm: 'terminal',
      launch: { state: 'available', reason: '' }, history: { state: 'available', reason: '' },
      management: { accounts: true, mcp: true, skills: true, agents: true, plugins: true, projectPlugins: true },
    }));
    const profile = (id: string, name: string) => ({ id, tool: 'codex', name, version: 1, revision: `r-${id}`, inheritCommon: true, files: {}, suppressed: {}, connection: null, nativeCredentials: {}, authentication: null });
    const profiles = [profile('p1', init.locale === 'en' ? 'Main plan' : '主力订阅'), profile('p2', init.locale === 'en' ? 'Backup gateway' : '备用网关')];
    const trouble = init.trouble ?? [];
    if (init.account) Object.assign(profiles[0], { authentication: { kind: 'oauth', accountId: 'a1' } });
    if (trouble.includes('rebind')) Object.assign(profiles[0], { authentication: { kind: 'rebind_required' } });
    const accountOf = (id: string, state: string) => ({ id, toolId: 'codex', provider: 'fixture', label: id, version: 1, state, identity: null, context: null, retiredContexts: [], pendingLogin: null, checkedAt: null, detail: null });
    const query = (id: string, profileId: string, label: string) => ({
      id, version: 1, generation: 1, credentials: [],
      config: { schemaVersion: 1, label, site: 'https://quota.example', identity: { profileId, accountId: null, contextId: null, subject: 'plan', subjectId: null },
        program: { kind: 'builtin', provider: 'fixture', templateVersion: 1 }, parameters: {}, targets: [], enabled: true, refreshIntervalSeconds: 300 },
    });
    const metric = (id: string, label: string, used: number | null, reset: number, hours: number) => ({
      id, label, subject: 'plan', subjectId: null, unit: { kind: 'credits' }, used: null, remaining: null, total: null, sourcePercent: used, unlimited: false,
      expiresAt: null, neverExpires: false, missingReason: null, window: { durationSeconds: hours * 3600, resetsAt: iso(reset), recovery: 'fixed' },
    });
    const names = init.locale === 'en' ? ['Main quota', 'Backup quota', '5 hours', 'Weekly'] : ['主力套餐', '备用套餐', '5 小时', '每周'];
    const queries = init.empty ? [] : [query('q1', 'p1', names[0]), query('q2', 'p2', names[1])];
    const reading = init.reading ?? 'ok';
    const failure = { code: reading === 'auth' ? 'authentication' : 'network', stage: 'http', message: init.locale === 'en' ? 'The site did not answer in time' : '站点未在限定时间内响应', retryAfterSeconds: null, metricId: null };
    const cacheOf = (id: string, metrics: unknown[], state: string) => ({
      queryId: id, generation: 1, attemptedAt: iso(now - 60_000), errors: state === 'error' || state === 'auth' ? [failure] : [], nextAllowedAt: 0, nextAutoAt: 0,
      failures: 0, authPaused: state === 'auth', refreshing: false,
      success: state === 'none' ? null : { execution: { kind: 'saved', queryId: id, generation: 1, identity: {} }, source: 'fixture', attemptedAt: iso(now - 60_000),
        measuredAt: iso(now - (state === 'ok' || state === 'unknown' ? 60_000 : 3 * 3_600_000)), result: { schemaVersion: 1, status: 'success', metrics, errors: [] } },
    });
    const cache = init.empty ? [] : [
      cacheOf('q1', reading === 'unknown' ? [metric('five', names[2], null, resetsAt, 5)] : [metric('five', names[2], init.used ?? 85, resetsAt, 5), metric('week', names[3], 40, now + 70 * 3_600_000, 168)], reading),
      cacheOf('q2', [metric('five', names[2], 97, resetsAt, 5)], 'ok'),
    ];
    if (init.officialAccount) {
      const official = query('q3', '', init.locale === 'en' ? 'Other login' : '其他登录');
      queries.splice(0, queries.length, { ...official, config: { ...official.config, identity: { ...official.config.identity, profileId: null, accountId: init.officialAccount }, program: { kind: 'official', tool: 'codex', adapterVersion: 1 } } } as never);
      cache.push(cacheOf('q3', [metric('five', names[2], 85, resetsAt, 5)], 'ok'));
    }
    const alert = (kind: string) => {
      const base = { severity: 'warning', queryId: 'q1', toolId: null, profileId: 'p1', title: '后端写死的标题', detail: '后端写死的说明', remainingPct: 100 - (init.used ?? 85), createdAt: Math.floor(now / 1000) };
      const day = new Date(now);
      const date = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
      if (kind === 'daily') return { ...base, key: `budget:daily:${date}`, kind: 'daily_budget', queryId: null, profileId: null, remainingPct: null };
      if (kind === 'backup') return { ...base, key: `quota:low:q2:five:${iso(resetsAt)}`, kind: 'low_remaining', severity: 'critical', queryId: 'q2', profileId: 'p2', remainingPct: 3 };
      return { ...base, key: `quota:${kind}:q1:five:${iso(resetsAt)}`, kind: kind === 'low' ? 'low_remaining' : 'depletion_risk' };
    };
    const listeners = new Map<number, { event: string; handler: number }>();
    const callbacks = new Map<number, (event: unknown) => void>();
    let next = 0;
    const directory = '/tmp/repo';
    const applied: Record<string, string> = { ...(init.unapplied ? {} : { global: 'p1' }), ...(init.project ? { [`project:${directory}`]: 'p2' } : {}) };
    const selected: Record<string, string> = init.selected ? { codex: 'p2' } : {};
    const projects = () => [{ id: 'proj', name: 'relay', path: directory, available: true, preferredTool: null, lastOpened: 1, modelOverrides: {}, selectedProfiles: selected,
      appliedProfiles: applied[`project:${directory}`] ? { codex: applied[`project:${directory}`] } : {}, reapplyProfiles: {} }];
    const scopeKey = (args: Record<string, unknown>) => args.scope === 'project' ? `project:${args.projectPath}` : 'global';
    const mock = {
      calls: [] as Array<{ command: string; args: Record<string, unknown> }>,
      alerts: (init.alerts ?? []).map(alert),
      applyError: null as unknown,
      applied,
      broken: [] as string[],
      slow: 0,
      cache,
      resetsAt,
      emit(event: string, payload: unknown) {
        for (const [id, item] of listeners) if (item.event === event) callbacks.get(item.handler)?.({ event, id, payload });
      },
    };
    // The short read names no file, compares nothing and does not look for unfinished writes.
    const workspace = (tool: string, key: string, summary: boolean) => ({
      effectiveContextId: null, nativeContextError: trouble.includes('context') ? '账号上下文已丢失，请重新绑定' : null,
      appliedFileState: summary || !applied[key] ? 'unchecked' : trouble.includes('context') ? 'unknown' : 'unchanged',
      probe: { tool, selectedPath: `/bin/${tool}`, installations: [{ path: `/bin/${tool}`, version: '1.0.0', status: trouble.includes('missing') ? 'probe_failed' : 'available', source: 'path', detail: null }], nativeFiles: [],
        nativeWrites: { state: trouble.includes('readonly') ? 'unsupported' : 'supported', reason: '' }, interfaceFormats: [], providerPresets: [], dependencies: trouble.includes('dependency') ? [{ name: 'Git Bash', status: 'missing', detail: '', helpUrl: '' }] : [], installUrl: '', upgradeHint: '', installCommand: null, upgradeCommand: null, nativeInstallCommand: null },
      profiles: tool === 'codex' ? profiles : [], profileModelSummaries: {}, common: null, snapshots: [], recoveryNeeded: trouble.includes('recovery') && !summary ? ['tx-1'] : [], customPath: null,
      binding: tool === 'codex' && applied[key] ? { scopeKey: key, tool, profileId: applied[key], profileVersion: 1, managed: {}, appliedProfileAvailable: true,
        appliedSummary: { authentication: profiles.find(item => item.id === applied[key])?.authentication ?? { kind: 'native' }, providerId: null, baseUrl: null, model: null, contextId: null, profileVersion: 1, profileRevision: profiles.find(item => item.id === applied[key])?.revision ?? '' } } : null,
    });
    const totals = { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0, total: 1500, cost: 12.5, unpricedTokens: 0, requests: 4, sessions: 1, usageRecords: 4, unknownTokenRecords: 0, unknownRequestRecords: 0 };
    const notifications = { enabled: true, needsYou: true, failure: true, completed: false, sound: true, dndEnabled: false, dndStart: '22:00', dndEnd: '08:00', shortcutEnabled: false, shortcut: 'CmdOrCtrl+Shift+U',
      quotaAlertsEnabled: true, quotaLowThresholdPct: init.threshold ?? 20, quotaDepletionAlert: true, dailyCostBudgetUsd: init.dailyBudget ?? null, monthlyCostBudgetUsd: null };
    const answers: Record<string, (args: Record<string, unknown>) => unknown> = {
      get_bootstrap: () => ({ preferences: { schema_version: 1, managed_tools: ['codex', 'claude'], theme: init.theme ?? 'light', language: init.locale ?? 'zh', remote_ssh_enabled: !!init.remote, onboarding_completed: true, notifications }, tools }),
      list_cli_adapters: () => ({ registered: tools, managedIds: ['codex', 'claude'], preservedUnknown: [] }),
      list_profile_choices: () => profiles.map(({ id, name }) => ({ toolId: 'codex', profileId: id, profileName: name, active: id === applied.global, model: '' })),
      list_usage_queries: () => queries,
      list_usage_cache: () => cache,
      list_quota_alerts: (args) => mock.alerts.filter(item => args.includeBudgets !== false || !item.kind.endsWith('_budget')),
      list_projects: projects,
      list_remote_targets: () => init.remote ? [{ id: 'h1', name: 'build-host', host: '198.51.100.7', port: 22, user: 'dev', authMethod: 'key', identityFile: null, sshConfig: null, defaultPath: '/srv', enabled: true, createdAt: 1, updatedAt: 1 }] : [],
      list_remote_projects: () => init.remote ? [{ id: 'rp', targetId: 'h1', name: 'remote-app', path: '/srv/app', preferredTool: null, createdAt: 1, updatedAt: 1 }] : [],
      list_workbench_sessions: () => [{ id: 's1', toolId: 'codex', projectId: init.remote ? 'remote:rp' : 'proj', directory: init.remote ? '/srv/app' : init.directory ?? directory, mode: 'normal', running: true, exitCode: null, startedAt: 1, ...(init.remote ? { targetId: 'h1', hostLabel: 'build-host' } : {}) }],
      get_registered_tool_workspace: (args) => workspace(String(args.toolId), scopeKey(args), !!args.summary),
      list_accounts: () => init.account ? [accountOf('a1', init.account), accountOf('a2', 'expired')] : [],
      get_registered_tool_context: () => ({ effectiveContextId: null, nativeContextError: null }),
      apply_registered_native_profile: (args) => {
        if (mock.applyError) throw mock.applyError;
        applied[scopeKey(args)] = String(args.profileId);
        if (args.scope === 'project' && args.projectPath === directory) selected.codex = String(args.profileId);
        return { transactionId: 't', changedFiles: ['config'], status: 'written_for_next_session' };
      },
      compare_registered_application: (args) => ({ profile: profiles.find(item => item.id === args.profileId), common: null, files: [{ role: 'config', format: 'toml', current: 'model = "outside"', proposed: {}, proposedText: 'model = "saved"' }] }),
      get_usage_report: () => ({ from: now - 86_400_000, to: now, bucket: 'day', currency: 'USD', mixedCurrency: false, partialSessions: 0, staleSessions: 0, untimedRequests: 0, duplicateRequests: 0, latestEventAt: now, models: [], priceSources: [], scans: [], totals, generatedAt: now, previous: null, timeline: [], byModel: [], byTool: [], byProject: [], topSessions: [] }),
      get_launch_settings: () => ({ selected: 'workbench', terminals: [{ id: 'workbench', label: 'Workbench', available: true }], cliMode: 'normal', projectMode: 'normal' }),
      get_tray_status: () => ({ available: false, error: null }),
      query_prompts: () => ({ items: [], total: 0, tags: [], nextOffset: null }),
      discover_native_logins: (args) => ({ toolId: args.toolId, checkedAt: 0, logins: [] }),
      list_history_scans: () => [{ toolId: 'codex', scannedAt: now, sourceCount: 1, failedCount: 0, incomplete: false, detail: '' }],
      refresh_history: () => [{ toolId: 'codex', scannedAt: now, sourceCount: 1, failedCount: 0, incomplete: false, detail: '' }],
      ensure_profile_usage: () => { if (init.lookupFails) throw new Error('lookup'); return null; },
      refresh_usage_query: () => null,
    };
    Object.assign(window, {
      isTauri: true,
      __quota: mock,
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: (_event: string, id: number) => { listeners.delete(id); } },
      __TAURI_INTERNALS__: {
        transformCallback: (callback: (event: unknown) => void) => { callbacks.set(++next, callback); return next; },
        invoke: async (command: string, args: Record<string, unknown> = {}) => {
          if (command === 'plugin:event|listen') { listeners.set(++next, { event: String(args.event), handler: Number(args.handler) }); return next; }
          if (command === 'plugin:event|unlisten') { listeners.delete(Number(args.eventId)); return null; }
          mock.calls.push({ command, args });
          if (mock.broken.includes(command)) throw { message: 'unreadable' };
          const answer = structuredClone(command in answers ? answers[command](args) : []);
          if (mock.slow && command === 'get_registered_tool_workspace') await new Promise(done => setTimeout(done, mock.slow));
          return answer;
        },
      },
    });
  }, options);
}

export const quotaCalls = (page: Page, command: string) => page.evaluate((name) => (window as unknown as MockWindow).__quota.calls.filter(item => item.command === name).map(item => item.args), command);
export const emitQuotaEvent = (page: Page, event: string, payload: unknown) => page.evaluate(([name, value]) => (window as unknown as MockWindow).__quota.emit(name as string, value), [event, payload] as const);
/** Changes what the backend answers next; the scheduler's event then announces it. */
export async function setQuotaAlerts(page: Page, alerts: QuotaAlert[]) {
  await page.evaluate((list) => {
    const mock = (window as unknown as MockWindow).__quota;
    mock.alerts = list;
    mock.emit('cliora:usage-updated', { queryId: 'q1' });
  }, alerts);
}
export const currentQuotaAlerts = (page: Page) => page.evaluate(() => (window as unknown as MockWindow).__quota.alerts);
export const failNextApply = (page: Page, error: unknown) => page.evaluate((value) => { (window as unknown as MockWindow).__quota.applyError = value; }, error);
