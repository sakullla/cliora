import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import type { AcpSessionSnapshot } from '../../../types/acp';
import { acpTurnActive } from '../acpSession';
import type { AcpStore } from '../acpStore';
import {
  formatSideChatFirstPrompt,
  planSideChatLaunch,
  type SideChatContextRequest,
  type SideChatLaunchPlan,
} from './sideChatModel';
import styles from './AcpSideChatDrawer.module.css';

export type AcpSideChatDrawerProps = {
  open: boolean;
  parentSnapshot: AcpSessionSnapshot;
  store: AcpStore;
  /** Currently active ephemeral side-chat session id (created on first ask). */
  sideSessionId: string | null;
  context?: SideChatContextRequest | null;
  /** Launches an ephemeral child session (native fork or fresh summary fallback) and returns its session id. */
  onLaunchSideChat: (plan: SideChatLaunchPlan, firstPrompt: string) => Promise<string>;
  /** Sends a follow-up question to an already-running side-chat session. */
  onSendFollowUp: (sideSessionId: string, text: string) => Promise<void>;
  /** Stops a running turn inside the side-chat session. */
  onStopSideChat: (sideSessionId: string) => Promise<void>;
  /** Promotes the ephemeral side-chat into a regular rail session (keeps process alive). */
  onPromoteToSession: (sideSessionId: string) => void;
  /** Closes the drawer and cleans up the ephemeral side-chat subprocess if not promoted. */
  onClose: () => void;
};

/**
 * Lightweight, non-intrusive Side-chat (旁路提问) drawer docked inside an ACP conversation (R12).
 *
 * - Uses native lock-free `session/fork` when `sessionCapabilities.fork` is declared.
 * - Transparently falls back to an independent temporary session seeded with current turn
 *   summary / selected snippet when unsupported.
 * - Ephemeral by default (hidden from rail and cleaned up on close), with 1-click promote.
 */
export function AcpSideChatDrawer({
  open,
  parentSnapshot,
  store,
  sideSessionId,
  context,
  onLaunchSideChat,
  onSendFollowUp,
  onStopSideChat,
  onPromoteToSession,
  onClose,
}: AcpSideChatDrawerProps) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [localPrompts, setLocalPrompts] = useState<string[]>([]);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const plan = useMemo(
    () => planSideChatLaunch(parentSnapshot, context),
    [parentSnapshot, context],
  );

  const subscribe = useCallback(
    (listener: () => void) => (sideSessionId ? store.subscribe(sideSessionId, listener) : () => {}),
    [store, sideSessionId],
  );
  const readSide = useCallback(
    () => (sideSessionId ? store.get(sideSessionId) ?? null : null),
    [store, sideSessionId],
  );
  const sideConversation = useSyncExternalStore(subscribe, readSide);
  const sideSnapshot = sideConversation?.snapshot ?? null;
  const sideBusy = sideSnapshot ? acpTurnActive(sideSnapshot) : false;

  useEffect(() => {
    if (!open) {
      setDraft('');
      setError('');
      setLocalPrompts([]);
      return;
    }
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [open]);

  const sideMessages = useMemo(() => {
    if (!sideSnapshot) return [];
    // In native fork mode, show messages after the parent timeline length so the side-chat
    // focuses on the side conversation rather than repeating the whole parent transcript.
    const raw = sideSnapshot.timeline.filter((item) => item.kind === 'message' && !item.subagent);
    if (plan.usesNativeFork && parentSnapshot.timeline.length > 0) {
      const parentMessageIds = new Set(
        parentSnapshot.timeline.filter((item) => item.kind === 'message').map((item) => item.id),
      );
      const fresh = raw.filter((item) => !parentMessageIds.has(item.id));
      if (fresh.length > 0) return fresh;
    }
    return raw;
  }, [sideSnapshot, plan.usesNativeFork, parentSnapshot.timeline]);

  useEffect(() => {
    const node = listRef.current;
    if (!node) return;
    node.scrollTop = node.scrollHeight;
  }, [sideMessages.length, localPrompts.length, sideBusy]);

  if (!open) return null;

  async function submit() {
    const question = draft.trim();
    if (!question || submitting) return;
    setSubmitting(true);
    setError('');
    setDraft('');
    try {
      if (!sideSessionId) {
        const firstPrompt = formatSideChatFirstPrompt(plan, question);
        setLocalPrompts((prev) => [...prev, question]);
        await onLaunchSideChat(plan, firstPrompt);
      } else {
        await onSendFollowUp(sideSessionId, question);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? t('sessions.sideChatFailed'));
      setError(msg || t('sessions.sideChatFailed'));
      setDraft(question);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <aside
      className={styles.drawer}
      role="complementary"
      aria-label={t('sessions.sideChatTitle')}
      data-acp-side-chat=""
      data-side-chat-mode={plan.mode}
    >
      <header className={styles.header}>
        <div className={styles.headerTitle}>
          <Icon name="chat" size={14} />
          <strong>{t('sessions.sideChatTitle')}</strong>
          <span className={styles.modeBadge} data-mode={plan.mode} data-side-chat-badge="">
            {plan.usesNativeFork ? t('sessions.sideChatModeFork') : t('sessions.sideChatModeFallback')}
          </span>
        </div>
        <div className={styles.headerActions}>
          <button
            type="button"
            className={styles.actionButton}
            data-side-chat-promote=""
            disabled={!sideSessionId}
            title={t('sessions.sideChatPromoteHint')}
            onClick={() => sideSessionId && onPromoteToSession(sideSessionId)}
          >
            <Icon name="plus" size={11} />
            <span>{t('sessions.sideChatPromote')}</span>
          </button>
          <button
            type="button"
            className={styles.closeButton}
            data-side-chat-close=""
            aria-label={t('sessions.sideChatClose')}
            title={t('sessions.sideChatCloseHint')}
            onClick={onClose}
          >
            <Icon name="close" size={13} />
          </button>
        </div>
      </header>

      {!plan.usesNativeFork && (
        <div className={styles.banner} role="status" data-side-chat-fallback-notice="">
          <Icon name="info" size={13} />
          <span>{t('sessions.sideChatFallbackExplain')}</span>
        </div>
      )}

      {plan.snippetPreview && (
        <div className={styles.snippetCard} data-side-chat-snippet="">
          <strong>{plan.snippetLabel ? t('sessions.sideChatContextNamed', { name: plan.snippetLabel }) : t('sessions.sideChatContextLabel')}</strong>
          <span>{plan.snippetPreview}</span>
        </div>
      )}

      <div ref={listRef} className={styles.messages} data-side-chat-messages="">
        {sideMessages.length === 0 && localPrompts.length === 0 && (
          <p className={styles.emptyHint}>
            {plan.usesNativeFork ? t('sessions.sideChatEmptyFork') : t('sessions.sideChatEmptyFallback')}
          </p>
        )}

        {sideMessages.length === 0 && localPrompts.map((prompt, index) => (
          <div key={`local-${index}`} className={styles.bubble} data-role="user">{prompt}</div>
        ))}

        {sideMessages.map((item) => {
          if (item.kind !== 'message') return null;
          return (
            <div key={item.id} className={styles.bubble} data-role={item.role} data-side-chat-message="">
              {item.text}
            </div>
          );
        })}

        {(submitting || sideBusy) && (
          <div className={styles.statusLine} role="status" data-side-chat-running="">
            <Icon name="clock" size={12} />
            <span>{submitting ? t('sessions.sideChatStarting') : t('sessions.sideChatResponding')}</span>
          </div>
        )}
      </div>

      {error && (
        <div className={styles.errorBox} role="alert" data-side-chat-error="">
          {error}
        </div>
      )}

      <div className={styles.composer}>
        <textarea
          ref={inputRef}
          className={styles.textarea}
          data-side-chat-input=""
          rows={2}
          value={draft}
          placeholder={t('sessions.sideChatPlaceholder')}
          aria-label={t('sessions.sideChatPlaceholder')}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              void submit();
            } else if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              onClose();
            }
          }}
        />
        <div className={styles.composerBar}>
          <span className={styles.ephemeralNote}>{t('sessions.sideChatEphemeralHint')}</span>
          {sideBusy && sideSessionId ? (
            <button
              type="button"
              className={styles.stopButton}
              data-side-chat-stop=""
              onClick={() => void onStopSideChat(sideSessionId)}
            >
              <Icon name="close" size={11} />
              <span>{t('sessions.acpStop')}</span>
            </button>
          ) : (
            <button
              type="button"
              className={styles.sendButton}
              data-side-chat-send=""
              disabled={submitting || !draft.trim()}
              onClick={() => void submit()}
            >
              <Icon name="arrowUp" size={12} />
              <span>{t('sessions.sideChatSend')}</span>
            </button>
          )}
        </div>
      </div>
    </aside>
  );
}
