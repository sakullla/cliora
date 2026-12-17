import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildAskUserSteps,
  buildElicitationSteps,
  computeAskUserProgress,
  countSubmittableRequests,
  isAskUserStepAnswered,
  isSupplementaryNoteField,
  partitionActionDockItems,
  resolveActiveStepKey,
  runBatchAskUserSubmit,
  shouldAutoAdvanceOnSingleSelect,
  validateAskUserSteps,
} from '../../src/features/sessions/acp/askUserModel.ts';
import { askUserCopy, formatBatchAskSummary } from '../../src/features/sessions/acp/askUserCopy.ts';
import { fieldAllowsOther, fieldChoices, validateForm } from '../../src/features/sessions/acp/composerModel.ts';

function formItem(id, requestId, properties, options = {}) {
  return {
    kind: 'elicitation',
    id,
    requestId,
    mode: 'form',
    message: options.message ?? '',
    requestedSchema: {
      type: 'object',
      properties,
      ...(options.required ? { required: options.required } : {}),
    },
    toolCallId: null,
    elicitationId: null,
    url: null,
    site: null,
    detail: null,
    decision: options.decision ?? 'pending',
    turnId: 'turn-1',
    subagent: options.subagent ?? null,
  };
}

function urlItem(id, requestId, options = {}) {
  return {
    kind: 'elicitation',
    id,
    requestId,
    mode: 'url',
    message: options.message ?? 'Open authorization page',
    requestedSchema: { properties: {} },
    toolCallId: null,
    elicitationId: options.elicitationId ?? 'url-1',
    url: options.url ?? 'https://example.test/auth',
    site: options.site ?? 'example.test',
    detail: null,
    decision: options.decision ?? 'pending',
    turnId: 'turn-1',
    subagent: null,
  };
}

function questionTool(id, requestId, title, optionsList, extra = {}) {
  return {
    kind: 'tool',
    id,
    callId: `call-${id}`,
    title,
    toolKind: 'other',
    status: 'pending',
    content: [],
    locations: [],
    rawInput: null,
    capabilities: [],
    turnId: 'turn-1',
    subagent: extra.subagent ?? null,
    permission: {
      userQuestion: true,
      requestId,
      turnId: 'turn-1',
      subject: extra.subject,
      description: extra.description,
      options: optionsList,
    },
  };
}

function permTool(id, requestId) {
  return {
    kind: 'tool',
    id,
    callId: `call-${id}`,
    title: `Run ${id}`,
    toolKind: 'execute',
    status: 'pending',
    content: [],
    locations: [],
    rawInput: null,
    capabilities: [],
    turnId: 'turn-1',
    subagent: null,
    permission: {
      requestId,
      turnId: 'turn-1',
      options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }],
    },
  };
}

function accessCard(id, requestId) {
  return {
    kind: 'access',
    id,
    accessKind: 'read',
    path: '/etc/hosts',
    detail: null,
    decision: 'pending',
    requestId,
    diff: null,
    turnId: 'turn-1',
    subagent: null,
    userPath: null,
  };
}

test('partitionActionDockItems separates AskUser items from ordinary permissions and access approvals', () => {
  const f1 = formItem('e1', 'req-e1', { env: { type: 'string', enum: ['a', 'b'] } });
  const p1 = permTool('t1', 'req-p1');
  const q1 = questionTool('q1', 'req-q1', 'Pick framework', [{ optionId: 'vue', name: 'Vue', kind: 'allow_once' }]);
  const a1 = accessCard('a1', 'req-a1');
  const u1 = urlItem('u1', 'req-u1');

  const part = partitionActionDockItems([f1, p1, q1, a1, u1]);
  assert.deepEqual(part.askItems.map((item) => item.id), ['e1', 'q1', 'u1']);
  assert.deepEqual(part.approvalItems.map((item) => item.id), ['t1', 'a1']);
});

test('buildElicitationSteps pairs primary choice fields with supplementary note fields without dropping unrelated fields', () => {
  const singleWithNote = formItem('e1', 'req-1', {
    env: {
      type: 'string',
      title: '目标环境',
      description: '决定灰度流量与配置集群',
      oneOf: [
        { const: 'staging', title: '预发环境', description: '先在预发验证' },
        { const: 'prod', title: '生产环境', description: '直接全量上线' },
      ],
    },
    note: { type: 'string', title: '发布备注' },
  }, { message: '请选择发布环境', required: ['env'] });

  const steps1 = buildElicitationSteps(singleWithNote);
  assert.equal(steps1.length, 1);
  assert.equal(steps1[0].kind, 'form-field');
  assert.equal(steps1[0].primaryField?.name, 'env');
  assert.equal(steps1[0].noteField?.name, 'note');
  assert.equal(steps1[0].noteField?.label, '发布备注');
  assert.equal(steps1[0].title, '目标环境');
  assert.equal(steps1[0].promptMessage, '请选择发布环境');
  assert.equal(steps1[0].description, '决定灰度流量与配置集群');
  assert.equal(steps1[0].isSingleChoice, true);
  assert.equal(steps1[0].hasRequiredNote, false);
  assert.equal(steps1[0].canAutoAdvance, true);

  // Required supplementary note prevents auto-advance.
  const requiredNote = formItem('e2', 'req-2', {
    plan: { type: 'string', title: '方案', enum: ['A', 'B'] },
    extra: { type: 'string', title: 'Additional answer or note' },
  }, { required: ['plan', 'extra'] });
  const steps2 = buildElicitationSteps(requiredNote);
  assert.equal(steps2.length, 1);
  assert.equal(steps2[0].noteField?.name, 'extra');
  assert.equal(steps2[0].hasRequiredNote, true);
  assert.equal(steps2[0].canAutoAdvance, false);

  // Multi-field schema pairs each question with its note and keeps plain text fields separate.
  const multi = formItem('e3', 'req-3', {
    q1: { type: 'string', title: 'Q1 存储', enum: ['sqlite', 'postgres'] },
    q1_note: { type: 'string', title: '补充说明' },
    q2: { type: 'array', title: 'Q2 平台', items: { type: 'string', enum: ['mac', 'win'] } },
    q3: { type: 'string', title: 'Q3 仓库名称' },
    q4: { type: 'string', title: 'Q4 简介' },
  }, { required: ['q1', 'q2', 'q3'] });
  const steps3 = buildElicitationSteps(multi);
  assert.deepEqual(
    steps3.map((s) => [s.primaryField?.name, s.noteField?.name ?? null, s.canAutoAdvance]),
    [
      ['q1', 'q1_note', true],
      ['q2', null, false],
      ['q3', null, false],
      ['q4', null, false],
    ],
  );

  // Unpaired note check: two text fields do not heuristically fold together unless explicitly labeled boilerplate.
  assert.equal(isSupplementaryNoteField('description', { type: 'string', title: '项目简介' }, false, { inputKind: 'text' }), false);
  assert.equal(isSupplementaryNoteField('email', { type: 'string', format: 'email', title: 'note' }, false, { inputKind: 'single' }), false);

  // Empty schema still yields a single confirmable step.
  const emptySteps = buildElicitationSteps(formItem('e-empty', 'req-empty', {}, { message: '确认继续？' }));
  assert.equal(emptySteps.length, 1);
  assert.equal(emptySteps[0].primaryField, null);
  assert.equal(emptySteps[0].title, '确认继续？');

  // Single untitled field whose prompt message matches preceding agent text still uses copy.message as step title (not raw key).
  const untitledRedundant = formItem('e-untitled', 'req-untitled', {
    target_env: { type: 'string', enum: ['staging', 'prod'] },
  }, { message: '请选择目标部署环境' });
  const untitledSteps = buildElicitationSteps(untitledRedundant, '我已检查完配置。\n请选择目标部署环境');
  assert.equal(untitledSteps.length, 1);
  assert.equal(untitledSteps[0].title, '请选择目标部署环境');
  assert.equal(untitledSteps[0].promptMessage, null);
});

test('buildAskUserSteps flattens concurrent elicitations, URL prompts, and userQuestions in timeline order', () => {
  const f1 = formItem('e1', 'req-e1', {
    a: { type: 'string', title: '第一题', enum: ['x', 'y'] },
    b: { type: 'string', title: '第二题', enum: ['m', 'n'] },
  }, { required: ['a', 'b'] });
  const q1 = questionTool('q1', 'req-q1', '第三题', [
    { optionId: 'o1', name: '选项一', kind: 'allow_once' },
    { optionId: 'o2', name: '选项二', kind: 'allow_once' },
  ], { subject: '请选择默认分支', description: '用于初始化工作树' });
  const u1 = urlItem('u1', 'req-u1');

  const steps = buildAskUserSteps([f1, q1, u1]);
  assert.deepEqual(
    steps.map((s) => [s.kind, s.requestId, s.stepKey]),
    [
      ['form-field', 'req-e1', 'req-e1::a'],
      ['form-field', 'req-e1', 'req-e1::b'],
      ['question', 'req-q1', 'req-q1::__question'],
      ['url', 'req-u1', 'req-u1::__url'],
    ],
  );
  assert.equal(countSubmittableRequests(steps), 2);
  assert.equal(shouldAutoAdvanceOnSingleSelect(steps[0], 0, steps.length), true);
  assert.equal(shouldAutoAdvanceOnSingleSelect(steps[2], 2, steps.length), true);
  assert.equal(shouldAutoAdvanceOnSingleSelect(steps[3], 3, steps.length), false);
  // Single-step card never auto-advances.
  assert.equal(shouldAutoAdvanceOnSingleSelect(steps[0], 0, 1), false);
});

test('computeAskUserProgress and validateAskUserSteps track current/answered/unanswered/missing states and locate first missing step', () => {
  const f1 = formItem('e1', 'req-e1', {
    env: { type: 'string', title: '环境', enum: ['staging', 'prod'] },
    region: { type: 'string', title: '区域', enum: ['us', 'eu'] },
  }, { required: ['env', 'region'] });
  const q1 = questionTool('q1', 'req-q1', '策略', [
    { optionId: 'fast', name: '快速', kind: 'allow_once' },
    { optionId: 'safe', name: '保守', kind: 'allow_once' },
  ]);
  const steps = buildAskUserSteps([f1, q1]);

  // Only step 2 answered so far: step 1 and step 3 are unanswered.
  const drafts = { 'req-e1': { env: '', region: 'eu' } };
  const qDrafts = {};
  assert.equal(isAskUserStepAnswered(steps[0], drafts, qDrafts), false);
  assert.equal(isAskUserStepAnswered(steps[1], drafts, qDrafts), true);
  assert.equal(isAskUserStepAnswered(steps[2], drafts, qDrafts), false);

  const invalid = validateAskUserSteps(steps, drafts, qDrafts);
  assert.equal(invalid.valid, false);
  assert.equal(invalid.firstMissingStepKey, 'req-e1::env');
  assert.equal(invalid.missingStepCount, 2);
  assert.deepEqual(invalid.missingQuestionIds, ['req-q1']);

  const progressMissing = computeAskUserProgress(
    steps,
    'req-e1::env',
    drafts,
    qDrafts,
    invalid.errorsByRequest,
    new Set(invalid.missingQuestionIds),
  );
  assert.equal(progressMissing.total, 3);
  assert.equal(progressMissing.answered, 1);
  assert.equal(progressMissing.missing, 2);
  assert.equal(progressMissing.allAnswered, false);
  assert.deepEqual(
    progressMissing.steps.map((s) => [s.index, s.current, s.state]),
    [
      [0, true, 'missing'],
      [1, false, 'answered'],
      [2, false, 'missing'],
    ],
  );

  // Fill remaining answers -> valid serial submission plan.
  const filledDrafts = { 'req-e1': { env: 'staging', region: 'eu' } };
  const filledQuestions = { 'req-q1': 'safe' };
  const valid = validateAskUserSteps(steps, filledDrafts, filledQuestions);
  assert.equal(valid.valid, true);
  assert.equal(valid.missingStepCount, 0);
  assert.deepEqual(valid.plan, [
    { kind: 'elicitation', requestId: 'req-e1', itemId: 'e1', content: { env: 'staging', region: 'eu' } },
    { kind: 'question', requestId: 'req-q1', itemId: 'q1', optionId: 'safe' },
  ]);

  const progressDone = computeAskUserProgress(steps, 'req-q1::__question', filledDrafts, filledQuestions);
  assert.equal(progressDone.answered, 3);
  assert.equal(progressDone.allAnswered, true);

  // resolveActiveStepKey stays on current when live and clamps gracefully when removed.
  assert.equal(resolveActiveStepKey(steps, 'req-e1::region', 0), 'req-e1::region');
  assert.equal(resolveActiveStepKey(steps.slice(0, 2), 'req-q1::__question', 2), 'req-e1::region');
  assert.equal(resolveActiveStepKey([], 'req-e1::env', 0), null);
});

test('runBatchAskUserSubmit executes serially, skips expired requests, and isolates failures without dropping remaining items', async () => {
  const plan = [
    { kind: 'elicitation', requestId: 'req-1', itemId: 'e1', content: { env: 'staging' } },
    { kind: 'elicitation', requestId: 'req-2', itemId: 'e2', content: { mode: 'fast' } },
    { kind: 'question', requestId: 'req-3', itemId: 'q3', optionId: 'opt-a' },
    { kind: 'question', requestId: 'req-4', itemId: 'q4', optionId: 'opt-b' },
  ];

  const livePending = new Set(['req-1', 'req-2', 'req-3', 'req-4']);
  const log = [];
  const failedHooks = [];
  let inFlight = 0;
  let maxConcurrent = 0;

  const result = await runBatchAskUserSubmit(plan, {
    isStillPending: (id) => livePending.has(id),
    onBeforeSubmit: (id) => log.push(`before:${id}`),
    onSubmitFailed: (id) => failedHooks.push(id),
    respondElicitation: async (id, action, content) => {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      log.push(`elic:${id}:${action}:${JSON.stringify(content)}`);
      await new Promise((resolve) => setTimeout(resolve, 4));
      try {
        if (id === 'req-1') {
          // While req-1 finishes, req-2 expires asynchronously.
          livePending.delete('req-1');
          livePending.delete('req-2');
          return;
        }
        livePending.delete(id);
      } finally {
        inFlight -= 1;
      }
    },
    answerQuestion: async (id, optionId) => {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      log.push(`q:${id}:${optionId}`);
      await new Promise((resolve) => setTimeout(resolve, 4));
      try {
        if (id === 'req-3') throw new Error('RPC timeout');
        livePending.delete(id);
      } finally {
        inFlight -= 1;
      }
    },
  });

  assert.equal(maxConcurrent, 1, 'batch AskUser submit must run strictly serially');
  assert.deepEqual(result, {
    total: 4,
    succeeded: 2,
    expired: 1,
    failed: 1,
    succeededIds: ['req-1', 'req-4'],
    expiredIds: ['req-2'],
    failedIds: ['req-3'],
    failedErrors: ['RPC timeout'],
  });
  assert.deepEqual(failedHooks, ['req-3']);
  assert.deepEqual(log, [
    'before:req-1',
    'elic:req-1:accept:{"env":"staging"}',
    'before:req-3',
    'q:req-3:opt-a',
    'before:req-4',
    'q:req-4:opt-b',
  ]);

  const zhSummary = formatBatchAskSummary(askUserCopy('zh-CN'), result);
  assert.match(zhSummary, /已提交 2 项/);
  assert.match(zhSummary, /跳过 1 项已过期/);
  assert.match(zhSummary, /1 项失败/);
  assert.match(zhSummary, /草稿已保留/);

  const enSummary = formatBatchAskSummary(askUserCopy('en-US'), result);
  assert.match(enSummary, /2 submitted/);
  assert.match(enSummary, /1 expired/);
  assert.match(enSummary, /1 failed/);
  assert.match(enSummary, /Drafts for remaining questions were kept/);
});

test('fieldAllowsOther, fieldChoices, and validateAskUserSteps preserve custom Other input across single and multi-question forms', () => {
  const anyOfField = {
    type: 'string',
    title: 'Target environment',
    anyOf: [
      { const: 'staging', title: 'Staging' },
      { const: 'prod', title: 'Production' },
      { type: 'string', title: 'Other' },
    ],
  };
  assert.deepEqual(fieldAllowsOther(anyOfField), { allowed: true, label: 'Other' });
  // Free-text branch must not leak as a bogus "undefined" choice.
  assert.deepEqual(fieldChoices(anyOfField), [
    { value: 'staging', title: 'Staging', description: null },
    { value: 'prod', title: 'Production', description: null },
  ]);

  const allowOtherField = {
    type: 'string',
    title: 'Database driver',
    enum: ['postgres', 'sqlite'],
    allowOther: true,
  };
  assert.deepEqual(fieldAllowsOther(allowOtherField), { allowed: true, label: null });

  const strictField = {
    type: 'string',
    title: 'Strict enum',
    enum: ['a', 'b'],
  };
  assert.deepEqual(fieldAllowsOther(strictField), { allowed: false, label: null });
  assert.equal(validateForm({ properties: { strict: strictField }, required: ['strict'] }, { strict: 'custom' }).content, null);

  // Multi-question elicitation with custom Other values in both steps preserves verbatim text.
  const multi = formItem('el-other', 'req-other', {
    target: anyOfField,
    driver: allowOtherField,
  }, { required: ['target', 'driver'], message: 'Clarify deployment' });
  const steps = buildAskUserSteps([multi]);
  assert.equal(steps.length, 2);

  const customDrafts = {
    'req-other': { target: 'canary-eu-west', driver: 'duckdb' },
  };
  assert.equal(isAskUserStepAnswered(steps[0], customDrafts, {}), true);
  assert.equal(isAskUserStepAnswered(steps[1], customDrafts, {}), true);

  const validated = validateAskUserSteps(steps, customDrafts, {});
  assert.equal(validated.valid, true);
  assert.deepEqual(validated.plan, [{
    kind: 'elicitation',
    requestId: 'req-other',
    itemId: 'el-other',
    content: { target: 'canary-eu-west', driver: 'duckdb' },
  }]);

  // Empty custom Other on required field still fails validation cleanly.
  const emptyDrafts = { 'req-other': { target: '   ', driver: 'duckdb' } };
  const invalid = validateAskUserSteps(steps, emptyDrafts, {});
  assert.equal(invalid.valid, false);
  assert.equal(invalid.firstMissingStepKey, 'req-other::target');
});
