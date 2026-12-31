import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ExternalLink } from '../../components/ExternalLink';
import { Icon } from '../../components/Icon';
import { Button } from '../../components/ui';
import i18n from '../../i18n';
import { acp, nativeAvailable } from '../../lib/native';
import { displayPath } from '../../lib/paths';
import type { AcpDependency, AcpDependencyProbe } from '../../types/native';
import type { BridgeVersion } from './toolStatusModel';
import { compareVersions, latestBridgeVersion, readLatest, type LatestVersion } from './versions';
import styles from './ToolWorkspace.module.css';
import { errorMessage } from '../../lib/feedback';

export type AcpBridgeMaintenanceAction = 'install_acp' | 'upgrade_acp' | 'uninstall_acp' | 'migrate_acp';

export type AcpBridgeSectionProps = {
  toolId: string;
  dependency: AcpDependency;
  executable: string;
  remoteTargetId: string | null;
  remoteRefusal?: string;
  busy: boolean;
  refreshToken: number;
  /** What the header line says about the bridge; null while this host cannot run it. */
  onVersion: (version: BridgeVersion | null) => void;
  onMaintain: (action: AcpBridgeMaintenanceAction, options?: { from?: string | null; target?: string }) => void;
};

type ProbeState =
  | { kind: 'loading' }
  | { kind: 'ready'; probe: AcpDependencyProbe }
  | { kind: 'error'; error: string };

function fileName(path: string) {
  return path.split(/[\\/]/).pop() || path;
}

function readErrorMessage(failure: unknown) {
  if (failure && typeof failure === 'object' && 'message' in failure && typeof failure.message === 'string' && failure.message.trim()) {
    return errorMessage(failure);
  }
  return i18n.t('tools.install.acpBridge.probeFailed');
}

export function AcpBridgeSection({
  toolId,
  dependency,
  executable,
  remoteTargetId,
  remoteRefusal,
  busy,
  refreshToken,
  onVersion,
  onMaintain,
}: AcpBridgeSectionProps) {
  const { t } = useTranslation();
  const [probeState, setProbeState] = useState<ProbeState>({ kind: 'loading' });
  const [probeRetry, setProbeRetry] = useState(0);
  const [latestRetry, setLatestRetry] = useState(0);
  const [latest, setLatest] = useState<LatestVersion>(() => (
    dependency.installer === 'npm'
      ? { state: 'loading', version: '' }
      : { state: 'unsupported', version: '' }
  ));

  const remoteBlocked = Boolean(remoteTargetId && remoteRefusal);

  useEffect(() => {
    if (!nativeAvailable || remoteBlocked) return;
    let live = true;
    const fresh = refreshToken > 0 || probeRetry > 0;
    setProbeState(previous => (previous.kind === 'ready' ? previous : { kind: 'loading' }));
    void acp.dependencyProbe(toolId, remoteTargetId, fresh ? { fresh: true } : undefined)
      .then(probe => {
        if (!live) return;
        setProbeState({ kind: 'ready', probe });
      })
      .catch(failure => {
        if (!live) return;
        setProbeState({ kind: 'error', error: readErrorMessage(failure) });
      });
    return () => { live = false; };
  }, [toolId, remoteTargetId, remoteBlocked, refreshToken, probeRetry]);

  useEffect(() => {
    if (!nativeAvailable || remoteBlocked) return;
    if (dependency.installer !== 'npm') {
      setLatest({ state: 'unsupported', version: '' });
      return;
    }
    let live = true;
    setLatest({ state: 'loading', version: '' });
    void readLatest(latestBridgeVersion(toolId, dependency.name, latestRetry > 0)).then(value => { if (live) setLatest(value); });
    return () => { live = false; };
  }, [toolId, dependency.name, dependency.installer, remoteBlocked, latestRetry]);

  const probe = probeState.kind === 'ready' ? probeState.probe : null;
  const currentVersion = probe?.version?.trim() ?? '';
  const status = remoteBlocked ? null : probeState.kind === 'ready' ? probeState.probe.status : probeState.kind;
  useEffect(() => { onVersion(status && { status, version: currentVersion, latest }); }, [status, currentVersion, latest, onVersion]);
  useEffect(() => () => onVersion(null), [onVersion]);
  const behind = Boolean(probe?.status === 'installed' && currentVersion && latest.state === 'ready' && compareVersions(currentVersion, latest.version) < 0);
  const upToDate = Boolean(probe?.status === 'installed' && currentVersion && latest.state === 'ready' && compareVersions(currentVersion, latest.version) >= 0);
  const unknownCurrent = Boolean(probe?.status === 'installed' && !currentVersion && latest.state === 'ready');
  const targetVersion = latest.state === 'ready' ? latest.version : undefined;
  const canAutoManage = Boolean(dependency.installer);
  const canUpdate = Boolean(
    probe?.status === 'installed'
    && canAutoManage
    && (behind || !currentVersion || latest.state === 'unknown' || latest.state === 'unsupported'),
  );
  const canUninstall = Boolean(
    probe?.status === 'installed'
    && canAutoManage
    && (probe.managed || dependency.installer === 'pipx'),
  );
  const canMigrate = Boolean(
    probe?.status === 'obsolete'
    && canAutoManage
    && (probe.obsoletePackage || dependency.obsoletePackage),
  );

  const statusTone = remoteBlocked
    ? 'neutral'
    : probeState.kind === 'error'
      ? 'danger'
      : probeState.kind === 'loading'
        ? 'neutral'
        : probe?.status === 'installed'
          ? 'success'
          : probe?.status === 'obsolete'
            ? 'warning'
            : 'neutral';

  const statusLabel = remoteBlocked
    ? t('tools.install.acpBridge.statusRemoteUnsupported')
    : probeState.kind === 'error'
      ? t('tools.install.acpBridge.statusError')
      : probeState.kind === 'loading'
        ? t('tools.install.acpBridge.statusChecking')
        : probe?.status === 'installed'
          ? t('tools.install.acpBridge.statusInstalled')
          : probe?.status === 'obsolete'
            ? t('tools.install.acpBridge.statusObsolete')
            : probe?.status === 'manual'
              ? t('tools.install.acpBridge.statusManual')
              : t('tools.install.acpBridge.statusMissing');

  // The version pair and the update button already say that a newer one exists.
  const latestNote = behind
    ? ''
    : upToDate
      ? t('tools.install.upToDate')
      : unknownCurrent
        ? t('tools.install.acpBridge.versionUnknownCanUpdate')
        : latest.state === 'loading'
          ? t('tools.install.querying')
          : latest.state === 'unsupported'
            ? t('tools.install.unsupportedVersion')
            : t('tools.install.acpBridge.latestUnavailable');

  const obsoleteName = probe?.obsoletePackage ?? dependency.obsoletePackage ?? '';
  const installedPath = probe?.path ? displayPath(probe.path) : '';
  const installedFile = probe?.path ? fileName(probe.path) : (probe?.executable || executable);
  const obsoletePath = probe?.obsoletePath ? displayPath(probe.obsoletePath) : '';

  const installed = probe?.status === 'installed';
  // The badge already names the plain states; the note adds only what it does not say.
  const note = remoteBlocked ? remoteRefusal
    : probeState.kind === 'loading' ? t('tools.install.acpBridge.checking')
      : probeState.kind === 'error' ? probeState.error
        : installed ? latestNote
          : probe?.status === 'obsolete' ? t('tools.install.acpBridge.obsoleteTitle', { obsolete: obsoleteName })
            : probe?.status === 'missing' ? t('tools.install.acpBridge.missingDetail', { pkg: dependency.name })
              : probe?.status === 'manual' ? probe.detail || dependency.installHint : '';
  const extra = probe?.status === 'obsolete' ? t('tools.install.acpBridge.obsoleteDetail', { pkg: dependency.name })
    : installed && !probe?.managed && dependency.installer === 'npm' ? t(canUpdate ? 'tools.install.acpBridge.unmanagedNote' : 'tools.install.acpBridge.unmanagedNoteUpToDate')
      : probe?.status === 'missing' && probe.detail && probe.detail !== dependency.installHint ? probe.detail : '';
  const place = installed ? installedPath || installedFile : probe?.status === 'obsolete' ? obsoletePath : '';
  const hint = probe && !installed && !canMigrate && probe.status !== 'manual' ? dependency.installHint : '';

  return (
    <section
      className={styles.installItem}
      data-acp-bridge
      data-install-row="acp"
      data-acp-status={remoteBlocked ? 'remote_refused' : (probe?.status ?? probeState.kind)}
      aria-label={t('tools.install.acpBridge.aria')}
    >
      <div className={styles.installLine}>
        <strong className={styles.installName}>{t('tools.install.acpBridge.title')}</strong>
        {installed && <span className={styles.installVersions}>
          <span>{t('tools.install.currentVersion')}</span><strong>{currentVersion || t('tools.install.unknown')}</strong>
          {(behind || unknownCurrent) && <><Icon name="arrowRight" size={12} /><span>{t('tools.install.latestVersion')}</span><strong data-state={behind ? 'behind' : undefined}>{latest.version}</strong></>}
        </span>}
        {!behind && <span className={styles.installState} data-tone={statusTone}>{statusLabel}</span>}
        {probe && (installed || probe.status === 'obsolete') && <span className={styles.installMeta} title={place || undefined}>{t(probe.managed ? 'tools.install.acpBridge.sourceManaged' : 'tools.install.acpBridge.sourceSystem')}</span>}
        {probe && !installed && latest.state === 'ready' && <span className={styles.installMeta}>{t('tools.install.acpBridge.latestBadge', { latest: latest.version })}</span>}
        {note && <small className={styles.installHint} data-tone={probeState.kind === 'error' ? 'danger' : undefined} role={probeState.kind === 'loading' ? 'status' : undefined}>{note}</small>}
        {probe && !installed && latest.state === 'unknown' && <small className={styles.installHint}>{t('tools.install.acpBridge.latestUnavailable')}</small>}
        <span className={styles.installActions}>
          {!remoteBlocked && dependency.helpUrl && <ExternalLink href={dependency.helpUrl}>{t('tools.install.acpBridge.docsLink')}</ExternalLink>}
          {!remoteBlocked && probeState.kind === 'error' && <Button size="sm" variant="ghost" disabled={busy} icon={<Icon name="refresh" size={12} />} onClick={() => setProbeRetry(value => value + 1)}>{t('tools.install.acpBridge.retryProbe')}</Button>}
          {probe && probe.status !== 'manual' && latest.state === 'unknown' && <Button variant="ghost" size="sm" icon={<Icon name="refresh" size={12} />} onClick={() => setLatestRetry(value => value + 1)}>{t('tools.install.retryVersion')}</Button>}
          {canUninstall && <Button variant="ghost" size="sm" className={styles.acpBridgeDanger} disabled={busy} onClick={() => onMaintain('uninstall_acp', { from: currentVersion || null })}>{t('tools.install.acpBridge.actionUninstall')}</Button>}
          {probe?.status === 'missing' && canAutoManage && <Button size="sm" disabled={busy} onClick={() => onMaintain('install_acp', { target: targetVersion })}>{t('tools.install.acpBridge.actionInstall')}</Button>}
          {canMigrate && <Button size="sm" disabled={busy} onClick={() => onMaintain('migrate_acp', { from: currentVersion || null, target: targetVersion })}>{t('tools.install.acpBridge.actionMigrate')}</Button>}
          {canUpdate && <Button size="sm" disabled={busy} onClick={() => onMaintain('upgrade_acp', { from: currentVersion || null, target: targetVersion })}>{t('tools.install.acpBridge.actionUpdate')}</Button>}
        </span>
      </div>
      {extra && <p className={styles.installExtra}>{extra}</p>}
      {!remoteBlocked && <details className={styles.installMore}>
        <summary>{t('tools.install.acpBridge.details')}</summary>
        <div className={styles.installMoreBody}>
          <code className={styles.installPath} title={dependency.name}>{dependency.name}</code>
          {place && <code className={styles.installPath} title={place}>{place}</code>}
          {hint && <code className={styles.installPath} title={hint}>{hint}</code>}
        </div>
      </details>}
    </section>
  );
}
