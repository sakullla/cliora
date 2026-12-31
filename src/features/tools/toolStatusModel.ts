import type { RegisteredToolWorkspace } from '../../types/native';
import { compareVersions, type LatestVersion } from './versions';

/**
 * What the tool list says about one CLI. `checking` and `unknown` (the check failed) are never shown
 * as up to date, and neither is `unverified`: installed, but the newest version could not be confirmed.
 */
export type ToolState = 'checking' | 'unknown' | 'missing' | 'problem' | 'update' | 'unverified' | 'current';
export type ToolStatus = { state: ToolState; version: string };

export type BridgeVersion = {
  status: 'loading' | 'error' | 'missing' | 'manual' | 'obsolete' | 'installed';
  version: string;
  latest: LatestVersion;
};

export const isBehind = (version: string, latest: LatestVersion) => !!version && latest.state === 'ready' && compareVersions(version, latest.version) < 0;

/** Something about this CLI needs a person: its files, its record or what it depends on. */
export function toolNeedsAttention({ probe, appliedFileState, nativeContextError, recoveryNeeded }: Pick<RegisteredToolWorkspace, 'probe' | 'appliedFileState' | 'nativeContextError' | 'recoveryNeeded'>) {
  const selected = probe.installations.find(item => item.path === probe.selectedPath);
  return selected?.status !== 'available' || appliedFileState === 'changed' || (probe.dependencies ?? []).some(item => item.status !== 'found') || !!nativeContextError || !!recoveryNeeded?.length;
}

/** The header line and the tool list read this one rule, so they cannot disagree about a CLI. */
export function combineToolStatus({ installed, broken, version, latest, bridge }: {
  installed: boolean;
  /** An installation was found but does not run, or its files need attention. */
  broken: boolean;
  version: string;
  latest: LatestVersion;
  bridge: BridgeVersion | null;
}): ToolStatus {
  if (broken) return { state: 'problem', version };
  if (!installed) return { state: 'missing', version: '' };
  if (isBehind(version, latest) || bridge?.status === 'obsolete' || bridge?.status === 'installed' && isBehind(bridge.version, bridge.latest)) return { state: 'update', version };
  if (latest.state === 'loading' || bridge?.status === 'loading' || bridge?.status === 'installed' && bridge.latest.state === 'loading') return { state: 'checking', version };
  const bridgeSure = !bridge || bridge.status === 'missing' || bridge.status === 'manual' || bridge.status === 'installed' && !!bridge.version && bridge.latest.state === 'ready';
  return { state: version && latest.state === 'ready' && bridgeSure ? 'current' : 'unverified', version };
}

export const needsAttention = (status: ToolStatus | undefined) => status?.state === 'update' || status?.state === 'problem';

/** Past this many tools the list offers search and the attention filter. */
export const MANY_TOOLS = 10;

/**
 * The rows to show, in the managed order. Only the installation decides the group; update and error
 * states mark a row and never move it. The attention filter keeps the open tool in place.
 */
export function toolGroups<T extends { id: string; name: string }>(tools: readonly T[], { missing, statuses, query = '', attentionOnly = false, current }: {
  missing: ReadonlySet<string>;
  statuses: Readonly<Record<string, ToolStatus>>;
  query?: string;
  attentionOnly?: boolean;
  current: string;
}): { installed: T[]; missing: T[] } {
  const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const shown = tools.filter(tool => words.every(word => `${tool.name} ${tool.id}`.toLocaleLowerCase().includes(word))
    && (!attentionOnly || tool.id === current || needsAttention(statuses[tool.id])));
  return { installed: shown.filter(tool => !missing.has(tool.id)), missing: shown.filter(tool => missing.has(tool.id)) };
}
