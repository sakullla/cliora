import { useId, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from './Icon';
import { IconButton } from './ui';
import { useModalSurface, type FocusFallback } from './useModalSurface';
import styles from './SidePanel.module.css';

export type SidePanelSize = 'narrow' | 'medium' | 'wide';

type SidePanelProps = {
  open: boolean;
  title: string;
  hint?: string;
  size?: SidePanelSize;
  /** Legacy shorthand for `size="wide"`; ignored when `size` is explicitly provided. */
  wide?: boolean;
  /** Closes the panel without unmounting it, while the page it belongs to is hidden. */
  suspended?: boolean;
  /** Close protection: while true neither the buttons nor Escape leave the panel, for a write under way. */
  closeDisabled?: boolean;
  /** Focus goes here when the opener was removed or disabled while the panel was open. */
  fallbackFocus?: FocusFallback;
  /** False when the caller moves the focus itself, for example to what was just created. */
  restoreFocus?: boolean;
  /** Asks to close. The caller decides: with unsaved changes it can confirm first and leave `open` as it is. */
  onClose: () => void;
  onBack?: () => void;
  /** Escape closes by default; a step that has a way back can go there instead. */
  onEscape?: () => void;
  children: ReactNode;
  footer?: ReactNode;
};

/**
 * A modal panel at the right edge for a flow beside the page it came from. Up to 760px of window
 * width it takes the whole window.
 */
export function SidePanel({ open, title, hint, size, wide, suspended, closeDisabled = false, fallbackFocus, restoreFocus, onClose, onBack, onEscape, children, footer }: SidePanelProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const hintId = useId();
  const surface = useModalSurface({ open, suspended, closeDisabled, fallbackFocus, restoreFocus, onClose, onEscape });
  const resolvedSize = size ?? (wide ? 'wide' : undefined);

  if (!open) return null;
  return <dialog {...surface} className={styles.panel} data-side-panel="" data-size={resolvedSize} data-wide={resolvedSize === 'wide' || undefined} aria-labelledby={titleId} aria-describedby={hint ? hintId : undefined}>
    <header className={styles.head}>
      {onBack && <IconButton data-modal-chrome="" aria-label={t('common.dialog.back')} disabled={closeDisabled} onClick={onBack} icon={<Icon name="arrowLeft" size={16} />} />}
      <div className={styles.titles}><h2 id={titleId}>{title}</h2>{hint && <p id={hintId}>{hint}</p>}</div>
      <IconButton data-modal-chrome="" aria-label={t('common.dialog.close')} title={t('common.dialog.closeEsc')} disabled={closeDisabled} onClick={onClose} icon={<Icon name="close" size={16} />} />
    </header>
    <div className={styles.body}>{children}</div>
    {footer && <footer className={styles.footer}>{footer}</footer>}
  </dialog>;
}
