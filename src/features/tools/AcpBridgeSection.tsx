import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ExternalLink } from '../../components/ExternalLink';
import { Icon } from '../../components/Icon';
import { Badge, Button } from '../../components/ui';
import i18n from '../../i18n';
import { BoundedCache } from '../../lib/boundedCache';
import { acp, nativeAvailable } from '../../lib/native';
import { displayPath } from '../../lib/paths';
import type { AcpDependency, AcpDependencyProbe } from '../../types/native';
import { compareVersions } from './InstallPanel';
import styles from './ToolWorkspace.module.css';

export type AcpBridgeMaintenanceAction = 'install_acp' | 'upgrade_acp' | 'uninstall_acp' | 'migrate_acp';

export type AcpBridgeSectionProps = {
  toolId: string;
  dependency: AcpDependency;
  executable: string;
  remoteTargetId: string | null;
  remoteRefusal?: string;
  busy: boolean;
  refreshToken: number;
  onMaintain: (action: AcpBridgeMaintenanceAction, options?: { from?: string | null; target?: string }) => void;
};

type ProbeState =
  | { kind: 'loading' }
  | { kind: 'ready'; probe: AcpDependencyProbe }
  | { kind: 'error'; error: string };

type LatestState = { state: 'loading' | 'ready' | 'unknown' | 'unsupported'; version: string };

const latestAcpVersions = new BoundedCache<string, { request: Promise<string> }>(32, 300_000);

function fetchLatestAcpVersion(toolId: string, packageName: string, fresh: boolean) {
  const key = `${toolId}:${packageName}`;
  const cached = latestAcpVersions.get(key);
  if (!fresh && cached) return cached.request;
  const request = acp.dependencyLatestVersion(toolId).catch(error => {
    if (latestAcpVersions.get(key)?.request === request) latestAcpVersions.delete(key);
    throw error;
  });
  latestAcpVersions.set(key, { request });
  return request;
}

function fileName(path: string) {
  return path.split(/[\\/]/).pop() || path;
}

function readErrorMessage(failure: unknown) {
  if (failure && typeof failure === 'object' && 'message' in failure && typeof failure.message === 'string' && failure.message.trim()) {
    return failure.message;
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
  onMaintain,
}: AcpBridgeSectionProps) {
  const { t } = useTranslation();
  const [probeState, setProbeState] = useState<ProbeState>({ kind: 'loading' });
  const [probeRetry, setProbeRetry] = useState(0);
  const [latestRetry, setLatestRetry] = useState(0);
  const [latest, setLatest] = useState<LatestState>(() => (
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
    void fetchLatestAcpVersion(toolId, dependency.name, latestRetry > 0)
      .then(version => {
        if (!live) return;
        const text = typeof version === 'string' ? version.trim() : '';
        setLatest(text ? { state: 'ready', version: text } : { state: 'unknown', version: '' });
      })
      .catch(() => {
        if (live) setLatest({ state: 'unknown', version: '' });
      });
    return () => { live = false; };
  }, [toolId, dependency.name, dependency.installer, remoteBlocked, latestRetry]);

  const probe = probeState.kind === 'ready' ? probeState.probe : null;
  const currentVersion = probe?.version?.trim() ?? '';
  const behind = Boolean(probe?.status === 'installed' && currentVersion && latest.state === 'ready' && compareVersions(currentVersion, latest.version) < 0);
  const upToDate = Boolean(probe?.status === 'installed' && currentVersion && latest.state === 'ready' && compareVersions(currentVersion, latest.version) >= 0);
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
          ? (behind ? 'warning' : 'success')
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
          ? (behind ? t('tools.install.acpBridge.statusUpdateAvailable') : t('tools.install.acpBridge.statusInstalled'))
          : probe?.status === 'obsolete'
            ? t('tools.install.acpBridge.statusObsolete')
            : probe?.status === 'manual'
              ? t('tools.install.acpBridge.statusManual')
              : t('tools.install.acpBridge.statusMissing');

  const latestNote = behind
    ? t('tools.install.acpBridge.canUpdate', { latest: latest.version })
    : upToDate
      ? t('tools.install.upToDate')
      : latest.state === 'ready' && !currentVersion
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

  return (
    <section
      className={styles.acpBridge}
      data-acp-bridge
      data-acp-status={remoteBlocked ? 'remote_refused' : (probe?.status ?? probeState.kind)}
      aria-label={t('tools.install.acpBridge.aria')}
    >
      <div className={styles.acpBridgeHead}>
        <div className={styles.acpBridgeTitle}>
          <Icon name="plug" size={14} />
          <strong>{t('tools.install.acpBridge.title')}</strong>
          <code className={styles.acpBridgePackage} title={dependency.name}>{dependency.name}</code>
        </div>
        <div className={styles.acpBridgeBadges}>
          {probe && (probe.status === 'installed' || probe.status === 'obsolete') && (
            <Badge tone="neutral">
              {t(probe.managed ? 'tools.install.acpBridge.sourceManaged' : 'tools.install.acpBridge.sourceSystem')}
            </Badge>
          )}
          <Badge tone={statusTone} dot>{statusLabel}</Badge>
        </div>
      </div>

      {remoteBlocked ? (
        <div className={styles.acpBridgeStatusRow}>
          <div className={styles.acpBridgeStatusCopy}>
            <span>{remoteRefusal}</span>
          </div>
        </div>
      ) : probeState.kind === 'loading' ? (
        <p className={styles.acpBridgeLoading} role="status">{t('tools.install.acpBridge.checking')}</p>
      ) : probeState.kind === 'error' ? (
        <>
          <div className={styles.acpBridgeStatusRow} data-tone="danger">
            <div className={styles.acpBridgeStatusCopy}>
              <span>{probeState.error}</span>
            </div>
            <Button size="sm" variant="ghost" disabled={busy} icon={<Icon name="refresh" size={12} />} onClick={() => setProbeRetry(value => value + 1)}>
              {t('tools.install.acpBridge.retryProbe')}
            </Button>
          </div>
          {dependency.helpUrl && (
            <div className={styles.acpBridgeActions}>
              <ExternalLink href={dependency.helpUrl}>{t('tools.install.acpBridge.docsLink')}</ExternalLink>
            </div>
          )}
        </>
      ) : probe ? (
        <>
          {probe.status === 'installed' && (
            <div className={styles.release}>
              <div className={styles.releaseCard}>
                <div className={styles.releaseHead}>
                  <span>{t('tools.install.currentVersion')}</span>
                  <Badge className={styles.releaseChannel}>
                    {t(probe.managed ? 'tools.install.acpBridge.sourceManaged' : 'tools.install.acpBridge.sourceSystem')} · {installedFile}
                  </Badge>
                </div>
                <strong className={styles.releaseVersion}>{currentVersion || t('tools.install.unknown')}</strong>
                <small className={styles.releasePath} title={installedPath || installedFile}>{installedPath || installedFile}</small>
              </div>
              <div className={styles.releaseCard} data-state={behind ? 'behind' : upToDate ? 'current' : undefined}>
                <div className={styles.releaseHead}>
                  <span>{t('tools.install.latestVersion')}</span>
                  {latest.state === 'unknown' && (
                    <Button variant="ghost" size="sm" className={styles.retryVersionBtn} icon={<Icon name="refresh" size={12} />} onClick={() => setLatestRetry(value => value + 1)}>
                      {t('tools.install.retryVersion')}
                    </Button>
                  )}
                </div>
                <strong className={styles.releaseVersion}>
                  {latest.state === 'ready'
                    ? latest.version
                    : latest.state === 'loading'
                      ? '…'
                      : t(latest.state === 'unsupported' ? 'tools.install.officialVersion' : 'tools.install.notFound')}
                </strong>
                <small title={latestNote}>{latestNote}</small>
              </div>
            </div>
          )}

          {probe.status === 'obsolete' && (
            <div className={styles.acpBridgeStatusRow} data-tone="warning">
              <div className={styles.acpBridgeStatusCopy}>
                <strong>{t('tools.install.acpBridge.obsoleteTitle', { obsolete: obsoleteName })}</strong>
                <span>{t('tools.install.acpBridge.obsoleteDetail', { pkg: dependency.name })}</span>
                {obsoletePath && <code title={obsoletePath}>{obsoletePath}</code>}
                {!canMigrate && dependency.installHint && <code title={dependency.installHint}>{dependency.installHint}</code>}
              </div>
              <div className={styles.acpBridgeLatestMeta}>
                {latest.state === 'ready' && <Badge tone="neutral">{t('tools.install.acpBridge.latestBadge', { latest: latest.version })}</Badge>}
                {latest.state === 'unknown' && (
                  <>
                    <span>{t('tools.install.acpBridge.latestUnavailable')}</span>
                    <Button variant="ghost" size="sm" className={styles.retryVersionBtn} icon={<Icon name="refresh" size={12} />} onClick={() => setLatestRetry(value => value + 1)}>
                      {t('tools.install.retryVersion')}
                    </Button>
                  </>
                )}
              </div>
            </div>
          )}

          {probe.status === 'missing' && (
            <div className={styles.acpBridgeStatusRow}>
              <div className={styles.acpBridgeStatusCopy}>
                <strong>{t('tools.install.acpBridge.missingTitle')}</strong>
                <span>{t('tools.install.acpBridge.missingDetail', { pkg: dependency.name })}</span>
                {probe.detail && probe.detail !== dependency.installHint && <span>{probe.detail}</span>}
                {dependency.installHint && <code title={dependency.installHint}>{dependency.installHint}</code>}
              </div>
              <div className={styles.acpBridgeLatestMeta}>
                {latest.state === 'ready' && <Badge tone="neutral">{t('tools.install.acpBridge.latestBadge', { latest: latest.version })}</Badge>}
                {latest.state === 'unknown' && (
                  <>
                    <span>{t('tools.install.acpBridge.latestUnavailable')}</span>
                    <Button variant="ghost" size="sm" className={styles.retryVersionBtn} icon={<Icon name="refresh" size={12} />} onClick={() => setLatestRetry(value => value + 1)}>
                      {t('tools.install.retryVersion')}
                    </Button>
                  </>
                )}
              </div>
            </div>
          )}

          {probe.status === 'manual' && (
            <div className={styles.acpBridgeStatusRow}>
              <div className={styles.acpBridgeStatusCopy}>
                <strong>{t('tools.install.acpBridge.manualTitle')}</strong>
                <span>{probe.detail || dependency.installHint}</span>
              </div>
            </div>
          )}

          {probe.status === 'installed' && !probe.managed && dependency.installer === 'npm' && (
            <p className={styles.installNote}>
              <Icon name="info" size={14} />
              <span>{t(canUpdate ? 'tools.install.acpBridge.unmanagedNote' : 'tools.install.acpBridge.unmanagedNoteUpToDate')}</span>
            </p>
          )}

          <div className={styles.acpBridgeActions}>
            {probe.status === 'missing' && canAutoManage && (
              <Button variant="primary" size="sm" disabled={busy} onClick={() => onMaintain('install_acp', { target: targetVersion })}>
                {t('tools.install.acpBridge.actionInstall')}
              </Button>
            )}
            {canMigrate && (
              <Button variant="primary" size="sm" disabled={busy} onClick={() => onMaintain('migrate_acp', { from: currentVersion || null, target: targetVersion })}>
                {t('tools.install.acpBridge.actionMigrate')}
              </Button>
            )}
            {canUpdate && (
              <Button variant={behind ? 'primary' : 'secondary'} size="sm" disabled={busy} onClick={() => onMaintain('upgrade_acp', { from: currentVersion || null, target: targetVersion })}>
                {t('tools.install.acpBridge.actionUpdate')}
              </Button>
            )}
            {canUninstall && (
              <Button variant="ghost" size="sm" className={styles.acpBridgeDanger} disabled={busy} onClick={() => onMaintain('uninstall_acp', { from: currentVersion || null })}>
                {t('tools.install.acpBridge.actionUninstall')}
              </Button>
            )}
            {dependency.helpUrl && (
              <ExternalLink href={dependency.helpUrl}>{t('tools.install.acpBridge.docsLink')}</ExternalLink>
            )}
          </div>
        </>
      ) : null}
    </section>
  );
}
