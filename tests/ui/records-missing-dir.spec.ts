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

  // Native session ID is always visible and copyable even when original directory is missing.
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
