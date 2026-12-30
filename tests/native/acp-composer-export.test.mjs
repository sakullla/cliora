import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  ACP_CONTEXT_GIT_DIFF_MAX_BYTES,
  ACP_CONTEXT_TERMINAL_MAX_BYTES,
  attachmentPayload,
  availableMentionCategories,
  buildMultiCategoryMentions,
  composePromptWithContexts,
  formatGitDiffContextContent,
  formatTerminalContextContent,
  draftReferences,
  enterMentionDirectory,
  insertMention,
  mentionQuery,
  removeMentionToken,
  startComposerPicker,
  truncateUtf8Text,
} from '../../src/features/sessions/acp/composerModel.ts';
import {
  ACP_SUMMARY_MAX_CHARS,
  buildAcpConversationSummary,
  buildSessionSummaryPrompt,
  safeTruncatePreservingSecrets,
} from '../../src/features/sessions/acp/acpSummary.ts';
import {
  ACP_EXPORT_TOOL_OUTPUT_MAX_CHARS,
  formatAcpMarkdown,
  sanitizeExportToolInput,
  suggestedExportFilename,
} from '../../src/features/sessions/acp/acpExport.ts';

const SECRET_TOKEN = '{{cliora-secret:123e4567-e89b-12d3-a456-426614174000}}';

function sampleSnapshot(overrides = {}) {
  return {
    id: 'acp-1',
    directory: '/srv/demo-repo',
    info: { title: 'Fix auth retry', updatedAt: null, usage: null },
    diagnostics: ['SECRET_DIAG_LINE=should-never-appear-in-export-or-summary'],
    terminals: [
      {
        terminalId: 'term-1',
        command: 'npm test',
        cwd: '/srv/demo-repo',
        output: '\u001b[32mPASS\u001b[0m tests/auth.test.ts\nAll 4 tests passed',
        truncated: false,
        exitStatus: { exitCode: 0, signal: null },
        released: true,
        subagent: null,
        agentOwned: false,
        cancel: false,
      },
    ],
    timeline: [
      {
        kind: 'message',
        id: 'm1',
        role: 'user',
        text: `Please fix token refresh using ${SECRET_TOKEN}`,
        truncated: false,
        turnId: 'turn-1',
        subagent: null,
        attachments: [{ type: 'image', name: 'screenshot.png', delivery: null }],
      },
      {
        kind: 'message',
        id: 't1',
        role: 'thought',
        text: 'Inspecting refresh handler and retry backoff logic.',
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
            newText: 'retry = 3\nbackoff = 500\n',
            truncated: false,
            change: 'modify',
            oldPath: null,
            isBinary: false,
            partial: false,
          },
          { type: 'terminal', terminalId: 'term-1' },
          { type: 'image', mimeType: 'image/png', mediaId: 'media-1' },
        ],
        locations: [{ path: '/srv/demo-repo/src/auth.ts', line: 12 }],
        rawInput: JSON.stringify({
          path: 'src/auth.ts',
          apiKey: 'sk-live-secret-999999',
          authorization: 'Bearer raw-jwt-token-abcdef123456',
          placeholder: SECRET_TOKEN,
        }),
        capabilities: [],
        turnId: 'turn-1',
        subagent: null,
        permission: null,
      },
      {
        kind: 'message',
        id: 'm2',
        role: 'agent',
        text: `Updated retry logic in src/auth.ts while preserving ${SECRET_TOKEN}.`,
        truncated: false,
        turnId: 'turn-1',
        subagent: null,
      },
      {
        kind: 'message',
        id: 'sub-1',
        role: 'agent',
        text: 'Subagent internal chatter that should be excluded from main summary/export',
        truncated: false,
        turnId: 'turn-1',
        subagent: 'child-1',
      },
      {
        kind: 'turn',
        id: 'te1',
        turnId: 'turn-1',
        reason: 'end_turn',
      },
      {
        kind: 'message',
        id: 'm3',
        role: 'user',
        text: 'Now add unit tests for retry backoff.',
        truncated: false,
        turnId: 'turn-2',
        subagent: null,
      },
      {
        kind: 'message',
        id: 'm4',
        role: 'agent',
        text: 'Added retry backoff unit tests in tests/auth.test.ts.',
        truncated: false,
        turnId: 'turn-2',
        subagent: null,
      },
      {
        kind: 'turn',
        id: 'te2',
        turnId: 'turn-2',
        reason: 'end_turn',
      },
    ],
    ...overrides,
  };
}

test("multi-category @ mentions isolate non-local sessions and strip ANSI while preserving secret placeholders", () => {
  // multi-category @ mentions include files, git diff, terminals, and prompts on local Git sessions
  (() => {
  const git = {
    available: true,
    branch: 'feat/auth',
    files: [
      { path: 'src/auth.ts', status: 'modify', staged: false, unstaged: true, additions: 10, deletions: 2 },
      { path: 'README.md', status: 'modify', staged: true, unstaged: false, additions: 3, deletions: 0 },
    ],
    truncated: false,
  };
  const terminals = [
    { terminalId: 't1', command: 'npm run lint', output: 'ok', exitStatus: { exitCode: 0, signal: null } },
    { terminalId: 't2', command: 'npm run test', output: '\u001b[31mFAIL\u001b[0m auth.spec', exitStatus: { exitCode: 1, signal: null } },
  ];
  const prompts = [
    { id: 'p1', version: 2, title: 'Code Review Checklist', preview: `Check ${SECRET_TOKEN}`, tags: ['review'], favorite: true },
  ];

  const all = buildMultiCategoryMentions({
    category: 'all',
    query: '',
    canListFiles: true,
    files: ['src/auth.ts', 'README.md'],
    git,
    terminals,
    prompts,
  });

  // Directories/files come first (backwards compatibility), followed by git_diff, terminal, prompt.
  const kinds = new Set(all.map((row) => row.kind));
  assert.ok(kinds.has('directory'));
  assert.ok(kinds.has('file'));
  assert.ok(kinds.has('git_diff'));
  assert.ok(kinds.has('terminal'));
  assert.ok(kinds.has('prompt'));

  // Most recent terminal appears before older terminal.
  const termOnly = buildMultiCategoryMentions({
    category: 'terminal',
    query: '',
    canListFiles: true,
    files: ['src/auth.ts'],
    git,
    terminals,
    prompts,
  });
  assert.deepEqual(termOnly.map((item) => item.sourceId), ['t2', 't1']);
  assert.ok(!termOnly[0].detail?.includes('\u001b['), 'ANSI CSI sequences should be stripped from terminal detail');

  // Git category includes summary entry + per-file entries.
  const gitOnly = buildMultiCategoryMentions({
    category: 'git',
    query: '',
    canListFiles: true,
    files: ['src/auth.ts'],
    git,
    terminals,
    prompts,
  });
  assert.deepEqual(gitOnly.map((item) => item.sourceId), ['worktree:summary', 'README.md', 'src/auth.ts']);

  // Prompt category matches tags/title/preview.
  const promptOnly = buildMultiCategoryMentions({
    category: 'prompts',
    query: 'review',
    canListFiles: true,
    files: [],
    git,
    terminals,
    prompts,
  });
  assert.equal(promptOnly.length, 1);
  assert.equal(promptOnly[0].sourceId, 'p1');
  assert.equal(promptOnly[0].promptVersion, 2);
  })();

  // endpoint / non-local sessions exclude files & git mentions while keeping terminals and prompts available
  (() => {
  const categories = availableMentionCategories({ canListFiles: false, hasGit: true });
  assert.deepEqual(categories, [
    { id: 'all', enabled: true },
    { id: 'files', enabled: false },
    { id: 'git', enabled: false },
    { id: 'terminal', enabled: true },
    { id: 'prompts', enabled: true },
  ]);

  const rows = buildMultiCategoryMentions({
    category: 'all',
    query: '',
    canListFiles: false,
    // Even if stale local files or git data are passed, they must never leak on non-local targets.
    files: ['secret-local-file.ts'],
    git: {
      available: true,
      branch: 'main',
      files: [{ path: 'secret-local-file.ts', status: 'modify', additions: 5, deletions: 1 }],
    },
    terminals: [{ terminalId: 'ep-t1', command: 'pytest', output: '2 passed' }],
    prompts: [{ id: 'p-ep', version: 1, title: 'Endpoint Audit', preview: `Use ${SECRET_TOKEN}` }],
  });

  assert.equal(rows.some((row) => row.kind === 'file' || row.kind === 'directory' || row.kind === 'git_diff'), false);
  assert.deepEqual(rows.map((row) => row.kind), ['terminal', 'prompt']);
  })();

  // removeMentionToken strips only the active @query token without corrupting surrounding draft
  (() => {
  const removed = removeMentionToken('Please check @gitdiff now', 13, 21);
  assert.equal(removed.text, 'Please check now');
  assert.equal(removed.caret, 13);
  })();

  // terminal and git diff context formatters strip ANSI, enforce UTF-8 byte caps, and preserve secret placeholders
  (() => {
  const longTerminal = `${'\u001b[33mwarn\u001b[0m line\n'.repeat(3000)}${SECRET_TOKEN}`;
  const formattedTerm = formatTerminalContextContent({
    command: 'cargo test',
    output: longTerminal,
    exitStatus: { exitCode: 1, signal: null },
  });
  assert.equal(formattedTerm.truncated, true);
  assert.ok(!formattedTerm.content.includes('\u001b['), 'ANSI escape codes must be stripped');
  assert.ok(new TextEncoder().encode(formattedTerm.content).length <= ACP_CONTEXT_TERMINAL_MAX_BYTES);

  const bigDiff = `${'+added line\n'.repeat(4000)}`;
  const formattedDiff = formatGitDiffContextContent({
    path: 'src/app.ts',
    change: 'modify',
    oldText: `const token = "${SECRET_TOKEN}";\n`,
    newText: `const token = "${SECRET_TOKEN}";\n${bigDiff}`,
  });
  assert.equal(formattedDiff.truncated, true);
  assert.ok(formattedDiff.content.includes(SECRET_TOKEN));
  assert.ok(new TextEncoder().encode(formattedDiff.content).length <= ACP_CONTEXT_GIT_DIFF_MAX_BYTES);

  // Surrogate pair boundary check: truncation must never leave a lone high surrogate.
  const emojiText = '😀'.repeat(20);
  const cut = truncateUtf8Text(emojiText, 10);
  assert.equal(cut.truncated, true);
  assert.equal(cut.content, '😀😀');

  // Context attachments serialize ahead of prompt text and are omitted from binary/file AcpAttachment payload.
  const tray = [
    { id: 'c1', type: 'context', kind: 'terminal', name: 'npm test', label: 'npm test', content: '$ npm test\nPASS', truncated: true },
    { id: 'f1', type: 'file', name: 'src/a.ts', path: 'src/a.ts' },
  ];
  assert.deepEqual(attachmentPayload(tray), [{ type: 'file', path: 'src/a.ts' }]);
  const composed = composePromptWithContexts('Explain the test output', tray, { zh: false });
  assert.ok(composed.includes('[Context: Terminal Output — npm test]'));
  assert.ok(composed.includes('[Note: context truncated to size limit]'));
  assert.ok(composed.endsWith('Explain the test output'));
  assert.equal(composePromptWithContexts('Plain text', [{ id: 'f1', type: 'file', name: 'a.ts', path: 'a.ts' }]), 'Plain text');
  })();
});

test("ACP summary, Markdown export, and prompt draft insertion redact raw secrets and keep placeholders intact", () => {
  // acpSummary builds bounded editable continuation summary, respects upToTurnId, and preserves secret placeholders intact
  (() => {
  assert.equal(buildSessionSummaryPrompt, buildAcpConversationSummary);
  const snap = sampleSnapshot();

  const fullSummary = buildAcpConversationSummary(snap, {
    toolName: 'Codex',
    branch: 'feat/auth',
    locale: 'en',
  });
  assert.ok(fullSummary.length <= ACP_SUMMARY_MAX_CHARS);
  assert.ok(fullSummary.includes('/srv/demo-repo'));
  assert.ok(fullSummary.includes('feat/auth'));
  assert.ok(fullSummary.includes(SECRET_TOKEN), 'Secret placeholder must be preserved verbatim');
  assert.ok(fullSummary.includes('src/auth.ts'), 'Changed files should be listed');
  assert.ok(fullSummary.includes('Turn 2'), 'Second turn should be included when upToTurnId is omitted');
  assert.ok(!fullSummary.includes('Inspecting refresh handler'), 'Thoughts should not pollute continuation summary');
  assert.ok(!fullSummary.includes('Subagent internal chatter'), 'Subagent messages should be excluded');
  assert.ok(!fullSummary.includes('SECRET_DIAG_LINE'), 'Diagnostics must never leak into summary');

  // Cutoff at turn-1 excludes turn-2.
  const turn1Summary = buildAcpConversationSummary(snap, {
    upToTurnId: 'turn-1',
    toolName: 'Codex',
    locale: 'zh',
  });
  assert.ok(turn1Summary.includes('第 1 轮'));
  assert.ok(!turn1Summary.includes('unit tests for retry backoff'));

  // Safe truncation must never slice a {{cliora-secret:...}} token in half.
  const prefix = 'a'.repeat(40);
  const truncated = safeTruncatePreservingSecrets(`${prefix}${SECRET_TOKEN} tail`, prefix.length + 12, '…');
  assert.ok(!truncated.includes('{{cliora-secret:123e'), 'Partial secret placeholder must not be emitted');
  assert.equal(truncated, `${prefix}…`);
  })();

  // acpExport formats Markdown with optional thinking/tools, redacts raw secrets, and keeps {{cliora-secret:...}} verbatim
  (() => {
  const snap = sampleSnapshot();

  const basic = formatAcpMarkdown(snap, {
    toolName: 'Codex',
    branch: 'feat/auth',
    includeThinking: false,
    includeTools: false,
    exportedAt: '2026-12-07T12:00:00.000Z',
    locale: 'en',
  });
  assert.ok(basic.includes('# Fix auth retry'));
  assert.ok(basic.includes('2026-12-07T12:00:00.000Z'));
  assert.ok(basic.includes(SECRET_TOKEN));
  assert.ok(basic.includes('## Changed Files'));
  assert.ok(basic.includes('`src/auth.ts`'));
  assert.ok(!basic.includes('<summary>Thinking</summary>'), 'Thinking omitted when includeThinking is false');
  assert.ok(!basic.includes('<summary>Tool steps'), 'Tools omitted when includeTools is false');
  assert.ok(!basic.includes('SECRET_DIAG_LINE'), 'Diagnostics must never appear in export');

  const detailed = formatAcpMarkdown(snap, {
    toolName: 'Codex',
    branch: 'feat/auth',
    includeThinking: true,
    includeTools: true,
    exportedAt: '2026-12-07T12:00:00.000Z',
    locale: 'en',
  });
  assert.ok(detailed.includes('<summary>Thinking</summary>'));
  assert.ok(detailed.includes('Inspecting refresh handler'));
  assert.ok(detailed.includes('<summary>Tool steps (1)</summary>'));
  assert.ok(detailed.includes('PASS tests/auth.test.ts'));
  assert.ok(!detailed.includes('\u001b[32m'), 'ANSI sequences must be stripped from exported terminal output');
  assert.ok(detailed.includes(SECRET_TOKEN), 'Secret placeholder must remain verbatim inside tool input and messages');
  assert.ok(!detailed.includes('sk-live-secret-999999'), 'Raw API key in tool rawInput must be redacted');
  assert.ok(!detailed.includes('raw-jwt-token-abcdef123456'), 'Raw Bearer token in tool rawInput must be redacted');
  assert.ok(detailed.includes('[REDACTED]'));
  assert.ok(!detailed.includes('SECRET_DIAG_LINE'));

  // Oversized tool output is bounded cleanly.
  const hugeToolSnap = sampleSnapshot({
    timeline: [
      {
        kind: 'tool',
        id: 'tool-big',
        callId: 'big',
        title: 'Run huge log',
        toolKind: 'execute',
        status: 'completed',
        content: [{ type: 'text', text: 'x'.repeat(ACP_EXPORT_TOOL_OUTPUT_MAX_CHARS + 5000), truncated: false }],
        locations: [],
        rawInput: null,
        capabilities: [],
        turnId: 'turn-1',
        subagent: null,
        permission: null,
      },
    ],
  });
  const hugeExport = formatAcpMarkdown(hugeToolSnap, {
    toolName: 'Codex',
    includeThinking: false,
    includeTools: true,
    exportedAt: '2026-12-07T12:00:00.000Z',
  });
  assert.ok(hugeExport.includes('output truncated'));

  // sanitizeExportToolInput handles non-JSON strings with Bearer tokens while keeping placeholders.
  const rawSanitized = sanitizeExportToolInput(`curl -H "Authorization: Bearer super-secret-value-1234" -H "X-Ref: ${SECRET_TOKEN}"`);
  assert.ok(!rawSanitized.includes('super-secret-value-1234'));
  assert.ok(rawSanitized.includes(SECRET_TOKEN));

  // suggestedExportFilename strips unsafe characters and always ends with .md.
  const filename = suggestedExportFilename(
    { id: 's1', info: { title: '../../Fix: Auth / Retry?*', updatedAt: null, usage: null } },
    'Codex',
    new Date('2026-12-07T00:00:00.000Z'),
  );
  assert.equal(filename, 'cliora-fix-auth-retry-2026-12-07.md');
  assert.ok(!filename.includes('/') && !filename.includes('..'));
  })();

  // a prompt is inserted at the caret of its own draft, a retry finds the composed text, and an export is saved once
  (() => {
  const composerSrc = readFileSync(new URL('../../src/features/sessions/acp/AcpComposer.tsx', import.meta.url), 'utf8');
  // T5-A2 regression guards:
  // 1. Prompt insertion accepts explicit caret position and guards DOM selection & session identity.
  assert.match(composerSrc, /function insertPromptBody\(body:\s*string,\s*at\?:\s*number\)/);
  assert.match(composerSrc, /document\.activeElement === node && node\.value === current/);
  assert.match(composerSrc, /insertPromptBody\(document\.body,\s*insertAt\)/);
  // 2. Retry matches composed context-prefixed prompt text sent by deliver().
  assert.match(composerSrc, /composePromptWithContexts\(submittedAttachmentText\(record\.text,\s*record\.items\),\s*record\.items,\s*\{\s*zh:\s*isZh\s*\}\)\.trim\(\) === target\.text\.trim\(\)/);
  // 3. handleSave guards the entire picker + write lifecycle against double clicks.
  const exportDialogSrc = readFileSync(new URL('../../src/features/sessions/acp/AcpExportDialog.tsx', import.meta.url), 'utf8');
  assert.match(exportDialogSrc, /if \(savingRef\.current \|\| saving\) return;\s*savingRef\.current = true;\s*setSaving\(true\);/);
  })();
});

test('composer picker buttons protect the text on both sides of the caret, including quoted folders', () => {
  assert.deepEqual(startComposerPicker('保留中文草稿', 3, '/'), { text: '/ 保留中文草稿', caret: 1 });
  assert.deepEqual(startComposerPicker('/review 原文', 10, '/'), { text: '/review 原文', caret: 7 });
  assert.deepEqual(mentionQuery('my@mailbox', 10), null);
  assert.deepEqual(mentionQuery('@"two words" ', 13), null);
  const open = startComposerPicker('检查并修复', 2, '@');
  assert.deepEqual(open, { text: '检查 @ 并修复', caret: 4 });
  const dir = enterMentionDirectory(open.text, 3, open.caret, 'work notes/');
  assert.deepEqual(mentionQuery(dir.text, dir.caret), { start: 3, query: 'work notes/' });
  assert.deepEqual(removeMentionToken(dir.text, 3, dir.caret), { text: '检查 并修复', caret: 3 });
  const nested = enterMentionDirectory(dir.text, 3, dir.caret, 'work notes/@me/');
  assert.deepEqual(mentionQuery(nested.text, nested.caret), { start: 3, query: 'work notes/@me/' });
  const file = insertMention(nested.text, 3, nested.caret, 'work notes/@me/first draft.md');
  assert.equal(file.text, '检查 @"work notes/@me/first draft.md" 并修复');
  assert.equal(file.text.slice(file.caret), '并修复');
  assert.deepEqual(draftReferences(file.text).map(item => item.path), ['work notes/@me/first draft.md']);
});
