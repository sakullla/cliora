import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot } from './acpMock';
import { installDesktopFeatureStubs } from './fixtures';
import type { TeamDetail } from '../../src/types/team';

type StoragePerfWindow = Window & {
  __draftWrites: Array<{ key: string; at: number; len: number }>;
  __draftSetItemInstalled?: boolean;
};

function sampleTeam(): TeamDetail {
  return {
    team: {
      id: 'perf-team',
      name: '输入性能验证团队',
      goal: '验证指挥栏高速键入零回流、零无关重渲染与补全精准触发。',
      status: 'active',
      projectId: null,
      workspaceDir: 'C:/work',
      maxConcurrency: 2,
      maxAutoRounds: 6,
      maxGateRetries: 2,
      costBudgetUsd: null,
      autoWakeCount: 0,
      mailboxCount: 0,
      retryCount: 0,
      estimatedCostUsd: 0,
      pauseReason: null,
      config: { orchestrationMode: 'auto' },
      createdAt: 1,
      updatedAt: 1,
    },
    members: [
      {
        id: 'm0',
        teamId: 'perf-team',
        name: '规划',
        role: '规划',
        rolePrompt: '',
        isLead: true,
        toolId: 'codex',
        launchMode: 'acp',
        model: null,
        permissionProfile: 'workspace_safe',
        sessionId: 's-lead',
        worktreePath: null,
        sharedDirectory: true,
        status: 'idle',
        transportMode: 'mcp',
        autoWakeCount: 0,
        tokensUsed: 0,
        estimatedCostUsd: 0,
        lastActiveAt: null,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 'm1',
        teamId: 'perf-team',
        name: '后端',
        role: '实现',
        rolePrompt: '',
        isLead: false,
        toolId: 'codex',
        launchMode: 'acp',
        model: null,
        permissionProfile: 'workspace_safe',
        sessionId: 's-worker',
        worktreePath: 'C:/work/.wt/m1',
        sharedDirectory: false,
        status: 'busy',
        transportMode: 'mcp',
        autoWakeCount: 0,
        tokensUsed: 0,
        estimatedCostUsd: 0,
        lastActiveAt: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    tasks: [
      {
        id: 't1',
        teamId: 'perf-team',
        title: '优化输入框热路径',
        goal: '',
        status: 'in_progress',
        priority: 0,
        assignedMemberId: 'm1',
        claimedByMemberId: 'm1',
        dependsOn: [],
        ownedPaths: ['src/features/sessions/acp/AcpComposer.tsx'],
        acceptanceCriteria: [],
        verificationGate: null,
        upstreamSummary: '',
        resultSummary: '',
        lastGateDiagnostic: null,
        statusReason: null,
        autoRounds: 0,
        gateRetries: 0,
        maxRetries: 2,
        createdAt: 1,
        updatedAt: 1,
        startedAt: 1000,
        completedAt: null,
      },
    ],
    activeLeases: [],
    mailbox: [],
    metrics: {
      autoWakeCount: 0,
      mailboxCount: 0,
      retryCount: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
      totalTasks: 1,
      readyTasks: 0,
      blockedTasks: 0,
      activeTasks: 1,
      waitingHumanTasks: 0,
      completedTasks: 0,
      failedTasks: 0,
      activeLeases: 0,
    },
  };
}

test('AcpComposer rapid 100+ char & multiline typing uses CSS Grid mirror growth, avoids sync localStorage blocking writes, keeps timeline/toolbar DOM & scroll stable, and guards IME & / @ popovers', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.addInitScript(() => {
    const win = window as unknown as StoragePerfWindow;
    win.__draftWrites = [];
    if (!win.__draftSetItemInstalled) {
      win.__draftSetItemInstalled = true;
      const origSetItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function patchedSetItem(this: Storage, key: string, value: string) {
        if (this === window.localStorage && key === 'cliora:acp-drafts') {
          win.__draftWrites.push({ key, at: performance.now(), len: String(value).length });
        }
        return origSetItem.call(this, key, value);
      };
    }
  });

  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'perf-a1',
        directory: 'C:/work',
        info: { title: '长会话输入测试', updatedAt: null, usage: null },
        config: {
          currentModeId: 'code',
          modes: [
            { id: 'code', name: 'Code', description: null },
            { id: 'plan', name: 'Plan', description: null },
          ],
          options: [
            {
              id: 'model',
              name: 'Model',
              description: null,
              category: 'model',
              type: 'select',
              currentValue: 'gpt-5',
              options: [
                { value: 'gpt-5', name: 'GPT-5', description: null, group: null },
                { value: 'gpt-5-mini', name: 'GPT-5 Mini', description: null, group: null },
              ],
            },
          ],
        },
        commands: [
          { name: 'review', description: '审查改动', inputHint: '<scope>' },
          { name: 'compact', description: '压缩上下文', inputHint: null },
        ],
        timeline: Array.from({ length: 24 }, (_, idx) =>
          agentMessage(`msg-${idx}`, `第 ${idx + 1} 轮回复：验证输入热路径、零外围 DOM 突变与时间线底部滚动锚定稳定性。`),
        ),
      }),
      snapshot({
        id: 'perf-a2',
        directory: 'C:/work',
        info: { title: '切换目标会话', updatedAt: null, usage: null },
        timeline: [agentMessage('msg-other', '另一个会话')],
      }),
    ],
    files: ['src/app.tsx', 'src/cache.ts', 'src/composer.ts'],
  });
  await installDesktopFeatureStubs(page, { agentTeamsEnabled: true });
  await page.setViewportSize({ width: 1360, height: 860 });
  await openWorkbench(page);

  const input = page.locator('[data-acp-body="perf-a1"] [data-acp-input-wrap] textarea');
  const mirror = page.locator('[data-acp-body="perf-a1"] [data-acp-input-mirror]');
  const timelineLog = page.locator('[data-acp-body="perf-a1"] [role="log"]');
  const settingsToolbar = page.locator('[data-acp-body="perf-a1"] [data-acp-settings]');
  await expect(input).toBeVisible();
  await expect(mirror).toBeAttached();
  await expect(timelineLog).toBeVisible();
  await expect(settingsToolbar).toBeVisible();
  await expect(timelineLog).toContainText('第 24 轮回复');
  // Wait for both progressive timeline fill and lazy MarkdownView chunk hydration to settle
  // before measuring typing-induced DOM mutations.
  await expect(timelineLog.locator('[data-tone="chat"]')).toHaveCount(24);

  // Wait for progressive timeline fill & sticky bottom scroll to settle before measuring isolation.
  await expect.poll(async () => timelineLog.evaluate((node) => ({
    busy: node.getAttribute('aria-busy'),
    overflow: node.scrollHeight - node.clientHeight,
    distanceFromBottom: Math.max(0, node.scrollHeight - node.clientHeight - node.scrollTop),
  }))).toMatchObject({ busy: null });

  await page.evaluate(() => new Promise<void>((resolve) => {
    const body = document.querySelector('[data-acp-body="perf-a1"]');
    const log = body?.querySelector('[role="log"]');
    const settings = body?.querySelector('[data-acp-settings]');
    let quietFrames = 0;
    let dirty = false;
    const obs = new MutationObserver(() => { dirty = true; });
    if (log) obs.observe(log, { childList: true, subtree: true, attributes: true, characterData: true });
    if (settings) obs.observe(settings, { childList: true, subtree: true, attributes: true, characterData: true });
    const tick = () => {
      if (dirty) { dirty = false; quietFrames = 0; }
      else quietFrames += 1;
      if (quietFrames >= 6) { obs.disconnect(); resolve(); }
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }));

  const initialHeight = (await input.boundingBox())!.height;
  const scrollBefore = await timelineLog.evaluate((node) => ({
    scrollTop: node.scrollTop,
    scrollHeight: node.scrollHeight,
    clientHeight: node.clientHeight,
    distanceFromBottom: Math.max(0, node.scrollHeight - node.clientHeight - node.scrollTop),
  }));
  expect(scrollBefore.scrollHeight).toBeGreaterThan(scrollBefore.clientHeight + 80);
  expect(scrollBefore.distanceFromBottom).toBeLessThanOrEqual(4);

  // Reset write log and install MutationObservers on timeline, settings toolbar, and textarea inline style.
  await page.evaluate(() => {
    (window as unknown as StoragePerfWindow).__draftWrites.length = 0;
    const body = document.querySelector('[data-acp-body="perf-a1"]');
    const log = body?.querySelector('[role="log"]');
    const settings = body?.querySelector('[data-acp-settings]');
    const textarea = body?.querySelector<HTMLTextAreaElement>('[data-acp-input-wrap] textarea');
    const timelineMutations: string[] = [];
    const settingsMutations: string[] = [];
    const textareaStyleMutations: string[] = [];

    const timelineObs = new MutationObserver((records) => {
      for (const rec of records) {
        const target = rec.target instanceof Element ? `${rec.target.tagName}[${rec.attributeName ?? ''}]` : rec.type;
        timelineMutations.push(`${rec.type}@${target}`);
      }
    });
    const settingsObs = new MutationObserver((records) => {
      for (const rec of records) {
        const target = rec.target instanceof Element ? `${rec.target.tagName}[${rec.attributeName ?? ''}]` : rec.type;
        settingsMutations.push(`${rec.type}@${target}`);
      }
    });
    const styleObs = new MutationObserver((records) => {
      for (const rec of records) {
        textareaStyleMutations.push(`${rec.attributeName}=${(rec.target as HTMLElement).getAttribute('style') ?? ''}`);
      }
    });

    if (log) timelineObs.observe(log, { childList: true, subtree: true, attributes: true, characterData: true });
    if (settings) settingsObs.observe(settings, { childList: true, subtree: true, attributes: true, characterData: true });
    if (textarea) styleObs.observe(textarea, { attributes: true, attributeFilter: ['style'] });

    (window as unknown as {
      __composerPerf: {
        stop: () => { timeline: string[]; settings: string[]; textareaStyle: string[] };
      };
    }).__composerPerf = {
      stop: () => {
        timelineObs.disconnect();
        settingsObs.disconnect();
        styleObs.disconnect();
        return {
          timeline: timelineMutations,
          settings: settingsMutations,
          textareaStyle: textareaStyleMutations,
        };
      },
    };
  });

  await input.click();
  // Rapidly type 120+ plain-text characters plus 4 explicit newlines (no @ or / triggers).
  const burstLine = 'Continuous rapid typing verifies zero forced reflow and smooth input responsiveness in Cliora composer 0123456789';
  await input.pressSequentially(burstLine, { delay: 0 });
  for (let line = 1; line <= 4; line += 1) {
    await input.press('Shift+Enter');
    await input.pressSequentially(`Multiline paragraph ${line} keeping mirror synchronized`, { delay: 0 });
  }

  // Zero DOM mutations in timeline or settings toolbar, and zero inline style.height writes on textarea.
  const domMutations = await page.evaluate(() => (
    window as unknown as {
      __composerPerf: {
        stop: () => { timeline: string[]; settings: string[]; textareaStyle: string[] };
      };
    }
  ).__composerPerf.stop());
  expect(domMutations).toEqual({ timeline: [], settings: [], textareaStyle: [] });
  expect(await input.evaluate((el: HTMLTextAreaElement) => el.style.height)).toBe('');

  // Zero synchronous localStorage.setItem writes during the rapid typing burst (600ms idle debounce).
  const writesDuringBurst = await page.evaluate(() => (window as unknown as StoragePerfWindow).__draftWrites.length);
  expect(writesDuringBurst).toBe(0);

  // Zero phantom completion menus during plain text typing.
  await expect(page.locator('[data-acp-menu]')).toHaveCount(0);

  // Textarea height grew automatically through the CSS Grid mirror and did not collapse.
  const grownHeight = (await input.boundingBox())!.height;
  const mirrorHeight = (await mirror.boundingBox())!.height;
  expect(grownHeight).toBeGreaterThan(initialHeight + 24);
  expect(Math.abs(grownHeight - mirrorHeight)).toBeLessThanOrEqual(4);

  // Timeline stays cleanly anchored to bottom across multiline composer growth without scroll jumps.
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const scrollAfter = await timelineLog.evaluate((node) => ({
    scrollTop: node.scrollTop,
    scrollHeight: node.scrollHeight,
    clientHeight: node.clientHeight,
    distanceFromBottom: Math.max(0, node.scrollHeight - node.clientHeight - node.scrollTop),
  }));
  expect(scrollAfter.clientHeight).toBeLessThan(scrollBefore.clientHeight - 16);
  expect(scrollAfter.distanceFromBottom).toBeLessThanOrEqual(4);
  expect(Math.abs((scrollAfter.scrollTop + scrollAfter.clientHeight) - (scrollBefore.scrollTop + scrollBefore.clientHeight))).toBeLessThanOrEqual(4);

  // No horizontal overflow.
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);

  // Debounced/idle flush persists the full draft cleanly without blocking the typing burst.
  await expect.poll(async () => page.evaluate(() => {
    const raw = window.localStorage.getItem('cliora:acp-drafts');
    const parsed = raw ? (JSON.parse(raw) as Record<string, string>) : {};
    return {
      writes: (window as unknown as StoragePerfWindow).__draftWrites.length,
      draft: parsed['perf-a1'] ?? '',
    };
  })).toMatchObject({
    writes: 1,
  });
  const persistedAfterIdle = await page.evaluate(() => {
    const raw = window.localStorage.getItem('cliora:acp-drafts');
    const parsed = raw ? (JSON.parse(raw) as Record<string, string>) : {};
    return parsed['perf-a1'] ?? '';
  });
  expect(persistedAfterIdle).toContain(burstLine);
  expect(persistedAfterIdle).toContain('Multiline paragraph 4');

  // An unsaved edit flushes synchronously on `pagehide` with zero data loss.
  await input.pressSequentially(' + final unsaved suffix', { delay: 0 });
  const writesBeforeHide = await page.evaluate(() => (window as unknown as StoragePerfWindow).__draftWrites.length);
  await page.evaluate(() => { window.dispatchEvent(new Event('pagehide')); });
  const persistedAfterHide = await page.evaluate(() => {
    const raw = window.localStorage.getItem('cliora:acp-drafts');
    const parsed = raw ? (JSON.parse(raw) as Record<string, string>) : {};
    return {
      writes: (window as unknown as StoragePerfWindow).__draftWrites.length,
      draft: parsed['perf-a1'] ?? '',
    };
  });
  expect(persistedAfterHide.writes).toBeGreaterThan(writesBeforeHide);
  expect(persistedAfterHide.draft).toContain('+ final unsaved suffix');

  // Switch away and back: draft and grown height are preserved.
  await page.locator('[role="tab"][data-session-id="perf-a2"]').click();
  await expect(page.locator('[data-acp-body="perf-a2"] [data-acp-input-wrap] textarea')).toBeVisible();
  await page.locator('[role="tab"][data-session-id="perf-a1"]').click();
  await expect(input).toHaveValue(persistedAfterHide.draft);
  expect((await input.boundingBox())!.height).toBeGreaterThan(initialHeight + 24);
  expect(await input.evaluate((el: HTMLTextAreaElement) => el.style.height)).toBe('');

  // CDP Chinese IME composition (`Input.imeSetComposition`) never triggers phantom `@` or `/` popovers while composing.
  await input.click();
  await input.fill('');
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('Input.imeSetComposition', { text: '@cache', selectionStart: 6, selectionEnd: 6 });
    await expect(input).toHaveValue('@cache');
    await expect(page.locator('[data-acp-menu]')).toHaveCount(0);

    await cdp.send('Input.imeSetComposition', { text: '/rev', selectionStart: 4, selectionEnd: 4 });
    await expect(input).toHaveValue('/rev');
    await expect(page.locator('[data-acp-menu]')).toHaveCount(0);

    await cdp.send('Input.insertText', { text: '中文组合确认文本' });
    await expect(input).toHaveValue('中文组合确认文本');
    await expect(page.locator('[data-acp-menu]')).toHaveCount(0);
  } finally {
    await cdp.detach();
  }

  // Slash command menu opens at active caret and closes when moving caret out or typing plain text.
  await input.fill('/rev');
  await expect(page.locator('[data-acp-menu="commands"]')).toBeVisible();
  await expect(page.locator('[data-acp-command="review"]')).toBeVisible();
  await input.fill('plain text without slash');
  await expect(page.locator('[data-acp-menu]')).toHaveCount(0);

  // @ mention menu opens at active caret, closes when caret moves out of token, and never phantom-opens on plain text.
  await input.click();
  await input.fill('check ');
  await input.pressSequentially('@cache', { delay: 0 });
  await expect(page.locator('[data-acp-menu="files"]')).toBeVisible();
  await expect(page.locator('[data-acp-menu="files"]')).toContainText('src/cache.ts');
  // Move caret back into plain text ("check ") -> popover closes cleanly.
  for (let i = 0; i < 8; i += 1) await input.press('ArrowLeft');
  await expect(page.locator('[data-acp-menu]')).toHaveCount(0);
  // Plain text with email address never triggers @ popover.
  await input.fill('contact dev@example.com for details');
  await expect(page.locator('[data-acp-menu]')).toHaveCount(0);

  expect(pageErrors).toEqual([]);
});

test('TeamCommandBar rapid 100+ char & multiline typing grows via CSS Grid mirror without mutating main canvas and keeps @ popovers accurate', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await installAcpMock(page, {
    conversations: [
      snapshot({ id: 's-lead', directory: 'C:/work', info: { title: '规划', updatedAt: null, usage: null }, timeline: [agentMessage('m-l', 'Ready')] }),
      snapshot({ id: 's-worker', directory: 'C:/work/.wt/m1', info: { title: '后端', updatedAt: null, usage: null }, timeline: [agentMessage('m-w', 'Working')] }),
    ],
    files: ['src/search.ts', 'src/index.ts'],
  });
  await installDesktopFeatureStubs(page, {
    agentTeamsEnabled: true,
    teams: [sampleTeam()],
    workspaceFiles: ['src/search.ts', 'src/index.ts'],
    workspaceGitChanges: {
      'C:/work': { available: true, branch: 'main', truncated: false, files: [] },
      'C:/work/.wt/m1': {
        available: true,
        branch: 'team/m1',
        truncated: false,
        files: [{ path: 'src/search.ts', oldPath: null, status: 'modify', staged: false, unstaged: true, additions: 5, deletions: 1 }],
      },
    },
  });
  await page.setViewportSize({ width: 1360, height: 860 });
  await openWorkbench(page);

  await page.locator('[data-rail-team="perf-team"]').click();
  const cmdBar = page.locator('[data-team-command-bar]');
  const input = cmdBar.locator('[data-team-mailbox-input]');
  await expect(input).toBeVisible();
  await expect(page.locator('[data-team-overview]')).toBeVisible();
  await expect(page.locator('[data-team-member-card="m1"]')).toBeVisible();
  // Wait deterministically for initial on-demand directory changes to finish and settle before measuring typing isolation.
  await expect(page.locator('[data-team-member-changes="m1"]')).toContainText('+5');
  await page.evaluate(() => new Promise<void>((resolve) => {
    const canvas = document.querySelector('[data-team-overview]');
    let quietFrames = 0;
    let dirty = false;
    const obs = new MutationObserver(() => { dirty = true; });
    if (canvas) obs.observe(canvas, { childList: true, subtree: true, attributes: true, characterData: true });
    const tick = () => {
      if (dirty) { dirty = false; quietFrames = 0; }
      else quietFrames += 1;
      if (quietFrames >= 6) { obs.disconnect(); resolve(); }
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }));

  const initialHeight = (await input.boundingBox())!.height;

  // Observe the live roster & overview canvas to ensure 250+ keystrokes inside TeamCommandBar
  // never trigger per-keystroke re-renders or DOM jitter in the main canvas.
  await page.evaluate(() => {
    const overview = document.querySelector('[data-team-overview]');
    const rosterEl = document.querySelector('[data-team-roster]');
    const rosterLog: string[] = [];
    const structuralLog: string[] = [];
    const rosterObs = new MutationObserver((records) => {
      for (const rec of records) {
        const target = rec.target instanceof Element ? `${rec.target.tagName}[${rec.attributeName ?? ''}]:${rec.target.className}` : rec.type;
        rosterLog.push(`${rec.type}@${target}`);
      }
    });
    const overviewObs = new MutationObserver((records) => {
      for (const rec of records) {
        structuralLog.push(`${rec.type}@${rec.target.nodeName}`);
      }
    });
    if (rosterEl) rosterObs.observe(rosterEl, { childList: true, subtree: true, attributes: true, characterData: true });
    if (overview) overviewObs.observe(overview, { childList: true, subtree: true, characterData: true });
    (window as unknown as { __canvasPerf: { records: () => { roster: string[]; structural: string[] }; stop: () => void } }).__canvasPerf = {
      records: () => ({ roster: rosterLog, structural: structuralLog }),
      stop: () => { rosterObs.disconnect(); overviewObs.disconnect(); },
    };
  });

  await input.click();
  const text120 = 'Team command bar rapid typing verifies isolated local draft state and zero main canvas re-render overhead across 120+ chars';
  await input.pressSequentially(text120, { delay: 0 });
  for (let line = 1; line <= 3; line += 1) {
    await input.press('Shift+Enter');
    await input.pressSequentially(`Line ${line} stays smooth without layout thrashing`, { delay: 0 });
  }

  const canvasMutations = await page.evaluate(() => {
    const perf = (window as unknown as { __canvasPerf: { records: () => { roster: string[]; structural: string[] }; stop: () => void } }).__canvasPerf;
    const records = perf.records();
    perf.stop();
    return records;
  });
  expect(canvasMutations).toEqual({ roster: [], structural: [] });

  // Textarea auto-grew via CSS Grid mirror without collapsing.
  const grownHeight = (await input.boundingBox())!.height;
  expect(grownHeight).toBeGreaterThan(initialHeight + 20);
  await expect(cmdBar.locator('[data-team-mentions]')).toHaveCount(0);

  // Zero horizontal overflow at 1360px and 720px.
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  await page.setViewportSize({ width: 720, height: 760 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);

  // @ mention popover opens for members & workspace files at active caret and closes when moving caret out.
  await input.fill('请先看 ');
  await input.pressSequentially('@后', { delay: 0 });
  const mentions = cmdBar.locator('[data-team-mentions]');
  await expect(mentions).toBeVisible();
  await expect(mentions.getByRole('option', { name: /后端/ })).toBeVisible();

  // Moving caret out of @ token closes the popover cleanly.
  for (let i = 0; i < 4; i += 1) await input.press('ArrowLeft');
  await expect(mentions).toHaveCount(0);

  // File mention works via @src query.
  await input.fill('');
  await input.pressSequentially('@src', { delay: 0 });
  await expect(mentions).toBeVisible();
  await expect(mentions.locator('[data-team-mention="file:src/search.ts"]')).toBeVisible();

  // Ordinary email never opens the mention menu.
  await input.fill('notify team@example.com about release');
  await expect(mentions).toHaveCount(0);

  expect(pageErrors).toEqual([]);
});
