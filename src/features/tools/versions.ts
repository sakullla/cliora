import { BoundedCache } from '../../lib/boundedCache';
import { acp, native } from '../../lib/native';

function versionParts(value: string) {
  return value.trim().replace(/^v/i, '').split('-')[0].split('.').map((part) => {
    const number = Number.parseInt(part, 10);
    return Number.isFinite(number) ? number : 0;
  });
}

const latestVersions = new BoundedCache<string, { request: Promise<string> }>(128, 300_000);
export function latestVersion(tool: string, version: string, fresh: boolean) {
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

const latestBridgeVersions = new BoundedCache<string, { request: Promise<string> }>(128, 300_000);
export function latestBridgeVersion(toolId: string, packageName: string, fresh: boolean) {
  const key = `${toolId}:${packageName}`;
  const cached = latestBridgeVersions.get(key);
  if (!fresh && cached) return cached.request;
  const request = acp.dependencyLatestVersion(toolId).catch(error => {
    if (latestBridgeVersions.get(key)?.request === request) latestBridgeVersions.delete(key);
    throw error;
  });
  latestBridgeVersions.set(key, { request });
  return request;
}

/** `unsupported`: no public source to ask. `unknown`: asked, no answer. Neither means up to date. */
export type LatestVersion = { state: 'loading' | 'ready' | 'unknown' | 'unsupported'; version: string };

export async function readLatest(request: Promise<unknown>): Promise<LatestVersion> {
  try {
    const value = await request;
    const version = typeof value === 'string' ? value.trim() : '';
    return version ? { state: 'ready', version } : { state: 'unknown', version: '' };
  } catch { return { state: 'unknown', version: '' }; }
}
