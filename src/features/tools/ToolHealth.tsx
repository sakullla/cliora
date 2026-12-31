import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { GuideDialog } from '../../components/GuideDialog';
import { Icon } from '../../components/Icon';
import { StatusBanner } from '../../components/StatusBanner';
import { Badge, Button, FilterChip, IconButton, Segmented } from '../../components/ui';
import { writeClipboard } from '../../lib/clipboard';
import { native, nativeAvailable } from '../../lib/native';
import { displayPath } from '../../lib/paths';
import { versionInRange } from '../../types/launch';
import type {
  AdapterDescriptor,
  DoctorCheckItem,
  DoctorFixAction,
  DoctorReport,
  DoctorSeverity,
  RegisteredToolWorkspace,
} from '../../types/native';
import styles from './ToolHealth.module.css';

type Props = {
  open: boolean;
  onClose: () => void;
  tool: AdapterDescriptor;
  workspace: RegisteredToolWorkspace;
  remote: boolean;
  source: string;
  projectPath?: string;
  loading: boolean;
  retry: () => void;
  openConfig: () => void;
  openAccounts?: () => void;
  openMcp?: () => void;
  openInstall: () => void;
  onSelectTool?: (toolId: string, options?: { resource?: 'config' | 'accounts' | 'mcp'; openInstall?: boolean }) => void;
};

type DoctorScope = 'current' | 'all';
type DoctorFilter = 'all' | 'issues' | 'ok';

const severityOrder: Record<DoctorSeverity, number> = {
  error: 0,
  warning: 1,
  info: 2,
  ok: 3,
};

const severityTone: Record<DoctorSeverity, 'danger' | 'warning' | 'neutral' | 'success'> = {
  error: 'danger',
  warning: 'warning',
  info: 'neutral',
  ok: 'success',
};

/** Something about this CLI needs a person: its files, its record or what it depends on. */
export function toolNeedsAttention({ probe, appliedFileState, nativeContextError, recoveryNeeded }: RegisteredToolWorkspace) {
  const selected = probe.installations.find(item => item.path === probe.selectedPath);
  return selected?.status !== 'available' || appliedFileState === 'changed' || (probe.dependencies ?? []).some(item => item.status !== 'found') || !!nativeContextError || !!recoveryNeeded?.length;
}

/** Opens the diagnostics. It stands on the header line or, with its name, in the installation rows. */
export function ToolHealthTrigger({ ref, attention, labelled = false, onOpen }: { ref?: Ref<HTMLButtonElement>; attention: boolean; labelled?: boolean; onOpen: () => void }) {
  const { t } = useTranslation();
  const title = t('tools.health.title');
  return <Button
    ref={ref}
    variant="ghost"
    size="sm"
    className={styles.trigger}
    aria-label={title}
    title={title}
    aria-haspopup="dialog"
    data-tool-diagnostics=""
    data-issue={attention || undefined}
    icon={<Icon name={attention ? 'alert' : 'info'} size={15} />}
    onClick={onOpen}
  >{labelled && title}</Button>;
}

/** Active cross-CLI / single-CLI read-only Doctor view + static inspection details (R5). */
export function ToolHealth({
  open,
  onClose,
  tool,
  workspace,
  remote,
  source,
  projectPath,
  loading,
  retry,
  openConfig,
  openAccounts,
  openMcp,
  openInstall,
  onSelectTool,
}: Props) {
  const { t } = useTranslation();
  const [restoreDialogFocus, setRestoreDialogFocus] = useState(true);
  const [loginBusy, setLoginBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [copiedKey, setCopiedKey] = useState('');
  const copyTimer = useRef<number | null>(null);

  const [doctorScope, setDoctorScope] = useState<DoctorScope>('current');
  const [doctorFilter, setDoctorFilter] = useState<DoctorFilter>('all');
  const [doctorReport, setDoctorReport] = useState<DoctorReport | null>(null);
  const [doctorLoading, setDoctorLoading] = useState(false);
  const [doctorError, setDoctorError] = useState('');
  const doctorRequest = useRef(0);

  useEffect(() => { if (open) setRestoreDialogFocus(true); }, [open]);
  useEffect(() => () => { if (copyTimer.current) window.clearTimeout(copyTimer.current); }, []);

  const runDoctorCheck = useCallback(async (targetScope: DoctorScope) => {
    if (remote || !nativeAvailable) return;
    const seq = ++doctorRequest.current;
    setDoctorReport(null);
    setDoctorLoading(true);
    setDoctorError('');
    try {
      const report = await native.runDoctor(
        targetScope === 'all' ? null : tool.id,
        projectPath || null,
      );
      if (seq !== doctorRequest.current) return;
      setDoctorReport(report);
    } catch (err) {
      if (seq !== doctorRequest.current) return;
      const detail = err && typeof err === 'object' && 'message' in err ? String((err as { message: unknown }).message) : String(err);
      setDoctorError(t('tools.doctor.loadFailed', { detail }));
    } finally {
      if (seq === doctorRequest.current) setDoctorLoading(false);
    }
  }, [remote, tool.id, projectPath, t]);

  useLayoutEffect(() => {
    if (!open || remote || !nativeAvailable) return;
    void runDoctorCheck(doctorScope);
    return () => { doctorRequest.current++; };
  }, [open, remote, doctorScope, runDoctorCheck]);

  const filteredDoctorItems = useMemo(() => {
    const items = doctorReport?.items ?? [];
    const sorted = [...items].sort((a, b) => severityOrder[a.severity] - severityOrder[b.severity]);
    if (doctorFilter === 'issues') return sorted.filter(item => item.severity === 'error' || item.severity === 'warning');
    if (doctorFilter === 'ok') return sorted.filter(item => item.severity === 'ok' || item.severity === 'info');
    return sorted;
  }, [doctorReport, doctorFilter]);

  const issueCount = (doctorReport?.summary.errors ?? 0) + (doctorReport?.summary.warnings ?? 0);

  const { probe } = workspace;
  const selected = probe.installations.find(item => item.path === probe.selectedPath);
  const missing = !selected || selected.status !== 'available';
  const issues = (probe.dependencies ?? []).filter(item => item.status !== 'found');
  const changed = workspace.appliedFileState === 'changed';
  const title = !remote ? t('tools.doctor.title') : t('tools.health.title');
  const acp = tool.acp;
  const version = selected?.version;
  const inRange = (range?: [string, string]) => !missing && versionInRange(version, range?.[0], range?.[1]);
  const canChooseModel = !missing && tool.launchForm !== 'desktop' && tool.projectModelOverride
    && versionInRange(version, tool.projectModelOverrideSince, tool.projectModelOverrideBefore);
  const canChooseAgent = tool.agentLaunchAvailable && inRange(tool.agentLaunchRange);
  const acpIssue = missing
    ? t('tools.health.missingInstall')
    : !inRange(acp?.entry?.versionRange)
      ? (acp?.entry?.versionRangeReason || t('tools.health.incompatibleVersion'))
      : null;
  const localHistory = ['available', 'supported'].includes(tool.history?.state);
  const history = !remote && localHistory;
  const resources = tool.management;
  const capabilities = resources && !remote ? [
    resources.mcp && 'MCP',
    resources.skills && 'Skills',
    resources.agents && 'Agents',
    resources.plugins && t('tools.health.capPlugins'),
    resources.memory && t('tools.health.capMemory'),
    (resources.rules?.project || resources.rules?.global) && t('tools.health.capRules'),
    canChooseModel && t('tools.health.capModel'),
    canChooseAgent && t('tools.health.capAgent'),
  ].filter(Boolean) : [];
  const auth = !remote && tool.login;

  async function login() {
    if (!auth || missing || loginBusy) return;
    setLoginBusy(true);
    setNotice('');
    try {
      await native.launchCliLogin(tool.id);
      setNotice(t('tools.health.loginRequested'));
    } catch (error) {
      setNotice((error as { message?: string })?.message || t('tools.health.loginFailed'));
    } finally { setLoginBusy(false); }
  }

  async function copyValue(key: string, value: string) {
    const ok = await writeClipboard(value);
    if (!ok) return;
    if (copyTimer.current) window.clearTimeout(copyTimer.current);
    setCopiedKey(key);
    copyTimer.current = window.setTimeout(() => setCopiedKey(''), 1600);
  }

  function go(action: () => void) {
    onClose();
    action();
  }

  function openInstallPanel() {
    setRestoreDialogFocus(false);
    onClose();
    requestAnimationFrame(() => requestAnimationFrame(openInstall));
  }

  function runFixAction(item: DoctorCheckItem, action: DoctorFixAction, actionIndex: number) {
    const targetToolId = action.toolId || item.toolId || tool.id;
    const isOtherTool = targetToolId && targetToolId !== tool.id;
    switch (action.kind) {
      case 'copy_command':
        if (action.command) void copyValue(`fix:${item.id}:${actionIndex}`, action.command);
        break;
      case 'open_url':
        if (action.url) void native.openExternalUrl(action.url).catch(() => {});
        break;
      case 'open_install':
      case 'open_acp_bridge':
        if (isOtherTool && onSelectTool) {
          setRestoreDialogFocus(false);
          onClose();
          onSelectTool(targetToolId, { resource: 'config', openInstall: true });
        } else if (onSelectTool) {
          setRestoreDialogFocus(false);
          onClose();
          requestAnimationFrame(() => onSelectTool(tool.id, { resource: 'config', openInstall: true }));
        } else {
          openInstallPanel();
        }
        break;
      case 'open_config':
      case 'open_recovery':
        if (isOtherTool && onSelectTool) {
          onClose();
          onSelectTool(targetToolId, { resource: 'config' });
        } else {
          go(openConfig);
        }
        break;
      case 'open_accounts':
        if (isOtherTool && onSelectTool) {
          onClose();
          onSelectTool(targetToolId, { resource: 'accounts' });
        } else if (openAccounts) {
          go(openAccounts);
        }
        break;
      case 'open_mcp':
        if (isOtherTool && onSelectTool) {
          onClose();
          onSelectTool(targetToolId, { resource: 'mcp' });
        } else if (openMcp) {
          go(openMcp);
        }
        break;
      default:
        if (isOtherTool && onSelectTool) {
          onClose();
          onSelectTool(targetToolId, { resource: 'config' });
        } else {
          go(openConfig);
        }
        break;
    }
  }

  return <GuideDialog
    wide={!remote}
    open={open}
    title={title}
    hint={remote ? `SSH · ${tool.name}` : doctorScope === 'all' ? t('tools.doctor.scopeAll') : `${t('tools.health.local')} · ${tool.name}`}
    restoreFocus={restoreDialogFocus}
    onClose={onClose}
  >
    <div className={styles.body}>
      {!remote && nativeAvailable && (
        <section className={styles.doctorSection} aria-label={t('tools.doctor.title')} data-doctor-view="">
          <div className={styles.doctorToolbar}>
            <Segmented<DoctorScope>
              size="sm"
              label={t('tools.doctor.title')}
              value={doctorScope}
              onChange={(next) => setDoctorScope(next)}
              options={[
                { value: 'current', label: `${t('tools.doctor.scopeCurrent')} (${tool.name})` },
                { value: 'all', label: t('tools.doctor.scopeAll') },
              ]}
            />
            <Button
              size="sm"
              loading={doctorLoading}
              disabled={doctorLoading}
              icon={<Icon name="refresh" size={14} />}
              onClick={() => void runDoctorCheck(doctorScope)}
            >
              {doctorLoading ? t('tools.doctor.running') : t('tools.doctor.runNow')}
            </Button>
          </div>

          <p className={styles.muted}>{t('tools.doctor.readOnlyNote')}</p>

          {doctorError && <StatusBanner tone="error">{doctorError}</StatusBanner>}

          {doctorReport && (
            <>
              <div className={styles.doctorSummary}>
                <div className={styles.summaryBadges}>
                  {doctorReport.summary.errors > 0 && <Badge tone="danger" dot>{t('tools.doctor.summaryErrors', { count: doctorReport.summary.errors })}</Badge>}
                  {doctorReport.summary.warnings > 0 && <Badge tone="warning" dot>{t('tools.doctor.summaryWarnings', { count: doctorReport.summary.warnings })}</Badge>}
                  <Badge tone="success">{t('tools.doctor.summaryOk', { count: doctorReport.summary.ok })}</Badge>
                  {doctorReport.summary.info > 0 && <Badge>{t('tools.doctor.summaryInfo', { count: doctorReport.summary.info })}</Badge>}
                </div>
                <div className={styles.filterGroup} role="group" aria-label={t('tools.doctor.title')}>
                  <FilterChip size="sm" active={doctorFilter === 'all'} count={doctorReport.summary.total} onClick={() => setDoctorFilter('all')}>
                    {t('tools.doctor.filterAll')}
                  </FilterChip>
                  <FilterChip size="sm" active={doctorFilter === 'issues'} count={issueCount} onClick={() => setDoctorFilter('issues')}>
                    {t('tools.doctor.filterIssues')}
                  </FilterChip>
                  <FilterChip size="sm" active={doctorFilter === 'ok'} count={doctorReport.summary.ok + doctorReport.summary.info} onClick={() => setDoctorFilter('ok')}>
                    {t('tools.doctor.filterOk')}
                  </FilterChip>
                </div>
              </div>

              {filteredDoctorItems.length === 0 ? (
                <p className={styles.muted}>
                  {doctorFilter === 'issues' ? t('tools.doctor.emptyIssues') : t('tools.doctor.emptyAll')}
                </p>
              ) : (
                <ul className={styles.doctorList}>
                  {filteredDoctorItems.map((item) => (
                    <li key={item.id} className={styles.doctorItem} data-severity={item.severity}>
                      <div className={styles.doctorItemHead}>
                        <Badge tone={severityTone[item.severity]} dot={item.severity === 'warning' || item.severity === 'error'}>
                          {t(`tools.doctor.severity.${item.severity}`)}
                        </Badge>
                        <Badge>{t(`tools.doctor.categories.${item.category}`, { defaultValue: item.category })}</Badge>
                        {item.toolName && doctorScope === 'all' && <Badge>{item.toolName}</Badge>}
                        <strong className={styles.doctorItemTitle}>{item.title}</strong>
                      </div>
                      {item.detail && <p className={styles.doctorItemDetail}>{item.detail}</p>}
                      {!!item.actions?.length && (
                        <div className={styles.actions}>
                          {item.actions.map((action, actionIndex) => {
                            const copyKey = `fix:${item.id}:${actionIndex}`;
                            const isCopied = copiedKey === copyKey;
                            return (
                              <Button
                                key={`${action.kind}:${actionIndex}`}
                                size="sm"
                                variant={item.severity === 'error' && actionIndex === 0 ? 'secondary' : 'ghost'}
                                icon={<Icon name={action.kind === 'copy_command' ? (isCopied ? 'check' : 'copy') : action.kind === 'open_url' ? 'arrowUpRight' : 'arrowRight'} size={13} />}
                                onClick={() => runFixAction(item, action, actionIndex)}
                              >
                                {isCopied ? t('tools.doctor.copiedCommand') : action.label}
                              </Button>
                            );
                          })}
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </section>
      )}

      <section className={styles.section} data-status={missing ? 'warning' : 'ok'}>
        <h4>{missing ? t('tools.health.noUsableInstall') : selected?.version || t('tools.health.versionUnknown')}</h4>
        {probe.selectedPath ? (
          <div className={styles.pathRow}>
            <code className={styles.pathCode} title={displayPath(probe.selectedPath)}>{displayPath(probe.selectedPath)}</code>
            <IconButton
              size="sm"
              className={styles.copyBtn}
              aria-label={copiedKey === 'selectedPath' ? t('tools.health.copiedPath') : t('tools.health.copyPath')}
              title={copiedKey === 'selectedPath' ? t('tools.health.copiedPath') : t('tools.health.copyPath')}
              icon={<Icon name={copiedKey === 'selectedPath' ? 'check' : 'copy'} size={13} />}
              onClick={() => void copyValue('selectedPath', displayPath(probe.selectedPath!))}
            />
          </div>
        ) : (
          <p className={styles.muted}>{t('tools.health.openInstallHint')}</p>
        )}
        {selected?.detail && <p>{selected.detail}</p>}
        {issues.map(item => <p className={styles.warnText} key={item.name}>{item.name} · {item.detail || item.status}</p>)}
        {missing && <div className={styles.actions}><Button size="sm" onClick={openInstallPanel}>{t('tools.health.viewInstallOptions')}</Button></div>}
      </section>

      <section className={styles.section}>
        <h4>{t('tools.health.configSource')}</h4>
        <p>{source}</p>
        {changed && <p className={styles.warnText} role="alert">{t('tools.health.nativeFilesChanged')}</p>}
        {workspace.nativeContextError && <p className={styles.errorText} role="alert">{workspace.nativeContextError}</p>}
        {!!workspace.recoveryNeeded?.length && <p className={styles.warnText} role="alert">{t('tools.health.recoveryPending')}</p>}
        {(probe.nativeFiles ?? []).filter(file => !file.sensitive).map(file => {
          const fullPath = displayPath(file.path);
          const key = `${file.role}:${file.path}`;
          return (
            <div className={styles.pathRow} key={key}>
              <code className={styles.pathCode} title={`${file.role} · ${fullPath}`}>{file.role} · {fullPath}</code>
              <IconButton
                size="sm"
                className={styles.copyBtn}
                aria-label={copiedKey === key ? t('tools.health.copiedPath') : t('tools.health.copyPath')}
                title={copiedKey === key ? t('tools.health.copiedPath') : t('tools.health.copyPath')}
                icon={<Icon name={copiedKey === key ? 'check' : 'copy'} size={13} />}
                onClick={() => void copyValue(key, fullPath)}
              />
            </div>
          );
        })}
        <div className={styles.actions}>
          <Button size="sm" onClick={() => go(openConfig)}>{t('tools.health.reviewConfig')}</Button>
          {openAccounts && <Button size="sm" onClick={() => go(openAccounts)}>{t('tools.health.checkAccounts')}</Button>}
          {auth && <Button size="sm" disabled={loginBusy || missing || !nativeAvailable} onClick={() => void login()}>
            {t('tools.health.openLoginTerminal')}
          </Button>}
        </div>
        {auth && <p className={styles.muted}>{auth.hint}</p>}
        {notice && <p className={styles.noticeText} role="status">{notice}</p>}
      </section>

      <section className={styles.section}>
        <h4>{t('tools.health.chatAndHistory')}</h4>
        <p>ACP · {remote
          ? t('tools.health.acpVerifyRemote')
          : acpIssue || (acp?.state === 'supported'
            ? t('tools.health.acpVerified')
            : acp?.state === 'unverified'
              ? (acp.evidence === 'handshake' ? t('tools.health.acpHandshake') : t('tools.health.acpUnverified'))
              : t('tools.health.unavailable'))}</p>
        {capabilities.length > 0 && <p>{t('tools.health.management')} · {capabilities.join(' / ')}</p>}
        {!remote && tool.resume?.state && <p>{t('tools.health.sessionResume')} · {tool.resume.state === 'available'
          ? t('tools.health.available')
          : tool.resume.reason || t('tools.health.unavailable')}</p>}
        {!remote && acp?.reason && <p>{t('tools.health.adapterEvidence')} · {acp.reason}</p>}
        {acp?.entry?.dependency && <p>{acp.entry.dependency.name} · {acp.entry.dependency.installHint}</p>}
        <p>{t('tools.health.nativeHistory')} · {history
          ? t('tools.health.searchInRecords')
          : remote
            ? t('tools.health.checkHostRecords')
            : tool.history?.reason || t('tools.health.unavailable')}</p>
      </section>

      <footer className={styles.footer}>
        <Button size="sm" disabled={loading || doctorLoading} icon={<Icon name="refresh" size={14} />} onClick={() => { retry(); if (!remote) void runDoctorCheck(doctorScope); }}>
          {loading || doctorLoading ? t('tools.health.checking') : t('tools.health.checkAgain')}
        </Button>
      </footer>
    </div>
  </GuideDialog>;
}
