import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { translationResources } from '../../src/i18n/catalog.ts';
import { groupRailSessions } from '../../src/features/sessions/railGroups.ts';
import {
  isTeamRestartInterrupted, memberStart, partitionTeamsByLifecycle, resolveMemberDisplayState,
  suggestedTools, teamLimitUse, wakeLimitReached,
} from '../../src/features/team/teamModel.ts';
import { findMentions, insertMention, mailRecipient, mentionAt, mentionChoices } from '../../src/features/team/workspace/mentions.ts';
import {
  aggregateTeamChanges, BROADCAST, canRelease, changeTeamView, clearSentMail, EMPTY_MAIL,
  evaluateKanbanTransition, filterActivityItems, groupTasks, groupTasksIntoKanban, listQuery,
  messageExcerpt, messageLabel, newTeamViewMemory, readOverviewPages, selectPreferredChangeTarget,
  teamAttentionReason, teamWaits, writeTeamMailDraft,
} from '../../src/features/team/workspace/workspaceModel.ts';

const task = (id, status, extra = {}) => ({ id, status, title: id, conflict: null, startedAt: null, claimedByMemberId: null, ...extra });

test('what waits for the user comes first, also a ready task whose paths are taken', () => {
  const rows = [
    task('a', 'waiting_human'), task('b', 'failed'), task('c', 'paused'), task('d', 'ready', { conflict: { conflictingTaskId: 'e' } }),
    task('f', 'verifying'), task('e', 'in_progress'), task('g', 'ready'), task('h', 'blocked'), task('i', 'pending'),
  ];
  const ids = Object.fromEntries(Object.entries(groupTasks(rows)).map(([name, tasks]) => [name, tasks.map((item) => item.id).join('')]));
  assert.deepEqual(ids, { attention: 'abcd', running: 'fe', next: 'ghi' });
});

test('a task that moves between two pages is listed once, with its newer state', async () => {
  const pages = {
    0: { tasks: [task('a', 'ready'), task('b', 'ready')], remaining: 3, metrics: 1 },
    2: { tasks: [task('b', 'in_progress'), task('c', 'ready')], remaining: 1, metrics: 2 },
    4: { tasks: [task('d', 'ready')], remaining: 0, metrics: 3 },
  };
  const offsets = [];
  const read = async (offset) => { offsets.push(offset); return { ...pages[offset], offset }; };
  const two = await readOverviewPages(read, 2);
  assert.deepEqual(two.tasks.map((item) => `${item.id}:${item.status}`), ['a:ready', 'b:in_progress', 'c:ready']);
  assert.deepEqual([two.remaining, two.metrics, two.offset], [1, 2, 0]);
  // Every reading starts at the first page and stops when nothing is left.
  assert.equal((await readOverviewPages(read, 9)).tasks.length, 4);
  assert.deepEqual(offsets, [0, 2, 0, 2, 4]);
});

test('a filter goes before the unfolded finished tasks', () => {
  const view = newTeamViewMemory().state;
  assert.equal(listQuery(view), null);
  const open = { ...view, finished: { status: 'completed', page: 2 } };
  assert.deepEqual(listQuery(open), { kind: 'completed', query: { view: 'tasks', page: 2, status: 'completed' } });
  assert.equal(listQuery({ ...open, search: '  ' }).kind, 'completed');
  const filtered = listQuery({ ...open, dependsOn: { id: 't', title: 'T', status: 'ready' }, filterPage: 1 });
  assert.equal(filtered.kind, 'filter');
  assert.deepEqual([filtered.query.dependsOn, filtered.query.page, filtered.query.status], ['t', 1, undefined]);
});

test('messages written by Cliora are named by their kind, those of people and agents are not', () => {
  const label = (kind, fromMemberId, taskId) => messageLabel({ kind, fromMemberId, taskId });
  assert.equal(label('gate_feedback', null, 't'), 'checkFailed');
  assert.equal(label('handoff', null, 't'), 'assign');
  assert.equal(label('handoff', null, null), 'plan');
  assert.equal(label('handoff', 'm', 't'), 'review');
  assert.equal(label('system', null, null), 'system');
  assert.equal(label('direct', null, 't'), null);
  assert.equal(label('broadcast', 'm', null), null);
});

test('a long message is cut by length or by lines, never inside a character', () => {
  assert.equal(messageExcerpt('short'), null);
  assert.equal(messageExcerpt('x'.repeat(320)), null);
  assert.equal(messageExcerpt('x'.repeat(321)), 'x'.repeat(320) + '…');
  assert.equal(messageExcerpt('1\n2\n3\n4\n5\n6'), null);
  assert.equal(messageExcerpt('1\n2\n3\n4\n5\n6\n7'), '1\n2\n3\n4\n5\n6…');
  assert.equal(messageExcerpt('x'.repeat(319) + '🟢🟢'), 'x'.repeat(319) + '…');
});

test('a result can be released only after it was handed in, and a finished team never waits', () => {
  const done = task('a', 'verifying', { startedAt: 1, claimedByMemberId: 'm' });
  assert.equal(canRelease(done, true), true);
  assert.equal(canRelease(done, false), false);
  assert.equal(canRelease({ ...done, startedAt: null }, true), false);
  assert.equal(canRelease({ ...done, status: 'in_progress' }, true), false);
  assert.equal(teamWaits({ status: 'active' }, true), 'limit');
  assert.equal(teamWaits({ status: 'waiting_human' }, false), 'stopped');
  assert.equal(teamWaits({ status: 'paused' }, false), null);
  assert.equal(teamWaits({ status: 'disbanded' }, true), null);
});

const row = (id, extra = {}) => ({
  session: { id, running: true }, task: 'unknown', bucket: 'active', groupKey: 'repo', groupLabel: 'Project', ...extra,
});
const team = (id, status, ...members) => ({ id, name: id, status, members: members.map(([name, sessionId]) => ({ id: name, name, sessionId, toolId: 'x', isLead: false, status: 'idle' })) });
const options = { narrow: false, selectedId: null, search: '', endedCollapsed: false, archivedCollapsed: false };

test('sessions of a team stand under it only, in the order of its members, before every other group', () => {
  const rows = [row('p'), row('s2'), row('s1'), row('c1'), row('s3', { archived: true })];
  const teams = [team('T', 'active', ['lead', 's1'], ['idle', null], ['worker', 's2'], ['old', 's3']), team('done', 'completed', ['x', null])];
  const result = groupRailSessions(rows, { ...options, teams, compareGroups: [{ id: 'cmp', candidates: [{ sessionId: 'c1' }, { sessionId: 's1' }] }] });
  assert.deepEqual(result.renderedIds, ['s1', 's2', 'c1', 'p', 's3']);
  assert.equal(result.teamGroups.length, 1);
  assert.deepEqual(result.teamGroups[0].entries.map(({ member, item }) => [member.name, item?.session.id ?? null]), [['lead', 's1'], ['idle', null], ['worker', 's2']]);
  assert.deepEqual(result.projectGroups.flatMap((group) => group.items.map((item) => item.session.id)), ['p']);
  // Folded: the selected session and the one that waits stay.
  const folded = groupRailSessions([row('s1', { task: 'needsYou' }), row('s2'), row('p')], { ...options, teams, selectedId: 'p', collapsedTeams: new Set(['T']) });
  assert.deepEqual(folded.renderedIds, ['s1', 'p']);
  assert.equal(folded.teamGroups[0].entries.length, 1);
  // A search lists what it found, not the members without a session.
  assert.deepEqual(groupRailSessions([row('p')], { ...options, teams, search: 'p' }).teamGroups, []);
  // A finished team is listed as long as one of its sessions is.
  assert.equal(groupRailSessions([row('z')], { ...options, teams: [team('done', 'disbanded', ['x', 'z'], ['y', null])] }).teamGroups[0].entries.length, 1);
});

test('the words of the team pages are those of the user', () => {
  const words = /\bDAG\b|Mailbox|Mission Control|门禁|租约|ownedPaths|CLI env|\bgates?\b|\bleases?\b/i;
  const found = [];
  for (const language of ['zh', 'en']) for (const [key, text] of Object.entries(translationResources[language].translation.sessions)) {
    if (!key.startsWith('team') || typeof text !== 'string') continue;
    if (words.test(text) || (language === 'zh' && /\bLead\b|Reviewer|Worker|Planner/.test(text)) || /\bLead\b/.test(text)) found.push(`${language} ${key}: ${text}`);
  }
  assert.deepEqual(found, []);
});

const people = [
  { id: 'w', name: 'Worker' }, { id: 'w2', name: 'Worker Two' }, { id: 'b', name: '后端' }, { id: 'bd', name: '后端开发' },
  { id: 'r1', name: 'Reviewer' }, { id: 'r2', name: 'reviewer' }, { id: BROADCAST, name: '全队' }, { id: BROADCAST, name: 'Everyone' },
];
const recipient = (body, extra = {}) => mailRecipient({ ...EMPTY_MAIL, body, ...extra }, people, BROADCAST);

test('a name in the text decides who gets a message, addresses and paths do not', () => {
  for (const [body, to] of [
    ['no name', BROADCAST], ['@Worker please check', 'w'], ['please @worker, check', 'w'], ['cc:@Worker.', 'w'], ['(@Worker)', 'w'], ['＠Worker 看一下', 'w'],
    ['@Worker Two please', 'w2'], ['@Worker请看', 'w'], ['请@后端看一下', 'b'], ['@后端开发 看一下', 'bd'], ['@后端/部署', 'b'],
    ['@全队 停一下', BROADCAST], ['@everyone stop', BROADCAST], ['@Worker and again @Worker', 'w'],
  ]) assert.deepEqual([body, recipient(body).to], [body, to]);
  for (const body of [
    'mail a@worker.com or worker@example.com', 'git@worker:repo', 'src/@worker/index.ts', 'npm i @worker/pkg', '@worker.ts', '`@Worker`', 'a @ b', '@', 'x=@Worker',
    '用户@example.com', '@Component({})',
  ]) assert.deepEqual([body, findMentions(body, people)], [body, []]);
  // The recipient of the list applies where the text names nobody.
  assert.equal(recipient('a@worker.com', { to: 'b' }).to, 'b');
  assert.equal(recipient('@Worker hi', { to: 'b' }).to, 'w');
  assert.equal(recipient('hi', { to: 'gone' }).to, BROADCAST);
});

test('a name that fits nobody or several is a question until the user answers it', () => {
  const issue = (body, extra) => { const { to, issue } = recipient(body, extra); return [to, issue?.kind, issue?.name, issue?.choices]; };
  assert.deepEqual(issue('@Wroker hi'), [null, 'unknown', 'Wroker', [BROADCAST]]);
  assert.deepEqual(issue('@Worker-2 hi', { to: 'b' }), [null, 'unknown', 'Worker-2', ['b', BROADCAST]]);
  assert.deepEqual(issue('@Worker and @Nobody'), [null, 'unknown', 'Nobody', ['w', BROADCAST]]);
  assert.deepEqual(issue('@reviewer hi'), [null, 'same', 'Reviewer', ['r1', 'r2', BROADCAST]]);
  for (const body of ['@Worker @后端 hi', '@Worker@后端 hi', '@Worker/@后端 hi']) assert.deepEqual(issue(body), [null, 'many', 'Worker', ['w', 'b', BROADCAST]]);
  // An answer holds for these names, not for others.
  const mention = { to: 'b', key: recipient('@Worker @后端').key };
  assert.equal(recipient('@Worker and also @后端', { mention }).to, 'b');
  assert.equal(recipient('@Worker @后端 @Nobody', { mention }).to, null);
  assert.equal(recipient('nobody named', { mention }).to, BROADCAST);
});

test('the exact name of a member before a dot or slash is that member or a question, never everyone', () => {
  const read = (body, extra) => { const { to, issue } = recipient(body, extra); return issue?.kind ?? to; };
  for (const [body, expected] of [
    ['@Worker.请看一下', 'w'], ['@worker.请看一下', 'w'], ['@Worker/请看一下', 'w'], ['@后端.请看一下', 'b'], ['@Worker... ok', 'w'],
    ['@Worker.Please check', 'unsure'], ['@Worker.please check', 'unsure'], ['@Worker/please check', 'unsure'], ['@Worker.2 is wrong', 'unsure'],
    ['npm run build failed, @Worker.Please check', 'unsure'], ['"@Worker.Please check"', 'unsure'],
    // Named clearly beside it.
    ['@Worker see @Worker.Please', 'w'], ['@Worker.Please ask @后端', 'many'], ['@Worker.Please ask @Nobody', 'unknown'],
    // Files, addresses and packages.
    ['@Worker.ts is broken', BROADCAST], ['@worker.config.ts', BROADCAST], ['@Worker/index.ts', BROADCAST], ['@Worker/src/app', BROADCAST], ['see @worker/pkg.', BROADCAST],
    ['npm install -D @Worker/pkg', BROADCAST], ["from '@Worker/pkg'", BROADCAST], ['a@Worker.Please', BROADCAST], ['src/@Worker/please', BROADCAST],
  ]) assert.deepEqual([body, read(body)], [body, expected]);
  assert.deepEqual(recipient('@Worker.Please check', { to: 'b' }).issue.choices, ['w', 'b', BROADCAST]);
  // The answer was for the unclear text and not for the name written clearly afterwards.
  const mention = { to: BROADCAST, key: recipient('@Worker.Please').key };
  assert.equal(recipient('@Worker.Please check', { mention }).to, BROADCAST);
  assert.equal(recipient('@Worker please check', { mention }).to, 'w');
});

test('the list follows the name at the caret, and a choice between equal names is kept', () => {
  assert.deepEqual(mentionAt('hi @Wo', 6), { start: 3, query: 'Wo' });
  assert.deepEqual(mentionAt('请@后', 3), { start: 1, query: '后' });
  for (const text of ['a@wo', 'src/@wo', 'hi', '@Wo\nnext']) assert.equal(mentionAt(text, text.length), null);
  assert.deepEqual(mentionChoices('two', people).map((item) => item.id), ['w2']);
  assert.deepEqual(mentionChoices('e', people).map((item) => item.name), ['Everyone', 'Worker', 'Worker Two', 'Reviewer', 'reviewer']);
  const chosen = insertMention('ask @rev now', 8, 4, people[5], people);
  assert.deepEqual([chosen.body, chosen.caret], ['ask @reviewer now', 14]);
  assert.equal(recipient(chosen.body, chosen).to, 'r2');
  // A second name is no choice between the two.
  assert.equal(insertMention('@Worker @后', 10, 8, people[2], people).mention, null);
});

test('a limit is near with a fifth left, never at the start, and only where it is set and known', () => {
  const state = (used, cap) => teamLimitUse({ autoWakeCount: used, estimatedCostUsd: 0, costBudgetUsd: 10, config: { maxTotalWakes: cap } }).wakes?.state;
  for (const [used, cap, expected] of [
    [0, 1, null], [1, 1, 'reached'], [0, 2, null], [1, 2, null], [2, 2, 'reached'], [1, 3, null], [2, 3, 'near'], [3, 5, null], [4, 5, 'near'],
    [15, 20, null], [16, 20, 'near'], [19, 20, 'near'], [20, 20, 'reached'], [25, 20, 'reached'], [99, null, undefined], [99, undefined, undefined],
  ]) assert.deepEqual([used, cap, state(used, cap)], [used, cap, expected]);
  const cost = (used, budget) => teamLimitUse({ autoWakeCount: 0, estimatedCostUsd: used, costBudgetUsd: budget, config: null }).cost?.state;
  for (const [used, budget, expected] of [
    [0, 10, undefined], [7.99, 10, null], [8, 10, 'near'], [.8, 1, 'near'], [.24, .3, 'near'], [9.9, 10, 'near'], [10, 10, 'reached'], [9.9, null, undefined], [.2, .5, null],
  ]) assert.deepEqual([used, budget, cost(used, budget)], [used, budget, expected]);
  assert.equal(teamLimitUse({ autoWakeCount: 19, estimatedCostUsd: 0, costBudgetUsd: null, config: { maxTotalWakes: 20 } }).wakes.left, 1);
  assert.equal(wakeLimitReached({ autoWakeCount: 19, estimatedCostUsd: 9.9, costBudgetUsd: 10, config: { maxTotalWakes: 20 } }), false);
  assert.equal(wakeLimitReached({ autoWakeCount: 1, estimatedCostUsd: 10, costBudgetUsd: 10, config: { maxTotalWakes: 20 } }), true);
});

test('what was sent is cleared, what was typed meanwhile stays, and every page of the team hears of it', () => {
  const link = { id: 't', title: 'T', status: 'ready' };
  const sent = { ...EMPTY_MAIL, to: 'b', body: 'First', subject: 'S', inboxOnly: true, task: link, optionsOpen: true, mention: { to: 'w', key: 'w' } };
  assert.deepEqual(clearSentMail(sent, sent), { ...EMPTY_MAIL, to: 'b' });
  assert.equal(clearSentMail({ ...sent, body: 'First\nSecond' }, sent).body, 'Second');
  assert.equal(clearSentMail({ ...sent, body: 'Other' }, sent).body, 'Other');
  assert.deepEqual(clearSentMail({ ...sent, subject: 'New' }, sent), { ...EMPTY_MAIL, to: 'b', subject: 'New', optionsOpen: true });
  const memory = newTeamViewMemory();
  let heard = 0;
  memory.listeners.add(() => { heard++; });
  changeTeamView(memory, { search: 'x' }, { busy: 'send' });
  assert.deepEqual([heard, memory.state.search, memory.action.busy], [1, 'x', 'send']);
  assert.equal(memory.state.tab, null);
  assert.equal(memory.state.drawer, null);
  changeTeamView(memory, { tab: 'graph', drawer: 'goal' });
  assert.deepEqual([memory.state.tab, memory.state.drawer], ['graph', 'goal']);
});

test('task graph connector lines meet WCAG 3:1 non-text contrast in light and dark themes', () => {
  const root = new URL('../../', import.meta.url);
  const tokens = readFileSync(new URL('src/styles/tokens.css', root), 'utf8');
  const graphCss = readFileSync(new URL('src/features/team/graph/TeamTaskGraph.module.css', root), 'utf8');
  const mixMatch = graphCss.match(/\.lines\s+path\s*\{[^}]*stroke:\s*color-mix\(in srgb,\s*var\(--text-3\)\s*([\d.]+)%,\s*var\(--surface\)\)/);
  assert.ok(mixMatch, 'expected .lines path stroke to mix --text-3 with --surface');
  const alpha = Number(mixMatch[1]) / 100;
  const readHex = (blockHeader, name) => {
    const start = tokens.indexOf(blockHeader);
    assert.notEqual(start, -1, blockHeader);
    const open = tokens.indexOf('{', start);
    const close = tokens.indexOf('}', open);
    const match = tokens.slice(open, close).match(new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, 'i'));
    assert.ok(match, `${blockHeader} --${name}`);
    const hex = match[1].slice(1);
    return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
  };
  const lum = (rgb) => rgb.reduce((acc, c, i) => {
    const s = c / 255;
    const lin = s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    return acc + [0.2126, 0.7152, 0.0722][i] * lin;
  }, 0);
  const contrast = (a, b) => {
    const [la, lb] = [lum(a), lum(b)];
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  };
  for (const [theme, header] of [['light', ':root {'], ['dark', ':root[data-theme="dark"] {']]) {
    const ink = readHex(header, 'text-3');
    const surface = readHex(header, 'surface');
    const mixed = ink.map((c, i) => Math.round(c * alpha + surface[i] * (1 - alpha)));
    const ratio = contrast(mixed, surface);
    assert.ok(ratio >= 3, `${theme} graph connector contrast ${ratio.toFixed(2)} is below 3:1`);
  }
});

test('team member chat mode accepts both supported and unverified ACP adapters while excluding unsupported ones', () => {
  const mk = (id, state) => ({ id, name: id, launchForm: 'terminal', launch: { state: 'available', reason: '' }, ...(state ? { acp: { state, evidence: 'documented', reason: '' } } : {}) });
  const unverified = mk('pi', 'unverified');
  const supported = mk('codex', 'supported');
  const unsupported = mk('legacy', 'unsupported');
  const absent = mk('bare', null);

  assert.deepEqual(memberStart(unverified), { launchMode: 'acp', permissionProfile: 'workspace_safe' });
  assert.deepEqual(memberStart(supported), { launchMode: 'acp', permissionProfile: 'workspace_safe' });
  assert.deepEqual(memberStart(unsupported), { launchMode: 'terminal', permissionProfile: 'manual' });
  assert.deepEqual(memberStart(absent), { launchMode: 'terminal', permissionProfile: 'manual' });

  // Unverified ACP CLIs (all real desktop adapters) are preferred over terminal-only CLIs in team suggestions.
  assert.deepEqual(suggestedTools([unsupported, unverified, absent]).map((item) => item.id), ['pi']);
  assert.deepEqual(suggestedTools([unsupported, absent]).map((item) => item.id), ['legacy', 'bare']);
});

test('frontend sources never gate ACP chat capability on acp.state === supported', () => {
  const srcRoot = fileURLToPath(new URL('../../src', import.meta.url));
  const allowed = new Set(['features/tools/diagnostics/ToolFacts.tsx']);
  const badPattern = /\bacp\??\.state\s*[!=]==?\s*['"]supported['"]/;
  const offenders = [];

  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full);
      } else if (/\.(ts|tsx)$/.test(entry)) {
        const rel = relative(srcRoot, full).replace(/\\/g, '/');
        if (allowed.has(rel)) continue;
        const text = readFileSync(full, 'utf8');
        if (badPattern.test(text)) offenders.push(rel);
      }
    }
  };

  walk(srcRoot);
  assert.deepEqual(
    offenders,
    [],
    `use hasAcpChat(descriptor) instead of checking acp.state === 'supported': ${offenders.join(', ')}`,
  );
});

test('kanban grouping, legal transitions, restart-interrupted distinction and member display states match R1/R2/R3', () => {
  const rows = [
    task('a', 'ready', { openDependencies: 0, gateKind: null }),
    task('b', 'blocked', { openDependencies: 1, gateKind: null }),
    task('c', 'in_progress', { startedAt: 10, claimedByMemberId: 'm1', gateKind: null }),
    task('d', 'verifying', { startedAt: 10, claimedByMemberId: 'm1', gateKind: 'command' }),
    task('e', 'failed', { gateKind: null }),
    task('f', 'completed', { gateKind: null }),
  ];
  const cols = groupTasksIntoKanban(rows);
  assert.deepEqual(
    Object.fromEntries(Object.entries(cols).map(([k, list]) => [k, list.map((item) => item.id)])),
    { todo: ['a', 'b'], in_progress: ['c'], review: ['d', 'e'], done: ['f'] },
  );
  assert.deepEqual(evaluateKanbanTransition(rows[0], 'in_progress'), { allowed: true, action: 'dispatch' });
  assert.deepEqual(evaluateKanbanTransition(rows[1], 'in_progress'), { allowed: false, reason: 'blocked_dependencies' });
  assert.deepEqual(evaluateKanbanTransition(rows[3], 'done'), { allowed: true, action: 'release' });
  assert.deepEqual(evaluateKanbanTransition(rows[4], 'in_progress'), { allowed: true, action: 'retry' });
  assert.deepEqual(evaluateKanbanTransition(rows[0], 'done'), { allowed: true, action: 'skip' });
  assert.deepEqual(evaluateKanbanTransition(rows[0], 'in_progress', { readOnly: true }), { allowed: false, reason: 'read_only' });

  const interrupted = { status: 'paused', config: { preRestartActive: true } };
  const manualPaused = { status: 'paused', config: { preRestartActive: false } };
  assert.equal(isTeamRestartInterrupted(interrupted), true);
  assert.equal(isTeamRestartInterrupted(manualPaused), false);
  assert.equal(teamAttentionReason(interrupted, false), 'interrupted');
  assert.equal(teamAttentionReason(manualPaused, false), null);

  // sessionsRead loading/failed prevents mislabeling a bound member as ended/not started.
  const boundMember = { id: 'm1', sessionId: 's1', status: 'idle', lastSessionId: null, nativeSessionId: null };
  assert.equal(resolveMemberDisplayState({ member: boundMember, teamInterrupted: false, session: null, sessionsRead: 'loading' }), 'unknown');
  assert.equal(resolveMemberDisplayState({ member: boundMember, teamInterrupted: false, session: null, sessionsRead: 'failed' }), 'unknown');
  // Restart-interrupted member without live session shows interrupted_resumable rather than stopped.
  const resumedCandidate = { id: 'm2', sessionId: null, status: 'paused', lastSessionId: 'old-s', nativeSessionId: 'nat-1' };
  assert.equal(resolveMemberDisplayState({ member: resumedCandidate, teamInterrupted: true, session: null, sessionsRead: 'known' }), 'interrupted_resumable');

  const partitioned = partitionTeamsByLifecycle([
    { id: 't1', status: 'active' },
    { id: 't2', status: 'paused' },
    { id: 't3', status: 'completed' },
    { id: 't4', status: 'disbanded' },
  ]);
  assert.deepEqual(partitioned.active.map((t) => t.id), ['t1', 't2']);
  assert.deepEqual(partitioned.archived.map((t) => t.id), ['t3', 't4']);
});

test('multi-worktree change aggregation detects cross-worktree overlaps and picks preferred Twiglane target', () => {
  const members = [
    { id: 'm0', name: '规划', worktreePath: null, sharedDirectory: true },
    { id: 'm1', name: '后端', worktreePath: '/repo/.wt/m1', sharedDirectory: false },
    { id: 'm2', name: '前端', worktreePath: '/repo/.wt/m2', sharedDirectory: false },
  ];
  const file = (path, additions = 10, deletions = 2) => ({
    path, oldPath: null, status: 'modify', staged: false, unstaged: true, additions, deletions,
  });
  const aggregated = aggregateTeamChanges(
    { workspaceDir: '/repo' },
    members,
    {
      '/repo': { available: true, branch: 'main', truncated: false, files: [] },
      '/repo/.wt/m1': { available: true, branch: 'team/m1', truncated: false, files: [file('src/shared.ts', 12, 3), file('src/api.ts', 20, 1)] },
      '/repo/.wt/m2': { available: true, branch: 'team/m2', truncated: false, files: [file('src/shared.ts', 8, 4)] },
    },
  );
  assert.deepEqual(aggregated.conflictPaths, ['src/shared.ts']);
  assert.equal(aggregated.totalFiles, 3);
  assert.equal(aggregated.totalAdditions, 40);
  assert.equal(aggregated.totalDeletions, 8);
  assert.equal(aggregated.files[0].crossWorktreeConflict, true);
  assert.equal(selectPreferredChangeTarget(aggregated)?.directory, '/repo/.wt/m1');
});

test('activity denoising folds mechanical prompts by default and TeamCommandBar preserves R11 zero-reflow guards', () => {
  const items = [
    { kind: 'message', at: 100, message: { id: 'm1', kind: 'handoff', fromMemberId: null, toMemberId: 'm0', taskId: null }, task: null },
    { kind: 'message', at: 101, message: { id: 'm2', kind: 'direct', fromMemberId: null, toMemberId: 'm1', taskId: null }, task: null },
    { kind: 'task_started', at: 102, task: { id: 't1', title: 'T1', status: 'in_progress' }, memberId: 'm1' },
  ];
  const denoised = filterActivityItems(items, { showSystem: false, kind: 'all' });
  assert.equal(denoised.hiddenSystemCount, 1);
  assert.equal(denoised.visible.length, 2);
  const full = filterActivityItems(items, { showSystem: true, kind: 'all' });
  assert.equal(full.hiddenSystemCount, 0);
  assert.equal(full.visible.length, 3);

  const mem = newTeamViewMemory();
  let notified = 0;
  mem.listeners.add(() => { notified += 1; });
  writeTeamMailDraft(mem, { ...EMPTY_MAIL, body: 'silent draft' });
  assert.equal(notified, 0, 'writeTeamMailDraft must not notify full-workspace listeners');
  assert.equal(mem.state.mail.body, 'silent draft');

  const root = new URL('../../', import.meta.url);
  const commandBarSrc = readFileSync(new URL('src/features/team/workspace/TeamCommandBar.tsx', root), 'utf8');
  const workspaceSrc = readFileSync(new URL('src/features/team/workspace/TeamWorkspace.tsx', root), 'utf8');
  assert.match(commandBarSrc, /\bmemo\(/, 'TeamCommandBar should be wrapped in React.memo');
  assert.match(commandBarSrc, /commandInputMirror/, 'TeamCommandBar should use CSS Grid mirror auto-sizing');
  assert.match(commandBarSrc, /hasMentionTrigger/, 'TeamCommandBar should short-circuit mention scanning when no @ is present');
  assert.doesNotMatch(commandBarSrc, /\.scrollHeight\b/, 'TeamCommandBar must not trigger JS scrollHeight reflow on keystrokes');
  assert.match(workspaceSrc, /\['overview',\s*'board',\s*'graph',\s*'changes'\]/, 'TeamWorkspace must expose the 4 Command Center views');
});
