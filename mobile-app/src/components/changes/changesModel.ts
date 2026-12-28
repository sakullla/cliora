import type { AcpCheckpointList, AcpWorktreeChange } from '@cliora/types/acp';
import type { GitDeliveryStatus, GitStatusFile } from '../../types/companion';

/** Kinds that a row names in words. An ordinary edit has none. */
export type NamedChange = 'add' | 'delete' | 'rename' | 'copy' | 'conflict';

/** Accepts the words of a change list and the letters of `git status`. */
export function namedChange(status: string): NamedChange | null {
  const value = status.trim().toLowerCase();
  if (value === 'add' || value === 'untracked' || value === 'a' || value === '?' || value === '??') return 'add';
  if (value === 'delete' || value === 'd') return 'delete';
  if (value === 'rename' || value === 'r') return 'rename';
  if (value === 'copy' || value === 'c') return 'copy';
  if (value === 'u') return 'conflict';
  return null;
}

export function splitPath(path: string): { name: string; parent: string } {
  const clean = path.replace(/\\/g, '/').replace(/\/+$/, '');
  const cut = clean.lastIndexOf('/');
  return { name: clean.slice(cut + 1) || path, parent: cut > 0 ? clean.slice(0, cut) : '' };
}

/**
 * The files of the last turn. The list always covers the working tree, so the last checkpoint decides. It may
 * count paths from the repository instead of the session directory. `recorded` tells a turn without edits from
 * one whose files are all committed or restored. Null: there is no complete record, so the turn is not known.
 */
export function filesOfLastTurn<T extends Pick<AcpWorktreeChange, 'path'>>(
  files: readonly T[],
  checkpoints: Pick<AcpCheckpointList, 'available' | 'items'> | null,
): { files: T[]; recorded: number } | null {
  const turn = checkpoints?.available ? checkpoints.items.at(-1) : undefined;
  const paths = turn?.paths;
  if (!Array.isArray(paths) || turn!.changedFiles > paths.length) return null;
  const known = paths.map((path) => path.replace(/\\/g, '/'));
  const found = files.filter(({ path }) => {
    const file = path.replace(/\\/g, '/');
    return known.some((item) => item === file || item.endsWith(`/${file}`) || file.endsWith(`/${item}`));
  });
  return { files: found, recorded: paths.length };
}

export type ReviewStep =
  | { kind: 'hunk'; index: number }
  /** Another file, opened at its first change going forward and at its last one going back. */
  | { kind: 'file'; path: string; at: 'first' | 'last' };

/** Where "previous" and "next" lead: through the changes of a file, then on to the neighbouring file. */
export function reviewStep(
  delta: -1 | 1,
  hunk: { index: number; count: number },
  paths: readonly string[],
  path: string,
): ReviewStep | null {
  const next = hunk.index + delta;
  if (next >= 0 && next < hunk.count) return { kind: 'hunk', index: next };
  const at = paths.indexOf(path);
  const neighbour = at < 0 ? undefined : paths[at + delta];
  return neighbour === undefined ? null : { kind: 'file', path: neighbour, at: delta > 0 ? 'first' : 'last' };
}

export type GitStep = 'commit' | 'push' | 'pr' | 'merge';

/** The one step that comes next. Null: a Git operation comes first, or nothing is left to do. */
export function nextGitStep(status: GitDeliveryStatus, prAnswered = false): GitStep | null {
  if (status.inProgressOp) return null;
  if (status.conflictedFiles.length || status.stagedFiles.length || status.unstagedFiles.length || status.untrackedFiles.length) return 'commit';
  if (status.detachedHead || !status.branch) return null;
  if (status.ahead > 0 || (!status.upstream && status.remoteName)) return 'push';
  if (!status.upstream || status.branch === status.defaultBaseBranch || prAnswered) return null;
  return 'pr';
}

export type CommitFile = { path: string; code: string; staged: boolean; partial: boolean };

/** One row per file. A file with staged and unstaged parts counts as not selected, so a tap adds the rest. */
export function commitFiles(status: GitDeliveryStatus): CommitFile[] {
  const conflicted = new Set(status.conflictedFiles);
  const open = [
    ...status.conflictedFiles.map((path) => ({ path, code: 'U' })),
    ...[...status.unstagedFiles, ...status.untrackedFiles].filter((file) => !conflicted.has(file.path)),
  ];
  const staged = new Set(status.stagedFiles.map((file) => file.path));
  const openPaths = new Set(open.map((file) => file.path));
  const row = (file: GitStatusFile, isStaged: boolean): CommitFile => ({
    path: file.path, code: file.code, staged: isStaged, partial: !isStaged && staged.has(file.path),
  });
  return [
    ...status.stagedFiles.filter((file) => !openPaths.has(file.path)).map((file) => row(file, true)),
    ...open.map((file) => row(file, false)),
  ].sort((a, b) => a.path.localeCompare(b.path));
}

export function safeExternalUrl(raw: string | null | undefined): string | null {
  const url = raw?.trim() ?? '';
  return /^https?:\/\/\S+$/i.test(url) ? url : null;
}
