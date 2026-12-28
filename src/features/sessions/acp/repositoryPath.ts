import { createContext } from 'react';
import { decodeFileUrl, displayPath, fileChipParts, insideDirectory } from './acpView.ts';

/** Repository root of the conversation's directory; null when it is not known (remote, no Git). */
export const AcpRepositoryRootContext = createContext<string | null>(null);

/** The files behind the change count in the title bar (`changedFileSet().key`). */
export const AcpSessionChangesContext = createContext<string>('');

type GitRoot = { mainCheckout: string; worktree?: string | null; isWorktree?: boolean };

/**
 * The checkout that holds `directory`, written the way `directory` is. A linked worktree is
 * reported by its Git name only, so its root is the one ancestor folder carrying that name.
 */
export function repositoryRootOf(directory: string | null | undefined, gitRoot: GitRoot | null | undefined): string | null {
  if (!directory || !gitRoot) return null;
  if (!gitRoot.isWorktree) return insideDirectory(gitRoot.mainCheckout, directory) ? gitRoot.mainCheckout : null;
  if (!gitRoot.worktree) return null;
  const ends: number[] = [];
  for (const match of directory.matchAll(/[^\\/]+/g)) {
    if (match[0] === gitRoot.worktree) ends.push(match.index + match[0].length);
  }
  return ends.length === 1 ? directory.slice(0, ends[0]) : null;
}

function joinPath(directory: string, path: string): string {
  const separator = directory.includes('\\') && !directory.includes('/') ? '\\' : '/';
  return `${directory.replace(/[\\/]+$/, '')}${separator}${path.replace(/^\.[\\/]/, '').replace(/[\\/]/g, separator)}`;
}

export type ChangedFilePath = { name: string; folder: string; /** Whole path, for hover text. */ full: string };

/**
 * A changed file as lists show it: relative to the repository root when known, else to the
 * session directory. Git reports worktree files relative to the root (`fromRoot`); agents
 * report absolute paths or paths relative to the session directory.
 */
export function changedFilePath(
  directory: string | null | undefined,
  repositoryRoot: string | null,
  path: string,
  fromRoot = false,
): ChangedFilePath {
  const base = repositoryRoot ?? directory ?? '';
  const value = (path.startsWith('file://') ? decodeFileUrl(path) ?? path : path).replace(/^[\\/]+(?=[a-z]:)/i, '');
  if (/^[\\/]/.test(value) || /^[a-z]:/i.test(value) || value.startsWith('file://')) {
    return { ...fileChipParts(base, value), full: value };
  }
  if (fromRoot) return { ...fileChipParts('', value), full: repositoryRoot ? joinPath(repositoryRoot, value) : value };
  if (!directory) return { ...fileChipParts('', value), full: value };
  const full = joinPath(directory, value);
  const inside = insideDirectory(base, full);
  return { ...fileChipParts('', inside ? displayPath(base, full) : value), full };
}

/** One-line form of `changedFilePath`. */
export function changedFileLabel(parts: ChangedFilePath): string {
  return parts.folder ? `${parts.folder.replace(/\/$/, '')}/${parts.name}` : parts.name;
}

/** Longest ending of a folder kept whole while the middle is cut with an ellipsis. */
const FOLDER_TAIL = 18;

/** Splits a folder so its start can shrink while its last one or two segments stay readable. */
export function splitFolder(folder: string): { head: string; tail: string } {
  const last = folder.lastIndexOf('/');
  if (last <= 0 || last === folder.length - 1) return { head: '', tail: folder };
  const previous = folder.lastIndexOf('/', last - 1);
  const cut = previous > 0 && folder.length - previous <= FOLDER_TAIL ? previous : last;
  return { head: folder.slice(0, cut), tail: folder.slice(cut) };
}
