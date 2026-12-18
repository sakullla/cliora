import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, planItem, snapshot } from './acpMock';

const FIVE_STEP_PLAN = [
  { content: 'Diagnose stats error and UI regressions', priority: 'high' as const, status: 'in_progress' as const },
  { content: 'Fix backend stats and URL/state bugs', priority: 'medium' as const, status: 'pending' as const },
  { content: 'Redesign dropdowns, dialogs, and controls', priority: 'medium' as const, status: 'pending' as const },
  { content: 'Polish views, cards, tables, and logs', priority: 'low' as const, status: 'pending' as const },
  { content: 'Verify Go, UI, contrast, and capture checks', priority: 'low' as const, status: 'pending' as const },
];

test('live streaming plan + item(kind: plan) renders exactly one plan card and removes cleanly on plan_removed', async ({ page }) => {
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

  // 1. Live legacy `plan` update arrives first -> renders 1 legacy fallback plan card.
  await page.evaluate((entries) => {
    (window as any).__acpEvent({ sessionId: 'a1', seq: 2, kind: 'plan', entries });
  }, FIVE_STEP_PLAN);
  await expect(body.locator('[data-acp-plan]')).toHaveCount(1);
  await expect(body.locator('[class*="inlinePlanWrap"] > [data-acp-plan]')).toHaveCount(1);
  await expect(body.locator('[data-acp-plan]')).toContainText('计划 · 0/5');

  // 2. Live timeline `item(kind: 'plan')` arrives next -> legacy fallback suppresses immediately so only 1 card exists.
  const timelinePlan = planItem('p1', FIVE_STEP_PLAN, { turnId: 'turn-1', subagent: null });
  await page.evaluate((item) => {
    (window as any).__acpEvent({ sessionId: 'a1', seq: 3, kind: 'item', item });
  }, timelinePlan);
  await expect(body.locator('[data-acp-plan]')).toHaveCount(1);
  await expect(body.locator('[class*="inlinePlanWrap"]')).toHaveCount(0);
  await expect(body.locator('[data-plan-id="p1"] [data-acp-plan]')).toHaveCount(1);
  await expect(body.locator('[data-plan-id="p1"] ol > li')).toHaveCount(5);

  // 3. Another legacy `plan` update + progressed timeline item keeps exactly 1 card with updated counts.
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
  await expect(body.locator('[data-acp-plan]')).toContainText('计划 · 1/5');
  await expect(body.locator('[data-acp-plan] ol > li[data-status="completed"]')).toHaveCount(1);
  await expect(body.locator('[data-acp-plan] ol > li[data-status="in_progress"]')).toHaveCount(1);

  // 4. `plan_removed` clears the timeline plan and removes the card cleanly.
  await page.evaluate(() => {
    (window as any).__acpEvent({
      sessionId: 'a1',
      seq: 6,
      kind: 'item',
      item: { kind: 'plan_removed', id: 'plan:p1', planId: 'p1', subagent: null },
    });
  });
  await expect(body.locator('[data-acp-plan]')).toHaveCount(0);
});

test('legacy snapshot.plan fallback renders when timeline only contains a subagent plan', async ({ page }) => {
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
  const legacyMain = body.locator('[class*="inlinePlanWrap"] > [data-acp-plan]');
  await expect(legacyMain).toHaveCount(1);
  await expect(legacyMain).toContainText('Main session step 2');

  // Expanding the turn process then subagent reveals the child plan inside the subagent card without affecting main plan.
  const proc = body.locator('[data-acp-process]').first();
  await expect(proc).toBeVisible();
  await proc.locator('button').first().click();
  const subCard = body.locator('[data-acp-subagent="child-1"]');
  await subCard.locator('button').first().click();
  await expect(subCard.locator('[data-acp-plan]')).toHaveCount(1);
  await expect(subCard.locator('[data-acp-plan]')).toContainText('Subagent audit step');
  await expect(legacyMain).toHaveCount(1);
});

for (const theme of ['dark', 'light'] as const) {
  test(`AcpPlan compact presentation, manual fold, active-step summary, and auto-fold on completion (${theme} theme)`, async ({ page }) => {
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
    const plan = body.locator('[data-acp-plan]');
    await expect(plan).toHaveCount(1);
    await expect(plan).toBeVisible();
    await expect(plan).toHaveJSProperty('open', true);

    const progress = plan.locator('[role="progressbar"]');
    await expect(progress).toHaveAttribute('aria-valuemin', '0');
    await expect(progress).toHaveAttribute('aria-valuemax', '5');
    await expect(progress).toHaveAttribute('aria-valuenow', '0');

    // Verify compact vertical rhythm and zero horizontal clipping.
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
    expect(metrics.height).toBeLessThanOrEqual(195);
    expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth + 1);
    expect(metrics.rows).toHaveLength(5);
    for (const rowHeight of metrics.rows) {
      expect(rowHeight).toBeGreaterThanOrEqual(18);
      expect(rowHeight).toBeLessThanOrEqual(34);
    }

    // Manual fold displays compact one-line active step summary.
    await plan.locator('summary').click();
    await expect(plan).toHaveJSProperty('open', false);
    const currentLine = plan.locator('[data-acp-plan-current]');
    await expect(currentLine).toBeVisible();
    await expect(currentLine).toContainText('Diagnose stats error and UI regressions');

    // Ordinary progress tick respects the reader's manual fold and updates the folded active step summary.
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

    // Manual re-open works.
    await plan.locator('summary').click();
    await expect(plan).toHaveJSProperty('open', true);
    await expect(currentLine).toHaveCount(0);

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
