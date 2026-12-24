import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, planItem, snapshot, toolItem } from './acpMock';

const FIVE_STEP_PLAN = [
  { content: 'Diagnose stats error and UI regressions', priority: 'high' as const, status: 'in_progress' as const },
  { content: 'Fix backend stats and URL/state bugs', priority: 'medium' as const, status: 'pending' as const },
  { content: 'Redesign dropdowns, dialogs, and controls', priority: 'medium' as const, status: 'pending' as const },
  { content: 'Polish views, cards, tables, and logs', priority: 'low' as const, status: 'pending' as const },
  { content: 'Verify Go, UI, contrast, and capture checks', priority: 'low' as const, status: 'pending' as const },
];

test('live streaming plan + item(kind: plan) renders at single fixed anchor, stays collapsed across updates, and removes cleanly on plan_removed', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'a1',
        state: 'running',
        plans: [],
        plan: [],
        timeline: [
          { kind: 'message', id: 'u1', role: 'user', text: 'Diagnose and polish the Docker app', truncated: false, turnId: 'turn-1', subagent: null },
        ],
      }),
    ],
  });
  await openWorkbench(page);

  const body = page.locator('[data-acp-body="a1"]');
  await expect(body).toBeVisible();
  await expect(body.locator('[data-acp-plan]')).toHaveCount(0);
  await expect(body.locator('[data-acp-plan-anchor]')).toHaveCount(0);

  // 1. Live legacy `plan` update arrives first -> renders 1 compact collapsed plan at single fixed anchor.
  await page.evaluate((entries) => {
    (window as any).__acpEvent({ sessionId: 'a1', seq: 2, kind: 'plan', entries });
  }, FIVE_STEP_PLAN);
  const anchorPlan = body.locator('[data-acp-plan-anchor] > [data-acp-plan]');
  await expect(body.locator('[data-acp-plan]')).toHaveCount(1);
  await expect(anchorPlan).toHaveCount(1);
  await expect(anchorPlan).toHaveJSProperty('open', false);
  await expect(anchorPlan).toContainText('计划 · 0/5');
  await expect(anchorPlan.locator('[data-acp-plan-current]')).toContainText('Diagnose stats error and UI regressions');

  // 2. Live timeline `item(kind: plan)` arrives next -> still exactly 1 plan at fixed anchor (no duplicate in timeline!).
  const timelinePlan = planItem('p1', FIVE_STEP_PLAN, { turnId: 'turn-1', subagent: null });
  await page.evaluate((item) => {
    (window as any).__acpEvent({ sessionId: 'a1', seq: 3, kind: 'item', item });
  }, timelinePlan);
  await expect(body.locator('[data-acp-plan]')).toHaveCount(1);
  await expect(body.locator('[role="log"] [data-acp-plan]')).toHaveCount(0);
  await expect(anchorPlan).toHaveAttribute('data-plan-id', 'p1');
  await expect(anchorPlan).toHaveJSProperty('open', false);

  // 3. Progress ticks update counts & current step without auto-popping open; manual click expands all 5 entries.
  const progressed = FIVE_STEP_PLAN.map((entry, idx) => (
    idx === 0 ? { ...entry, status: 'completed' as const }
      : idx === 1 ? { ...entry, status: 'in_progress' as const }
        : entry
  ));
  await page.evaluate(({ entries, item }) => {
    (window as any).__acpEvent({ sessionId: 'a1', seq: 4, kind: 'plan', entries });
    (window as any).__acpEvent({ sessionId: 'a1', seq: 5, kind: 'item', item });
  }, { entries: progressed, item: { ...timelinePlan, entries: progressed } });

  await expect(body.locator('[data-acp-plan]')).toHaveCount(1);
  await expect(anchorPlan).toHaveJSProperty('open', false);
  await expect(anchorPlan).toContainText('计划 · 1/5');
  await expect(anchorPlan.locator('[data-acp-plan-current]')).toContainText('Fix backend stats and URL/state bugs');

  await anchorPlan.locator('summary').click();
  await expect(anchorPlan).toHaveJSProperty('open', true);
  await expect(anchorPlan.locator('ol > li[data-status="completed"]')).toHaveCount(1);
  await expect(anchorPlan.locator('ol > li[data-status="in_progress"]')).toHaveCount(1);

  // 4. `plan_removed` clears the timeline plan and removes the anchor cleanly (zero empty shell).
  await page.evaluate(() => {
    (window as any).__acpEvent({
      sessionId: 'a1',
      seq: 6,
      kind: 'item',
      item: { kind: 'plan_removed', id: 'plan:p1', planId: 'p1', subagent: null },
    });
  });
  await expect(body.locator('[data-acp-plan]')).toHaveCount(0);
  await expect(body.locator('[data-acp-plan-anchor]')).toHaveCount(0);
});

test('main plan stays isolated at fixed anchor while subagent plan lives inside AcpSubagentInspector', async ({ page }) => {
  const mainPlan = [
    { content: 'Main session step 1', priority: 'high' as const, status: 'completed' as const },
    { content: 'Main session step 2', priority: 'medium' as const, status: 'in_progress' as const },
  ];
  const childPlan = [
    { content: 'Subagent audit step', priority: 'low' as const, status: 'in_progress' as const },
  ];

  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'a1',
        state: 'running',
        plans: [planItem('child-p1', childPlan, { id: 'subagent:child-1:plan:child-p1', subagent: 'child-1' })],
        plan: mainPlan,
        timeline: [
          { kind: 'message', id: 'u1', role: 'user', text: 'Coordinate with subagent', truncated: false, turnId: 'turn-1', subagent: null },
          {
            kind: 'subagent',
            id: 'subagent:child-1',
            sessionId: 'child-1',
            parent: null,
            title: 'Inspector Child',
            description: 'Inspect child plan isolation',
            state: 'running',
            stopReason: null,
            summary: '',
            cwd: null,
            additionalDirectories: null,
            capabilities: [],
            plan: [],
            config: [],
            usage: null,
            turnId: 'turn-1',
          },
          planItem('child-p1', childPlan, { id: 'subagent:child-1:plan:child-p1', subagent: 'child-1' }),
          agentMessage('m1', 'Running main plan alongside subagent.'),
        ],
      }),
    ],
  });
  await openWorkbench(page);

  const body = page.locator('[data-acp-body="a1"]');
  const mainAnchorPlan = body.locator('[data-acp-plan-anchor] > [data-acp-plan]');
  await expect(mainAnchorPlan).toHaveCount(1);
  await expect(mainAnchorPlan).toContainText('Main session step 2');

  // Subagent stays outside process; expanding inline does NOT stack child plan in the main timeline.
  await expect(body.locator('[data-acp-process]')).toHaveCount(0);
  const subCard = body.locator('[data-acp-subagent="child-1"]');
  await expect(subCard).toBeVisible();
  await subCard.locator('button[aria-expanded]').first().click();
  await expect(subCard.locator('[data-acp-plan]')).toHaveCount(0);

  // Opening the right-hand Inspector reveals the subagent's own isolated Plan without affecting main plan.
  await subCard.locator('[data-acp-subagent-inspect="child-1"]').click();
  const subInspectorPlan = body.locator('[data-acp-subagent-inspector] [data-acp-subagent-plan] [data-acp-plan]');
  await expect(subInspectorPlan).toHaveCount(1);
  await expect(subInspectorPlan).toContainText('Subagent audit step');
  await expect(mainAnchorPlan).toHaveCount(1);
});

for (const theme of ['dark', 'light'] as const) {
  test(`AcpPlan starts compactly collapsed, ignores progress ticks without popping open, expands on click, and auto-folds on completion (${theme} theme)`, async ({ page }) => {
    const timelinePlan = planItem('p-compact', FIVE_STEP_PLAN, { turnId: 'turn-1', subagent: null });
    await installAcpMock(page, {
      theme,
      conversations: [
        snapshot({
          id: 'a1',
          state: 'running',
          plans: [timelinePlan],
          plan: FIVE_STEP_PLAN,
          timeline: [
            { kind: 'message', id: 'u1', role: 'user', text: 'Run all five stages', truncated: false, turnId: 'turn-1', subagent: null },
            timelinePlan,
          ],
        }),
      ],
    });
    await openWorkbench(page);

    const body = page.locator('[data-acp-body="a1"]');
    const plan = body.locator('[data-acp-plan-anchor] > [data-acp-plan]');
    await expect(plan).toHaveCount(1);
    await expect(plan).toBeVisible();
    // Default collapsed as a compact single-line capsule.
    await expect(plan).toHaveJSProperty('open', false);
    const currentLine = plan.locator('[data-acp-plan-current]');
    await expect(currentLine).toBeVisible();
    await expect(currentLine).toContainText('Diagnose stats error and UI regressions');

    const progress = plan.locator('[role="progressbar"]');
    await expect(progress).toHaveAttribute('aria-valuemin', '0');
    await expect(progress).toHaveAttribute('aria-valuemax', '5');
    await expect(progress).toHaveAttribute('aria-valuenow', '0');

    // Progress tick updates folded active step summary without popping open.
    const tickEntries = FIVE_STEP_PLAN.map((entry, idx) => (
      idx === 0 ? { ...entry, status: 'completed' as const }
        : idx === 1 ? { ...entry, status: 'in_progress' as const }
          : entry
    ));
    await page.evaluate((item) => {
      (window as any).__acpEvent({ sessionId: 'a1', seq: 2, kind: 'item', item });
    }, { ...timelinePlan, entries: tickEntries });
    await expect(plan).toHaveJSProperty('open', false);
    await expect(currentLine).toContainText('Fix backend stats and URL/state bugs');
    await expect(progress).toHaveAttribute('aria-valuenow', '1');

    // Manual expand shows all 5 rows with compact rhythm and zero horizontal clipping.
    await plan.locator('summary').click();
    await expect(plan).toHaveJSProperty('open', true);
    await expect(currentLine).toHaveCount(0);

    const metrics = await plan.evaluate((el) => {
      const box = el.getBoundingClientRect();
      const rows = Array.from(el.querySelectorAll('ol > li'), (li) => li.getBoundingClientRect().height);
      return {
        height: box.height,
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        rows,
      };
    });
    expect(metrics.height).toBeGreaterThanOrEqual(110);
    expect(metrics.height).toBeLessThanOrEqual(210);
    expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth + 1);
    expect(metrics.rows).toHaveLength(5);
    for (const rowHeight of metrics.rows) {
      expect(rowHeight).toBeGreaterThanOrEqual(18);
      expect(rowHeight).toBeLessThanOrEqual(34);
    }

    // Completing every step auto-folds the card and reports 5/5 completion.
    const finishedEntries = FIVE_STEP_PLAN.map((entry) => ({ ...entry, status: 'completed' as const }));
    await page.evaluate((item) => {
      (window as any).__acpEvent({ sessionId: 'a1', seq: 3, kind: 'item', item });
    }, { ...timelinePlan, entries: finishedEntries });
    await expect(plan).toHaveJSProperty('open', false);
    await expect(plan).toHaveAttribute('data-finished', 'true');
    await expect(plan).toContainText('计划 · 5/5');
    await expect(progress).toHaveAttribute('aria-valuenow', '5');

    // Reader can still expand a finished plan on demand.
    await plan.locator('summary').click();
    await expect(plan).toHaveJSProperty('open', true);
  });
}

test('R4: AcpBackgroundBar stays absent when snapshot.background is empty and surfaces running/done items with capability-gated stop controls', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'a1',
        state: 'running',
        background: { known: false, items: [] },
        terminals: [
          {
            terminalId: 'bg-term-readonly',
            command: 'tail -f app.log',
            cwd: 'C:/work',
            output: '',
            truncated: false,
            exitStatus: null,
            released: false,
            subagent: null,
            cancel: false,
          },
          {
            terminalId: 'bg-term-cancellable',
            command: 'vite dev',
            cwd: 'C:/work',
            output: '',
            truncated: false,
            exitStatus: null,
            released: false,
            subagent: null,
            cancel: true,
          },
        ],
        timeline: [
          { kind: 'message', id: 'u1', role: 'user', text: 'Run background workers', truncated: false, turnId: 'turn-1', subagent: null },
          toolItem('bg-cmd-1', { title: 'npm run watch', toolKind: 'execute', status: 'in_progress', capabilities: ['cancel'], turnId: 'turn-1' }),
        ],
      }),
    ],
  });
  await openWorkbench(page);

  const body = page.locator('[data-acp-body="a1"]');
  // Zero DOM footprint when no background items exist.
  await expect(body.locator('[data-acp-background-bar]')).toHaveCount(0);

  // Publish 4 running background items with mixed cancel capabilities.
  await page.evaluate(() => {
    (window as any).__acpSessionState('a1', {
      seq: 2,
      background: {
        known: true,
        items: [
          { kind: 'tool', id: 'bg-cmd-1', title: 'npm run watch', state: 'running', session: null },
          { kind: 'session', id: 'bg-sub-2', title: 'Log tail worker', state: 'running', session: 'bg-sub-2' },
          { kind: 'terminal', id: 'bg-term-readonly', title: 'Read-only tail', state: 'running', session: null },
          { kind: 'terminal', id: 'bg-term-cancellable', title: 'Dev server', state: 'running', session: null },
        ],
      },
    });
  });

  const bar = body.locator('[data-acp-background-bar]');
  await expect(bar).toBeVisible();
  await expect(bar).toHaveAttribute('data-count', '4');
  await expect(bar).toHaveAttribute('data-running', '4');
  await expect(bar).toContainText('后台任务（4）');

  await bar.locator('[data-acp-background-toggle]').click();
  const list = bar.locator('[data-acp-background-list]');
  await expect(list).toBeVisible();
  await expect(list.locator('[data-acp-background-item="bg-cmd-1"]')).toContainText('npm run watch');
  await expect(list.locator('[data-acp-background-locate="bg-cmd-1"]')).toBeVisible();
  // Linked tool with capabilities: ['cancel'] and terminal with cancel: true show stop buttons.
  await expect(list.locator('[data-acp-background-cancel="bg-cmd-1"]')).toBeVisible();
  await expect(list.locator('[data-acp-background-cancel="bg-term-cancellable"]')).toBeVisible();
  // Unlinked session without capability and terminal with cancel: false MUST NOT render stop buttons (R4/R9).
  await expect(list.locator('[data-acp-background-cancel="bg-sub-2"]')).toHaveCount(0);
  await expect(list.locator('[data-acp-background-cancel="bg-term-readonly"]')).toHaveCount(0);

  // Transition 1 item to completed -> counts update live.
  await page.evaluate(() => {
    (window as any).__acpSessionState('a1', {
      seq: 3,
      background: {
        known: true,
        items: [
          { kind: 'tool', id: 'bg-cmd-1', title: 'npm run watch', state: 'completed', session: null },
          { kind: 'session', id: 'bg-sub-2', title: 'Log tail worker', state: 'running', session: 'bg-sub-2' },
        ],
      },
    });
  });
  await expect(bar).toHaveAttribute('data-running', '1');
  await expect(list.locator('[data-acp-background-item="bg-cmd-1"]')).toHaveAttribute('data-state', 'done');
  await expect(list.locator('[data-acp-background-cancel="bg-cmd-1"]')).toHaveCount(0);

  // Clearing background items removes the bar completely.
  await page.evaluate(() => {
    (window as any).__acpSessionState('a1', {
      seq: 4,
      background: { known: true, items: [] },
    });
  });
  await expect(body.locator('[data-acp-background-bar]')).toHaveCount(0);
});
