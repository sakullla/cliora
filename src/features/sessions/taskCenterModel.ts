import type { AcpSessionSnapshot, AcpTimelineItem } from '../../types/acp';
import type { WorkbenchSession } from '../../types/launch';
import { visibleMessageText } from './acp/acpView.ts';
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
