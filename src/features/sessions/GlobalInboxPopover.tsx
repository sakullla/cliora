import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { ToolIcon } from '../../components/ToolIcon';
import { Button, IconButton } from '../../components/ui';
import { isEditableTarget, isMac, modAria, modLabel } from '../../lib/shortcut';
import { formatFailure } from '../../lib/feedback';
import { AcpRequestContent } from './acp/AcpRequestContent';
import { createDecisionGate, inboxKey, inlineActions, jumpReason, requestKindLabel, sameInboxApproval } from './inboxDecision';
import styles from './GlobalInboxPopover.module.css';
import type { AcpInboxRequest } from './acpStore';

export type InboxSectionKind = 'blocking' | 'failed' | 'review' | 'done';

export type GlobalInboxItem = {
  id: string;
  sessionId: string;
  toolId: string;
  toolName: string;
  title: string;
  place: string;
  branch?: string | null;
  waitingElapsed?: string | null;
  targetId: string;
  hostLabel: string;
  section: InboxSectionKind;
  detail: string;
  isAcp: boolean;
  isCurrentHost: boolean;
  request?: AcpInboxRequest;
};

type TriggerProps = {
  open: boolean;
  items: readonly GlobalInboxItem[];
  onToggle: (anchor: HTMLButtonElement) => void;
  compact?: boolean;
};

type PanelProps = {
  open: boolean;
  anchorEl: HTMLElement | null;
  items: readonly GlobalInboxItem[];
  onClose: () => void;
  onSelectItem: (item: GlobalInboxItem) => void;
  onRespondInline?: (item: GlobalInboxItem, decision: 'approve' | 'deny') => Promise<void>;
  onMarkDoneRead: (sessionId: string) => void;
  onMarkAllDoneRead: () => void;
};

type Props = {
  open: boolean;
  items: readonly GlobalInboxItem[];
  onToggle: () => void;
  onClose: () => void;
  onSelectItem: (item: GlobalInboxItem) => void;
  onRespondInline?: (item: GlobalInboxItem, decision: 'approve' | 'deny') => Promise<void>;
  onMarkDoneRead: (sessionId: string) => void;
  onMarkAllDoneRead: () => void;
  compact?: boolean;
};

type Decision = 'approve' | 'deny';

const SECTION_ORDER: InboxSectionKind[] = ['blocking', 'failed', 'review', 'done'];

function findVisibleInboxTrigger(preferred: HTMLElement | null): HTMLElement | null {
  if (preferred && preferred.isConnected) {
    const rect = preferred.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) return preferred;
  }
  const triggers = document.querySelectorAll<HTMLElement>('[data-inbox-trigger]');
  for (const el of triggers) {
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) return el;
  }
  return null;
}

export function GlobalInboxTrigger({
  open,
  items,
  onToggle,
  compact = false,
}: TriggerProps) {
  const { t } = useTranslation();
  const urgentCount = useMemo(
    () => items.filter((item) => item.section === 'blocking' || item.section === 'failed').length,
    [items],
  );
  const totalCount = items.length;
  const triggerAria = t('sessions.inboxTriggerLabel', { count: totalCount });

  return (
    <span className={styles.wrap}>
      <button
        type="button"
        className={styles.trigger}
        data-inbox-trigger=""
        data-empty={totalCount === 0 || undefined}
        data-urgent={urgentCount > 0 || undefined}
        data-has-items={totalCount > 0 || undefined}
        data-compact={compact || undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={triggerAria}
        title={`${triggerAria} (${modLabel}+Shift+I)`}
        onClick={(event) => onToggle(event.currentTarget)}
      >
        <Icon name="bell" size={14} />
        {!compact && <span className={styles.triggerText}>{t('sessions.inboxTitle')}</span>}
        {totalCount > 0 && (
          <span className={styles.badge} data-inbox-count={totalCount} data-urgent={urgentCount > 0 || undefined}>
            {totalCount}
          </span>
        )}
      </button>
    </span>
  );
}

export function GlobalInboxPanel({
  open,
  anchorEl,
  items,
  onClose,
  onSelectItem,
  onRespondInline,
  onMarkDoneRead,
  onMarkAllDoneRead,
}: PanelProps) {
  const { t } = useTranslation();
  const panelRef = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<{ top: number; left: number; maxHeight: number } | null>(null);
  const [answering, setAnswering] = useState<{ id: string; decision: Decision } | null>(null);
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const baseId = useId();
  const busy = useRef(false);
  const [gate] = useState(() => createDecisionGate(isMac));
  /** The row the keyboard is on, with the request as it was when the row got the focus. */
  const current = useRef<{ index: number; item: GlobalInboxItem } | null>(null);
  /** The request under a button when it was pressed: a click answers that one, or none. */
  const pressed = useRef<GlobalInboxItem | null>(null);

  const grouped = useMemo(() => {
    const map: Record<InboxSectionKind, GlobalInboxItem[]> = {
      blocking: [],
      failed: [],
      review: [],
      done: [],
    };
    for (const item of items) {
      map[item.section].push(item);
    }
    return map;
  }, [items]);

  const totalCount = items.length;

  useLayoutEffect(() => {
    if (!open) {
      setBox(null);
      return;
    }
    const updatePosition = () => {
      const anchor = findVisibleInboxTrigger(anchorEl);
      const rect = anchor?.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const panelWidth = Math.min(420, vw - 16);
      const margin = 8;
      if (!rect) {
        setBox({ top: 48, left: Math.max(margin, vw - panelWidth - margin), maxHeight: Math.max(200, vh - 64) });
        return;
      }
      const left = Math.max(margin, Math.min(rect.right - panelWidth, vw - panelWidth - margin));
      const top = Math.min(rect.bottom + 6, Math.max(margin, vh - 220));
      const maxHeight = Math.max(180, vh - top - 12);
      setBox({ top, left, maxHeight });
    };
    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [open, anchorEl, items.length]);

  useEffect(() => {
    if (!open) return;
    gate.reset();
    current.current = null;
    pressed.current = null;
    setErrors({});
    panelRef.current?.focus({ preventScroll: true });
    const onKeyUp = (event: KeyboardEvent) => gate.release(event.key);
    document.addEventListener('keyup', onKeyUp, true);
    return () => document.removeEventListener('keyup', onKeyUp, true);
  }, [open, gate]);

  useEffect(() => {
    if (!open) return;
    // A row that was settled elsewhere takes the focus with it. The panel keeps the keyboard, but
    // no other row becomes the current one: a key on its way down must not answer that one.
    const active = document.activeElement;
    if (!active || active === document.body || !active.isConnected) {
      panelRef.current?.focus({ preventScroll: true });
    }
  }, [open, items]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target) return;
      if (panelRef.current?.contains(target) || target.closest('[data-inbox-trigger], [data-inbox-opener]')) return;
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
      findVisibleInboxTrigger(anchorEl)?.focus();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, anchorEl, onClose]);

  const sectionLabel = (kind: InboxSectionKind) => {
    switch (kind) {
      case 'blocking': return t('sessions.inboxSectionBlocking');
      case 'failed': return t('sessions.inboxSectionFailed');
      case 'review': return t('sessions.inboxSectionReview');
      case 'done': return t('sessions.inboxSectionDone');
    }
  };

  const openButtons = () => [...panelRef.current?.querySelectorAll<HTMLButtonElement>('[data-inbox-open]') ?? []];
  const fail = (id: string, message: string) => setErrors((prior) => ({ ...prior, [id]: message }));

  async function decide(item: GlobalInboxItem, decision: Decision) {
    if (!onRespondInline || busy.current) return;
    busy.current = true;
    const index = grouped.blocking.findIndex((entry) => entry.id === item.id);
    setAnswering({ id: item.id, decision });
    setErrors(({ [item.id]: _, ...rest }) => rest);
    try {
      await onRespondInline(item, decision);
      requestAnimationFrame(() => {
        const panel = panelRef.current;
        const active = document.activeElement;
        // The user may have gone on to another row, or left, while the answer was on its way.
        const row = active?.closest<HTMLElement>('[data-inbox-row]')?.dataset.inboxRow;
        if (!panel || (active !== document.body && active !== panel && row !== item.id)) return;
        // Focus the next row, never an action that could approve on a second Enter.
        const rows = panel.querySelectorAll<HTMLButtonElement>('[data-section="blocking"] [data-inbox-open]');
        const next = rows[index] ?? rows[0] ?? panel.querySelector<HTMLButtonElement>('[data-inbox-open]');
        (next ?? panel).focus({ preventScroll: true });
        next?.closest('li')?.scrollIntoView({ block: 'nearest' });
      });
    } catch (err) {
      fail(item.id, formatFailure(err, t('sessions.inboxInlineFailed'), ''));
      requestAnimationFrame(() => {
        // The button was disabled meanwhile and lost the focus: stay on the request to try again.
        const panel = panelRef.current;
        if (!panel || (document.activeElement !== document.body && document.activeElement !== panel)) return;
        panel.querySelector<HTMLElement>(`[data-inbox-row="${CSS.escape(item.id)}"] [data-inbox-open]`)?.focus({ preventScroll: true });
      });
    } finally {
      busy.current = false;
      setAnswering(null);
    }
  }

  function decideByKey(target: HTMLElement, decision: Decision) {
    const rowId = target.closest<HTMLElement>('[data-inbox-row]')?.dataset.inboxRow;
    // On another button the key would do something else than the button says.
    if (!rowId || !target.closest('[data-inbox-open], [data-request-toggle]') || busy.current) return;
    const item = items.find((entry) => entry.id === rowId);
    if (!item || item.section !== 'blocking') return;
    const eligible = inlineActions(onRespondInline ? item.request : undefined);
    if (!eligible[decision]) {
      const reason = jumpReason(item.request);
      const masked = decision === 'approve' && !reason && item.request?.preview?.masked;
      fail(item.id, masked ? t('sessions.inboxMaskedApproval', { count: masked }) : t(reason ?? 'sessions.inboxInlineBlocked'));
      return;
    }
    const seen = current.current?.item;
    if (seen?.id !== item.id || !seen.request || !sameInboxApproval(seen.request, item.request!)) {
      current.current = { index: current.current?.index ?? 0, item };
      fail(item.id, t('sessions.inboxContentChanged'));
      return;
    }
    void decide(item, decision);
  }

  function onPanelKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement;
    if (isEditableTarget(target)) return;
    const { key, ctrlKey, metaKey, altKey, shiftKey, repeat, nativeEvent } = event;
    const action = inboxKey({ key, ctrlKey, metaKey, altKey, shiftKey, isComposing: nativeEvent.isComposing, keyCode: nativeEvent.keyCode }, isMac);
    // A held Enter must not press the button that the focus has moved to.
    if (key === 'Enter' && (repeat || gate.locked) && action !== 'approve') { event.preventDefault(); event.stopPropagation(); return; }
    if (action === 'open') gate.press(repeat);
    if (!action || action === 'open') return;
    if (action === 'approve' || action === 'deny') {
      event.preventDefault();
      event.stopPropagation();
      if (gate.press(repeat)) decideByKey(target, action);
      return;
    }
    // An opened long value scrolls with the same keys.
    if (target.closest('pre')) return;
    event.preventDefault();
    event.stopPropagation();
    const buttons = openButtons();
    if (!buttons.length) return;
    const row = target.closest('[data-inbox-row]');
    const at = row ? buttons.findIndex((button) => row.contains(button)) : -1;
    const last = buttons.length - 1;
    // Without a current row the keys go on from where the last one stood.
    const kept = current.current?.index ?? (action === 'next' ? 0 : last);
    const next = buttons[Math.max(0, Math.min(last, at < 0 ? (action === 'next' ? kept : current.current ? kept - 1 : last) : at + (action === 'next' ? 1 : -1)))];
    next.focus({ preventScroll: true });
    next.closest('li')?.scrollIntoView({ block: 'nearest' });
  }

  /** Buttons that answer: what counts is the request that was shown when the button went down. */
  const answerProps = (item: GlobalInboxItem, decision: Decision) => ({
    disabled: !!answering,
    loading: answering?.id === item.id && answering.decision === decision,
    onPointerDown: () => { pressed.current = item; },
    onKeyDown: () => { pressed.current = item; },
    onClick: () => {
      const shown = pressed.current?.id === item.id ? pressed.current : item;
      pressed.current = null;
      void decide(shown, decision);
    },
  });

  if (!open) return null;

  return createPortal(
    <div
      ref={panelRef}
      tabIndex={-1}
      className={styles.popover}
      role="dialog"
      aria-label={t('sessions.inboxTitle')}
      data-global-inbox=""
      data-workbench-popover="open"
      onKeyDown={onPanelKeyDown}
      style={box ? { top: box.top, left: box.left, maxHeight: box.maxHeight } : { top: 48, right: 12 }}
    >
      <header className={styles.head}>
        <div className={styles.headTitle}>
          <Icon name="bell" size={14} />
          <strong>{t('sessions.inboxTitle')}</strong>
          {totalCount > 0 && <span className={styles.headCount}>{totalCount}</span>}
        </div>
        <div className={styles.headActions}>
          {(grouped.done.length > 0 || grouped.failed.length > 0) && (
            <Button
              size="sm"
              variant="ghost"
              className={styles.markAllBtn}
              data-inbox-mark-all=""
              onClick={onMarkAllDoneRead}
            >
              {t('sessions.inboxMarkAllRead')}
            </Button>
          )}
          <IconButton
            size="sm"
            aria-label={t('common.dialog.close')}
            icon={<Icon name="close" size={13} />}
            onClick={onClose}
          />
        </div>
      </header>

      <div className={styles.body}>
        {grouped.blocking.length > 0 && <div className={styles.counts} data-inbox-counts="">
          <span>{t('sessions.inboxSessions', { count: new Set(grouped.blocking.map(item => item.sessionId)).size })}</span>
          <span>{t('sessions.inboxRequests', { count: grouped.blocking.filter(item => item.request).length })}</span>
          <span>{t('sessions.inboxUnread', { count: grouped.done.length + grouped.failed.length })}</span>
        </div>}
        {totalCount === 0 ? (
          <div className={styles.empty} data-inbox-empty="">
            <Icon name="check" size={18} />
            <strong>{t('sessions.inboxEmptyTitle')}</strong>
            <p>{t('sessions.inboxEmptyDetail')}</p>
          </div>
        ) : (
          SECTION_ORDER.map((section) => {
            const list = grouped[section];
            if (!list.length) return null;
            return (
              <section key={section} className={styles.section} data-inbox-section={section}>
                <header className={styles.sectionHead}>
                  <span className={styles.sectionDot} data-section={section} aria-hidden="true" />
                  <h3>{sectionLabel(section)}</h3>
                  <em>{list.length}</em>
                </header>
                <ul className={styles.list}>
                  {list.map((item, index) => {
                    const eligible = inlineActions(section === 'blocking' && onRespondInline ? item.request : undefined);
                    const hasInline = eligible.approve || eligible.deny;
                    const jumpOnlyNote = section === 'blocking' && !hasInline ? jumpReason(item.request) : null;
                    // A key that may not decide points at the reason that is already there.
                    const refused = !!jumpOnlyNote && errors[item.id] === t(jumpOnlyNote);
                    const contentId = `${baseId}${section}-${index}`;
                    return (
                    <li key={item.id} className={styles.row} data-inbox-row={item.id}
                      onFocus={(event) => { current.current = { index: openButtons().findIndex((button) => event.currentTarget.contains(button)), item }; }}
                      data-inbox-item={item.sessionId} data-section={section}
                      data-inbox-request={item.request?.id} data-inbox-kind={item.request?.kind}
                      data-inbox-action-kind={item.request?.actionKind}
                      data-inbox-redline={item.request?.redline ? 'true' : undefined}>
                      <div className={styles.rowMain}>
                        <button
                          type="button"
                          className={styles.rowBtn} data-inbox-open=""
                          aria-describedby={item.request?.preview ? contentId : undefined}
                          aria-keyshortcuts={[eligible.approve && `${modAria}+Enter`, eligible.deny && `${modAria}+Backspace`].filter(Boolean).join(' ') || undefined}
                          title={`${item.title} · ${item.hostLabel}${item.branch ? ` · ${item.branch}` : ''}\n${t('sessions.inboxJumpHint')}`}
                          onClick={() => {
                            onSelectItem(item);
                            onClose();
                          }}
                        >
                          <span className={styles.rowIcon} aria-hidden="true">
                            <ToolIcon toolId={item.toolId} size={16} />
                          </span>
                          <span className={styles.rowCopy}>
                            <span className={styles.rowTop}>
                              <strong className={styles.rowTitle}>{item.title}</strong>
                              {item.waitingElapsed && (
                                <span className={styles.rowElapsed} data-inbox-elapsed="">
                                  {item.waitingElapsed}
                                </span>
                              )}
                              <span
                                className={styles.hostTag}
                                data-remote={item.targetId !== 'local' || undefined}
                              >
                                {item.targetId !== 'local' && <Icon name="server" size={10} />}
                                <span>{item.hostLabel}</span>
                              </span>
                            </span>
                            <span className={styles.rowSub}>
                              <span className={styles.rowDetail} data-section={section}>{item.request ? t(requestKindLabel(item.request)) : item.detail}</span>
                              {item.branch && (
                                <span className={styles.rowBranch} data-inbox-branch="" title={item.branch}>
                                  <Icon name="branch" size={10} />
                                  <span>{item.branch}</span>
                                </span>
                              )}
                              {item.place && <span className={styles.rowPlace}>{item.place}</span>}
                            </span>
                          </span>
                        </button>
                        {(section === 'done' || section === 'failed') && (
                          <IconButton
                            size="sm"
                            className={styles.markReadBtn}
                            data-inbox-mark-read={item.sessionId}
                            aria-label={t('sessions.inboxMarkRead')}
                            title={t('sessions.inboxMarkRead')}
                            icon={<Icon name="check" size={12} />}
                            onClick={(event) => {
                              event.stopPropagation();
                              onMarkDoneRead(item.sessionId);
                            }}
                          />
                        )}
                      </div>
                      {(hasInline || jumpOnlyNote || item.request?.preview || errors[item.id]) && (
                        <div className={styles.inlineArea}>
                          <AcpRequestContent request={item.request} id={contentId} />
                          {hasInline ? (
                            <div className={styles.inlineButtons}>
                              {eligible.deny && <Button size="sm" variant="ghost" data-inbox-inline-deny="" {...answerProps(item, 'deny')}>
                                {t('sessions.inboxInlineDeny')}
                              </Button>}
                              {eligible.approve && <Button size="sm" variant="secondary" data-inbox-inline-approve="" {...answerProps(item, 'approve')}>
                                {t('sessions.inboxInlineApprove')}
                              </Button>}
                            </div>
                          ) : jumpOnlyNote && (
                            <span className={styles.redlineNote} data-inbox-jump-only="" data-inbox-error={refused || undefined} role={refused ? 'alert' : undefined}>
                              <Icon name={item.request?.redlineReason === 'prompt_secret_redline' ? 'lock' : 'arrowUpRight'} size={11} />
                              <span>{t(jumpOnlyNote)}</span>
                            </span>
                          )}
                          {errors[item.id] && !refused && (
                            <p className={styles.inlineError} role="alert" data-inbox-error="">{errors[item.id]}</p>
                          )}
                        </div>
                      )}
                    </li>
                  );})}
                </ul>
              </section>
            );
          })
        )}
      </div>
      {totalCount > 0 && <footer className={styles.keys} data-inbox-keys="">
        <span><kbd>↑</kbd><kbd>↓</kbd> {t('sessions.inboxKeysMove')}</span>
        {grouped.blocking.length > 0 && <>
          <span><kbd>{modLabel}</kbd><kbd>Enter</kbd> {t('sessions.inboxInlineApprove')}</span>
          <span><kbd>{modLabel}</kbd><kbd>{isMac ? 'Delete' : 'Backspace'}</kbd> {t('sessions.inboxInlineDeny')}</span>
        </>}
        <span><kbd>Enter</kbd> {t('sessions.inboxKeysOpen')}</span>
      </footer>}
    </div>,
    document.body,
  );
}

export function GlobalInboxPopover({
  open,
  items,
  onToggle,
  onClose,
  onSelectItem,
  onRespondInline,
  onMarkDoneRead,
  onMarkAllDoneRead,
  compact = false,
}: Props) {
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null);
  return (
    <>
      <GlobalInboxTrigger
        open={open}
        items={items}
        compact={compact}
        onToggle={(el) => {
          setAnchorEl(el);
          onToggle();
        }}
      />
      <GlobalInboxPanel
        open={open}
        anchorEl={anchorEl}
        items={items}
        onClose={onClose}
        onSelectItem={onSelectItem}
        onRespondInline={onRespondInline}
        onMarkDoneRead={onMarkDoneRead}
        onMarkAllDoneRead={onMarkAllDoneRead}
      />
    </>
  );
}
