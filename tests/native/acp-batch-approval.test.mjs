import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  collectBatchablePermissions,
  findOnceAllowOption,
  findOnceRejectOption,
  isOrdinaryPermissionItem,
  runBatchApproval,
} from '../../src/features/sessions/acp/acpBatchApproval.ts';

function toolPermission(id, requestId, options, overrides = {}) {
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
      options,
      ...overrides,
    },
  };
}

const STANDARD_OPTIONS = [
  { optionId: 'opt-allow-once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'opt-allow-always', name: 'Allow always', kind: 'allow_always' },
  { optionId: 'opt-reject-once', name: 'Reject once', kind: 'reject_once' },
];

test("batch approval matches only unambiguous allow_once/reject_once and executes serially with failure isolation", async () => {
  // findOnceAllowOption and findOnceRejectOption strictly match only allow_once and reject_once
  (() => {
  const mixed = [
    { optionId: 'a1', name: 'Allow always', kind: 'allow_always' },
    { optionId: 'a2', name: 'Allow for session', kind: 'allow_session' },
    { optionId: 'a3', name: 'Allow generic', kind: 'allow' },
    { optionId: 'a4', name: 'Unknown', kind: 'unknown' },
    { optionId: 'r1', name: 'Reject always', kind: 'reject_always' },
    { optionId: 'r2', name: 'Reject session', kind: 'reject_session' },
  ];
  assert.equal(findOnceAllowOption(mixed), null);
  assert.equal(findOnceRejectOption(mixed), null);

  assert.equal(findOnceAllowOption(STANDARD_OPTIONS)?.optionId, 'opt-allow-once');
  assert.equal(findOnceRejectOption(STANDARD_OPTIONS)?.optionId, 'opt-reject-once');

  // Empty optionId is rejected even if kind matches.
  assert.equal(findOnceAllowOption([{ optionId: '', name: 'Empty', kind: 'allow_once' }]), null);
  assert.equal(findOnceRejectOption([{ optionId: '', name: 'Empty', kind: 'reject_once' }]), null);

  // Ambiguous multiple allow_once / reject_once options must return null so they stay individual.
  assert.equal(findOnceAllowOption([
    { optionId: 'a-1', name: 'Run read-only', kind: 'allow_once' },
    { optionId: 'a-2', name: 'Run with write', kind: 'allow_once' },
  ]), null);
  assert.equal(findOnceRejectOption([
    { optionId: 'r-1', name: 'Reject quietly', kind: 'reject_once' },
    { optionId: 'r-2', name: 'Reject and abort', kind: 'reject_once' },
  ]), null);
  })();

  // collectBatchablePermissions requires >=2 ordinary permissions and excludes access, questions, elicitations, and lasting-only permissions
  (() => {
  // Single ordinary permission -> no batch bar.
  const single = collectBatchablePermissions([
    toolPermission('t1', 'req-1', STANDARD_OPTIONS),
  ]);
  assert.equal(single.hasBatchActions, false);
  assert.equal(single.canBatchAllow, false);
  assert.equal(single.canBatchReject, false);
  assert.equal(single.eligibleCount, 0);

  // Mixed dock: 2 ordinary permissions + 1 directory access + 1 AskUser question + 1 elicitation + 1 always-only permission.
  const accessItem = {
    kind: 'access',
    id: 'acc-1',
    accessKind: 'read',
    path: '/etc/hosts',
    decision: 'pending',
    requestId: 'req-acc-1',
    turnId: 'turn-1',
    subagent: null,
  };
  const askQuestionItem = toolPermission(
    't-q',
    'req-q-1',
    [{ optionId: 'q1', name: 'Option A', kind: 'allow_once' }],
    { userQuestion: true },
  );
  const elicitationItem = {
    kind: 'elicitation',
    id: 'el-1',
    mode: 'form',
    message: 'Enter config',
    requestedSchema: { properties: {} },
    toolCallId: null,
    elicitationId: null,
    url: null,
    site: null,
    detail: null,
    decision: 'pending',
    requestId: 'req-el-1',
    turnId: 'turn-1',
    subagent: null,
  };
  const lastingOnlyPermission = toolPermission('t-lasting', 'req-lasting', [
    { optionId: 'always-id', name: 'Always allow', kind: 'allow_always' },
    { optionId: 'session-id', name: 'Session allow', kind: 'allow_session' },
    { optionId: 'reject-always-id', name: 'Always reject', kind: 'reject_always' },
  ]);

  assert.equal(isOrdinaryPermissionItem(accessItem), false);
  assert.equal(isOrdinaryPermissionItem(askQuestionItem), false);
  assert.equal(isOrdinaryPermissionItem(elicitationItem), false);
  assert.equal(isOrdinaryPermissionItem(lastingOnlyPermission), true);

  const plan = collectBatchablePermissions([
    toolPermission('t1', 'req-1', STANDARD_OPTIONS),
    accessItem,
    askQuestionItem,
    elicitationItem,
    lastingOnlyPermission,
    toolPermission('t2', 'req-2', [
      { optionId: 'allow-2', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'reject-2', name: 'Reject once', kind: 'reject_once' },
    ]),
    // Duplicate requestId should be ignored.
    toolPermission('t2-dup', 'req-2', STANDARD_OPTIONS),
  ]);

  assert.equal(plan.hasBatchActions, true);
  assert.equal(plan.canBatchAllow, true);
  assert.equal(plan.canBatchReject, true);
  assert.equal(plan.eligibleCount, 2);
  assert.deepEqual(
    plan.allowOnce.map((entry) => [entry.requestId, entry.optionId]),
    [['req-1', 'opt-allow-once'], ['req-2', 'allow-2']],
  );
  assert.deepEqual(
    plan.rejectOnce.map((entry) => [entry.requestId, entry.optionId]),
    [['req-1', 'opt-reject-once'], ['req-2', 'reject-2']],
  );
  })();

  // collectBatchablePermissions enables reject-only batch when only reject_once has >=2 items
  (() => {
  const plan = collectBatchablePermissions([
    toolPermission('t1', 'req-1', [
      { optionId: 'always-1', name: 'Allow always', kind: 'allow_always' },
      { optionId: 'reject-1', name: 'Reject once', kind: 'reject_once' },
    ]),
    toolPermission('t2', 'req-2', [
      { optionId: 'once-2', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'reject-2', name: 'Reject once', kind: 'reject_once' },
    ]),
  ]);

  assert.equal(plan.canBatchAllow, false);
  assert.equal(plan.canBatchReject, true);
  assert.equal(plan.hasBatchActions, true);
  assert.equal(plan.eligibleCount, 2);
  })();

  // runBatchApproval submits serially, skips expired entries in real time, and isolates failures
  await (async() => {
  const plan = [
    { itemId: 'i1', requestId: 'req-1', optionId: 'opt-1', title: 'Tool 1' },
    { itemId: 'i2', requestId: 'req-2', optionId: 'opt-2', title: 'Tool 2' },
    { itemId: 'i3', requestId: 'req-3', optionId: 'opt-3', title: 'Tool 3' },
    { itemId: 'i4', requestId: 'req-4', optionId: 'opt-4', title: 'Tool 4' },
  ];

  const livePending = new Set(['req-1', 'req-2', 'req-3', 'req-4']);
  const submitted = [];
  const failedHooks = [];
  let activeInFlight = 0;
  let maxConcurrent = 0;

  const result = await runBatchApproval(plan, {
    isStillPending: (id) => livePending.has(id),
    onBeforeSubmit: (id) => submitted.push(`before:${id}`),
    onSubmitFailed: (id) => failedHooks.push(id),
    answer: async (id, optionId) => {
      activeInFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, activeInFlight);
      submitted.push(`answer:${id}:${optionId}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      try {
        if (id === 'req-1') {
          // While req-1 finishes, req-2 expires asynchronously before batch reaches it.
          livePending.delete('req-1');
          livePending.delete('req-2');
          return;
        }
        if (id === 'req-3') {
          throw new Error('permission RPC timeout');
        }
        livePending.delete(id);
      } finally {
        activeInFlight -= 1;
      }
    },
  });

  assert.equal(maxConcurrent, 1, 'batch approval must execute strictly serially');
  assert.deepEqual(result, {
    total: 4,
    succeeded: 2,
    expired: 1,
    failed: 1,
    failedErrors: ['unknown'],
    entries: plan.map((item, index) => ({ ...item, outcome: ['succeeded', 'expired', 'unknown', 'succeeded'][index] })),
  });
  assert.deepEqual(submitted, [
    'before:req-1',
    'answer:req-1:opt-1',
    'before:req-3',
    'answer:req-3:opt-3',
    'before:req-4',
    'answer:req-4:opt-4',
  ]);
  assert.deepEqual(failedHooks, ['req-3']);
  })();

  // collectBatchablePermissions excludes ambiguous multi-allow_once permissions from batch allow
  (() => {
  const plan = collectBatchablePermissions([
    toolPermission('t1', 'req-1', [
      { optionId: 'a-1', name: 'Allow mode A', kind: 'allow_once' },
      { optionId: 'a-2', name: 'Allow mode B', kind: 'allow_once' },
      { optionId: 'r-1', name: 'Reject once', kind: 'reject_once' },
    ]),
    toolPermission('t2', 'req-2', STANDARD_OPTIONS),
  ]);

  assert.equal(plan.canBatchAllow, false);
  assert.equal(plan.allowOnce.length, 1);
  assert.equal(plan.canBatchReject, true);
  assert.equal(plan.rejectOnce.length, 2);
  })();
});

test("batch approval and always-allow rule entries never bind single-key shortcuts or auto-save rules (ADR-9)", () => {
  // AcpAskUserDock batch buttons never bind single-key shortcuts and mountedRef resets on StrictMode remount
  (() => {
  const dockSource = readFileSync(new URL('../../src/features/sessions/acp/AcpAskUserDock.tsx', import.meta.url), 'utf8');
  // Match each button on its own. The dock's minimize button advertises Esc.
  const buttons = dockSource.match(/<button\b[\s\S]*?<\/button>/g) ?? [];
  const allowMatch = buttons.find(button => button.includes('data-acp-batch-allow=""'));
  const rejectMatch = buttons.find(button => button.includes('data-acp-batch-reject=""'));
  assert.ok(allowMatch, 'AcpAskUserDock should render data-acp-batch-allow button');
  assert.ok(rejectMatch, 'AcpAskUserDock should render data-acp-batch-reject button');
  for (const snippet of [allowMatch, rejectMatch]) {
    assert.equal(/aria-keyshortcuts|data-shortcut/.test(snippet), false, 'batch button must not bind single-key shortcuts');
  }
  assert.match(
    dockSource,
    /useEffect\(\(\)\s*=>\s*\{\s*mountedRef\.current\s*=\s*true;\s*return\s*\(\)\s*=>\s*\{\s*mountedRef\.current\s*=\s*false;\s*\};\s*\},\s*\[\]\)/,
    'mountedRef must reset to true in mount effect for React StrictMode remount compatibility',
  );
  })();

  // a rule candidate never changes what a batch approves (ADR-9)
  (() => {
  const candidate = { ruleCandidate: { toolKind: 'execute', commandPrefix: 'cargo test', label: 'cargo test' } };
  const withRules = collectBatchablePermissions([
    toolPermission('t1', 'req-1', STANDARD_OPTIONS, candidate),
    toolPermission('t2', 'req-2', STANDARD_OPTIONS, candidate),
  ]);
  const withoutRules = collectBatchablePermissions([
    toolPermission('t1', 'req-1', STANDARD_OPTIONS),
    toolPermission('t2', 'req-2', STANDARD_OPTIONS),
  ]);
  assert.deepEqual(withRules.allowOnce.map((entry) => entry.optionId), withoutRules.allowOnce.map((entry) => entry.optionId));
  // A batch answers allow-once; it never saves a rule.
  assert.ok(withRules.allowOnce.every((entry) => entry.optionId === 'opt-allow-once'));
  const batchSource = readFileSync(new URL('../../src/features/sessions/acp/acpBatchApproval.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(batchSource, /ruleCandidate|addPermissionRule|onAllowAlways/);
  })();

  // the "always allow" rule entry is a secondary menu item with no single-key shortcut (ADR-9)
  (() => {
  const cardSource = readFileSync(new URL('../../src/features/sessions/acp/AcpPermissionCard.tsx', import.meta.url), 'utf8');
  const nodes = cardSource.match(/function permissionMenuNodes\([\s\S]*?\n}\n/)?.[0];
  const rule = nodes?.slice(nodes.indexOf('if (candidate)'));
  const more = cardSource.match(/<AcpMoreMenu[\s\S]*?\/>;/)?.[0];
  assert.ok(rule?.includes("'data-permission-always-rule'") && more?.includes("'data-permission-more'"), 'the card renders the ⋯ trigger and the rule item');
  for (const snippet of [rule, more]) {
    assert.equal(/aria-keyshortcuts|data-shortcut|shortcut:/.test(snippet), false, 'the rule entry must not bind a single key');
  }
  // Only a request the host offered a rule for shows it, and only after the entries that save nothing.
  assert.match(cardSource, /candidate: onAllowAlways \? request\.ruleCandidate \?\? null : null/);
  assert.ok(nodes.indexOf("id: 'permission-dismiss'") < nodes.indexOf("id: 'permission-always-rule'"));
  })();
});
