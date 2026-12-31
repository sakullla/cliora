import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { Button, IconButton, StatePanel } from '../../../components/ui';
import { writeClipboard } from '../../../lib/clipboard';
import { configurationLiveState, type ConfigurationLiveState } from '../../../lib/configurationDraft';
import { errorMessage } from '../../../lib/feedback';
import { native } from '../../../lib/native';
import { displayPath } from '../../../lib/paths';
import { versionInRange } from '../../../types/launch';
import type { AdapterDescriptor, RegisteredToolWorkspace } from '../../../types/native';
import type { RemoteCliProbe } from '../../../types/remote';
import type { CheckedItems, CheckStage } from './doctorModel';
import styles from './Diagnostics.module.css';

const LIVE_LABEL = {
  applied: 'tools.workspace.liveNow', invalid: 'tools.workspace.liveInvalid', external: 'tools.workspace.liveExternal',
  unconfirmed: 'tools.workspace.liveUnconfirmed', unapplied: 'tools.workspace.liveUnapplied', project_unbound: 'tools.workspace.liveProjectUnbound',
} as const satisfies Record<ConfigurationLiveState, string>;

/** A path with its copy button. */
function PathRow({ path, role }: { path: string; role?: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const label = t(copied ? 'tools.health.copiedPath' : 'tools.health.copyPath');
  async function copy() {
    if (!await writeClipboard(path)) return;
    window.clearTimeout(timer.current);
    setCopied(true);
    timer.current = window.setTimeout(() => setCopied(false), 1600);
  }
  return <div className={styles.path}>
    <span title={path}>{role ? `${role} · ${path}` : path}</span>
    <IconButton size="sm" aria-label={label} title={label} icon={<Icon name={copied ? 'check' : 'copy'} size={13} />} onClick={() => void copy()} />
  </div>;
}

/** What is known about one CLI: where it is, which configuration it uses, how it signs in and what it can do. Reads only. */
export function ToolFacts({ tool, remoteTargetId, projectPath, stage, checked, onOpenConfig, onOpenAccounts, onOpenInstall }: {
  tool: AdapterDescriptor;
  /** Null on this computer. */
  remoteTargetId: string | null;
  projectPath: string | null;
  /** The diagnostics of this computer read the files; the read made here names none and compares nothing. */
  stage: CheckStage;
  checked: CheckedItems | null;
  onOpenConfig: () => void;
  onOpenAccounts?: () => void;
  onOpenInstall: () => void;
}) {
  const { t } = useTranslation();
  const [local, setLocal] = useState<RegisteredToolWorkspace | null>(null);
  const [remote, setRemote] = useState<RemoteCliProbe | null>(null);
  const [error, setError] = useState('');
  const [turn, setTurn] = useState(0);
  const [loginBusy, setLoginBusy] = useState(false);
  const [notice, setNotice] = useState('');
  useEffect(() => {
    let live = true;
    setError('');
    // The short form of this read: the full one also restores unfinished writes, and nothing here may write.
    const read = remoteTargetId
      ? native.probeRemoteCli(remoteTargetId, tool.id).then(value => { if (live) setRemote(value); })
      : native.getRegisteredToolWorkspace(tool.id, projectPath ? 'project' : 'global', projectPath ?? undefined, true).then(value => { if (live) setLocal(value); });
    read.catch(reason => { if (live) setError(errorMessage(reason)); });
    return () => { live = false; };
    // Read again with every answer, so the name of the configuration is as new as the files beside it.
  }, [tool.id, remoteTargetId, projectPath, turn, checked?.startedAt]);

  if (error) return <StatePanel state="error" layout="inline" title={t('tools.doctor.factsFailed')} detail={error} action={<Button size="sm" onClick={() => setTurn(value => value + 1)}>{t('tools.doctor.retry')}</Button>} />;
  if (!local && !remote) return <StatePanel state="loading" layout="inline" title={t('tools.doctor.factsLoading')} />;

  const probe = local?.probe;
  const selected = probe?.installations.find(item => item.path === probe.selectedPath);
  const missing = remoteTargetId ? !remote?.installed : selected?.status !== 'available';
  const version = (remoteTargetId ? remote?.version : selected?.version)?.trim();
  const path = remoteTargetId ? remote?.installed ? remote.executable : '' : probe?.selectedPath ?? '';
  const inRange = (range?: [string, string]) => !missing && versionInRange(version, range?.[0], range?.[1]);
  const live = configurationLiveState(local?.binding, local?.profiles ?? [], local?.common, projectPath ? 'project' : 'global', !!remoteTargetId, checked?.files?.appliedFileState ?? 'unknown');
  const compared = !!remoteTargetId || stage === 'done';
  // Only a comparison can say that a configuration is in use.
  const source = [compared || !live.profile ? t(LIVE_LABEL[live.state]) : t('tools.doctor.sourceUnchecked'), live.profile?.name ?? (remoteTargetId ? t('tools.workspace.liveUnconfirmedValue') : '')].filter(Boolean).join(' · ');
  const files = remoteTargetId
    ? (tool.remoteNativeFiles ?? []).filter(file => file.scope === 'global').map(file => ({ role: file.role, path: file.relative }))
    : (stage === 'done' && checked?.files?.nativeFiles || []).map(file => ({ role: file.role, path: displayPath(file.path) }));
  const acp = tool.acp;
  const acpText = remoteTargetId ? t('tools.health.acpVerifyRemote')
    : missing ? t('tools.health.missingInstall')
      : !inRange(acp?.entry?.versionRange) ? acp?.entry?.versionRangeReason || t('tools.health.incompatibleVersion')
        : acp?.state === 'supported' ? t('tools.health.acpVerified')
          : acp?.state === 'unverified' ? t(acp.evidence === 'handshake' ? 'tools.health.acpHandshake' : 'tools.health.acpUnverified')
            : t('tools.health.unavailable');
  const resources = remoteTargetId ? null : tool.management;
  const capabilities = resources ? [
    resources.mcp && 'MCP',
    resources.skills && 'Skills',
    resources.agents && 'Agents',
    resources.plugins && t('tools.health.capPlugins'),
    resources.memory && t('tools.health.capMemory'),
    (resources.rules?.project || resources.rules?.global) && t('tools.health.capRules'),
    !missing && tool.launchForm !== 'desktop' && tool.projectModelOverride && versionInRange(version, tool.projectModelOverrideSince, tool.projectModelOverrideBefore) && t('tools.health.capModel'),
    tool.agentLaunchAvailable && inRange(tool.agentLaunchRange) && t('tools.health.capAgent'),
  ].filter(Boolean) : [];
  const history = remoteTargetId ? t('tools.health.checkHostRecords')
    : ['available', 'supported'].includes(tool.history?.state) ? t('tools.health.searchInRecords') : tool.history?.reason || t('tools.health.unavailable');
  const auth = !remoteTargetId && tool.login;
  const facts: [string, string | null | undefined | false][] = [
    [t('tools.health.conversation'), acpText],
    [t('tools.health.adapterEvidence'), !remoteTargetId && acp?.reason],
    [t('tools.health.conversationNeeds'), acp?.entry?.dependency && `${acp.entry.dependency.name} · ${acp.entry.dependency.installHint}`],
    [t('tools.health.management'), capabilities.join(' / ')],
    [t('tools.health.sessionResume'), !remoteTargetId && tool.resume?.state && (tool.resume.state === 'available' ? t('tools.health.available') : tool.resume.reason || t('tools.health.unavailable'))],
    [t('tools.health.nativeHistory'), history],
  ];

  async function login() {
    if (loginBusy) return;
    setLoginBusy(true);
    setNotice('');
    try {
      await native.launchCliLogin(tool.id);
      setNotice(t('tools.health.loginRequested'));
    } catch (reason) {
      setNotice(errorMessage(reason, '') || t('tools.health.loginFailed'));
    } finally { setLoginBusy(false); }
  }

  return <div className={styles.facts} data-tool-facts={tool.id}>
    <dl>
      <div><dt>{t('tools.health.installation')}</dt><dd>
        {missing ? t('tools.health.noUsableInstall') : version || t('tools.health.versionUnknown')}
        {path ? <PathRow path={displayPath(path)} /> : <p>{t('tools.health.openInstallHint')}</p>}
        {(selected?.detail || remote?.detail) && <p>{selected?.detail || remote?.detail}</p>}
        {(probe?.dependencies ?? []).filter(item => item.status !== 'found').map(item => <p key={item.name}>{item.name} · {item.detail || item.status}</p>)}
      </dd></div>
      <div><dt>{t('tools.health.configSource')}</dt><dd>
        {source}
        {local?.nativeContextError && <p role="alert">{local.nativeContextError}</p>}
        {!remoteTargetId && !files.length && <p data-files-stage={stage}>{t(`tools.doctor.files.${stage}`)}</p>}
        {files.map(file => <PathRow key={`${file.role}:${file.path}`} role={file.role} path={file.path} />)}
      </dd></div>
      {facts.map(([label, value]) => value && <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
      {auth && <div><dt>{t('tools.health.login')}</dt><dd>{auth.hint}</dd></div>}
    </dl>
    <div className={styles.actions}>
      {missing && <Button size="sm" onClick={onOpenInstall}>{t('tools.health.viewInstallOptions')}</Button>}
      <Button size="sm" variant="ghost" onClick={onOpenConfig}>{t('tools.health.reviewConfig')}</Button>
      {onOpenAccounts && <Button size="sm" variant="ghost" onClick={onOpenAccounts}>{t('tools.health.checkAccounts')}</Button>}
      {auth && <Button size="sm" variant="ghost" loading={loginBusy} disabled={missing} onClick={() => void login()}>{t('tools.health.openLoginTerminal')}</Button>}
    </div>
    {notice && <p role="status">{notice}</p>}
  </div>;
}
