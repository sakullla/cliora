import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { Button } from '../../../components/ui';
import { errorMessage } from '../../../lib/feedback';
import type { AcpWorktreeChanges, AcpWorktreeFileDiff } from '../../../types/acp';
import { AcpDiff } from '../acp/AcpDiff';
import type { CompareCandidateRecord } from './compareGroupModel';
import type { CompareViewState } from './compareWorkspaceModel';
import styles from './CompareWorkspace.module.css';

type Presence = 'both' | 'left' | 'right';
const PRESENCE: Record<Presence, string> = {
  both: 'sessions.compareAbPresenceBoth', left: 'sessions.compareAbPresenceLeft', right: 'sessions.compareAbPresenceRight',
};
const ORDER: Presence[] = ['both', 'left', 'right'];

/** The same file in two worktrees, which needs no session. */
export function CompareDiff({ candidates, changes, state, onChange, onCompare }: {
  candidates: readonly CompareCandidateRecord[];
  changes: (candidateId: string) => AcpWorktreeChanges | null;
  state: CompareViewState['diff'];
  onChange: (patch: Partial<CompareViewState['diff']>) => void;
  onCompare: (leftDirectory: string, rightDirectory: string, path: string) => Promise<AcpWorktreeFileDiff>;
}) {
  const { t } = useTranslation();
  const comparable = candidates.filter((item) => item.worktreePath && !item.cleanedUp && !item.launchError);
  const left = comparable.find((item) => item.id === state.left) ?? comparable[0];
  const right = comparable.find((item) => item.id === state.right && item !== left) ?? comparable.find((item) => item !== left);
  const leftFiles = left && changes(left.id)?.files;
  const rightFiles = right && changes(right.id)?.files;
  const files = useMemo(() => {
    const [inLeft, inRight] = [leftFiles, rightFiles].map((list) => new Set(list?.map((file) => file.path)));
    return [...new Set([...inLeft, ...inRight])]
      .map((path) => ({ path, presence: (inLeft.has(path) && inRight.has(path) ? 'both' : inLeft.has(path) ? 'left' : 'right') as Presence }))
      .sort((a, b) => ORDER.indexOf(a.presence) - ORDER.indexOf(b.presence) || a.path.localeCompare(b.path));
  }, [leftFiles, rightFiles]);
  const path = files.find((file) => file.path === state.path)?.path ?? files[0]?.path ?? '';

  const [result, setResult] = useState<{ diff?: AcpWorktreeFileDiff; error?: string } | null>(null);
  const compare = useRef(onCompare);
  compare.current = onCompare;
  const [leftDirectory, rightDirectory] = [left?.worktreePath, right?.worktreePath];
  useEffect(() => {
    setResult(null);
    if (!state.open || !leftDirectory || !rightDirectory || !path) return undefined;
    let current = true;
    void compare.current(leftDirectory, rightDirectory, path).then(
      (diff) => { if (current) setResult({ diff }); },
      (error: unknown) => { if (current) setResult({ error: errorMessage(error ?? t('sessions.compareAbDiffFailed')) }); },
    );
    return () => { current = false; };
    // The lists are new objects after each reading, which may be one of changed files.
  }, [state.open, leftDirectory, rightDirectory, path, leftFiles, rightFiles, t]);

  if (!left || !right) return null;
  const diff = result?.diff;
  return <section className={styles.diff} data-compare-ab-section="">
    <Button size="sm" variant="ghost" data-compare-ab-toggle="" aria-expanded={state.open} icon={<Icon name={state.open ? 'chevronDown' : 'chevronRight'} size={13} />}
      onClick={() => onChange({ open: !state.open })}>{t('sessions.compareAbTitle')}</Button>
    {state.open && <div className={styles.diffBody} data-compare-ab-body="">
      <div className={styles.sides}>
        <label><span>{t('sessions.compareAbLeft')}</span>
          <select data-compare-ab-left="" value={left.id} onChange={(event) => onChange({ left: event.target.value })}>
            {comparable.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select></label>
        <label><span>{t('sessions.compareAbRight')}</span>
          <select data-compare-ab-right="" value={right.id} onChange={(event) => onChange({ left: left.id, right: event.target.value })}>
            {comparable.filter((item) => item !== left).map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select></label>
      </div>
      {!files.length ? <p className={styles.quiet} data-compare-ab-empty="">{t('sessions.compareAbNoFiles')}</p> : <>
        <div className={styles.files} role="group" aria-label={t('sessions.compareAbFilesLabel')}>
          {files.map((file) => <button key={file.path} type="button" aria-pressed={file.path === path} data-compare-ab-file={file.path} data-presence={file.presence}
            title={file.path} onClick={() => onChange({ path: file.path })}>
            <span>{file.path}</span><small>{t(PRESENCE[file.presence])}</small>
          </button>)}
        </div>
        {!result && <p className={styles.quiet} role="status">{t('sessions.compareAbLoading')}</p>}
        {result?.error && <p className={styles.failure} role="alert" data-compare-ab-error="">{result.error}</p>}
        {diff && (diff.isBinary ? <p className={styles.quiet}>{t('sessions.acpDiffBinary', { path: diff.path })}</p>
          : (diff.oldText ?? '') === diff.newText && !diff.truncated ? <p className={styles.quiet} data-compare-ab-identical="">{t('sessions.compareAbIdentical')}</p>
            : <div data-compare-ab-diff=""><AcpDiff path={diff.path} oldText={diff.oldText} newText={diff.newText} truncated={diff.truncated}
              label={`${left.label} → ${right.label} · ${diff.path}`} open embedded /></div>)}
      </>}
    </div>}
  </section>;
}
