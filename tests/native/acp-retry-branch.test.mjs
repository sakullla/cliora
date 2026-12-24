import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  acpCanForkAt,
  acpRegenerateTarget,
  acpRetryTarget,
  buildBranchDraftFromMessage,
  collectRetryAttachmentNames,
  planResendAttachments,
  resolveRetryDegradation,
} from '../../src/features/sessions/acp/acpSummary.ts';

const SECRET_TOKEN = '{{cliora-secret:123e4567-e89b-12d3-a456-426614174000}}';

function makeSnapshot(timeline, overrides = {}) {
  return {
    id: 'acp-branch-1',
    directory: '/srv/demo-repo',
    info: { title: 'Investigate auth flow', updatedAt: null, usage: null },
    diagnostics: ['INTERNAL_DIAG=must-never-leak-into-branch-draft'],
    timeline,
    ...overrides,
  };
}

test('collectRetryAttachmentNames collects readable names and falls back by attachment type when unnamed', () => {
  assert.deepEqual(
    collectRetryAttachmentNames([
      { type: 'file', name: 'src/auth.ts', delivery: 'embedded' },
      { type: 'image', name: '  ', delivery: null },
      { type: 'audio', name: '', delivery: null },
      { type: 'file', name: '', delivery: 'link' },
    ], { image: '图片', audio: '音频', file: '文件' }),
    ['src/auth.ts', '图片', '音频', '文件'],
  );
  assert.deepEqual(
    collectRetryAttachmentNames([{ type: 'image', name: 'shot\u0007.png', delivery: null }]),
    ['shot␇.png'],
  );
});

test('acpRetryTarget captures attachmentNames for retryable last turns and ignores non-retryable or subagent turns', () => {
  const timeline = [
    {
      kind: 'message',
      id: 'u1',
      role: 'user',
      text: 'Analyze this screenshot and file',
      truncated: false,
      turnId: 'turn-1',
      subagent: null,
      attachments: [
        { type: 'image', name: 'crash.png', delivery: null },
        { type: 'file', name: 'src/app.ts', delivery: 'embedded' },
      ],
    },
    {
      kind: 'message',
      id: 'sub-u1',
      role: 'user',
      text: 'Subagent message must be skipped',
      truncated: false,
      turnId: 'turn-1',
      subagent: 'child-1',
    },
    { kind: 'turn', id: 'te-1', turnId: 'turn-1', reason: 'failed' },
  ];

  assert.deepEqual(acpRetryTarget(timeline), {
    turnItemId: 'te-1',
    text: 'Analyze this screenshot and file',
    hasAttachments: true,
    attachmentNames: ['crash.png', 'src/app.ts'],
  });

  // Attachment-only failed prompt is still a valid retry target.
  const attachmentOnly = [
    {
      kind: 'message',
      id: 'u2',
      role: 'user',
      text: '   ',
      truncated: false,
      turnId: 'turn-2',
      subagent: null,
      attachments: [{ type: 'image', name: '', delivery: null }],
    },
    { kind: 'turn', id: 'te-2', turnId: 'turn-2', reason: 'limit' },
  ];
  assert.deepEqual(acpRetryTarget(attachmentOnly, { typeLabels: { image: '图片', audio: '音频', file: '文件' } }), {
    turnItemId: 'te-2',
    text: '   ',
    hasAttachments: true,
    attachmentNames: ['图片'],
  });

  // Successful end_turn is not retryable.
  assert.equal(acpRetryTarget([
    timeline[0],
    { kind: 'turn', id: 'te-ok', turnId: 'turn-1', reason: 'end_turn' },
  ]), null);
});

test('resolveRetryDegradation prevents silent send when attachments are lost, and preserves direct send otherwise', () => {
  // Lost attachments + non-empty text -> refill input and warn with missing attachment names (never auto-send).
  assert.deepEqual(
    resolveRetryDegradation({
      text: 'Check this crash',
      hasAttachments: true,
      keptRecordItemCount: 0,
      sendItemCount: 0,
      attachmentNames: ['crash.png', 'src/app.ts'],
    }),
    {
      action: 'refill_and_warn',
      text: 'Check this crash',
      lostAttachmentNames: ['crash.png', 'src/app.ts'],
    },
  );

  // Lost attachments + empty text (attachment-only prompt) -> warn only, never send empty prompt.
  assert.deepEqual(
    resolveRetryDegradation({
      text: '  ',
      hasAttachments: true,
      keptRecordItemCount: 0,
      sendItemCount: 0,
      attachmentNames: ['crash.png'],
    }),
    {
      action: 'warn_only',
      lostAttachmentNames: ['crash.png'],
    },
  );

  // No attachments + non-empty text -> direct send.
  assert.deepEqual(
    resolveRetryDegradation({
      text: 'Plain prompt',
      hasAttachments: false,
      keptRecordItemCount: 0,
      sendItemCount: 0,
      attachmentNames: [],
    }),
    { action: 'send' },
  );

  // Attachments still held in memory -> direct send.
  assert.deepEqual(
    resolveRetryDegradation({
      text: 'With image [图片 1]',
      hasAttachments: true,
      keptRecordItemCount: 1,
      sendItemCount: 1,
      attachmentNames: ['crash.png'],
    }),
    { action: 'send' },
  );

  // User intentionally removed a restored attachment from the tray before retrying -> direct send (not lost).
  assert.deepEqual(
    resolveRetryDegradation({
      text: 'With image',
      hasAttachments: true,
      keptRecordItemCount: 1,
      sendItemCount: 0,
      attachmentNames: ['crash.png'],
    }),
    { action: 'send' },
  );

  // User removed the only attachment from an attachment-only restored prompt -> noop (do not send empty).
  assert.deepEqual(
    resolveRetryDegradation({
      text: '',
      hasAttachments: true,
      keptRecordItemCount: 1,
      sendItemCount: 0,
      attachmentNames: ['crash.png'],
    }),
    { action: 'noop' },
  );
});

test('buildBranchDraftFromMessage returns only original message text when branching from the first user turn', () => {
  const snapshot = makeSnapshot([
    {
      kind: 'message',
      id: 'u1',
      role: 'user',
      text: `First prompt with ${SECRET_TOKEN}`,
      truncated: false,
      turnId: 'turn-1',
      subagent: null,
    },
    {
      kind: 'message',
      id: 'a1',
      role: 'agent',
      text: 'Later assistant answer that must NOT appear',
      truncated: false,
      turnId: 'turn-1',
      subagent: null,
    },
  ]);

  const result = buildBranchDraftFromMessage(snapshot, 'u1', { locale: 'zh', toolName: 'Claude Code' });
  assert.equal(result.found, true);
  assert.equal(result.hasPriorContext, false);
  assert.equal(result.contextSummary, '');
  assert.equal(result.messageText, `First prompt with ${SECRET_TOKEN}`);
  assert.equal(result.draft, `First prompt with ${SECRET_TOKEN}`);
  assert.ok(!result.draft.includes('Later assistant answer'));
});

test('buildBranchDraftFromMessage includes strictly prior context, avoids duplicating target prompt, excludes future turns, and preserves secrets', () => {
  const snapshot = makeSnapshot([
    {
      kind: 'message',
      id: 'u1',
      role: 'user',
      text: `Turn 1 setup with ${SECRET_TOKEN}`,
      truncated: false,
      turnId: 'turn-1',
      subagent: null,
    },
    {
      kind: 'tool',
      id: 'tool-1',
      callId: 'c1',
      title: 'Edit src/auth.ts',
      toolKind: 'edit',
      status: 'completed',
      content: [
        {
          type: 'diff',
          path: '/srv/demo-repo/src/auth.ts',
          oldText: 'retry = 0\n',
          newText: 'retry = 3\n',
          truncated: false,
          change: 'modify',
          oldPath: null,
          isBinary: false,
          partial: false,
        },
      ],
      locations: [],
      rawInput: null,
      capabilities: [],
      turnId: 'turn-1',
      subagent: null,
      permission: null,
    },
    {
      kind: 'message',
      id: 'a1',
      role: 'agent',
      text: 'Updated retry count in src/auth.ts.',
      truncated: false,
      turnId: 'turn-1',
      subagent: null,
    },
    {
      kind: 'message',
      id: 'u2',
      role: 'user',
      text: 'Now refactor the token cache layer',
      truncated: false,
      turnId: 'turn-2',
      subagent: null,
    },
    {
      kind: 'message',
      id: 'a2',
      role: 'agent',
      text: 'Future reply in turn 2 must NOT appear',
      truncated: false,
      turnId: 'turn-2',
      subagent: null,
    },
    {
      kind: 'tool',
      id: 'tool-2',
      callId: 'c2',
      title: 'Edit src/future.ts',
      toolKind: 'edit',
      status: 'completed',
      content: [
        {
          type: 'diff',
          path: '/srv/demo-repo/src/future.ts',
          oldText: null,
          newText: 'export const future = true;\n',
          truncated: false,
          change: 'add',
          oldPath: null,
          isBinary: false,
          partial: false,
        },
      ],
      locations: [],
      rawInput: null,
      capabilities: [],
      turnId: 'turn-2',
      subagent: null,
      permission: null,
    },
  ]);

  const result = buildBranchDraftFromMessage(snapshot, 'u2', {
    locale: 'zh',
    toolName: 'Codex',
    branch: 'feat/auth',
  });

  assert.equal(result.found, true);
  assert.equal(result.hasPriorContext, true);
  assert.equal(result.messageText, 'Now refactor the token cache layer');

  // Prior context contains Turn 1 and src/auth.ts, but NEVER the target message or Turn 2 outcomes.
  assert.ok(result.contextSummary.includes(`Turn 1 setup with ${SECRET_TOKEN}`));
  assert.ok(result.contextSummary.includes('Updated retry count in src/auth.ts.'));
  assert.ok(result.contextSummary.includes('src/auth.ts'));
  assert.ok(!result.contextSummary.includes('Now refactor the token cache layer'));
  assert.ok(!result.contextSummary.includes('Future reply in turn 2'));
  assert.ok(!result.contextSummary.includes('src/future.ts'));
  assert.ok(!result.draft.includes('INTERNAL_DIAG'));

  // Target prompt appears exactly once, at the end of the draft.
  const occurrences = result.draft.split('Now refactor the token cache layer').length - 1;
  assert.equal(occurrences, 1);
  assert.ok(result.draft.endsWith('Now refactor the token cache layer'));

  // Tight maxChars bound still preserves secret placeholder integrity.
  const bounded = buildBranchDraftFromMessage(snapshot, 'u2', {
    locale: 'en',
    maxChars: 240,
  });
  assert.ok(bounded.draft.length <= 240);
  assert.ok(!/\{\{cliora-secret:[^}]*$/.test(bounded.draft), 'secret placeholder must never be half-cut');

  // Unknown message id or subagent-only message returns found: false.
  assert.equal(buildBranchDraftFromMessage(snapshot, 'missing-id').found, false);
  const subagentOnly = makeSnapshot([
    {
      kind: 'message',
      id: 'sub-msg',
      role: 'user',
      text: 'Child prompt',
      truncated: false,
      turnId: 'turn-1',
      subagent: 'sub-1',
    },
  ]);
  assert.equal(buildBranchDraftFromMessage(subagentOnly, 'sub-msg').found, false);
});

// ADR-4: edit and resend, and regenerate, fork at a prompt the agent named itself.

const user = (id, text, turnId, extra = {}) => ({ kind: 'message', id, role: 'user', text, truncated: false, turnId, subagent: null, ...extra });
const agent = (id, text, turnId) => ({ kind: 'message', id, role: 'agent', text, truncated: false, turnId, subagent: null });
const turnEnd = (id, turnId, reason) => ({ kind: 'turn', id, turnId, reason });

test('only a root user prompt the agent named is a fork point', () => {
  assert.equal(acpCanForkAt(user('agent-u-1', 'hi', 't1', { protocolBound: true })), true);
  assert.equal(acpCanForkAt(user('turn-1-user', 'hi', 't1')), false, 'a host-made id is not one the agent knows');
  assert.equal(acpCanForkAt(user('u', 'hi', 't1', { protocolBound: false })), false);
  assert.equal(acpCanForkAt(user('u', 'hi', 't1', { protocolBound: true, subagent: 'child' })), false);
  assert.equal(acpCanForkAt({ ...agent('m', 'reply', 't1'), protocolBound: true }), false);
});

test('regenerate is offered only for the latest end_turn turn; a failed turn keeps the retry', () => {
  const ended = [
    user('u1', '第一轮', 't1', { protocolBound: true }),
    agent('m1', '答一', 't1'),
    turnEnd('e1', 't1', 'end_turn'),
    user('u2', '第二轮', 't2', { protocolBound: true, attachments: [{ type: 'file', name: 'src/a.ts', delivery: 'embedded' }] }),
    agent('m2', '答二', 't2'),
    turnEnd('e2', 't2', 'end_turn'),
  ];
  assert.deepEqual(acpRegenerateTarget(ended), {
    turnItemId: 'e2',
    messageId: 'u2',
    text: '第二轮',
    attachments: [{ type: 'file', name: 'src/a.ts', delivery: 'embedded' }],
  });
  assert.equal(acpRetryTarget(ended), null, 'a normal end is not retried');

  for (const reason of ['failed', 'limit', 'unknown', 'cancelled', 'refusal']) {
    const timeline = [...ended.slice(0, -1), turnEnd('e2', 't2', reason)];
    assert.equal(acpRegenerateTarget(timeline), null, `${reason} 不提供重新生成`);
  }
  const failed = [...ended.slice(0, -1), turnEnd('e2', 't2', 'failed')];
  assert.equal(acpRetryTarget(failed)?.turnItemId, 'e2', '失败轮仍走重试');

  // Only the latest turn: an earlier normal end is never a target.
  assert.equal(acpRegenerateTarget([...ended, user('u3', '第三轮', 't3', { protocolBound: true })])?.turnItemId, 'e2');
  // The prompt must be one the agent named, of this turn, with text.
  const local = ended.map((item) => (item.id === 'u2' ? { ...item, protocolBound: undefined } : item));
  assert.equal(acpRegenerateTarget(local), null, '未经协议确认的消息不能作为分叉点');
  assert.equal(acpRegenerateTarget([turnEnd('e0', 't0', 'end_turn'), agent('m', 'x', 't1'), turnEnd('e1', 't1', 'end_turn')]), null);
  const blank = ended.map((item) => (item.id === 'u2' ? { ...item, text: '  ' } : item));
  assert.equal(acpRegenerateTarget(blank), null);
  assert.equal(acpRegenerateTarget([]), null);
});

test('a resend carries files and the media the host still holds, and names what is lost', () => {
  const labels = [
    { type: 'image', name: 'shot.png', delivery: null },
    { type: 'file', name: 'src/app.ts', delivery: 'embedded' },
    { type: 'image', name: 'image/png', delivery: null },
    { type: 'audio', name: 'audio/wav', delivery: null },
  ];
  const typeLabels = { image: '图片', audio: '音频', file: '文件' };
  assert.deepEqual(planResendAttachments(labels, { image: 2, audio: 1 }, typeLabels), { files: ['src/app.ts'], images: 2, audio: 1, lost: [] });
  assert.deepEqual(planResendAttachments(labels, { image: 1, audio: 0 }, typeLabels), { files: ['src/app.ts'], images: 1, audio: 0, lost: ['image/png', 'audio/wav'] });
  assert.deepEqual(planResendAttachments(labels, { image: 0, audio: 0 }, typeLabels), { files: ['src/app.ts'], images: 0, audio: 0, lost: ['shot.png', 'image/png', 'audio/wav'] });
  assert.deepEqual(planResendAttachments(undefined, { image: 3, audio: 3 }), { files: [], images: 0, audio: 0, lost: [] });
  // An unnamed attachment is named by its type.
  assert.deepEqual(planResendAttachments([{ type: 'image', name: '', delivery: null }], { image: 0, audio: 0 }, typeLabels).lost, ['图片']);
});
