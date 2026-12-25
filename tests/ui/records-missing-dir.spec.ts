import { expect, test } from './sharedPage';

test('missing original directory keeps native session ID copyable, supports pick-directory override, and preserves ID on CLI failure', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.addInitScript(() => {
    const clipboard: string[] = [];
    const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
    const session = {
      id: 'missing-dir-1',
      toolId: 'codex',
      nativeId: '019a1234-5678-7abc-def0-1234567890ab',
      title: 'Deleted workspace session',
      cwd: '/tmp/deleted-workspace',
      model: 'gpt-5',
      projectId: null as string | null,
      startedAt: 1790668800000,
      updatedAt: 1790668805000,
      favorite: false,
      partial: false,
      stale: false,
      messageCount: 1,
      usageCount: 0,
    };
    let shouldFailResume = true;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (value: string) => { clipboard.push(value); } },
    });
    Object.assign(window, {
      isTauri: true,
      __missingDirProbe: { clipboard, calls, setShouldFail: (v: boolean) => { shouldFailResume = v; } },
      __TAURI_INTERNALS__: {
        invoke: async (command: string, args: Record<string, any> = {}) => {
          calls.push({ command, args });
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
          if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', launchForm: 'cli', yoloAvailable: true, history: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
          if (command === 'get_launch_settings') return { selected: 'external', cliMode: 'normal', interaction: 'terminal' };
          if (command === 'list_projects' || command === 'list_history_prices') return [];
          if (command === 'list_history_scans') return [{ toolId: 'codex', scannedAt: Date.now(), sourceCount: 1, failedCount: 0, incomplete: false, detail: '' }];
          if (command === 'list_history_sessions') return [{ ...session }];
          if (command === 'get_history_session') {
            return {
              session: { ...session },
              messages: [{ id: 'm1', role: 'user', text: 'Continue after directory removal', timestamp: 1790668802000 }],
              usage: [],
              resumeReason: '原项目目录不存在，请先关联有效目录',
              originalCwdMissing: true,
              effectiveCwd: null,
            };
          }
          if (command === 'plugin:dialog|open') return '/tmp/picked-recovery-dir';
          if (command === 'copy_history_resume_command') {
            if (!args.directoryOverride) throw new Error('原项目目录不存在，请先关联有效目录');
            return `codex resume ${session.nativeId}`;
          }
          if (command === 'resume_history_session') {
            if (shouldFailResume) throw new Error('CLI 拒绝在非原工作目录恢复该会话');
            return { status: 'terminal_requested', mode: args.mode };
          }
          if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
          return null;
        },
      },
    });
  });

  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录' }).click();

  // The native session ID stays readable and copyable, in More, when the original directory is missing.
  await page.locator('[data-reader-more] > summary').click();
  const idButton = page.locator('[data-native-id-copy]');
  await expect(idButton).toBeVisible();
  await expect(idButton).toContainText('019a1234-5678-7abc-def0-1234567890ab');
  await idButton.click();
  await expect.poll(() => page.evaluate(() => (window as any).__missingDirProbe.clipboard)).toEqual(['019a1234-5678-7abc-def0-1234567890ab']);

  // Missing-directory recovery panel exposes both pick-directory and recreate-directory entry points.
  const panel = page.locator('[data-missing-dir-recovery]');
  await expect(panel).toBeVisible();
  await expect(page.locator('[data-missing-dir-pick]')).toBeVisible();
  await expect(page.locator('[data-missing-dir-recreate]')).toBeVisible();

  // Pick directory & resume: CLI rejects cross-directory resume -> clear error surfaced and copy ID remains usable.
  await page.locator('[data-missing-dir-pick]').click();
  await expect(page.locator('[data-missing-dir-error]')).toContainText('CLI 拒绝在非原工作目录恢复该会话');
  await expect(page.locator('[data-missing-dir-error]')).toContainText('019a1234-5678-7abc-def0-1234567890ab');
  await page.locator('[data-missing-dir-copy-id]').click();
  await expect.poll(() => page.evaluate(() => (window as any).__missingDirProbe.clipboard.length)).toBe(2);

  // Check directoryOverride was forwarded to both resume_history_session and copy_history_resume_command.
  const resumeCalls = await page.evaluate(() =>
    (window as any).__missingDirProbe.calls
      .filter((c: any) => c.command === 'resume_history_session' || c.command === 'copy_history_resume_command')
      .map((c: any) => ({ command: c.command, directoryOverride: c.args.directoryOverride })),
  );
  expect(resumeCalls).toContainEqual({ command: 'resume_history_session', directoryOverride: '/tmp/picked-recovery-dir' });
  expect(resumeCalls).toContainEqual({ command: 'copy_history_resume_command', directoryOverride: '/tmp/picked-recovery-dir' });

  // No page errors or horizontal overflow.
  expect(pageErrors).toEqual([]);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  expect(overflow).toBe(false);
});

test('recreating missing original directory refreshes detail and resumes cleanly', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.addInitScript(() => {
    let recreated = false;
    const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
    const session = {
      id: 'missing-dir-2',
      toolId: 'codex',
      nativeId: 'native-recreate-42',
      title: 'Recreate directory session',
      cwd: '/tmp/recreate-workspace',
      model: 'gpt-5',
      projectId: null,
      startedAt: 1790668800000,
      updatedAt: 1790668805000,
      favorite: false,
      partial: false,
      stale: false,
      messageCount: 1,
      usageCount: 0,
    };
    Object.assign(window, {
      isTauri: true,
      __recreateProbe: { calls },
      __TAURI_INTERNALS__: {
        invoke: async (command: string, args: Record<string, any> = {}) => {
          calls.push({ command, args });
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
          if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', launchForm: 'cli', yoloAvailable: true, history: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
          if (command === 'get_launch_settings') return { selected: 'external', cliMode: 'normal', interaction: 'terminal' };
          if (command === 'list_projects' || command === 'list_history_prices') return [];
          if (command === 'list_history_scans') return [{ toolId: 'codex', scannedAt: Date.now(), sourceCount: 1, failedCount: 0, incomplete: false, detail: '' }];
          if (command === 'list_history_sessions') return [{ ...session }];
          if (command === 'get_history_session') {
            return {
              session: { ...session },
              messages: [{ id: 'm1', role: 'user', text: 'Recreate me', timestamp: 1790668802000 }],
              usage: [],
              resumeReason: recreated ? null : '原项目目录不存在，请先关联有效目录',
              originalCwdMissing: !recreated,
              effectiveCwd: recreated ? session.cwd : null,
            };
          }
          if (command === 'set_history_project' && args.recreateMissingDir) {
            recreated = true;
            return null;
          }
          if (command === 'copy_history_resume_command') return `codex resume ${session.nativeId}`;
          if (command === 'resume_history_session') return { status: 'terminal_requested', mode: args.mode };
          if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
          return null;
        },
      },
    });
  });

  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录' }).click();

  await expect(page.locator('[data-missing-dir-recreate]')).toBeVisible();
  await page.locator('[data-missing-dir-recreate]').click();

  // After recreation, missing-dir recovery panel disappears and resume command succeeded.
  await expect(page.locator('[data-missing-dir-recovery]')).toBeHidden();
  const recorded = await page.evaluate(() =>
    (window as any).__recreateProbe.calls
      .filter((c: any) => c.command === 'set_history_project' || c.command === 'resume_history_session')
      .map((c: any) => ({ command: c.command, args: c.args })),
  );
  expect(recorded).toContainEqual({
    command: 'set_history_project',
    args: { id: 'missing-dir-2', projectId: null, recreateMissingDir: true },
  });
  expect(recorded).toContainEqual({
    command: 'resume_history_session',
    args: { id: 'missing-dir-2', mode: 'normal' },
  });
  expect(pageErrors).toEqual([]);
});

test('linked valid project uses effectiveCwd for ACP conversation resume when original cwd is missing', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.addInitScript(() => {
    const launches: any[] = [];
    const session = {
      id: 'linked-effective-1',
      toolId: 'codex',
      nativeId: 'acp-native-77',
      title: 'Linked project fallback',
      cwd: '/tmp/deleted-original',
      model: 'gpt-5',
      projectId: 'proj-valid',
      startedAt: 1790668800000,
      updatedAt: 1790668805000,
      favorite: false,
      partial: false,
      stale: false,
      messageCount: 1,
      usageCount: 0,
    };
    Object.assign(window, {
      isTauri: true,
      __acpEffectiveProbe: { launches },
      __TAURI_INTERNALS__: {
        invoke: async (command: string, args: Record<string, any> = {}) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
          if (command === 'list_cli_adapters') {
            return {
              registered: [{
                id: 'codex',
                name: 'Codex',
                launchForm: 'cli',
                yoloAvailable: true,
                history: { state: 'available', reason: '' },
                acp: { state: 'ready', entry: { capabilities: { resume: true }, yolo: { available: true, reason: '' } } },
              }],
              managedIds: ['codex'],
              preservedUnknown: [],
            };
          }
          if (command === 'get_launch_settings') return { selected: 'workbench', cliMode: 'normal', interaction: 'acp' };
          if (command === 'list_projects') return [{ id: 'proj-valid', name: 'ValidProject', path: '/tmp/valid-linked-project', available: true, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {} }];
          if (command === 'list_history_prices') return [];
          if (command === 'list_history_scans') return [{ toolId: 'codex', scannedAt: Date.now(), sourceCount: 1, failedCount: 0, incomplete: false, detail: '' }];
          if (command === 'list_history_sessions') return [{ ...session }];
          if (command === 'get_history_session') {
            return {
              session: { ...session },
              messages: [{ id: 'm1', role: 'user', text: 'Resume via linked project', timestamp: 1790668802000 }],
              usage: [],
              resumeReason: null,
              originalCwdMissing: true,
              effectiveCwd: '/tmp/valid-linked-project',
            };
          }
          if (command === 'copy_history_resume_command') return `codex resume ${session.nativeId}`;
          if (command === 'launch_cli') {
            launches.push(args.request);
            return { status: 'acp_started', sessionId: 'acp-sess-1', interaction: 'acp' };
          }
          if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
          return null;
        },
      },
    });
  });

  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录' }).click();

  const resumeBtn = page.locator('[data-resume-interaction="acp"]');
  await expect(resumeBtn).toBeVisible();
  await resumeBtn.click();

  await expect.poll(() => page.evaluate(() => (window as any).__acpEffectiveProbe.launches)).toEqual([
    expect.objectContaining({
      toolId: 'codex',
      directory: '/tmp/valid-linked-project',
      interaction: 'acp',
      resumeNativeId: 'acp-native-77',
    }),
  ]);
  expect(pageErrors).toEqual([]);
});

test('workbench retry preserves picked directoryOverride after a failed terminal resume', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.addInitScript(() => {
    const resumeCalls: Array<Record<string, unknown>> = [];
    const session = {
      id: 'retry-override-1',
      toolId: 'codex',
      nativeId: 'native-retry-override-1',
      title: 'Workbench retry override session',
      cwd: '/tmp/deleted-retry-workspace',
      model: 'gpt-5',
      projectId: null,
      startedAt: 1790668800000,
      updatedAt: 1790668805000,
      favorite: false,
      partial: false,
      stale: false,
      messageCount: 1,
      usageCount: 0,
    };
    Object.assign(window, {
      isTauri: true,
      __retryOverrideProbe: { resumeCalls },
      __TAURI_INTERNALS__: {
        invoke: async (command: string, args: Record<string, any> = {}) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
          if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', launchForm: 'cli', yoloAvailable: true, history: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
          if (command === 'get_launch_settings') return { selected: 'workbench', cliMode: 'normal', interaction: 'terminal' };
          if (command === 'list_projects' || command === 'list_history_prices' || command === 'list_workbench_sessions' || command === 'list_acp_sessions') return [];
          if (command === 'list_history_scans') return [{ toolId: 'codex', scannedAt: Date.now(), sourceCount: 1, failedCount: 0, incomplete: false, detail: '' }];
          if (command === 'list_history_sessions') return [{ ...session }];
          if (command === 'get_history_session') {
            return {
              session: { ...session },
              messages: [{ id: 'm1', role: 'user', text: 'Retry with override dir', timestamp: 1790668802000 }],
              usage: [],
              resumeReason: '原项目目录不存在，请先关联有效目录',
              originalCwdMissing: true,
              effectiveCwd: null,
            };
          }
          if (command === 'plugin:dialog|open') return '/tmp/retry-override-dir';
          if (command === 'copy_history_resume_command') {
            if (!args.directoryOverride) throw new Error('原项目目录不存在，请先关联有效目录');
            return `codex resume ${session.nativeId}`;
          }
          if (command === 'resume_history_session') {
            resumeCalls.push(args);
            if (resumeCalls.length <= 2) throw new Error('工作台恢复暂时失败');
            return { status: 'terminal_requested', mode: args.mode };
          }
          if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
          return null;
        },
      },
    });
  });

  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录' }).click();

  // Step 1: pick override directory (sets activeDirectoryOverride and populates readyCommand).
  await page.locator('[data-missing-dir-pick]').click();
  await expect(page.locator('[data-missing-dir-error]')).toBeVisible();

  // Step 2: trigger primary workbench resume button -> fails in workbench and opens workbench failure banner.
  const primaryResume = page.locator('[data-resume-interaction="terminal"]');
  await expect(primaryResume).toBeVisible();
  await primaryResume.click();

  // Step 3: click Retry in SessionWorkbench banner -> must preserve directoryOverride!
  const retryButton = page.getByRole('alert').getByRole('button', { name: '重试', exact: true });
  await expect(retryButton).toBeVisible();
  await retryButton.click();

  await expect.poll(() => page.evaluate(() => (window as any).__retryOverrideProbe.resumeCalls)).toEqual([
    { id: 'retry-override-1', mode: 'normal', directoryOverride: '/tmp/retry-override-dir' },
    { id: 'retry-override-1', mode: 'normal', directoryOverride: '/tmp/retry-override-dir' },
    { id: 'retry-override-1', mode: 'normal', directoryOverride: '/tmp/retry-override-dir' },
  ]);
  expect(pageErrors).toEqual([]);
});

test('inline recovery error remains visible if resume fails after recreating the original directory', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.addInitScript(() => {
    let recreated = false;
    const clipboard: string[] = [];
    const session = {
      id: 'recreate-then-fail-1',
      toolId: 'codex',
      nativeId: 'native-keep-error-99',
      title: 'Recreate ok then resume fails',
      cwd: '/tmp/recreate-then-fail',
      model: 'gpt-5',
      projectId: null,
      startedAt: 1790668800000,
      updatedAt: 1790668805000,
      favorite: false,
      partial: false,
      stale: false,
      messageCount: 1,
      usageCount: 0,
    };
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (value: string) => { clipboard.push(value); } },
    });
    Object.assign(window, {
      isTauri: true,
      __recreateFailProbe: { clipboard },
      __TAURI_INTERNALS__: {
        invoke: async (command: string, args: Record<string, any> = {}) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
          if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', launchForm: 'cli', yoloAvailable: true, history: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
          if (command === 'get_launch_settings') return { selected: 'external', cliMode: 'normal', interaction: 'terminal' };
          if (command === 'list_projects' || command === 'list_history_prices') return [];
          if (command === 'list_history_scans') return [{ toolId: 'codex', scannedAt: Date.now(), sourceCount: 1, failedCount: 0, incomplete: false, detail: '' }];
          if (command === 'list_history_sessions') return [{ ...session }];
          if (command === 'get_history_session') {
            return {
              session: { ...session },
              messages: [{ id: 'm1', role: 'user', text: 'Recreate then fail resume', timestamp: 1790668802000 }],
              usage: [],
              resumeReason: recreated ? null : '原项目目录不存在，请先关联有效目录',
              originalCwdMissing: !recreated,
              effectiveCwd: recreated ? session.cwd : null,
            };
          }
          if (command === 'set_history_project' && args.recreateMissingDir) {
            recreated = true;
            return null;
          }
          if (command === 'copy_history_resume_command') return `codex resume ${session.nativeId}`;
          if (command === 'resume_history_session') throw new Error('终端启动失败：找不到 CLI 二进制');
          if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
          return null;
        },
      },
    });
  });

  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录' }).click();

  await page.locator('[data-missing-dir-recreate]').click();
  // Missing-dir panel unmounts because originalCwdMissing is now false,
  // yet inline recovery error stays visible with the exact reason and native session ID.
  await expect(page.locator('[data-missing-dir-recovery]')).toBeHidden();
  await expect(page.locator('[data-missing-dir-error]')).toBeVisible();
  await expect(page.locator('[data-missing-dir-error]')).toContainText('终端启动失败：找不到 CLI 二进制');
  await expect(page.locator('[data-missing-dir-error]')).toContainText('native-keep-error-99');

  // The native session ID stays copyable, in More.
  await page.locator('[data-reader-more] > summary').click();
  await page.locator('[data-native-id-copy]').click();
  await expect.poll(() => page.evaluate(() => (window as any).__recreateFailProbe.clipboard)).toEqual(['native-keep-error-99']);
  expect(pageErrors).toEqual([]);
});

test('ACP missing-directory recovery strips stale projectId when choosing a replacement directory', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.addInitScript(() => {
    const launchRequests: Array<Record<string, unknown>> = [];
    const session = {
      id: 'acp-stale-proj-1',
      toolId: 'codex',
      nativeId: 'thread-acp-stale-42',
      title: 'ACP session with deleted project dir',
      cwd: '/tmp/deleted-project-dir',
      model: 'gpt-5',
      projectId: 'proj-deleted-1',
      startedAt: 1790668800000,
      updatedAt: 1790668805000,
      favorite: false,
      partial: false,
      stale: false,
      messageCount: 1,
      usageCount: 0,
    };
    Object.assign(window, {
      isTauri: true,
      __acpRecoveryProbe: { launchRequests },
      __TAURI_INTERNALS__: {
        invoke: async (command: string, args: Record<string, any> = {}) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
          if (command === 'list_cli_adapters') {
            return {
              registered: [{
                id: 'codex',
                name: 'Codex',
                launchForm: 'cli',
                yoloAvailable: true,
                history: { state: 'available', reason: '' },
                acp: { state: 'ready', entry: { capabilities: { resume: true }, yolo: { available: true, reason: '' } } },
              }],
              managedIds: ['codex'],
              preservedUnknown: [],
            };
          }
          if (command === 'get_launch_settings') return { selected: 'workbench', cliMode: 'normal', interaction: 'acp' };
          if (command === 'list_projects') return [{ id: 'proj-deleted-1', name: 'Deleted Project', path: '/tmp/deleted-project-dir' }];
          if (command === 'list_history_prices') return [];
          if (command === 'list_history_scans') return [{ toolId: 'codex', scannedAt: Date.now(), sourceCount: 1, failedCount: 0, incomplete: false, detail: '' }];
          if (command === 'list_history_sessions') return [{ ...session }];
          if (command === 'get_history_session') {
            return {
              session: { ...session },
              messages: [{ id: 'm1', role: 'user', text: 'Resume ACP after project deleted', timestamp: 1790668802000 }],
              usage: [],
              resumeReason: '原项目目录不存在，请先关联有效目录',
              originalCwdMissing: true,
              effectiveCwd: null,
            };
          }
          if (command === 'plugin:dialog|open') return '/tmp/replacement-acp-dir';
          if (command === 'copy_history_resume_command') return `codex resume ${session.nativeId}`;
          if (command === 'launch_cli') {
            launchRequests.push(args.request ?? args);
            return { status: 'acp_started', sessionId: 'acp-sess-1', interaction: 'acp', mode: 'normal' };
          }
          if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
          return null;
        },
      },
    });
  });

  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录' }).click();

  await page.locator('[data-missing-dir-pick]').click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpRecoveryProbe.launchRequests.length)).toBe(1);
  const sent = await page.evaluate(() => (window as any).__acpRecoveryProbe.launchRequests[0]);
  expect(sent.directory).toBe('/tmp/replacement-acp-dir');
  expect(sent.projectId).toBeNull();
  expect(sent.interaction).toBe('acp');
  expect(sent.resumeNativeId).toBe('thread-acp-stale-42');
  expect(pageErrors).toEqual([]);
});
