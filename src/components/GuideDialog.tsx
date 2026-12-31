import { useId, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from './Icon';
import { useModalSurface, type FocusFallback } from './useModalSurface';

export function GuideDialog({ open, title, hint, wide, suspended = false, closeDisabled = false, restoreFocus = true, fallbackFocus, onClose, onBack, onEscape, children, footer }: { open: boolean; title: string; hint?: string; wide?: boolean; suspended?: boolean; closeDisabled?: boolean; restoreFocus?: boolean; fallbackFocus?: FocusFallback; onClose: () => void; onBack?: () => void; onEscape?: () => void; children: ReactNode; footer?: ReactNode }) {
  const { t } = useTranslation();
  const titleId = useId();
  const surface = useModalSurface({ open, suspended, closeDisabled, restoreFocus, fallbackFocus, onClose, onEscape });

  if (!open) return null;
  return <dialog {...surface} className={wide ? 'guide-dialog guide-dialog-wide' : 'guide-dialog'} aria-labelledby={titleId}>
    <div className="guide-dialog-head">
      {onBack && <button type="button" className="guide-dialog-back" disabled={closeDisabled} onClick={onBack} aria-label={t('common.dialog.back')} title={t('common.dialog.back')}><Icon name="arrowLeft" size={16} /><span>{t('common.dialog.back')}</span></button>}
      <div><h2 id={titleId}>{title}</h2>{hint && <p>{hint}</p>}</div>
      <button type="button" className="guide-dialog-close" data-modal-chrome="" disabled={closeDisabled} onClick={onClose} aria-label={t('common.dialog.close')} title={t('common.dialog.closeEsc')}><Icon name="close" size={16} /></button>
    </div>
    <div className="guide-dialog-body">{children}</div>
    {footer && <div className="dialog-footer">{footer}</div>}
  </dialog>;
}
