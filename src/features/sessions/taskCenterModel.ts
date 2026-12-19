import type { AcpSessionSnapshot, AcpTerminalExit, AcpTimelineItem, AcpToolCall } from '../../types/acp';
import type { WorkbenchSession } from '../../types/launch';
import { activityCommandTitle, parseCommandOutput, visibleMessageText } from './acp/acpView.ts';
import type { TaskState } from './sessionTaskState';
import { buildAcpConversationSummary, safeTruncatePreservingSecrets } from './acp/acpSummary.ts';

export interface TaskEntry {
  session: WorkbenchSession;
  hostId: string;
  host: string;
  title: string;
  project: string;
  tool: string;
  branch?: string | null;
  task: TaskState;
  state: string;
  archived: boolean;
  unread: boolean;
  available: boolean;
  snapshot?: AcpSessionSnapshot;
}

export function taskIdentity(entry: TaskEntry): string {
  return JSON.stringify([entry.hostId, entry.session.id]);
}

export function taskMatches(row: TaskEntry, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const matches = (text: string | null | undefined) => text?.toLowerCase().includes(needle);
  if ([row.title, row.tool, row.host, row.session.directory, row.session.toolId,
    row.project, row.branch, row.state].some(matches)) return true;
  return row.snapshot?.timeline.some(item => {
    if (item.kind === 'message' && item.role !== 'thought') return matches(visibleMessageText(item));
    if (item.kind !== 'tool') return false;
    return matches(item.title) || item.locations.some(l => matches(l.path))
      || item.content.some(part => part.type === 'diff' && matches(part.path));
  }) ?? false;
}

// Only selected user-facing material can cross a session boundary. Exclude
// raw tool I/O, attachments, secret references and credential-shaped lines.
export function handoffText(text: string): string {
  return text.replace(/\{\{cliora-secret:[^}]*\}\}/gi, '[…]')
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, '[…]')
    .split(/\r?\n/).map(line => /(?:\b(?:authorization|bearer)\s*[:\s]|(?:token|password|secret|api[_-]?key)["']?\s*[:=]|(?:sk-|ghp_|github_pat_)[\w-]{10,}|:\/\/[^\s/]+:[^\s/]+@)/i.test(line) ? '[…]' : line).join('\n');
}

type CheckState = 'unknown' | 'failed' | 'passed';
type Check = {
  itemId: string;
  command: string;
  exitCode: number | null;
  signal: string | null;
  state: CheckState;
};

function commandDirectory(call: AcpToolCall): string | null {
  if (!call.rawInput) return null;
  try {
    const input = JSON.parse(call.rawInput);
    const dir = input?.cwd ?? input?.workdir ?? input?.workingDirectory ?? input?.working_directory;
    return typeof dir === 'string' && dir ? dir : null;
  } catch { return null; }
}

function commandOf(call: AcpToolCall) {
  if (call.rawInput) {
    try {
      const input = JSON.parse(call.rawInput);
      const cmd = typeof input === 'string' || Array.isArray(input)
        ? input : input?.command ?? input?.cmd ?? input?.argv;
      if (Array.isArray(cmd)) return cmd.join(' ').trim();
      if (typeof cmd === 'string') return [cmd, ...(Array.isArray(input.args) ? input.args : [])].join(' ').trim();
    } catch { /* A partial input isn't evidence that a titled check really ran. */ return null; }
  }
  return activityCommandTitle(call.title || '').trim();
}

// Only direct check invocations. A shell pipeline, an echo of a command or
// another program's success cannot establish the exit status of a check.
function checkKind(command: string | null) {
  if (!command || command.endsWith('…')) return 'unknown';
  const direct = /^(?:(?:npm|pnpm|yarn|bun)(?: run)? (?:test|verify|check|typecheck|lint|build)(?::[\w:-]+)?|cargo (?:test|check|clippy|build)|(?:npx )?(?:playwright test|jest|vitest|tsc|eslint)|node --test|(?:python3? -m )?pytest|python3? -m unittest|go test|dotnet test|make (?:test|check))(?=\s|$)/.test(command);
  const compound = /[;&|\r\n<>\x60]/.test(command) || command.includes('$(');
  if (compound || /^(?:bash|sh|zsh|cmd|pwsh|powershell)\b/i.test(command)) {
    return direct || /\b(?:test|verify|check|lint|build|pytest|vitest|jest)\b/.test(command) ? 'unknown' : 'other';
  }
  if (!direct) return 'other';
  // TypeScript accepts a separate boolean after a switch. Disabling a
  // reporting option still runs the compiler. Keep the original retry key.
  const tsc = /^(?:npx )?tsc\s/.test(command);
  const args = command.split(/\s+/).map(arg => arg.replace(/^(['"])(.*)\1$/, '$2'));
  const options = args.filter((arg, i) => !(tsc && args[i + 1] === 'false'
    && /^--(?:showConfig|listFilesOnly|dry|clean|help|version|init)$/i.test(arg)));
  if (options.some(arg => /^(?:--(?:help|version|list|listTests|list-tests|listFilesOnly|showConfig|show-config|print-config|collect-only|co|dry-run|dryRun|no-run|init)|-h)(?:=|$)/i.test(arg))) return 'query';
  // Short options are tool-specific. For example pytest -n runs workers,
  // whereas make -n and go test -n only print what would be executed.
  if (/^(?:npx )?vitest\s+(?:list|init|help)(?:\s|$)/.test(command)
    || (tsc && options.some(arg => /^(?:--dry|--clean|-v)$/i.test(arg)))
    || (/^(?:python3? -m )?pytest\s/.test(command) && args.some(arg => /^--fixtures(?:-per-test)?$/.test(arg)))
    || (/^go test\s/.test(command) && args.some(arg => /^--?(?:c|n|list|help|test\.list)(?:=|$)/.test(arg)))
    || (/^make\s/.test(command) && args.some(arg => /^(?:-[a-zA-Z]*[nqtv][a-zA-Z]*|--(?:just-print|recon|question|touch))$/.test(arg)))
    || (/^(?:npm|pnpm|yarn|bun|(?:npx )?(?:jest|vitest|eslint))\s/.test(command) && args.includes('-v'))
    || args.includes('-V')) return 'query';
  return 'check';
}

// Timeline tool updates replace the object. Don't rescan historical output on
// each streamed token or terminal update while the drawer is open.
const reportedCodes = new WeakMap<AcpToolCall, number | null>();
function reportedCode(item: AcpToolCall) {
  const cached = reportedCodes.get(item);
  if (cached !== undefined) return cached;
  const codes = item.content.flatMap(part => part.type === 'text' ? [parseCommandOutput(part.text).exitCode] : []);
  if (item.output?.text) codes.push(parseCommandOutput(item.output.text).exitCode);
  const code = codes.find(value => value != null && value !== 0) ?? codes.find(value => value === 0) ?? null;
  reportedCodes.set(item, code);
  return code;
}

export function verificationEvidence(snapshot: Pick<AcpSessionSnapshot, 'timeline' | 'terminals' | 'resume'> | null | undefined,
  scope?: ReadonlySet<string>): { state: CheckState | 'notRun'; checks: Check[]; stale: boolean } {
  const checks: Check[] = [];
  const latest = new Map<string, { state: CheckState; revision: number }>();
  let revision = 0;
  let incomplete = !snapshot || (!scope && snapshot.resume === 'resumed');
  let ambiguous = false;
  const terminals = new Map(snapshot?.terminals?.map(terminal => [terminal.terminalId, terminal]));
  for (const item of snapshot?.timeline ?? []) {
    if (scope && !scope.has(item.id)) continue;
    if (item.kind === 'notice' && item.code === 'trimmed') incomplete = true;
    if (item.kind !== 'tool') continue;
    if (item.content.some(part => part.type === 'diff') || ['edit', 'move', 'delete'].includes(item.toolKind)) {
      revision++;
    }
    if (item.toolKind !== 'execute' || item.status === 'pending') continue;
    const links = item.content.filter(part => part.type === 'terminal');
    const add = (command: string | null, exit?: AcpTerminalExit | null, cwd?: string, subagent?: string | null) => {
      const kind = checkKind(command);
      if (kind === 'unknown') ambiguous = true;
      if (!command || (kind !== 'check' && kind !== 'query')) return;
      const exitCode = links.length ? exit?.exitCode ?? null : reportedCode(item);
      const signal = exit?.signal ?? null;
      const failed = item.status === 'failed' || item.output?.error || signal || (exitCode != null && exitCode !== 0);
      if (kind === 'query') {
        // A failed query is not a passing check. Do not hide a possible
        // execution failure behind a different successful command.
        if (failed) ambiguous = true;
        return;
      }
      const state = failed ? 'failed' : item.status === 'completed' && exitCode === 0 ? 'passed' : 'unknown';
      // A successful retry only supersedes the same check on the same target.
      latest.set(JSON.stringify([command, cwd || commandDirectory(item), item.subagent, subagent]), { state, revision });
      const safe = /--(?:token|password|secret|api[-_]?key)\b/i.test(command) ? '[…]' : handoffText(command);
      checks.push({ command: safe, itemId: item.id, state, exitCode, signal });
    };
    if (links.length) {
      for (const link of links) {
        const terminal = terminals.get(link.terminalId);
        add(terminal?.command?.trim() || commandOf(item), terminal?.exitStatus, terminal?.cwd, terminal?.subagent);
      }
    } else {
      add(commandOf(item));
    }
  }
  // Retain every source for inspection, but a retry supersedes the same command.
  // Earlier checks do not certify edits made after they ran.
  const results = [...latest.values()];
  const stale = results.some(result => result.revision !== revision);
  const states = new Set(results.map(result => result.state));
  const state = states.has('failed') ? 'failed' : states.has('unknown') || stale || ambiguous ? 'unknown'
    : states.has('passed') ? 'passed' : incomplete ? 'unknown' : 'notRun';
  return { state, checks, stale };
}

export function isActivityError(item: AcpTimelineItem): boolean {
  return (item.kind === 'notice' && item.level === 'error')
    || (item.kind === 'tool' && (item.status === 'failed' || !!item.output?.error))
    || (item.kind === 'subagent' && (item.state === 'failed' || item.stopReason === 'failed'))
    || (item.kind === 'turn' && (item.reason === 'failed' || item.reason === 'disconnected'));
}

// Remember only the cursor and incomplete work. Never retain a second copy
// of a hidden conversation's messages, tool outputs or media.
export function activityCursor(snapshot: AcpSessionSnapshot) {
  const last = snapshot.timeline.at(-1);
  const inProgress = new Set<string>();
  for (const item of snapshot.timeline) {
    if (item.kind === 'tool' && ['pending', 'in_progress', 'paused'].includes(item.status)) inProgress.add(item.id);
    if (item.kind === 'subagent' && !item.stopReason) inProgress.add(item.id);
  }
  return { id: snapshot.id, tail: last?.id, length: last?.kind === 'message' ? last.text.length : 0, inProgress };
}

export function activityAfter(snapshot: AcpSessionSnapshot, cursor: ReturnType<typeof activityCursor>) {
  if (snapshot.id !== cursor.id) return [];
  const offset = cursor.tail ? snapshot.timeline.findIndex(item => item.id === cursor.tail) : -1;
  // The cursor can disappear after compaction or rewind. Don't present
  // unrelated reloaded history as new activity.
  if (cursor.tail && offset < 0) return [];
  return snapshot.timeline.filter((item, index) => index > offset
    || (index === offset && item.kind === 'message' && item.text.length > cursor.length)
    || (cursor.inProgress.has(item.id) && ((item.kind === 'tool' && ['failed', 'completed'].includes(item.status))
      || (item.kind === 'subagent' && !!item.stopReason))));
}

export function taskChanges(items: readonly AcpTimelineItem[]) {
  const files = new Set<string>();
  let failures = 0;
  let replies = 0;
  let commands = 0;
  for (const item of items) {
    if (item.kind === 'message' && item.role === 'agent' && !item.subagent) replies++;
    if (isActivityError(item)) failures++;
    if (item.kind === 'tool') {
      if (item.toolKind === 'execute' && item.status === 'completed') commands++;
      for (const part of item.content) if (part.type === 'diff') files.add(part.path);
    }
  }
  return { files: [...files], failures, replies, commands };
}

export function handoffParts(entry: Pick<TaskEntry, 'tool' | 'branch' | 'snapshot'>, locale: string, summaryLabel: string) {
  const snapshot = entry.snapshot;
  if (!snapshot) return [];
  const summary = buildAcpConversationSummary(snapshot, { locale, toolName: entry.tool, branch: entry.branch });
  const choices = [{ id: 'summary', label: summaryLabel, text: handoffText(summary) }];
  for (const item of snapshot.timeline) {
    if (item.kind !== 'message' || item.subagent || (item.role !== 'agent' && item.role !== 'user')) continue;
    const text = safeTruncatePreservingSecrets(handoffText(visibleMessageText(item)), 8000);
    if (text.trim()) choices.push({ id: 'message:' + item.id, label: text.slice(0, 120), text });
  }
  for (const path of taskChanges(snapshot.timeline).files) {
    const text = handoffText(path);
    choices.push({ id: 'path:' + path, label: text, text });
  }
  return choices;
}
