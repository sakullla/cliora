import { displayPath } from '../../lib/paths';
import type { ReactNode } from 'react';
import { ExternalLink } from '../../components/ExternalLink';
import { Badge, Button, FoldButton } from '../../components/ui';
import { Icon } from '../../components/Icon';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AcpCapability, ToolProbe } from '../../types/native';
import i18n from '../../i18n';
import { AcpBridgeSection, type AcpBridgeMaintenanceAction } from './AcpBridgeSection';
import { ToolHealthTrigger } from './ToolHealth';
import { combineToolStatus, isBehind, type BridgeVersion, type ToolStatus } from './toolStatusModel';
import { compareVersions, latestVersion, readLatest, type LatestVersion } from './versions';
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

/**
 * The rest of the header line: the installed version and one update entry. The entry updates directly when
 * exactly one thing is behind; its other half opens the installation rows (paths, packages, other sources,
 * uninstall, diagnostics) below. A maintenance run takes the place of the version, so starting one never
 * pushes the configurations down.
 */
export function InstallPanel({ toolName, broken = false, probe, acp, remoteTargetId = null, acpRefreshToken = 0, customPath, busy, busyReason = '', loading, collapsed = false, progress, running = false, onStatus, diagnostics, diagnosticsFor = '', diagnosticsFirst = false, openRequest = null, onCustomPath, onSavePath, onMaintain, onMaintainAcp, onUsePath }: {
  toolName: string;
  /** Keeps the panel to its one-line summary (the page shows another task); closes it if open. */
  collapsed?: boolean;
  /** A running or finished maintenance action. */
  progress?: ReactNode;
  /** The run is in flight; its start closes the rows it was started from. */
  running?: boolean;
  /** The files of this CLI need attention, whatever its version is. */
  broken?: boolean;
  /** The same reading the tool list shows for this CLI. */
  onStatus?: (status: ToolStatus) => void;
  /** The diagnostics dialog; its state is kept here because its button moves between the two places. */
  diagnostics?: (dialog: { open: boolean; onClose: () => void; openInstall: () => void }) => ReactNode;
  /** What the diagnostics are about; another tool or scope closes them. */
  diagnosticsFor?: string;
  /** Something needs attention: the diagnostics stand on the header line instead of inside the rows. */
  diagnosticsFirst?: boolean;
  /** External request (e.g. cross-CLI Doctor fix) to expand the installation rows for this tool. */
  openRequest?: { tool: string; token: number } | null;
  probe: Omit<ToolProbe, 'tool'> & { tool: string };
  acp?: AcpCapability;
  remoteTargetId?: string | null;
  acpRefreshToken?: number;
  customPath: string;
  busy: boolean;
  /** Why installing and updating have to wait, when it takes longer than a moment. */
  busyReason?: string;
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
  const [latest, setLatest] = useState<LatestVersion>({ state: 'loading', version: '' });
  useEffect(() => {
    if (probe.latestVersionSupported === false) { setLatest({ state: 'unsupported', version: '' }); return; }
    let live = true;
    setLatest({ state: 'loading', version: '' });
    void readLatest(latestVersion(probe.tool, selectedVersion, retry > 0)).then(value => { if (live) setLatest(value); });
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
  const bodyId = useId();
  const body = useRef<HTMLDivElement>(null);
  const fold = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(startOpen);
  const openRows = () => { setOpen(true); fold.current?.focus({ preventScroll: true }); };
  const appliedOpenToken = useRef(0);
  useEffect(() => {
    if (!openRequest || openRequest.tool !== probe.tool || appliedOpenToken.current === openRequest.token || collapsed) return;
    appliedOpenToken.current = openRequest.token;
    openRows();
  }, [openRequest, probe.tool, collapsed]);
  const [diagnosing, setDiagnosing] = useState(false);
  const diagnosticsButton = useRef<HTMLButtonElement>(null);
  useEffect(() => setDiagnosing(false), [diagnosticsFor]);
  useEffect(() => {
    if (!diagnosing) return;
    // The dialog returns the focus to the button that opened it. That one may have moved meanwhile, even
    // into the closed rows; then its new place takes the focus, or else the button that opens the rows.
    return () => { requestAnimationFrame(() => {
      if (document.activeElement && document.activeElement !== document.body) return;
      diagnosticsButton.current?.focus({ preventScroll: true });
      if (document.activeElement !== diagnosticsButton.current) fold.current?.focus({ preventScroll: true });
    }); };
  }, [diagnosing]);
  const wasInstalled = useRef(Boolean(selected));
  useEffect(() => { if (collapsed) setOpen(false); }, [collapsed]);
  useEffect(() => {
    if (!running) return;
    const inside = body.current?.contains(document.activeElement);
    setOpen(false);
    // The button that started the run is gone or hidden now; keep the keyboard on this line.
    if (inside || !document.activeElement || document.activeElement === document.body) fold.current?.focus({ preventScroll: true });
  }, [running]);
  useEffect(() => {
    const nowInstalled = Boolean(selected);
    if (!wasInstalled.current && nowInstalled) setOpen(false);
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
  const [bridge, setBridge] = useState<BridgeVersion | null>(null);
  const bridgeShown = Boolean(acp && acp.state !== 'unsupported' && acp.entry?.dependency && onMaintainAcp);
  const bridgeBehind = bridge?.status === 'installed' && isBehind(bridge.version, bridge.latest);
  const bridgePending = bridgeBehind || bridge?.status === 'obsolete';
  const status = combineToolStatus({ installed: Boolean(selected), broken: broken || !selected && failed.length > 0, version: currentVersion, latest, bridge: bridgeShown ? bridge ?? (acp?.remoteRefusal && remoteTargetId ? null : { status: 'loading', version: '', latest }) : null });
  const report = useRef(onStatus); report.current = onStatus;
  useEffect(() => { report.current?.(status); }, [status.state, status.version]);
  const versionLine = !selected && probe.nativeWrites.state !== 'supported' && !remoteInstall ? probe.nativeWrites.reason || summary : remoteInstall && !selected ? t('tools.install.notInstalled') : summary;
  const bridgeText = bridgePending ? `${t('tools.install.bridgeShort')} ${bridgeBehind ? `${bridge!.version} → ${bridge!.latest.version}` : t('tools.install.acpBridge.statusObsolete')}` : '';
  const full = [versionLine, selected && sourceLabel(selected.source), bridgeText, selected && displayPath(selected.path)].filter(Boolean).join('\n');
  const spoken = [(behind || bridgePending) && t('tools.install.canUpdate'), versionLine, bridgeText].filter(Boolean).join(' · ');
  // One entry whatever is behind: the CLI, its bridge or both. Two updates are chosen in the rows.
  const direct = behind && canUpdate && !bridgePending ? { label: t('tools.install.updateTo', { version: latest.version }), waits: busy || loading, run: () => onMaintain('upgrade', selected!.source, selected!.version ?? undefined, target) }
    : !behind && bridgeBehind && acp?.entry?.dependency?.installer ? { label: t('tools.install.acpBridge.actionUpdate'), waits: busy, run: () => onMaintainAcp?.('upgrade_acp', { from: bridge!.version || null, target: bridge!.latest.version }) }
      : bridgePending ? { label: behind ? t('tools.install.updateCount', { count: 2 }) : t('tools.install.reviewBridge'), waits: busy, run: openRows }
        : null;
  // What the version alone does not say. An update is named by the button beside it, if there is one.
  const note = !selected || direct ? ''
    : latest.state === 'loading' ? t('tools.install.noteChecking')
      : current ? t('tools.list.state.current')
        : behind || unknownCurrent ? t('tools.install.noteLatest', { latest: latest.version })
          : t(latest.state === 'unsupported' ? 'tools.install.noteUnsupported' : 'tools.install.noteUnknown');
  // While the rows are open they carry the update buttons, and a run shows its own progress.
  const entry = !open && !progress ? direct : null;
  const diagnosticsOnLine = diagnosticsFirst && !entry;
  const diagnosticsTrigger = diagnostics && <ToolHealthTrigger ref={diagnosticsButton} attention={diagnosticsFirst} labelled={!diagnosticsOnLine} onOpen={() => setDiagnosing(true)} />;
  return <>
    {progress ? <div className={styles.installProgress}>{progress}</div>
      : <div className={styles.installStatus} data-install-status data-state={status.state} role="group" aria-label={spoken} title={full}>
        {selected ? <><strong>{currentVersion || t('tools.install.unknownVersion')}</strong>{note && <span title={note}>{note}</span>}</> : <span title={versionLine}>{versionLine}</span>}
      </div>}
    <span className={styles.updateEntry} data-update-entry data-split={entry ? '' : undefined}>
      {entry && <Button size="sm" icon={<Icon name="arrowUp" size={14} />} disabled={entry.waits} title={`${toolName} · ${entry.label}\n${full}`} onClick={entry.run}>{entry.label}</Button>}
      {diagnosticsOnLine && diagnosticsTrigger}
      <FoldButton ref={fold} expanded={open} aria-controls={bodyId} title={t('tools.install.label')} data-compact={entry || progress ? '' : undefined} onClick={() => setOpen(value => !value)}><span className={entry || progress ? 'sr-only' : undefined}>{t('tools.install.label')}</span></FoldButton>
    </span>
    <div ref={body} id={bodyId} hidden={!open} className={styles.installBody} role="group" aria-label={t('tools.install.label')} aria-describedby={busyReason ? 'tools-install-waits' : undefined}>
      {busyReason && <p id="tools-install-waits" className={styles.installWaits}><Icon name="info" size={14} /><span>{busyReason}</span></p>}
      <section className={styles.installItem} data-install-row="cli">
        <div className={styles.installLine}>
          <strong className={styles.installName}>{toolName}</strong>
          {selected ? <>
            <span className={styles.installVersions}>
              <span>{t('tools.install.currentVersion')}</span><strong>{currentVersion || t('tools.install.unknown')}</strong>
              {(behind || unknownCurrent) && <><Icon name="arrowRight" size={12} /><span>{t('tools.install.latestVersion')}</span><strong data-state={behind ? 'behind' : undefined}>{latest.version}</strong></>}
            </span>
            <span className={styles.installMeta} title={displayPath(selected.path)}>{sourceLabel(selected.source)}</span>
            {latestNote && <small className={styles.installHint}>{latestNote}</small>}
          </> : <>
            <span className={styles.installState} data-tone="warning">{t('tools.install.notInstalled')}</span>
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
            {canUpdate && <Button size="sm" disabled={busy || loading} onClick={() => onMaintain('upgrade', selected!.source, selected!.version ?? undefined, target)}>{updateLabel}</Button>}
          </span>
        </div>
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
      {bridgeShown && acp?.entry?.dependency && onMaintainAcp && (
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
          onVersion={setBridge}
        />
      )}
      {diagnosticsTrigger && !diagnosticsOnLine && <div className={styles.installFoot}>{diagnosticsTrigger}</div>}
    </div>
    {diagnostics?.({ open: diagnosing, onClose: () => setDiagnosing(false), openInstall: openRows })}
  </>;
}
