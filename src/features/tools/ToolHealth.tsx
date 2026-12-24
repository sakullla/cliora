import { useEffect, useRef, useState, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { GuideDialog } from '../../components/GuideDialog';
import { Icon } from '../../components/Icon';
import { Button, IconButton } from '../../components/ui';
import { writeClipboard } from '../../lib/clipboard';
import { native, nativeAvailable } from '../../lib/native';
import { displayPath } from '../../lib/paths';
import { versionInRange } from '../../types/launch';
import type { AdapterDescriptor, RegisteredToolWorkspace } from '../../types/native';
import styles from './ToolHealth.module.css';

type Props = {
  open: boolean;
  onClose: () => void;
  tool: AdapterDescriptor;
  workspace: RegisteredToolWorkspace;
  remote: boolean;
  source: string;
  loading: boolean;
  retry: () => void;
  openConfig: () => void;
  openAccounts?: () => void;
  openInstall: () => void;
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

/** The dialog alone: its button changes places with the state of the CLI, which must not close it. */
export function ToolHealth({ open, onClose, tool, workspace, remote, source, loading, retry, openConfig, openAccounts, openInstall }: Props) {
  const { t } = useTranslation();
  const [restoreDialogFocus, setRestoreDialogFocus] = useState(true);
  const [loginBusy, setLoginBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [copiedKey, setCopiedKey] = useState('');
  const copyTimer = useRef<number | null>(null);
  useEffect(() => { if (open) setRestoreDialogFocus(true); }, [open]);
  useEffect(() => () => { if (copyTimer.current) window.clearTimeout(copyTimer.current); }, []);

  const { probe } = workspace;
  const selected = probe.installations.find(item => item.path === probe.selectedPath);
  const missing = !selected || selected.status !== 'available';
  const issues = (probe.dependencies ?? []).filter(item => item.status !== 'found');
  const changed = workspace.appliedFileState === 'changed';
  const title = t('tools.health.title');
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

  async function copyPath(key: string, value: string) {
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

  return <GuideDialog
    open={open}
    title={title}
    hint={`${remote ? 'SSH' : t('tools.health.local')} · ${tool.name}`}
    restoreFocus={restoreDialogFocus}
    onClose={onClose}
  >
    <div className={styles.body}>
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
              onClick={() => void copyPath('selectedPath', displayPath(probe.selectedPath!))}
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
                onClick={() => void copyPath(key, fullPath)}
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
        <Button size="sm" disabled={loading} icon={<Icon name="refresh" size={14} />} onClick={retry}>
          {loading ? t('tools.health.checking') : t('tools.health.checkAgain')}
        </Button>
      </footer>
    </div>
  </GuideDialog>;
}
