import { displayPath } from '../../lib/paths';
import type { ReactNode } from 'react';
import { ExternalLink } from '../../components/ExternalLink';
import { Badge, Button } from '../../components/ui';
import { Icon } from '../../components/Icon';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AcpCapability, ToolProbe } from '../../types/native';
import i18n from '../../i18n';
import { useInterfaceDensity } from '../../lib/interfaceDensity';
import { AcpBridgeSection, type AcpBridgeMaintenanceAction } from './AcpBridgeSection';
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

/** How far the version line folds: everything, no bridge versions, no installed version, only what to do. */
const FOLDS = 3;

/**
 * Folds whole parts until the line fits, so a version is shown complete or not at all. `content` names
 * everything the line and its neighbours say. The room each fold needs is measured once per content and
 * density; after that a new width only compares numbers, and nothing is written unless the fold changes.
 * Set on the element directly: it must settle before a paint.
 */
function useFoldedLine(content: string) {
  const line = useRef<HTMLDivElement>(null);
  const { density } = useInterfaceDensity();
  useLayoutEffect(() => {
    const node = line.current;
    const head = node?.parentElement;
    if (!node || !head) return;
    // The headings change their width with the fold and must not call back.
    const beside = [...head.children].filter(other => other !== node && !/^H\d$/.test(other.tagName)) as HTMLElement[];
    let needs: number[] | null = null;
    let measured = '';
    let last = '';
    const measure = () => {
      const gap = parseFloat(getComputedStyle(node).columnGap) || 0;
      const current = node.dataset.fold;
      const widths = Array.from({ length: FOLDS + 1 }, (_, fold) => {
        node.dataset.fold = String(fold);
        // A sentence ends in an ellipsis; it never asks for room.
        const parts = ([...node.children] as HTMLElement[]).filter(part => part.offsetWidth);
        return parts.reduce((sum, part) => sum + (part.classList.contains(styles.installSentence) ? 0 : part.getBoundingClientRect().width), gap * Math.max(0, parts.length - 1));
      });
      if (current === undefined) delete node.dataset.fold; else node.dataset.fold = current;
      return widths;
    };
    const fit = () => {
      if (!node.clientWidth) return;
      const look = `${document.documentElement.dataset.density ?? ''}|${getComputedStyle(node).fontSize}`;
      const sizes = [look, head.clientWidth, ...beside.map(other => other.offsetWidth)].join('|');
      if (sizes === last) return;
      last = sizes;
      if (!needs || measured !== look) { needs = measure(); measured = look; }
      const folded = node.dataset.fold === String(FOLDS);
      const room = node.getBoundingClientRect().width;
      // At the last fold the line keeps its own width and the CLI name gives way: room is free only beyond that.
      let fold = folded && room <= needs[FOLDS] + 1 ? FOLDS : needs.findIndex(need => need <= room + .5);
      if (fold < 0) fold = FOLDS;
      if (node.dataset.fold !== String(fold)) node.dataset.fold = String(fold);
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(head);
    for (const other of beside) observer.observe(other);
    return () => observer.disconnect();
  }, [content, density]);
  return line;
}

/**
 * One line of the page header: the versions, a direct update when there is exactly one, and the switch
 * that opens the installation rows (paths, packages, other sources, uninstall) below. A maintenance run
 * takes the place of the versions, so starting one never pushes the configurations down.
 */
export function InstallPanel({ toolName, broken = false, probe, acp, remoteTargetId = null, acpRefreshToken = 0, customPath, busy, busyReason = '', loading, collapsed = false, progress, running = false, onStatus, onCustomPath, onSavePath, onMaintain, onMaintainAcp, onUsePath }: {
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
  const panel = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(startOpen);
  const wasInstalled = useRef(Boolean(selected));
  useEffect(() => { if (collapsed && panel.current?.open) panel.current.open = false; }, [collapsed]);
  useEffect(() => {
    if (!running) return;
    const details = panel.current;
    if (!details) return;
    const inside = details.contains(document.activeElement);
    details.open = false;
    // The button that started the run is gone or hidden now; keep the keyboard on this line.
    if (inside || !document.activeElement || document.activeElement === document.body) details.querySelector('summary')?.focus({ preventScroll: true });
  }, [running]);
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
  const [bridge, setBridge] = useState<BridgeVersion | null>(null);
  const bridgeShown = Boolean(acp && acp.state !== 'unsupported' && acp.entry?.dependency && onMaintainAcp);
  const bridgeBehind = bridge?.status === 'installed' && isBehind(bridge.version, bridge.latest);
  const bridgePending = bridgeBehind || bridge?.status === 'obsolete';
  const status = combineToolStatus({ installed: Boolean(selected), broken: broken || !selected && failed.length > 0, version: currentVersion, latest, bridge: bridgeShown ? bridge ?? (acp?.remoteRefusal && remoteTargetId ? null : { status: 'loading', version: '', latest }) : null });
  const report = useRef(onStatus); report.current = onStatus;
  useEffect(() => { report.current?.(status); }, [status.state, status.version]);
  const versionLine = !selected && probe.nativeWrites.state !== 'supported' && !remoteInstall ? probe.nativeWrites.reason || summary : remoteInstall && !selected ? t('tools.install.notInstalled') : summary;
  // `data-until` names the last fold a part is still shown at. The arrow stays: “→ 2.1.0” reads as the version to come.
  const pair = (from: string, to: string, until: number, latestUntil = until) => <span className={styles.versionPair} data-until={latestUntil}><span data-until={until}>{from}</span><Icon name="arrowRight" size={12} /><strong>{to}</strong></span>;
  const bridgeText = bridgePending ? `${t('tools.install.bridgeShort')} ${bridgeBehind ? `${bridge!.version} → ${bridge!.latest.version}` : t('tools.install.acpBridge.statusObsolete')}` : '';
  const full = [versionLine, bridgeText, selected && displayPath(selected.path)].filter(Boolean).join('\n');
  const spoken = [(behind || bridgePending) && t('tools.install.canUpdate'), versionLine, bridgeText].filter(Boolean).join(' · ');
  // The installed version stays when the words around it go.
  const at = currentVersion ? versionLine.indexOf(currentVersion) : -1;
  const direct = behind && canUpdate && !bridgePending ? <Button size="sm" disabled={busy || loading} onClick={() => onMaintain('upgrade', selected!.source, selected!.version ?? undefined, target)}>{updateLabel}</Button>
    : !behind && bridgeBehind && acp?.entry?.dependency?.installer ? <Button size="sm" disabled={busy} onClick={() => onMaintainAcp?.('upgrade_acp', { from: bridge!.version || null, target: bridge!.latest.version })}>{t('tools.install.acpBridge.actionUpdate')}</Button>
    : behind && bridgePending ? <Button size="sm" disabled={busy} onClick={() => { const details = panel.current; if (!details) return; details.open = true; details.querySelector('summary')?.focus({ preventScroll: true }); }}>{t('tools.install.updateCount', { count: 2 })}</Button>
    : null;
  const line = useFoldedLine(JSON.stringify([i18n.language, toolName, spoken, behind, bridgePending, bridgeBehind, selected?.source, !!progress, open, !!direct, updateLabel]));
  return <>
    {/* The open rows state the versions themselves. */}
    {progress ? <div className={styles.installProgress}>{progress}</div> : open ? <div className={styles.installStatus} /> : <div ref={line} className={styles.installStatus} data-install-status data-state={status.state} role="group" aria-label={spoken} title={full}>
      {/* "Can be updated" is said once for the CLI and its bridge; the versions say which, and the badge does once they are folded. */}
      {(behind || bridgePending) && <Badge tone="warning"><Icon name="arrowUp" size={11} strokeWidth={2.4} /><span data-until={bridgePending ? 2 : undefined}>{t('tools.install.canUpdate')}</span>{bridgePending && <span data-from="3">{behind ? t('tools.install.canUpdateCount', { count: 2 }) : t('tools.install.canUpdateBridge')}</span>}</Badge>}
      {behind ? <span className={styles.installSummaryText} data-until="2">{pair(currentVersion, latest.version, 1, 2)}</span>
        : at < 0 ? <span className={styles.installSentence} data-until={bridgePending ? 1 : undefined}>{versionLine}</span>
        : <span className={styles.installSummaryText} data-until={bridgePending ? 1 : 2}><span><span data-until="1">{versionLine.slice(0, at)}</span>{currentVersion}<span data-until="1">{versionLine.slice(at + currentVersion.length)}</span></span></span>}
      {selected && !behind && !bridgePending && <span className={styles.installSource} data-until="0">{sourceLabel(selected.source)}</span>}
      {bridgePending && <span className={styles.installSummaryText} data-until="2">{t('tools.install.bridgeShort')} {bridgeBehind ? pair(bridge!.version, bridge!.latest.version, 0) : <span data-until="0">{t('tools.install.acpBridge.statusObsolete')}</span>}</span>}
    </div>}
    <span className={styles.installDirect}>{!open && !progress && direct}</span>
    <details ref={panel} className={styles.pathControl} data-update={behind || undefined} data-missing={!selected || undefined} open={startOpen || undefined} onToggle={event => { if (event.target === event.currentTarget) setOpen(event.currentTarget.open); }}>
    <summary><span className={styles.diagnosticLabel}>{t('tools.install.label')}</span></summary>
    <div className={styles.installBody} role="group" aria-label={t('tools.install.label')} aria-describedby={busyReason ? 'tools-install-waits' : undefined}>
      {busyReason && <p id="tools-install-waits" className={styles.installWaits}><Icon name="info" size={14} /><span>{busyReason}</span></p>}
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
    </div>
  </details>
  </>;
}
