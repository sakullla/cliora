import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { GuideDialog } from '../../components/GuideDialog';
import { Icon } from '../../components/Icon';
import { ToolIcon } from '../../components/ToolIcon';
import { writeClipboard } from '../../lib/clipboard';
import type { CliMaintenanceAction } from '../../types/native';
import styles from './MaintenanceDialog.module.css';
import { Badge, Button, IconButton } from '../../components/ui';

export type MaintenanceAction = CliMaintenanceAction;

export type MaintenanceState = {
  tool: string;
  /** `local` or the remote target the action runs on. */
  host: string;
  name: string;
  running: boolean;
  action: MaintenanceAction;
  source?: string;
  lineVersion?: string;
  /** Release the action is expected to reach, when the install panel knows it. */
  target?: string;
  /** Version installed when the action started. */
  from?: string | null;
  cancelling?: boolean;
  output: string;
  error: string;
  version?: string | null;
  startedAt: number;
  finishedAt?: number;
  /** The log sheet is open. Progress itself is shown in place, or in the dock on other pages. */
  expanded?: boolean;
};

// Installer output often carries terminal colour codes; the log shows plain text.
const ansi = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
function plain(output: string) { return output.replace(ansi, '').replace(/\r(?!\n)/g, '\n'); }

function clock(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function useElapsed(state: MaintenanceState | null) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!state?.running) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [state?.running, state?.startedAt]);
  if (!state) return '';
  return clock((state.finishedAt ?? now) - state.startedAt);
}

type Phase = 'running' | 'done' | 'error';

function sameVersion(a: string, b: string) {
  const plain = (value: string) => value.trim().replace(/^v/i, '');
  return plain(a) === plain(b);
}

/** One reading of a maintenance run, shared by the in-place row, the dock and the log sheet. */
function useMaintenanceView(state: MaintenanceState | null) {
  const { t } = useTranslation();
  const elapsed = useElapsed(state);
  // An update command can exit 0 without changing anything (a package manager kept the old
  // range); the same version before and after is not reported as a success.
  const isAcpAction = !!state && (state.action === 'install_acp' || state.action === 'upgrade_acp' || state.action === 'uninstall_acp' || state.action === 'migrate_acp');
  const unchanged = !!state && !state.running && !state.error && (state.action === 'upgrade' || state.action === 'upgrade_major' || state.action === 'upgrade_acp')
    && !!state.from && !!state.version && sameVersion(state.from, state.version);
  const phase: Phase = !state || state.running ? 'running' : state.error || unchanged ? 'error' : 'done';
  const text = plain(state?.output ?? '');
  const lines = text.split('\n').map((line) => line.trimEnd()).filter(Boolean);
  const lastLine = lines.at(-1) ?? '';
  if (!state) return null;
  const headline = phase === 'running'
    ? t(`tools.workspace.maintenanceHeadline.running.${state.action}`, { name: state.name })
    : phase === 'done'
      ? t(`tools.workspace.maintenanceHeadline.done.${state.action}`, { name: state.name })
      : unchanged ? t('tools.workspace.maintenanceHeadline.unchanged', { name: state.name }) : t('tools.workspace.maintenanceHeadline.failed', { name: state.name });
  const status = phase === 'running'
    ? (state.cancelling ? t('tools.workspace.maintenanceCancelling') : t('tools.workspace.maintenanceRunning'))
    : phase === 'error'
      ? state.error || t('tools.workspace.maintenanceUnchanged', { version: state.version })
      : state.action === 'uninstall_acp'
        ? t('tools.workspace.maintenanceDoneAcpUninstalled')
        : state.version
          ? t('tools.workspace.maintenanceDone', { version: state.version })
          : isAcpAction
            ? t('tools.workspace.maintenanceDoneAcp')
            : t('tools.workspace.maintenanceDoneNoVersion');
  const to = phase === 'done' ? state.version ?? state.target : state.target;
  const badge = phase === 'running' ? <span className={styles.spinner} /> : <Icon name={phase === 'error' ? 'alert' : 'check'} size={phase === 'error' ? 13 : 14} strokeWidth={2.6} />;
  return { state, elapsed, unchanged, phase, text, lines, lastLine, headline, status, to, badge };
}

/** Progress where the action was started: it takes its own line and never covers the page. */
export function MaintenanceInline({ state, busy, canRetry, onCancel, onRetry, onClose, onOpenLog }: {
  state: MaintenanceState;
  busy: boolean;
  canRetry: boolean;
  onCancel: () => void;
  onRetry: () => void;
  onClose: () => void;
  onOpenLog: () => void;
}) {
  const { t } = useTranslation();
  const view = useMaintenanceView(state);
  if (!view) return null;
  const { phase, headline, status, lastLine, elapsed, badge } = view;
  const detail = state.error || (phase === 'running' && !state.cancelling && lastLine ? lastLine : status);
  return <div className={styles.inline} data-phase={phase} data-maintenance-inline role="group" aria-label={headline}>
    <span className={styles.inlineBadge} aria-hidden="true">{badge}</span>
    <span className={styles.inlineText} role="status">
      <strong title={headline}>{headline}</strong>
      <small data-log={detail === lastLine || undefined} title={detail}>{detail}</small>
    </span>
    <span className={styles.dockTime}>{elapsed}</span>
    <span className={styles.inlineActions}>
      <Button variant="ghost" size="sm" onClick={onOpenLog}>{t('tools.workspace.maintenanceViewLog')}</Button>
      {state.running
        ? <Button variant="ghost" size="sm" className={styles.quietDanger} disabled={state.cancelling} onClick={onCancel}>{t(state.cancelling ? 'tools.workspace.maintenanceCancelling' : 'tools.workspace.maintenanceCancel')}</Button>
        : <>
          {state.error && canRetry && <Button size="sm" disabled={busy} onClick={onRetry} icon={<Icon name="refresh" size={13} />}>{t('tools.workspace.maintenanceRetry')}</Button>}
          <Button variant="ghost" size="sm" onClick={onClose}>{t(phase === 'done' ? 'tools.workspace.maintenanceFinish' : 'tools.workspace.maintenanceClose')}</Button>
        </>}
    </span>
    {state.running && <span className={styles.dockTrack} aria-hidden="true" />}
  </div>;
}

/** The log sheet, opened on demand, and the dock that follows the run on every other page. */
export function MaintenanceDialog({ state, away, busy, canRetry, onCancel, onRetry, onClose, onCollapse, onOpenLog }: {
  state: MaintenanceState | null;
  /** The tools page is not on screen, so the run is reported by the floating dock. */
  away: boolean;
  busy: boolean;
  canRetry: boolean;
  onCancel: () => void;
  onRetry: () => void;
  onClose: () => void;
  onCollapse: () => void;
  onOpenLog: () => void;
}) {
  const { t } = useTranslation();
  const view = useMaintenanceView(state);
  const [logOpen, setLogOpen] = useState(true);
  const [copied, setCopied] = useState(false);
  const logRef = useRef<HTMLPreElement>(null);
  const expanded = !!state?.expanded;
  const text = view?.text ?? '';


  useEffect(() => { setLogOpen(true); setCopied(false); }, [state?.startedAt, expanded]);
  useLayoutEffect(() => {
    const node = logRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [text, logOpen, expanded]);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);

  if (!state || !view) return null;
  const { phase, headline, status, to, badge, elapsed, lines, lastLine } = view;
  const showFlow = state.action !== 'uninstall_npm' && state.action !== 'uninstall_acp' && (state.from || to);

  async function copy() {
    if (await writeClipboard(text)) setCopied(true);
  }

  // Rendered at the document root: the page that started the run may be hidden by now.
  return createPortal(<>
    <GuideDialog open={expanded} title={t('tools.workspace.maintenanceTitle', { name: state.name })} onClose={onCollapse}>
      <div className={styles.panel} data-phase={phase}>
        <div className={styles.hero}>
          <span className={styles.heroIcon}>
            <ToolIcon toolId={state.tool} size={48} />
            <span className={styles.heroBadge} aria-hidden="true">{badge}</span>
          </span>
          <div className={styles.heroText}>
            <h3>{headline}</h3>
            <p role="status" className={styles.status}>{status}</p>
          </div>
        </div>

        <div className={styles.facts}>
          {showFlow && <span className={styles.flow} aria-label={t('tools.workspace.maintenanceFlowAria', { from: state.from || '—', to: to || t('tools.workspace.maintenanceLatest') })}>
            {state.from && <span className={styles.version} data-role="from">{state.from}</span>}
            {state.from && <span className={styles.arrow}><Icon name="arrowRight" size={13} /></span>}
            <span className={styles.version} data-role="to">{to || t('tools.workspace.maintenanceLatest')}</span>
          </span>}
          <span className={styles.elapsed}><Icon name="clock" size={13} />{t('tools.workspace.maintenanceElapsed', { time: elapsed })}</span>
          {phase === 'running' && <span className={styles.track} aria-hidden="true"><span /></span>}
        </div>
        {state.running && state.error && <p role="alert" className={styles.inlineError}>{state.error}</p>}

        <section className={styles.terminal} data-open={logOpen || undefined}>
          <div className={styles.terminalHead}>
            <button type="button" className={styles.terminalToggle} aria-expanded={logOpen} onClick={() => setLogOpen((value) => !value)}>
              <Icon name="chevronRight" size={14} />
              <span className={styles.terminalTitle}>{t('tools.workspace.maintenanceLog')}</span>
              {lines.length > 0 && <Badge className={styles.terminalCount}>{t('tools.workspace.maintenanceLogLines', { count: lines.length })}</Badge>}
            </button>
            {!logOpen && lastLine && <code className={styles.ticker} title={lastLine}>{lastLine}</code>}
            <IconButton size="sm" className={styles.copy} data-copied={copied || undefined} disabled={!text.trim()} onClick={() => void copy()} aria-label={t('tools.workspace.maintenanceCopyLog')} title={t('tools.workspace.maintenanceCopyLog')} icon={<Icon name={copied ? 'check' : 'copy'} size={14} />} />
          </div>
          <pre ref={logRef} className={styles.log} hidden={!logOpen} aria-label={t('tools.workspace.maintenanceLog')}>{text || t('tools.workspace.maintenanceWaiting')}</pre>
        </section>

        <div className="dialog-footer">
          {state.running
            ? <>
              <Button variant="ghost" className={styles.quietDanger} disabled={state.cancelling} onClick={onCancel}>{t(state.cancelling ? 'tools.workspace.maintenanceCancelling' : 'tools.workspace.maintenanceCancel')}</Button>
              <span className="dialog-footer-gap" />
              <Button onClick={onCollapse} title={t('tools.workspace.maintenanceBackgroundHint')} icon={<Icon name="minimize" size={14} />}>{t('tools.workspace.maintenanceBackground')}</Button>
            </>
            : <>
              <span className="dialog-footer-gap" />
              {state.error && canRetry && <Button onClick={onClose}>{t('tools.workspace.maintenanceClose')}</Button>}
              {state.error && canRetry
                ? <Button variant="primary" disabled={busy} onClick={onRetry} icon={<Icon name="refresh" size={14} />}>{t('tools.workspace.maintenanceRetry')}</Button>
                : <Button variant="primary" onClick={onClose}>{state.error ? t('tools.workspace.maintenanceClose') : t('tools.workspace.maintenanceFinish')}</Button>}
            </>}
        </div>
      </div>
    </GuideDialog>

    {away && !expanded && <div className={styles.dock} data-phase={phase} role="status" aria-label={headline}>
      <span className={styles.dockIcon}>
        <ToolIcon toolId={state.tool} size={24} />
        <span className={styles.heroBadge} aria-hidden="true">{badge}</span>
      </span>
      <span className={styles.dockText}>
        <strong title={headline}>{headline}</strong>
        <small title={phase === 'running' ? (lastLine || status) : status}>{phase === 'running' ? (lastLine || status) : status}</small>
      </span>
      <span className={styles.dockTime}>{elapsed}</span>
      <Button size="sm" className={styles.dockOpen} onClick={onOpenLog}>{t('tools.workspace.maintenanceShow')}</Button>
      {!state.running && <IconButton size="sm" className={styles.dockClose} aria-label={t('tools.workspace.maintenanceClose')} title={t('tools.workspace.maintenanceClose')} onClick={onClose} icon={<Icon name="close" size={14} />} />}
      {state.running && <span className={styles.dockTrack} aria-hidden="true" />}
    </div>}
  </>, document.body);
}
