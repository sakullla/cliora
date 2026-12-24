import { useCallback, useRef, useState } from 'react';
import i18n from '../../i18n';
import { getRemoteHostPlatform, native } from '../../lib/native';
import type { RemotePathStyle, RemoteProject } from '../../types/remote';
import { RemoteFolderPicker } from './RemoteFolderPicker';
import {
  detectRemotePathStyle,
  isRemoteRoot,
  normalizeRemotePath,
  remoteBaseName,
  remoteJoin,
  remoteParent,
  remoteStartPath,
  sameRemotePath,
} from './remotePath';

export { normalizeRemotePath, remoteBaseName, remoteJoin, remoteParent, remoteStartPath };

/**
 * A remote session always runs inside a saved remote project: the session index and reattachment
 * key on it. Picking a folder reuses the record for that host and path, or adds one named after the
 * folder, the same way adding a local project takes the folder name.
 */
export async function ensureRemoteProject(targetId: string, path: string, toolId?: string | null, known: RemoteProject[] = []): Promise<RemoteProject> {
  const platform = getRemoteHostPlatform(targetId);
  const style = detectRemotePathStyle(path, platform);
  const clean = normalizeRemotePath(path, style);
  const match = (items: RemoteProject[]) => items.find((item) => item.targetId === targetId && sameRemotePath(item.path, clean, style));
  const existing = match(known) ?? match(await native.listRemoteProjects(targetId).catch(() => [] as RemoteProject[]));
  if (existing) return existing;
  return native.saveRemoteProject({ id: '', targetId, name: remoteBaseName(clean, style) || i18n.t('home.remote.defaultName'), path: clean, preferredTool: toolId || null, updatedAt: 0 });
}

/**
 * Saved folders on a host that the host says are gone. Each parent is listed once (folders saved
 * side by side cost one read); a parent that cannot be read proves nothing, so its folders stay.
 */
export async function missingRemoteProjects(targetId: string, projects: RemoteProject[]): Promise<Set<string>> {
  const platform = getRemoteHostPlatform(targetId);
  const byParent = new Map<string, { parent: string; style: RemotePathStyle; children: RemoteProject[] }>();
  for (const project of projects) {
    if (project.targetId !== targetId || !project.path) continue;
    const style = detectRemotePathStyle(project.path, platform);
    if (isRemoteRoot(project.path, style)) continue;
    const parent = remoteParent(project.path, style);
    const groupKey = `${style}:${style === 'windows' ? parent.toLowerCase() : parent}`;
    const existing = byParent.get(groupKey);
    if (existing) existing.children.push(project);
    else byParent.set(groupKey, { parent, style, children: [project] });
  }
  const missing = new Set<string>();
  await Promise.all([...byParent.values()].map(async ({ parent, style, children }) => {
    try {
      const listing = await native.listRemoteDirectories(targetId, parent);
      if (listing.truncated) return;
      const present = new Set(listing.items.map((item) => {
        const normalized = normalizeRemotePath(item, style);
        return style === 'windows' ? normalized.toLowerCase() : normalized;
      }));
      for (const child of children) {
        const normalized = normalizeRemotePath(child.path, style);
        const comparable = style === 'windows' ? normalized.toLowerCase() : normalized;
        if (!present.has(comparable)) missing.add(child.id);
      }
    } catch (error) {
      if ((error as { remote?: { reason?: string } })?.remote?.reason === 'directory_missing') children.forEach((child) => missing.add(child.id));
    }
  }));
  return missing;
}

// Like the local launch directory, the remote one is remembered for this app session per host and CLI.
const rememberedDirs = new Map<string, string>();
const lastDirs = new Map<string, string>();
export const rememberedRemoteDir = (targetId: string, toolId: string) => rememberedDirs.get(`${targetId}|${toolId}`);
export const lastRemoteDir = (targetId: string) => lastDirs.get(targetId);
export function rememberRemoteDir(targetId: string, toolId: string, path: string) {
  rememberedDirs.set(`${targetId}|${toolId}`, path);
  lastDirs.set(targetId, path);
}
export function forgetRemoteDir(targetId: string, toolId: string) { rememberedDirs.delete(`${targetId}|${toolId}`); }

type PickRequest = { targetId: string; initialPath?: string; title?: string };

/** One picker per consumer: `pick` resolves with the chosen remote path, or null when cancelled. */
export function useRemoteFolderPicker() {
  const [request, setRequest] = useState<PickRequest | null>(null);
  const resolver = useRef<((path: string | null) => void) | null>(null);
  const pick = useCallback((targetId: string, options: Omit<PickRequest, 'targetId'> = {}) => new Promise<string | null>((resolve) => {
    resolver.current?.(null);
    resolver.current = resolve;
    setRequest({ targetId, ...options });
  }), []);
  const settle = (path: string | null) => {
    const resolve = resolver.current;
    resolver.current = null;
    setRequest(null);
    resolve?.(path);
  };
  const element = <RemoteFolderPicker open={!!request} targetId={request?.targetId ?? ''} initialPath={request?.initialPath} title={request?.title} onClose={() => settle(null)} onPick={(path) => settle(path)} />;
  return { pick, element, picking: !!request };
}
