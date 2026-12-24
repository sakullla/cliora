import type { AcpAttachmentLabel, AcpMessage, AcpSessionSnapshot, AcpTimelineItem } from '../../../types/acp';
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

function buildSummaryBodyFromItems(
  snapshot: Pick<AcpSessionSnapshot, 'directory' | 'info'>,
  items: readonly AcpTimelineItem[],
  options: AcpSummaryOptions,
  mode: 'continuation' | 'branch',
): string {
  const isZh = (options.locale ?? 'en').toLowerCase().startsWith('zh');
  const turns = collectMainTurns(items);
  const changedFiles = extractChangedFiles(items);

  const lines: string[] = [];
  if (mode === 'branch') {
    lines.push(
      isZh
        ? '以下是该分支节点之前的上下文摘要，请基于这些背景继续处理下方提问：'
        : 'Here is the context summary prior to this branch point. Please use it as background for the prompt below:',
    );
  } else {
    lines.push(
      isZh
        ? '以下是上一轮会话的上下文摘要，请基于这些信息在当前新会话中继续：'
        : 'Here is a summary from the previous conversation. Please continue from this context:',
    );
  }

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
  } else if (mode === 'continuation') {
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

  if (mode === 'continuation') {
    lines.push(
      '',
      isZh
        ? '请确认以上上下文，并继续处理下一步需求：'
        : 'Please acknowledge this context and continue with the next steps:',
    );
  }

  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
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
  const raw = buildSummaryBodyFromItems(snapshot, sliced, options, 'continuation');
  const truncationNote = isZh ? '\n\n…（摘要已按长度上限截断）' : '\n\n... (summary truncated to length limit)';
  return safeTruncatePreservingSecrets(raw, maxChars, truncationNote);
}

/** Alias matching ADR-6 naming. */
export const buildSessionSummaryPrompt = buildAcpConversationSummary;

export type AcpBranchDraftOptions = Omit<AcpSummaryOptions, 'upToTurnId'>;

export type AcpBranchDraftResult = {
  /** Whether the targeted main-conversation user message was located in `snapshot.timeline`. */
  found: boolean;
  /** Whether any preceding conversation turns or file changes existed before the target message. */
  hasPriorContext: boolean;
  /** Cleaned original text of the targeted user message (preserving secret placeholders). */
  messageText: string;
  /** Context summary built strictly from items BEFORE the target message; empty when none exists. */
  contextSummary: string;
  /** Editable draft ready to prefill into the new conversation composer (never auto-sent). */
  draft: string;
};

function findMainUserMessageIndex(items: readonly AcpTimelineItem[], messageId: string | null | undefined): number {
  const target = (messageId ?? '').trim();
  if (!target) return -1;
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (item.kind === 'message' && item.role === 'user' && !item.subagent && item.id === target) {
      return index;
    }
  }
  // Fallback: allow passing a turnId to locate that turn's first main user message.
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (item.kind === 'message' && item.role === 'user' && !item.subagent && item.turnId === target) {
      return index;
    }
  }
  return -1;
}

/**
 * Builds an editable branch draft for a historical main-conversation user message (R3 / ADR-3).
 * Strictly slices timeline items BEFORE the target message so the message is never duplicated
 * in both the prior context summary and the editable prompt tail. When the message is the
 * first turn (no prior context), returns only the original message text without wrapper boilerplate.
 */
export function buildBranchDraftFromMessage(
  snapshot: Pick<AcpSessionSnapshot, 'directory' | 'timeline' | 'info'>,
  messageId: string | null | undefined,
  options: AcpBranchDraftOptions = {},
): AcpBranchDraftResult {
  const items = snapshot.timeline ?? [];
  const targetIndex = findMainUserMessageIndex(items, messageId);
  if (targetIndex < 0) {
    return {
      found: false,
      hasPriorContext: false,
      messageText: '',
      contextSummary: '',
      draft: '',
    };
  }

  const isZh = (options.locale ?? 'en').toLowerCase().startsWith('zh');
  const maxChars = Math.min(
    ACP_SUMMARY_MAX_CHARS,
    Math.max(200, Math.floor(options.maxChars ?? ACP_SUMMARY_MAX_CHARS)),
  );
  const targetMessage = items[targetIndex] as AcpMessage;
  const messageText = visibleControls(visibleMessageText(targetMessage)).trim();
  const priorItems = items.slice(0, targetIndex);
  const priorTurns = collectMainTurns(priorItems);
  const priorChangedFiles = extractChangedFiles(priorItems);
  const hasPriorContext = priorTurns.length > 0 || priorChangedFiles.length > 0;

  if (!hasPriorContext) {
    const truncationNote = isZh ? '…' : '...';
    const bounded = safeTruncatePreservingSecrets(messageText, maxChars, truncationNote);
    return {
      found: true,
      hasPriorContext: false,
      messageText,
      contextSummary: '',
      draft: bounded,
    };
  }

  const rawPriorSummary = buildSummaryBodyFromItems(snapshot, priorItems, options, 'branch');
  const truncationNote = isZh ? '\n\n…（摘要已按长度上限截断）' : '\n\n... (summary truncated to length limit)';

  if (!messageText) {
    const boundedSummary = safeTruncatePreservingSecrets(rawPriorSummary, maxChars, truncationNote);
    return {
      found: true,
      hasPriorContext: true,
      messageText: '',
      contextSummary: boundedSummary,
      draft: boundedSummary,
    };
  }

  const promptHeading = isZh ? '\n\n## 待继续/修改的提问\n' : '\n\n## Prompt to branch from\n';
  const reservedForPrompt = Math.min(messageText.length, Math.max(120, Math.floor(maxChars * 0.6)));
  const boundedMessage = safeTruncatePreservingSecrets(messageText, reservedForPrompt, '…');
  const summaryBudget = Math.max(0, maxChars - promptHeading.length - boundedMessage.length);
  const contextSummary = summaryBudget >= 80
    ? safeTruncatePreservingSecrets(rawPriorSummary, summaryBudget, truncationNote)
    : '';
  const draft = contextSummary
    ? `${contextSummary}${promptHeading}${boundedMessage}`
    : safeTruncatePreservingSecrets(messageText, maxChars, '…');

  return {
    found: true,
    hasPriorContext: true,
    messageText,
    contextSummary,
    draft,
  };
}

/** The last turn of the conversation, when it ended so that sending its prompt again
 *  makes sense (failed, a limit, an unknown reason), with the prompt that opened it. */
export type AcpRetryTarget = {
  turnItemId: string;
  text: string;
  /** The prompt carried attachments; the timeline knows only their labels. */
  hasAttachments: boolean;
  /** Readable attachment names collected from `item.attachments`, falling back by type when unnamed. */
  attachmentNames: string[];
};

export type RetryAttachmentTypeLabels = {
  image: string;
  audio: string;
  file: string;
};

const DEFAULT_ATTACHMENT_TYPE_LABELS: RetryAttachmentTypeLabels = {
  image: 'Image',
  audio: 'Audio',
  file: 'File',
};

const RETRYABLE_TURN_REASONS: ReadonlySet<string> = new Set(['failed', 'limit', 'unknown']);

/** Collects human-readable attachment names from a user message's attachment labels. */
export function collectRetryAttachmentNames(
  attachments: readonly AcpAttachmentLabel[] | undefined,
  typeLabels: RetryAttachmentTypeLabels = DEFAULT_ATTACHMENT_TYPE_LABELS,
): string[] {
  if (!attachments?.length) return [];
  return attachments.map((attachment) => {
    const clean = visibleControls(attachment.name ?? '').trim();
    if (clean) return clean;
    return typeLabels[attachment.type] || attachment.type;
  });
}

/** The retry target of a timeline: its last turn end, when retryable, and the nearest
 *  user prompt of the conversation itself before it (never one of an earlier turn). */
export function acpRetryTarget(
  timeline: readonly AcpTimelineItem[],
  options?: { typeLabels?: RetryAttachmentTypeLabels },
): AcpRetryTarget | null {
  let turnIndex = -1;
  for (let index = timeline.length - 1; index >= 0; index -= 1) {
    if (timeline[index].kind === 'turn') { turnIndex = index; break; }
  }
  const turn = turnIndex >= 0 ? timeline[turnIndex] : null;
  if (!turn || turn.kind !== 'turn' || !RETRYABLE_TURN_REASONS.has(turn.reason)) return null;
  for (let index = turnIndex - 1; index >= 0; index -= 1) {
    const item = timeline[index];
    if (item.kind === 'turn') return null;
    if (item.kind !== 'message' || item.role !== 'user' || item.subagent) continue;
    const attachmentNames = collectRetryAttachmentNames(item.attachments, options?.typeLabels);
    const hasAttachments = attachmentNames.length > 0;
    if (!item.text.trim() && !hasAttachments) return null;
    return { turnItemId: turn.id, text: item.text, hasAttachments, attachmentNames };
  }
  return null;
}

export type RetryDegradationPlan =
  | { action: 'send' }
  | { action: 'refill_and_warn'; text: string; lostAttachmentNames: string[] }
  | { action: 'warn_only'; lostAttachmentNames: string[] }
  | { action: 'noop' };

/**
 * Pure safety decision for retrying a failed turn (R4 / ADR-4):
 * - When attachments are lost (`hasAttachments && keptRecordItemCount === 0`), NEVER auto-send
 *   partial text; refill text & warn with lost attachment names (or warn-only for attachment-only turns).
 * - When no attachments were lost, send directly if text or remaining attachments are non-empty.
 */
export function resolveRetryDegradation(input: {
  text: string;
  hasAttachments: boolean;
  keptRecordItemCount: number;
  sendItemCount: number;
  attachmentNames?: readonly string[];
}): RetryDegradationPlan {
  const lost = input.hasAttachments && input.keptRecordItemCount === 0;
  const trimmed = input.text.trim();
  const lostAttachmentNames = (input.attachmentNames ?? [])
    .map((name) => visibleControls(name).trim())
    .filter(Boolean);
  if (lost) {
    if (trimmed) {
      return { action: 'refill_and_warn', text: input.text, lostAttachmentNames };
    }
    return { action: 'warn_only', lostAttachmentNames };
  }
  if (!trimmed && input.sendItemCount === 0) {
    return { action: 'noop' };
  }
  return { action: 'send' };
}

/** The message a fork can resend (ADR-4): a root user prompt whose id the agent named
 *  itself (`protocolBound`), so `session/fork` can branch at it. A host-made id would
 *  name nothing the agent knows. */
export function acpCanForkAt(message: Pick<AcpMessage, 'role' | 'subagent' | 'protocolBound' | 'id'>): boolean {
  return message.role === 'user' && !message.subagent && message.protocolBound === true && !!message.id;
}

/** The last turn of the conversation when it ended normally, with the prompt that opened
 *  it, so the reply can be generated again on a fork at that prompt (ADR-4). A turn that
 *  failed, hit a limit or ended for an unknown reason keeps the retry instead. */
export type AcpRegenerateTarget = {
  turnItemId: string;
  messageId: string;
  text: string;
  /** The labels of what the prompt carried; the timeline holds no attachment data. */
  attachments: readonly AcpAttachmentLabel[];
};

/** The regenerate target of a timeline: its last turn end when it is `end_turn`, and the
 *  nearest root user prompt of that turn, when the agent named that prompt itself. */
export function acpRegenerateTarget(timeline: readonly AcpTimelineItem[]): AcpRegenerateTarget | null {
  let turnIndex = -1;
  for (let index = timeline.length - 1; index >= 0; index -= 1) {
    if (timeline[index].kind === 'turn') { turnIndex = index; break; }
  }
  const turn = turnIndex >= 0 ? timeline[turnIndex] : null;
  if (!turn || turn.kind !== 'turn' || turn.reason !== 'end_turn') return null;
  for (let index = turnIndex - 1; index >= 0; index -= 1) {
    const item = timeline[index];
    if (item.kind === 'turn') return null;
    if (item.kind !== 'message' || item.role !== 'user' || item.subagent) continue;
    if (!acpCanForkAt(item)) return null;
    if (!item.text.trim()) return null;
    return { turnItemId: turn.id, messageId: item.id, text: item.text, attachments: item.attachments ?? [] };
  }
  return null;
}

/** What of a sent prompt's attachments a resend can carry again: files by their path, and
 *  the pictures and recordings the host still holds for that message (`held`, in order).
 *  Anything else is named as lost so the person sees it before sending (ADR-4). */
export type ResendAttachmentPlan = {
  /** Paths of the files to attach again. */
  files: string[];
  /** How many of the held pictures to send, in order. */
  images: number;
  /** How many of the held recordings to send, in order. */
  audio: number;
  /** Readable names of what cannot be sent again. */
  lost: string[];
};

export function planResendAttachments(
  labels: readonly AcpAttachmentLabel[] | undefined,
  held: { image: number; audio: number },
  typeLabels: RetryAttachmentTypeLabels = DEFAULT_ATTACHMENT_TYPE_LABELS,
): ResendAttachmentPlan {
  const files: string[] = [];
  const lost: string[] = [];
  let images = 0;
  let audio = 0;
  for (const label of labels ?? []) {
    if (label.type === 'file' && label.name.trim()) files.push(label.name);
    else if (label.type === 'image' && images < held.image) images += 1;
    else if (label.type === 'audio' && audio < held.audio) audio += 1;
    else lost.push(collectRetryAttachmentNames([label], typeLabels)[0]);
  }
  return { files, images, audio, lost };
}
