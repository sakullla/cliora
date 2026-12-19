import type { AcpSessionSnapshot } from '../../../types/acp';
import { buildAcpConversationSummary } from './acpSummary.ts';

/**
 * Pure launch-planning model for ACP Side-chat (旁路提问, R12).
 *
 * Capability-gated:
 * - When the live agent declared `sessionCapabilities.fork` and has a `nativeSessionId`,
 *   Side-chat uses lock-free child-process `session/fork` to inherit main-thread context
 *   without touching or polluting the main thread.
 * - Otherwise, Side-chat transparently falls back to an independent ephemeral session
 *   pre-seeded with the current turn summary and/or selected message/tool snippet.
 */

export type SideChatMode = 'fork' | 'fallback';

export type SideChatContextRequest = {
  /** Optional message id when opened from a specific timeline message. */
  messageId?: string | null;
  /** Optional text snippet (message body, code excerpt, or tool summary). */
  snippet?: string | null;
  /** Optional short label for the selected snippet (e.g. tool title). */
  snippetLabel?: string | null;
};

export type SideChatLaunchPlan = {
  mode: SideChatMode;
  usesNativeFork: boolean;
  /** Anchor message id for native `session/fork`, only when protocol-bound. */
  anchorMessageId: string | null;
  /** Pre-seeded context string used in fallback mode; null in native fork mode. */
  fallbackSeed: string | null;
  /** Bounded preview of the selected snippet, if any. */
  snippetPreview: string | null;
  snippetLabel: string | null;
};

const MAX_SNIPPET_CHARS = 2400;
const MAX_PREVIEW_CHARS = 180;

function trimBounded(text: string | null | undefined, max: number): string {
  const cleaned = (text ?? '').trim();
  if (!cleaned) return '';
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

/**
 * Plans how a Side-chat should start for the given parent session snapshot.
 * Never fabricates `session/fork` when `sessionCapabilities.fork` is false.
 */
export function planSideChatLaunch(
  snapshot: Pick<AcpSessionSnapshot, 'agent' | 'nativeSessionId' | 'timeline' | 'directory' | 'info'>,
  context?: SideChatContextRequest | null,
): SideChatLaunchPlan {
  const declaredFork = Boolean(snapshot.agent?.sessionCapabilities?.fork);
  const hasNativeId = Boolean(snapshot.nativeSessionId && snapshot.nativeSessionId.trim());
  const usesNativeFork = declaredFork && hasNativeId;

  let anchorMessageId: string | null = null;
  if (usesNativeFork && context?.messageId) {
    const matched = snapshot.timeline.find(
      (item) => item.kind === 'message' && item.id === context.messageId && item.role === 'user' && item.protocolBound,
    );
    if (matched && matched.kind === 'message') {
      anchorMessageId = matched.id;
    }
  }

  const snippet = trimBounded(context?.snippet, MAX_SNIPPET_CHARS);
  const snippetLabel = trimBounded(context?.snippetLabel, 80) || null;
  const snippetPreview = snippet ? trimBounded(snippet.replace(/\s+/g, ' '), MAX_PREVIEW_CHARS) : null;

  if (usesNativeFork) {
    return {
      mode: 'fork',
      usesNativeFork: true,
      anchorMessageId,
      fallbackSeed: null,
      snippetPreview,
      snippetLabel,
    };
  }

  // Fallback mode: build a self-contained context seed from the current turn summary
  // plus any selected message/tool snippet so the fresh temporary session can answer accurately.
  const parts: string[] = [];
  if (snippet) {
    const heading = snippetLabel ? `Selected context (${snippetLabel}):` : 'Selected context:';
    parts.push(`${heading}\n${snippet}`);
  }
  const summary = buildAcpConversationSummary(snapshot as AcpSessionSnapshot, { maxChars: 2400 });
  if (summary.trim()) {
    parts.push(summary.trim());
  }
  const fallbackSeed = parts.length > 0 ? parts.join('\n\n') : null;

  return {
    mode: 'fallback',
    usesNativeFork: false,
    anchorMessageId: null,
    fallbackSeed,
    snippetPreview,
    snippetLabel,
  };
}

/**
 * Formats the first prompt sent to a newly launched Side-chat session.
 */
export function formatSideChatFirstPrompt(plan: SideChatLaunchPlan, question: string): string {
  const cleanQuestion = question.trim();
  if (!cleanQuestion) return '';
  if (plan.usesNativeFork) {
    if (plan.snippetPreview) {
      const refLabel = plan.snippetLabel ? `[${plan.snippetLabel}] ` : '';
      return `Side-question about ${refLabel}"${plan.snippetPreview}":\n\n${cleanQuestion}`;
    }
    return cleanQuestion;
  }
  if (!plan.fallbackSeed) {
    return cleanQuestion;
  }
  return [
    'This is an ephemeral side-chat question related to an ongoing conversation. Answer concisely without modifying workspace files unless explicitly requested.',
    '',
    '--- Context from main session ---',
    plan.fallbackSeed,
    '--- Question ---',
    cleanQuestion,
  ].join('\n');
}
