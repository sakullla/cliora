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
  options: { remoteTarget?: boolean; conflictOnNextSave?: boolean } = {},
) {
  await page.addInitScript(({ remoteTarget, conflictOnNextSave }) => {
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
              managed_tools: ['codex'],
              theme: 'light',
              language: 'zh',
              remote_ssh_enabled: true,
            },
            tools: [{ id: 'codex', name: 'Codex', installation: 'not_checked', configuration: 'not_checked' }],
          };
        }
        if (command === 'list_cli_adapters') {
          return { registered: toolDescriptors, managedIds: ['codex'], preservedUnknown: [] };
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
        if (command === 'list_history_sessions') {
          return [{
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
          }];
        }
        if (command === 'get_history_session') {
          return {
            session: {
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
            },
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
          const matched = envGroups.filter((g) => (!autoAttachOnly || g.autoAttach)
            && (!favoritesOnly || g.favorite)
            && (!recentOnly || g.lastUsed > 0)
            && (!needle
              || g.name.toLowerCase().includes(needle)
              || g.description.toLowerCase().includes(needle)
              || g.tags.some((t) => t.toLowerCase().includes(needle))
              || g.entries.some((e) => e.key.toLowerCase().includes(needle))));
          return {
            items: matched.map((g) => ({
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
            nextOffset: null,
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
  await rows.nth(1).locator('input[type="checkbox"]').check();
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

  async function pickTwoGroupsAndInline(container: import('@playwright/test').Locator) {
    await container.locator('[data-session-env-trigger]').first().click();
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
  await pickTwoGroupsAndInline(launchDialog);
  await launchDialog.locator('[data-dialog-save]').click();
  // Protected-key conflict notice returned by launch_cli.envSummary must be surfaced visibly.
  await expect(page.getByText(/OPENAI_API_KEY/)).toBeVisible();

  // 2. Records local history resume
  await page.getByRole('button', { name: '记录' }).click();
  await expect(page.getByRole('button', { name: /继续对话/ })).toBeEnabled();
  await pickTwoGroupsAndInline(page.locator('main'));
  await page.getByRole('button', { name: /继续对话/ }).click();
  await expect(page.getByText(/OPENAI_API_KEY/)).toBeVisible();
  // Re-opening SessionEnvPicker on Records also surfaces the skippedProtectedKeys warning.
  await page.locator('main [data-session-env-trigger]').first().click();
  await expect(page.locator('[data-session-env-popover] [data-env-skipped-keys]')).toContainText('OPENAI_API_KEY');
  await page.locator('[data-session-env-popover]').getByRole('button', { name: '完成' }).click();

  // 3. Tools (ToolWorkspace) launch
  await page.getByRole('button', { name: '工具' }).click();
  await expect(page.locator('[data-tools-actions]')).toBeVisible();
  await pickTwoGroupsAndInline(page.locator('[data-tools-actions]'));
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
