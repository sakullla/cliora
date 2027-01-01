import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FlowGap, FlowPanel, FlowProgress, FlowRow, FlowRows, type FlowStep } from '../../components/FlowPanel';
import type { FocusFallback } from '../../components/useModalSurface';
import { Badge, Button, StatePanel } from '../../components/ui';
import { StatusBanner } from '../../components/StatusBanner';
import { errorMessage } from '../../lib/feedback';
import { isRemoteMcp, mcpTransportBadge } from '../../lib/mcp';
import { runQueue, type QueueStop } from '../../lib/taskQueue';
import type { McpProbeResult, McpTransport } from '../../types/resources';
import { McpProbeResultPanel } from './McpProbeResultPanel';
import styles from './McpProbePanel.module.css';

/** At most this many programs or connections are started at the same time. */
const PROBE_LIMIT = 2;

export type McpProbeItem = {
  key: string;
  name: string;
  transport: McpTransport;
  enabled: boolean;
  global: boolean;
  /** The masked command or address, as the list shows it. */
  summary: string;
  /** Changes with the saved entry. A result holds for the revision it was taken from, never for a later one. */
  revision: string;
};

type Entry = { state: 'waiting' | 'running' | 'done' | 'skipped' | 'stale'; revision: string; result: McpProbeResult | null };

export function failedProbe(transport: McpTransport, error: unknown, fallback: string): McpProbeResult {
  return {
    ok: false, transport, latencyMs: 0, tools: [], estimatedContextTokens: 0, estimatedContextIsApproximate: true,
    errorCategory: 'probe_error', error: errorMessage(error, fallback), stderrExcerpt: null, checkedAt: Math.floor(Date.now() / 1000),
  };
}

/** Probes several MCP connections after an explicit start: choose, see what will run, start, read each result. */
export function McpProbePanel({ open, items, unsupported, probe, onResult, onClose, fallbackFocus }: {
  open: boolean;
  items: McpProbeItem[];
  /** Why nothing can be probed here, for example on a remote host. */
  unsupported?: string;
  probe: (item: McpProbeItem) => Promise<McpProbeResult>;
  onResult: (item: McpProbeItem, result: McpProbeResult) => void;
  onClose: () => void;
  fallbackFocus?: FocusFallback;
}) {
  const { t } = useTranslation();
  const [step, setStep] = useState<FlowStep>('source');
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [entries, setEntries] = useState<ReadonlyMap<string, Entry>>(() => new Map());
  const [running, setRunning] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const stop = useRef<QueueStop | null>(null);
  const mounted = useRef(true);
  const latest = useRef(items); latest.current = items;
  const enabled = items.filter(item => item.enabled);
  const chosen = items.filter(item => selected.has(item.key));

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; if (stop.current) stop.current.stopped = true; }; }, []);
  useEffect(() => {
    // A queue that is still finishing keeps its progress on screen.
    if (!open || stop.current) return;
    setStep('source');
    setEntries(new Map());
    setExpanded(null);
    setSelected(new Set(latest.current.filter(item => item.enabled).map(item => item.key)));
  }, [open]);

  function toggle(key: string) {
    setSelected(current => { const next = new Set(current); if (!next.delete(key)) next.add(key); return next; });
  }
  const put = (key: string, entry: Entry) => { if (mounted.current) setEntries(current => new Map(current).set(key, entry)); };

  async function start(list: McpProbeItem[]) {
    if (stop.current || !list.length) return;
    const token: QueueStop = { stopped: false };
    stop.current = token;
    setRunning(true);
    setStopping(false);
    setStep('confirm');
    setEntries(current => { const next = new Map(current); for (const item of list) next.set(item.key, { state: 'waiting', revision: item.revision, result: null }); return next; });
    await runQueue(list, PROBE_LIMIT, token, async ({ key }) => {
      // The entry as it is saved now: a queued one may have changed while it waited.
      const item = latest.current.find(candidate => candidate.key === key);
      if (!item) return;
      put(key, { state: 'running', revision: item.revision, result: null });
      const result = await probe(item).catch(error => failedProbe(item.transport, error, t('tools.workspace.operationFailed')));
      if (latest.current.find(candidate => candidate.key === key)?.revision !== item.revision) {
        put(key, { state: 'stale', revision: item.revision, result: null });
        return;
      }
      put(key, { state: 'done', revision: item.revision, result });
      if (mounted.current) onResult(item, result);
    }, item => put(item.key, { state: 'skipped', revision: item.revision, result: null }));
    stop.current = null;
    if (!mounted.current) return;
    setRunning(false);
    setStopping(false);
    setStep('result');
  }
  function halt() {
    if (!stop.current) return;
    stop.current.stopped = true;
    setStopping(true);
  }
  function close() { halt(); onClose(); }

  const rows = items.flatMap(item => {
    const entry = entries.get(item.key);
    if (!entry) return [];
    const stale = entry.state === 'stale' || entry.state === 'done' && entry.revision !== item.revision;
    return [{ item, entry: stale ? { ...entry, state: 'stale' as const, result: null } : entry }];
  });
  const settled = rows.filter(({ entry }) => entry.state !== 'waiting' && entry.state !== 'running').length;
  const inFlight = rows.filter(({ entry }) => entry.state === 'running').map(({ item }) => item.name);
  const failed = rows.filter(({ entry }) => entry.result && !entry.result.ok).length;
  const passed = rows.filter(({ entry }) => entry.result?.ok).length;
  const programs = chosen.filter(item => !isRemoteMcp(item.transport));
  const addresses = chosen.filter(item => isRemoteMcp(item.transport));
  const planned = (list: McpProbeItem[]) => <ul className={styles.plan}>{list.map(item => <li key={item.key}><strong>{item.name}</strong><code>{item.summary}</code></li>)}</ul>;

  const footer = unsupported || !items.length
    ? <Button onClick={close}>{t('common.dialog.close')}</Button>
    : step === 'source' ? <>
      <Button onClick={close}>{t('common.dialog.cancel')}</Button>
      <FlowGap />
      <Button variant="primary" disabled={!chosen.length} onClick={() => setStep('preview')}>{t('tools.mcpProbe.batchPreview', { count: chosen.length })}</Button>
    </> : step === 'preview' ? <>
      <Button onClick={() => setStep('source')}>{t('common.flow.back')}</Button>
      <FlowGap />
      <Button variant="primary" data-mcp-probe-start="" disabled={!chosen.length} onClick={() => void start(chosen)}>{t('tools.mcpProbe.batchStart', { count: chosen.length })}</Button>
    </> : <>
      {!running && <Button onClick={() => setStep('source')}>{t('tools.mcpProbe.batchAgain')}</Button>}
      <FlowGap />
      <Button variant={running ? 'secondary' : 'primary'} onClick={close}>{t(running ? 'common.dialog.close' : 'common.flow.done')}</Button>
    </>;

  return <FlowPanel open={open} step={step} title={t('tools.mcpProbe.batchTitle')} hint={t('tools.mcpProbe.batchHint')} fallbackFocus={fallbackFocus} onClose={close} footer={footer}>
    {unsupported ? <StatePanel state="empty" icon="info" title={unsupported} detail={t('tools.mcpProbe.batchUnsupportedDetail')} />
      : !items.length ? <StatePanel state="empty" title={t('tools.mcpProbe.batchEmpty')} />
      : step === 'source' ? <>
        <StatusBanner tone="warning">{t('tools.mcpProbe.batchNotice')}</StatusBanner>
        <div className={styles.choose}>
          <span role="status">{t('tools.mcpProbe.batchSelected', { count: chosen.length, total: items.length })}</span>
          <Button size="sm" variant="ghost" disabled={!enabled.length} onClick={() => setSelected(new Set(enabled.map(item => item.key)))}>{t('tools.mcpProbe.batchEnabled', { count: enabled.length })}</Button>
          <Button size="sm" variant="ghost" onClick={() => setSelected(new Set(chosen.length === items.length ? [] : items.map(item => item.key)))}>{t(chosen.length === items.length ? 'tools.mcpProbe.batchNone' : 'tools.mcpProbe.batchAll')}</Button>
        </div>
        <ul className={styles.choices} aria-label={t('tools.mcpProbe.batchList')}>
          {items.map(item => <li key={item.key}><label className={styles.choice}>
            <input type="checkbox" checked={selected.has(item.key)} onChange={() => toggle(item.key)} />
            <span className={styles.choiceText}><strong>{item.name}</strong><code>{item.summary}</code></span>
            <Badge>{mcpTransportBadge(item.transport)}</Badge>
            {!item.enabled && <Badge>{t('tools.mcpProbe.batchDisabled')}</Badge>}
          </label></li>)}
        </ul>
      </> : step === 'preview' ? <>
        <StatusBanner tone="warning">{t('tools.mcpProbe.batchNotice')}</StatusBanner>
        {programs.length > 0 && <section className={styles.group}><h3>{t('tools.mcpProbe.batchPrograms', { count: programs.length })}</h3>{planned(programs)}</section>}
        {addresses.length > 0 && <section className={styles.group}><h3>{t('tools.mcpProbe.batchAddresses', { count: addresses.length })}</h3>{planned(addresses)}</section>}
      </> : <>
        {running
          ? <FlowProgress done={settled} total={rows.length} names={inFlight} stopping={stopping} onStop={halt} stopLabel={t('tools.mcpProbe.stopQueue')} />
          : <p className={styles.summary} role="status">{t('tools.mcpProbe.batchSummary', { passed, failed, rest: rows.length - passed - failed })}</p>}
        <FlowRows label={t('tools.mcpProbe.batchResults')}>
          {rows.map(({ item, entry }) => {
            const { result } = entry;
            const state = entry.state === 'done' ? result?.ok ? 'ok' : 'failed' : entry.state === 'stale' ? 'warning' : entry.state;
            const status = entry.state === 'done' ? t(result?.ok ? 'tools.mcpProbe.statusOk' : 'tools.mcpProbe.statusFailed') : t(`tools.mcpProbe.batchState.${entry.state}`);
            const shown = expanded === item.key && !!result;
            return <FlowRow key={item.key} data-mcp-probe-row={item.name} state={state} status={status} title={item.name}
              meta={result?.ok ? [t('tools.mcpProbe.latency', { ms: result.latencyMs }), t('tools.mcpProbe.toolsCount', { count: result.tools.length })].join(' · ') : undefined}
              reason={result && !result.ok && !shown ? result.error || t('tools.workspace.operationFailed') : undefined}
              actions={<>
                {result && <Button size="sm" variant="ghost" aria-expanded={shown} aria-label={`${t('tools.mcpProbe.batchDetails')} · ${item.name}`} onClick={() => setExpanded(shown ? null : item.key)}>{t('tools.mcpProbe.batchDetails')}</Button>}
                {!running && <Button size="sm" aria-label={`${t('tools.mcpProbe.reprobe')} · ${item.name}`} onClick={() => void start([item])}>{t('tools.mcpProbe.reprobe')}</Button>}
              </>}>
              {shown && <McpProbeResultPanel result={result} isGlobalScope={item.global} />}
            </FlowRow>;
          })}
        </FlowRows>
      </>}
  </FlowPanel>;
}
