import { test, expect } from './sharedPage';

type MockEnvGroup = {
  id: string;
  name: string;
  description: string;
  scope: { kind: 'global' } | { kind: 'workspace'; workspaceId: string } | { kind: 'repository'; repositoryId: string };
  tags: string[];
  entries: Array<{ key: string; secret: boolean; value?: string; secretStatus?: 'available' | 'missing' | 'unreadable' }>;
  autoAttach: boolean;
  version: number;
  updatedAt: number;
  favorite: boolean;
  lastUsed: number;
};

async function installEnvHarness(
  page: import('@playwright/test').Page,
  options: { remoteTarget?: boolean; conflictOnNextSave?: boolean; multiple?: boolean; largeLibrary?: boolean; language?: 'en' | 'zh' } = {},
) {
  await page.addInitScript(({ remoteTarget, conflictOnNextSave, multiple, largeLibrary, language }) => {
    const toolDescriptors = [
      {
        id: 'codex',
        name: 'Codex',
        management: { accounts: true, mcp: true, skills: true, agents: true, plugins: true, rules: { global: true, project: true } },
        interfaceFormats: ['openai_chat'],
        yoloAvailable: true,
        launchForm: 'cli',
        acp: {
          state: 'available',
          entry: { protocol: 'v1', capabilities: { resume: true, fork: false } },
          remoteRefusal: null,
        },
        nativeConfig: { state: 'available', reason: '' },
        launch: { state: 'available', reason: '' },
        resume: { state: 'available', reason: '' },
        resources: { state: 'available', reason: '' },
        history: { state: 'available', reason: '' },
      },
    ];

    if (multiple) toolDescriptors.push({ ...toolDescriptors[0], id: 'another', name: 'Second CLI' });
    const managed = toolDescriptors.map(tool => tool.id);
    const envGroups: MockEnvGroup[] = [
      {
        id: 'env-1',
        name: 'Staging Base',
        description: 'Base staging variables',
        scope: { kind: 'global' },
        tags: ['staging'],
        entries: [
          { key: 'API_BASE', secret: false, value: 'https://staging.example.test' },
          { key: 'SHARED_FLAG', secret: false, value: 'from-base' },
          { key: 'SECRET_TOKEN', secret: true, secretStatus: 'available' },
        ],
        autoAttach: false,
        version: 1,
        updatedAt: 1790758800,
        favorite: true,
        lastUsed: 1790758800,
      },
      {
        id: 'env-2',
        name: 'Repo Override',
        description: 'Repository specific overrides',
        scope: { kind: 'repository', repositoryId: 'repo-a' },
        tags: ['repo'],
        entries: [
          { key: 'SHARED_FLAG', secret: false, value: 'from-repo' },
          { key: 'REPO_ONLY', secret: false, value: 'enabled' },
        ],
        autoAttach: false,
        version: 1,
        updatedAt: 1790758900,
        favorite: false,
        lastUsed: 0,
      },
      {
        id: 'env-sole-secret',
        name: 'Sole Secret Group',
        description: 'Contains only a single stored secret',
        scope: { kind: 'global' },
        tags: ['secret'],
        entries: [
          { key: 'ONLY_SECRET', secret: true, secretStatus: 'available' },
        ],
        autoAttach: false,
        version: 1,
        updatedAt: 1790758700,
        favorite: false,
        lastUsed: 0,
      },
    ];
    let failMiddle = largeLibrary;
    if (largeLibrary) {
      for (let n = 1; n <= 102; n++) {
        envGroups.push({
          ...envGroups[0], name: 'Environment ' + n, id: 'large-' + n, favorite: false,
          entries: [{ key: 'OPTION_' + n, secret: true, secretStatus: 'available' }],
        });
      }
    }
    const secretStore: Record<string, string> = {
      'env-1:SECRET_TOKEN': 'TOP-SECRET-VALUE-999',
      'env-sole-secret:ONLY_SECRET': 'SOLE-SECRET-VALUE',
    };

    const customAgents = [
      {
        id: 'local-agent-1',
        name: 'My Custom ACP',
        command: 'node',
        args: ['agent.js'],
        env: [],
        enabled: true,
        description: 'Custom local ACP agent',
      },
    ];

    const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
    let shouldConflict = conflictOnNextSave;
    let currentRemoteTargetId = remoteTarget ? 'remote-host-1' : 'local';
    if (remoteTarget) {
      localStorage.setItem('cliora:remote-target', 'remote-host-1');
    }

    const callbacks = new Map<number, (payload: unknown) => void>();
    let cbId = 0;

    (window as unknown as Record<string, unknown>).__envCalls = calls;
    (window as unknown as Record<string, unknown>).__setConflictOnNextSave = (flag: boolean) => {
      shouldConflict = flag;
    };
    (window as unknown as Record<string, unknown>).__TAURI_EVENT_PLUGIN_INTERNALS__ = {
      unregisterListener(_ev: string, id: number) {
        callbacks.delete(id);
      },
    };
    (window as unknown as Record<string, unknown>).isTauri = true;
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
      transformCallback(callback: (payload: unknown) => void) {
        const id = ++cbId;
        callbacks.set(id, callback);
        return id;
      },
      unregisterCallback(id: number) {
        callbacks.delete(id);
      },
      runCallback(id: number, data: unknown) {
        callbacks.get(id)?.(data);
      },
      callbacks,
      invoke: async (command: string, args: Record<string, unknown> = {}) => {
        calls.push({ command, args });
        if (command.startsWith('plugin:event|')) return 1;
        if (command === 'plugin:dialog|open') return 'C:/Projects/picked-dir';
        if (command === 'get_bootstrap') {
          return {
            preferences: {
              schema_version: 1,
              managed_tools: managed,
              theme: 'light',
              language: language ?? 'zh',
              remote_ssh_enabled: true,
            },
            tools: toolDescriptors.map(({ id, name }) => ({ id, name, installation: 'not_checked', configuration: 'not_checked' })),
          };
        }
        if (command === 'list_cli_adapters') {
          return { registered: toolDescriptors, managedIds: managed, preservedUnknown: [] };
        }
        if (command === 'get_launch_settings') {
          return {
            selected: 'workbench',
            terminals: [{ id: 'workbench', label: '工作台', available: true }],
            cliMode: 'normal',
            projectMode: 'normal',
            interaction: 'terminal',
          };
        }
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'list_remote_targets') {
          return [{
            id: 'remote-host-1',
            name: 'Staging SSH',
            host: '192.0.2.55',
            port: 22,
            user: 'dev',
            authMethod: 'key',
            enabled: true,
            createdAt: 1,
            updatedAt: 1,
          }];
        }
        if (command === 'list_projects') {
          return [{
            id: 'proj-1',
            name: 'Demo Repo',
            path: 'C:/Projects/demo-repo',
            available: true,
            preferredTool: 'codex',
            lastOpened: 1790758800,
            modelOverrides: {},
            selectedProfiles: {},
            appliedProfiles: {},
            reapplyProfiles: {},
          }];
        }
        if (command === 'list_business_workspaces') {
          return [{
            id: 'ws-1',
            name: 'Core Platform',
            manifestPath: null,
            manifestRevision: 1,
            repositories: [{
              id: 'repo-a',
              name: 'service-api',
              favorite: true,
              locations: [{
                projectId: 'proj-ws-a',
                path: 'C:/Projects/core/service-api',
                available: true,
                kind: 'managed',
                worktrees: [{ path: 'C:/Projects/core/service-api', branch: 'main', head: 'abc123', current: true }],
              }],
            }],
          }];
        }
        if (command === 'get_registered_tool_workspace') {
          return {
            probe: {
              selectedPath: 'C:/Tools/codex.cmd',
              installations: [{ path: 'C:/Tools/codex.cmd', version: '0.160.0', status: 'available', source: 'npm_shim' }],
              nativeFiles: [{ role: 'settings', path: 'C:/Users/dev/.codex/config.toml', format: 'toml', writable: true, sensitive: false }],
              nativeWrites: { state: 'supported', reason: '' },
              interfaceFormats: ['openai_chat'],
              providerPresets: [],
              dependencies: [],
              installUrl: '',
              upgradeHint: '',
              installCommand: '',
              upgradeCommand: null,
            },
            profiles: [{
              id: 'codex-daily',
              tool: 'codex',
              name: 'Daily',
              version: 1,
              revision: 'r1',
              inheritCommon: false,
              files: { settings: 'model = "gpt-5"' },
              suppressed: {},
              nativeCredentials: {},
              connection: null,
            }],
            common: { tool: 'codex', version: 1, revision: 'c1', files: { settings: '' } },
            binding: { profileId: 'codex-daily', profileVersion: 1 },
            snapshots: [],
            recoveryNeeded: [],
            customPath: null,
            effectiveContextId: null,
          };
        }
        if (command === 'query_prompts') {
          return {
            items: [{
              id: 'p-1',
              title: 'Debug Prompt',
              preview: 'Check the logs',
              scope: { kind: 'global' },
              tags: ['debug'],
              version: 1,
              updatedAt: 1790758800,
              favorite: false,
              lastUsed: 0,
            }],
            total: 1,
            nextOffset: null,
            tags: ['debug'],
          };
        }
        if (command === 'get_prompt') {
          return {
            id: 'p-1',
            title: 'Debug Prompt',
            body: 'Investigate the staging issue carefully.',
            scope: { kind: 'global' },
            tags: ['debug'],
            version: 1,
            updatedAt: 1790758800,
            legacyProjectId: null,
          };
        }
        if (command === 'list_library_items') {
          if (args.kind === 'rule') {
            return [{
              id: 'r-1',
              kind: 'rule',
              title: 'Coding Rule',
              body: 'Keep diffs minimal and verified.',
              category: 'team',
              projectId: null,
              version: 1,
              updatedAt: 1790758800,
            }];
          }
          return [];
        }
        if (command === 'list_rule_placements' || command === 'list_mcp_definitions' || command === 'list_skill_packages') return [];
        if (command === 'list_history_scans') {
          return [{ toolId: 'codex', scannedAt: 1790758800, sourceCount: 1, failedCount: 0, incomplete: false, detail: '' }];
        }
        if (command === 'list_history_sessions' || command === 'get_history_session') {
          const first = {
            id: 'hist-local-1',
            nativeId: 'native-local-1',
            toolId: 'codex',
            title: 'Local History Session',
            cwd: 'C:/Projects/demo-repo',
            model: 'gpt-5',
            projectId: 'proj-1',
            startedAt: 1790751600000,
            updatedAt: 1790758800000,
            favorite: false,
            partial: false,
            stale: false,
            messageCount: 2,
            usageCount: 1,
          };
          const sessions = multiple ? [first, {
            ...first, id: 'hist-local-2', nativeId: 'native-local-2', title: 'Second History Session',
            updatedAt: first.updatedAt - 60000,
          }] : [first];
          if (command === 'list_history_sessions') return sessions;
          return {
            session: sessions.find(item => item.id === args.id) ?? first,
            effectiveCwd: 'C:/Projects/demo-repo',
            resumeReason: null,
            usage: [],
            totals: { requests: 1, usageRecords: 1, unknownRequestRecords: 0, sessions: 1, input: 100, cacheRead: 0, cacheWrite: 0, output: 50, total: 150, cost: null, unpricedTokens: 150 },
            messages: [{ id: 'm1', role: 'user', timestampSource: 'native', timestamp: 1790751600000, text: 'Hello local history' }],
          };
        }
        if (command === 'copy_history_resume_command') return 'codex resume native-local-1';
        if (command === 'list_remote_native_history_snapshot') {
          return {
            sessions: [{
              id: 'hist-remote-1',
              nativeId: 'native-remote-1',
              toolId: 'codex',
              title: 'Remote History Session',
              cwd: '/srv/app',
              model: 'gpt-5',
              projectId: null,
              startedAt: 1790751600000,
              updatedAt: 1790758800000,
              favorite: false,
              partial: false,
              stale: false,
              messageCount: 2,
              usageCount: 1,
            }],
            scans: [],
            targetId: 'remote-host-1',
            scannedAt: 1790758800,
          };
        }
        if (command === 'get_remote_native_history') {
          return {
            session: {
              id: 'hist-remote-1',
              nativeId: 'native-remote-1',
              toolId: 'codex',
              title: 'Remote History Session',
              cwd: '/srv/app',
              model: 'gpt-5',
              projectId: null,
              startedAt: 1790751600000,
              updatedAt: 1790758800000,
              favorite: false,
              partial: false,
              stale: false,
              messageCount: 2,
              usageCount: 1,
            },
            effectiveCwd: '/srv/app',
            resumeReason: null,
            usage: [],
            totals: { requests: 1, usageRecords: 1, unknownRequestRecords: 0, sessions: 1, input: 100, cacheRead: 0, cacheWrite: 0, output: 50, total: 150, cost: null, unpricedTokens: 150 },
            messages: [{ id: 'rm1', role: 'user', timestampSource: 'native', timestamp: 1790751600000, text: 'Hello remote history' }],
          };
        }
        if (command === 'copy_remote_history_resume_command') return 'codex resume native-remote-1';
        if (command === 'acp_custom_agents_list' || command === 'acp_custom_agents_enabled') {
          return customAgents;
        }
        if (command === 'acp_start_custom_agent') {
          return {
            id: 'acp-custom-1',
            toolId: args.agentId,
            directory: args.directory,
            mode: 'normal',
            state: 'ready',
            messages: [],
            tools: [],
            pendingPermissions: [],
            pendingAccess: [],
            pendingElicitations: [],
            queue: [],
            startedAt: Date.now(),
          };
        }
        if (command === 'launch_cli' || command === 'launch_workspace_cli' || command === 'resume_history_session' || command === 'resume_remote_history_session') {
          const env = (command === 'resume_history_session' || command === 'resume_remote_history_session')
            ? args.environment
            : (args.request as Record<string, unknown> | undefined)?.environment;
          return {
            toolId: 'codex',
            projectId: null,
            mode: 'normal',
            terminal: 'power_shell',
            interaction: 'terminal',
            status: 'terminal_requested',
            sessionId: null,
            warnings: [],
            ...(env ? {
              envSummary: {
                appliedKeys: [{ key: 'API_BASE', secret: false, source: 'Staging Base' }],
                skippedProtectedKeys: ['OPENAI_API_KEY'],
              },
            } : {}),
          };
        }
        if (command === 'query_env_groups') {
          const q = (args.query ?? {}) as Record<string, unknown>;
          const needle = String(q.search ?? '').trim().toLowerCase();
          const autoAttachOnly = Boolean(q.autoAttachOnly);
          const favoritesOnly = Boolean(q.favoritesOnly);
          const recentOnly = Boolean(q.recentOnly);
          const offset = Number(q.offset ?? 0);
          const limit = Number(q.limit ?? 100);
          if (failMiddle && offset === 40) {
            failMiddle = false;
            throw { message: '分页读取中断' };
          }
          if (largeLibrary && needle === 'paused') await new Promise<void>(resolve => Object.assign(window, { resumeOldSearch: resolve }));
          const matched = envGroups.filter((g) => (!autoAttachOnly || g.autoAttach)
            && (!favoritesOnly || g.favorite)
            && (!recentOnly || g.lastUsed > 0)
            && (!needle
              || g.name.toLowerCase().includes(needle)
              || g.description.toLowerCase().includes(needle)
              || g.tags.some((t) => t.toLowerCase().includes(needle))
              || g.entries.some((e) => e.key.toLowerCase().includes(needle))));
          return {
            items: matched.slice(offset, offset + limit).map((g) => ({
              id: g.id,
              name: g.name,
              description: g.description,
              scope: g.scope,
              tags: g.tags,
              keys: g.entries.map((e) => e.key),
              entryCount: g.entries.length,
              secretCount: g.entries.filter((e) => e.secret).length,
              missingSecretCount: g.entries.filter((e) => e.secret && e.secretStatus !== 'available').length,
              autoAttach: g.autoAttach,
              version: g.version,
              updatedAt: g.updatedAt,
              favorite: g.favorite,
              lastUsed: g.lastUsed,
            })),
            total: matched.length,
            defaultCount: envGroups.filter((g) => g.autoAttach).length,
            nextOffset: offset + limit < matched.length ? offset + limit : null,
            tags: [...new Set(envGroups.flatMap((g) => g.tags))].sort(),
          };
        }
        if (command === 'get_env_group') {
          const g = envGroups.find((item) => item.id === args.id);
          if (!g) throw { message: '环境变量组不存在' };
          return {
            id: g.id,
            name: g.name,
            description: g.description,
            scope: g.scope,
            tags: g.tags,
            entries: g.entries.map((e) => e.secret
              ? { key: e.key, secret: true, secretStatus: e.secretStatus ?? 'available' }
              : { key: e.key, secret: false, value: e.value ?? '' }),
            autoAttach: g.autoAttach,
            version: g.version,
            updatedAt: g.updatedAt,
          };
        }
        if (command === 'set_env_group_auto_attach') {
          const g = envGroups.find((item) => item.id === args.id);
          if (!g) throw { message: '环境变量组不存在' };
          g.autoAttach = Boolean(args.autoAttach);
          g.version += 1;
          g.updatedAt = Math.floor(Date.now() / 1000);
          return {
            id: g.id,
            name: g.name,
            description: g.description,
            scope: g.scope,
            tags: g.tags,
            entries: g.entries.map((e) => e.secret
              ? { key: e.key, secret: true, secretStatus: e.secretStatus ?? 'available' }
              : { key: e.key, secret: false, value: e.value ?? '' }),
            autoAttach: g.autoAttach,
            version: g.version,
            updatedAt: g.updatedAt,
          };
        }
        if (command === 'reveal_env_group_secret') {
          if ((window as any).holdEnvRead) await new Promise<void>(resolve => Object.assign(window, { finishEnvRead: resolve }));
          return secretStore[`${args.id}:${args.key}`] ?? '';
        }
        if (command === 'save_env_group') {
          if (shouldConflict) {
            shouldConflict = false;
            const draft = args.draft as { id?: string | null };
            const target = envGroups.find((item) => item.id === draft?.id);
            if (target) {
              target.name = `${target.name} (Remote Updated)`;
              target.version += 1;
            }
            // Match the exact Rust cliora-storage optimistic-lock error message.
            throw { message: '环境变量组已在其他窗口更改，请重新读取后再保存' };
          }
          const draft = args.draft as {
            id?: string | null;
            name: string;
            description: string;
            scope: MockEnvGroup['scope'];
            tags: string[];
            autoAttach?: boolean;
            entries: Array<{ key: string; secret: boolean; value?: string | null }>;
          };
          const id = draft.id || `env-created-${envGroups.length + 1}`;
          const existing = envGroups.find((item) => item.id === id);
          const entries = draft.entries.map((e) => {
            if (e.secret) {
              if (typeof e.value === 'string' && e.value.length > 0) {
                secretStore[`${id}:${e.key}`] = e.value;
                return { key: e.key, secret: true, secretStatus: 'available' as const };
              }
              return { key: e.key, secret: true, secretStatus: 'available' as const };
            }
            return { key: e.key, secret: false, value: e.value ?? '' };
          });
          const next: MockEnvGroup = {
            id,
            name: draft.name,
            description: draft.description,
            scope: draft.scope,
            tags: draft.tags,
            entries,
            autoAttach: Boolean(draft.autoAttach),
            version: (existing?.version ?? 0) + 1,
            updatedAt: Math.floor(Date.now() / 1000),
            favorite: existing?.favorite ?? false,
            lastUsed: existing?.lastUsed ?? 0,
          };
          if (existing) Object.assign(existing, next);
          else envGroups.unshift(next);
          return {
            id: next.id,
            name: next.name,
            description: next.description,
            scope: next.scope,
            tags: next.tags,
            entries: next.entries,
            autoAttach: next.autoAttach,
            version: next.version,
            updatedAt: next.updatedAt,
          };
        }
        if (command === 'delete_env_group') {
          const idx = envGroups.findIndex((item) => item.id === args.id);
          if (idx >= 0) envGroups.splice(idx, 1);
          return null;
        }
        if (command === 'record_env_group_usage') {
          const g = envGroups.find((item) => item.id === args.id);
          if (g && typeof args.favorite === 'boolean') g.favorite = args.favorite;
          return null;
        }
        if (command === 'list_workbench_sessions' || command === 'list_workbench_restore_sessions' || command === 'acp_sessions' || command === 'acp_endpoints' || command === 'list_remote_sessions' || command === 'list_remote_projects' || command === 'list_accounts' || command === 'account_capabilities' || command === 'list_usage_queries' || command === 'list_usage_cache') {
          return [];
        }
        if (command === 'resolve_git_roots') return {};
        return null;
      },
    };
    void currentRemoteTargetId;
  }, options);
}

test('every library tab and both environment filters fit beside the English create action at relaxed density', async ({ page }) => {
  await installEnvHarness(page, { language: 'en' });
  await page.addInitScript(() => {
    localStorage.setItem('cliora:language', 'en');
    localStorage.setItem('cliora:interface-density', 'relaxed');
  });
  await page.setViewportSize({ width: 900, height: 680 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Library', exact: true }).first().click();
  const types = page.getByRole('tablist', { name: 'Library item types' });
  await expect(page.locator('html')).toHaveAttribute('data-density', 'relaxed');
  await types.getByRole('tab', { name: 'Environment', exact: true }).click();
  await expect(page.locator('[data-env-library] [data-select-trigger]')).toHaveCount(2);
  for (const width of [720, 761, 811, 888, 900, 982, 1010, 1120, 1131, 1360]) {
    await page.setViewportSize({ width, height: 680 });
    const overflow = await types.evaluate(row => {
      const issues: string[] = [];
      if (row.clientWidth + 1 < row.scrollWidth) issues.push('tabs');
      for (const filter of document.querySelectorAll('[data-env-library] [data-select-trigger]')) {
        if ([...filter.querySelectorAll('span')].some(span => span.clientWidth && span.scrollWidth > span.clientWidth + 1)) issues.push(filter.textContent ?? '');
      }
      return issues;
    });
    expect(overflow, String(width)).toEqual([]);
  }
  await page.setViewportSize({ width: 900, height: 680 });
  await types.getByRole('tab', { name: 'Environment', exact: true }).press('End');
  await expect(types.getByRole('tab', { name: 'Secrets' })).toHaveAttribute('aria-selected', 'true');
  await expect(types.getByRole('tab', { name: 'Secrets' })).toBeInViewport({ ratio: 1 });
});

test('environment pages recover from a failed page read and only the latest key search can open a row', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 630 });
  await installEnvHarness(page, { largeLibrary: true });
  await page.goto('/');
  await page.getByRole('button', { name: '资料库' }).click();
  await page.getByRole('tab', { name: '环境变量', exact: true }).click();
  const panel = page.locator('[data-env-library]');
  const pager = panel.locator('[data-env-pager]').first();
  const next = pager.getByRole('button', { name: '下一页环境变量组' });
  const previous = pager.getByRole('button', { name: '上一页环境变量组' });
  await expect(pager).toContainText('第 1–40 组，共 105 组');
  await expect(previous).toBeDisabled();
  await next.click();
  await expect(panel.locator('[data-env-retry]')).toBeInViewport();
  await expect(pager).toContainText('第 1–40 组');
  await panel.locator('[data-env-retry]').click();
  await expect(pager).toContainText('第 41–80 组');
  await expect(panel.locator('[data-env-toggle]').first()).toBeFocused();
  await panel.locator('[data-env-pager]').last().getByRole('button', { name: '下一页环境变量组' }).click();
  await expect(pager).toContainText('第 81–105 组');
  await expect(pager).toBeInViewport();
  await expect(next).toBeDisabled();
  await expect(panel.locator('[data-env-group-id="large-102"]')).toBeVisible();
  await previous.click();
  await expect(pager).toContainText('第 41–80 组');
  const search = panel.getByLabel('搜索环境变量组');
  await search.fill('paused');
  await page.waitForFunction(() => 'resumeOldSearch' in window);
  await search.fill('OPTION_102');
  const hit = panel.locator('[data-env-group-id="large-102"]');
  await expect(hit.locator('[data-env-toggle] mark')).toHaveText('OPTION_102');
  await page.evaluate(() => (window as any).resumeOldSearch());
  await expect(hit.locator('[data-secret-masked]')).toBeVisible();
  await expect(pager).toHaveCount(0);
  await search.press('ArrowDown');
  await expect(hit.locator('[data-env-toggle]')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(search).toBeFocused();
  await search.press('Escape');
  await expect(pager).toContainText('第 1–40 组');
  await panel.getByRole('tab', { name: /^全部/ }).press('End');
  await expect(panel.getByRole('tab', { name: '最近' })).toHaveAttribute('aria-selected', 'true');
  expect(await page.evaluate(() => (window as any).__envCalls.some((c: any) => c.command === 'reveal_env_group_secret'))).toBe(false);
});

test('a pending or viewed value cannot follow a renamed or plain variable and one shortcut saves once', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 480 });
  await installEnvHarness(page);
  await page.goto('/');
  await page.getByRole('button', { name: '资料库' }).click();
  await page.getByRole('tab', { name: '环境变量', exact: true }).click();
  await page.locator('[data-env-group-id="env-sole-secret"]').getByRole('button', { name: '修改', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '编辑环境变量组' });
  const row = dialog.locator('[data-env-editor-row]').first();
  const input = row.getByLabel('变量值', { exact: true });
  const secret = row.locator('input[type=checkbox]');
  const key = row.getByLabel('VARIABLE_NAME');
  const show = row.getByRole('button', { name: '显示敏感值' });
  await page.evaluate(() => { (window as any).holdEnvRead = true; });
  await show.click();
  await page.waitForFunction(() => 'finishEnvRead' in window);
  await key.fill('CHANGED');
  await secret.uncheck();
  await input.fill('ordinary');
  await page.evaluate(() => {
    (window as any).holdEnvRead = false;
    (window as any).finishEnvRead();
  });
  await expect(input).toHaveValue('ordinary');
  await expect(dialog.locator('input[value="SOLE-SECRET-VALUE"]')).toHaveCount(0);
  await page.keyboard.press('Control+s');
  await expect(dialog).toBeHidden();
  const saves = await page.evaluate(() => (window as any).__envCalls.filter((item: any) => item.command === 'save_env_group'));
  expect(saves).toHaveLength(1);
  expect(saves[0].args.draft.entries).toEqual([{ key: 'CHANGED', value: 'ordinary', secret: false }]);
  await page.locator('[data-env-group-id="env-1"]').getByRole('button', { name: '修改', exact: true }).click();
  await dialog.getByRole('button', { name: '显示敏感值' }).click();
  const existing = dialog.locator('[data-env-editor-row]').last();
  await expect(existing.getByLabel('变量值', { exact: true })).toHaveValue('TOP-SECRET-VALUE-999');
  await existing.locator('input[type=checkbox]').uncheck();
  await expect(existing.getByLabel('变量值', { exact: true })).toHaveValue('');
  await existing.locator('input[type=checkbox]').check();
  await expect(existing.getByLabel('变量值', { exact: true })).toHaveAttribute('type', 'password');
  await dialog.getByRole('button', { name: '粘贴 .env 导入' }).click();
  await dialog.locator('textarea').fill('OTHER_KEY=sample');
  await page.keyboard.press('Control+s');
  await expect(dialog.getByRole('alert')).toContainText('粘贴内容还没有导入');
  await expect(dialog.getByRole('button', { name: '保存', exact: true })).toBeInViewport({ ratio: 1 });
  await dialog.locator('[data-dotenv-paste-box]').getByRole('button', { name: '取消' }).last().click();
  await dialog.getByRole('button', { name: '粘贴 .env 导入' }).click();
  await expect(dialog.locator('textarea')).toHaveValue('');
  await dialog.getByRole('button', { name: '关闭' }).click();
  await expect(dialog).toBeHidden();
  expect(await page.evaluate(() => (window as any).__envCalls.filter((item: any) => item.command === 'save_env_group').length)).toBe(1);
});

test('Library Environment Variables: CRUD, secret masking/on-demand reveal, .env paste, optimistic lock conflict, and remote local-only notice', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await installEnvHarness(page);

  await page.goto('/');
  await page.getByRole('button', { name: '资料库' }).click();
  await page.getByRole('tab', { name: '环境变量', exact: true }).click();

  const panel = page.locator('[data-env-library]');
  await expect(panel.locator('[data-env-group-id="env-1"]')).toBeVisible();
  // Secret value must stay masked in the detail view and never leak plaintext into the DOM.
  await expect(panel.locator('[data-env-detail="env-1"] [data-secret-masked="true"]')).toContainText('••••••••');
  await expect(panel).not.toContainText('TOP-SECRET-VALUE-999');

  // Open edit dialog, reveal stored secret on demand via reveal_env_group_secret, and verify reveal does NOT dirty the draft.
  await panel.locator('[data-env-group-id="env-1"]').getByRole('button', { name: '修改', exact: true }).click();
  const editDialog = page.getByRole('dialog', { name: '编辑环境变量组' });
  await expect(editDialog).toBeVisible();
  await editDialog.getByRole('button', { name: '显示敏感值' }).click();
  await expect(editDialog.locator('input[value="TOP-SECRET-VALUE-999"]')).toBeVisible();
  // Closing immediately after Reveal without making any edit must close cleanly with no discard confirmation.
  await editDialog.getByRole('button', { name: '关闭' }).click();
  await expect(editDialog).toBeHidden();

  // Re-open edit dialog and test real Rust optimistic-lock conflict + reload recovery button.
  await panel.locator('[data-env-group-id="env-1"]').getByRole('button', { name: '修改', exact: true }).click();
  await expect(editDialog).toBeVisible();
  await page.evaluate(() => {
    (window as unknown as { __setConflictOnNextSave: (v: boolean) => void }).__setConflictOnNextSave(true);
  });
  await editDialog.getByLabel('组名称').fill('Staging Base v2');
  await editDialog.getByRole('button', { name: '保存', exact: true }).click();
  const conflictAlert = editDialog.getByRole('alert');
  await expect(conflictAlert).toContainText('版本冲突');
  const reloadBtn = conflictAlert.getByRole('button', { name: '重试读取' });
  await expect(reloadBtn).toBeVisible();
  await reloadBtn.click();
  await expect(editDialog.getByLabel('组名称')).toHaveValue('Staging Base (Remote Updated)');
  // Now close cleanly (reloaded draft is not dirty).
  await editDialog.getByRole('button', { name: '关闭' }).click();
  await expect(editDialog).toBeHidden();

  // Verify deleting a group's sole stored secret row AND renaming a stored secret row's key.
  await panel.locator('[data-env-group-id="env-sole-secret"]').getByRole('button', { name: '修改', exact: true }).click();
  await expect(editDialog).toBeVisible();
  const soleRow = editDialog.locator('[data-env-editor-row]').first();
  // Renaming the stored secret key without filling a value must be rejected client-side and not call reveal with the unsaved key.
  await soleRow.getByLabel('VARIABLE_NAME').fill('RENAMED_SECRET');
  await soleRow.getByRole('button', { name: '显示敏感值' }).click();
  const badRevealCalls = await page.evaluate(() =>
    ((window as unknown as { __envCalls: Array<{ command: string; args: Record<string, unknown> }> }).__envCalls)
      .filter((c) => c.command === 'reveal_env_group_secret' && c.args.key === 'RENAMED_SECRET'),
  );
  expect(badRevealCalls).toHaveLength(0);
  await editDialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(editDialog.getByRole('alert')).toContainText('RENAMED_SECRET');
  // Delete the sole row (button must be enabled) and save -> submits empty entries array.
  const removeBtn = soleRow.getByRole('button', { name: '删除变量行' });
  await expect(removeBtn).toBeEnabled();
  await removeBtn.click();
  await editDialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(editDialog).toBeHidden();
  const soleSaveCall = await page.evaluate(() =>
    ((window as unknown as { __envCalls: Array<{ command: string; args: Record<string, unknown> }> }).__envCalls)
      .filter((c) => c.command === 'save_env_group')
      .at(-1),
  );
  expect(soleSaveCall?.args?.draft).toMatchObject({
    id: 'env-sole-secret',
    entries: [],
  });

  // Create new env group with .env paste import and secret toggle.
  await page.getByRole('button', { name: '新建环境变量组', exact: true }).click();
  const newDialog = page.getByRole('dialog', { name: '新建环境变量组' });
  await newDialog.getByLabel('组名称').fill('Pasted Group');
  await newDialog.getByRole('button', { name: '粘贴 .env 导入' }).click();
  await newDialog.locator('[data-dotenv-paste-box] textarea').fill('RUST_LOG=debug\nexport CUSTOM_SECRET="s3cr3t!"\n# comment');
  await newDialog.getByRole('button', { name: '解析并导入' }).click();
  const rows = newDialog.locator('[data-env-editor-row]');
  await expect(rows).toHaveCount(2);
  await expect(rows.first().locator('input[type="checkbox"]')).not.toBeChecked();
  await expect(rows.nth(1).locator('input[type="checkbox"]')).toBeChecked();
  await expect(rows.nth(1).getByLabel('变量值', { exact: true })).toHaveAttribute('type', 'password');
  await expect(newDialog.getByRole('status')).toContainText('1 项按名称预选为敏感');
  await newDialog.getByRole('button', { name: '保存', exact: true }).click();

  await expect(panel.locator('[data-env-group-id]', { hasText: 'Pasted Group' })).toBeVisible();
  const saveCall = await page.evaluate(() =>
    ((window as unknown as { __envCalls: Array<{ command: string; args: Record<string, unknown> }> }).__envCalls)
      .filter((c) => c.command === 'save_env_group')
      .at(-1),
  );
  expect(saveCall?.args?.draft).toMatchObject({
    name: 'Pasted Group',
    entries: [
      { key: 'RUST_LOG', secret: false, value: 'debug' },
      { key: 'CUSTOM_SECRET', secret: true, value: 's3cr3t!' },
    ],
  });

  // Switch to remote host and confirm local-only notice appears cleanly.
  await page.getByRole('button', { name: /运行位置/ }).click();
  await page.getByRole('option', { name: /Staging SSH/ }).click();
  await page.getByRole('tab', { name: '环境变量', exact: true }).click();
  await expect(panel).toContainText('本机凭据库');
  expect(errors).toEqual([]);
});

test('SessionEnvPicker wires multi-select groups and inline overrides into Library launch, Records local/remote resume, and ToolWorkspace launch', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await installEnvHarness(page);

  await page.goto('/');

  async function pickTwoGroupsAndInline() {
    const popover = page.locator('[data-session-env-popover]');
    await expect(popover).toBeVisible();
    await popover.locator('[data-env-pick-group="env-1"]').click();
    await popover.locator('[data-env-pick-group="env-2"]').click();
    await popover.getByRole('button', { name: '添加临时变量' }).click();
    const inlineRow = popover.locator('[data-inline-env-row="0"]');
    await inlineRow.getByLabel('KEY').fill('TEMP_TOKEN');
    await inlineRow.getByLabel('VALUE').fill('inline-secret-123');
    await inlineRow.locator('input[type="checkbox"]').check();
    // Masked merged preview shows overridden key without leaking inline secret plaintext.
    await expect(popover.locator('[data-env-preview] [data-preview-key="SHARED_FLAG"]')).toBeVisible();
    // Mixed group (env-1) must not falsely render a lock icon on plain keys like API_BASE, whereas inline secret TEMP_TOKEN does.
    await expect(popover.locator('[data-env-preview] [data-preview-key="API_BASE"] svg')).toHaveCount(0);
    await expect(popover.locator('[data-env-preview] [data-preview-key="TEMP_TOKEN"] svg')).toHaveCount(1);
    await expect(popover.locator('[data-env-preview]')).not.toContainText('inline-secret-123');
    await popover.getByRole('button', { name: '完成' }).click();
  }

  // 1. Library prompt Launch CLI dialog
  await page.getByRole('button', { name: '资料库' }).click();
  await expect(page.locator('[data-prompt-library] [data-library-id="p-1"]')).toBeVisible();
  await page.getByRole('button', { name: '启动会话', exact: true }).click();
  const launchDialog = page.getByRole('dialog');
  await expect(launchDialog.locator('[data-session-env-trigger]')).toBeVisible();
  await launchDialog.locator('[data-session-env-trigger]').click();
  await pickTwoGroupsAndInline();
  await launchDialog.locator('[data-dialog-save]').click();
  // Protected-key conflict notice returned by launch_cli.envSummary must be surfaced visibly.
  await expect(page.getByText(/OPENAI_API_KEY/)).toBeVisible();

  // 2. Records local history resume
  await page.getByRole('button', { name: '记录', exact: true }).click();
  await expect(page.getByRole('button', { name: /继续对话/ })).toBeEnabled();
  const readerMore = page.locator('[data-reader-more]');
  await expect(page.locator('main [data-session-env-trigger]')).toHaveCount(0);
  const readerEnv = readerMore.getByRole('button', { name: /环境变量/ });
  await expect(readerEnv).toBeHidden();
  await readerMore.locator('summary').first().click();
  await readerEnv.click();
  await pickTwoGroupsAndInline();
  await expect(readerMore.locator('summary').first()).toBeFocused();
  await page.getByRole('button', { name: /继续对话/ }).click();
  await expect(page.getByText(/OPENAI_API_KEY/)).toBeVisible();
  // Re-opening SessionEnvPicker on Records also surfaces the skippedProtectedKeys warning.
  await readerMore.locator('summary').first().click();
  await readerEnv.click();
  await expect(page.locator('[data-session-env-popover] [data-env-skipped-keys]')).toContainText('OPENAI_API_KEY');
  await page.locator('[data-session-env-popover]').getByRole('button', { name: '完成' }).click();

  // 3. Tools (ToolWorkspace) launch
  await page.getByRole('button', { name: '工具' }).click();
  await expect(page.locator('[data-tools-actions]')).toBeVisible();
  const actions = page.locator('[data-tools-actions]');
  await expect(actions.locator('[data-session-env-trigger]')).toHaveCount(0);
  await actions.getByRole('button', { name: '更多配置操作' }).click();
  await page.getByRole('menuitem', { name: '环境变量', exact: true }).click();
  await pickTwoGroupsAndInline();

  // The override remains accessible after narrowing the window. Escape discards the draft.
  await page.setViewportSize({ width: 720, height: 700 });
  await actions.getByRole('button', { name: '更多配置操作' }).click();
  await page.getByRole('menuitem', { name: /环境变量/ }).click();
  const narrowEditor = page.locator('[data-session-env-popover]');
  const firstGroup = narrowEditor.locator('[data-env-pick-group="env-1"]');
  await expect(firstGroup).toHaveAttribute('aria-selected', 'true');
  await firstGroup.click();
  await page.keyboard.press('Escape');
  await expect(narrowEditor).toHaveCount(0);
  await expect(actions.getByRole('button', { name: '更多配置操作' })).toBeFocused();
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.locator('[data-tools-actions]').getByRole('button', { name: '启动', exact: true }).click();
  await expect(page.getByText(/OPENAI_API_KEY/)).toBeVisible();

  const recorded = await page.evaluate(() =>
    (window as unknown as { __envCalls: Array<{ command: string; args: Record<string, unknown> }> }).__envCalls,
  );
  const expectedEnv = {
    groupIds: ['env-1', 'env-2'],
    inlineOverrides: [{ key: 'TEMP_TOKEN', value: 'inline-secret-123', secret: true }],
  };

  const launchCalls = recorded.filter((c) => c.command === 'launch_cli');
  expect(launchCalls.length).toBeGreaterThanOrEqual(2);
  expect((launchCalls[0].args.request as Record<string, unknown>).environment).toEqual(expectedEnv);
  expect((launchCalls.at(-1)!.args.request as Record<string, unknown>).environment).toEqual(expectedEnv);

  const resumeCall = recorded.find((c) => c.command === 'resume_history_session');
  expect(resumeCall?.args.environment).toEqual(expectedEnv);
  expect(errors).toEqual([]);
});

test('Launch menu overrides never follow another record or CLI, including a direct list action', async ({ page }) => {
  await installEnvHarness(page, { multiple: true });
  await page.goto('/');
  await page.getByRole('button', { name: '记录', exact: true }).click();
  const more = page.locator('[data-reader-more]');
  const editor = page.locator('[data-session-env-popover]');
  const group = editor.locator('[data-env-pick-group="env-1"]');
  const done = editor.getByRole('button', { name: '完成' });
  async function editRecord() {
    await more.locator('summary').first().click();
    await more.getByRole('button', { name: /环境变量/ }).click();
  }
  await expect(page.getByRole('button', { name: /继续对话/ })).toBeEnabled();
  await editRecord();
  await group.click();
  await done.click();
  await page.locator('[data-session-id="hist-local-2"]').hover();
  await page.locator('[data-row-resume="hist-local-2"]').click();
  const resumes = () => page.evaluate(() =>
    (window as unknown as { __envCalls: Array<{ command: string; args: Record<string, unknown> }> }).__envCalls
      .filter(call => call.command === 'resume_history_session').map(call => call.args),
  );
  await expect.poll(resumes).toEqual([{ id: 'hist-local-2', mode: 'normal' }]);
  await page.locator('[data-session-id="hist-local-2"]').click();
  await editRecord();
  await expect(group).toHaveAttribute('aria-selected', 'false');
  await editor.getByRole('button', { name: '取消' }).click();

  await page.getByRole('button', { name: '工具' }).click();
  async function editLaunch() {
    await page.getByRole('button', { name: '更多配置操作' }).click();
    await page.getByRole('menuitem', { name: /环境变量/ }).click();
  }
  await editLaunch();
  await editor.getByRole('button', { name: '添加临时变量' }).click();
  await editor.getByLabel('VALUE').fill('test');
  await expect(done).toBeDisabled();
  await editor.getByLabel('KEY').fill('TEST_FLAG');
  await done.click();
  await page.locator('[data-tool-list] [data-tool-id="another"]').click();
  await expect(page.locator('[data-tool-list] [data-tool-id="another"]')).toHaveAttribute('aria-current', 'true');
  await editLaunch();
  await expect(group).toHaveAttribute('aria-selected', 'false');
  await expect(editor.locator('[data-inline-env-row]')).toHaveCount(0);
  await editor.getByRole('button', { name: '取消' }).click();
});

test('Clearing default groups for a resume sends an explicit opt-out', async ({ page }) => {
  await installEnvHarness(page);
  await page.goto('/');
  await page.getByRole('button', { name: '记录', exact: true }).click();
  await expect(page.getByRole('button', { name: /继续对话/ })).toBeEnabled();
  await page.evaluate(async () => {
    const app = window as unknown as { __TAURI_INTERNALS__: { invoke: (command: string, args: object) => Promise<unknown> } };
    await app.__TAURI_INTERNALS__.invoke('set_env_group_auto_attach', { id: 'env-1', autoAttach: true });
  });
  const more = page.locator('[data-reader-more]');
  await more.locator('summary').first().click();
  await more.getByRole('button', { name: /环境变量/ }).click();
  const editor = page.locator('[data-session-env-popover]');
  await expect(editor.locator('[data-env-pick-group="env-1"]')).toHaveAttribute('aria-selected', 'true');
  await editor.getByRole('button', { name: '清空' }).click();
  await editor.getByRole('button', { name: '完成' }).click();
  await page.getByRole('button', { name: /继续对话/ }).click();
  await expect.poll(() => page.evaluate(() =>
    (window as unknown as { __envCalls: Array<{ command: string; args: Record<string, unknown> }> }).__envCalls
      .find(call => call.command === 'resume_history_session')?.args.environment,
  )).toEqual({ groupIds: [], inlineOverrides: [] });
});

test('SessionEnvPicker wires Home (HomeComposer, WorkspaceBrowser, ProjectLauncher, ManagedTools) and WorkbenchLauncher custom agent', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await installEnvHarness(page);

  await page.goto('/');
  await page.getByRole('button', { name: '首页' }).click();
  const homeComposer = page.locator('[data-home-composer]');
  await expect(homeComposer).toBeVisible();

  // Pick env in HomeComposer -> More opens WorkbenchLauncher carrying the selected env.
  await homeComposer.locator('[data-session-env-trigger]').click();
  const pop1 = page.locator('[data-session-env-popover]');
  await pop1.locator('[data-env-pick-group="env-1"]').click();
  await pop1.getByRole('button', { name: '完成' }).click();
  await expect(homeComposer.locator('[data-session-env-trigger]')).toHaveAttribute('data-active', 'true');

  // Open WorkbenchLauncher via "More" and verify selected env carries over into launch_cli.
  await homeComposer.getByRole('button', { name: '更多' }).click();
  const launcherSubmit = page.locator('[data-launcher-submit]');
  await expect(launcherSubmit).toBeVisible();
  await expect(page.locator('[data-session-env-trigger][data-active="true"]')).toBeVisible();
  await launcherSubmit.click();
  await expect(page.locator('[data-workbench-notice]')).toContainText('OPENAI_API_KEY');

  // Return to Home and test WorkspaceBrowser launch_workspace_cli with env selected.
  await page.getByRole('button', { name: '首页' }).click();
  const wsSection = page.locator('[data-business-workspaces]');
  await expect(wsSection).toBeVisible();
  await wsSection.locator('[data-session-env-trigger]').click();
  const pop2 = page.locator('[data-session-env-popover]');
  await pop2.locator('[data-env-pick-group="env-2"]').click();
  await pop2.getByRole('button', { name: '完成' }).click();
  await wsSection.locator('[data-repository-id="repo-a"] [data-row-primary]').click();

  const recorded = await page.evaluate(() =>
    (window as unknown as { __envCalls: Array<{ command: string; args: Record<string, unknown> }> }).__envCalls,
  );
  const launcherLaunch = recorded.find((c) => c.command === 'launch_cli');
  expect((launcherLaunch?.args.request as Record<string, unknown>)?.environment).toEqual({
    groupIds: ['env-1'],
    inlineOverrides: [],
  });
  const wsLaunch = recorded.find((c) => c.command === 'launch_workspace_cli');
  expect((wsLaunch?.args.request as Record<string, unknown>)?.environment).toEqual({
    groupIds: ['env-2'],
    inlineOverrides: [],
  });
  expect(errors).toEqual([]);
});

test('Environment group default-attach toggles cleanly in Library and auto-attaches in SessionEnvPicker with per-launch override', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await installEnvHarness(page);

  await page.goto('/');
  await page.getByRole('button', { name: '资料库' }).click();
  await page.getByRole('tab', { name: '环境变量', exact: true }).click();

  const panel = page.locator('[data-env-library]');
  const row1 = panel.locator('[data-env-group-id="env-1"]');
  await expect(row1).toBeVisible();

  // Toggle env-1 as default-attached directly from the row action.
  await row1.locator('[data-env-auto-attach-toggle="env-1"]').click();
  await expect(row1.locator('[data-env-default-badge]')).toBeVisible();

  // Switch to the "默认添加" filter tab and verify only env-1 appears.
  await panel.getByRole('tab', { name: /默认添加/ }).click();
  await expect(panel.locator('[data-env-group-id="env-1"]')).toBeVisible();
  await expect(panel.locator('[data-env-group-id="env-2"]')).toHaveCount(0);

  // Navigate to Home -> HomeComposer's SessionEnvPicker automatically pre-selects env-1!
  await page.getByRole('button', { name: '首页' }).click();
  const homeComposer = page.locator('[data-home-composer]');
  await expect(homeComposer.locator('[data-session-env-trigger]')).toHaveAttribute('data-active', 'true');

  // Open WorkbenchLauncher via "More" and verify env-1 is forwarded to launch_cli automatically.
  await homeComposer.getByRole('button', { name: '更多' }).click();
  await expect(page.locator('[data-launcher-submit]')).toBeVisible();
  await page.locator('[data-launcher-submit]').click();

  const recordedAfterDefault = await page.evaluate(() =>
    (window as unknown as { __envCalls: Array<{ command: string; args: Record<string, unknown> }> }).__envCalls,
  );
  const autoLaunch = recordedAfterDefault.filter((c) => c.command === 'launch_cli').at(-1);
  expect((autoLaunch?.args.request as Record<string, unknown>)?.environment).toEqual({
    groupIds: ['env-1'],
    inlineOverrides: [],
  });

  // Back to Home: user explicitly clears env selection for one launch -> sends explicit empty selection.
  await page.getByRole('button', { name: '首页' }).click();
  await homeComposer.locator('[data-session-env-trigger]').click();
  const popover = page.locator('[data-session-env-popover]');
  await expect(popover).toBeVisible();
  await popover.getByRole('button', { name: '清空' }).click();
  await expect(popover.getByRole('button', { name: '恢复默认' })).toBeVisible();
  await popover.getByRole('button', { name: '完成' }).click();
  await expect(homeComposer.locator('[data-session-env-trigger]')).not.toHaveAttribute('data-active', 'true');
  expect(errors).toEqual([]);
});
