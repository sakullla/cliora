import type { ReactNode } from 'react';
import { useMobileI18n } from '../../i18n/mobileI18n';
import type { MobileMessageKey } from '../../i18n/mobileI18n';
import { Button } from '../ui';
import { namedChange, splitPath, type NamedChange } from './changesModel';
import type { Rewind } from './useRewind';
import styles from './Changes.module.css';

const CHANGE_WORDS: Record<NamedChange, MobileMessageKey> = {
  add: 'changes.kind.add',
  delete: 'changes.kind.delete',
  rename: 'changes.kind.rename',
  copy: 'changes.kind.copy',
  conflict: 'changes.kind.conflict',
};

/** "New · src/auth": what a row says below the file name. An ordinary edit is only the folder. */
export function useFileNote() {
  const { t } = useMobileI18n();
  return (path: string, status: string, extra: string[] = []) => {
    const kind = namedChange(status);
    return [kind && t(CHANGE_WORDS[kind]), ...extra, splitPath(path).parent].filter(Boolean).join(' · ');
  };
}

/** Takes the place of content that is loading, empty, unreadable or done. */
export function State({ title, detail, action, testId }: {
  title: ReactNode; detail?: ReactNode; action?: ReactNode; testId?: string;
}) {
  return (
    <div className={styles.state} role="status" data-testid={testId}>
      <p className={styles.stateTitle}>{title}</p>
      {detail && <p className={styles.stateDetail}>{detail}</p>}
      {action}
    </div>
  );
}

/** One explanation above the content, with at most one action. */
export function Notice({ children, action, tone = 'plain', testId }: {
  children: ReactNode; action?: ReactNode; tone?: 'plain' | 'warning' | 'danger'; testId?: string;
}) {
  return (
    <div className={`${styles.notice} ${styles[tone]}`} role={tone === 'plain' ? 'status' : 'alert'} data-testid={testId}>
      <div className={styles.noticeText}>{children}</div>
      {action}
    </div>
  );
}

/** Belongs next to the footer, where it is in view wherever the content is scrolled. */
export function UndoNotice({ rewind, path }: { rewind: Rewind; path?: string }) {
  const { t } = useMobileI18n();
  if (!rewind.lastUndo) return null;
  // Reading on in another file, the undo of one change waits in its own file and in the list.
  if (path && rewind.lastUndo.path && rewind.lastUndo.path !== path) return null;
  return (
    <Notice
      testId="changes-undo-banner"
      action={rewind.allowed && (
        <Button onClick={rewind.openUndo} data-testid="changes-undo-rewind-btn">{t('changes.rewindUndo')}</Button>
      )}
    >
      {rewind.lastUndo.summary}
    </Notice>
  );
}

export type ReviewNotes = { sendable: number; stale: number; insert: () => void };

/** Notes never send themselves: this puts them into the draft of the conversation. */
export function NotesBar({ notes, testId }: { notes: ReviewNotes; testId: string }) {
  const { t } = useMobileI18n();
  if (!notes.sendable && !notes.stale) return null;
  return (
    <div className={styles.notesBar} data-testid="changes-comments-summary-bar">
      {notes.stale > 0 && (
        <p className={styles.staleText} data-testid="changes-stale-count-pill">
          {t('changes.staleCount', { count: notes.stale })}
        </p>
      )}
      {notes.sendable > 0 && (
        <Button variant="primary" block onClick={notes.insert} data-testid={testId}>
          {t('changes.addToDraft', { count: notes.sendable })}
        </Button>
      )}
    </div>
  );
}
