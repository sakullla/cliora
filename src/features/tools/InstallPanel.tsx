import { BoundedCache } from '../../lib/boundedCache';
import { displayPath } from '../../lib/paths';
import type { ReactNode } from 'react';
import { ExternalLink } from '../../components/ExternalLink';
import { Badge, Button } from '../../components/ui';
import { Icon } from '../../components/Icon';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { native } from '../../lib/native';
import type { AcpCapability, ToolProbe } from '../../types/native';
import i18n from '../../i18n';
import { AcpBridgeSection, type AcpBridgeMaintenanceAction } from './AcpBridgeSection';
import styles from './ToolWorkspace.module.css';

function sourceLabel(source: string) {
  if (source === 'npm_shim') return 'npm';
  if (source === 'bun') return i18n.t('tools.install.sourceBun');
  if (source === 'native' || source === 'claude_native') return i18n.t('tools.install.sourceNative');
  return i18n.t('tools.install.sourceOther');
}

function fileName(path: string) {
  return path.split(/[\\/]/).pop() || path;
}

function isNative(source: string) {
  return source === 'native' || source === 'claude_native';
}

function isBunCommand(command: string | null | undefined) {
  return Boolean(command?.startsWith('bun '));
}

function versionParts(value: string) {
  return value.trim().replace(/^v/i, '').split('-')[0].split('.').map((part) => {
    const number = Number.parseInt(part, 10);
    return Number.isFinite(number) ? number : 0;
  });
}

const latestVersions = new BoundedCache<string, { request: Promise<string> }>(32, 300_000);
function latestVersion(tool: string, version: string, fresh: boolean) {
  // One release query per install line: a 1.x and a 2.x install ask different
  // packages, so the cache key carries the identified version.
  const key = `${tool}:${version}`;
  const cached = latestVersions.get(key);
  if (!fresh && cached) return cached.request;
  const request = native.cliLatestVersion(tool, version || undefined).catch(error => {
    if (latestVersions.get(key)?.request === request) latestVersions.delete(key);
    throw error;
  });
  latestVersions.set(key, { request });
  return request;
}

/** Negative when current is older than latest. */
export function compareVersions(current: string, latest: string) {
  const left = versionParts(current);
  const right = versionParts(latest);
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const delta = (left[index] ?? 0) - (right[index] ?? 0);
    if (delta) return delta;
  }
  const prerelease = (version: string) => version.split('+')[0].split('-').slice(1).join('-');
  const a = prerelease(current);
  const b = prerelease(latest);
  if (!a || !b) return a ? -1 : b ? 1 : 0;
  const aParts = a.split('.');
  const bParts = b.split('.');
  for (let index = 0; index < Math.max(aParts.length, bParts.length); index += 1) {
    if (aParts[index] === undefined) return -1;
    if (bParts[index] === undefined) return 1;
    if (aParts[index] === bParts[index]) continue;
    const aNumber = /^\d+$/.test(aParts[index]);
    const bNumber = /^\d+$/.test(bParts[index]);
    if (aNumber && bNumber) return Number(aParts[index]) - Number(bParts[index]);
    if (aNumber !== bNumber) return aNumber ? -1 : 1;
    return aParts[index] < bParts[index] ? -1 : 1;
  }
  return 0;
}

export function InstallPanel({ toolName, heading, probe, acp, remoteTargetId = null, acpRefreshToken = 0, customPath, busy, loading, collapsed = false, progress, onOpenChange, onCustomPath, onSavePath, onMaintain, onMaintainAcp, onUsePath }: {
  toolName: string;
  /** Keeps the panel to its one-line summary (the page shows another task); closes it if open. */
  collapsed?: boolean;
  /** A running or finished maintenance action, shown on the row it belongs to. */
  progress?: { target: 'cli' | 'acp'; node: ReactNode } | null;
  onOpenChange?: (open: boolean) => void;
  /** The CLI header (h2) shown in the summary in place of the plain name. */
  heading?: ReactNode;
  probe: Omit<ToolProbe, 'tool'> & { tool: string };
  acp?: AcpCapability;
  remoteTargetId?: string | null;
  acpRefreshToken?: number;
  customPath: string;
  busy: boolean;
  loading: boolean;
  onCustomPath: (value: string) => void;
  onSavePath: () => void;
  onMaintain: (action: 'install' | 'upgrade' | 'install_native' | 'uninstall_npm' | 'upgrade_major', source?: string, version?: string, target?: string) => void;
  onMaintainAcp?: (action: AcpBridgeMaintenanceAction, options?: { from?: string | null; target?: string }) => void;
  onUsePath: (path: string) => void;
}) {
  const { t } = useTranslation();
  const available = probe.installations.filter(item => item.status === 'available');
  const failed = probe.installations.filter(item => item.status !== 'available');
  const selected = available.find(item => item.path === probe.selectedPath) ?? available[0];
  const alternates = available.filter(item => item.path !== selected?.path);
  const hasNpm = available.some(item => item.source === 'npm_shim');
  const hasNative = available.some(item => isNative(item.source));
  const nativeChannel = Boolean(probe.nativeInstallCommand);
  const npmChannel = Boolean(probe.npmInstallCommand);
  // A native entry is distinct when the adapter's default install command is a
  // different channel (for example Bun). Where the default already is native,
  // the npm entry is the second choice, exactly as before.
  const nativeDistinct = nativeChannel && probe.installCommand !== probe.nativeInstallCommand;
  const multiple = Boolean(nativeChannel && npmChannel) || nativeDistinct;
  const preferNative = probe.installCommand === probe.nativeInstallCommand;
  const problems = probe.dependencies.filter(item => item.status !== 'found');
  const selectedVersion = selected?.version?.trim() ?? '';
  const [retry, setRetry] = useState(0);
  const [latest, setLatest] = useState<{ state: 'loading' | 'ready' | 'unknown' | 'unsupported'; version: string }>({ state: 'loading', version: '' });
  useEffect(() => {
    if (probe.latestVersionSupported === false) { setLatest({ state: 'unsupported', version: '' }); return; }
    let live = true;
    setLatest({ state: 'loading', version: '' });
    void latestVersion(probe.tool, selectedVersion, retry > 0).then((version) => {
      if (!live) return;
      const text = typeof version === 'string' ? version.trim() : '';
      setLatest(text ? { state: 'ready', version: text } : { state: 'unknown', version: '' });
    }).catch(() => { if (live) setLatest({ state: 'unknown', version: '' }); });
    return () => { live = false; };
  }, [probe.tool, selectedVersion, probe.latestVersionSupported, retry]);
  const currentVersion = selected?.version?.trim() ?? '';
  const behind = Boolean(selected && currentVersion && latest.state === 'ready' && compareVersions(currentVersion, latest.version) < 0);
  const current = !selected || latest.state !== 'ready' || !currentVersion ? false : compareVersions(currentVersion, latest.version) >= 0;
  // The lookup succeeded but this installation reports no version, so the two cannot be compared.
  const unknownCurrent = Boolean(selected && !currentVersion && latest.state === 'ready');
  const bunUpdate = selected?.source === 'bun' || isBunCommand(probe.upgradeCommand);
  const updateLabel = bunUpdate ? t('tools.install.updateBun') : multiple ? (selected && isNative(selected.source) ? t('tools.install.updateNative') : t('tools.install.updateNpm')) : t('tools.install.update');
  // 未安装时默认展开检测面板；安装完成后自动收敛，用户折叠后不再强制展开。
  const [startOpen] = useState(!selected && !collapsed);
  const panel = useRef<HTMLDetailsElement>(null);
  const wasInstalled = useRef(Boolean(selected));
  useEffect(() => { if (collapsed && panel.current?.open) panel.current.open = false; }, [collapsed]);
  useEffect(() => {
    const nowInstalled = Boolean(selected);
    if (!wasInstalled.current && nowInstalled && panel.current?.open) {
      panel.current.open = false;
    }
    wasInstalled.current = nowInstalled;
  }, [selected]);
  const latestNote = behind || unknownCurrent ? '' : current ? t('tools.install.upToDate') : latest.state === 'loading' ? t('tools.install.querying') : t(latest.state === 'unsupported' ? 'tools.install.unsupportedVersion' : 'tools.install.unavailable');
  const summary = !selected
    ? t('tools.install.notInstalled')
    : latest.state === 'ready'
      ? (behind || unknownCurrent ? t('tools.install.currentLatest', { current: currentVersion || t('tools.install.unknownVersion'), latest: latest.version }) : t('tools.install.currentUpToDate', { current: currentVersion }))
      : latest.state === 'loading'
        ? t('tools.install.checkingLatest', { current: currentVersion || t('tools.install.unknownVersion') })
        : t(latest.state === 'unsupported' ? 'tools.install.latestUnsupported' : 'tools.install.latestUnknown', { current: currentVersion || t('tools.install.unknownVersion') });
  const remoteInstall = probe.installCommand === 'remote';
  const target = latest.state === 'ready' ? latest.version : undefined;
  const canUpdate = Boolean(selected && probe.upgradeCommand && (behind || unknownCurrent || latest.state === 'unknown' || latest.state === 'unsupported'));
  return <details ref={panel} className={styles.pathControl} data-update={behind || undefined} data-missing={!selected || undefined} open={startOpen || undefined} onToggle={event => { if (event.target === event.currentTarget) onOpenChange?.(event.currentTarget.open); }}>
    <summary>
      {heading ?? <strong>{toolName}</strong>}
      {selected && <Badge className={styles.installSourceBadge} tone={behind ? 'warning' : probe.nativeWrites.state === 'supported' ? 'success' : 'neutral'} dot>{sourceLabel(selected.source)}</Badge>}
      <span className={styles.installSummaryText} data-state={behind ? 'behind' : current ? 'current' : undefined}>{selected || probe.nativeWrites.state === 'supported' ? summary : remoteInstall ? t('tools.install.notInstalled') : probe.nativeWrites.reason}</span>
      <span className={styles.diagnosticLabel}>{t('tools.install.label')}</span>
    </summary>
    <div className={styles.installBody}>
      <section className={styles.installItem} data-install-row="cli">
        <div className={styles.installLine}>
          <strong className={styles.installName}>{toolName}</strong>
          {selected ? <>
            <span className={styles.installVersions}>
              <span>{t('tools.install.currentVersion')}</span><strong>{currentVersion || t('tools.install.unknown')}</strong>
              {(behind || unknownCurrent) && <><Icon name="arrowRight" size={12} /><span>{t('tools.install.latestVersion')}</span><strong data-state={behind ? 'behind' : undefined}>{latest.version}</strong></>}
            </span>
            <Badge title={displayPath(selected.path)}>{sourceLabel(selected.source)}</Badge>
            {latestNote && <small className={styles.installHint}>{latestNote}</small>}
          </> : <>
            <Badge tone="warning">{t('tools.install.notInstalled')}</Badge>
            <small className={styles.installHint}>{remoteInstall ? t('tools.workspace.remoteInstallHint') : probe.nativeWrites.reason}</small>
          </>}
          <span className={styles.installActions}>
            {probe.installUrl && <ExternalLink href={probe.installUrl}>{t('tools.install.officialGuide')}</ExternalLink>}
            {selected && latest.state === 'unknown' && <Button variant="ghost" size="sm" icon={<Icon name="refresh" size={12} />} onClick={() => setRetry(value => value + 1)}>{t('tools.install.retryVersion')}</Button>}
            {!selected && multiple && <>
              <Button size="sm" variant={preferNative ? 'primary' : 'secondary'} disabled={busy} onClick={() => onMaintain('install_native', 'native', undefined, target)}>{t('tools.install.installNative')}</Button>
              {npmChannel
                ? <Button size="sm" variant={!preferNative ? 'primary' : 'secondary'} disabled={busy} onClick={() => onMaintain('install', 'npm_shim', undefined, target)}>{t('tools.install.installNpm')}</Button>
                : <Button size="sm" variant={!preferNative ? 'primary' : 'secondary'} disabled={busy} onClick={() => onMaintain('install', undefined, undefined, target)}>{isBunCommand(probe.installCommand) ? t('tools.install.installBun') : t('tools.install.install')}</Button>}
            </>}
            {!selected && !multiple && probe.installCommand && <Button size="sm" variant="primary" disabled={busy} onClick={() => onMaintain('install', undefined, undefined, target)}>{isBunCommand(probe.installCommand) ? t('tools.install.installBun') : t('tools.install.install')}</Button>}
            {selected && probe.majorUpgrade?.command && <Button size="sm" disabled={busy || loading} onClick={() => onMaintain('upgrade_major', selected.source, selected.version ?? undefined)}>{probe.majorUpgrade.label}</Button>}
            {canUpdate && <Button size="sm" variant="primary" disabled={busy || loading} onClick={() => onMaintain('upgrade', selected!.source, selected!.version ?? undefined, target)}>{updateLabel}</Button>}
          </span>
        </div>
        {progress?.target === 'cli' && progress.node}
        {(failed.length > 0 || (hasNpm && hasNative) || problems.length > 0 || Boolean(selected && !probe.majorUpgrade?.command && probe.majorUpgrade?.guidance)) && <div className={styles.installDiagnostics}>
        {failed.map(item => {
          const detailLine = item.detail?.trim() ?? '';
          const fullPath = displayPath(item.path);
          return <div className={styles.installFail} data-secondary={selected ? '' : undefined} key={item.path} title={detailLine ? `${fullPath}\n${detailLine}` : fullPath}>
            <Icon name="alert" size={14} />
            <div className={styles.installFailCopy}>
              <span className={styles.installFailTitle}>{t(selected ? 'tools.install.otherRunFailed' : 'tools.install.runFailed', { file: fileName(item.path) })}</span>
              <code className={styles.installFailPath}>{fullPath}</code>
              {detailLine && <small className={styles.installFailDetail}>{detailLine}</small>}
            </div>
          </div>;
        })}
        {hasNpm && hasNative && <p className={styles.installNote}><Icon name="info" size={14} /><span>{t('tools.install.duplicatesNote')}</span></p>}
        {problems.map(item => <p className={styles.installNote} key={item.name}><Icon name="alert" size={14} /><span>{item.name} {item.status === 'outdated' ? t('tools.install.outdated') : t('tools.install.missing')}{item.helpUrl && <ExternalLink href={item.helpUrl}>{t('tools.install.installLink')}</ExternalLink>}</span></p>)}
        {selected && !probe.majorUpgrade?.command && probe.majorUpgrade?.guidance && <p className={styles.installNote}><Icon name="info" size={14} /><span>{probe.majorUpgrade.guidance}</span></p>}
      </div>}
        <details className={styles.installMore} open={Boolean(customPath.trim()) || undefined}>
          <summary>{t('tools.install.moreOptions')}</summary>
          <div className={styles.installMoreBody}>
            {selected && <code className={styles.installPath} title={displayPath(selected.path)}>{displayPath(selected.path)}</code>}
            {alternates.map(item => <div className={styles.installRow} key={item.path}>
              <Badge>{sourceLabel(item.source)}</Badge>
              <span title={displayPath(item.path)}>{item.version ?? t('tools.install.unknownVersion')} · {displayPath(item.path)}</span>
              <Button size="sm" disabled={busy} title={t('tools.install.useTitle')} onClick={() => onUsePath(item.path)}>{t('tools.install.use')}</Button>
            </div>)}
            <div className={styles.pathCustomRow}>
              <input aria-label={t('tools.install.pathAria')} value={customPath} onChange={event => onCustomPath(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing && !busy) { event.preventDefault(); onSavePath(); } }} placeholder={t('tools.install.pathPlaceholder')} />
              <Button size="sm" disabled={busy} onClick={onSavePath}>{t('tools.install.saveAndRecheck')}</Button>
              {selected && multiple && !hasNative && <Button size="sm" disabled={busy} onClick={() => onMaintain('install_native', 'native', undefined, target)}>{t('tools.install.installNative')}</Button>}
            </div>
          </div>
        </details>
      </section>
      {acp && acp.state !== 'unsupported' && acp.entry?.dependency && onMaintainAcp && (
        <AcpBridgeSection
          key={`${probe.tool}:${remoteTargetId ?? 'local'}`}
          toolId={probe.tool}
          dependency={acp.entry.dependency}
          executable={acp.entry.executable}
          remoteTargetId={remoteTargetId}
          remoteRefusal={acp.remoteRefusal}
          busy={busy}
          refreshToken={acpRefreshToken}
          onMaintain={onMaintainAcp}
          progress={progress?.target === 'acp' ? progress.node : null}
        />
      )}
    </div>
  </details>;
}

