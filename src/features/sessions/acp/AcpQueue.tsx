import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { GuideDialog } from '../../../components/GuideDialog';
import { Icon } from '../../../components/Icon';
import { AcpCopyButton } from './AcpCopyButton';
import type { AcpQueueOp } from '../../../types/acp';
import { acpQueueSending, queueCopyText, queuePreview, subscribeAcpSending, type AcpQueueState, type QueuedPrompt } from './acpQueue.ts';
import { useImeGuard } from '../../../lib/useImeGuard';
import styles from './acpComposer.module.css';

/** Whether a send of this session waits for the host, whichever view started it. */
export function useAcpQueueSending(sessionId: string): boolean {
  const subscribe = useCallback((listener: () => void) => subscribeAcpSending(sessionId, listener), [sessionId]);
  const read = useCallback(() => acpQueueSending(sessionId), [sessionId]);
  return useSyncExternalStore(subscribe, read);
}

/** Texts longer than this fold in the ended panel until expanded. */
const FOLD_CHARS = 140;
const FOLD_LINES = 3;

/** The tallest an entry's editor grows before it scrolls. */
const EDITOR_MAX_HEIGHT = 140;

/**
 * One queued prompt edited where it stands: it keeps its place in the order and its
 * attachments, and the queue waits at it (see nextQueueAction) until it is saved or put
 * back. Enter saves, Shift+Enter adds a line, Escape keeps the text it had. Taking it
 * into the input instead (for its attachments, or a longer rewrite) is one more action.
 */
function QueueEditor({ entry, initialText, onChange, onSave, onCancel, onMoveToInput }: {
  entry: QueuedPrompt;
  initialText: string;
  onChange: (text: string) => void;
  onSave: (text: string) => void;
  onCancel: () => void;
  onMoveToInput: (text: string) => void;
}) {
  const { t } = useTranslation();
  const [text, setText] = useState(initialText);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const ime = useImeGuard();
  const savable = text.trim().length > 0 || entry.attachments.length > 0;
  useEffect(() => {
    const node = inputRef.current;
    if (!node) return;
    node.focus({ preventScroll: true });
    node.setSelectionRange(node.value.length, node.value.length);
    node.closest('[data-acp-queue-item]')?.scrollIntoView({ block: 'nearest' });
  }, []);
  // The box grows with its text up to a few lines, then scrolls. Lock the parent's
  // minimum height around the temporary `auto` read so the bottom dock never collapses.
  useLayoutEffect(() => {
    const node = inputRef.current;
    if (!node) return;
    const measure = () => {
      const wrap = node.parentElement;
      const prevWrapHeight = wrap?.getBoundingClientRect().height ?? 0;
      const prevScrollTop = node.scrollTop;
      if (wrap && prevWrapHeight > 0) wrap.style.minHeight = `${prevWrapHeight}px`;
      node.style.height = 'auto';
      const raw = node.scrollHeight + 2;
      const height = Math.min(raw, EDITOR_MAX_HEIGHT);
      node.style.height = `${height}px`;
      if (raw > height && prevScrollTop > 0) node.scrollTop = prevScrollTop;
      if (wrap) wrap.style.minHeight = '';
    };
    // A reopened queue can mount its editor before the dialog calls showModal().
    if (node.clientWidth) {
      measure();
      return;
    }
    const frame = requestAnimationFrame(measure);
    return () => cancelAnimationFrame(frame);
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
      onChange={(event) => {
        setText(event.target.value);
        onChange(event.target.value);
      }}
      onCompositionStart={ime.onCompositionStart}
      onCompositionEnd={ime.onCompositionEnd}
      onBlur={ime.reset}
      onKeyDown={(event) => {
        if (ime.isImeEvent(event)) return;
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
      <button type="button" className={styles.button} data-variant="quiet" data-acp-queue-to-input="" title={t('sessions.acpQueueEditHint')} disabled={!savable} onClick={() => onMoveToInput(text)}>{t('sessions.acpQueueToInput')}</button>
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
export const AcpQueue = memo(function AcpQueue({ queue, hidden = false, hasPendingApproval = false, nativeSteerSupported = false, onChange, onEdit, onSendNow, immediateLabel, onResume, onClearAll }: {
  /** The queue the host holds for this session. */
  queue: AcpQueueState;
  hidden?: boolean;
  /** Whether a permission approval, access prompt, or AskUserQuestion is currently open. */
  hasPendingApproval?: boolean;
  /** Whether the agent explicitly declared native mid-turn steering (`sessionCapabilities.steer`). */
  nativeSteerSupported?: boolean;
  /** One change, sent to the host (which answers with the whole queue). */
  onChange: (op: AcpQueueOp) => void | Promise<void>;
  /** Takes the entry out of the queue into the input. */
  onEdit: (entry: QueuedPrompt, text: string) => void;
  immediateLabel?: string;
  onSendNow?: (entry: QueuedPrompt) => void;
  onResume: () => void;
  /** Clears every queued prompt when two or more wait in line. */
  onClearAll?: () => void;
}) {
  const { t } = useTranslation();
  const listRef = useRef<HTMLDivElement | null>(null);
  const queueRef = useRef<HTMLElement | null>(null);
  const [shortPane, setShortPane] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [dialog, setDialog] = useState(false);
  // A resize or closing the queue sheet must not discard a partially edited prompt.
  const editDraft = useRef<{ id: string; text: string } | null>(null);
  const editor = queue.items.find((entry) => entry.editing);
  const present = queue.items.length > 0;
  const inline = !shortPane && !dialog;
  const showList = dialog || (inline && !collapsed);
  useLayoutEffect(() => {
    const pane = queueRef.current?.closest<HTMLElement>('[data-acp-body]');
    if (!pane || !present || hidden) return;
    const measure = () => {
      if (pane.clientHeight > 0) setShortPane(pane.clientHeight < 420);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(pane);
    return () => observer.disconnect();
  }, [present, hidden]);
  useLayoutEffect(() => {
    if (hidden || !present) setDialog(false);
    if (!present || queue.paused || queue.error) setCollapsed(false);
    if (editDraft.current?.id !== editor?.id) editDraft.current = null;
  }, [present, hidden, queue.paused, queue.error, editor?.id]);
  // The editor closed: the keyboard goes back to that row's edit button.
  const refocus = useRef<string | null>(null);
  // Guard destructive Clear All with a lightweight inline two-click confirmation.
  const [clearRequest, setClearRequest] = useState<string | null>(null);
  const queueIds = JSON.stringify(queue.items.map((item) => item.id));
  const confirmClear = clearRequest === queueIds;
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const draggingIdRef = useRef<string | null>(null);
  const reorderingRef = useRef(false);
  useEffect(() => {
    if (!confirmClear || !showList || hidden) {
      setClearRequest(null);
      return;
    }
    const timer = window.setTimeout(() => setClearRequest(null), 3200);
    return () => window.clearTimeout(timer);
  }, [confirmClear, showList, hidden, queueIds]);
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
    for (const child of node.children) observer?.observe(child);
    node.addEventListener('scroll', measure, { passive: true });
    return () => { observer?.disconnect(); node.removeEventListener('scroll', measure); };
  }, [queue.items.length, queue.paused, queue.error, hasPendingApproval, showList, dialog]);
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
  const steerHint = hasSteerItem
    ? t(effectiveSteerMode === 'native' ? 'sessions.acpQueueSteerHeadNative' : 'sessions.acpQueueSteerHeadInterrupt')
    : '';
  const closeEditor = (entry: QueuedPrompt, text?: string) => {
    refocus.current = entry.id;
    if (text === undefined) void onChange({ op: 'edit', id: null });
    else void onChange({ op: 'update', id: entry.id, text });
  };
  const moveEntryBySteps = async (entryId: string, fromIndex: number, toIndex: number) => {
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || reorderingRef.current) return;
    const delta: -1 | 1 = toIndex > fromIndex ? 1 : -1;
    const steps = Math.abs(toIndex - fromIndex);
    reorderingRef.current = true;
    try {
      for (let step = 0; step < steps; step += 1) {
        await onChange({ op: 'move', id: entryId, delta });
      }
    } finally {
      reorderingRef.current = false;
    }
  };
  const title = t('sessions.acpQueueLabel', { count: queue.items.length });
  const pendingHint = editor ? t('sessions.acpQueueEditing') : queue.paused ? t('sessions.acpQueuePaused')
    : blockedByPending && hasSteerItem ? t('sessions.acpQueueSteerPendingGuard') : steerHint || t('sessions.acpQueueAfterTurn');
  const compactHint = queue.paused ? t('sessions.acpQueuePausedShort')
    : editor ? t('sessions.acpQueueEditing')
    : hasSteerItem ? t(blockedByPending ? 'sessions.acpQueueSteerHeld'
      : effectiveSteerMode === 'native' ? 'sessions.acpQueueShortNative' : 'sessions.acpQueueShortInterrupt')
      : t('sessions.acpQueueAfterTurn');
  function toggleInline() {
    setCollapsed(!collapsed);
    requestAnimationFrame(() => queueRef.current?.querySelector<HTMLButtonElement>('[data-acp-queue-toggle]')?.focus({ preventScroll: true }));
  }
  const content = <>
    <div className={styles.queueHead}>
      {inline && <button type="button" className={styles.queueToggle} data-acp-queue-toggle=""
        title={t('sessions.acpQueueFoldList')} aria-label={t('sessions.acpQueueFoldList')} aria-expanded
        onClick={toggleInline}>
        <Icon name="chevronDown" size={13} />
      </button>}
      {queue.paused ? <span className={styles.queuePaused} role="status" data-acp-queue-paused="" title={t('sessions.acpQueuePaused')}>
        {t('sessions.acpQueuePaused')}
      </span> : <p className={styles.queueHint} data-acp-queue-hint="">
        {steerHint || t('sessions.acpQueueAfterTurn')}
      </p>}
      {queue.items.length > 1 && <span className={styles.queueCount} aria-hidden="true">· {queue.items.length}</span>}
      {queue.paused && <button type="button" className={styles.button} data-variant="quiet" data-acp-queue-resume=""
        aria-label={t('sessions.acpQueueResume')} title={t('sessions.acpQueueResume')} onClick={onResume}>
        <Icon name="play" size={12} /><span>{t('sessions.acpQueueResume')}</span>
      </button>}
      {onClearAll && queue.items.length >= 2 && <button
        type="button"
        className={styles.queueClear}
        data-acp-queue-clear=""
        data-confirming={confirmClear ? '' : undefined}
        title={t('sessions.acpQueueClearAllHint')}
        onBlur={() => setClearRequest(null)}
        onClick={() => {
          if (!confirmClear) {
            setClearRequest(queueIds);
            return;
          }
          setClearRequest(null);
          onClearAll();
        }}
      >
        {confirmClear ? t('sessions.acpQueueClearAllConfirm', { count: queue.items.length }) : t('sessions.acpQueueClearAll')}
      </button>}
    </div>
    <div ref={listRef} className={styles.queueScroll} data-overflow={overflow}>
      {queue.paused && queue.error && <div className={styles.queueError} data-acp-queue-error="" role="alert">
        {queue.error.length > FOLD_CHARS || queue.error.includes('\n')
          ? <details>
            <summary>
              <Icon name="chevronRight" size={11} />
              <span>{t('sessions.acpQueueFailed', { reason: queuePreview(queue.error) })}</span>
            </summary>
            <p>{queue.error}</p>
          </details>
          : t('sessions.acpQueueFailed', { reason: queue.error })}
      </div>}
      {blockedByPending && hasSteerItem && <div className={styles.queueGuard} role="status" data-acp-queue-pending-guard="">
        <Icon name="alert" size={12} />
        <span>{t('sessions.acpQueueSteerPendingGuard')}</span>
      </div>}
      {queue.paused && steerHint && <p className={styles.queueHint} data-acp-queue-hint="">{steerHint}</p>}
      <ol className={styles.queueList}>
        {queue.items.map((entry, index) => {
          const preview = queuePreview(entry.text) || t('sessions.acpQueueNoText');
          const isSteer = entry.intent === 'steer' || Boolean(entry.immediate);
          if (entry.editing) {
            return <li key={entry.id} className={styles.queueItem} data-acp-queue-item="" data-entry-id={entry.id} data-editing="">
              <Icon name="pencil" size={12} className={styles.queueGlyph} />
              <QueueEditor
                entry={entry}
                initialText={editDraft.current?.id === entry.id ? editDraft.current.text : entry.text}
                onChange={(text) => { editDraft.current = { id: entry.id, text }; }}
                onSave={(text) => closeEditor(entry, text)}
                onCancel={() => closeEditor(entry)}
                onMoveToInput={(text) => { setDialog(false); onEdit(entry, text); }}
              />
            </li>;
          }
          const canReorder = queue.items.length > 1;
          return <li
            key={entry.id}
            className={styles.queueItem}
            data-acp-queue-item=""
            data-entry-id={entry.id}
            data-immediate={isSteer || undefined}
            data-acp-queue-intent={isSteer ? 'steer' : 'queue'}
            data-dragging={draggingId === entry.id || undefined}
            data-drag-over={(dragOverId === entry.id && draggingId != null && draggingId !== entry.id) || undefined}
            draggable={canReorder}
            onDragStart={(event) => {
              if (!canReorder) return;
              draggingIdRef.current = entry.id;
              setDraggingId(entry.id);
              event.dataTransfer.effectAllowed = 'move';
              event.dataTransfer.setData('text/plain', entry.id);
            }}
            onDragOver={(event) => {
              const activeDrag = draggingIdRef.current || draggingId;
              if (!canReorder || !activeDrag || activeDrag === entry.id) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = 'move';
              if (dragOverId !== entry.id) setDragOverId(entry.id);
            }}
            onDragLeave={() => {
              if (dragOverId === entry.id) setDragOverId(null);
            }}
            onDrop={(event) => {
              event.preventDefault();
              const sourceId = draggingIdRef.current || draggingId || event.dataTransfer.getData('text/plain');
              draggingIdRef.current = null;
              setDraggingId(null);
              setDragOverId(null);
              if (!sourceId || sourceId === entry.id) return;
              const fromIndex = queue.items.findIndex((item) => item.id === sourceId);
              if (fromIndex < 0) return;
              void moveEntryBySteps(sourceId, fromIndex, index);
            }}
            onDragEnd={() => {
              draggingIdRef.current = null;
              setDraggingId(null);
              setDragOverId(null);
            }}
          >
            {isSteer
              ? <Icon name="arrowUp" size={12} className={styles.queueGlyph} />
              : canReorder && <span className={styles.queueOrdinal} aria-hidden="true">{index + 1}</span>}
            <span className={styles.queueText} data-acp-queue-text="" title={entry.text} onDoubleClick={() => void onChange({ op: 'edit', id: entry.id })}>{preview}</span>
            {entry.attachments.length > 0 && <span className={styles.queueMeta}>{t('sessions.acpQueueAttachments', { count: entry.attachments.length })}</span>}
            {isSteer && <span className={styles.queueMeta} data-acp-steer-badge={effectiveSteerMode}>
              {blockedByPending
                ? t('sessions.acpQueueSteerHeld')
                : effectiveSteerMode === 'native'
                  ? t('sessions.acpQueueSteerNative')
                  : t('sessions.acpQueueNext')}
            </span>}
            <span className={styles.queueActions}>
              {canReorder && <>
                <button
                  type="button"
                  className={styles.trayRemove}
                  data-acp-queue-move-up=""
                  disabled={index === 0}
                  aria-label={t('sessions.acpQueueMoveUp', { text: preview })}
                  title={t('sessions.acpQueueMoveUpHint')}
                  onClick={() => void onChange({ op: 'move', id: entry.id, delta: -1 })}
                >
                  <Icon name="chevronDown" size={11} className={styles.queueMoveUpIcon} />
                </button>
                <button
                  type="button"
                  className={styles.trayRemove}
                  data-acp-queue-move-down=""
                  disabled={index === queue.items.length - 1}
                  aria-label={t('sessions.acpQueueMoveDown', { text: preview })}
                  title={t('sessions.acpQueueMoveDownHint')}
                  onClick={() => void onChange({ op: 'move', id: entry.id, delta: 1 })}
                >
                  <Icon name="chevronDown" size={11} />
                </button>
              </>}
              <button type="button" className={styles.trayRemove} data-acp-queue-edit="" aria-label={t('sessions.acpQueueEdit', { text: preview })} title={t('sessions.acpQueueEditInPlace')} onClick={() => void onChange({ op: 'edit', id: entry.id })}>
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
                onClick={() => { setDialog(false); onSendNow(entry); }}
              >
                <Icon name="arrowUp" size={11} />
              </button>}
              <button type="button" className={styles.trayRemove} data-acp-queue-delete="" data-tone="danger" aria-label={t('sessions.acpQueueDelete', { text: preview })} title={t('sessions.acpQueueDeleteHint')} onClick={() => void onChange({ op: 'remove', id: entry.id })}>
                <Icon name="trash" size={11} />
              </button>
            </span>
          </li>;
        })}
      </ol>
    </div>
  </>;
  return <section
    ref={queueRef}
    className={styles.queue}
    aria-label={title}
    data-acp-queue=""
    data-collapsed={!inline || collapsed || undefined}
    data-paused={queue.paused || undefined}
    data-steer-mode={hasSteerItem ? effectiveSteerMode : undefined}
    data-pending-guard={blockedByPending ? 'true' : undefined}
  >
    {inline && showList ? content : <button type="button" data-acp-queue-toggle=""
      className={styles.queueSummary} aria-haspopup={shortPane ? 'dialog' : undefined} aria-expanded={dialog}
      title={queue.error || pendingHint} onClick={() => shortPane ? setDialog(true) : toggleInline()}>
      <Icon name={queue.error ? 'alert' : editor ? 'pencil' : 'list'} size={13} />
      <strong>{title}</strong>
      <span>{compactHint}</span>
      <Icon name={shortPane ? 'arrowUpRight' : 'chevronUp'} size={13} />
    </button>}
    {dialog && <GuideDialog open title={title} onClose={() => setDialog(false)}>
      <div className={styles.queueSheet} data-acp-queue-sheet="">{content}</div>
    </GuideDialog>}
  </section>;
});

function UnsentMessage({ text, copyLabel, attachments = 0 }: { text: string; copyLabel: string; attachments?: number }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const canFold = text.length > FOLD_CHARS || text.split('\n', FOLD_LINES + 1).length > FOLD_LINES;
  return <div className={styles.unsentRow} data-folded={(canFold && !expanded) || undefined}>
    <p className={styles.unsentText}>{text || t('sessions.acpQueueNoText')}</p>
    <div className={styles.unsentMeta}>
      {attachments > 0 && <span className={styles.queueMeta}>{t('sessions.acpQueueAttachments', { count: attachments })}</span>}
      {canFold && <button
        type="button"
        className={styles.button}
        data-variant="quiet"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >{t(expanded ? 'sessions.acpQueueCollapse' : 'sessions.acpQueueExpand')}</button>}
      <AcpCopyButton text={text} label={copyLabel} />
    </div>
  </div>;
}

function UnsentSection({ title, preview, copyText, copyLabel, children }: {
  title: string;
  preview: string;
  copyText: string;
  copyLabel: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return <>
    <div className={styles.unsentHead}>
      <button type="button" className={styles.unsentToggle} aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name={open ? 'chevronDown' : 'chevronRight'} size={12} />
        <span className={styles.unsentTitle}>{title}</span>
        {!open && <span className={styles.unsentPreview}>{preview}</span>}
      </button>
      <AcpCopyButton text={copyText} label={copyLabel} />
    </div>
    {open && children}
  </>;
}

/** Draft and queue stay separate. Copy all covers the queued messages only,
 *  in their original order, and never sends them to the next conversation. */
export function AcpUnsentMessages({ queue, draft }: { queue: AcpQueueState; draft: string }) {
  const { t } = useTranslation();
  const title = t('sessions.acpQueueUnsent', { count: queue.items.length });
  return <>
    {draft.trim() && <section className={styles.unsent} data-acp-ended-draft="" aria-label={t('sessions.acpEndedDraftLabel')}>
      <UnsentSection
        title={t('sessions.acpEndedDraftLabel')}
        preview={queuePreview(draft)}
        copyText={draft}
        copyLabel={t('sessions.acpEndedDraftCopy')}
      >
        <p className={styles.unsentText}>{draft}</p>
      </UnsentSection>
    </section>}
    {queue.items.length > 0 && <section className={styles.unsent} aria-label={title} data-acp-unsent="" aria-description={t('sessions.acpQueueUnsentHint')}>
      <UnsentSection
        title={title}
        preview={queuePreview(queue.items[0].text) || t('sessions.acpQueueNoText')}
        copyText={queueCopyText(queue.items)}
        copyLabel={t('sessions.acpQueueCopyAll')}
      >
        <ol className={styles.queueList}>
          {queue.items.map((entry) => <li key={entry.id} data-acp-unsent-item="">
            <UnsentMessage text={entry.text} attachments={entry.attachments.length} copyLabel={t('sessions.acpQueueCopy')} />
          </li>)}
        </ol>
      </UnsentSection>
    </section>}
  </>;
}
