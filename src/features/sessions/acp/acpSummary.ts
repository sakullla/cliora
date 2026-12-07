import type { AcpMessage, AcpSessionSnapshot, AcpTimelineItem } from '../../../types/acp';
import { displayPath, previewText, visibleControls, visibleMessageText } from './acpView.ts';
import { extractChangedFiles } from './changedFilesModel.ts';

/** Upper bound for a generated session continuation summary prompt (ADR-6). */
export const ACP_SUMMARY_MAX_CHARS = 8_000;

const SECRET_PLACEHOLDER = /\{\{cliora-secret:[0-9a-f-]+\}\}/gi;
const MAX_GOAL_CHARS = 800;
const MAX_TURN_USER_CHARS = 500;
const MAX_TURN_AGENT_CHARS = 900;
const MAX_RECENT_TURNS = 8;
const MAX_CHANGED_FILES = 30;

export type AcpSummaryOptions = {
  /** Include timeline items only up to (and including) this turnId or timeline item id. */
  upToTurnId?: string | null;
  /** Optional Git branch name to include in the context header. */
  branch?: string | null;
  /** Display name of the agent/tool. */
  toolName?: string;
  /** Locale hint ('zh' | 'en'). Defaults to 'en'. */
  locale?: 'zh' | 'en' | string;
  /** Maximum character budget (clamped to `ACP_SUMMARY_MAX_CHARS`). */
  maxChars?: number;
};

/**
 * Truncates text to at most `limit` characters without ever cutting inside a
 * `{{cliora-secret:<uuid>}}` placeholder.
 */
export function safeTruncatePreservingSecrets(text: string, limit: number, suffix = '…'): string {
  const max = Math.max(0, Math.floor(limit));
  if (text.length <= max) return text;
  if (max === 0) return '';
  if (max <= suffix.length) return suffix.slice(0, max);

  let cut = max - suffix.length;
  SECRET_PLACEHOLDER.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SECRET_PLACEHOLDER.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (start < cut && end > cut) {
      cut = start;
      break;
    }
    if (start >= cut) break;
  }
  return `${text.slice(0, Math.max(0, cut)).trimEnd()}${suffix}`;
}

function sliceUpTo(items: readonly AcpTimelineItem[], upToTurnId: string | null | undefined): readonly AcpTimelineItem[] {
  const target = (upToTurnId ?? '').trim();
  if (!target) return items;
  let lastIndex = -1;
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (item.id === target || ('turnId' in item && item.turnId === target)) {
      lastIndex = index;
    }
  }
  return lastIndex >= 0 ? items.slice(0, lastIndex + 1) : items;
}

type TurnBucket = {
  turnId: string;
  users: string[];
  agents: string[];
};

function collectMainTurns(items: readonly AcpTimelineItem[]): TurnBucket[] {
  const buckets: TurnBucket[] = [];
  let current: TurnBucket | null = null;

  for (const item of items) {
    if (item.kind !== 'message' || item.subagent) continue;
    if (item.role !== 'user' && item.role !== 'agent') continue;
    const cleaned = visibleControls(visibleMessageText(item as AcpMessage)).trim();
    if (!cleaned) continue;

    if (item.role === 'user') {
      current = { turnId: item.turnId || `turn-${buckets.length + 1}`, users: [cleaned], agents: [] };
      buckets.push(current);
      continue;
    }
    if (!current || (item.turnId && current.turnId && current.turnId !== item.turnId && current.agents.length > 0)) {
      current = { turnId: item.turnId || `turn-${buckets.length + 1}`, users: [], agents: [cleaned] };
      buckets.push(current);
    } else {
      current.agents.push(cleaned);
    }
  }

  return buckets;
}

/**
 * Generates a structured, bounded, editable continuation summary from an ACP session
 * snapshot (R6 / ADR-6). Consumes only main timeline messages and changed files;
 * strictly preserves `{{cliora-secret:<uuid>}}` placeholders verbatim and never
 * reads diagnostics, credentials, or raw media bytes.
 */
export function buildAcpConversationSummary(
  snapshot: Pick<AcpSessionSnapshot, 'directory' | 'timeline' | 'info'>,
  options: AcpSummaryOptions = {},
): string {
  const isZh = (options.locale ?? 'en').toLowerCase().startsWith('zh');
  const maxChars = Math.min(
    ACP_SUMMARY_MAX_CHARS,
    Math.max(200, Math.floor(options.maxChars ?? ACP_SUMMARY_MAX_CHARS)),
  );
  const sliced = sliceUpTo(snapshot.timeline ?? [], options.upToTurnId);
  const turns = collectMainTurns(sliced);
  const changedFiles = extractChangedFiles(sliced);

  const lines: string[] = [];
  lines.push(
    isZh
      ? '以下是上一轮会话的上下文摘要，请基于这些信息在当前新会话中继续：'
      : 'Here is a summary from the previous conversation. Please continue from this context:',
  );

  const meta: string[] = [];
  const title = snapshot.info?.title ? previewText(snapshot.info.title) : '';
  if (title) meta.push(isZh ? `- 会话标题：${title}` : `- Session title: ${title}`);
  if (options.toolName?.trim()) meta.push(isZh ? `- 原助手：${visibleControls(options.toolName.trim())}` : `- Previous agent: ${visibleControls(options.toolName.trim())}`);
  if (snapshot.directory?.trim()) meta.push(isZh ? `- 工作目录：${visibleControls(snapshot.directory.trim())}` : `- Working directory: ${visibleControls(snapshot.directory.trim())}`);
  if (options.branch?.trim()) meta.push(isZh ? `- Git 分支：${visibleControls(options.branch.trim())}` : `- Git branch: ${visibleControls(options.branch.trim())}`);
  if (meta.length) {
    lines.push('', isZh ? '## 背景信息' : '## Context', ...meta);
  }

  const firstUser = turns.find((turn) => turn.users.length > 0)?.users[0] ?? '';
  if (firstUser) {
    lines.push(
      '',
      isZh ? '## 初始目标' : '## Initial Goal',
      safeTruncatePreservingSecrets(firstUser, MAX_GOAL_CHARS),
    );
  }

  const recentTurns = turns.slice(-MAX_RECENT_TURNS);
  if (recentTurns.length) {
    lines.push('', isZh ? '## 近期对话进展' : '## Recent Turns & Outcomes');
    const offset = turns.length - recentTurns.length;
    for (let index = 0; index < recentTurns.length; index += 1) {
      const turn = recentTurns[index];
      const num = offset + index + 1;
      const userText = turn.users.join('\n\n').trim();
      const agentText = turn.agents.join('\n\n').trim();
      const parts: string[] = [];
      if (userText) {
        parts.push(
          `${isZh ? '用户' : 'User'}: ${safeTruncatePreservingSecrets(userText, MAX_TURN_USER_CHARS)}`,
        );
      }
      if (agentText) {
        parts.push(
          `${isZh ? '助手' : 'Assistant'}: ${safeTruncatePreservingSecrets(agentText, MAX_TURN_AGENT_CHARS)}`,
        );
      }
      if (parts.length) {
        lines.push(`### ${isZh ? `第 ${num} 轮` : `Turn ${num}`}`, ...parts, '');
      }
    }
  } else {
    lines.push(
      '',
      isZh ? '（原会话暂无已记录的对话消息。）' : '(No recorded conversation messages in the previous session.)',
    );
  }

  if (changedFiles.length) {
    lines.push(isZh ? '## 涉及变更的文件' : '## Changed Files');
    for (const file of changedFiles.slice(0, MAX_CHANGED_FILES)) {
      const rel = visibleControls(displayPath(snapshot.directory, file.path));
      const stat = file.isBinary
        ? 'binary'
        : (file.added > 0 || file.removed > 0 ? `+${file.added}/-${file.removed}` : file.change);
      lines.push(`- \`${rel}\` (${file.change}${stat !== file.change ? `, ${stat}` : ''})`);
    }
    if (changedFiles.length > MAX_CHANGED_FILES) {
      lines.push(
        isZh
          ? `- ……另有 ${changedFiles.length - MAX_CHANGED_FILES} 个文件`
          : `- ...and ${changedFiles.length - MAX_CHANGED_FILES} more files`,
      );
    }
  }

  lines.push(
    '',
    isZh
      ? '请确认以上上下文，并继续处理下一步需求：'
      : 'Please acknowledge this context and continue with the next steps:',
  );

  const raw = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  const truncationNote = isZh ? '\n\n…（摘要已按长度上限截断）' : '\n\n... (summary truncated to length limit)';
  return safeTruncatePreservingSecrets(raw, maxChars, truncationNote);
}

/** Alias matching ADR-6 naming. */
export const buildSessionSummaryPrompt = buildAcpConversationSummary;
