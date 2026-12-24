import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';

test('R4a: clicking immediate send and queued send-now keep viewport pinned at bottom and preserve composer focus', async ({ page }) => {
  const longTimeline = Array.from({ length: 22 }, (_, idx) => ([
    { kind: 'message' as const, id: `u-${idx}`, role: 'user' as const, text: `历史提问 ${idx + 1}`, truncated: false, turnId: `turn-${idx}`, subagent: null },
    agentMessage(`a-${idx}`, `历史回复 ${idx + 1}：` + '这是一段用于填充对话高度的正文内容。'.repeat(6), { turnId: `turn-${idx}` }),
  ])).flat();

  // Append an active running turn with open process steps at the bottom.
  const activeTimeline = [
    ...longTimeline,
    { kind: 'message' as const, id: 'u-live', role: 'user' as const, text: '正在执行中的轮次', truncated: false, turnId: 'turn-live', subagent: null },
    toolItem('call-live-1', { title: '分析代码结构', toolKind: 'read', status: 'in_progress', turnId: 'turn-live' }),
    agentMessage('a-live', '正在处理当前任务，已分析多个核心文件。'.repeat(4), { turnId: 'turn-live' }),
  ];

  await installAcpMock(page, {
    conversations: [snapshot({ id: 'a1', state: 'running', timeline: activeTimeline,
      foreground: { ...snapshot({ id: 'a1' }).foreground, actionTurnId: 'turn-live' },
      agent: { ...snapshot({ id: 'a1' }).agent!, sessionCapabilities: { ...snapshot({ id: 'a1' }).agent!.sessionCapabilities, steer: false } } })],
  });
  await openWorkbench(page);

  const body = page.locator('[data-acp-body="a1"]');
  const log = body.getByRole('log');
  await expect(body).toBeVisible();
  await expect(body.getByText('正在处理当前任务')).toBeVisible();

  const initialMetrics = await log.evaluate((el) => ({
    top: el.scrollTop,
    maxTop: Math.max(0, el.scrollHeight - el.clientHeight),
  }));
  expect(initialMetrics.maxTop).toBeGreaterThan(400);
  expect(initialMetrics.maxTop - initialMetrics.top).toBeLessThanOrEqual(40);

  // Type a new prompt and click "立即发送" (send-now) while the turn is running.
  const textarea = body.locator('[data-acp-input-wrap] textarea');
  await textarea.fill('立即打断并处理新任务 IMMEDIATE_SEND_MARKER');
  const sendNow = body.locator('[data-acp-switch-send]');
  await expect(sendNow).toBeVisible();
  await sendNow.click();
  await body.locator('[data-acp-enqueue]').click();
  await page.locator('[data-acp-confirm-action] [data-confirm]').click();

  // Focus must return to composer textarea rather than jumping to body/top when the button unmounts.
  await expect(textarea).toBeFocused();
  await expect(textarea).toHaveValue('');

  // Simulate backend cancel -> process fold -> new provisional prompt -> ACP v2 Rekey.
  await page.evaluate(() => {
    const conv = (window as any).__acpTest.conversations.find((item: any) => item.id === 'a1');
    const cancelled = [
      ...conv.timeline,
      { kind: 'turn', id: 'turn-live-end', turnId: 'turn-live', reason: 'cancelled' },
      { kind: 'message', id: 'turn-next-user', role: 'user', text: '立即打断并处理新任务 IMMEDIATE_SEND_MARKER', truncated: false, turnId: 'turn-next', subagent: null },
    ];
    (window as any).__acpSessionState('a1', { state: 'running', timeline: cancelled, queue: { items: [], paused: false, lastError: null }, seq: 2 });
  });
  await page.evaluate(() => {
    const conv = (window as any).__acpTest.conversations.find((item: any) => item.id === 'a1');
    const rekeyed = conv.timeline.map((item: any) => (
      item.id === 'turn-next-user' ? { ...item, id: 'srv-msg-next', protocolBound: true } : item
    ));
    rekeyed.push({
      kind: 'message',
      id: 'a-next',
      role: 'agent',
      text: '已收到立即发送的消息并继续处理。',
      truncated: false,
      turnId: 'turn-next',
      subagent: null,
    });
    (window as any).__acpSessionState('a1', { state: 'running', timeline: rekeyed, seq: 3 });
  });

  await expect(body.getByText('IMMEDIATE_SEND_MARKER')).toBeVisible();
  await expect(body.getByText('已收到立即发送的消息并继续处理。')).toBeVisible();

  // Viewport must remain at the bottom and never jump back to top (scrollTop === 0).
  await expect.poll(async () => log.evaluate((el) => ({
    top: el.scrollTop,
    distance: Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop),
  }))).toEqual(expect.objectContaining({
    top: expect.any(Number),
  }));
  const afterSendNow = await log.evaluate((el) => ({
    top: el.scrollTop,
    distance: Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop),
  }));
  expect(afterSendNow.top).toBeGreaterThan(200);
  expect(afterSendNow.distance).toBeLessThanOrEqual(32);
  await expect(page.locator('[data-acp-jump-latest]')).toHaveCount(0);

  // Also test queued sendNow while scrolled up: clicking [data-acp-queue-now] must jump to latest and lock bottom.
  await page.evaluate(() => {
    (window as any).__acpSessionState('a1', {
      state: 'running',
      queue: {
        items: [{ id: 'q-1', text: '排队中的立即发送任务 QUEUED_NOW_MARKER', attachments: [], labels: [], immediate: false }],
        paused: false,
        lastError: null,
      },
      seq: 4,
    });
  });
  await log.evaluate((el) => {
    el.scrollTop = 40;
    el.dispatchEvent(new Event('scroll'));
  });
  await expect(page.locator('[data-acp-jump-latest]')).toBeVisible();
  const queueNowBtn = body.locator('[data-acp-queue-now]').first();
  await expect(queueNowBtn).toBeVisible();
  await queueNowBtn.click();
  await page.locator('[data-acp-confirm-action] [data-confirm]').click();
  await expect(page.locator('[data-acp-jump-latest]')).toHaveCount(0);
  const afterQueuedNow = await log.evaluate((el) => ({
    top: el.scrollTop,
    distance: Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop),
  }));
  expect(afterQueuedNow.top).toBeGreaterThan(200);
  expect(afterQueuedNow.distance).toBeLessThanOrEqual(32);
});

test('R4b: high-frequency streaming keeps bottom lock after jump-to-latest or manual scroll without overriding upward reading', async ({ page }) => {
  const longTimeline = Array.from({ length: 20 }, (_, idx) => ([
    { kind: 'message' as const, id: `u-${idx}`, role: 'user' as const, text: `轮次 ${idx + 1}`, truncated: false, turnId: `turn-${idx}`, subagent: null },
    agentMessage(`a-${idx}`, `第 ${idx + 1} 轮正文：` + '高频流式跟底回归验证段落。'.repeat(6), { turnId: `turn-${idx}` }),
  ])).flat();
  longTimeline.push(agentMessage('a-stream', '流式输出起始段。\n', { turnId: 'turn-stream' }));

  await installAcpMock(page, {
    conversations: [snapshot({ id: 'a1', state: 'running', timeline: longTimeline })],
  });
  await openWorkbench(page);

  const body = page.locator('[data-acp-body="a1"]');
  const log = body.getByRole('log');
  await expect(body.getByText('流式输出起始段')).toBeVisible();

  // Scroll up deliberately so follow disengages.
  const box = (await log.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -1400);
  await log.evaluate((el) => {
    el.scrollTop = 120;
    el.dispatchEvent(new Event('scroll'));
  });
  const jumpBtn = page.locator('[data-acp-jump-latest]');
  await expect(jumpBtn).toBeVisible();

  // Start high-frequency streaming updates (~30ms cadence) while scrolled up.
  await page.evaluate(() => {
    let seq = 10;
    let chunk = 0;
    (window as any).__streamStop = false;
    const timer = window.setInterval(() => {
      if ((window as any).__streamStop || chunk >= 40) {
        window.clearInterval(timer);
        return;
      }
      chunk += 1;
      seq += 1;
      const conv = (window as any).__acpTest.conversations.find((item: any) => item.id === 'a1');
      if (!conv) return;
      const nextTimeline = conv.timeline.map((item: any) => (
        item.id === 'a-stream'
          ? { ...item, text: `${item.text}\n- 高频流式片段 #${chunk}：` + '持续增长的长文本行用于验证跟底稳定性。'.repeat(2) }
          : item
      ));
      (window as any).__acpSessionState('a1', { timeline: nextTimeline, seq });
    }, 30);
    (window as any).__streamTimer = timer;
  });

  // While scrolled up, streaming must NOT pull the reader back to the bottom.
  await expect.poll(async () => page.evaluate(() => {
    const conv = (window as any).__acpTest.conversations.find((item: any) => item.id === 'a1');
    return conv?.timeline.find((item: any) => item.id === 'a-stream')?.text.includes('片段 #6') ?? false;
  })).toBe(true);
  const topWhileReadingHistory = await log.evaluate((el) => el.scrollTop);
  expect(topWhileReadingHistory).toBeLessThan(300);
  await expect(jumpBtn).toBeVisible();
  await expect(page.locator('[data-acp-jump-unread]')).toBeVisible();

  // Click "回到最新" right in the middle of rapid streaming: must lock to bottom and stay pinned!
  await jumpBtn.click();
  await expect(jumpBtn).toBeHidden();

  await expect.poll(async () => page.evaluate(() => {
    const conv = (window as any).__acpTest.conversations.find((item: any) => item.id === 'a1');
    return conv?.timeline.find((item: any) => item.id === 'a-stream')?.text.includes('片段 #18') ?? false;
  })).toBe(true);

  await expect.poll(async () => log.evaluate((el) => Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop))).toBeLessThanOrEqual(32);
  await expect(jumpBtn).toBeHidden();

  // Scroll up again (re-centering mouse over the timeline after clicking jumpBtn),
  // then manually scroll back to the bottom during ongoing rapid streaming.
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -1200);
  await log.evaluate((el) => {
    el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight - 600);
    el.dispatchEvent(new Event('scroll'));
  });
  await expect(jumpBtn).toBeVisible();

  // Manually scroll down to bottom with wheel + scroll event while stream is still growing.
  await page.mouse.wheel(0, 1200);
  await log.evaluate((el) => {
    el.scrollTop = el.scrollHeight - el.clientHeight;
    el.dispatchEvent(new Event('scroll'));
  });
  await expect(jumpBtn).toBeHidden();

  await expect.poll(async () => page.evaluate(() => {
    const conv = (window as any).__acpTest.conversations.find((item: any) => item.id === 'a1');
    return conv?.timeline.find((item: any) => item.id === 'a-stream')?.text.includes('片段 #30') ?? false;
  })).toBe(true);
  await expect.poll(async () => log.evaluate((el) => Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop))).toBeLessThanOrEqual(32);

  await page.evaluate(() => {
    (window as any).__streamStop = true;
    window.clearInterval((window as any).__streamTimer);
  });
});

test('R5: running compaction lifts to Layer-2 dynamic status without body placeholder and settles cleanly', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [snapshot({
      id: 'a1',
      state: 'running',
      timeline: [
        { kind: 'message', id: 'u1', role: 'user', text: '继续重构', truncated: false, turnId: 'turn-1', subagent: null },
        {
          kind: 'compaction',
          id: 'compact:c1',
          compactionId: 'c1',
          status: 'running',
          summary: '',
          truncated: false,
          progress: 1200,
          turnId: 'turn-1',
          subagent: null,
        },
      ],
    })],
  });
  await openWorkbench(page);

  const body = page.locator('[data-acp-body="a1"]');
  const statusPill = body.locator('[data-acp-compacting="true"]');
  await expect(statusPill).toBeVisible();
  await expect(statusPill).toContainText('正在压缩较早的上下文');
  await expect(statusPill.locator('[data-acp-compaction-progress="1200"]')).toContainText('1,200');
  // Body stream must NOT show a static running compaction placeholder.
  await expect(body.locator('[role="log"] [data-code="compaction_running"]')).toHaveCount(0);

  // Transition compaction to completed with a summary: Layer-2 status clears and compact divider renders in timeline.
  await page.evaluate(() => {
    const conv = (window as any).__acpTest.conversations.find((item: any) => item.id === 'a1');
    const nextTimeline = [
      ...conv.timeline.map((item: any) => (
        item.kind === 'compaction'
          ? { ...item, status: 'completed', summary: '已汇总前 12 轮架构讨论要点。' }
          : item
      )),
      { kind: 'message', id: 'm1', role: 'agent', text: '上下文压缩完成，继续处理后续步骤。', truncated: false, turnId: 'turn-1', subagent: null },
    ];
    (window as any).__acpSessionState('a1', { state: 'ready', timeline: nextTimeline, seq: 2 });
  });

  await expect(statusPill).toHaveCount(0);
  // R5: completed compaction settles inside the turn's folded work process instead of cluttering the main thread.
  const process = body.locator('[role="log"] [data-acp-process]').first();
  await expect(process).toBeVisible();
  await process.locator('button').first().click();
  const completedMark = body.locator('[role="log"] [data-code="compaction_completed"]');
  await expect(completedMark).toBeVisible();
  await expect(completedMark).toContainText('较早的上下文已压缩');
  // Summary expands on demand when clicking the compact completed divider.
  await completedMark.locator('summary').click();
  await expect(completedMark).toContainText('已汇总前 12 轮架构讨论要点');
});

test('R6: expanded process, standalone thought, and step thought fold via >=14px left rail with selection guard and scroll anchor', async ({ page }) => {
  const preamble = Array.from({ length: 8 }, (_, idx) => ([
    { kind: 'message' as const, id: `pre-u-${idx}`, role: 'user' as const, text: `前置提问 ${idx + 1}`, truncated: false, turnId: `pre-${idx}`, subagent: null },
    agentMessage(`pre-a-${idx}`, `前置回答 ${idx + 1}：` + '前置背景内容用于确保长工作过程顶部可滚出视口。'.repeat(5), { turnId: `pre-${idx}` }),
  ])).flat();

  // Tall running process (auto-expanded, 8 steps within PROCESS_RECENT) containing a thought step and 7 tool steps.
  const processSteps = [
    {
      kind: 'message' as const,
      id: 'step-th-1',
      role: 'thought' as const,
      text: '过程内思考内容：核对滚动锚定、热区尺寸与正文拖选防误触。'.repeat(4),
      truncated: false,
      turnId: 'turn-tall',
      subagent: null,
    },
    ...Array.from({ length: 7 }, (_, idx) => toolItem(`call-tall-${idx}`, {
      title: `检查模块 ${idx + 1}`,
      toolKind: 'read',
      status: idx === 6 ? 'in_progress' : 'completed',
      turnId: 'turn-tall',
      content: [{ type: 'text', text: `模块 ${idx + 1} 的工具输出：SELECTABLE_PROCESS_TEXT_${idx + 1}\n` + '详细日志输出行。\n'.repeat(4) }],
    })),
  ];

  const trailing = Array.from({ length: 6 }, (_, idx) => ([
    { kind: 'message' as const, id: `post-u-${idx}`, role: 'user' as const, text: `后续提问 ${idx + 1}`, truncated: false, turnId: `post-${idx}`, subagent: null },
    agentMessage(`post-a-${idx}`, `后续回答 ${idx + 1}：` + '后续对话内容确保长工作过程折叠后标题可锚定在视口顶部附近。'.repeat(5), { turnId: `post-${idx}` }),
  ])).flat();

  // Standalone thought + tall interrupted process (auto-expanded) + trailing turns.
  const timeline = [
    ...preamble,
    {
      kind: 'message' as const,
      id: 'standalone-thought',
      role: 'thought' as const,
      text: '独立思考内容：这是在正文流中的独立思考区块，用于验证左侧竖线折叠。'.repeat(6),
      truncated: false,
      turnId: 'turn-standalone',
      subagent: null,
    },
    agentMessage('standalone-answer', '独立思考后的正文回答。', { turnId: 'turn-standalone' }),
    { kind: 'message' as const, id: 'u-tall', role: 'user' as const, text: '展开长工作过程测试', truncated: false, turnId: 'turn-tall', subagent: null },
    ...processSteps,
    { kind: 'turn' as const, id: 'turn-tall-end', turnId: 'turn-tall', reason: 'cancelled' as const },
    ...trailing,
  ];

  await installAcpMock(page, {
    conversations: [snapshot({ id: 'a1', state: 'running', timeline })],
  });
  await openWorkbench(page);

  const body = page.locator('[data-acp-body="a1"]');
  await expect(body).toBeVisible();

  // 1) Standalone thought: open it, check >=14px left rail, keyboard-activate rail to verify focus returns to summary,
  //    then re-open and click rail with mouse.
  const standaloneThought = body.locator('[data-item-id="standalone-thought"]');
  const thoughtSummary = standaloneThought.locator('summary');
  await standaloneThought.scrollIntoViewIfNeeded();
  await thoughtSummary.click();
  const thoughtRail = standaloneThought.locator('[data-acp-fold-rail="thought"]');
  await expect(thoughtRail).toBeVisible();
  const thoughtRailBox = (await thoughtRail.boundingBox())!;
  expect(thoughtRailBox.width).toBeGreaterThanOrEqual(14);
  await thoughtRail.focus();
  await page.keyboard.press('Enter');
  await expect(thoughtRail).toHaveCount(0);
  await expect(standaloneThought).not.toHaveAttribute('open', '');
  await expect(thoughtSummary).toBeFocused();
  await thoughtSummary.click();
  await expect(thoughtRail).toBeVisible();
  await thoughtRail.click();
  await expect(thoughtRail).toHaveCount(0);
  await expect(standaloneThought).not.toHaveAttribute('open', '');

  // 2) Process starts collapsed by default; expand it to verify its >=14px left rail & process-internal thought:
  const process = body.locator('[data-acp-process]').last();
  await process.scrollIntoViewIfNeeded();
  await process.locator('button[aria-expanded]').first().click();
  const processRail = process.locator('[data-acp-fold-rail="process"]');
  await expect(processRail).toBeVisible();
  const processRailBox = (await processRail.boundingBox())!;
  expect(processRailBox.width).toBeGreaterThanOrEqual(14);

  // Open process-internal thought step and verify its >=14px left rail folds it cleanly and restores focus.
  const stepThought = process.locator('[data-item-id="step-th-1"]');
  const stepThoughtToggle = stepThought.locator('button[aria-expanded]').first();
  await stepThought.scrollIntoViewIfNeeded();
  await stepThoughtToggle.click();
  const stepThoughtRail = stepThought.locator('[data-acp-fold-rail="step-thought"]');
  await expect(stepThoughtRail).toBeVisible();
  const stepThoughtRailBox = (await stepThoughtRail.boundingBox())!;
  expect(stepThoughtRailBox.width).toBeGreaterThanOrEqual(14);
  await stepThoughtRail.focus();
  await page.keyboard.press('Enter');
  await expect(stepThoughtRail).toHaveCount(0);
  await expect(stepThoughtToggle).toBeFocused();

  // Open an in-progress tool step inside the process and verify its >=14px left rail folds it on click.
  const runningToolStep = process.locator('[data-item-id="tool:call-tall-6"]');
  const runningToolToggle = runningToolStep.locator('button[aria-expanded]').first();
  await runningToolStep.scrollIntoViewIfNeeded();
  await runningToolToggle.click();
  const runningToolRail = runningToolStep.locator('[data-acp-fold-rail="step-tool"]');
  await expect(runningToolRail).toBeVisible();
  const runningToolRailBox = (await runningToolRail.boundingBox())!;
  expect(runningToolRailBox.width).toBeGreaterThanOrEqual(14);
  await runningToolRail.click();
  await expect(runningToolRail).toHaveCount(0);
  await expect(runningToolToggle).toHaveAttribute('aria-expanded', 'false');

  // 3) Expand tool steps so process is tall, scroll past the process header, drag-select body text
  //    (verifying dragging does NOT accidentally collapse), and while text remains highlighted/selected
  //    click the left rail directly WITHOUT clearing selection — it must fold immediately and anchor header!
  for (const idx of [0, 1, 2, 3, 4]) {
    await process.locator(`[data-item-id="tool:call-tall-${idx}"] button[aria-expanded]`).first().click();
  }
  await process.evaluate((sec) => {
    const scroller = sec.closest('[role="log"]')!;
    const head = sec.querySelector('button[aria-expanded]')!;
    const headOffset = head.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    scroller.scrollTop += headOffset + 260;
    scroller.dispatchEvent(new Event('scroll'));
  });
  const headAboveViewport = await process.evaluate((sec) => {
    const scroller = sec.closest('[role="log"]')!;
    const head = sec.querySelector('button[aria-expanded]')!;
    return head.getBoundingClientRect().top < scroller.getBoundingClientRect().top;
  });
  expect(headAboveViewport).toBe(true);

  const visibleToolStep = process.locator('[data-item-id="tool:call-tall-2"]');
  await expect(visibleToolStep).toContainText('SELECTABLE_PROCESS_TEXT_3');
  const toolText = visibleToolStep.getByText('SELECTABLE_PROCESS_TEXT_3').first();
  const textBox = (await toolText.boundingBox())!;
  await page.mouse.move(textBox.x + 4, textBox.y + textBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(textBox.x + Math.min(textBox.width - 4, 140), textBox.y + textBox.height / 2);
  await page.mouse.up();
  const selectedText = await page.evaluate(() => window.getSelection()?.toString() ?? '');
  expect(selectedText.length).toBeGreaterThan(0);
  // Dragging text inside the body must not accidentally fold the process.
  await expect(processRail).toBeVisible();

  // Keep the body text actively selected (do NOT clear selection!) and click the visible left collapse rail:
  // the dedicated rail button must fold immediately and anchor the collapsed header back into view.
  const railVisiblePoint = await processRail.evaluate((btn) => {
    const scroller = btn.closest('[role="log"]')!;
    const sRect = scroller.getBoundingClientRect();
    const rRect = btn.getBoundingClientRect();
    const clickY = Math.max(rRect.top + 8, Math.min(rRect.bottom - 8, sRect.top + sRect.height / 2));
    return { x: rRect.left + rRect.width / 2, y: clickY };
  });
  await page.mouse.click(railVisiblePoint.x, railVisiblePoint.y);
  await expect(processRail).toHaveCount(0);
  await expect(process.locator('button[aria-expanded="false"]').first()).toBeVisible();

  // Collapsed process header must be anchored visibly near the top of the viewport (never lost above or jumped to 0).
  const headAfterFold = await process.evaluate((sec) => {
    const scroller = sec.closest('[role="log"]')!;
    const head = sec.querySelector('button[aria-expanded]')!;
    return {
      offset: head.getBoundingClientRect().top - scroller.getBoundingClientRect().top,
      scrollTop: scroller.scrollTop,
    };
  });
  expect(headAfterFold.scrollTop).toBeGreaterThan(0);
  expect(headAfterFold.offset).toBeGreaterThanOrEqual(0);
  expect(headAfterFold.offset).toBeLessThanOrEqual(80);
});

test('a scroll that follows a step opening is not taken back', async ({ page }) => {
  const turns = (name: string) => Array.from({ length: 10 }, (_, idx) => ([
    { kind: 'message' as const, id: `${name}-u-${idx}`, role: 'user' as const, text: `提问 ${idx + 1}`, truncated: false, turnId: `${name}-${idx}`, subagent: null },
    agentMessage(`${name}-a-${idx}`, `回答 ${idx + 1}：` + '足够长的正文让时间线可以滚动。'.repeat(8), { turnId: `${name}-${idx}` }),
  ])).flat();
  const steps = Array.from({ length: 4 }, (_, idx) => toolItem(`step-${idx}`, {
    title: `检查模块 ${idx + 1}`, toolKind: 'read', status: 'completed', turnId: 'work',
    content: [{ type: 'text', text: '详细日志输出行。\n'.repeat(8) }],
  }));
  await installAcpMock(page, { conversations: [snapshot({ id: 'a1', state: 'ready', timeline: [
    ...turns('before'),
    { kind: 'message' as const, id: 'work-u', role: 'user' as const, text: '检查模块', truncated: false, turnId: 'work', subagent: null },
    ...steps,
    { kind: 'turn' as const, id: 'work-end', turnId: 'work', reason: 'cancelled' as const },
    ...turns('after'),
  ] })] });
  await openWorkbench(page);
  const log = page.locator('[data-acp-body="a1"]').getByRole('log');
  const process = log.locator('[data-acp-process]').last();
  await process.scrollIntoViewIfNeeded();
  await expect(page.locator('[data-acp-jump-latest]')).toBeVisible();
  await process.locator('button[aria-expanded]').first().click();
  await expect(process.locator('[data-item-id="tool:step-0"]')).toBeVisible();

  // The step opens and the timeline scrolls before the next frame, so the scroll event arrives
  // while no frame has seen the new height yet. No wheel or key announces this scroll, as when a
  // selection is dragged past the edge, a touch glides on or assistive technology scrolls.
  const { grown, wanted, kept } = await process.evaluate(async (section) => {
    const scroller = section.closest<HTMLElement>('[role="log"]')!;
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    await frame(); await frame();
    const height = scroller.scrollHeight;
    section.querySelector<HTMLElement>('[data-item-id="tool:step-0"] button[aria-expanded]')!.click();
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
    const grown = scroller.scrollHeight - height;
    scroller.scrollTop += 240;
    const wanted = scroller.scrollTop;
    for (let count = 0; count < 4; count += 1) await frame();
    return { grown, wanted, kept: scroller.scrollTop };
  });
  expect(grown).toBeGreaterThan(50);
  expect(Math.abs(kept - wanted)).toBeLessThanOrEqual(1);
});

for (const { name, steps, running, atEnd, streaming, clicks } of [
  { name: 'at the end of a running turn', steps: 60, running: true, atEnd: true, streaming: false, clicks: 2 },
  { name: 'at the end while output streams', steps: 60, running: true, atEnd: true, streaming: true, clicks: 2 },
  { name: 'in the middle of an ended turn', steps: 60, running: false, atEnd: false, streaming: false, clicks: 1 },
  { name: 'three times over while output streams further down', steps: 130, running: false, atEnd: false, streaming: true, clicks: 3 },
]) test(`opening earlier steps keeps the first shown step in place: ${name}`, async ({ page }) => {
  const talk = (key: string, count: number) => Array.from({ length: count }, (_, idx) => ([
    { kind: 'message' as const, id: `${key}-u-${idx}`, role: 'user' as const, text: `提问 ${idx + 1}`, truncated: false, turnId: `${key}-${idx}`, subagent: null },
    agentMessage(`${key}-a-${idx}`, `回答 ${idx + 1}：` + '足够长的正文让时间线可以滚动。'.repeat(8), { turnId: `${key}-${idx}` }),
  ])).flat();
  const work = Array.from({ length: steps }, (_, idx) => (idx % 7 === 3
    ? { kind: 'message' as const, id: `think-${idx}`, role: 'thought' as const, text: '核对滚动位置。'.repeat(12), truncated: false, turnId: 'work', subagent: null }
    : toolItem(`step-${idx}`, { title: `检查模块 ${idx + 1}`, toolKind: 'read', status: 'completed', turnId: 'work' })));
  await installAcpMock(page, { conversations: [snapshot({ id: 'a1', state: running || streaming ? 'running' : 'ready', timeline: [
    ...talk('before', 8),
    { kind: 'message' as const, id: 'work-u', role: 'user' as const, text: '检查模块', truncated: false, turnId: 'work', subagent: null },
    ...work,
    ...(running ? [] : [{ kind: 'turn' as const, id: 'work-end', turnId: 'work', reason: 'end_turn' as const }, ...talk('after', 6)]),
  ] })] });
  await openWorkbench(page);
  const log = page.locator('[data-acp-body="a1"]').getByRole('log');
  const process = log.locator('[data-acp-process]').last();
  await process.locator('button[aria-expanded]').first().click();
  const earlier = process.locator('[data-acp-process-earlier]');
  await expect(earlier).toBeAttached();
  const latest = page.locator('[data-acp-jump-latest]');
  if (atEnd) {
    if (await latest.isVisible()) await latest.click();
    await expect(latest).toHaveCount(0);
    await expect.poll(() => log.evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop)).toBeLessThanOrEqual(1);
  } else {
    await earlier.evaluate((node) => {
      const scroller = node.closest<HTMLElement>('[role="log"]')!;
      scroller.scrollTop += node.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 150;
    });
    await expect(latest).toBeVisible();
  }

  const seen = await process.evaluate(async (section, args) => {
    const scroller = section.closest<HTMLElement>('[role="log"]')!;
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    const step = (id: string) => [...section.querySelectorAll<HTMLElement>('[data-item-id]')].find((node) => node.dataset.itemId === id)!;
    const host = window as any;
    let seq = 20;
    const stream = () => {
      if (!args.streaming) return;
      seq += 1;
      const { timeline } = host.__acpTest.conversations.find((item: any) => item.id === 'a1');
      host.__acpSessionState('a1', { seq, timeline: [...timeline.filter((item: any) => item.id !== 'late'), {
        kind: 'message', id: 'late', role: 'agent', text: '新的输出。\n\n'.repeat(seq - 18), truncated: false, turnId: args.running ? 'work' : 'late', subagent: null,
      }] });
    };
    const rounds: { added: number; drift: number }[] = [];
    for (let click = 0; click < args.clicks; click += 1) {
      await frame(); await frame();
      const button = section.querySelector<HTMLElement>('[data-acp-process-earlier]')!;
      const first = button.nextElementSibling as HTMLElement;
      const id = (first.dataset.itemId ?? first.querySelector<HTMLElement>('[data-item-id]')?.dataset.itemId)!;
      const top = step(id).getBoundingClientRect().top;
      const count = section.querySelectorAll('[data-item-id]').length;
      stream();
      button.click();
      let drift = 0;
      for (let turn = 0; turn < 8; turn += 1) {
        await frame();
        drift = Math.max(drift, Math.abs(step(id).getBoundingClientRect().top - top));
        stream();
      }
      rounds.push({ added: section.querySelectorAll('[data-item-id]').length - count, drift });
    }
    // The place that is held now is the new one: a scroll nothing announces stays where it went.
    scroller.scrollTop -= 120;
    const wanted = scroller.scrollTop;
    for (let turn = 0; turn < 4; turn += 1) { stream(); await frame(); }
    return { rounds, moved: Math.abs(scroller.scrollTop - wanted) };
  }, { running, streaming, clicks });
  expect(seen.rounds).toHaveLength(clicks);
  for (const round of seen.rounds) {
    expect(round.added).toBeGreaterThan(8);
    expect(round.drift).toBeLessThanOrEqual(2);
  }
  expect(seen.moved).toBeLessThanOrEqual(2);
  await expect(latest).toBeVisible();
});

test('the button after content points down to open and up to fold, and a row disclosure turns right to down', async ({ page }) => {
  const lines = (count: number, word: string) => Array.from({ length: count }, (_, index) => `${word} ${index + 1}`).join('\n');
  await installAcpMock(page, { conversations: [snapshot({
    id: 'a1',
    timeline: [
      { kind: 'message', id: 'u1', role: 'user', text: lines(60, '要求'), truncated: false, turnId: 'turn-1', subagent: null },
      toolItem('text', { title: 'npm run a', toolKind: 'execute', status: 'completed', turnId: 'turn-1', content: [{ type: 'text', text: lines(40, 'out'), truncated: false }] }),
      toolItem('term', { title: 'npm run b', toolKind: 'execute', status: 'completed', turnId: 'turn-1', content: [{ type: 'terminal', terminalId: 'term-1' }] }),
      agentMessage('reply', lines(124, '结论'), { turnId: 'turn-1' }),
      { kind: 'turn', id: 'end-1', reason: 'end_turn', turnId: 'turn-1' },
    ] as never,
    terminals: [{ terminalId: 'term-1', command: 'npm run b', cwd: null, output: lines(40, 'row'), truncated: false, exitStatus: { exitCode: 0, signal: null }, released: true }],
  } as never)] });
  await openWorkbench(page);
  const body = page.locator('[data-acp-body="a1"]');
  const process = body.locator('[data-acp-process] button[aria-expanded]').first();
  const turned = () => process.locator('svg').first().evaluate((node) => getComputedStyle(node).transform !== 'none');
  await expect(process.locator('svg').first()).toHaveAttribute('data-icon', 'chevronRight');
  expect(await turned()).toBe(false);
  await process.click();
  await expect.poll(turned).toBe(true);
  for (const id of ['text', 'term']) await body.locator(`[data-item-id="tool:${id}"] button[aria-expanded]`).first().click();

  for (const selector of ['[data-acp-user-expand]', '[data-acp-agent-fold]', '[data-acp-command-expand]', '[data-acp-terminal-expand]']) {
    const fold = body.locator(selector);
    await expect(fold).toHaveCount(1);
    if (await fold.getAttribute('aria-expanded') === 'true') await fold.click();
    await expect(fold).toHaveAttribute('aria-expanded', 'false');
    await expect(fold.locator('svg')).toHaveAttribute('data-icon', 'chevronDown');
    await fold.click();
    await expect(fold).toHaveAttribute('aria-expanded', 'true');
    await expect(fold.locator('svg')).toHaveAttribute('data-icon', 'chevronUp');
  }
  await expect(body.locator('[data-acp-agent-fold]')).toHaveText('收起内容');
});
