import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { ToolIcon } from '../../components/ToolIcon';
import { Button, IconButton } from '../../components/ui';
import { modLabel } from '../../lib/shortcut';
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
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [busyId, setBusyId] = useState<string | null>(null);
  const [inlineError, setInlineError] = useState<{ id: string; message: string } | null>(null);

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
      const panelWidth = Math.min(360, vw - 16);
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
    panelRef.current?.focus({ preventScroll: true });
  }, [open]);

  useEffect(() => {
    if (!open || items.length > 0) return;
    const active = document.activeElement;
    if (!active || active === document.body || !active.isConnected) {
      panelRef.current?.focus({ preventScroll: true });
    }
  }, [open, items.length]);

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

  function toggleExpanded(id: string) {
    setExpandedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function inlineAllowed(item: GlobalInboxItem): { approve: boolean; deny: boolean } {
    const req = item.request;
    if (!onRespondInline || item.section !== 'blocking' || !req || !req.id || req.redline) {
      return { approve: false, deny: false };
    }
    if (req.actionKind === 'access') return { approve: true, deny: true };
    if (req.actionKind === 'permission') {
      return {
        approve: Boolean(req.allowOptionId),
        deny: Boolean(req.rejectOptionId),
      };
    }
    return { approve: false, deny: false };
  }

  async function handleInlineDecision(item: GlobalInboxItem, decision: 'approve' | 'deny') {
    if (!onRespondInline || busyId) return;
    setBusyId(item.id);
    setInlineError(null);
    try {
      await onRespondInline(item, decision);
      // Advance focus smoothly to the next actionable item in the popover without leaving the current session.
      requestAnimationFrame(() => {
        const nextBtn = panelRef.current?.querySelector<HTMLButtonElement>(
          '[data-inbox-inline-approve]:not(:disabled), [data-inbox-item] button',
        );
        if (nextBtn) nextBtn.focus({ preventScroll: true });
        else panelRef.current?.focus({ preventScroll: true });
      });
    } catch (err) {
      const message = err && typeof err === 'object' && 'message' in err
        ? String((err as { message?: unknown }).message ?? '')
        : String(err ?? '');
      setInlineError({ id: item.id, message: message || t('sessions.inboxInlineFailed') });
    } finally {
      setBusyId(null);
    }
  }

  function redlineHint(item: GlobalInboxItem): string {
    const reason = item.request?.redlineReason;
    if (reason === 'prompt_secret_redline') return t('sessions.inboxJumpOnlySecret');
    if (reason === 'question') return t('sessions.inboxJumpOnlyQuestion');
    if (reason === 'elicitation') return t('sessions.inboxJumpOnlyElicitation');
    if (reason === 'auth') return t('sessions.inboxJumpOnlyAuth');
    if (reason === 'ambiguous_options') return t('sessions.inboxJumpOnlyComplex');
    return '';
  }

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
                  {list.map((item) => {
                    const eligible = inlineAllowed(item);
                    const hasInline = eligible.approve || eligible.deny;
                    const expanded = expandedIds.has(item.id);
                    const summary = item.request?.summary;
                    const jumpOnlyNote = section === 'blocking' && item.request && !hasInline ? redlineHint(item) : '';
                    const isBusy = busyId === item.id;
                    return (
                    <li key={item.id} className={styles.row} data-inbox-item={item.sessionId} data-section={section}
                      data-inbox-request={item.request?.id} data-inbox-kind={item.request?.kind}
                      data-inbox-action-kind={item.request?.actionKind}
                      data-inbox-redline={item.request?.redline ? 'true' : undefined}>
                      <div className={styles.rowMain}>
                        <button
                          type="button"
                          className={styles.rowBtn}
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
                              <span className={styles.rowDetail} data-section={section}>{item.detail}</span>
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
                      {(hasInline || jumpOnlyNote) && (
                        <div className={styles.inlineArea}>
                          {summary && expanded && (
                            <pre className={styles.inlineSummary} data-inbox-summary="">{summary}</pre>
                          )}
                          <div className={styles.inlineControls}>
                            {summary && (
                              <button
                                type="button"
                                className={styles.summaryToggle}
                                data-inbox-toggle-summary=""
                                aria-expanded={expanded}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  toggleExpanded(item.id);
                                }}
                              >
                                <Icon name={expanded ? 'chevronUp' : 'chevronDown'} size={11} />
                                <span>{t(expanded ? 'sessions.inboxHideSummary' : 'sessions.inboxShowSummary')}</span>
                              </button>
                            )}
                            {hasInline ? (
                              <div className={styles.inlineButtons}>
                                {eligible.deny && (
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    disabled={isBusy}
                                    data-inbox-inline-deny=""
                                    onClick={(event) => {
                                      event.stopPropagation();
                                      void handleInlineDecision(item, 'deny');
                                    }}
                                  >
                                    {t('sessions.inboxInlineDeny')}
                                  </Button>
                                )}
                                {eligible.approve && (
                                  <Button
                                    size="sm"
                                    variant="secondary"
                                    disabled={isBusy}
                                    loading={isBusy}
                                    data-inbox-inline-approve=""
                                    onClick={(event) => {
                                      event.stopPropagation();
                                      void handleInlineDecision(item, 'approve');
                                    }}
                                  >
                                    {t('sessions.inboxInlineApprove')}
                                  </Button>
                                )}
                              </div>
                            ) : (
                              <span className={styles.redlineNote} data-inbox-jump-only="">
                                <Icon name={item.request?.redlineReason === 'prompt_secret_redline' ? 'lock' : 'arrowUpRight'} size={11} />
                                <span>{jumpOnlyNote}</span>
                              </span>
                            )}
                          </div>
                          {inlineError?.id === item.id && (
                            <p className={styles.inlineError} role="alert">{inlineError.message}</p>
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
