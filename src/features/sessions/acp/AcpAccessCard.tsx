import { useRef, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon, type IconName } from '../../../components/Icon';
import type { AcpAccess } from '../../../types/acp';
import { AcpDiff } from './AcpDiff';
import { AcpMoreMenu } from './AcpMoreMenu';
import { viewContextNode } from './AcpPermissionCard';
import { accessCut, accessEnvironment } from '../requestPreview';
import { splitMatchRuns } from './acpSearch';
import { accessAutomatic, accessDecisionKey, accessKindKey, accessTitleKey, displayPath, visibleControls } from './acpView';
import composerStyles from './acpComposer.module.css';
import styles from './acp.module.css';

export type AccessAnswer = 'once' | 'session' | 'deny';

function decisionIcon(access: AcpAccess): IconName {
  if (accessAutomatic(access)) return 'shield';
  switch (access.decision) {
    case 'denied': return 'ban';
    case 'withdrawn': return 'close';
    case 'inside': return 'pencil';
    default: return 'check';
  }
}

/** The tone of a write's decision badge: a write inside the session directory is
 *  ordinary; one outside it stays visible, and an unasked YOLO write most of all. */
function decisionTone(access: AcpAccess): 'neutral' | 'warning' | 'danger' {
  switch (access.decision) {
    case 'inside': return 'neutral';
    case 'allowed_once':
    case 'allowed_session':
    case 'granted': return 'warning';
    default: return 'danger';
  }
}

function renderRuns(text: string, query: string, caseSensitive: boolean) {
  const safe = visibleControls(text);
  if (!query.trim()) return safe;
  return splitMatchRuns(safe, query, caseSensitive).map((run, index) => run.hit
    ? <mark key={index} className={styles.findMark}>{run.text}</mark>
    : run.text);
}

/**
 * One file or command access the host served for the agent. While it waits it is
 * Cliora's own approval card: the operation, the full path or command, and
 * "allow once", "allow for this session" or "deny", answered once. A card the
 * user's own drop raised offers only "allow once" and "deny": the user's picture
 * never widens what the agent may read. Afterwards it is the record of that
 * decision, automatic approvals included; a write keeps the diff of what it
 * changed and says the agent wrote it through Cliora.
 */
export function AcpAccessCard({
  access,
  toolName,
  answerable,
  busy,
  onAnswer,
  directory,
  onOpenPath,
  docked = false,
  dockedReceipt = false,
  onFocusDock,
  onViewContext,
  searchQuery = '',
  searchCase = false,
  findActive = false,
  located = false,
}: {
  access: AcpAccess;
  toolName: string;
  answerable: boolean;
  busy: boolean;
  onAnswer: (accessId: string, decision: AccessAnswer) => void | Promise<void>;
  directory?: string;
  onOpenPath?: (target: string) => Promise<void>;
  /** Compact layout inside AcpActionDock (omits outer card chrome; Esc minimizes dock instead of denying). */
  docked?: boolean;
  /** Lightweight status receipt inside the timeline while AcpActionDock owns this live approval. */
  dockedReceipt?: boolean;
  /** Focuses/expands the Action Dock on this request when the user clicks the timeline receipt. */
  onFocusDock?: () => void;
  /** Shows the step that asks, behind the dock. */
  onViewContext?: () => void;
  searchQuery?: string;
  searchCase?: boolean;
  findActive?: boolean;
  located?: boolean;
}) {
  const { t } = useTranslation();
  const actionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const kind = t(accessKindKey(access.accessKind));
  const pending = access.decision === 'pending';
  const cut = accessCut(access);
  const environment = pending ? accessEnvironment(access.environment) : null;
  const environmentFacts = environment && <><dt>{t('sessions.inboxField_env')}</dt><dd><code data-acp-access-environment="">{environment.text}</code></dd></>;
  const maskedNote = !!environment?.masked && <p className={styles.truncatedNote} data-acp-access-masked="">{t('sessions.inboxMasked', { count: environment.masked })}</p>;

  if (pending && answerable && access.requestId && dockedReceipt && !docked) {
    // The dock says what is asked (its title); the timeline only keeps the place, so
    // the title is not repeated here (D5).
    const shownPath = searchQuery.trim() ? access.path : displayPath(directory, access.path);
    return <div
      className={styles.dockReceipt}
      data-item-id={access.id}
      data-request-id={access.requestId}
      data-acp-dock-receipt={access.requestId}
      data-card="access-receipt"
      data-access-kind={access.accessKind}
      data-decision={access.decision}
      data-subagent={access.subagent ?? undefined}
      data-find-hit={findActive ? 'active' : undefined}
      data-located={located || undefined}
    >
      <Icon name="shield" size={12} className={styles.dockReceiptIcon} />
      <span className={styles.dockReceiptTitle} data-acp-access-receipt-waiting="">{t('sessions.acpAccessReceiptWaiting')}</span>
      <span className={styles.dockReceiptPath} title={access.path} dir="ltr">{renderRuns(shownPath, searchQuery, searchCase)}</span>
      {onFocusDock && <button
        type="button"
        className={styles.dockReceiptAction}
        data-acp-receipt-focus=""
        aria-label={t('sessions.acpAccessReceiptViewHint', { kind })}
        onClick={onFocusDock}
      >
        {t('sessions.acpAccessReceiptView')}
      </button>}
    </div>;
  }

  if (pending && answerable && access.requestId) {
    const requestId = access.requestId;
    const byUser = access.userPath != null;
    const answers = byUser ? 2 : 3;
    const actionCount = docked && onViewContext ? answers + 1 : answers;

    function handleActionKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>, index: number) {
      if (busy || actionCount < 2 || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        event.preventDefault();
        actionRefs.current[(index + 1) % actionCount]?.focus();
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        event.preventDefault();
        actionRefs.current[(index - 1 + actionCount) % actionCount]?.focus();
      }
    }

    function handleCardKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
      if (busy || event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      const target = event.target as HTMLElement | null;
      if (target && target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')) return;
      if (event.key === 'Escape') {
        if (docked) return;
        event.preventDefault();
        event.stopPropagation();
        void onAnswer(requestId, 'deny');
        return;
      }
      if (event.key === '1') {
        event.preventDefault();
        actionRefs.current[0]?.focus();
        void onAnswer(requestId, 'once');
        return;
      }
      if (docked && !byUser && event.key === '2') {
        // Lasting session grant: digit only focuses it; Enter is still the deliberate answer.
        event.preventDefault();
        actionRefs.current[1]?.focus();
        return;
      }
      if (docked && ((byUser && event.key === '2') || (!byUser && event.key === '3'))) {
        event.preventDefault();
        actionRefs.current[byUser ? 1 : 2]?.focus();
        void onAnswer(requestId, 'deny');
      }
    }

    if (docked) {
      return <section
        className={composerStyles.askDockedForm}
        role="group"
        aria-label={t(accessTitleKey(access.accessKind))}
        data-item-id={access.id}
        data-request-id={requestId}
        data-card="access"
        data-docked="true"
        data-access-kind={access.accessKind}
        data-decision={access.decision}
        data-subagent={access.subagent ?? undefined}
        data-by-user={byUser || undefined}
        aria-busy={busy || undefined}
        onKeyDown={handleCardKeyDown}
      >
        <p className={composerStyles.askPromptMessage}>{t(accessTitleKey(access.accessKind))}</p>
        <dl className={styles.accessFacts}>
          <dt>{t('sessions.acpAccessPath')}</dt><dd><code>{renderRuns(access.path, searchQuery, searchCase)}</code></dd>
          {access.detail && <><dt>{t('sessions.acpAccessCommand')}</dt><dd><code>{renderRuns(access.detail, searchQuery, searchCase)}</code></dd></>}
          {environmentFacts}
        </dl>
        {maskedNote}
        {cut && <p className={styles.truncatedNote} data-acp-access-incomplete="">{t('sessions.inboxIncomplete')}</p>}
        <p className={styles.note}>{byUser ? t('sessions.acpAccessUserHint', { tool: toolName }) : t('sessions.acpAccessOutsideHint')}</p>
        <div className={composerStyles.askFooter}>
          <div className={composerStyles.askActions}>
            <button
              ref={(node) => { actionRefs.current[0] = node; }}
              type="button"
              className={styles.action}
              data-variant="primary"
              data-shortcut={1}
              aria-keyshortcuts="1"
              disabled={busy}
              onClick={() => void onAnswer(requestId, 'once')}
              onKeyDown={(event) => handleActionKeyDown(event, 0)}
            >{t('sessions.acpAccessOnce')}<kbd className={styles.actionKbd} aria-hidden="true">1</kbd></button>
            {!byUser && <button
              ref={(node) => { actionRefs.current[1] = node; }}
              type="button"
              className={styles.action}
              data-variant="secondary"
              data-shortcut={2}
              aria-keyshortcuts="2"
              disabled={busy}
              onClick={() => void onAnswer(requestId, 'session')}
              onKeyDown={(event) => handleActionKeyDown(event, 1)}
            >{t('sessions.acpAccessSession', { kind })}<kbd className={styles.actionKbd} aria-hidden="true">2</kbd></button>}
            <button
              ref={(node) => { actionRefs.current[byUser ? 1 : 2] = node; }}
              type="button"
              className={styles.action}
              data-variant="quiet"
              data-shortcut={byUser ? 2 : 3}
              aria-keyshortcuts={byUser ? '2' : '3'}
              disabled={busy}
              onClick={() => void onAnswer(requestId, 'deny')}
              onKeyDown={(event) => handleActionKeyDown(event, byUser ? 1 : 2)}
            >{t('sessions.acpAccessDeny')}<kbd className={styles.actionKbd} aria-hidden="true">{byUser ? 2 : 3}</kbd></button>
            {onViewContext && <AcpMoreMenu
              label={t('sessions.acpPermissionMore')}
              disabled={busy}
              triggerAttrs={{ 'data-permission-more': '' }}
              buttonRef={(node) => { actionRefs.current[answers] = node; }}
              onTriggerKeyDown={(event) => handleActionKeyDown(event, answers)}
              nodes={() => [viewContextNode(t, onViewContext)]}
            />}
          </div>
        </div>
      </section>;
    }

    return <section
      className={styles.card}
      role="group"
      aria-label={t(accessTitleKey(access.accessKind))}
      data-item-id={access.id}
      data-request-id={requestId}
      data-card="access"
      data-access-kind={access.accessKind}
      data-decision={access.decision}
      data-subagent={access.subagent ?? undefined}
      data-by-user={byUser || undefined}
      data-find-hit={findActive ? 'active' : undefined}
      data-located={located || undefined}
      onKeyDown={handleCardKeyDown}
    >
      <div className={styles.cardHead}>
        <strong className={styles.cardTitle}><Icon name="shield" size={13} />{t(accessTitleKey(access.accessKind))}</strong>
        <span className={styles.cardTag}>{t('sessions.acpCardAccess')}</span>
      </div>
      <dl className={styles.accessFacts}>
        <dt>{t('sessions.acpAccessPath')}</dt><dd><code>{renderRuns(access.path, searchQuery, searchCase)}</code></dd>
        {access.detail && <><dt>{t('sessions.acpAccessCommand')}</dt><dd><code>{renderRuns(access.detail, searchQuery, searchCase)}</code></dd></>}
        {environmentFacts}
      </dl>
      {maskedNote}
      {cut && <p className={styles.truncatedNote} data-acp-access-incomplete="">{t('sessions.inboxIncomplete')}</p>}
      <p className={styles.note}>{byUser ? t('sessions.acpAccessUserHint', { tool: toolName }) : t('sessions.acpAccessOutsideHint')}</p>
      <div className={styles.cardActions}>
        <button
          ref={(node) => { actionRefs.current[0] = node; }}
          type="button"
          className={styles.action}
          data-variant="primary"
          data-shortcut={1}
          aria-keyshortcuts="1"
          disabled={busy}
          onClick={() => onAnswer(requestId, 'once')}
          onKeyDown={(event) => handleActionKeyDown(event, 0)}
        >{t('sessions.acpAccessOnce')}<kbd className={styles.actionKbd} aria-hidden="true">1</kbd></button>
        {!byUser && <button
          ref={(node) => { actionRefs.current[1] = node; }}
          type="button"
          className={styles.action}
          data-variant="secondary"
          disabled={busy}
          onClick={() => onAnswer(requestId, 'session')}
          onKeyDown={(event) => handleActionKeyDown(event, 1)}
        >{t('sessions.acpAccessSession', { kind })}</button>}
        <button
          ref={(node) => { actionRefs.current[byUser ? 1 : 2] = node; }}
          type="button"
          className={styles.action}
          data-variant="quiet"
          aria-keyshortcuts="Escape"
          disabled={busy}
          onClick={() => onAnswer(requestId, 'deny')}
          onKeyDown={(event) => handleActionKeyDown(event, byUser ? 1 : 2)}
        >{t('sessions.acpAccessDeny')}<kbd className={styles.actionKbd} aria-hidden="true">Esc</kbd></button>
      </div>
    </section>;
  }
  // A pending card the host no longer lists reads as waiting, not as answerable.
  const wrote = access.accessKind === 'write' && !!access.diff;
  // A write that kept its diff names its path once, in the diff heading, with the
  // decision as a badge there. While finding, a record path that differs from the
  // diff's stays visible so every counted hit can be seen.
  const recordPathShown = !wrote || (!!searchQuery.trim() && access.diff?.path !== access.path);
  const decisionText = t(accessDecisionKey(access.decision));
  const badgeText = access.decision === 'inside' ? decisionText : t('sessions.acpAccessOutsideBadge', { decision: decisionText });
  const badge = wrote
    ? <span className={styles.accessBadge} data-access-badge="" data-tone={decisionTone(access)} title={badgeText}>
      <Icon name={decisionIcon(access)} size={11} />
      <span>{badgeText}</span>
    </span>
    : null;
  return <div
    className={styles.accessRecord}
    data-item-id={access.id}
    data-card="access-record"
    data-access-kind={access.accessKind}
    data-decision={access.decision}
    data-automatic={accessAutomatic(access) || undefined}
    data-subagent={access.subagent ?? undefined}
    data-find-hit={findActive ? 'active' : undefined}
    data-located={located || undefined}
  >
    {!wrote && <div className={styles.accessLine}>
      <Icon name={decisionIcon(access)} size={12} />
      <span className={styles.accessDecision}>{decisionText}</span>
      <span className={styles.accessKind}>{kind}</span>
      <code className={styles.accessPath} title={access.path}>{renderRuns(searchQuery.trim() ? access.path : displayPath(directory, access.path), searchQuery, searchCase)}</code>
    </div>}
    {wrote && recordPathShown && <code className={styles.accessPath} title={access.path}>{renderRuns(access.path, searchQuery, searchCase)}</code>}
    {access.detail && <code className={styles.accessDetail}>{renderRuns(access.detail, searchQuery, searchCase)}</code>}
    {cut && <p className={styles.truncatedNote} data-acp-access-incomplete="">{t('sessions.inboxIncomplete')}</p>}
    {wrote && access.diff && <AcpDiff
      memoryKey={`access:${access.id}`}
      path={access.diff.path}
      oldText={access.diff.oldText}
      newText={access.diff.newText}
      truncated={access.diff.truncated}
      previousOmitted={access.diff.previousOmitted}
      label={t('sessions.acpAccessWrote', { tool: toolName, path: access.diff.path })}
      badge={badge}
      forceOpen={findActive}
      directory={directory}
      onOpenPath={onOpenPath}
      searchQuery={searchQuery}
      searchCase={searchCase}
    />}
  </div>;
}
