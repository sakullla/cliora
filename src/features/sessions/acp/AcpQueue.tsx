import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { AcpCopyButton } from './AcpCopyButton';
import type { AcpQueueOp } from '../../../types/acp';
import { acpQueueSending, queueCopyText, queuePreview, subscribeAcpSending, type AcpQueueState, type QueuedPrompt } from './acpQueue.ts';
import styles from './acpComposer.module.css';

/** Whether a send of this session waits for the host, whichever view started it. */
export function useAcpQueueSending(sessionId: string): boolean {
  const subscribe = useCallback((listener: () => void) => subscribeAcpSending(sessionId, listener), [sessionId]);
  const read = useCallback(() => acpQueueSending(sessionId), [sessionId]);
  return useSyncExternalStore(subscribe, read);
}

/** Texts longer than this fold in the ended panel until expanded. */
const FOLD_CHARS = 280;
const FOLD_LINES = 6;

/** The tallest an entry's editor grows before it scrolls. */
const EDITOR_MAX_HEIGHT = 140;

/**
 * One queued prompt edited where it stands: it keeps its place in the order and its
 * attachments, and the queue waits at it (see nextQueueAction) until it is saved or put
 * back. Enter saves, Shift+Enter adds a line, Escape keeps the text it had. Taking it
 * into the input instead (for its attachments, or a longer rewrite) is one more action.
 */
function QueueEditor({ entry, onSave, onCancel, onMoveToInput }: {
  entry: QueuedPrompt;
  onSave: (text: string) => void;
  onCancel: () => void;
  onMoveToInput: () => void;
}) {
  const { t } = useTranslation();
  const [text, setText] = useState(entry.text);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const composing = useRef(false);
  const savable = text.trim().length > 0 || entry.attachments.length > 0;
  useEffect(() => {
    const node = inputRef.current;
    if (!node) return;
    node.focus({ preventScroll: true });
    node.setSelectionRange(node.value.length, node.value.length);
    node.closest('[data-acp-queue-item]')?.scrollIntoView({ block: 'nearest' });
  }, []);
  // The box grows with its text up to a few lines, then scrolls.
  useLayoutEffect(() => {
    const node = inputRef.current;
    if (!node) return;
    node.style.height = 'auto';
    node.style.height = `${Math.min(node.scrollHeight, EDITOR_MAX_HEIGHT)}px`;
  }, [text]);
  function save() {
    if (savable) onSave(text.trim());
  }
  return <div className={styles.queueEditor} data-acp-queue-editor="">
    <textarea
      ref={inputRef}
      className={styles.queueEditorInput}
      rows={1}
      value={text}
      aria-label={t('sessions.acpQueueEditLabel')}
      onChange={(event) => setText(event.target.value)}
      onCompositionStart={() => { composing.current = true; }}
      onCompositionEnd={() => { composing.current = false; }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || composing.current || event.keyCode === 229) return;
        if (event.key === 'Enter' && !event.shiftKey && !event.altKey) {
          event.preventDefault();
          save();
        } else if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          onCancel();
        }
      }}
    />
    <div className={styles.queueEditorBar}>
      {entry.attachments.length > 0 && <span className={styles.queueMeta}>{t('sessions.acpQueueAttachments', { count: entry.attachments.length })}</span>}
      <span className={styles.queueEditorHint} aria-hidden="true">{t('sessions.acpQueueEditKeys')}</span>
      <button type="button" className={styles.button} data-variant="quiet" data-acp-queue-to-input="" title={t('sessions.acpQueueEditHint')} onClick={onMoveToInput}>{t('sessions.acpQueueToInput')}</button>
      <button type="button" className={styles.button} data-variant="quiet" data-acp-queue-cancel="" onClick={onCancel}>{t('sessions.acpQueueEditCancel')}</button>
      <button type="button" className={styles.button} data-variant="primary" data-acp-queue-save="" disabled={!savable} onClick={save}>{t('sessions.acpQueueEditSave')}</button>
    </div>
  </div>;
}

/**
 * The prompts waiting for the running turn to end, above the input card: one row each
 * with its preview and attachment count; each can be edited in place (or taken back into
 * the input), sent now (which stops the running turn first), or deleted. The head of
 * the list is what the queue sends next, after this turn ends, and the heading says so.
 * A paused queue says why a send failed and waits for "continue sending".
 */
export function AcpQueue({ queue, hasPendingApproval = false, nativeSteerSupported = false, onChange, onEdit, onSendNow, immediateLabel, onResume, onClearAll }: {
  /** The queue the host holds for this session. */
  queue: AcpQueueState;
  /** Whether a permission approval, access prompt, or AskUserQuestion is currently open. */
  hasPendingApproval?: boolean;
  /** Whether the agent explicitly declared native mid-turn steering (`sessionCapabilities.steer`). */
  nativeSteerSupported?: boolean;
  /** One change, sent to the host (which answers with the whole queue). */
  onChange: (op: AcpQueueOp) => void;
  /** Takes the entry out of the queue into the input. */
  onEdit: (entry: QueuedPrompt) => void;
  immediateLabel?: string;
  onSendNow?: (entry: QueuedPrompt) => void;
  onResume: () => void;
  /** Clears every queued prompt when two or more wait in line. */
  onClearAll?: () => void;
}) {
  const { t } = useTranslation();
  const listRef = useRef<HTMLOListElement | null>(null);
  // The editor closed: the keyboard goes back to that row's edit button.
  const refocus = useRef<string | null>(null);
  // Which edge of a bounded list still has rows beyond it, so the edge that can be reached
  // says so instead of cutting a row in half with nothing to explain it.
  const [overflow, setOverflow] = useState<'none' | 'more' | 'start' | 'both'>('none');
  useEffect(() => {
    const node = listRef.current;
    if (!node) return undefined;
    const measure = () => {
      const more = node.scrollHeight - node.clientHeight > 1;
      if (!more) { setOverflow('none'); return; }
      const atEnd = node.scrollTop + node.clientHeight >= node.scrollHeight - 1;
      const atStart = node.scrollTop <= 1;
      setOverflow(atEnd ? 'start' : atStart ? 'more' : 'both');
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(node);
    node.addEventListener('scroll', measure, { passive: true });
    return () => { observer?.disconnect(); node.removeEventListener('scroll', measure); };
  }, [queue.items.length]);
  useEffect(() => {
    const id = refocus.current;
    if (!id || queue.items.some((item) => item.editing)) return;
    refocus.current = null;
    listRef.current?.querySelector<HTMLButtonElement>(`[data-entry-id="${CSS.escape(id)}"] [data-acp-queue-edit]`)?.focus();
  }, [queue]);
  if (!queue.items.length) return null;
  const steerHead = queue.items.find((item) => item.intent === 'steer' || item.immediate);
  const effectiveSteerMode = steerHead?.steerMode ?? (nativeSteerSupported ? 'native' : 'interruptFallback');
  const blockedByPending = Boolean(steerHead?.blockedByPending || hasPendingApproval);
  const hasSteerItem = Boolean(steerHead);
  const closeEditor = (entry: QueuedPrompt, text?: string) => {
    refocus.current = entry.id;
    if (text === undefined) onChange({ op: 'edit', id: null });
    else onChange({ op: 'update', id: entry.id, text });
  };
  return <section
    className={styles.queue}
    aria-label={t('sessions.acpQueueLabel', { count: queue.items.length })}
    data-acp-queue=""
    data-paused={queue.paused || undefined}
    data-steer-mode={effectiveSteerMode}
    data-pending-guard={blockedByPending ? 'true' : undefined}
  >
    {blockedByPending && hasSteerItem && <div className={styles.queuePaused} role="status" data-acp-queue-pending-guard="">
      <Icon name="alert" size={12} />
      <span className={styles.queuePausedText}>{t('sessions.acpQueueSteerPendingGuard')}</span>
    </div>}
    {queue.paused && <div className={styles.queuePaused} role="status" data-acp-queue-paused="">
      <Icon name="info" size={12} />
      <span className={styles.queuePausedText}>
        {t('sessions.acpQueuePaused')}
        {queue.error && <span className={styles.queueError} data-acp-queue-error="">{t('sessions.acpQueueFailed', { reason: queue.error })}</span>}
      </span>
      <button type="button" className={styles.button} data-variant="quiet" data-acp-queue-resume="" onClick={onResume}>
        <Icon name="play" size={12} />{t('sessions.acpQueueResume')}
      </button>
    </div>}
    <div className={styles.queueHead}>
      <p className={styles.queueHint} data-acp-queue-hint="">
        {hasSteerItem
          ? t(effectiveSteerMode === 'native' ? 'sessions.acpQueueSteerHeadNative' : 'sessions.acpQueueSteerHeadInterrupt')
          : t('sessions.acpQueueAfterTurn')}
      </p>
      <span className={styles.queueCount} aria-hidden="true">{queue.items.length}</span>
      {onClearAll && queue.items.length >= 2 && <button
        type="button"
        className={styles.queueClear}
        data-acp-queue-clear=""
        title={t('sessions.acpQueueClearAllHint')}
        onClick={onClearAll}
      >
        {t('sessions.acpQueueClearAll')}
      </button>}
    </div>
    <ol ref={listRef} className={styles.queueList} data-overflow={overflow}>
      {queue.items.map((entry, index) => {
        const preview = queuePreview(entry.text) || t('sessions.acpQueueNoText');
        const isSteer = entry.intent === 'steer' || Boolean(entry.immediate);
        if (entry.editing) {
          return <li key={entry.id} className={styles.queueItem} data-acp-queue-item="" data-entry-id={entry.id} data-editing="">
            <Icon name="pencil" size={12} className={styles.queueGlyph} />
            <QueueEditor
              entry={entry}
              onSave={(text) => closeEditor(entry, text)}
              onCancel={() => closeEditor(entry)}
              onMoveToInput={() => onEdit(entry)}
            />
          </li>;
        }
        return <li key={entry.id} className={styles.queueItem} data-acp-queue-item="" data-entry-id={entry.id} data-immediate={isSteer || undefined} data-acp-queue-intent={isSteer ? 'steer' : 'queue'}>
          {isSteer
            ? <Icon name="arrowUp" size={12} className={styles.queueGlyph} />
            : <span className={styles.queueOrdinal} aria-hidden="true">{index + 1}</span>}
          <span className={styles.queueText} title={entry.text} onDoubleClick={() => onChange({ op: 'edit', id: entry.id })}>{preview}</span>
          {entry.attachments.length > 0 && <span className={styles.queueMeta}>{t('sessions.acpQueueAttachments', { count: entry.attachments.length })}</span>}
          {isSteer && <span className={styles.queueMeta} data-acp-steer-badge={effectiveSteerMode}>
            {blockedByPending
              ? t('sessions.acpQueueSteerHeld')
              : effectiveSteerMode === 'native'
                ? t('sessions.acpQueueSteerNative')
                : t('sessions.acpQueueNext')}
          </span>}
          <span className={styles.queueActions}>
            <button type="button" className={styles.trayRemove} data-acp-queue-edit="" aria-label={t('sessions.acpQueueEdit', { text: preview })} title={t('sessions.acpQueueEditInPlace')} onClick={() => onChange({ op: 'edit', id: entry.id })}>
              <Icon name="pencil" size={11} />
            </button>
            {!isSteer && onSendNow && <button
              type="button"
              className={styles.trayRemove}
              data-acp-queue-now=""
              data-acp-queue-steer=""
              data-tone="accent"
              aria-label={immediateLabel ? immediateLabel + ' · ' + preview : t('sessions.acpQueueSendNow', { text: preview })}
              title={immediateLabel ?? (blockedByPending
                ? t('sessions.acpSteerPendingGuardHint')
                : effectiveSteerMode === 'native'
                  ? t('sessions.acpQueueSteerNativeHint')
                  : t('sessions.acpQueueSendNowHint'))}
              onClick={() => onSendNow(entry)}
            >
              <Icon name="arrowUp" size={11} />
            </button>}
            <button type="button" className={styles.trayRemove} data-acp-queue-delete="" data-tone="danger" aria-label={t('sessions.acpQueueDelete', { text: preview })} title={t('sessions.acpQueueDeleteHint')} onClick={() => onChange({ op: 'remove', id: entry.id })}>
              <Icon name="trash" size={11} />
            </button>
          </span>
        </li>;
      })}
    </ol>
  </section>;
}

function folds(text: string): boolean {
  return text.length > FOLD_CHARS || text.split('\n').length > FOLD_LINES;
}

/**
 * What was still queued when the conversation ended: nothing is dropped and nothing
 * is sent. Each prompt reads in full (a long one folds until expanded) and can be
 * copied, alone or all together separated by blank lines.
 */
export function AcpUnsentQueue({ queue }: { queue: AcpQueueState }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  if (!queue.items.length) return null;
  const title = t('sessions.acpQueueUnsent', { count: queue.items.length });
  return <section className={styles.unsent} aria-label={title} data-acp-unsent="">
    <div className={styles.unsentHead}>
      <strong className={styles.unsentTitle}>{title}</strong>
      <span className={styles.unsentHint}>{t('sessions.acpQueueUnsentHint')}</span>
      <AcpCopyButton className={styles.unsentCopyAll} text={queueCopyText(queue.items)} label={t('sessions.acpQueueCopyAll')} />
    </div>
    <ol className={styles.queueList}>
      {queue.items.map((entry) => {
        const folded = folds(entry.text) && !expanded.has(entry.id);
        return <li key={entry.id} className={styles.unsentItem} data-acp-unsent-item="" data-folded={folded || undefined}>
          <div className={styles.unsentRow}>
            <p className={styles.unsentText}>{entry.text || t('sessions.acpQueueNoText')}</p>
            <div className={styles.unsentMeta}>
              {entry.attachments.length > 0 && <span className={styles.queueMeta}>{t('sessions.acpQueueAttachments', { count: entry.attachments.length })}</span>}
              {folds(entry.text) && <button type="button" className={styles.button} data-variant="quiet" aria-expanded={!folded} onClick={() => setExpanded((current) => {
                const next = new Set(current);
                if (next.has(entry.id)) next.delete(entry.id); else next.add(entry.id);
                return next;
              })}>{folded ? t('sessions.acpQueueExpand') : t('sessions.acpQueueCollapse')}</button>}
              <AcpCopyButton text={entry.text} label={t('sessions.acpQueueCopy')} />
            </div>
          </div>
        </li>;
      })}
    </ol>
  </section>;
}
