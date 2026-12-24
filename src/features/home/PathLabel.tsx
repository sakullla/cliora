import { displayPath } from '../../lib/paths';
import styles from './PathLabel.module.css';

const folderOf = (path: string) => displayPath(path).split(/[\\/]/).filter(Boolean).at(-1) ?? '';

/** Folder names that more than one of these directories ends in: on their own they tell nothing apart. */
export function sharedFolders(paths: string[]): Set<string> {
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const path of new Set(paths)) {
    const folder = folderOf(path);
    if (seen.has(folder)) shared.add(folder);
    seen.add(folder);
  }
  return shared;
}

/**
 * A shortened path (`…/parent/folder`) on one line. Without room for all of it the parent is cut first
 * and then left out, so the folder is what stays. A folder name that others in the list share stays
 * behind the part that differs, and the line ends in the ordinary ellipsis.
 */
export function PathLabel({ path, label, shared }: { path: string; label: string; shared: Set<string> }) {
  const at = Math.max(label.lastIndexOf('/'), label.lastIndexOf('\\'));
  const folder = label.slice(at + 1);
  if (at < 1 || !folder || shared.has(folderOf(path))) return label;
  return <span className={styles.path}>
    <span className={styles.parent}><span>{label.slice(0, at)}</span><span>{label.charAt(at)}</span></span>
    <span className={styles.folder}>{folder}</span>
  </span>;
}
