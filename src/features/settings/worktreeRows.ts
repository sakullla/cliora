import { displayPath, distinctPaths } from '../../lib/paths';
import type { GitRootInfo, Project, WorkbenchSession, WorktreeLedgerEntry } from '../../types/launch';
import type { BusinessWorkspace } from '../../types/workspaces';

export function pathKey(path: string) {
  const clean = displayPath(path).replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[a-zA-Z]:|^\/\//.test(clean) ? clean.toLowerCase() : clean;
}

export function folderName(path: string) {
  return path.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) || path;
}

export type RepositoryRow = {
  id: string;
  name: string;
  path: string;
  shortPath: string;
  labels: string[];
};

type Source = { name: string; path: string; workspace?: string };

/** This page configures local Git checkouts. Remote locations can share the
 * same path string, but must never enter the local resolver. */
export function localSources(projects: Project[], workspaces: BusinessWorkspace[]): Source[] {
  const sources: Source[] = [];
  for (const workspace of workspaces) {
    for (const repo of workspace.repositories) {
      for (const location of repo.locations) {
        if (location.available && !location.targetId && location.path) {
          sources.push({ name: repo.name, path: location.path, workspace: workspace.name });
        }
      }
    }
  }
  for (const item of projects) {
    if (item.available && item.path) sources.push({ name: item.name, path: item.path });
  }
  return sources;
}

/** Values belong to the main checkout, including for a nested project and a linked worktree. */
export function repositoryRows(sources: Source[], roots: Record<string, GitRootInfo>): RepositoryRow[] {
  const grouped = new Map<string, RepositoryRow>();
  for (const source of sources) {
    const root = roots[source.path];
    if (!root?.mainCheckout) continue;
    const path = root.mainCheckout;
    const id = pathKey(path);
    if (!id) continue;
    let row = grouped.get(id);
    if (!row) {
      row = {
        id, path, name: source.workspace || pathKey(source.path) === id ? source.name : root.repository || folderName(path),
        shortPath: '', labels: [],
      };
      grouped.set(id, row);
    }
    for (const value of [source.workspace, source.name, root.repository, displayPath(source.path)]) {
      if (value && value !== row.name && !row.labels.includes(value)) row.labels.push(value);
    }
  }
  const rows = [...grouped.values()];
  const labels = distinctPaths(rows.map(row => row.path));
  for (const row of rows) row.shortPath = labels.get(row.path) ?? displayPath(row.path);
  return rows;
}

export function occupiedWorktrees(ledger: WorktreeLedgerEntry[], sessions: WorkbenchSession[], livePaths: string[]) {
  const paths = [...sessions.filter(session => session.running && !session.remoteSessionId &&
    !session.projectId?.startsWith('remote:') && (!session.targetId || session.targetId === 'local'))
    .map(session => session.directory), ...livePaths].filter(Boolean).map(pathKey);
  const present = new Set<string>();
  for (const row of ledger) {
    const key = pathKey(row.worktreePath);
    if (key && paths.some(path => path === key || path.startsWith(key + '/'))) present.add(row.worktreePath);
  }
  return present;
}
