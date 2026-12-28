import { useState, type RefObject } from 'react';
import {
  removeDiffComment,
  reviewStatus,
  updateDiffComment,
  type AcpDiffComment,
} from '@cliora/features/sessions/acp/diffCommentsModel';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { IconEdit, IconTrash } from '../Icons';
import { Button, IconButton } from '../ui';
import styles from './Changes.module.css';

type NoteEditorProps = {
  /** Outlives the editor, so that a refresh of the file cannot lose a text. */
  text: RefObject<string>;
  label: string;
  inputTestId: string;
  saveTestId: string;
  /** The line is gone; the text can be copied but not saved. */
  disabled?: boolean;
  revert?: { onClick: () => void; testId: string };
  onSave: (text: string) => void;
  onCancel: () => void;
};

export function NoteEditor({ text, label, inputTestId, saveTestId, disabled, revert, onSave, onCancel }: NoteEditorProps) {
  const { t } = useMobileI18n();
  const [value, setValue] = useState(text.current);
  return (
    <div className={styles.editor}>
      <textarea
        className={styles.field}
        rows={2}
        value={value}
        aria-label={label}
        placeholder={t('changes.commentPlaceholder')}
        onChange={(event) => {
          text.current = event.target.value;
          setValue(event.target.value);
        }}
        data-testid={inputTestId}
      />
      <div className={styles.editorButtons}>
        {revert && <Button className={styles.revert} onClick={revert.onClick} data-testid={revert.testId}>{t('changes.revertHunk')}</Button>}
        <Button onClick={onCancel}>{t('common.cancel')}</Button>
        <Button variant="primary" disabled={disabled || !value.trim()} onClick={() => onSave(value)} data-testid={saveTestId}>
          {t('common.save')}
        </Button>
      </div>
    </div>
  );
}

type NoteProps = {
  note: AcpDiffComment;
  commentKey: string;
  editing: boolean;
  text: RefObject<string>;
  onEdit: (id: string | null) => void;
};

export function Note({ note, commentKey, editing, text, onEdit }: NoteProps) {
  const { t, locale } = useMobileI18n();
  if (editing) {
    return (
      <NoteEditor
        text={text}
        label={t('changes.editComment')}
        inputTestId="changes-comment-edit-input"
        saveTestId="changes-comment-edit-save-btn"
        onCancel={() => onEdit(null)}
        onSave={(value) => { if (updateDiffComment(commentKey, note.id, value)) onEdit(null); }}
      />
    );
  }
  return (
    <div className={styles.note} data-testid={`changes-comment-card-${note.id}`}>
      <div className={styles.noteText}>
        {note.stale && note.codeExcerpt && <code className={styles.excerpt}>{note.codeExcerpt}</code>}
        <p>{note.body}</p>
        {note.delivery && <p className={styles.muted}>{reviewStatus(note.delivery, locale === 'zh')}</p>}
      </div>
      {!note.stale && (
        <IconButton label={t('changes.editComment')} onClick={() => onEdit(note.id)} testId={`changes-comment-edit-${note.id}`}>
          <IconEdit size={18} />
        </IconButton>
      )}
      <IconButton
        label={t('changes.deleteComment')}
        onClick={() => removeDiffComment(commentKey, note.id)}
        testId={`changes-comment-delete-${note.id}`}
      >
        <IconTrash size={18} />
      </IconButton>
    </div>
  );
}
