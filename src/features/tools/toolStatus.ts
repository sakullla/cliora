import { useCallback, useEffect, useRef, useState } from 'react';
import { BoundedCache } from '../../lib/boundedCache';
import { acp, native, nativeAvailable } from '../../lib/native';
import type { AdapterDescriptor } from '../../types/native';
import type { RemoteCliProbe } from '../../types/remote';
import { combineToolStatus, type BridgeVersion, type ToolStatus } from './toolStatusModel';
import { latestBridgeVersion, latestVersion, readLatest, type LatestVersion } from './versions';

const unsupported: LatestVersion = { state: 'unsupported', version: '' };
/** Background checks at a time: a long list must not crowd out what the open tool is reading. */
const WORKERS = 2;
const remembered = new BoundedCache<string, ToolStatus>(256, 300_000);

async function detectBridge(tool: AdapterDescriptor, targetId: string | null): Promise<BridgeVersion | null> {
  const dependency = tool.acp?.state !== 'unsupported' ? tool.acp?.entry?.dependency : undefined;
  if (!dependency || targetId && tool.acp?.remoteRefusal) return null;
  try {
    const probe = await acp.dependencyProbe(tool.id, targetId);
    const latest = probe.status !== 'installed' ? unsupported
      : dependency.installer === 'npm' ? await readLatest(latestBridgeVersion(tool.id, dependency.name, false)) : unsupported;
    return { status: probe.status, version: probe.version?.trim() ?? '', latest };
  } catch { return { status: 'error', version: '', latest: unsupported }; }
}

/** The home page's summary read: the backend answers it from its probe cache when it can. */
async function detectLocal(tool: AdapterDescriptor): Promise<ToolStatus> {
  const { probe, nativeContextError, recoveryNeeded } = await native.getRegisteredToolWorkspace(tool.id, 'global', undefined, true);
  const available = probe.installations.filter(item => item.status === 'available');
  const selected = available.find(item => item.path === probe.selectedPath) ?? available[0];
  const version = selected?.version?.trim() ?? '';
  const broken = !selected && probe.installations.length > 0 || !!nativeContextError || !!recoveryNeeded?.length;
  if (!selected || broken) return combineToolStatus({ installed: !!selected, broken, version, latest: unsupported, bridge: null });
  const latest = probe.latestVersionSupported === false ? unsupported : await readLatest(latestVersion(tool.id, version, false));
  return combineToolStatus({ installed: true, broken: false, version, latest, bridge: await detectBridge(tool, null) });
}

async function detectRemote(tool: AdapterDescriptor, targetId: string, probe: RemoteCliProbe | undefined): Promise<ToolStatus> {
  if (!probe) return { state: 'unknown', version: '' };
  if (!probe.installed) return combineToolStatus({ installed: false, broken: false, version: '', latest: unsupported, bridge: null });
  const text = probe.version?.trim() ?? '';
  const version = text.match(/\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?/)?.[0] ?? text;
  const latest = await readLatest(latestVersion(tool.id, version, false));
  return combineToolStatus({ installed: true, broken: false, version, latest, bridge: await detectBridge(tool, targetId) });
}

const missingKey = (host: string) => `cliora:tools-missing:${host}`;
function readMissing(host: string): Set<string> {
  try { const ids: unknown = JSON.parse(localStorage.getItem(missingKey(host)) ?? '[]'); return new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : []); } catch { return new Set(); }
}

/**
 * Status marks for the tool list. The open tool reports its own; the others are checked behind it,
 * two at a time, and kept for five minutes. `missing` changes only after a whole round (and is
 * remembered per host), so rows do not hop between the groups while results come in.
 */
export function useToolStatuses({ tools, host, identity, active, ready, current }: {
  tools: AdapterDescriptor[];
  /** `local` or the remote target id. */
  host: string;
  identity: string;
  active: boolean;
  /** The open tool finished its own read; background checks start after that. */
  ready: boolean;
  current: string;
}) {
  const [statuses, setStatuses] = useState<Record<string, ToolStatus>>(() => Object.fromEntries(tools.flatMap(tool => { const known = remembered.get(`${identity}|${tool.id}`); return known ? [[tool.id, known]] : []; })));
  const [missing, setMissing] = useState(() => readMissing(host));
  const [settled, setSettled] = useState(false);
  const [round, setRound] = useState(0);
  const [begun, setBegun] = useState(false);
  const currentTool = useRef(current); currentTool.current = current;
  useEffect(() => { if (ready) setBegun(true); }, [ready]);
  const ids = tools.map(tool => tool.id).join('|');

  const report = useCallback((toolId: string, status: ToolStatus) => {
    if (status.state !== 'checking' && status.state !== 'unknown') remembered.set(`${identity}|${toolId}`, status);
    setStatuses(previous => {
      const old = previous[toolId];
      if (old && (status.state === 'checking' || old.state === status.state && old.version === status.version)) return previous;
      return { ...previous, [toolId]: status };
    });
  }, [identity]);
  /** An installation changed: check this tool again even if it is no longer the open one. */
  const recheck = useCallback((toolId: string) => { remembered.delete(`${identity}|${toolId}`); setRound(value => value + 1); }, [identity]);

  useEffect(() => {
    if (!nativeAvailable || !active || !begun || tools.length < 2) return;
    let live = true;
    const controller = new AbortController();
    const sweep = (probes: Promise<Map<string, RemoteCliProbe>> | null, all: boolean) => {
      // The open tool goes last: by then its own header has usually answered.
      const queue = tools.filter(tool => all || !remembered.get(`${identity}|${tool.id}`)).sort((a, b) => Number(a.id === currentTool.current) - Number(b.id === currentTool.current));
      const worker = async () => {
        for (let tool = queue.shift(); live && tool; tool = queue.shift()) {
          if (!all && remembered.get(`${identity}|${tool.id}`)) continue;
          const id = tool.id;
          const status = await (probes ? probes.then(map => detectRemote(tool!, host, map.get(id))) : detectLocal(tool)).catch((): ToolStatus => ({ state: 'unknown', version: '' }));
          if (live) report(id, status);
        }
      };
      return Promise.all(Array.from({ length: WORKERS }, worker)).then(() => { if (live) setSettled(true); });
    };
    setSettled(false);
    if (host === 'local') void sweep(null, false);
    else {
      const index = (list: RemoteCliProbe[]) => new Map((Array.isArray(list) ? list : []).map(item => [item.toolId, item]));
      void sweep(native.probeRemoteClis(host, tools.map(tool => tool.id), {
        swr: true, signal: controller.signal,
        onRevalidated: list => { if (live) void sweep(Promise.resolve(index(list)), true); },
      }).then(index), false);
    }
    return () => { live = false; controller.abort(); };
  }, [ids, host, identity, active, begun, round, report]);

  useEffect(() => {
    if (!settled) return;
    setMissing(previous => {
      const next = new Set(tools.filter(({ id }) => { const state = statuses[id]?.state; return state === 'missing' || (!state || state === 'unknown' || state === 'checking') && previous.has(id); }).map(tool => tool.id));
      if (next.size === previous.size && [...next].every(id => previous.has(id))) return previous;
      try { localStorage.setItem(missingKey(host), JSON.stringify([...next])); } catch { /* The groups still work for this visit. */ }
      return next;
    });
  }, [settled, statuses, ids, host]);

  return { statuses, missing, report, recheck };
}
