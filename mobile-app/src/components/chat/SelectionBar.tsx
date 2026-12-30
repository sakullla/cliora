import { useMobileI18n } from '../../i18n/mobileI18n';
import styles from './SelectionBar.module.css';

type SelectionBarProps = {
  /** Missing where nothing can be written: then the text can only be copied. */
  onQuote?: () => void;
  onCopy: () => void;
  onPress: () => void;
};

/** What can be done with selected text. It stays at the bottom, away from the menu of the system. */
export function SelectionBar({ onQuote, onCopy, onPress }: SelectionBarProps) {
  const { t } = useMobileI18n();
  return (
    <div
      className={styles.bar}
      role="toolbar"
      aria-label={t('chat.selectionActions')}
      onPointerDown={onPress}
      // Keeps the selection of a mouse, which ends with the press otherwise.
      onMouseDown={(event) => event.preventDefault()}
      data-testid="selection-bar"
    >
      {onQuote && (
        <button type="button" className={styles.action} onClick={onQuote} data-testid="selection-quote">
          {t('chat.quoteToDraft')}
        </button>
      )}
      <button type="button" className={styles.action} onClick={onCopy} data-testid="selection-copy">
        {t('chat.copyMessage')}
      </button>
    </div>
  );
}
