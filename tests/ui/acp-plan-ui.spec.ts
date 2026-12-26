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

test('AcpPlan starts compactly collapsed, ignores progress ticks without popping open, expands on click, and auto-folds on completion', async ({ page }) => {
  const timelinePlan = planItem('p-compact', FIVE_STEP_PLAN, { turnId: 'turn-1', subagent: null });
  await installAcpMock(page, {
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
  // Keep the accessible progress value without an always-full track next to the same count.
  await expect.poll(() => progress.evaluate(node => node.getBoundingClientRect().width)).toBeLessThanOrEqual(1);

  // Reader can still expand a finished plan on demand.
  await plan.locator('summary').click();
  await expect(plan).toHaveJSProperty('open', true);
});

test('a long checklist keeps the current step, reply and composer in a short window', async ({ page }) => {
  const plan = Array.from({ length: 40 }, (_, index) => ({
    content: `检查仓库 ${index + 1} 的构建结果`,
    priority: 'medium' as const,
    status: index < 36 ? 'completed' as const : index === 36 ? 'in_progress' as const : 'pending' as const,
  }));
  await page.setViewportSize({ width: 720, height: 520 });
  await installAcpMock(page, { conversations: [
    snapshot({ id: 'a1', state: 'running', plan, timeline: [agentMessage('reply', '检查仍在进行中。')] }),
  ] });
  await openWorkbench(page);
  const body = page.locator('[data-acp-body="a1"]');
  const details = body.locator('[data-acp-plan]');
  const summary = details.locator('summary');
  await summary.press('Enter');
  await expect(details).toHaveJSProperty('open', true);
  await expect(summary).toBeInViewport({ ratio: 1 });
  await expect(details.locator('li[data-status="in_progress"]')).toBeInViewport({ ratio: 1 });
  await expect(body.getByText('检查仍在进行中。')).toBeInViewport({ ratio: 1 });
  await expect(body.locator('[data-acp-composer-card]')).toBeInViewport({ ratio: 1 });
  await summary.press('Enter');
  await expect(details).toHaveJSProperty('open', false);
});

test('background tasks open above a short queued conversation without moving the draft', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 480 });
  const items = Array.from({ length: 22 }, (_, index) => ({
    kind: 'tool', id: 'watch-' + index, title: 'npm run watch -- project-' + index,
    state: index === 0 ? 'failed' : index % 2 ? 'running' : 'completed', session: null,
  }));
  await installAcpMock(page, { conversations: [snapshot({
    id: 'a1', state: 'running', background: { known: true, items },
    plan: FIVE_STEP_PLAN,
    queue: { items: Array.from({ length: 6 }, (_, index) => ({
      id: 'q' + index, text: '继续检查 ' + index, attachments: [], labels: [], immediate: false, editing: false,
    })), paused: false, error: '' },
    timeline: [
      agentMessage('question', '检查各个项目。', { role: 'user' }),
      ...items.map((item) => toolItem(item.id, { title: item.title, toolKind: 'execute',
        status: item.state === 'running' ? 'in_progress' : item.state, capabilities: ['cancel'] })),
      agentMessage('reply', '检查仍在进行。'),
    ] as never,
  })] });
  await openWorkbench(page);
  const body = page.locator('[data-acp-body="a1"]');
  const bar = body.locator('[data-acp-background-bar]');
  const toggle = bar.locator('[data-acp-background-toggle]');
  const list = bar.locator('[data-acp-background-list]');
  const input = body.locator('[data-acp-input-wrap] textarea');
  const stop = body.locator('[data-acp-actions-row] [data-variant="stop"]');
  const before = await input.boundingBox();
  await toggle.press('Enter');
  await expect(list).toBeVisible();
  await expect(input).toBeInViewport({ ratio: 1 });
  await expect(stop).toBeInViewport({ ratio: 1 });
  expect(await input.boundingBox()).toEqual(before);
  await expect(toggle).toContainText('1 失败');
  expect(await list.evaluate((el) => el.scrollHeight > el.clientHeight && el.scrollWidth <= el.clientWidth)).toBe(true);
  const last = list.locator('[data-acp-background-cancel="watch-21"]');
  await last.focus();
  await expect(last).toBeInViewport({ ratio: 1 });
  await expect(last).toHaveAccessibleDescription(items[21].title);
  await last.press('Escape');
  await expect(toggle).toBeFocused();
  await expect(list).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__acpTest.workItemCancels)).toEqual([]);
  await body.locator('[data-acp-plan] summary').click();
  await body.evaluate((node) => { node.style.maxWidth = '320px'; });
  await toggle.click();
  await expect(list).toBeInViewport({ ratio: 1 });
  const bottom = (await list.boundingBox())!;
  expect(bottom.y + bottom.height).toBeLessThanOrEqual((await toggle.boundingBox())!.y);
  await expect(stop).toBeInViewport({ ratio: 1 });
  expect(await body.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  await input.click();
  await expect(list).toHaveCount(0);
  await expect(input).toBeFocused();
  await toggle.click();
  await last.click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.workItemCancels)).toEqual([['a1', 'tool', 'watch-21', null]]);
});

test('a short pane keeps the active plan step, queue editor and end of a long draft reachable together', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 480 });
  const plan = Array.from({ length: 16 }, (_, index) => ({
    content: '核对步骤 ' + index, priority: 'medium' as const,
    status: index < 10 ? 'completed' as const : index === 10 ? 'in_progress' as const : 'pending' as const,
  }));
  const items = Array.from({ length: 6 }, (_, index) => ({
    id: 'q' + index, text: '检查 ' + index, attachments: [], labels: [], immediate: false, editing: false,
  }));
  await installAcpMock(page, { conversations: [snapshot({
    id: 'a1', directory: 'C:/work', state: 'running', plan,
    queue: { items, paused: false, error: '' },
    timeline: [agentMessage('question', '继续核对。', { role: 'user' }), planItem('p1', plan), agentMessage('reply', '已通过十项。')] as never,
  })] });
  await openWorkbench(page);
  const body = page.locator('[data-acp-body="a1"]');
  const input = body.locator('[data-acp-input-wrap] textarea');
  const stop = body.locator('[data-acp-actions-row] [data-variant="stop"]');
  const summary = body.locator('[data-acp-plan] summary');
  const current = body.locator('[data-acp-plan] li[data-status="in_progress"]');
  await summary.click();
  await expect(stop).toBeInViewport({ ratio: 1 });
  const draft = '核对项目说明\n'.repeat(14);
  await input.fill(draft);
  await input.press('Control+End');
  await input.press('X');
  const atEnd = () => input.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop);
  await expect.poll(atEnd).toBeLessThanOrEqual(2);
  const box = (await input.boundingBox())!;
  await page.evaluate(({ x, y }) => {
    const paths = Array.from({ length: 14 }, (_, index) => 'C:/work/project/ConversationSettings-' + index + '.module.css');
    (window as any).__acpDrop(paths, { x: x + 12, y: y + 12 });
  }, box);
  await expect(body.locator('[data-attachment="file"]')).toHaveCount(14);
  await expect.poll(atEnd).toBeLessThanOrEqual(2);
  await expect(current).toBeInViewport({ ratio: 0.98 });
  await expect(body.getByText('已通过十项。', { exact: true }).first()).toBeInViewport();
  await expect(body.locator('[data-acp-composer-card]')).toBeInViewport({ ratio: 1 });
  await expect(stop).toBeInViewport({ ratio: 1 });
  const edit = body.locator('[data-acp-queue-edit]').first();
  await edit.click();
  const editor = body.locator('[data-acp-queue-editor] textarea');
  await editor.fill('临时编辑\n'.repeat(20));
  await body.locator('[data-acp-queue-cancel]').click();
  await expect(edit).toBeFocused();
  await expect(body.locator('[data-acp-queue-text]').first()).toHaveText('检查 0');
  await expect(input).toHaveValue(draft + 'X');
  await summary.click();
  await input.evaluate(node => { node.scrollTop = 0; });
  await summary.click();
  await expect(current).toBeInViewport({ ratio: 0.98 });
  expect(await input.evaluate(node => node.scrollTop)).toBe(0);
});

test('a paused queue explains a long error without promising automatic delivery or covering resume', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 480 });
  const error = '无法连接。' + '请检查路径和工作目录。'.repeat(35) + '保留最后一条详细信息。';
  const items = Array.from({ length: 4 }, (_, index) => ({
    id: 'q' + index, text: '排队发送 ' + index, attachments: [], labels: [], immediate: false, editing: false,
  }));
  await installAcpMock(page, { conversations: [snapshot({
    id: 'a1', state: 'running', queue: { items, paused: true, error },
    timeline: [agentMessage('reply', '本次请求未发出。')],
  })] });
  await openWorkbench(page);
  const body = page.locator('[data-acp-body="a1"]');
  await body.evaluate(node => { node.style.maxWidth = '320px'; });
  const queue = body.locator('[data-acp-queue]');
  const message = queue.locator('[data-acp-queue-error]');
  const resume = queue.locator('[data-acp-queue-resume]');
  await expect(queue).toContainText('队列已暂停');
  await expect(queue).not.toContainText('本轮结束后依次发送');
  await expect(resume).toHaveAccessibleName('继续发送');
  await message.locator('summary').press('Enter');
  await expect(message.locator('p')).toHaveText(error);
  await expect(resume).toBeInViewport({ ratio: 1 });
  await expect(body.locator('[data-acp-actions-row] [data-variant="stop"]')).toBeInViewport({ ratio: 1 });
  await queue.locator('[data-acp-queue-edit]').last().click();
  const editor = queue.locator('[data-acp-queue-editor] textarea');
  await editor.fill('已编辑');
  await queue.locator('[data-acp-queue-save]').click();
  await expect(queue.locator('[data-acp-queue-text]').last()).toHaveText('已编辑');
  await resume.click();
  await expect(queue).toContainText('本轮结束后依次发送');
  await expect(message).toHaveCount(0);
});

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
