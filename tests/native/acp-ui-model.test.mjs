import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  acpHasTopLevelTimelinePlan,
  applyAcpEvent,
  applyAcpEvents,
} from '../../src/features/sessions/acpSession.ts';
import {
  GROUPABLE_TOOL_KINDS,
  agentHeadIds,
  buildSegments,
  createSegmentBuilder,
  groupIdByItem,
  locateTimelineAnchor,
  parseAutoApprovalNotice,
  processEntries,
  processItemKind,
  stepSummaryShown,
  groupTimelineItems,
  isGroupableTool,
  segmentFirstItemId,
  segmentKey,
  segmentOptions,
  summarizeProcess,
  summarizeToolGroupKinds,
  toolGroupIdByItem,
} from '../../src/features/sessions/acp/timelineModel.ts';
import {
  DIFF_EXACT_LINE_LIMIT,
  estimateDiffStats,
  extractChangedFiles,
  filterChangedFiles,
  summarizeChangedFiles,
} from '../../src/features/sessions/acp/changedFilesModel.ts';
import {
  searchAcpTimeline,
  splitMatchRuns,
} from '../../src/features/sessions/acp/acpSearch.ts';
import {
  acpSettings, binarySwitchInfo, composerAttachmentsFromDraft, composerPlaceholder, countActiveOverflowSettings, customSettingControlKind, distinguishingLabels, draftAttachmentsOf, draftReferences, draftTokens, fieldChoices,
  fileReferenceTag, filesUnavailableKey, findFileReferences, findImageReferences, submittedAttachmentText, submittedFileText, submittedImageText, fuzzyMatch, imageAttachmentLabel, imageReferenceTag,
  inlineSettingBudget, insertFileReference, insertImageReference, isBinarySwitchSetting, isGenericImageName, isGenericSettingValue,
  isPrimarySettingCategory, isSettingOverflowActive, listboxPlacement, mentionOptions, nextFileIndex, nextImageIndex,
  normalizeElicitationCopy, normalizeElicitationField, numberedFileName, numberedImageName, partitionAcpSettings, remapFileReferences, removeFileReference, removeImageReference,
  removeReference, selectableRows, settingInlineLabel, settingLabel, settingRows, settingTriggerLabel, stripFileReferences, typeaheadRow,
} from '../../src/features/sessions/acp/composerModel.ts';
import { composerAttachments } from '../../src/features/sessions/acp/acpQueue.ts';
import {
  ACP_WAITED_AFTER_MS, activityCommandTitle, acpRunPhase, classifyAcpMessage, cleanCommandTitle, displayPath,
  elicitationResolvedSummary, elicitationResolvedTitleKey, formatTokens, inlineRuns, isAskUserItem,
  isGenericElicitationPlaceholder, normalizePlanStatus, parseSessionMessageMeta, pendingApprovalItems,
  pendingAskUserItems, planStatusIcon, planStatusKey, previewText, shortSessionId, stripOuterCodeFence,
  usageLevel, visibleMessageText, waitedSpan,
} from '../../src/features/sessions/acp/acpView.ts';
import {
  HIGHLIGHT_MAX_CODE_CHARS,
  HIGHLIGHT_RUN_LIMIT,
  TIMELINE_SIZES_LIMIT,
  VIEW_MEMORY_LIMIT,
  clearAcpRenderCache,
  hasAcpRenderCache,
  readHighlight,
  readTimelineSizes,
  writeTimelineAnchor,
  writeTimelineSizes,
  readViewMemory,
  toolBodyPropsEqual,
  toolBodySnapshotEqual,
  writeHighlight,
  writeViewMemory,
} from '../../src/features/sessions/acp/acpRenderCache.ts';

test('only the final generated legacy map of a user image message is hidden', () => {
  const read = (text, count, role = 'user') => visibleMessageText({
    role, text, attachments: Array.from({ length: count }, () => ({ type: 'image' })),
  });
  const map = 'Attached images: #1 [Image 2] · #2 [Image 3] (Image 3 · my photo.jpg)';
  assert.equal(read('Compare [Image 2]\r\n\r\n' + map, 2), 'Compare [Image 2]');
  assert.equal(read(map, 2), '');
  assert.equal(read(map, 1), map);
  assert.equal(read(map, 2, 'agent'), map);
  const note = '请保留\n\n附图对应：#1 [图片 1] 是原图';
  assert.equal(read(note, 1), note);
  assert.equal(read(map + '\nMore text', 2), map + '\nMore text');
});

// 显示设置 (R16): one preference, two kinds of session. These cases fix the numbers the
// pane reads and the reminders it may sound, without a browser or a native host.
import {
  ACP_NOTICE_MIN_GAP_MS,
  ACP_READING_LINE_HEIGHT,
  acpDisplayVars,
  acpFontTokens,
  acpNoticeAllowed,
  acpNoticeChime,
  acpNoticeEdge,
  acpScrollFactor,
  acpWheelOffset,
  acpZoomAction,
  appearanceKeys,
} from '../../src/features/sessions/acp/acpDisplay.ts';
import {
  TERMINAL_FONT_SIZE_DEFAULT,
  TERMINAL_FONT_SIZE_MAX,
  TERMINAL_FONT_SIZE_MIN,
} from '../../src/lib/terminalPreferences.ts';

function toolItem(id, overrides = {}) {
  return {
    kind: 'tool',
    id: `tool:${id}`,
    callId: id,
    title: `Tool ${id}`,
    toolKind: 'read',
    status: 'completed',
    content: [],
    locations: [],
    rawInput: null,
    turnId: 'turn-1',
    subagent: null,
    permission: null,
    ...overrides,
  };
}

function messageItem(id, text, overrides = {}) {
  return {
    kind: 'message',
    id,
    role: 'agent',
    text,
    truncated: false,
    turnId: 'turn-1',
    subagent: null,
    ...overrides,
  };
}

function makeSnapshot(timeline, extra = {}) {
  return {
    id: 'acp-1',
    toolId: 'codex',
    projectId: null,
    directory: '/work/repo',
    mode: 'normal',
    interaction: 'acp',
    state: 'ready',
    nativeSessionId: 'native-1',
    resume: 'none',
    authError: null,
    timeline,
    pending: [],
    grants: [],
    terminals: [],
    plan: [],
    commands: [],
    config: { modes: null, options: [], models: null },
    info: { title: null, updatedAt: null, usage: null },
    agent: {
      protocolVersion: 1,
      agentInfo: null,
      promptCapabilities: { image: false, audio: false, embeddedContext: false },
      sessionCapabilities: { list: false, resume: false, delete: false, close: false },
      loadSession: false,
      authMethods: [],
    },
    diagnostics: [],
    lastTurnReason: '',
    endReason: '',
    seq: 1,
    ...extra,
  };
}

test('isGroupableTool allows only completed lightweight tools without diff, terminal, or permission', () => {
  assert.deepEqual([...GROUPABLE_TOOL_KINDS].sort(), ['fetch', 'other', 'read', 'search', 'think']);

  for (const toolKind of ['read', 'search', 'fetch', 'think', 'other']) {
    assert.equal(
      isGroupableTool(toolItem(toolKind, {
        toolKind,
        content: [
          { type: 'text', text: 'ok', truncated: false },
          { type: 'image', mimeType: 'image/png' },
          { type: 'session', sessionId: 'child-1' },
        ],
      })),
      true,
      `${toolKind} completed lightweight tool should be groupable`,
    );
  }

  for (const toolKind of ['edit', 'delete', 'move', 'execute', 'switch_mode']) {
    assert.equal(isGroupableTool(toolItem(toolKind, { toolKind })), false, `${toolKind} must never be grouped`);
  }

  for (const status of ['pending', 'in_progress', 'failed']) {
    assert.equal(isGroupableTool(toolItem(status, { status })), false, `${status} tool must never be grouped`);
  }

  assert.equal(
    isGroupableTool(toolItem('with-diff', {
      content: [{ type: 'diff', path: 'src/a.ts', oldText: 'a', newText: 'b', truncated: false }],
    })),
    false,
  );
  assert.equal(
    isGroupableTool(toolItem('with-term', {
      content: [{ type: 'terminal', terminalId: 'term-1' }],
    })),
    false,
  );
  assert.equal(
    isGroupableTool(toolItem('with-perm', {
      permission: { requestId: 'req-1', turnId: 'turn-1', options: [{ optionId: 'o1', name: 'Allow', kind: 'allow_once' }] },
    })),
    false,
  );
});

test('groupTimelineItems collapses consecutive >= 2 lightweight tools in the same turn and subagent, keeping singletons standalone', () => {
  assert.deepEqual(groupTimelineItems([]), []);

  const m1 = messageItem('m1', 'Checking files');
  const solo = toolItem('solo', { toolKind: 'read' });
  const m2 = messageItem('m2', 'Continuing');
  const r1 = toolItem('r1', { toolKind: 'read' });
  const s1 = toolItem('s1', { toolKind: 'search' });
  const r2 = toolItem('r2', { toolKind: 'read' });
  const f1 = toolItem('f1', { toolKind: 'fetch' });
  const m3 = messageItem('m3', 'Done');

  const segments = groupTimelineItems([m1, solo, m2, r1, s1, r2, f1, m3]);
  assert.equal(segments.length, 5);
  assert.equal(segments[0].kind, 'item');
  assert.equal(segments[1].kind, 'item');
  assert.equal(segments[1].item.id, 'tool:solo');
  assert.equal(segments[2].kind, 'item');
  assert.equal(segments[3].kind, 'toolGroup');
  assert.equal(segments[3].id, 'tool-group:tool:r1');
  assert.equal(segments[3].turnId, 'turn-1');
  assert.equal(segments[3].subagent, null);
  assert.deepEqual(segments[3].items.map((item) => item.id), ['tool:r1', 'tool:s1', 'tool:r2', 'tool:f1']);
  assert.deepEqual(segments[3].kindCounts, [
    { kind: 'read', count: 2 },
    { kind: 'search', count: 1 },
    { kind: 'fetch', count: 1 },
  ]);
  assert.equal(segments[4].kind, 'item');

  // Appending another completed lightweight tool keeps the group id stable.
  const t1 = toolItem('t1', { toolKind: 'think' });
  const extended = groupTimelineItems([m1, solo, m2, r1, s1, r2, f1, t1, m3]);
  assert.equal(extended[3].kind, 'toolGroup');
  assert.equal(extended[3].id, 'tool-group:tool:r1');
  assert.equal(extended[3].items.length, 5);

  const byItem = toolGroupIdByItem(segments);
  assert.equal(byItem.get('tool:solo'), undefined);
  assert.equal(byItem.get('tool:r1'), 'tool-group:tool:r1');
  assert.equal(byItem.get('tool:f1'), 'tool-group:tool:r1');
  assert.deepEqual(summarizeToolGroupKinds([r1, s1, r2]), [
    { kind: 'read', count: 2 },
    { kind: 'search', count: 1 },
  ]);
});

test('groupTimelineItems splits on turn boundaries, subagent boundaries, and non-groupable tools', () => {
  const a1 = toolItem('a1', { turnId: 'turn-1', subagent: null });
  const a2 = toolItem('a2', { turnId: 'turn-2', subagent: null });
  const crossTurn = groupTimelineItems([a1, a2]);
  assert.deepEqual(crossTurn.map((seg) => seg.kind), ['item', 'item']);

  const subNull = toolItem('sn', { turnId: 'turn-1', subagent: null });
  const sub1a = toolItem('s1a', { turnId: 'turn-1', subagent: 'child-1', toolKind: 'search' });
  const sub1b = toolItem('s1b', { turnId: 'turn-1', subagent: 'child-1', toolKind: 'read' });
  const sub2 = toolItem('s2', { turnId: 'turn-1', subagent: 'child-2', toolKind: 'read' });
  const bySubagent = groupTimelineItems([subNull, sub1a, sub1b, sub2]);
  assert.equal(bySubagent.length, 3);
  assert.equal(bySubagent[0].kind, 'item');
  assert.equal(bySubagent[1].kind, 'toolGroup');
  assert.equal(bySubagent[1].subagent, 'child-1');
  assert.deepEqual(bySubagent[1].items.map((item) => item.id), ['tool:s1a', 'tool:s1b']);
  assert.equal(bySubagent[2].kind, 'item');

  // Interrupting tools (in_progress, failed, edit, diff, terminal, permission) break runs and stay standalone.
  const r1 = toolItem('r1');
  const r2 = toolItem('r2');
  const edit = toolItem('e1', { toolKind: 'edit' });
  const r3 = toolItem('r3');
  const running = toolItem('run', { status: 'in_progress' });
  const r4 = toolItem('r4');
  const r5 = toolItem('r5');
  const split = groupTimelineItems([r1, r2, edit, r3, running, r4, r5]);
  assert.deepEqual(
    split.map((seg) => (seg.kind === 'toolGroup' ? `group:${seg.items.length}` : `item:${seg.item.id}`)),
    ['group:2', 'item:tool:e1', 'item:tool:r3', 'item:tool:run', 'group:2'],
  );

  // If a middle tool in a 3-tool run later gains a diff, it immediately detaches and leaves two singletons.
  const promoted = groupTimelineItems([
    toolItem('p1'),
    toolItem('p2', { content: [{ type: 'diff', path: 'a.ts', oldText: 'x', newText: 'y', truncated: false }] }),
    toolItem('p3'),
  ]);
  assert.deepEqual(promoted.map((seg) => seg.kind), ['item', 'item', 'item']);
});

test('searchAcpTimeline searches all visible timeline items in order with case sensitivity and groupId', () => {
  const timeline = [
    messageItem('m-user', 'Find Alpha in project', {
      role: 'user',
      attachments: [{ type: 'file', name: 'alpha-notes.md', delivery: 'embedded' }],
    }),
    messageItem('m-thought', 'Thinking about alpha strategy', { role: 'thought' }),
    toolItem('g1', {
      title: 'Read alpha config',
      toolKind: 'read',
      rawInput: '{"path":"alpha.json"}',
      content: [{ type: 'text', text: 'alpha value here', truncated: false }],
      locations: [{ path: 'src/alpha.ts', line: 12 }],
    }),
    toolItem('g2', {
      title: 'Search ALPHA references',
      toolKind: 'search',
      content: [{ type: 'text', text: 'second grouped hit', truncated: false }],
    }),
    toolItem('edit-1', {
      title: 'Update file',
      toolKind: 'edit',
      content: [
        {
          type: 'diff',
          path: 'src/alpha-diff.ts',
          oldText: 'const shared = "alpha";\nconst oldAlpha = 1;',
          newText: 'const shared = "alpha";\nconst newAlpha = 2;',
          truncated: false,
        },
        { type: 'terminal', terminalId: 'term-1' },
      ],
    }),
    {
      kind: 'access',
      id: 'acc-1',
      accessKind: 'execute',
      path: '/outside/alpha-dir',
      detail: 'run alpha-check --verbose',
      decision: 'allowed_once',
      requestId: null,
      diff: {
        path: '/outside/alpha-dir',
        oldText: 'before alpha',
        newText: 'after beta',
        truncated: false,
        previousOmitted: false,
      },
      turnId: 'turn-1',
      subagent: null,
      userPath: null,
    },
    {
      kind: 'notice',
      id: 'notice-1',
      level: 'info',
      code: '',
      text: 'Notice about Alpha rate limit',
      turnId: 'turn-1',
    },
    {
      kind: 'subagent',
      id: 'sub-1',
      sessionId: 'child-1',
      parent: null,
      title: 'Subtask alpha',
      description: 'Inspect alpha module',
      state: 'idle',
      stopReason: 'end_turn',
      summary: 'Alpha looks clean',
      turnId: 'turn-1',
    },
    {
      kind: 'elicitation',
      id: 'elic-1',
      message: 'Confirm alpha environment?',
      requestedSchema: {
        type: 'object',
        properties: {
          env: { type: 'string', title: 'Alpha target', description: 'Pick environment' },
        },
      },
      toolCallId: null,
      decision: 'pending',
      requestId: 'req-elic',
      turnId: 'turn-1',
      subagent: null,
    },
    { kind: 'turn', id: 'turn-end-1', turnId: 'turn-1', reason: 'end_turn' },
  ];

  const snapshot = makeSnapshot(timeline, {
    pending: ['req-elic'],
    terminals: [
      {
        terminalId: 'term-1',
        command: 'echo alpha',
        cwd: '/work/repo',
        output: '\u001b[32malpha\u001b[0m terminal output\r\n',
        truncated: false,
        exitStatus: { exitCode: 0, signal: null },
        released: false,
        subagent: null,
      },
    ],
  });

  // Empty or whitespace query yields no matches.
  assert.deepEqual(searchAcpTimeline(snapshot, '', false), []);
  assert.deepEqual(searchAcpTimeline(snapshot, '   ', false), []);

  // Case-insensitive search covers every item in timeline order.
  const insensitive = searchAcpTimeline(snapshot, 'alpha', false);
  const itemsMatched = [...new Set(insensitive.map((match) => match.itemId))];
  assert.deepEqual(itemsMatched, [
    'm-user',
    'm-thought',
    'tool:g1',
    'tool:g2',
    'tool:edit-1',
    'acc-1',
    'notice-1',
    'sub-1',
    'elic-1',
  ]);

  // The turn's thought and tool calls up to its last call form its work process: each
  // match inside carries the process id; the prompt and later items do not.
  const processId = 'process:m-thought';
  const thoughtMatches = insensitive.filter((match) => match.itemId === 'm-thought');
  assert.ok(thoughtMatches.length > 0 && thoughtMatches.every((m) => m.groupId === processId));

  const g1Matches = insensitive.filter((match) => match.itemId === 'tool:g1');
  assert.equal(g1Matches.length, 4); // title, rawInput, text, location
  assert.deepEqual(g1Matches.map((m) => m.occurrence), [0, 1, 2, 3]);
  assert.ok(g1Matches.every((m) => m.groupId === processId));

  const g2Matches = insensitive.filter((match) => match.itemId === 'tool:g2');
  assert.equal(g2Matches.length, 1);
  assert.equal(g2Matches[0].groupId, processId);

  const editMatches = insensitive.filter((match) => match.itemId === 'tool:edit-1');
  // diff path (1) + removed oldAlpha (1) + unchanged shared alpha once + newAlpha (1) + terminal command (1) + ANSI-stripped terminal output (1) = 6
  assert.equal(editMatches.length, 6);
  assert.ok(editMatches.every((m) => m.groupId === processId));
  // Items after tool:edit-1 (acc-1, notice-1, sub-1, elic-1) stay outside the process (R3: subagents never fold into process).
  assert.ok(insensitive.filter((m) => ['acc-1', 'notice-1', 'sub-1', 'elic-1'].includes(m.itemId)).every((m) => m.groupId === undefined));

  // Without a prompt there is no round: consecutive completed lightweight tools still
  // fold into a tool group, and the edit stays standalone.
  const noRound = searchAcpTimeline(makeSnapshot(timeline.slice(1), { pending: snapshot.pending, terminals: snapshot.terminals }), 'alpha', false);
  assert.ok(noRound.filter((m) => m.itemId === 'tool:g1' || m.itemId === 'tool:g2').every((m) => m.groupId === 'tool-group:tool:g1'));
  assert.ok(noRound.filter((m) => m.itemId === 'tool:edit-1' || m.itemId === 'm-thought').every((m) => m.groupId === undefined));

  const userMatches = insensitive.filter((match) => match.itemId === 'm-user');
  assert.equal(userMatches.length, 2); // message text + attachment name
  assert.ok(userMatches.every((m) => m.groupId === undefined));

  const accessMatches = insensitive.filter((match) => match.itemId === 'acc-1');
  // path (1) + detail (1) + diff oldText removed line (1); diff.path equals access.path so not double-counted
  assert.equal(accessMatches.length, 3);

  const elicMatches = insensitive.filter((match) => match.itemId === 'elic-1');
  assert.equal(elicMatches.length, 2); // message + field title

  // Case-sensitive search narrows strictly to exact case.
  const upperOnly = searchAcpTimeline(snapshot, 'ALPHA', true);
  assert.deepEqual(upperOnly, [{ itemId: 'tool:g2', occurrence: 0, groupId: processId }]);

  const titleCase = searchAcpTimeline(snapshot, 'Alpha', true);
  assert.deepEqual(
    titleCase.map((m) => m.itemId),
    ['m-user', 'tool:edit-1', 'tool:edit-1', 'notice-1', 'sub-1', 'elic-1'],
  );
});

const user = (id, turnId = 'turn-1') => messageItem(id, `prompt ${id}`, { role: 'user', turnId });
const thought = (id, text = `thinking ${id}`, extra = {}) => messageItem(id, text, { role: 'thought', ...extra });
const notice = (id, level = 'info', turnId = 'turn-1') => ({ kind: 'notice', id, level, code: '', text: `notice ${id}`, turnId });
const turnEnd = (turnId, reason = 'end_turn') => ({ kind: 'turn', id: `${turnId}-end`, turnId, reason });
const accessItem = (id, decision = 'allowed_once', requestId = null) => ({ kind: 'access', id, accessKind: 'read', path: '/outside/a', detail: null, decision, requestId, diff: null, turnId: 'turn-1', subagent: null, userPath: null });
const shape = (segments) => segments.map((segment) => {
  if (segment.kind === 'item') return segment.item.id;
  if (segment.kind === 'subagent') {
    return segment.children.length ? `subagent:${segment.id}[${segment.children.map((item) => item.id).join(',')}]` : segment.id;
  }
  if (segment.kind === 'process') {
    return `${segment.kind}[${processEntries(segment).map((item) => item.id).join(',')}]`;
  }
  return `${segment.kind}[${segment.items.map((item) => item.id).join(',')}]`;
});
const flatten = (segments) => segments.flatMap((segment) => {
  if (segment.kind === 'item') return [segment.item.id];
  if (segment.kind === 'subagent') return [segment.item.id, ...segment.children.map((item) => item.id)];
  if (segment.kind === 'process') return processEntries(segment).map((item) => item.id);
  return segment.items.map((item) => item.id);
});

test('buildSegments folds startup messages only before a first prompt', () => {
  const s1 = messageItem('s1', '# Context\n- a', { turnId: '' });
  const s2 = thought('s2', 'loading', { turnId: '' });
  const subStart = messageItem('sub-s', 'child', { turnId: '', subagent: 'child-1' });
  const segments = buildSegments([s1, s2, subStart, user('u1'), messageItem('m1', 'hi')]);
  assert.deepEqual(shape(segments), ['startup[s1,s2]', 'sub-s', 'u1', 'm1']);
  assert.equal(segments[0].id, 'startup:s1');
  // A history without any prompt reads as ordinary replies.
  assert.deepEqual(shape(buildSegments([s1, s2])), ['s1', 's2']);
  // Only the agent's own messages outside any turn fold.
  assert.deepEqual(shape(buildSegments([messageItem('t1', 'in a turn'), s1, user('u1')])), ['t1', 'startup[s1]', 'u1']);
});

test('a reading position follows its item when a regroup renames the segment (R4)', () => {
  const note = messageItem('note', 'interim reply');
  const before = [user('u1'), note];
  const after = [...before, toolItem('late', { toolKind: 'execute', status: 'in_progress' })];
  const old = buildSegments(before, { turnOpen: true });
  assert.deepEqual(shape(old), ['u1', 'note']);
  const anchor = { key: segmentKey(old[1]), itemId: segmentFirstItemId(old[1]) };
  assert.deepEqual(anchor, { key: 'note', itemId: 'note' });
  const regrouped = buildSegments(after, { turnOpen: true });
  assert.deepEqual(shape(regrouped), ['u1', 'process[note,tool:late]']);
  // The old key is gone; the segment that starts with the item takes its place exactly.
  assert.deepEqual(locateTimelineAnchor(regrouped, anchor, after), { index: 1, exact: true });
  // The key still found wins and keeps the offset.
  assert.deepEqual(locateTimelineAnchor(old, anchor, before), { index: 1, exact: true });
  // An item that joined a segment in the middle lands on that segment, offset dropped.
  const grouped = buildSegments([toolItem('g1', { turnId: '' }), toolItem('g2', { turnId: '' })]);
  assert.equal(grouped.length, 1);
  assert.equal(segmentFirstItemId(grouped[0]), 'tool:g1');
  assert.deepEqual(locateTimelineAnchor(grouped, { key: 'tool:g2', itemId: 'tool:g2' }), { index: 0, exact: false });
  // An item no segment shows falls back to the nearest earlier item still shown.
  const hidden = buildSegments([user('u1'), messageItem('m1', 'a')]);
  assert.deepEqual(locateTimelineAnchor(hidden, { key: 'gone', itemId: 'x' }, [user('u1'), messageItem('m1', 'a'), messageItem('x', 'hidden')]), { index: 1, exact: false });
  // Nothing named is left, or nothing was saved: not found.
  assert.deepEqual(locateTimelineAnchor(hidden, { key: 'gone', itemId: 'missing' }, []), { index: -1, exact: false });
  assert.deepEqual(locateTimelineAnchor(hidden, { key: 'gone' }), { index: -1, exact: false });
  assert.deepEqual(locateTimelineAnchor(hidden, { key: null, itemId: 'm1' }), { index: -1, exact: false });
});

test('measured timeline heights outlive the view but not the session, and stay bounded (R4)', () => {
  const sid = 'sizes-session';
  clearAcpRenderCache(sid);
  // A closed session's view unmounts after its cache was dropped: nothing comes back.
  writeTimelineSizes(sid, [['a', 40]]);
  assert.equal(hasAcpRenderCache(sid), false);
  assert.equal(readTimelineSizes(sid), null);
  writeTimelineAnchor(sid, { following: false, key: 'a', offset: 4, itemId: 'a' });
  writeTimelineSizes(sid, [['a', 40], ['b', 120.25]]);
  assert.deepEqual([...readTimelineSizes(sid)], [['a', 40], ['b', 120.25]]);
  writeTimelineSizes(sid, Array.from({ length: TIMELINE_SIZES_LIMIT + 5 }, (_, index) => [`k${index}`, index]));
  const kept = readTimelineSizes(sid);
  assert.equal(kept.size, TIMELINE_SIZES_LIMIT);
  assert.equal(kept.has('k0'), false);
  assert.equal(kept.get(`k${TIMELINE_SIZES_LIMIT + 4}`), TIMELINE_SIZES_LIMIT + 4);
  clearAcpRenderCache(sid);
  assert.equal(readTimelineSizes(sid), null);
});

test('buildSegments makes the work up to the last tool call (and the thoughts right after it) a process and leaves the reply after it', () => {
  const timeline = [
    user('u1'),
    thought('th1'),
    toolItem('x1', { toolKind: 'execute' }),
    messageItem('note', 'Now I will add R13.'),
    toolItem('r1', { toolKind: 'read' }),
    thought('th2'),
    messageItem('reply', 'Done.'),
    turnEnd('turn-1'),
  ];
  const segments = buildSegments(timeline);
  assert.deepEqual(shape(segments), ['u1', 'process[th1,tool:x1,note,tool:r1,th2]', 'reply', 'turn-1-end']);
  const process = segments[1];
  assert.equal(process.id, 'process:th1');
  assert.equal(process.ended, true);
  assert.equal(process.interrupted, false);
  assert.equal(process.reason, 'end_turn');
  assert.equal(process.tail, true);
  assert.equal(process.activity, null);
  assert.deepEqual(process.summary, { steps: 4, kinds: [{ kind: 'execute', count: 1 }, { kind: 'read', count: 1 }, { kind: 'thought', count: 2 }], failed: 0, files: 0 });
  assert.deepEqual(flatten(segments), timeline.map((item) => item.id));

  // A turn without any tool call has no process.
  const plain = [user('u1'), thought('th1'), messageItem('m1', 'hello'), turnEnd('turn-1')];
  assert.deepEqual(shape(buildSegments(plain)), ['u1', 'th1', 'm1', 'turn-1-end']);
  // Items of another turn, a subagent's, or without a prompt never join a process.
  const other = [user('u1'), toolItem('a', { turnId: 'turn-0' }), toolItem('b', { subagent: 'child' }), toolItem('c', { subagent: 'child' })];
  assert.deepEqual(shape(buildSegments(other)), ['u1', 'tool:a', 'toolGroup[tool:b,tool:c]']);
});

test('buildSegments keeps one process through cards, subagents and errors, which follow it in order', () => {
  const permission = { requestId: 'perm-1', turnId: 'turn-1', options: [] };
  const timeline = [
    user('u1'),
    toolItem('t1'),
    accessItem('acc'),
    toolItem('t2'),
    notice('n-err', 'error'),
    toolItem('t3'),
    { kind: 'subagent', id: 'sub', sessionId: 'child', parent: null, title: null, description: null, state: null, stopReason: null, summary: '', turnId: 'turn-1' },
    toolItem('t4'),
    { kind: 'elicitation', id: 'elic-pending', mode: 'form', message: 'q', requestedSchema: { properties: {} }, toolCallId: null, decision: 'pending', requestId: 'el-1', turnId: 'turn-1', subagent: null },
    { kind: 'elicitation', id: 'elic-done', mode: 'form', message: 'The agent has a question.', requestedSchema: { properties: {} }, toolCallId: null, decision: 'accepted', requestId: null, turnId: 'turn-1', subagent: null },
    toolItem('t5'),
    notice('n-info'),
    toolItem('ask', { toolKind: 'edit', status: 'pending', permission }),
    toolItem('t6'),
    messageItem('reply', 'ok'),
  ];
  const segments = buildSegments(timeline, { pending: ['perm-1', 'el-1'] });
  assert.deepEqual(shape(segments), [
    'u1', 'process[tool:t1,tool:t2,tool:t3,tool:t4,elic-done,tool:t5,n-info,tool:t6]',
    'acc', 'n-err', 'sub', 'elic-pending', 'tool:ask', 'reply',
  ]);
  // Nothing is dropped; the entries that arrived during the work keep their own order.
  assert.deepEqual([...flatten(segments)].sort(), timeline.map((item) => item.id).sort());
  assert.deepEqual(segments.filter((s) => s.kind === 'process').map((s) => s.tail), [true]);
  // Once nothing waits, the answered call rejoins its process (while a still-pending elicitation remains outside until decided).
  assert.deepEqual(shape(buildSegments(timeline)).slice(1), ['process[tool:t1,tool:t2,tool:t3,tool:t4,elic-done,tool:t5,n-info,tool:ask,tool:t6]', 'acc', 'n-err', 'sub', 'elic-pending', 'reply']);
});

test('buildSegments counts steps, failures and changed files', () => {
  const timeline = [
    user('u1'),
    ...Array.from({ length: 5 }, (_, index) => thought(`th${index}`)),
    ...Array.from({ length: 6 }, (_, index) => toolItem(`x${index}`, { toolKind: 'execute', status: index === 2 ? 'failed' : 'completed' })),
    toolItem('r1', { toolKind: 'read', locations: [{ path: 'src/read-only.ts', line: 1 }] }),
    toolItem('e1', { toolKind: 'edit', content: [{ type: 'diff', path: 'src/a.ts', oldText: 'a', newText: 'b', truncated: false }] }),
    toolItem('e2', { toolKind: 'edit', locations: [{ path: 'src/a.ts', line: 3 }, { path: 'src/b.ts', line: null }] }),
    toolItem('d1', { toolKind: 'delete', locations: [{ path: 'src/c.ts', line: null }] }),
    toolItem('w1', { toolKind: 'mystery' }),
  ];
  const [, process] = buildSegments(timeline);
  assert.equal(process.kind, 'process');
  assert.deepEqual(process.summary, {
    steps: 16,
    kinds: [{ kind: 'execute', count: 6 }, { kind: 'read', count: 1 }, { kind: 'edit', count: 2 }, { kind: 'delete', count: 1 }, { kind: 'other', count: 1 }, { kind: 'thought', count: 5 }],
    failed: 1,
    files: 3,
  });
});

test('buildSegments tells a running, waiting, replying, stopped and interrupted turn apart', () => {
  const running = [user('u1'), thought('th1'), toolItem('x1', { toolKind: 'execute', status: 'in_progress', title: 'npm test' })];
  const [, open] = buildSegments(running, { turnOpen: true });
  assert.equal(open.ended, false);
  assert.deepEqual(open.activity, { kind: 'running', title: 'npm test' });
  // Without a turn in flight the same round has ended, with its last call cut short.
  const [, cut] = buildSegments(running);
  assert.equal(cut.ended, true);
  assert.equal(cut.interrupted, true);
  assert.equal(cut.activity, null);

  const thinking = [user('u1'), toolItem('r1'), thought('th2')];
  assert.deepEqual(buildSegments(thinking, { turnOpen: true })[1].activity, { kind: 'thinking' });
  const replying = [user('u1'), toolItem('r1'), thought('th2'), messageItem('m1', 'answer')];
  assert.deepEqual(buildSegments(replying, { turnOpen: true })[1].activity, { kind: 'replying' });
  const waiting = [user('u1'), toolItem('r1'), accessItem('acc', 'pending', 'req-1')];
  assert.deepEqual(buildSegments(waiting, { turnOpen: true, pending: ['req-1'] })[1].activity, { kind: 'waiting' });
  const working = [user('u1'), toolItem('r1')];
  assert.deepEqual(buildSegments(working, { turnOpen: true })[1].activity, { kind: 'working' });

  const stopped = [user('u1'), toolItem('r1'), turnEnd('turn-1', 'cancelled')];
  const [, stop] = buildSegments(stopped, { turnOpen: true });
  assert.equal(stop.ended, true);
  assert.equal(stop.interrupted, true);
  assert.equal(stop.reason, 'cancelled');
  const failed = [user('u1'), toolItem('r1'), turnEnd('turn-1', 'failed')];
  assert.equal(buildSegments(failed)[1].interrupted, false);
  // A later prompt ends the earlier round even without its turn entry.
  const replay = [user('u1', ''), toolItem('r1', { turnId: '', status: 'in_progress' }), user('u2', ''), toolItem('r2', { turnId: '' })];
  const replayed = buildSegments(replay, { turnOpen: true }).filter((s) => s.kind === 'process');
  assert.deepEqual(replayed.map((s) => [s.ended, s.interrupted]), [[true, true], [false, false]]);
});

test('agentHeadIds names the first agent content of each round once', () => {
  const timeline = [
    messageItem('s1', 'boot', { turnId: '' }),
    user('u1'),
    thought('th1'),
    messageItem('m1', 'hi there'),
    turnEnd('turn-1'),
    user('u2', 'turn-2'),
    toolItem('t1', { turnId: 'turn-2' }),
    messageItem('m2', 'reply', { turnId: 'turn-2' }),
    user('u3', 'turn-3'),
    messageItem('m3', 'third', { turnId: 'turn-3' }),
    messageItem('m4', 'more', { turnId: 'turn-3' }),
    messageItem('sub', 'child says', { turnId: 'turn-3', subagent: 'child' }),
  ];
  const segments = buildSegments(timeline);
  assert.deepEqual([...agentHeadIds(segments)], ['th1', 'process:tool:t1', 'm3']);
  assert.deepEqual([...agentHeadIds(buildSegments([messageItem('a', 'x'), messageItem('b', 'y')]))], ['a']);
  assert.deepEqual(segments.map(segmentKey).slice(0, 2), ['startup:s1', 'u1']);
});

test('groupIdByItem covers startup, process and tool group members', () => {
  const timeline = [
    messageItem('s1', 'boot', { turnId: '' }),
    user('u1'),
    thought('th1'),
    toolItem('x1', { toolKind: 'execute' }),
    toolItem('c1', { subagent: 'child' }),
    toolItem('c2', { subagent: 'child' }),
  ];
  const byItem = groupIdByItem(buildSegments(timeline));
  assert.deepEqual(Object.fromEntries(byItem), {
    s1: 'startup:s1',
    th1: 'process:th1',
    'tool:x1': 'process:th1',
    'tool:c1': 'tool-group:tool:c1',
    'tool:c2': 'tool-group:tool:c1',
  });
});

/** A seeded stream of host updates: prompts, thoughts and replies that grow chunk by
 *  chunk, tool calls merged in place, cards that wait, subagents and turn ends. Every
 *  update replaces only the item objects it changes, as the host reducer does. */
function syntheticStream(seed, steps) {
  let state = seed;
  const random = () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
  const frames = [];
  let timeline = [];
  let turn = 0;
  let open = false;
  let pending = [];
  let counter = 0;
  const replace = (index, item) => { timeline = timeline.map((current, at) => (at === index ? item : current)); };
  for (let step = 0; step < steps; step += 1) {
    const roll = random();
    const turnId = `turn-${turn}`;
    if (!open || roll < 0.06) {
      if (open) timeline = [...timeline, turnEnd(turnId, random() < 0.2 ? 'cancelled' : 'end_turn')];
      turn += 1;
      open = true;
      pending = [];
      timeline = [...timeline, user(`u${turn}`, `turn-${turn}`)];
    } else if (roll < 0.3) {
      const last = timeline[timeline.length - 1];
      if (last.kind === 'message' && last.role !== 'user') replace(timeline.length - 1, { ...last, text: last.text + ' more' });
      else timeline = [...timeline, messageItem(`m${counter++}`, 'reply', { turnId, role: random() < 0.5 ? 'thought' : 'agent' })];
    } else if (roll < 0.55) {
      const asks = random() < 0.15;
      const id = `c${counter++}`;
      const permission = asks ? { requestId: `req-${id}`, turnId, options: [] } : null;
      if (asks) pending = [...pending, `req-${id}`];
      timeline = [...timeline, toolItem(id, { turnId, toolKind: random() < 0.5 ? 'read' : 'execute', status: random() < 0.5 ? 'completed' : 'in_progress', permission })];
    } else if (roll < 0.7) {
      const index = timeline.findLastIndex((item) => item.kind === 'tool' && item.status === 'in_progress');
      if (index >= 0) replace(index, { ...timeline[index], status: random() < 0.2 ? 'failed' : 'completed' });
    } else if (roll < 0.78 && pending.length) {
      pending = pending.slice(1);
    } else if (roll < 0.84) {
      timeline = [...timeline, toolItem(`s${counter++}`, { turnId, subagent: 'child' })];
    } else if (roll < 0.9) {
      timeline = [...timeline, notice(`n${counter++}`, random() < 0.3 ? 'error' : 'info', turnId)];
    } else if (roll < 0.94) {
      timeline = [...timeline, accessItem(`acc${counter++}`, 'allowed_once')];
    } else {
      open = false;
      timeline = [...timeline, turnEnd(turnId)];
    }
    frames.push({ timeline, options: { turnOpen: open, pending } });
  }
  return frames;
}

test('createSegmentBuilder always equals buildSegments while a conversation grows', () => {
  for (const seed of [1, 7, 42, 2026]) {
    const build = createSegmentBuilder();
    for (const [index, frame] of syntheticStream(seed, 400).entries()) {
      assert.deepEqual(build(frame.timeline, frame.options), buildSegments(frame.timeline, frame.options), `seed ${seed} step ${index}`);
    }
  }
});

test('createSegmentBuilder reuses the segments a change did not touch', () => {
  const build = createSegmentBuilder();
  const history = [
    user('u1', 'turn-1'), thought('th1'), toolItem('x1', { toolKind: 'execute' }), messageItem('r1', 'done'), turnEnd('turn-1'),
    user('u2', 'turn-2'), toolItem('x2', { turnId: 'turn-2', toolKind: 'execute' }), messageItem('r2', 'ok', { turnId: 'turn-2' }), turnEnd('turn-2'),
    user('u3', 'turn-3'), thought('th3', 'go', { turnId: 'turn-3' }), toolItem('x3', { turnId: 'turn-3', status: 'in_progress' }),
  ];
  const options = { turnOpen: true, pending: [] };
  const first = build(history, options);
  assert.equal(build(history, options), first, '同一时间线返回同一结果');
  assert.equal(build([...history], options), first, '条目对象都未变时结果数组也不变');

  // A streamed reply in the last round: only that round's segments are new.
  const streamed = [...history, messageItem('r3', 'par', { turnId: 'turn-3' })];
  const second = build(streamed, options);
  const grown = [...history, messageItem('r3', 'partial', { turnId: 'turn-3' })];
  const third = build(grown, options);
  assert.deepEqual(third, buildSegments(grown, options));
  const keys = third.map(segmentKey);
  for (const key of ['u1', 'process:th1', 'r1', 'turn-1-end', 'u2', 'process:tool:x2', 'r2', 'u3', 'process:th3']) {
    assert.equal(third[keys.indexOf(key)], second[keys.indexOf(key)], `${key} 沿用旧对象`);
  }
  assert.notEqual(third[keys.indexOf('r3')], second[keys.indexOf('r3')], '变化的消息是新对象');
  assert.equal(third[keys.indexOf('u1')], first[0], '前面的轮次一直沿用最初的对象');

  // The running call completes: its process is new, the rounds before keep theirs.
  const completed = grown.map((item) => (item.id === 'tool:x3' ? { ...item, status: 'completed' } : item));
  const fourth = build(completed, options);
  assert.notEqual(fourth[keys.indexOf('process:th3')], third[keys.indexOf('process:th3')]);
  assert.equal(fourth[keys.indexOf('process:tool:x2')], third[keys.indexOf('process:tool:x2')]);

  // A snapshot brings new objects for everything: the result is rebuilt, still equal.
  const replayed = JSON.parse(JSON.stringify(completed));
  const fifth = build(replayed, options);
  assert.deepEqual(fifth, buildSegments(replayed, options));
  assert.notEqual(fifth[0], fourth[0]);
});

test('stepSummaryShown drops a summary the step title already says', () => {
  const diff = { type: 'diff', path: 'docs/a.md', oldText: 'a', newText: 'b', truncated: false };
  assert.equal(stepSummaryShown(toolItem('e1', { title: '编辑 docs/a.md', content: [diff] }), 'docs/a.md'), '');
  assert.equal(stepSummaryShown(toolItem('r1', { title: '读取 docs/a.md', locations: [{ path: 'docs/a.md', line: 186 }] }), 'docs/a.md:186'), '');
  assert.equal(stepSummaryShown(toolItem('r2', { title: 'read_file', locations: [{ path: 'docs/a.md', line: 186 }] }), 'docs/a.md:186'), 'docs/a.md:186');
  assert.equal(stepSummaryShown(toolItem('r3', { title: '', callId: 'docs/a.md' }), 'docs/a.md'), '');
  assert.equal(stepSummaryShown(toolItem('r4', { title: 'x' }), ''), '');
});

test('segmentOptions reads a running turn and only live pending requests', () => {
  assert.deepEqual(segmentOptions({ state: 'running', pending: ['a'] }), { turnOpen: true, pending: ['a'] });
  assert.deepEqual(segmentOptions({ state: 'waiting_permission', pending: ['a'] }), { turnOpen: true, pending: ['a'] });
  assert.deepEqual(segmentOptions({ state: 'ready', pending: [] }), { turnOpen: false, pending: [] });
  assert.deepEqual(segmentOptions({ state: 'closed', pending: ['a'] }), { turnOpen: false, pending: [] });
});

test('searchAcpTimeline never indexes the id of a terminal whose record is missing', () => {
  const call = toolItem('bash-1', { title: 'Run', toolKind: 'execute', content: [{ type: 'terminal', terminalId: 'toolu_secret_id' }] });
  assert.deepEqual(searchAcpTimeline(makeSnapshot([call]), 'toolu_secret', false), []);
  const withRecord = makeSnapshot([call], { terminals: [{ terminalId: 'toolu_secret_id', command: 'ls', cwd: '/', output: 'toolu_secret printed\n', truncated: false, exitStatus: null, released: false, subagent: null, agentOwned: true }] });
  assert.deepEqual(searchAcpTimeline(withRecord, 'toolu_secret', false), [{ itemId: 'tool:bash-1', occurrence: 0 }]);
});

test('searchAcpTimeline skips picture labels (media types the bubble never shows) and still finds file names', () => {
  const user = messageItem('u1', '看这张 png 图', {
    role: 'user',
    attachments: [
      { type: 'image', name: 'image/png', delivery: null },
      { type: 'image', name: 'image/jpeg', delivery: null },
      { type: 'file', name: 'docs/logo.png', delivery: 'link' },
    ],
  });
  const snapshot = makeSnapshot([user]);
  // The text and the file name: two hits, none from the picture labels.
  assert.deepEqual(searchAcpTimeline(snapshot, 'png', false), [
    { itemId: 'u1', occurrence: 0 },
    { itemId: 'u1', occurrence: 1 },
  ]);
  assert.deepEqual(searchAcpTimeline(snapshot, 'image/', false), []);
  assert.deepEqual(searchAcpTimeline(snapshot, 'jpeg', false), []);
  assert.deepEqual(searchAcpTimeline(snapshot, 'logo', false), [{ itemId: 'u1', occurrence: 0 }]);
});

test('searchAcpTimeline handles non-overlapping occurrences and splitMatchRuns preserves original casing safely', () => {
  const snapshot = makeSnapshot([messageItem('m1', 'aaaa and Alpha/ALPHA')]);
  const overlaps = searchAcpTimeline(snapshot, 'aa', false);
  assert.deepEqual(overlaps, [
    { itemId: 'm1', occurrence: 0 },
    { itemId: 'm1', occurrence: 1 },
  ]);

  assert.deepEqual(splitMatchRuns('Hello Alpha and ALPHA!', 'alpha', false), [
    { text: 'Hello ', hit: false },
    { text: 'Alpha', hit: true },
    { text: ' and ', hit: false },
    { text: 'ALPHA', hit: true },
    { text: '!', hit: false },
  ]);
  assert.deepEqual(splitMatchRuns('Hello Alpha and ALPHA!', 'ALPHA', true), [
    { text: 'Hello Alpha and ', hit: false },
    { text: 'ALPHA', hit: true },
    { text: '!', hit: false },
  ]);
  assert.deepEqual(splitMatchRuns('plain text', '   ', false), [{ text: 'plain text', hit: false }]);
  assert.deepEqual(splitMatchRuns('', 'alpha', false), []);
});

test('searchAcpTimeline ignores hidden schema fields, non-answerable permission options, and trimmed notice raw text', () => {
  const decidedElic = {
    kind: 'elicitation',
    id: 'elic-decided',
    message: 'Visible message',
    requestedSchema: {
      type: 'object',
      properties: {
        secretField: { type: 'string', title: 'HiddenNeedleTitle', description: 'HiddenNeedleDesc' },
      },
    },
    toolCallId: null,
    decision: 'accepted',
    requestId: null,
    turnId: 'turn-1',
    subagent: null,
  };
  const stalePermTool = toolItem('stale-perm', {
    title: 'Run check',
    permission: {
      requestId: 'req-old',
      turnId: 'turn-1',
      options: [{ optionId: 'o1', name: 'HiddenNeedleOption', kind: 'allow_once' }],
    },
  });
  const trimmedNotice = {
    kind: 'notice',
    id: 'notice-trimmed',
    level: 'info',
    code: 'trimmed',
    text: 'HiddenNeedleTrimmedRaw',
    turnId: 'turn-1',
  };
  const liveSnapshot = makeSnapshot([decidedElic, stalePermTool, trimmedNotice], { pending: [] });
  assert.deepEqual(searchAcpTimeline(liveSnapshot, 'HiddenNeedle', false), []);

  // When the permission request is actually pending in a live session, its option name IS searchable.
  const activePermSnapshot = makeSnapshot([stalePermTool], { pending: ['req-old'], state: 'waiting_permission' });
  assert.deepEqual(searchAcpTimeline(activePermSnapshot, 'HiddenNeedleOption', false), [
    { itemId: 'tool:stale-perm', occurrence: 0 },
  ]);

  // Once the session closes, stale pending permissions are no longer answerable/visible.
  const closedPermSnapshot = makeSnapshot([stalePermTool], { pending: ['req-old'], state: 'closed' });
  assert.deepEqual(searchAcpTimeline(closedPermSnapshot, 'HiddenNeedleOption', false), []);
});

const settingLabels = { mode: '模式', model: '模型', thought: '思考强度' };
const choice = (value, name = value) => ({ value, name, description: null, group: null });

test('acpSettings uses only configOptions when the agent declares them, named by category', () => {
  // The pi adapter: modes that are really thinking levels, the legacy model list and
  // the config options for the same two choices.
  const config = {
    modes: { currentModeId: 'high', availableModes: [{ id: 'low', name: 'Thinking: low', description: null }, { id: 'high', name: 'Thinking: high', description: null }] },
    models: { currentModelId: 'sonnet', availableModels: [{ modelId: 'sonnet', name: 'Sonnet', description: null }, { modelId: 'opus', name: 'Opus', description: null }] },
    options: [
      { id: 'thinking', name: 'Thinking', description: null, category: 'thought_level', type: 'select', currentValue: 'high', options: [choice('low', 'Low'), choice('high', 'High')] },
      { id: 'model', name: 'Model', description: 'The model', category: 'model', type: 'select', currentValue: 'sonnet', options: [choice('sonnet', 'Sonnet'), choice('opus', 'Opus')] },
    ],
  };
  const settings = acpSettings(config, '_model', settingLabels);
  assert.deepEqual(settings.map((setting) => setting.name), ['模型', '思考强度']);
  assert.deepEqual(settings.map((setting) => setting.target), [{ kind: 'config', configId: 'model' }, { kind: 'config', configId: 'thinking' }]);
  assert.equal(settingLabel(settings[0], settings[0].value), 'Sonnet');
  assert.equal(settingLabel(settings[1], settings[1].value), 'High');

  // Another category keeps the agent's own name; an option without choices is no selector.
  const other = acpSettings({ modes: null, models: null, options: [
    { id: 'tone', name: 'Tone', description: null, category: null, type: 'select', currentValue: 'calm', options: [choice('calm')] },
    { id: 'empty', name: 'Empty', description: null, category: 'model', type: 'select', currentValue: '', options: [] },
  ] }, '_model', settingLabels);
  assert.deepEqual(other.map((setting) => setting.name), ['Tone']);
});

test('acpSettings falls back to modes and the legacy models without config options', () => {
  const modesOnly = acpSettings({ modes: { currentModeId: 'ask', availableModes: [{ id: 'ask', name: '提问', description: null }] }, models: null, options: [] }, '_model', settingLabels);
  assert.equal(modesOnly.length, 1);
  assert.equal(modesOnly[0].name, '模式');
  assert.deepEqual(modesOnly[0].target, { kind: 'mode' });

  const legacy = acpSettings({
    modes: { currentModeId: 'ask', availableModes: [{ id: 'ask', name: '提问', description: null }] },
    models: { currentModelId: 'm1', availableModels: [{ modelId: 'm1', name: 'M1', description: null }] },
    // An option with nothing to choose does not count as declaring options.
    options: [{ id: 'empty', name: 'Empty', description: null, category: 'model', type: 'select', currentValue: '', options: [] }],
  }, '_model', settingLabels);
  assert.deepEqual(legacy.map((setting) => setting.name), ['模式', '模型']);
  assert.deepEqual(legacy[1].target, { kind: 'config', configId: '_model' });
  assert.deepEqual(acpSettings(null, '_model', settingLabels), []);
});

test('composerPlaceholder names only what the agent and the session offer', () => {
  const labels = { base: '输入消息', command: '/ 使用命令', file: '@ 引用文件', image: '可粘贴图片', lead: '，', separator: '、' };
  assert.equal(composerPlaceholder({ commands: false, files: false, image: false }, labels), '输入消息');
  const plain = composerPlaceholder({ commands: false, files: true, image: false }, labels);
  assert.equal(plain, '输入消息，@ 引用文件');
  assert.ok(!plain.includes('/'));
  assert.ok(!plain.includes('图片'));
  assert.equal(composerPlaceholder({ commands: true, files: true, image: true }, labels), '输入消息，/ 使用命令、@ 引用文件、可粘贴图片');
  assert.equal(composerPlaceholder({ commands: true, files: false, image: false }, labels), '输入消息，/ 使用命令');
});

test('formatTokens uses K/M/B in every language and usageLevel marks 80% and above', () => {
  assert.equal(formatTokens(132000), '132K');
  assert.equal(formatTokens(500000), '500K');
  assert.equal(formatTokens(1200000), '1.2M');
  assert.equal(formatTokens(2000000), '2M');
  assert.equal(formatTokens(2e9), '2B');
  assert.equal(formatTokens(950), '950');
  assert.deepEqual(usageLevel(132000, 500000), { ratio: 0.264, high: false });
  assert.equal(usageLevel(399999, 500000).high, false);
  assert.equal(usageLevel(400000, 500000).high, true);
  assert.equal(usageLevel(425000, 500000).high, true);
  assert.deepEqual(usageLevel(12000, 0), { ratio: null, high: false });
});

test('toolBodySnapshotEqual ignores output streaming into another call and sees its own terminal', () => {
  const terminal = (terminalId, output) => ({ terminalId, command: 'npm run build', cwd: 'C:/p', output, truncated: false, exitStatus: null, released: false, subagent: null, agentOwned: false });
  const own = terminal('term-own', 'a\n');
  const other = terminal('term-other', 'x\n');
  const base = { state: 'running', directory: 'C:/p', terminals: [own, other], omittedTerminalIds: [] };
  const edit = toolItem('e1', { toolKind: 'edit', content: [{ type: 'diff', path: 'a.css', oldText: 'a', newText: 'b', truncated: false }] });
  const run = toolItem('r1', { toolKind: 'execute', content: [{ type: 'terminal', terminalId: 'term-own' }] });
  // Output for another terminal: a new snapshot, the same body for both calls.
  const otherOutput = { ...base, terminals: [own, terminal('term-other', 'x\ny\n')] };
  assert.equal(toolBodySnapshotEqual(edit, base, otherOutput), true);
  assert.equal(toolBodySnapshotEqual(run, base, otherOutput), true);
  // Output for the call's own terminal, its omission, liveness and directory redraw it.
  const ownOutput = { ...base, terminals: [terminal('term-own', 'a\nb\n'), other] };
  assert.equal(toolBodySnapshotEqual(run, base, ownOutput), false);
  assert.equal(toolBodySnapshotEqual(edit, base, ownOutput), true);
  assert.equal(toolBodySnapshotEqual(run, base, { ...base, terminals: [other], omittedTerminalIds: ['term-own'] }), false);
  assert.equal(toolBodySnapshotEqual(edit, base, { ...base, state: 'closed' }), false);
  assert.equal(toolBodySnapshotEqual(edit, base, { ...base, directory: 'C:/q' }), false);
  // Every other prop compares by identity.
  const props = { id: 'b', call: edit, snapshot: base, searchQuery: '', forceOpen: false };
  assert.equal(toolBodyPropsEqual(props, { ...props, snapshot: otherOutput }), true);
  assert.equal(toolBodyPropsEqual(props, { ...props, searchQuery: 'a' }), false);
  assert.equal(toolBodyPropsEqual(props, { ...props, call: { ...edit } }), false);
});

test('toolBodySnapshotEqual redraws a tool picture when its media record arrives, and only then', () => {
  const picture = (mediaId) => toolItem('i1', { toolKind: 'other', content: [{ type: 'image', mimeType: 'image/png', mediaId }] });
  const noMedia = { state: 'running', directory: 'C:/p', terminals: [], omittedTerminalIds: [], media: [] };
  const record = { id: 'm1', kind: 'image', mimeType: 'image/png', size: 68, messageId: null, toolCallId: 'i1', source: 'tool', available: true, reason: null };
  const withRecord = { ...noMedia, media: [record] };
  const call = picture('m1');
  // The step was already on screen; the picture appears when its record does (R25).
  assert.equal(toolBodySnapshotEqual(call, noMedia, withRecord), false);
  // A second snapshot carrying the same record, or a picture without a record id,
  // changes nothing the body draws.
  assert.equal(toolBodySnapshotEqual(call, withRecord, { ...withRecord }), true);
  assert.equal(toolBodySnapshotEqual(picture(null), noMedia, withRecord), true);
  const other = { ...record, id: 'm2' };
  assert.equal(toolBodySnapshotEqual(call, withRecord, { ...noMedia, media: [other] }), false);
  // Streaming into a terminal still leaves a picture-only body alone.
  const run = toolItem('r1', { toolKind: 'execute', content: [{ type: 'terminal', terminalId: 'term-own' }] });
  assert.equal(toolBodySnapshotEqual(run, withRecord, { ...withRecord, media: [] }), true);
  // A picture that stops being available is a different record, so its reason is drawn.
  assert.equal(toolBodySnapshotEqual(call, withRecord, { ...noMedia, media: [{ ...record, available: false, reason: 'oversize' }] }), false);
});

test('ACP font tokens keep code and meta below the body at every size the panel offers', () => {
  for (let size = TERMINAL_FONT_SIZE_MIN; size <= TERMINAL_FONT_SIZE_MAX; size += 1) {
    const tokens = acpFontTokens(size);
    assert.equal(tokens.base, size);
    assert.ok(tokens.code < tokens.base, `${size}px: code ${tokens.code} must stay below the body`);
    assert.ok(tokens.meta < tokens.code, `${size}px: meta ${tokens.meta} must stay below code`);
    assert.ok(tokens.meta >= 10);
  }
  // Out-of-range and missing values fall back instead of shrinking the hierarchy.
  assert.deepEqual(acpFontTokens(4), { base: TERMINAL_FONT_SIZE_MIN, code: 11, meta: 10 });
  assert.deepEqual(acpFontTokens(64), { base: TERMINAL_FONT_SIZE_MAX, code: 19, meta: 18 });
  assert.equal(acpFontTokens(Number.NaN).base, TERMINAL_FONT_SIZE_DEFAULT);
});

test('acpDisplayVars publishes the size, the reading line height and a column scale', () => {
  const standard = acpDisplayVars(TERMINAL_FONT_SIZE_DEFAULT, 'standard');
  assert.equal(standard['--acp-fs-base'], '14px');
  assert.equal(standard['--acp-fs-code'], '13px');
  assert.equal(standard['--acp-fs-meta'], '12px');
  assert.equal(standard['--acp-font-scale'], '1');
  assert.equal(standard['--acp-line-height'], String(ACP_READING_LINE_HEIGHT.standard));
  // A larger size widens the reading column so the characters per line stay put.
  assert.equal(acpDisplayVars(20, 'standard')['--acp-font-scale'], '1.429');
  assert.ok(ACP_READING_LINE_HEIGHT.compact < ACP_READING_LINE_HEIGHT.standard);
  assert.ok(ACP_READING_LINE_HEIGHT.standard < ACP_READING_LINE_HEIGHT.relaxed);
  assert.equal(acpDisplayVars(14, 'compact')['--acp-line-height'], String(ACP_READING_LINE_HEIGHT.compact));
});

test('the scroll speed reads as a factor of 标准 and only overrides when it differs', () => {
  assert.equal(acpScrollFactor('standard'), 1);
  assert.ok(acpScrollFactor('slow') < 1);
  assert.ok(acpScrollFactor('fast') > 1);
  const event = { deltaY: 120, deltaMode: 0 };
  assert.equal(acpWheelOffset(event, { speed: 'standard', lineHeight: 20, pageHeight: 600 }), null);
  assert.equal(acpWheelOffset({ deltaY: 0, deltaMode: 0 }, { speed: 'fast', lineHeight: 20, pageHeight: 600 }), null);
  assert.equal(acpWheelOffset(event, { speed: 'fast', lineHeight: 20, pageHeight: 600 }), 120 * acpScrollFactor('fast'));
  // Line and page deltas are measured in the surface's own units.
  assert.equal(acpWheelOffset({ deltaY: 3, deltaMode: 1 }, { speed: 'slow', lineHeight: 22, pageHeight: 600 }), 3 * 22 * acpScrollFactor('slow'));
  assert.equal(acpWheelOffset({ deltaY: 1, deltaMode: 2 }, { speed: 'fast', lineHeight: 22, pageHeight: 600 }), 600 * acpScrollFactor('fast'));
});

test('the terminal zoom keys also reach a conversation, with the same modifier', () => {
  const key = (value, extra = {}) => ({ key: value, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...extra });
  assert.equal(acpZoomAction(key('=', { metaKey: true }), { mac: true }), 'in');
  assert.equal(acpZoomAction(key('+', { metaKey: true, shiftKey: true }), { mac: true }), 'in');
  assert.equal(acpZoomAction(key('-', { metaKey: true }), { mac: true }), 'out');
  assert.equal(acpZoomAction(key('0', { metaKey: true }), { mac: true }), 'reset');
  assert.equal(acpZoomAction(key('=', { ctrlKey: true }), { mac: false }), 'in');
  assert.equal(acpZoomAction(key('0', { ctrlKey: true }), { mac: false }), 'reset');
  // The other platform's modifier, Alt, Shift and a plain key stay with the composer.
  assert.equal(acpZoomAction(key('=', { ctrlKey: true }), { mac: true }), null);
  assert.equal(acpZoomAction(key('=', { metaKey: true }), { mac: false }), null);
  assert.equal(acpZoomAction(key('=', { metaKey: true, altKey: true }), { mac: true }), null);
  assert.equal(acpZoomAction(key('=', {}), { mac: true }), null);
  assert.equal(acpZoomAction(key('a', { metaKey: true }), { mac: true }), null);
});

test('the appearance panel words itself for the session kind and only offers a cursor where one exists', () => {
  const pty = appearanceKeys('terminal');
  const acp = appearanceKeys('acp');
  assert.notEqual(pty.title, acp.title);
  assert.notEqual(pty.fontSize, acp.fontSize);
  assert.notEqual(pty.colors, acp.colors);
  assert.equal(acp.cursorBlink, false, '对话没有终端光标');
  assert.equal(pty.cursorBlink, true);
  assert.equal(pty.note, null);
  assert.equal(acp.note, 'sessions.acpDisplayNote');
  // The colour choices name what the panel describes: a conversation has no terminal
  // in it, so it does not offer "深色终端 / 浅色终端".
  assert.equal(pty.themeDark, 'sessions.termThemeDark');
  assert.equal(pty.themeLight, 'sessions.termThemeLight');
  assert.equal(acp.themeDark, 'sessions.acpThemeDark');
  assert.equal(acp.themeLight, 'sessions.acpThemeLight');
  // The shared controls (行距, 滚动速度, 提示音) keep one wording for both kinds.
  assert.equal(acp.title, 'sessions.displaySettingsAcp');
});

const noticeState = (state, pendingCount = 0, endReason = '') => ({ state, pendingCount, endReason });

test('a reminder is an edge: a finished turn, a new request or an unexpected disconnect', () => {
  assert.equal(acpNoticeEdge(null, noticeState('ready')), null, '首次登记只是基线');
  assert.equal(acpNoticeEdge(noticeState('ready'), noticeState('ready')), null);
  assert.equal(acpNoticeEdge(noticeState('running'), noticeState('running')), null, '输出流不是提醒');
  assert.equal(acpNoticeEdge(noticeState('running'), noticeState('ready')), 'turn');
  assert.equal(acpNoticeEdge(noticeState('stopping'), noticeState('ready')), 'turn');
  assert.equal(acpNoticeEdge(noticeState('ready'), noticeState('waiting_permission', 1)), 'waiting');
  assert.equal(acpNoticeEdge(noticeState('waiting_permission', 1), noticeState('waiting_permission', 1)), null);
  assert.equal(acpNoticeEdge(noticeState('waiting_permission', 1), noticeState('waiting_permission', 2)), 'waiting', '第二个请求也要提醒');
  // 回合进行中被断开仍是断开，而不是“回合结束”。
  assert.equal(acpNoticeEdge(noticeState('running'), noticeState('closed', 0, 'exited')), 'disconnected');
  assert.equal(acpNoticeEdge(noticeState('closed', 0, 'exited'), noticeState('closed', 0, 'exited')), null, '断线只说一次');
  assert.equal(acpNoticeEdge(noticeState('starting'), noticeState('failed', 0, 'failed')), 'disconnected');
  // 已完成回合后的空闲断开：这一条曾因以“上一回合原因”为判据而永久静音。
  assert.equal(acpNoticeEdge(noticeState('ready'), noticeState('closed', 0, 'exited')), 'disconnected');
  assert.equal(acpNoticeEdge(noticeState('ready'), noticeState('failed', 0, 'failed')), 'disconnected', 'fail() 结束也要提醒');
  // 用户主动关闭或退出应用不是意外，保持静音。
  assert.equal(acpNoticeEdge(noticeState('ready'), noticeState('closed', 0, 'closed')), null);
  assert.equal(acpNoticeEdge(noticeState('running'), noticeState('closed', 0, 'closed')), null);
  // 首次登记即使已经是结束状态也只是基线。
  assert.equal(acpNoticeEdge(null, noticeState('closed', 0, 'exited')), null);
  // 结束原因只写一次：再次发布同一结束原因不再提醒。
  assert.equal(acpNoticeEdge(noticeState('ready', 0, ''), noticeState('closed', 0, 'exited')), 'disconnected');
  assert.equal(acpNoticeEdge(noticeState('closed', 0, 'exited'), noticeState('failed', 0, 'failed')), null);
  assert.equal(acpNoticeChime('disconnected'), 'exit');
  assert.equal(acpNoticeChime('turn'), 'bell');
  assert.equal(acpNoticeChime('waiting'), 'bell');
});

test('the reminder waits for a background session and never repeats for the one being read', () => {
  const base = { soundEnabled: true, viewing: false, windowFocused: false, now: 10_000, lastAt: 0 };
  assert.equal(acpNoticeAllowed(base), true, '后台会话在任意标签页都要提醒');
  assert.equal(acpNoticeAllowed({ ...base, viewing: true, windowFocused: false }), true, '窗口失焦时仍提醒');
  assert.equal(acpNoticeAllowed({ ...base, viewing: true, windowFocused: true }), false, '正在看着这个会话就不重复提醒');
  assert.equal(acpNoticeAllowed({ ...base, viewing: false, windowFocused: true }), true);
  assert.equal(acpNoticeAllowed({ ...base, soundEnabled: false }), false);
  assert.equal(acpNoticeAllowed({ ...base, lastAt: 10_000 - 100 }), false, '同一个会话按间隔节流');
  assert.equal(acpNoticeAllowed({ ...base, lastAt: 10_000 - ACP_NOTICE_MIN_GAP_MS }), true);
});

/* ---------- Selector listbox, `@` files, queue and phase models (R19–R21) ---------- */

const setting = (options, extra = {}) => ({
  key: 'model', target: { kind: 'config', configId: '_model' }, name: '模型',
  description: null, category: 'model', type: 'select', value: 'opus-5.5', options, ...extra,
});

const MODELS = [
  { value: 'opus-4.5', name: 'Claude Opus 4.5', description: '上一代', group: 'Anthropic' },
  { value: 'opus-5.5', name: 'Claude Opus 5.5', description: '最新', group: 'Anthropic' },
  { value: 'sonnet-4.5', name: 'Claude Sonnet 4.5', description: '更快', group: 'Anthropic' },
  { value: 'gpt-5', name: 'GPT-5', description: '通用', group: 'OpenAI' },
];

const labels = (rows) => rows.map((row) => (row.kind === 'group' ? `[${row.label}]` : row.label));

test('a filter matches characters in order, keeps the label whole and marks what it hit', () => {
  const all = fuzzyMatch('Claude Opus 4.5', '');
  assert.equal(all.score, 0);
  assert.deepEqual(all.runs, [{ text: 'Claude Opus 4.5', hit: false }]);

  const opus = fuzzyMatch('Claude Opus 4.5', 'OPUS');
  assert.ok(opus);
  assert.equal(opus.runs.map((run) => run.text).join(''), 'Claude Opus 4.5', '高亮只切分标签，不改字');
  assert.deepEqual(opus.runs.filter((run) => run.hit).map((run) => run.text), ['Opus']);
  // The version at the end of the name is what tells two models apart.
  const version = fuzzyMatch('Claude Opus 4.5', '4.5');
  assert.ok(version);
  assert.deepEqual(version.runs.filter((run) => run.hit).map((run) => run.text), ['4.5']);
  assert.ok(version.score > fuzzyMatch('Claude Opus 4.5', '45').score, '连着的字符比跳着的高');
  // Out of order or missing: no match at all.
  assert.equal(fuzzyMatch('Claude Opus 4.5', '5o'), null);
  assert.equal(fuzzyMatch('Claude Opus 4.5', 'xyz'), null);
  assert.equal(fuzzyMatch('GPT-5', 'g5').runs.filter((run) => run.hit).map((run) => run.text).join(''), 'G5');
});

test('a narrow selector still tells two versions apart', () => {
  assert.deepEqual(distinguishingLabels(['Claude Opus 4.5', 'Claude Opus 5.5', 'Claude Sonnet 4.5']),
    ['Opus 4.5', 'Opus 5.5', 'Sonnet 4.5']);
  // At least two words are kept, so the family a tail belongs to stays readable.
  assert.deepEqual(distinguishingLabels(['gpt-5 low', 'gpt-5 high']), ['gpt-5 low', 'gpt-5 high']);
  assert.deepEqual(distinguishingLabels(['Model One', 'Model Two']), ['Model One', 'Model Two']);
  assert.deepEqual(distinguishingLabels(['a 4.5', 'b 4.5']), ['a 4.5', 'b 4.5'], '相同的结尾要靠更多字区分');
  assert.deepEqual(distinguishingLabels(['Only one']), ['Only one']);
  assert.deepEqual(distinguishingLabels([]), []);
  assert.equal(settingTriggerLabel(setting(MODELS), 'sonnet-4.5'), 'Sonnet 4.5');
  assert.equal(settingTriggerLabel(setting(MODELS), 'gpt-5'), 'GPT-5');
  assert.equal(settingTriggerLabel(setting(MODELS), 'gone'), 'gone', '未知值原样显示，不假装是某个选项');
  assert.equal(settingTriggerLabel(setting([], { type: 'boolean', value: true }), true), 'true');
});

test('the open selector lists groups once, marks the current option and keeps a filter from leaving empty groups', () => {
  const rows = settingRows(setting(MODELS), 'opus-5.5', '');
  assert.deepEqual(labels(rows), ['[Anthropic]', 'Claude Opus 4.5', 'Claude Opus 5.5', 'Claude Sonnet 4.5', '[OpenAI]', 'GPT-5']);
  assert.deepEqual(rows.filter((row) => row.current).map((row) => row.value), ['opus-5.5']);
  assert.deepEqual(selectableRows(rows), [1, 2, 3, 5], '分组标题不能被键盘选中');

  // A filter ranks inside each group and never repeats a heading.
  const opus = settingRows(setting(MODELS), 'opus-5.5', 'opus');
  assert.deepEqual(labels(opus), ['[Anthropic]', 'Claude Opus 4.5', 'Claude Opus 5.5']);
  assert.deepEqual(opus.filter((row) => row.current).map((row) => row.value), ['opus-5.5']);
  // A description matches too, unhighlighted: the name stays readable as one piece.
  const latest = settingRows(setting(MODELS), 'opus-5.5', '最新');
  assert.deepEqual(labels(latest), ['[Anthropic]', 'Claude Opus 5.5']);
  assert.deepEqual(latest[1].runs, [{ text: 'Claude Opus 5.5', hit: false }]);
  // Nothing matches: no rows at all, and no heading left behind.
  assert.deepEqual(settingRows(setting(MODELS), 'opus-5.5', 'zzz'), []);
  // An ungrouped option gets no heading.
  assert.deepEqual(labels(settingRows(setting([{ value: 'a', name: 'A', description: null, group: null }]), 'a', '')), ['A']);
});

test('one letter jumps to the next matching option and wraps; no key lands on a heading', () => {
  const rows = settingRows(setting(MODELS), 'opus-5.5', '');
  assert.equal(typeaheadRow(rows, 1, 'g'), 5);
  assert.equal(typeaheadRow(rows, 5, 'c'), 1, '结尾回到开头');
  assert.equal(typeaheadRow(rows, 5, 'G'), 5, '再按同一个字母回到自己（唯一的 G）');
  assert.equal(typeaheadRow(rows, 1, 's'), -1, '只按开头的字母跳，名字中间的字母不跳');
  assert.equal(typeaheadRow(rows, 1, 'x'), -1);
  assert.equal(typeaheadRow(rows, 1, ''), -1);
  assert.equal(typeaheadRow([], 0, 'a'), -1);
  // Landing on a heading position still finds the first option after it.
  assert.equal(typeaheadRow(rows, 0, 'g'), 5);
});

test('the open list stays inside the window: it flips above near the bottom and takes the room it has', () => {
  const viewport = { width: 1360, height: 800 };
  const popup = { width: 260, height: 400 };
  const mid = listboxPlacement({ anchor: { top: 200, bottom: 228, left: 100 }, popup, viewport });
  assert.deepEqual(mid, { top: 232, left: 100, placement: 'below', maxHeight: 400, width: 260 });

  const low = listboxPlacement({ anchor: { top: 700, bottom: 728, left: 100 }, popup, viewport });
  assert.equal(low.placement, 'above');
  assert.equal(low.top, 296, '翻转后仍从按钮上方贴住');
  assert.equal(low.maxHeight, 400);

  // Neither side has room for everything: the list flips and is cut to the room above.
  const tight = listboxPlacement({ anchor: { top: 300, bottom: 328, left: 100 }, popup, viewport: { width: 1360, height: 700 } });
  assert.equal(tight.placement, 'below');
  assert.equal(tight.maxHeight, 360, '高度被限制在窗内可用空间');
  assert.ok(tight.top + tight.maxHeight <= 700 - 8);

  // Near the bottom with a short window above: it keeps a usable height rather than a sliver.
  const sliver = listboxPlacement({ anchor: { top: 120, bottom: 148, left: 100 }, popup, viewport: { width: 1360, height: 200 } });
  assert.equal(sliver.placement, 'below');
  assert.equal(sliver.maxHeight, 120);

  // A list wider than the window is cut and pushed to the margin, not off screen.
  const wide = listboxPlacement({ anchor: { top: 200, bottom: 228, left: 1300 }, popup: { width: 1400, height: 200 }, viewport });
  assert.equal(wide.width, 1344);
  assert.equal(wide.left, 8);
  const edge = listboxPlacement({ anchor: { top: 200, bottom: 228, left: 1300 }, popup, viewport });
  assert.equal(edge.left, 1092);
});

const FILES = ['src/lib/native.ts', 'src/lib/other.ts', 'src/main.ts', 'README.md', 'docs/guide.md'];

test('the @ list offers real folders to open, real files to attach, and marks the typed characters', () => {
  assert.deepEqual(mentionOptions(FILES, '').map((row) => [row.kind, row.path]), [
    ['directory', 'docs/'], ['directory', 'src/'], ['file', 'README.md'],
  ], '目录在前，且只列真实存在的目录');
  // A folder row reads as the path it opens, trailing slash included, so it never
  // looks like a file to attach.
  assert.deepEqual(mentionOptions(FILES, '').map((row) => row.runs.map((run) => run.text).join('')), ['docs/', 'src/', 'README.md']);

  const native = mentionOptions(FILES, 'nat');
  assert.deepEqual(native.map((row) => row.path), ['src/lib/native.ts']);
  assert.deepEqual(native[0].runs.filter((run) => run.hit).map((run) => run.text).join(''), 'nat');
  assert.equal(native[0].runs.map((run) => run.text).join(''), 'src/lib/native.ts');

  // A directory narrows the query instead of attaching: its own name must match too.
  assert.deepEqual(mentionOptions(FILES, 'src/').map((row) => [row.kind, row.path]), [
    ['directory', 'src/lib/'], ['file', 'src/main.ts'],
  ]);
  assert.deepEqual(mentionOptions(FILES, 'src/').map((row) => row.runs.map((run) => run.text).join('')), ['src/lib/', 'src/main.ts']);
  assert.deepEqual(mentionOptions(FILES, 'src/lib/n').map((row) => row.path), ['src/lib/native.ts']);
  // A folder whose name does not match is never offered for that query.
  assert.deepEqual(mentionOptions(FILES, 'guide').map((row) => [row.kind, row.path]), [['file', 'docs/guide.md']]);
  assert.deepEqual(mentionOptions(FILES, 'zzz'), []);
});

test('files used earlier in the session come first, and a huge repository list is cut', () => {
  const rows = mentionOptions(['b.ts', 'a.ts'], '', ['b.ts']);
  assert.deepEqual(rows.map((row) => [row.path, row.recent]), [['b.ts', true], ['a.ts', false]]);
  const many = Array.from({ length: 260 }, (_, index) => `file-${index}.ts`);
  assert.equal(mentionOptions(many, '').length, 200);
});

test('a draft shows its @ references as removable chips, and only a real reference counts', () => {
  const refs = draftReferences('看下 @src/main.ts 和 @README.md');
  assert.deepEqual(refs.map((ref) => ref.path), ['src/main.ts', 'README.md']);
  assert.equal('看下 @src/main.ts 和 @README.md'.slice(refs[0].start, refs[0].end), '@src/main.ts');
  assert.deepEqual(draftReferences('@"docs/my file.md" 在这').map((ref) => ref.path), ['docs/my file.md']);
  assert.deepEqual(draftReferences('a@b.com 不是引用'), []);
  assert.deepEqual(draftReferences('没有引用'), []);

  const removed = removeReference('看下 @src/main.ts 和 @README.md', refs[0]);
  assert.equal(removed.text, '看下 和 @README.md');
  const last = removeReference('看下 @src/main.ts', draftReferences('看下 @src/main.ts')[0]);
  assert.deepEqual(last, { text: '看下', caret: 2 });
  const only = removeReference('@src/main.ts', draftReferences('@src/main.ts')[0]);
  assert.deepEqual(only, { text: '', caret: 0 });
});

test('an unavailable target says why instead of showing an empty local list', () => {
  assert.equal(filesUnavailableKey('sshTargetChannelUnverified'), 'sessions.acpFilesTargetUnverified');
  assert.equal(filesUnavailableKey('endpointTransportNoTargetAccess'), 'sessions.acpFilesTargetEndpoint');
  assert.equal(filesUnavailableKey(null), 'sessions.acpFilesTargetLocal');
  assert.equal(filesUnavailableKey(undefined), 'sessions.acpFilesTargetLocal');
});

const accessRequest = (id, requestId, decision = 'pending') => ({
  kind: 'access', id, requestId, decision, category: 'read', path: '/etc/hosts', turnId: 't1', subagent: null, userPath: null,
});
const formRequest = (id, requestId, decision = 'pending') => ({
  kind: 'elicitation', id, requestId, decision, message: '怎么继续？', schema: null, turnId: 't1', subagent: null,
});
const phaseOf = (state, pending = [], timeline = []) => acpRunPhase({ state, pending, timeline });

test('the five states come from one snapshot: output, waiting for an answer, waiting for approval, idle, disconnected', () => {
  assert.deepEqual(phaseOf('ready'), { phase: 'idle', labelKey: 'sessions.stateIdle', action: 'send', waitingFor: null, asksQuestion: false });
  const output = phaseOf('running');
  assert.deepEqual([output.phase, output.labelKey, output.action, output.waitingFor], ['output', 'sessions.stateStreaming', 'stop', 'agent']);
  // A form is a question; a card that authorizes something is an approval.
  const question = phaseOf('running', ['r1'], [formRequest('e1', 'r1')]);
  assert.deepEqual([question.phase, question.labelKey, question.action, question.asksQuestion], ['waiting_answer', 'sessions.taskNeedsAnswer', 'stop', true]);
  const approval = phaseOf('waiting_permission', ['r1'], [accessRequest('a1', 'r1')]);
  assert.deepEqual([approval.phase, approval.labelKey, approval.action], ['waiting_permission', 'sessions.taskNeedsApproval', 'stop']);
  // A state with nothing to answer still says the turn is stoppable.
  const silent = phaseOf('waiting_permission');
  assert.deepEqual([silent.phase, silent.labelKey, silent.action, silent.waitingFor], ['waiting_permission', 'sessions.acpStateWaiting', 'stop', 'approval']);
  // Ended conversations own no action: the ended bar leads from there.
  for (const state of ['closed', 'failed']) {
    const ended = phaseOf(state, ['r1'], [accessRequest('a1', 'r1')]);
    assert.deepEqual([ended.phase, ended.action, ended.waitingFor], ['disconnected', 'none', null], state);
  }
  assert.equal(phaseOf('failed').labelKey, 'sessions.acpStateFailed');
  assert.equal(phaseOf('auth_required').phase, 'login');
  assert.deepEqual([phaseOf('starting').action, phaseOf('stopping').action, phaseOf('stopping').waitingFor], ['stop', 'stop', 'agent']);
});

test('a long wait reads in seconds and then in minutes, and a short one says nothing', () => {
  assert.equal(waitedSpan(0), null);
  assert.equal(waitedSpan(ACP_WAITED_AFTER_MS - 1), null);
  assert.deepEqual(waitedSpan(ACP_WAITED_AFTER_MS), { minutes: 0, seconds: 10 });
  assert.deepEqual(waitedSpan(65_400), { minutes: 1, seconds: 5 });
  assert.deepEqual(waitedSpan(600_000), { minutes: 10, seconds: 0 });
  assert.equal(waitedSpan(Number.NaN), null);
  assert.equal(waitedSpan(Number.POSITIVE_INFINITY), null);
});

test('displayPath shortens a path inside the session directory and keeps any other whole', () => {
  // Windows: the root compares without case, and the relative tail reads with `/`.
  assert.equal(displayPath('C:\\Projects\\cliora', 'C:\\Projects\\Cliora\\src\\a.css'), 'src/a.css');
  assert.equal(displayPath('/home/me/app', '/home/me/app/src/main.ts'), 'src/main.ts');
  assert.equal(displayPath('/home/me/app', 'file:///home/me/app/docs/a.md'), 'docs/a.md');
  // Outside, already relative, the directory itself, climbing out, or no directory: unchanged.
  assert.equal(displayPath('C:\\Projects\\cliora', 'D:\\shared\\tokens.css'), 'D:\\shared\\tokens.css');
  assert.equal(displayPath('/home/me/app', 'src/a.ts'), 'src/a.ts');
  assert.equal(displayPath('/home/me/app', '/home/me/app'), '/home/me/app');
  assert.equal(displayPath('/home/me/app', '/home/me/app/../other/x.ts'), '/home/me/app/../other/x.ts');
  assert.equal(displayPath('', '/home/me/app/a.ts'), '/home/me/app/a.ts');
  assert.equal(displayPath(null, '/home/me/app/a.ts'), '/home/me/app/a.ts');
});

test('inlineRuns parses inline code and bold headings cleanly and previewText strips both', () => {
  assert.deepEqual(inlineRuns('还剩 `AcpConversation.module.css` 里一处 `margin: 3px`，**继续处理**。'), [
    { text: '还剩 ', kind: 'text' },
    { text: 'AcpConversation.module.css', kind: 'code' },
    { text: ' 里一处 ', kind: 'text' },
    { text: 'margin: 3px', kind: 'code' },
    { text: '，', kind: 'text' },
    { text: '继续处理', kind: 'strong' },
    { text: '。', kind: 'text' },
  ]);
  assert.equal(
    previewText('**Inspecting** `AcpStep.tsx` **Next**\ncheck `acp.module.css`'),
    'Inspecting AcpStep.tsx Next check acp.module.css',
  );
  assert.equal(previewText('**Step A****Step B**'), 'Step A · Step B');
});

/* ---------- T3: Process dedup, subagent nesting, changedFilesModel, fence/classifier/userQuestion, config tiering & image refs ---------- */

const subagentItem = (id, sessionId, extra = {}) => ({
  kind: 'subagent',
  id,
  sessionId,
  parent: null,
  title: `Subagent ${sessionId}`,
  description: null,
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
  ...extra,
});

test('summarizeProcess merges think tools and thought messages into one thought bucket without losing failures', () => {
  const items = [
    thought('th1', 'planning'),
    toolItem('tk1', { toolKind: 'think', status: 'completed' }),
    toolItem('r1', { toolKind: 'read', status: 'completed' }),
    toolItem('tk2', { toolKind: 'think', status: 'failed' }),
    thought('th2', 'rechecking'),
  ];
  const summary = summarizeProcess(items);
  assert.deepEqual(summary, {
    steps: 5,
    kinds: [{ kind: 'read', count: 1 }, { kind: 'thought', count: 4 }],
    failed: 1,
    files: 0,
  });
  assert.equal(processItemKind(items[0]), 'thought');
  assert.equal(processItemKind(items[1]), 'thought');
  assert.equal(processItemKind(items[2]), 'read');
  assert.equal(processItemKind(notice('n1')), null);
});

test('buildSegments nests child-session items into their subagent segment without fragmenting the main process', () => {
  const child1 = toolItem('ct1', { subagent: 'child-1', toolKind: 'read' });
  const child2 = messageItem('cm1', 'child progress', { subagent: 'child-1' });
  const child3 = toolItem('ct2', { subagent: 'child-1', toolKind: 'execute' });
  const timeline = [
    user('u1'),
    subagentItem('sub:child-1', 'child-1'),
    toolItem('m1', { toolKind: 'read' }),
    child1,
    notice('n-host', 'info', ''),
    child2,
    toolItem('m2', { toolKind: 'edit' }),
    child3,
    thought('th-tail', 'wrapping up'),
    messageItem('reply', 'All done.'),
    turnEnd('turn-1'),
  ];
  const segments = buildSegments(timeline);
  assert.deepEqual(shape(segments), [
    'u1',
    'subagent:sub:child-1[tool:ct1,cm1,tool:ct2]',
    'process[tool:m1,n-host,tool:m2,th-tail]',
    'reply',
    'turn-1-end',
  ]);
  const byItem = groupIdByItem(segments);
  assert.equal(byItem.get('tool:ct1'), 'sub:child-1');
  assert.equal(byItem.get('cm1'), 'sub:child-1');
  assert.equal(byItem.get('tool:ct2'), 'sub:child-1');
  assert.equal(byItem.get('sub:child-1'), undefined);
  assert.equal(byItem.get('tool:m1'), 'process:tool:m1');
  assert.equal(byItem.get('n-host'), 'process:tool:m1');
  assert.equal(byItem.get('th-tail'), 'process:tool:m1');

  // Cross-round child items still nest accurately and createSegmentBuilder matches buildSegments.
  const crossRound = [
    ...timeline,
    user('u2', 'turn-2'),
    messageItem('cm-late', 'late child note', { turnId: 'turn-2', subagent: 'child-1' }),
    messageItem('r2', 'second reply', { turnId: 'turn-2' }),
  ];
  const build = createSegmentBuilder();
  build(timeline, { turnOpen: false, pending: [] });
  const built = build(crossRound, { turnOpen: false, pending: [] });
  assert.deepEqual(built, buildSegments(crossRound, { turnOpen: false, pending: [] }));
  const subSeg = built.find((segment) => segment.kind === 'subagent');
  assert.ok(subSeg);
  assert.deepEqual(subSeg.children.map((item) => item.id), ['tool:ct1', 'cm1', 'tool:ct2', 'cm-late']);
});

test('changedFilesModel aggregates per-file diffs, change kinds, line counts, stepIds, and filters cleanly', () => {
  const items = [
    toolItem('s1', {
      title: 'Create helper',
      toolKind: 'edit',
      content: [{
        type: 'diff',
        path: '/work/repo/src/new.ts',
        oldText: null,
        newText: 'export const a = 1;\nexport const b = 2;\n',
        truncated: false,
        change: 'add',
        oldPath: null,
        isBinary: false,
        partial: false,
      }],
    }),
    toolItem('s2', {
      title: 'Refine helper',
      toolKind: 'edit',
      content: [{
        type: 'diff',
        path: '/work/repo/src/new.ts',
        oldText: 'export const a = 1;\nexport const b = 2;\n',
        newText: 'export const a = 1;\nexport const b = 3;\nexport const c = 4;\n',
        truncated: true,
        change: 'modify',
        oldPath: null,
        isBinary: false,
        partial: true,
      }],
    }),
    toolItem('s3', {
      title: 'Remove obsolete file',
      toolKind: 'delete',
      locations: [{ path: '/work/repo/src/old.ts', line: null }],
    }),
    toolItem('s4', {
      title: 'Rename asset',
      toolKind: 'move',
      content: [{
        type: 'diff',
        path: '/work/repo/assets/logo-v2.png',
        oldText: null,
        newText: '',
        truncated: false,
        change: 'rename',
        oldPath: '/work/repo/assets/logo.png',
        isBinary: true,
        partial: false,
      }],
    }),
    toolItem('s5', {
      title: 'Read README',
      toolKind: 'read',
      locations: [{ path: '/work/repo/README.md', line: 1 }],
    }),
  ];

  const entries = extractChangedFiles(items);
  assert.equal(entries.length, 3);

  const created = entries[0];
  assert.equal(created.path, '/work/repo/src/new.ts');
  assert.deepEqual(created.stepIds, ['tool:s1', 'tool:s2']);
  assert.equal(created.stepId, 'tool:s1');
  assert.equal(created.lastStepId, 'tool:s2');
  assert.equal(created.count, 2);
  assert.equal(created.hasDiff, true);
  assert.equal(created.change, 'add');
  assert.equal(created.truncated, true);
  assert.equal(created.partial, true);
  assert.equal(created.diffs.length, 2);
  assert.equal(created.added, 4); // 2 added on create + 2 inserted on modify
  assert.equal(created.removed, 1); // 1 removed on modify
  assert.deepEqual(created.summaries, ['Create helper', 'Refine helper']);

  const deleted = entries[1];
  assert.equal(deleted.path, '/work/repo/src/old.ts');
  assert.equal(deleted.hasDiff, false);
  assert.equal(deleted.change, 'delete');
  assert.deepEqual(deleted.summaries, ['Remove obsolete file']);

  const renamed = entries[2];
  assert.equal(renamed.oldPath, '/work/repo/assets/logo.png');
  assert.equal(renamed.isBinary, true);
  assert.equal(renamed.added, 0);
  assert.equal(renamed.removed, 0);

  assert.deepEqual(summarizeChangedFiles(entries), { files: 3, added: 4, removed: 1 });
  assert.deepEqual(filterChangedFiles(entries, 'src/new', '/work/repo').map((e) => e.path), ['/work/repo/src/new.ts']);
  assert.deepEqual(filterChangedFiles(entries, 'logo.png', '/work/repo').map((e) => e.path), ['/work/repo/assets/logo-v2.png']);

  // Large-file O(N) fallback above DIFF_EXACT_LINE_LIMIT stays exact for localized edits.
  const bigBefore = Array.from({ length: DIFF_EXACT_LINE_LIMIT }, (_, i) => `line-${i}`).join('\n');
  const hugeLines = Array.from({ length: 6000 }, (_, i) => `const v${i} = ${i};`);
  const hugeAfter = [...hugeLines.slice(0, 4500), 'const updatedA = 1;', 'const updatedB = 2;', 'const updatedC = 3;', ...hugeLines.slice(4501)];
  assert.deepEqual(estimateDiffStats(hugeLines.join('\n'), hugeAfter.join('\n')), { added: 3, removed: 1 });
  const bigAfter = `${bigBefore}\nextra-1\nextra-2`;
  assert.deepEqual(estimateDiffStats(bigBefore, bigAfter), { added: 2, removed: 0 });
  assert.deepEqual(estimateDiffStats('A\nB\nB\nC', 'B\nC\nB\nA'), { added: 2, removed: 2 });
});

test('stripOuterCodeFence strips only a single complete wrapping fence and preserves embedded blocks', () => {
  assert.equal(stripOuterCodeFence('```console\nhello world\n```'), 'hello world');
  assert.equal(stripOuterCodeFence('\n```sh\r\necho a\r\necho b\r\n```\r\n'), 'echo a\necho b');
  assert.equal(stripOuterCodeFence('~~~\nline 1\n~~~'), 'line 1');
  assert.equal(stripOuterCodeFence('````markdown\n```js\nconst x = 1;\n```\n````'), '```js\nconst x = 1;\n```');
  assert.equal(stripOuterCodeFence('```\n```'), '');

  // Negative cases must be returned verbatim.
  const twoBlocks = '```ts\nconst a = 1;\n```\n```ts\nconst b = 2;\n```';
  assert.equal(stripOuterCodeFence(twoBlocks), twoBlocks);
  const proseBefore = 'Result:\n```\nok\n```';
  assert.equal(stripOuterCodeFence(proseBefore), proseBefore);
  const proseAfter = '```\nok\n```\nDone.';
  assert.equal(stripOuterCodeFence(proseAfter), proseAfter);
  const unclosed = '```console\nstill open';
  assert.equal(stripOuterCodeFence(unclosed), unclosed);
  const backtickInfo = '```a`b\nfoo\n```';
  assert.equal(stripOuterCodeFence(backtickInfo), backtickInfo);
  assert.equal(stripOuterCodeFence('plain text'), 'plain text');
});

test('parseSessionMessageMeta turns role and decision lines into chips and shortens long session ids', () => {
  // The dispatch in the screenshot: role and decision on one line, the rest is the summary.
  const inline = parseSessionMessageMeta(
    'role: reviewer decision: proceed 审查通过，可以合并',
    'owner-0f3c1a2b-9d8e-4c1f-a7b1',
    '7f9e2c1d-4b3a-4e5f-9a8b-112233445566',
  );
  assert.deepEqual(inline.chips, [
    { kind: 'role', key: 'role', value: 'reviewer', tone: 'neutral' },
    { kind: 'verdict', key: 'decision', value: 'proceed', tone: 'success' },
  ]);
  assert.equal(inline.summary, '审查通过，可以合并');
  // Long ids read as their first 8 characters and keep the whole id for copying.
  assert.deepEqual(inline.sender, { full: 'owner-0f3c1a2b-9d8e-4c1f-a7b1', short: 'owner-0f' });
  assert.deepEqual(inline.recipient, { full: '7f9e2c1d-4b3a-4e5f-9a8b-112233445566', short: '7f9e2c1d' });

  // Key lines after a heading, markdown bold and list markers, a blocked decision and a concerns list.
  const lines = parseSessionMessageMeta('## Review T3\n- **Role**: reviewer\n- **Decision:** blocked\nconcerns: [scroll, focus]\nstatus: completed\n\nDetails follow.', 'main', 'worker-ui');
  assert.deepEqual(lines.chips.map((chip) => [chip.kind, chip.value, chip.tone]), [
    ['role', 'reviewer', 'neutral'],
    ['verdict', 'blocked', 'danger'],
    ['status', 'completed', 'success'],
  ], 'at most three chips, role, verdict and status first');
  assert.equal(lines.summary, 'Review T3');
  assert.deepEqual(lines.sender, { full: 'main', short: 'main' }, 'readable names stay whole');
  assert.deepEqual(lines.recipient, { full: 'worker-ui', short: 'worker-ui' });

  // A JSON report and Chinese keys read the same way.
  const json = parseSessionMessageMeta('{"status":"completed_with_concerns","decision":"pass","summary":"Looks good"}');
  assert.deepEqual(json.chips.map((chip) => [chip.kind, chip.value, chip.tone]), [['verdict', 'pass', 'success'], ['status', 'completed_with_concerns', 'warning']]);
  assert.equal(json.summary, 'Looks good');
  const zh = parseSessionMessageMeta('角色：评审\n结论：不通过\n滚动恢复仍会跳顶');
  assert.deepEqual(zh.chips.map((chip) => [chip.kind, chip.value, chip.tone]), [['role', '评审', 'neutral'], ['verdict', '不通过', 'danger']]);
  assert.equal(zh.summary, '滚动恢复仍会跳顶');

  // Nothing to parse: the first meaningful line and the ids, never invented chips.
  const plain = parseSessionMessageMeta('## Implement T3\n\nThe result: the build passed.', 'owner', null);
  assert.deepEqual(plain.chips, []);
  assert.equal(plain.summary, 'Implement T3');
  assert.deepEqual(plain.sender, { full: 'owner', short: 'owner' });
  assert.equal(plain.recipient, null);
  // Empty values are not chips; a missing text degrades to an empty summary.
  assert.deepEqual(parseSessionMessageMeta('concerns: []\nstatus: none\nAll good').chips, []);
  assert.equal(parseSessionMessageMeta('concerns: []\nstatus: none\nAll good').summary, 'All good');
  assert.deepEqual(parseSessionMessageMeta(null), { chips: [], summary: '', sender: null, recipient: null });
  // Keys inside a code fence or deep in prose are not the message's own fields.
  assert.deepEqual(parseSessionMessageMeta('Please review.\n```yaml\nrole: reviewer\n```').chips, []);

  // A key alone on its line owns its whole value: a multi-word role and decision are not cut,
  // and `request changes` reads as the danger verdict it is.
  const multi = parseSessionMessageMeta('Role: Code Reviewer\nDecision: request changes');
  assert.deepEqual(multi.chips.map((chip) => [chip.kind, chip.value, chip.tone]), [['role', 'Code Reviewer', 'neutral'], ['verdict', 'request changes', 'danger']]);
  assert.equal(multi.summary, '', 'no word of a value leaks into the summary');
  // A value ends at a clause break; the rest is the summary.
  const clause = parseSessionMessageMeta('Decision: request changes, see below');
  assert.deepEqual(clause.chips.map((chip) => [chip.value, chip.tone]), [['request changes', 'danger']]);
  assert.equal(clause.summary, 'see below');
  assert.deepEqual(parseSessionMessageMeta('decision: completed with concerns').chips.map((chip) => [chip.value, chip.tone]), [['completed with concerns', 'warning']]);
  // Several keys on one line: a segment between keys is whole, and the last key's known phrase
  // is taken before the message's own text.
  const several = parseSessionMessageMeta('role: code reviewer, decision: request changes 需要修改');
  assert.deepEqual(several.chips.map((chip) => [chip.kind, chip.value, chip.tone]), [['role', 'code reviewer', 'neutral'], ['verdict', 'request changes', 'danger']]);
  assert.equal(several.summary, '需要修改');
  // Prose after a key is no chip: it stays the message's text, with its key.
  const prose = parseSessionMessageMeta('Status: the build is green and ready');
  assert.deepEqual(prose.chips, []);
  assert.equal(prose.summary, 'Status: the build is green and ready');
  assert.deepEqual(parseSessionMessageMeta('status: The tests pass and the scroll restore works now').chips, []);

  // A verdict ending its sentence leaves no bare '.' summary; the next line or sentence is the summary.
  const period = parseSessionMessageMeta('Decision: proceed.\nAll checks green, merging.');
  assert.deepEqual(period.chips.map((chip) => [chip.value, chip.tone]), [['proceed', 'success']]);
  assert.equal(period.summary, 'All checks green, merging.');
  assert.equal(parseSessionMessageMeta('decision: proceed.').summary, '');
  assert.equal(parseSessionMessageMeta('Status: completed.').summary, '');
  assert.equal(parseSessionMessageMeta('Decision: approve. Nice work.').summary, 'Nice work.');
  const periodDanger = parseSessionMessageMeta('decision: Request Changes.');
  assert.deepEqual(periodDanger.chips.map((chip) => [chip.value, chip.tone]), [['Request Changes', 'danger']]);
  assert.equal(periodDanger.summary, '');
  // A bold value is unwrapped before its tone is read.
  const bold = parseSessionMessageMeta('Decision: **request changes**');
  assert.deepEqual(bold.chips.map((chip) => [chip.value, chip.tone]), [['request changes', 'danger']]);
  assert.equal(bold.summary, '');
  assert.deepEqual(parseSessionMessageMeta('Decision: **proceed**').chips.map((chip) => [chip.value, chip.tone]), [['proceed', 'success']]);
  const boldRest = parseSessionMessageMeta('Decision: __blocked__. Scroll restore still jumps.');
  assert.deepEqual(boldRest.chips.map((chip) => [chip.value, chip.tone]), [['blocked', 'danger']]);
  assert.equal(boldRest.summary, 'Scroll restore still jumps.');
  // A Latin value followed by CJK text ends at the script change; an all-Chinese value keeps the clause rules.
  const mixed = parseSessionMessageMeta('role: reviewer 请审查 T5 的改动');
  assert.deepEqual(mixed.chips.map((chip) => [chip.kind, chip.value]), [['role', 'reviewer']]);
  assert.equal(mixed.summary, '请审查 T5 的改动');
  const worker = parseSessionMessageMeta('role: worker 实现 T5');
  assert.deepEqual(worker.chips.map((chip) => [chip.kind, chip.value]), [['role', 'worker']]);
  assert.equal(worker.summary, '实现 T5');
  const tight = parseSessionMessageMeta('role: Code Reviewer请审查');
  assert.deepEqual(tight.chips.map((chip) => chip.value), ['Code Reviewer']);
  assert.equal(tight.summary, '请审查');
  const zhClause = parseSessionMessageMeta('角色：评审员，请审查 T5');
  assert.deepEqual(zhClause.chips.map((chip) => chip.value), ['评审员']);
  assert.equal(zhClause.summary, '请审查 T5');

  assert.equal(shortSessionId('   '), null);
  assert.deepEqual(shortSessionId(' abcdef0123456789 '), { full: 'abcdef0123456789', short: 'abcdef01' });
});

test('classifyAcpMessage structures session dispatches, slash commands and skills without misclassifying prose or paths', () => {
  const sessionMsg = classifyAcpMessage({
    role: 'session',
    text: '## Implement T3\n\nComplete the model layer.',
    sender: 'owner',
    recipient: 'worker-t3',
  });
  assert.deepEqual(sessionMsg, {
    category: 'session',
    token: null,
    summary: 'Implement T3',
    collapsible: true,
    sender: 'owner',
    recipient: 'worker-t3',
  });

  const shortCmd = classifyAcpMessage({ role: 'user', text: '/review src/main.ts', sender: null, recipient: null });
  assert.equal(shortCmd.category, 'command');
  assert.equal(shortCmd.token, '/review');
  assert.equal(shortCmd.summary, 'src/main.ts');
  assert.equal(shortCmd.collapsible, false);

  const longSkill = classifyAcpMessage({
    role: 'user',
    text: '/$sakullla-dev:using-workflow\nLine 1\nLine 2\nLine 3\nLine 4',
    sender: null,
    recipient: null,
  });
  assert.equal(longSkill.category, 'skill');
  assert.equal(longSkill.token, '/$sakullla-dev:using-workflow');
  assert.equal(longSkill.collapsible, true);

  const xmlCmd = classifyAcpMessage({
    role: 'user',
    text: '<command-name>/compact</command-name>\n<command-args>keep tests</command-args>',
    sender: null,
    recipient: null,
  });
  assert.equal(xmlCmd.category, 'command');
  assert.equal(xmlCmd.token, '/compact');
  assert.equal(xmlCmd.summary, 'keep tests');
  assert.equal(xmlCmd.collapsible, true);

  const skillEnvelope = classifyAcpMessage({
    role: 'user',
    text: 'Base directory for this skill: /skills/demo\n\n# Demo Skill\nStep 1\nStep 2',
    sender: null,
    recipient: null,
  });
  assert.equal(skillEnvelope.category, 'skill');
  assert.equal(skillEnvelope.token, 'Demo Skill');
  assert.equal(skillEnvelope.collapsible, true);

  // Unix paths and ordinary agent replies remain plain.
  assert.equal(classifyAcpMessage({ role: 'user', text: '/srv/project/cliora/README.md check it', sender: null, recipient: null }).category, 'plain');
  assert.equal(classifyAcpMessage({ role: 'agent', text: '/review is a command', sender: null, recipient: null }).category, 'plain');
});

test('acpRunPhase and pending helpers treat userQuestion permission requests as waiting_answer', () => {
  const askTool = toolItem('ask-1', {
    title: 'AskUserQuestion',
    status: 'pending',
    permission: {
      requestId: 'req-q1',
      turnId: 'turn-1',
      userQuestion: true,
      options: [{ optionId: 'a', name: 'Option A', kind: 'allow_once' }],
    },
  });
  const normalTool = toolItem('perm-1', {
    title: 'Run shell',
    status: 'pending',
    permission: {
      requestId: 'req-p1',
      turnId: 'turn-1',
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    },
  });

  assert.equal(isAskUserItem(askTool), true);
  assert.equal(isAskUserItem(normalTool), false);
  assert.equal(isAskUserItem(formRequest('e1', 'r1')), true);

  const waitingAsk = acpRunPhase({ state: 'waiting_permission', pending: ['req-q1'], timeline: [askTool] });
  assert.deepEqual(waitingAsk, {
    phase: 'waiting_answer',
    labelKey: 'sessions.taskNeedsAnswer',
    action: 'stop',
    waitingFor: 'answer',
    asksQuestion: true,
  });

  const mixed = acpRunPhase({ state: 'waiting_permission', pending: ['req-q1', 'req-p1'], timeline: [askTool, normalTool] });
  assert.equal(mixed.phase, 'waiting_permission');
  assert.equal(mixed.asksQuestion, false);

  const snap = { state: 'waiting_permission', pending: ['req-q1', 'req-p1'], timeline: [askTool, normalTool] };
  assert.deepEqual(pendingAskUserItems(snap).map((item) => item.id), ['tool:ask-1']);
  assert.deepEqual(pendingApprovalItems(snap), ['tool:perm-1']);
});

test('composerModel preserves choice descriptions and localizes/deduplicates upstream AskUser boilerplate', () => {
  const choices = fieldChoices({
    type: 'string',
    oneOf: [
      { const: 'a', title: 'Option A', description: 'Fast and minimal' },
      { const: 'b', title: 'Option B', description: '   ' },
    ],
  });
  assert.deepEqual(choices, [
    { value: 'a', title: 'Option A', description: 'Fast and minimal' },
    { value: 'b', title: 'Option B', description: null },
  ]);
  assert.deepEqual(fieldChoices({ type: 'string', enum: ['x', 'y'] }), [
    { value: 'x', title: 'x', description: null },
    { value: 'y', title: 'y', description: null },
  ]);

  const schema = {
    type: 'object',
    properties: {
      plan: { type: 'string', title: 'Which approach should we take?', oneOf: [{ const: 'a', title: 'A' }] },
      note: { type: 'string', title: 'Additional answer or note', description: 'Optional' },
    },
  };
  const copy = normalizeElicitationCopy(
    'Which approach should we take?\nCodex keeps working while you answer. Your answer continues the conversation.',
    schema,
  );
  assert.equal(copy.continuesInBackground, true);
  assert.equal(copy.message, 'Which approach should we take?');
  assert.equal(copy.redundantMessage, true);

  const noteField = normalizeElicitationField('note', schema.properties.note);
  assert.deepEqual(noteField, {
    labelKey: 'sessions.acpAskAdditionalNote',
    label: 'Additional answer or note',
    description: null,
    isNoteField: true,
  });

  const nonRedundant = normalizeElicitationCopy('Pick one option', {
    properties: { env: { type: 'string', title: 'Target environment' } },
  }, 'I checked the files.\nPick one option');
  assert.equal(nonRedundant.redundantMessage, true);
  assert.equal(nonRedundant.continuesInBackground, false);

  // Multi-word agent titles in background-progress boilerplate are stripped cleanly without stranding leading words.
  const multiWord = normalizeElicitationCopy(
    'Pick a database? Claude Code keeps working while you answer. Your answer continues the conversation.',
  );
  assert.equal(multiWord.continuesInBackground, true);
  assert.equal(multiWord.message, 'Pick a database?');
});

test('composerModel tiers ACP settings by capability priority and prefixes generic select values', () => {
  const negotiated = acpSettings({
    modes: null,
    models: null,
    options: [
      { id: 'mode', name: 'Mode', description: null, category: 'mode', type: 'select', currentValue: 'code', options: [choice('ask', 'Ask'), choice('code', 'Code')] },
      { id: 'model', name: 'Model', description: null, category: 'model', type: 'select', currentValue: 'opus-5.5', options: MODELS },
      { id: 'thought', name: 'Thinking', description: null, category: 'thought_level', type: 'select', currentValue: 'high', options: [choice('low', 'Low'), choice('high', 'High')] },
      { id: 'fast', name: 'Fast mode', description: null, category: null, type: 'select', currentValue: 'off', options: [choice('off', 'Off'), choice('on', 'On')] },
      { id: 'ultra', name: 'Ultracode', description: null, category: null, type: 'select', currentValue: 'on', options: [choice('off', 'Off'), choice('on', 'On')] },
      { id: 'verbose', name: 'Verbose', description: null, category: null, type: 'boolean', currentValue: false, options: [] },
    ],
  }, '_model', settingLabels);

  assert.equal(isPrimarySettingCategory('model'), true);
  assert.equal(isPrimarySettingCategory(null), false);
  assert.equal(inlineSettingBudget(900), 3);
  assert.equal(inlineSettingBudget(640), 3);
  assert.equal(inlineSettingBudget(600), 2);
  assert.equal(inlineSettingBudget(500), 1);
  assert.equal(inlineSettingBudget(390), 0);
  assert.equal(inlineSettingBudget(900, true), 0);

  const wide = partitionAcpSettings(negotiated, 3);
  assert.deepEqual(wide.inline.map((s) => s.key), ['config:mode', 'config:model', 'config:thought']);
  assert.deepEqual(wide.overflow.map((s) => s.key), ['config:fast', 'config:ultra', 'config:verbose']);
  assert.equal(wide.overflowActiveCount, 1); // Ultracode is On

  const medium = partitionAcpSettings(negotiated, 2);
  assert.deepEqual(medium.inline.map((s) => s.key), ['config:mode', 'config:model']);
  assert.equal(medium.overflow.length, 4);

  // Lone secondary boolean stays directly inline rather than hidden behind a More menu.
  const loneBool = acpSettings({
    modes: null,
    models: null,
    options: [{ id: 'notify', name: 'Notify', description: null, category: null, type: 'boolean', currentValue: false, options: [] }],
  }, '_model', settingLabels);
  assert.deepEqual(partitionAcpSettings(loneBool, 3).inline.map((s) => s.key), ['config:notify']);
  assert.deepEqual(partitionAcpSettings(loneBool, 3).overflow, []);

  // Generic value labels and binary switches carry their setting name inline.
  assert.equal(isGenericSettingValue('Off'), true);
  assert.equal(isGenericSettingValue('Default'), true);
  assert.equal(isGenericSettingValue('Opus 5.5'), false);
  const fast = negotiated.find((s) => s.key === 'config:fast');
  const model = negotiated.find((s) => s.key === 'config:model');
  assert.equal(isBinarySwitchSetting(fast), true);
  assert.equal(isBinarySwitchSetting(model), false);
  assert.deepEqual(settingInlineLabel(fast, 'off'), { text: 'Fast mode: Off', includesName: true });
  assert.deepEqual(settingInlineLabel(model, 'opus-5.5'), { text: 'Opus 5.5', includesName: false });
  assert.equal(isSettingOverflowActive(fast, 'off'), false);
  assert.equal(isSettingOverflowActive(fast, 'on'), true);
  assert.equal(countActiveOverflowSettings(wide.overflow, (s) => (s.key === 'config:verbose' ? true : s.value)), 2);

  // Custom option controls map cleanly to direct switches, segments, choice cards, or listbox.
  assert.deepEqual(binarySwitchInfo(fast, 'off'), { checked: false, offValue: 'off', onValue: 'on', currentLabel: 'Off' });
  assert.deepEqual(binarySwitchInfo(fast, 'on'), { checked: true, offValue: 'off', onValue: 'on', currentLabel: 'On' });
  assert.equal(customSettingControlKind(fast), 'switch');
  const [collab, tone, preset] = acpSettings({
    modes: null,
    models: null,
    options: [
      { id: 'collab', name: 'Collaboration mode', description: null, category: null, type: 'select', currentValue: 'default', options: [
        { value: 'default', name: 'Default', description: 'Standard editing', group: null },
        { value: 'plan', name: 'Plan', description: 'Plan before editing', group: null },
      ] },
      { id: 'tone', name: 'Tone', description: null, category: null, type: 'select', currentValue: 'balanced', options: [
        { value: 'concise', name: 'Concise', description: null, group: null },
        { value: 'balanced', name: 'Balanced', description: null, group: null },
        { value: 'detailed', name: 'Detailed', description: null, group: null },
      ] },
      { id: 'preset', name: 'Preset', description: null, category: null, type: 'select', currentValue: 'p1', options: [
        { value: 'p1', name: 'P1', description: null, group: null },
        { value: 'p2', name: 'P2', description: null, group: null },
        { value: 'p3', name: 'P3', description: null, group: null },
        { value: 'p4', name: 'P4', description: null, group: null },
        { value: 'p5', name: 'P5', description: null, group: null },
      ] },
    ],
  }, '_model', settingLabels);
  assert.equal(binarySwitchInfo(collab, 'default'), null);
  assert.equal(customSettingControlKind(collab), 'cards');
  assert.equal(customSettingControlKind(tone), 'segment');
  assert.equal(customSettingControlKind(preset), 'listbox');
});

test('composerModel numbered image references insert, remove cleanly, and match the submitted image order', () => {
  assert.equal(isGenericImageName('image.png'), true);
  assert.equal(isGenericImageName('image/png'), true);
  assert.equal(isGenericImageName('error-dialog.png'), false);
  assert.equal(numberedImageName(2, '图片'), '图片 2');
  assert.equal(imageAttachmentLabel(1, 'image.png', '图片'), '图片 1');
  assert.equal(imageAttachmentLabel(2, 'crash.png', '图片'), '图片 2 · crash.png');
  assert.equal(imageReferenceTag(1, '图片'), '[图片 1]');

  const img1 = { id: 'i1', type: 'image', name: '图片 1', mimeType: 'image/png', dataBase64: 'AA==', size: 10, index: 1 };
  const img2 = { id: 'i2', type: 'image', name: 'crash.png', mimeType: 'image/png', dataBase64: 'AA==', size: 10, index: 2 };
  assert.equal(nextImageIndex([img1, img2]), 3);
  assert.equal(nextImageIndex([img2], 2), 3);

  const ins1 = insertImageReference('', 0, '[图片 1]');
  assert.deepEqual(ins1, { text: '[图片 1] ', caret: 7 });
  const ins2 = insertImageReference(ins1.text, ins1.caret, '[图片 2]');
  assert.deepEqual(ins2, { text: '[图片 1] [图片 2] ', caret: 14 });
  const mid = insertImageReference('比较 和 差异', 3, '[图片 1]');
  assert.equal(mid.text, '比较 [图片 1] 和 差异');

  assert.deepEqual(findImageReferences('看 [图片 1] 与 [Image 2] 和 [图片 10]').map((s) => s.index), [1, 2, 10]);

  // Removing image 1 removes [图片 1] cleanly without touching [图片 10] or leaving double spaces.
  assert.equal(removeImageReference('看 [图片 1] 与 [图片 10]', 1).text, '看 与 [图片 10]');
  assert.equal(removeImageReference('[图片 1] [图片 2] ', 1).text, '[图片 2] ');
  assert.equal(removeImageReference('[图片 1] ', 1).text, '');

  assert.equal(submittedImageText('这是什么', [img1, img2]), '这是什么');
  assert.equal(submittedImageText('对比 [图片 1] 和 [图片 2]', [img1, img2]), '对比 [图片 1] 和 [图片 2]');
  assert.equal(submittedImageText('只看 [图片 2]', [img2]), '只看 [图片 1]');
  assert.equal(submittedImageText('[Image 2] [图片 1]', [img2, img1]), '[Image 1] [图片 2]');
});

test('composerModel numbered file references insert, remove cleanly, remap on submit, and persist indices', () => {
  assert.equal(numberedFileName(2, '文件'), '文件 2');
  assert.equal(fileReferenceTag(1, '文件'), '[文件 1]');
  assert.equal(fileReferenceTag(2, 'File'), '[File 2]');

  const f1 = { id: 'f1', type: 'file', name: '出库模板.xlsx', path: '/tmp/出库模板.xlsx', index: 1 };
  const f2 = { id: 'f2', type: 'file', name: '入库模板.xlsx', path: '/tmp/入库模板.xlsx', index: 2 };
  const img2 = { id: 'i2', type: 'image', name: '图片 2', mimeType: 'image/png', dataBase64: 'AA==', size: 10, index: 2 };
  assert.equal(nextFileIndex([f1, f2]), 3);
  assert.equal(nextFileIndex([f2], 2), 3);

  const ins1 = insertFileReference('', 0, '[文件 1]');
  assert.deepEqual(ins1, { text: '[文件 1] ', caret: 7 });
  const mid = insertFileReference('请对比 和 的字段差异', 4, '[文件 1]');
  assert.equal(mid.text, '请对比 [文件 1] 和 的字段差异');

  assert.deepEqual(findFileReferences('对比 [文件 1] 与 [File 2] 及 [文件 10]').map((s) => s.index), [1, 2, 10]);

  assert.equal(removeFileReference('对比 [文件 1] 与 [文件 10]', 1).text, '对比 与 [文件 10]');
  assert.equal(removeFileReference('[文件 1] [文件 2] ', 1).text, '[文件 2] ');
  assert.equal(removeFileReference('[文件 1] ', 1).text, '');

  const stripped = stripFileReferences('对比 [文件 1] 和 [File 2] 的内容');
  assert.equal(stripped.text, '对比 和 的内容');
  assert.equal(stripped.removed, 2);

  assert.equal(remapFileReferences('查看 [文件 1] 和 [File 2]', new Map([[1, 3], [2, 4]])), '查看 [文件 3] 和 [File 4]');
  assert.equal(submittedFileText('只看 [文件 2]', [f2]), '只看 [文件 1]');
  assert.equal(submittedAttachmentText('结合 [图片 2] 对比 [文件 2]', [img2, f2]), '结合 [图片 1] 对比 [文件 1]');

  const tokens = draftTokens('对比 [文件 1] 与 @src/app.ts 和 [图片 1]', [], ['图片'], undefined, ['文件']);
  assert.deepEqual(tokens.map((t) => [t.kind, '对比 [文件 1] 与 @src/app.ts 和 [图片 1]'.slice(t.start, t.end)]), [
    ['file', '[文件 1]'],
    ['file', '@src/app.ts'],
    ['image', '[图片 1]'],
  ]);

  // Draft persistence round-trips explicit file indices and backfills legacy entries lacking `index`.
  const saved = draftAttachmentsOf([f2]);
  assert.deepEqual(saved, [{ type: 'file', name: '入库模板.xlsx', path: '/tmp/入库模板.xlsx', index: 2 }]);
  let seq = 0;
  const restored = composerAttachmentsFromDraft(
    [
      ...saved,
      { type: 'file', name: 'legacy.md', path: '/tmp/legacy.md' },
    ],
    () => `r-${++seq}`,
  );
  assert.equal(restored[0].index, 2);
  assert.equal(restored[1].index, 1);

  // Queue restoration assigns sequential 1-based file indices matching queued attachment order.
  const requeued = composerAttachments(
    [{ type: 'file', path: '/tmp/a.xlsx' }, { type: 'file', path: '/tmp/b.xlsx' }],
    [{ kind: 'file', name: 'a.xlsx' }, { kind: 'file', name: 'b.xlsx' }],
  );
  assert.deepEqual(requeued.map((item) => item.index), [1, 2]);
});

test('the status line names a running command without repeating the verb', () => {
  assert.equal(activityCommandTitle('运行 npm run build'), 'npm run build');
  assert.equal(activityCommandTitle('Run: npm test'), 'npm test');
  assert.equal(activityCommandTitle('Running   cargo clippy'), 'cargo clippy');
  assert.equal(activityCommandTitle('npm run build'), 'npm run build');
  // A verb that is the whole title, or part of a word, stays.
  assert.equal(activityCommandTitle('运行样式检查'), '运行样式检查');
  assert.equal(activityCommandTitle('runtime check'), 'runtime check');
  assert.equal(activityCommandTitle('运行 '), '运行 ');
  // PowerShell UTF-8 encoding preambles & shell wrappers are stripped cleanly.
  assert.equal(
    activityCommandTitle(
      'Run [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); $OutputEncoding=[System.Text.Encoding]::UTF8; git status',
    ),
    'git status',
  );
});

test('cleanCommandTitle strips Windows PowerShell UTF-8 preambles and shell wrappers while preserving real commands', () => {
  assert.equal(
    cleanCommandTitle(
      '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [System.Text.UTF8Encoding]::new($false); git status --short',
    ),
    'git status --short',
  );
  assert.equal(
    cleanCommandTitle(
      'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $ErrorActionPreference=\'Stop\'; chcp 65001 > $null; cargo check --all-targets"',
    ),
    'cargo check --all-targets',
  );
  assert.equal(
    cleanCommandTitle('pwsh -NoProfile -Command "& { $ProgressPreference=\'SilentlyContinue\'; npm run build }"'),
    'npm run build',
  );
  assert.equal(
    cleanCommandTitle('cmd.exe /d /s /c "chcp 65001 > nul && npm test"'),
    'npm test',
  );
  assert.equal(
    cleanCommandTitle('bash -lc "cargo test --lib"'),
    'cargo test --lib',
  );
  assert.equal(cleanCommandTitle('git diff --stat'), 'git diff --stat');
  // If only preamble remains, fall back to original title without returning empty string.
  const onlyPreamble = '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8';
  assert.equal(cleanCommandTitle(onlyPreamble), onlyPreamble);
});

test('parseAutoApprovalNotice extracts structured parts and trailing yolo_allowed stays inside process', () => {
  const short = parseAutoApprovalNotice('已自动允许：运行 npm test（允许一次）');
  assert.deepEqual(short, {
    label: '已自动允许',
    separator: '：',
    subject: '运行 npm test',
    compact: '运行 npm test',
    option: '允许一次',
    expandable: false,
  });

  const longCmd = 'echo "=== PWD ==="\npwd && du -sh /srv/project/* /srv/project/.[!.]* 2>/dev/null || true && df -h';
  const long = parseAutoApprovalNotice(`已自动允许：${longCmd}（Allow）`);
  assert.equal(long.label, '已自动允许');
  assert.equal(long.option, 'Allow');
  assert.equal(long.expandable, true);
  assert.equal(long.subject, longCmd);
  assert.ok(!long.compact.includes('\n'));

  const asciiOption = parseAutoApprovalNotice('已自动允许：ls -la /srv/project (Allow)');
  assert.equal(asciiOption.subject, 'ls -la /srv/project');
  assert.equal(asciiOption.option, 'Allow');

  // Trailing yolo_allowed and subsequent thought stay inside the work process rail instead of leaking outside.
  const timeline = [
    user('u1'),
    toolItem('x1', { toolKind: 'execute' }),
    { kind: 'notice', id: 'n-yolo', level: 'info', code: 'yolo_allowed', text: '已自动允许：echo hi（Allow）', turnId: 'turn-1' },
    thought('th-after'),
  ];
  assert.deepEqual(shape(buildSegments(timeline, { turnOpen: true })), ['u1', 'process[tool:x1,n-yolo,th-after]']);
});

test('dense highlights evict by run count, respecting recent reads and replacement', () => {
  const session = 'dense-highlights';
  const runs = Array.from({ length: HIGHLIGHT_RUN_LIMIT / 4 }, () => ({ text: '+', className: 'operator' }));
  for (const key of ['first', 'second', 'third', 'fourth', 'fourth']) {
    writeHighlight(session, key, 'ts', runs);
  }
  assert.equal(readHighlight(session, 'first', 'ts'), runs);
  writeHighlight(session, 'fifth', 'ts', runs);
  assert.equal(readHighlight(session, 'second', 'ts'), null);
  assert.equal(readHighlight(session, 'first', 'ts'), runs);
  assert.equal(readHighlight(session, 'third', 'ts'), runs);
  clearAcpRenderCache(session);
});

test('acpRenderCache bounds per-session view memory and skips oversized highlight keys', () => {
  const sid = 'cache-bound-test';
  clearAcpRenderCache(sid);
  for (let i = 0; i < VIEW_MEMORY_LIMIT + 5; i += 1) {
    writeViewMemory(sid, `step:${i}`, true);
  }
  assert.equal(readViewMemory(sid, 'step:0'), undefined);
  assert.equal(readViewMemory(sid, `step:${VIEW_MEMORY_LIMIT + 4}`), true);

  const huge = 'x'.repeat(HIGHLIGHT_MAX_CODE_CHARS + 1);
  writeHighlight(sid, huge, 'ts', [{ text: huge, kind: 'plain' }]);
  assert.equal(readHighlight(sid, huge, 'ts'), null);

  writeHighlight(sid, 'const a = 1;', 'ts', [{ text: 'const a = 1;', kind: 'plain' }]);
  assert.ok(readHighlight(sid, 'const a = 1;', 'ts'));
  clearAcpRenderCache(sid);
});

test('a subagent summary that is a JSON result reads as its text and settled status', async () => {
  const { subagentSummaryView } = await import('../../src/features/sessions/acp/acpView.ts');
  assert.deepEqual(subagentSummaryView('{ "context_type": "worker", "status": "completed", "summary": "已补充回归测试" }'), { text: '已补充回归测试', status: 'completed' });
  assert.deepEqual(subagentSummaryView('{"status":"failed","message":"构建失败"}'), { text: '构建失败', status: 'failed' });
  assert.deepEqual(subagentSummaryView('... 再串行重试一次'), { text: '再串行重试一次', status: null });
  assert.deepEqual(subagentSummaryView('{ not json'), { text: '{ not json', status: null });
  assert.deepEqual(subagentSummaryView(null), { text: '', status: null });
});

test('buildSegments suppresses duplicate verbatim standalone agent replies in the same round but keeps distinct turns', () => {
  const repeatedQuestions = '关于「零存留」的具体行为，您希望采用哪种模式？\n- [1] (Recommended) 仅内存保留\n- [2] 立即清理';
  const timeline = [
    user('u1', 'turn-1'),
    toolItem('t1', { turnId: 'turn-1', toolKind: 'read' }),
    messageItem('a1', repeatedQuestions, { turnId: 'turn-1' }),
    { kind: 'turn', id: 'turn-1-end', turnId: 'turn-1', reason: 'end_turn' },
    messageItem('a2', repeatedQuestions, { turnId: '' }),
    user('u2', 'turn-2'),
    messageItem('a3', repeatedQuestions, { turnId: 'turn-2' }),
  ];
  assert.deepEqual(shape(buildSegments(timeline, { turnOpen: false })), [
    'u1',
    'process[tool:t1]',
    'a1',
    'turn-1-end',
    'u2',
    'a3',
  ]);
});

test('parseCommandOutput extracts exit code, duration, and body from structured shell envelopes without CLI IDs', async () => {
  const { parseCommandOutput, formatCommandDuration } = await import('../../src/features/sessions/acp/acpView.ts');
  const structured = [
    'Created At: 2026-12-03T00:16:59Z',
    'Completed At: 2026-12-03T00:17:01Z',
    'Command exited with code 0.',
    '',
    'Command output:',
    '11: background: var(--sidebar);',
    '18: :root { --chrome-h: 50px; }',
  ].join('\n');
  const parsed = parseCommandOutput(structured);
  assert.equal(parsed.structured, true);
  assert.equal(parsed.exitCode, 0);
  assert.equal(parsed.durationMs, 2000);
  assert.equal(parsed.lineCount, 2);
  assert.equal(parsed.body, '11: background: var(--sidebar);\n18: :root { --chrome-h: 50px; }');
  assert.equal(formatCommandDuration(parsed.durationMs), '2s');
  assert.equal(formatCommandDuration(450), '450ms');
  assert.equal(formatCommandDuration(65000), '1m 5s');

  const plain = parseCommandOutput('Error: token mismatch');
  assert.equal(plain.structured, false);
  assert.equal(plain.exitCode, null);
  assert.equal(plain.durationMs, null);
  assert.equal(plain.body, 'Error: token mismatch');
  assert.equal(plain.lineCount, 1);

  const emptyFailed = parseCommandOutput('Command exited with code 127.\n\nCommand output:\n');
  assert.equal(emptyFailed.structured, true);
  assert.equal(emptyFailed.exitCode, 127);
  assert.equal(emptyFailed.body, '');
  assert.equal(emptyFailed.lineCount, 0);

  const sparse = 'warning' + '\n'.repeat(32_000) + 'last error';
  for (const header of ['', 'Command output:\n']) {
    const result = parseCommandOutput(header + sparse + '\n\n');
    assert.equal(result.body, header ? sparse : sparse + '\n\n');
    assert.equal(result.lineCount, 32_001);
  }
});

test('T4 component contracts: theme sinking, slim top bar, project-threaded rail, direct-chat launcher, and 28px split head', async () => {
  const { readFileSync } = await import('node:fs');
  const read = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

  const wbTsx = read('src/features/sessions/SessionWorkbench.tsx');
  const wbMenuModelTs = read('src/features/sessions/workbenchMenuModel.ts');
  const wbCss = read('src/features/sessions/SessionWorkbench.module.css');
  const termTsx = read('src/features/sessions/SessionTerminal.tsx');
  const railTsx = read('src/features/sessions/SessionRail.tsx');
  const launcherTsx = read('src/features/sessions/WorkbenchLauncher.tsx');
  const appearanceTsx = read('src/features/sessions/TerminalAppearance.tsx');
  const shortcutsTsx = read('src/features/sessions/WorkbenchShortcuts.tsx');

  // 1. data-term-theme sunk to terminal subtrees; zero --acp-* overrides inside [data-term-theme]; no bottom statusBar.
  assert.doesNotMatch(wbTsx, /className=\{styles\.root\}[^>]*data-term-theme=/);
  assert.match(termTsx, /className=\{styles\.terminalInstance\}\s+data-term-theme=\{theme\}/);
  assert.match(wbTsx, /className=\{styles\.terminalThemeScope\}\s+data-term-theme=\{terminalMode\}/);
  assert.doesNotMatch(wbCss, /\.root\[data-term-theme=/);
  assert.match(wbCss, /\.root \[data-term-theme='dark'\]/);
  assert.match(wbCss, /\.root \[data-term-theme='light'\]/);
  assert.doesNotMatch(wbCss, /--acp-(?:waiting|failed|running|done|card-radius|waiting-line)\s*:/);
  assert.match(wbCss, /\.layout\s*\{[^}]*background:\s*var\(--sidebar\);/);
  assert.doesNotMatch(wbCss, /\.layout\s*\{[^}]*background:\s*var\(--term-chrome\);/);
  assert.doesNotMatch(wbTsx, /styles\.statusBar/);
  assert.doesNotMatch(wbCss, /\.statusBar\b/);

  // 2. Portaled top-bar Git/Worktree panel, unified stage menu with display/shortcuts, controlled dialogs, popupOwnsFocus.
  assert.match(wbTsx, /data-stage-git-chip=""/);
  assert.match(wbTsx, /worktreeMenuOpen && active && !launcherOpen && createPortal\(<div ref=\{worktreeMenuRef\} className=\{styles\.worktreeMenu\} data-workbench-popover="open"/);
  assert.match(wbTsx, /if \(!active \|\| launcherOpen\) setWorktreeMenuOpen\(false\);/);
  assert.match(wbTsx, /function startRenameSession\([\s\S]*?if \(focusMode\) setFocusMode\(false\);/);
  assert.match(wbTsx, /reorderSubsetInPlace\(/);
  assert.match(wbTsx, /<WorkbenchMenu\b/);
  assert.match(wbMenuModelTs, /'data-workbench-menu-appearance': ''/);
  assert.match(wbMenuModelTs, /'data-workbench-menu-shortcuts': ''/);
  assert.match(wbTsx, /!launcherOpen && wideShell && captionSlotRef/);
  assert.match(wbTsx, /captionSlotRef=\{launcherOpen && wideShell \? captionSlotRef : undefined\}/);
  assert.match(termTsx, /\[data-workbench-popover="open"\]/);
  assert.match(appearanceTsx, /const showTerminalColors = kind === 'terminal'/);
  assert.match(appearanceTsx, /hideTrigger/);
  assert.match(shortcutsTsx, /hideTrigger/);

  // 3. Project-threaded SessionRail with CSS.escape drag safety, persistent folding, per-project +, and zero-jitter hover.
  assert.match(railTsx, /CSS\.escape\(current\.group\)/);
  assert.match(railTsx, /data-group-new=\{group\.key\}/);
  assert.match(railTsx, /collapsedProjects/);
  assert.doesNotMatch(railTsx, /data-rail-kind-filter|data-rail-status-filter|computeRailStatusFilters/);
  assert.doesNotMatch(railTsx, /worktreeRowTag|data-rail-worktree|data-rail-branch/);
  assert.doesNotMatch(wbCss, /\.worktreeRowTag\b/);
  assert.match(wbTsx, /cliora:workbench-project-collapsed/);
  assert.doesNotMatch(wbCss, /\.row\[data-running\][^{]*:hover\s+\.session\s*\{[^}]*padding-right/);
  assert.match(wbCss, /\.rowActions\s*\{[\s\S]*linear-gradient/);

  // 4. Unified launcherOpen direct-chat launcher & 28px split paneHead with 36px findLayer offset.
  assert.match(wbTsx, /const launcherOpen = \(showEmpty && !listError\) \|\| newDialogOpen;/);
  assert.match(launcherTsx, /data-workbench-launcher=""/);
  assert.match(launcherTsx, /data-launcher-advanced-drawer=""/);
  assert.match(launcherTsx, /<LauncherAdvancedModal\b/);
  assert.match(wbCss, /\.paneHead\s*\{[^}]*height:\s*28px;/);
  assert.match(wbCss, /\.findLayer\[data-split\]\s*\{\s*top:\s*36px;\s*\}/);
});

test('R7 near-limit notice shows from 80%, stays dismissed until usage falls below 60%, and needs reported usage', async () => {
  const { USAGE_HIGH, USAGE_NOTICE_REARM, contextNoticeState, hasCompactCommand } = await import('../../src/features/sessions/acp/acpView.ts');
  assert.equal(USAGE_HIGH, 0.8);
  assert.equal(USAGE_NOTICE_REARM, 0.6);
  const usage = (percent) => ({ used: percent * 2000, size: 200000 });
  const fresh = { dismissed: false };

  // No usage, or no known window size: nothing shows and nothing is remembered.
  assert.deepEqual(contextNoticeState(fresh, null), { show: false, ratio: null, memory: fresh });
  assert.deepEqual(contextNoticeState(fresh, undefined).show, false);
  assert.equal(contextNoticeState({ dismissed: true }, { used: 900, size: 0 }).memory.dismissed, true);

  // The threshold itself shows; just below does not.
  assert.equal(contextNoticeState(fresh, usage(79.9)).show, false);
  assert.equal(contextNoticeState(fresh, usage(80)).show, true);
  assert.equal(contextNoticeState(fresh, usage(97)).show, true);

  // Dismissed: hovering around the threshold or between 60% and 80% keeps it closed.
  let memory = { dismissed: true };
  for (const percent of [85, 79, 81, 61, 60, 92]) {
    const step = contextNoticeState(memory, usage(percent));
    assert.equal(step.show, false, `dismissed notice stays hidden at ${percent}%`);
    assert.equal(step.memory.dismissed, true);
    memory = step.memory;
  }
  // Falling below 60% re-arms it (still hidden there); crossing 80% again shows it.
  let step = contextNoticeState(memory, usage(55));
  assert.deepEqual([step.show, step.memory.dismissed], [false, false]);
  step = contextNoticeState(step.memory, usage(70));
  assert.equal(step.show, false);
  step = contextNoticeState(step.memory, usage(82));
  assert.equal(step.show, true);
  // Unchanged memory keeps its identity, so a render does not write it again.
  assert.equal(contextNoticeState(fresh, usage(90)).memory, fresh);

  // Compact is offered only for a declared `compact` command.
  assert.equal(hasCompactCommand([{ name: 'compact', description: '', hint: null }]), true);
  assert.equal(hasCompactCommand([{ name: '/Compact', description: '', hint: null }]), true);
  assert.equal(hasCompactCommand([{ name: 'compaction', description: '', hint: null }, { name: 'review', description: '', hint: null }]), false);
  assert.equal(hasCompactCommand([]), false);
  assert.equal(hasCompactCommand(null), false);
});

test('R4 chat/ACP redesign contracts: 3-layer bottomDock, AcpContextRing, inline v1 plan, and obsolete bloat removed', async () => {
  const { readFileSync, existsSync } = await import('node:fs');
  const read = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

  const convTsx = read('src/features/sessions/AcpConversation.tsx');
  const timelineTsx = read('src/features/sessions/acp/AcpTimeline.tsx');
  const composerTsx = read('src/features/sessions/acp/AcpComposer.tsx');
  const ringTsx = read('src/features/sessions/acp/AcpContextRing.tsx');

  // 3-layer bottomDock + single conditional statusLayer
  assert.match(convTsx, /className=\{styles\.bottomDock\}/);
  assert.match(convTsx, /className=\{styles\.statusLayer\}/);
  // AcpDetailContext returns with ADR-4 (tests/native/acp-detail-view.test.mjs).
  assert.doesNotMatch(convTsx, /AcpContextNotice/);
  // Single fixed plan anchor in AcpConversation + zero duplicate inline plan in AcpTimeline (R4)
  const acpCss = read('src/features/sessions/acp/acp.module.css');
  assert.match(convTsx, /resolveActivePlan\(snapshot\)/);
  assert.match(convTsx, /<AcpPlan\b/);
  assert.match(convTsx, /<AcpBackgroundBar\b/);
  assert.doesNotMatch(timelineTsx, /inlinePlanWrap/);
  assert.match(timelineTsx, /data-empty=\{!timeline\.length \|\| undefined\}/);
  assert.doesNotMatch(acpCss, /\.plan\s*\{[^}]*max-height:\s*25%/);
  assert.match(acpCss, /\.timelineInner\s*\{[^}]*flex:\s*none;/);
  assert.match(acpCss, /\.timelineInner\[data-empty\]\s*\{\s*flex:\s*1 0 auto;\s*\}/);
  // Modern composer with AcpContextRing and no backdrop/suggestions/telemetry bloat
  assert.match(composerTsx, /<AcpContextRing\b/);
  assert.doesNotMatch(composerTsx, /AcpTelemetryMeter|AcpGrantBadges|inputBackdrop|menuPreview/);
  assert.match(ringTsx, /data-acp-context-ring=""/);

  for (const deletedRel of [
    'src/features/sessions/AcpAdvancedConfig.tsx',
    'src/features/sessions/acp/AcpCollapseRail.tsx',
    'src/features/sessions/acp/AcpTelemetryMeter.tsx',
    // acpRate.ts restored as the shared cross-platform pure TPS model for Desktop + Mobile/Web (2026-12-17 R6).
    'src/features/sessions/acp/AcpContextNotice.tsx',
    'src/features/sessions/acp/AcpGrantBadges.tsx',
  ]) {
    assert.equal(existsSync(new URL(`../../${deletedRel}`, import.meta.url)), false, `${deletedRel} should be removed`);
  }
});

test('R6/T6: AcpDiffDrawer standalone resizer exposes keyboard ARIA contract and guards ResizeObserver on activeEntry', async () => {
  const { readFileSync } = await import('node:fs');
  const drawerTsx = readFileSync(new URL('../../src/features/sessions/acp/AcpDiffDrawer.tsx', import.meta.url), 'utf8');
  const wbTsx = readFileSync(new URL('../../src/features/sessions/SessionWorkbench.tsx', import.meta.url), 'utf8');
  assert.match(drawerTsx, /const hasActiveEntry = Boolean\(activeEntry\);/);
  assert.match(drawerTsx, /if \(!open \|\| !hasActiveEntry \|\| embedded \|\| mode === 'overlay'\) return undefined;/);
  assert.match(drawerTsx, /\[open, hasActiveEntry, embedded, mode\]/);
  assert.match(drawerTsx, /data-acp-diff-drawer-resizer=""[\s\S]*?role="separator"[\s\S]*?aria-orientation="vertical"[\s\S]*?aria-keyshortcuts="ArrowLeft ArrowRight Home End"[\s\S]*?tabIndex=\{0\}[\s\S]*?onKeyDown=\{resizeWithKeyboard\}/);
  assert.match(wbTsx, /useEffect\(\(\) => \{ setQuickError\(null\); \}, \[activeTargetId\]\);/);
  assert.match(wbTsx, /const storedAcp = settings \? \(!settings\.interactionError && settings\.interaction === 'acp'\) : savedInteraction === 'acp';/);
});

test('R9/T4: AskUser redesign enforces adaptive 62vh/560px card, top-down field hierarchy, unified step bar, and clean shortcuts', async () => {
  const { readFileSync } = await import('node:fs');
  const read = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

  const convCss = read('src/features/sessions/AcpConversation.module.css');
  const composerCss = read('src/features/sessions/acp/acpComposer.module.css');
  const formTsx = read('src/features/sessions/acp/AcpElicitationForm.tsx');
  const dockTsx = read('src/features/sessions/acp/AcpAskUserDock.tsx');
  const acpTypes = read('src/types/acp.ts');

  // 1. Single focused approval/question card uses clean consumer tokens without stacked 62vh docks.
  assert.doesNotMatch(convCss, /62vh/);
  assert.match(composerCss, /\.askDock\s*\{[^}]*background:\s*var\(--acp-approval-bg\);/);
  assert.match(composerCss, /\.askDock\[data-ask-surface='ask'\]\s*\{[^}]*max-height:\s*min\(52vh,\s*480px\);/);

  // 2. Option choice description is properly typed in AcpElicitationField.
  assert.match(acpTypes, /oneOf\?: Array<\{ const: string; title\?: string; description\?: string \}>;/);
  assert.match(acpTypes, /anyOf\?: Array<\{ const: string; title\?: string; description\?: string \}>;/);

  // 3. Top-down order in AcpElicitationForm: description renders strictly before choiceList, boolean renders head before desc & switch, and duplicate Decline+Cancel is gone.
  const booleanBlock = formTsx.slice(formTsx.indexOf("if (field.type === 'boolean')"), formTsx.indexOf("if (field.type === 'array')"));
  assert.ok(booleanBlock.indexOf('{head}') > 0 && booleanBlock.indexOf('{head}') < booleanBlock.indexOf('{descNode}'));
  assert.ok(booleanBlock.indexOf('{descNode}') < booleanBlock.indexOf('role="switch"'));
  const singleChoiceBlock = formTsx.slice(formTsx.indexOf('if (choices.length)'), formTsx.indexOf('const useTextarea ='));
  assert.ok(singleChoiceBlock.indexOf('{descNode}') > 0 && singleChoiceBlock.indexOf('{descNode}') < singleChoiceBlock.indexOf('data-choice-mode="single"'));
  const multiChoiceBlock = formTsx.slice(formTsx.indexOf("if (field.type === 'array')"), formTsx.indexOf('const choices = fieldChoices(field);'));
  assert.ok(multiChoiceBlock.indexOf('{descNode}') > 0 && multiChoiceBlock.indexOf('{descNode}') < multiChoiceBlock.indexOf('data-choice-mode="multi"'));
  assert.doesNotMatch(formTsx, /sessions\.acpFormDecline/);
  assert.doesNotMatch(formTsx, /sessions\.acpUrlDecline/);

  // 4. Unified step progress bar, fixed footer outside scroll body, section sync, retained controlled question draft, and 1-9 shortcut coverage.
  assert.match(dockTsx, /data-acp-ask-progress-bar=""/);
  assert.match(dockTsx, /data-acp-ask-footer=""/);
  assert.match(dockTsx, /if \(hasAsk && !hasApprovals && activeSection !== 'ask'\) \{\s*setActiveSection\('ask'\);/);
  assert.match(dockTsx, /const isControlledQuestion = Boolean\(/);
  assert.match(dockTsx, /step\.kind === 'form-field' && step\.primaryField/);
  assert.match(dockTsx, /step\.kind === 'question'/);
});

test('buildSegments groups remote reattached/truncated live turns with yolo_allowed notices into a work process', () => {
  // 1. Reattached remote session: replayed user message has turnId === '', live tools & yolo_allowed have turnId === 'turn-9'.
  const reattached = [
    user('u-replay', ''),
    toolItem('t1', { turnId: 'turn-9', toolKind: 'execute' }),
    { kind: 'notice', id: 'n1', level: 'info', code: 'yolo_allowed', turnId: 'turn-9', text: '已自动允许：git diff（Allow）' },
    toolItem('t2', { turnId: 'turn-9', toolKind: 'execute' }),
    { kind: 'notice', id: 'n2', level: 'info', code: 'yolo_allowed', turnId: 'turn-9', text: '已自动允许：grep（Allow）' },
  ];
  assert.deepEqual(shape(buildSegments(reattached, { turnOpen: true })), ['u-replay', 'process[tool:t1,n1,tool:t2,n2]']);

  // 2. Truncated remote replay: live turn tool calls & yolo_allowed arrive without a preceding user message.
  const truncated = [
    { kind: 'notice', id: 'n-trunc', level: 'warning', code: 'remote_replay_truncated', turnId: '', text: '远端回放已达到保留上限，仅显示最近的消息' },
    toolItem('t1', { turnId: 'turn-12', toolKind: 'execute' }),
    { kind: 'notice', id: 'n1', level: 'info', code: 'yolo_allowed', turnId: 'turn-12', text: '已自动允许：git diff（Allow）' },
    toolItem('t2', { turnId: 'turn-12', toolKind: 'execute' }),
    { kind: 'notice', id: 'n2', level: 'info', code: 'yolo_allowed', turnId: 'turn-12', text: '已自动允许：grep（Allow）' },
  ];
  assert.deepEqual(shape(buildSegments(truncated, { turnOpen: true })), ['n-trunc', 'process[tool:t1,n1,tool:t2,n2]']);
});

test('5-state plan helpers normalize done and map icons/keys for pending, in_progress, completed, skipped, failed', () => {
  assert.equal(normalizePlanStatus('done'), 'completed');
  assert.equal(normalizePlanStatus('completed'), 'completed');
  assert.equal(normalizePlanStatus('in_progress'), 'in_progress');
  assert.equal(normalizePlanStatus('skipped'), 'skipped');
  assert.equal(normalizePlanStatus('failed'), 'failed');
  assert.equal(normalizePlanStatus('unknown'), 'pending');

  assert.equal(planStatusKey('pending'), 'sessions.acpPlanPending');
  assert.equal(planStatusKey('in_progress'), 'sessions.acpPlanRunning');
  assert.equal(planStatusKey('completed'), 'sessions.acpPlanDone');
  assert.equal(planStatusKey('skipped'), 'sessions.acpPlanSkipped');
  assert.equal(planStatusKey('failed'), 'sessions.acpPlanFailed');

  assert.equal(planStatusIcon('pending'), 'clock');
  assert.equal(planStatusIcon('in_progress'), 'play');
  assert.equal(planStatusIcon('completed'), 'check');
  assert.equal(planStatusIcon('skipped'), 'ban');
  assert.equal(planStatusIcon('failed'), 'alert');
});

test('resolved elicitations fold into process (including trailing) and hide generic placeholder copy', () => {
  assert.equal(isGenericElicitationPlaceholder('The agent has a question.'), true);
  assert.equal(isGenericElicitationPlaceholder('  the agent has a question  '), true);
  assert.equal(isGenericElicitationPlaceholder('Choose deployment target'), false);

  assert.equal(elicitationResolvedTitleKey('accepted'), 'sessions.acpElicitationResolvedTitle');
  assert.equal(elicitationResolvedTitleKey('declined'), 'sessions.acpElicitationRecordTitle');
  assert.equal(elicitationResolvedTitleKey('cancelled'), 'sessions.acpElicitationRecordTitle');

  // Generic message falls back to meaningful schema field title.
  assert.equal(
    elicitationResolvedSummary({
      message: 'The agent has a question.',
      requestedSchema: { properties: { target: { type: 'string', title: 'Select deployment mode' } } },
    }),
    'Select deployment mode',
  );
  // Generic message with no meaningful schema title omits redundant copy completely.
  assert.equal(
    elicitationResolvedSummary({
      message: 'The agent has a question.',
      requestedSchema: { properties: { note: { type: 'string', title: 'Optional note' } } },
    }),
    null,
  );
  // Meaningful message is preserved concisely.
  assert.equal(
    elicitationResolvedSummary({
      message: 'Pick database driver',
      requestedSchema: { properties: {} },
    }),
    'Pick database driver',
  );

  // Trailing resolved elicitation right after the last tool folds into process instead of dangling.
  const trailing = [
    user('u1'),
    toolItem('t1', { toolKind: 'read' }),
    {
      kind: 'elicitation',
      id: 'el-trailing',
      mode: 'form',
      message: 'The agent has a question.',
      requestedSchema: { properties: {} },
      toolCallId: null,
      elicitationId: null,
      url: null,
      site: null,
      detail: null,
      decision: 'accepted',
      requestId: null,
      turnId: 'turn-1',
      subagent: null,
    },
    messageItem('reply', 'Done.'),
  ];
  const trailingSegments = buildSegments(trailing);
  assert.deepEqual(shape(trailingSegments), ['u1', 'process[tool:t1,el-trailing]', 'reply']);
  // Keep `segment.items` strictly ProcessItem ('message' | 'tool' | 'notice') for mobile-app compatibility,
  // while desktop reads the full ordered entries via `processEntries(segment)`.
  const trailingProcess = trailingSegments[1];
  assert.equal(trailingProcess.kind, 'process');
  assert.deepEqual(trailingProcess.items.map((item) => item.id), ['tool:t1']);
  assert.deepEqual(processEntries(trailingProcess).map((item) => item.id), ['tool:t1', 'el-trailing']);
  assert.equal(groupIdByItem(trailingSegments).get('el-trailing'), trailingProcess.id);

  // Search does not index generic placeholder copy on resolved elicitations.
  const hits = searchAcpTimeline({ id: 's1', state: 'ready', pending: [], timeline: trailing, terminals: [] }, 'The agent has a question');
  assert.equal(hits.length, 0);
});

test('R11: acpSession syncs snapshot.plans on live plan / plan_removed events and deduplicates top-level plans without hiding subagent plans', async () => {
  const { readFileSync } = await import('node:fs');
  const baseSnap = makeSnapshot([], { plans: [], plan: [], seq: 1 });
  let state = applyAcpEvent(undefined, { sessionId: 'acp-1', seq: 1, kind: 'snapshot', snapshot: baseSnap });
  assert.equal(acpHasTopLevelTimelinePlan(state.snapshot), false);

  const entries5 = [
    { content: 'Diagnose stats error and UI regressions', priority: 'high', status: 'in_progress' },
    { content: 'Fix backend stats and URL/state bugs', priority: 'medium', status: 'pending' },
    { content: 'Redesign dropdowns, dialogs, and controls', priority: 'medium', status: 'pending' },
    { content: 'Polish views, cards, tables, and logs', priority: 'low', status: 'pending' },
    { content: 'Verify Go, UI, contrast, and capture checks', priority: 'low', status: 'pending' },
  ];

  // 1. Live legacy `plan` event populates snapshot.plan; timeline has no plan yet so legacy fallback is allowed.
  state = applyAcpEvent(state, { sessionId: 'acp-1', seq: 2, kind: 'plan', entries: entries5 });
  assert.equal(state.snapshot.plan.length, 5);
  assert.equal(state.snapshot.plans.length, 0);
  assert.equal(acpHasTopLevelTimelinePlan(state.snapshot), false);

  // 2. Live timeline `item(kind: 'plan')` syncs snapshot.plans and suppresses legacy snapshot.plan fallback.
  const topPlan = {
    kind: 'plan',
    id: 'plan:p1',
    planId: 'p1',
    entries: entries5,
    markdown: null,
    turnId: 'turn-1',
    subagent: null,
  };
  state = applyAcpEvent(state, { sessionId: 'acp-1', seq: 3, kind: 'item', item: topPlan });
  assert.equal(state.snapshot.timeline.length, 1);
  assert.equal(state.snapshot.plans.length, 1);
  assert.equal(state.snapshot.plans[0].id, 'plan:p1');
  assert.equal(acpHasTopLevelTimelinePlan(state.snapshot), true);

  // 3. Updating the same plan replaces it in place in both timeline and plans, syncing snapshot.plan.
  const progressed = entries5.map((entry, idx) => (idx === 0 ? { ...entry, status: 'completed' } : idx === 1 ? { ...entry, status: 'in_progress' } : entry));
  state = applyAcpEvent(state, { sessionId: 'acp-1', seq: 4, kind: 'item', item: { ...topPlan, entries: progressed } });
  assert.equal(state.snapshot.timeline.length, 1);
  assert.equal(state.snapshot.plans.length, 1);
  assert.equal(state.snapshot.plans[0].entries[0].status, 'completed');
  assert.equal(state.snapshot.plan[0].status, 'completed');
  assert.equal(acpHasTopLevelTimelinePlan(state.snapshot), true);

  // 4. Subsequent legacy `plan` event never re-enables duplicate rendering while top-level timeline plan exists.
  state = applyAcpEvent(state, { sessionId: 'acp-1', seq: 5, kind: 'plan', entries: progressed });
  assert.equal(acpHasTopLevelTimelinePlan(state.snapshot), true);
  assert.equal(state.snapshot.plans.length, 1);

  // 5. Removing via `item(kind: 'plan_removed')` clears timeline, plans, and top-level plan entries together.
  state = applyAcpEvent(state, {
    sessionId: 'acp-1',
    seq: 6,
    kind: 'item',
    item: { kind: 'plan_removed', id: 'plan:p1', planId: 'p1', subagent: null },
  });
  assert.equal(state.snapshot.timeline.length, 0);
  assert.equal(state.snapshot.plans.length, 0);
  assert.equal(state.snapshot.plan.length, 0);
  assert.equal(acpHasTopLevelTimelinePlan(state.snapshot), false);

  // 6. Batch folding with two plans + top-level `plan_removed` keeps remaining plan and rebuilds timeline index cleanly.
  const planA = { kind: 'plan', id: 'plan:a', planId: 'a', entries: [{ content: 'Step A', priority: 'high', status: 'in_progress' }], markdown: null, turnId: 'turn-2', subagent: null };
  const planB = { kind: 'plan', id: 'plan:b', planId: 'b', entries: [{ content: 'Step B', priority: 'medium', status: 'pending' }], markdown: null, turnId: 'turn-2', subagent: null };
  state = applyAcpEvents(state, [
    { sessionId: 'acp-1', seq: 7, kind: 'item', item: planA },
    { sessionId: 'acp-1', seq: 8, kind: 'item', item: planB },
    { sessionId: 'acp-1', seq: 9, kind: 'plan_removed', planId: 'a', subagent: null },
    { sessionId: 'acp-1', seq: 10, kind: 'item', item: { ...planB, entries: [{ content: 'Step B', priority: 'medium', status: 'completed' }] } },
  ]);
  assert.deepEqual(state.snapshot.timeline.map((item) => item.id), ['plan:b']);
  assert.deepEqual(state.snapshot.plans.map((item) => item.id), ['plan:b']);
  assert.equal(state.snapshot.plan[0].status, 'completed');
  assert.equal(acpHasTopLevelTimelinePlan(state.snapshot), true);

  // 7. Subagent plan isolation: a subagent plan must not overwrite or suppress the main session's legacy snapshot.plan.
  let subState = applyAcpEvent(undefined, {
    sessionId: 'acp-1',
    seq: 1,
    kind: 'snapshot',
    snapshot: makeSnapshot([], {
      plans: [],
      plan: [{ content: 'Main legacy step', priority: 'high', status: 'in_progress' }],
      seq: 1,
    }),
  });
  const subPlan = {
    kind: 'plan',
    id: 'subagent:child-1:plan:sp1',
    planId: 'sp1',
    entries: [{ content: 'Child step', priority: 'low', status: 'in_progress' }],
    markdown: null,
    turnId: 'turn-1',
    subagent: 'child-1',
  };
  subState = applyAcpEvent(subState, { sessionId: 'acp-1', seq: 2, kind: 'item', item: subPlan });
  assert.equal(subState.snapshot.plans.length, 1);
  assert.equal(subState.snapshot.plans[0].subagent, 'child-1');
  assert.equal(acpHasTopLevelTimelinePlan(subState.snapshot), false, 'subagent plan must not suppress main legacy plan');
  assert.deepEqual(subState.snapshot.plan.map((entry) => entry.content), ['Main legacy step']);

  subState = applyAcpEvent(subState, {
    sessionId: 'acp-1',
    seq: 3,
    kind: 'item',
    item: { kind: 'plan_removed', planId: 'sp1', subagent: 'child-1' },
  });
  assert.equal(subState.snapshot.plans.length, 0);
  assert.deepEqual(subState.snapshot.plan.map((entry) => entry.content), ['Main legacy step']);

  // 8. Desktop AcpConversation resolves the single active main plan via resolveActivePlan.
  const desktopConv = readFileSync(new URL('../../src/features/sessions/AcpConversation.tsx', import.meta.url), 'utf8');
  assert.match(desktopConv, /resolveActivePlan\(snapshot\)/);
  assert.match(desktopConv, /data-acp-plan-anchor=""/);
});

test('R4/R3: searchAcpTimeline skips hidden timeline plan markers and indexes rendered subagent summary/description text', () => {
  const timeline = [
    messageItem('u1', 'Kick off audit', { role: 'user', turnId: 'turn-1' }),
    {
      kind: 'plan',
      id: 'plan:old',
      planId: 'old',
      entries: [{ content: 'GhostPlanNeedle historical step', priority: 'low', status: 'completed' }],
      markdown: 'GhostPlanNeedle markdown',
      turnId: 'turn-1',
      subagent: null,
    },
    {
      kind: 'plan',
      id: 'plan:active',
      planId: 'active',
      entries: [{ content: 'GhostPlanNeedle active step', priority: 'high', status: 'in_progress' }],
      markdown: null,
      turnId: 'turn-1',
      subagent: null,
    },
    {
      kind: 'subagent',
      id: 'sub:audit',
      sessionId: 'child-audit',
      parent: null,
      title: 'Audit Worker',
      description: 'Inspect DescNeedleModule in detail',
      state: 'completed',
      stopReason: 'end_turn',
      summary: '{"status":"completed","summary":"SummaryNeedleOk verified"}',
      turnId: 'turn-1',
    },
    {
      kind: 'plan',
      id: 'sub:audit:plan',
      planId: 'sp1',
      entries: [{ content: 'GhostPlanNeedle child step', priority: 'low', status: 'in_progress' }],
      markdown: null,
      turnId: 'turn-1',
      subagent: 'child-audit',
    },
    messageItem('a1', 'Done auditing.', { role: 'agent', turnId: 'turn-1' }),
  ];

  const snapshot = makeSnapshot(timeline);
  // Plan items render outside AcpTimeline (anchor / AcpSubagentInspector), never producing ghost timeline hits.
  assert.deepEqual(searchAcpTimeline(snapshot, 'GhostPlanNeedle', false), []);
  // Subagent description and parsed summary text are searchable; raw JSON wrapper keys are not.
  assert.deepEqual(searchAcpTimeline(snapshot, 'DescNeedleModule', false), [
    { itemId: 'sub:audit', occurrence: 0 },
  ]);
  assert.deepEqual(searchAcpTimeline(snapshot, 'SummaryNeedleOk', false), [
    { itemId: 'sub:audit', occurrence: 0 },
  ]);
  assert.deepEqual(searchAcpTimeline(snapshot, '"status"', false), []);
});
