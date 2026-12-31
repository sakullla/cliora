import type { AcpAttachmentLabel, AcpMessage, AcpSessionSnapshot, AcpTimelineItem } from '../../../types/acp';
import { displayPath, previewText, visibleControls, visibleMessageText } from './acpView.ts';
import { extractChangedFiles } from './changedFilesModel.ts';
import { contextExcerpt, redactContextText, safeTruncatePreservingSecrets } from '../../../lib/contextText.ts';
export { safeTruncatePreservingSecrets } from '../../../lib/contextText.ts';

/** Upper bound for a generated session continuation summary prompt (ADR-6). */
export const ACP_SUMMARY_MAX_CHARS = 8_000;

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
  /** Omit timeline files when the latest worktree list is supplied separately. */
  includeChangedFiles?: boolean;
  /** Role prompts and knowledge drafts should not instruct the reader to take action. */
  handoff?: boolean;
};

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
  return lastIndex >= 0 ? items.slice(0, lastIndex + 1) : [];
}

type TurnBucket = {
  number: number;
  turnId: string;
  user?: AcpMessage;
  agents: AcpMessage[];
  stop?: string;
};

/** Retain references to the goal and recent turns only. Large old message
 * bodies should never need formatting or copying to produce a short handoff. */
function summaryData(items: readonly AcpTimelineItem[], options: AcpSummaryOptions) {
  const turns: TurnBucket[] = [];
  let firstUser: AcpMessage | undefined;
  let current: TurnBucket | undefined;
  let count = 0;
  for (const item of items) {
    if (item.kind === 'turn') {
      if (current?.turnId === item.turnId && item.reason !== 'end_turn') current.stop = item.reason;
      continue;
    }
    if (item.kind !== 'message' || item.subagent || (item.role !== 'user' && item.role !== 'agent')) continue;
    if (!firstUser && !item.text && !item.attachments?.length) continue;
    if (!current || item.role === 'user' || (item.turnId && current.turnId !== item.turnId)) {
      current = { turnId: item.turnId, number: ++count, agents: [] };
      turns.push(current);
      if (turns.length > MAX_RECENT_TURNS) turns.shift();
    }
    if (item.role === 'user') {
      firstUser ??= item;
      current.user = item;
    } else {
      // Intermediate progress notes must not displace the last answer.
      current.agents.push(item);
      if (current.agents.length > 3) current.agents.splice(1, 1);
    }
  }
  return { firstUser, turns, count, files: options.includeChangedFiles === false ? [] : extractChangedFiles(items) };
}

function cleanText(value: string) {
  return visibleControls(redactContextText(value)).trim();
}

function messageBody(item: AcpMessage): string {
  const body = cleanText(visibleMessageText(item));
  const labels = item.attachments?.slice(0, 5).map((label) => cleanText(label.name || label.type));
  return [item.truncated ? body + '…' : body, labels?.length ? '[' + labels.join(', ') + ']' : ''].filter(Boolean).join('\n');
}

function buildSummaryBody(
  snapshot: Pick<AcpSessionSnapshot, 'directory' | 'info'>,
  data: ReturnType<typeof summaryData>,
  options: AcpSummaryOptions,
  mode: 'continuation' | 'branch' | 'handoff',
  limit: number,
): string {
  const { firstUser, turns, count, files } = data;
  const zh = (options.locale ?? 'en').toLowerCase().startsWith('zh');
  const compact = limit < 700;
  const parts: string[] = [];
  if (!compact && mode !== 'handoff') {
    parts.push(mode === 'branch'
      ? (zh ? '以下是分支提问前的上下文摘要。' : 'Context before the branch point.')
      : (zh ? '以下是上一轮会话的上下文摘要。' : 'Summary of the previous conversation.'));
  }

  if (!compact) {
    const meta = [
      [zh ? '工作目录' : 'Working directory', snapshot.directory],
      [zh ? 'Git 分支' : 'Git branch', options.branch],
      [zh ? '会话标题' : 'Session title', snapshot.info?.title ? previewText(cleanText(snapshot.info.title)) : ''],
      [zh ? '原助手' : 'Previous agent', options.toolName],
    ];
    let room = Math.min(700, Math.floor(limit * 0.14));
    for (const [label, value] of meta) {
      if (!value?.trim()) continue;
      const line = '- ' + label + ': ' + cleanText(value);
      if (line.length + 1 > room) continue;
      parts.push(line);
      room -= line.length + 1;
    }
  }
  if (firstUser) {
    parts.push((zh ? '## 初始目标\n' : '## Initial Goal\n')
      + contextExcerpt(messageBody(firstUser), Math.min(MAX_GOAL_CHARS, Math.floor(limit * 0.2))));
  }

  const tail: string[] = [];
  if (files.length) {
    const lines: string[] = [];
    let room = Math.floor(limit * (turns.length ? 0.22 : 0.65));
    for (const file of files) {
      const path = cleanText(displayPath(snapshot.directory, file.path)).replace(/[\r\n]/g, ' ');
      const stat = file.isBinary ? 'binary'
        : file.added || file.removed ? '+' + file.added + '/-' + file.removed : file.change;
      const line = '- ' + path + (compact ? '' : ' (' + file.change + (file.change === stat ? '' : ', ' + stat) + ')');
      if (line.length + 1 > room) continue;
      lines.push(line);
      room -= line.length + 1;
      if (lines.length >= MAX_CHANGED_FILES) break;
    }
    const omitted = files.length - lines.length;
    if (omitted) lines.push(zh ? '…另有 ' + omitted + ' 个文件' : '…' + omitted + ' more files');
    tail.push((zh ? '## 涉及变更的文件\n' : '## Changed Files\n') + lines.join('\n'));
  }
  if (!compact && mode === 'continuation') {
    tail.push(zh ? '请结合以上进度继续处理下一步需求。' : 'Continue from the progress above.');
  }

  const recent: string[] = [];
  const heading = compact ? '' : zh ? '## 近期对话进展' : '## Recent Turns & Outcomes';
  // Reserve space for the complete file list preview and the conclusion first,
  // then fill backwards, returning the selected turns in chronological order.
  let room = limit - [...parts, heading, ...tail].join('\n\n').length - 6;
  for (let index = turns.length - 1; index >= 0; index--) {
    const turn = turns[index];
    const title = compact ? '' : '### ' + (zh ? '第 ' + turn.number + ' 轮' : 'Turn ' + turn.number);
    const stop = turn.stop ? (zh ? '结束状态: ' : 'Turn status: ') + turn.stop : '';
    const budget = room - title.length - stop.length - 27;
    if (budget < 36 && recent.length) break;
    const question = turn.user && turn.user !== firstUser ? messageBody(turn.user) : '';
    const answer = turn.agents.map(messageBody).filter(Boolean).join('\n');
    const user = contextExcerpt(question, Math.max(0, Math.min(MAX_TURN_USER_CHARS, Math.floor(budget * (answer ? 0.4 : 1)))));
    const agent = contextExcerpt(answer, Math.max(0, Math.min(MAX_TURN_AGENT_CHARS, budget - user.length)));
    const block = [
      title, user && (zh ? '用户: ' : 'User: ') + user, agent && (zh ? '助手: ' : 'Assistant: ') + agent, stop,
    ].filter(Boolean).join('\n');
    if (!block || (recent.length && block === title)) continue;
    recent.unshift(block);
    room -= block.length + 2;
  }
  if (recent.length) {
    if (heading) parts.push(heading);
    if (count > recent.length && room > 42) {
      const n = count - recent.length;
      parts.push(zh ? '（省略较早的 ' + n + ' 轮对话）' : '(' + n + ' earlier turns omitted)');
    }
    parts.push(...recent);
  } else if (!turns.length && mode === 'continuation') {
    parts.push(zh ? '（原会话暂无已记录的对话消息。）' : '(No recorded messages in the previous session.)');
  }
  return safeTruncatePreservingSecrets([...parts, ...tail].join('\n\n').trim(), limit);
}

function summaryLimit(maxChars?: number) {
  return Number.isFinite(maxChars)
    ? Math.max(200, Math.min(ACP_SUMMARY_MAX_CHARS, Math.floor(maxChars!)))
    : ACP_SUMMARY_MAX_CHARS;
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
  const sliced = sliceUpTo(snapshot.timeline ?? [], options.upToTurnId);
  return buildSummaryBody(snapshot, summaryData(sliced, options), options,
    options.handoff ? 'handoff' : 'continuation', summaryLimit(options.maxChars));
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
  const maxChars = summaryLimit(options.maxChars);
  const targetMessage = items[targetIndex] as AcpMessage;
  const messageText = cleanText(visibleMessageText(targetMessage));
  const prior = summaryData(items.slice(0, targetIndex), options);
  const hasPriorContext = prior.turns.length > 0 || prior.files.length > 0;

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

  if (!messageText) {
    const boundedSummary = buildSummaryBody(snapshot, prior, options, 'branch', maxChars);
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
    ? buildSummaryBody(snapshot, prior, options, 'branch', summaryBudget)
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
