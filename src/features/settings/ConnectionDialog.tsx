import { useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { Button } from '../../components/ui';
import { confirmAction } from '../../lib/confirm';
import { modLabel } from '../../lib/shortcut';
import { useImeGuard } from '../../lib/useImeGuard';
import { SettingsSubView } from './SettingsLayout';
import styles from './ConnectionDialog.module.css';

export type ConnectionBusy = '' | 'test' | 'save';

/** Keep the outcome and the next action together inside the settings panel, without stacking a second dialog. */
export function ConnectionDialog({
  title, dirty, busy, result, children, onCancel, onTest, onCancelTest, onSave,
}: {
  title: string;
  dirty: boolean;
  busy: ConnectionBusy;
  result?: ReactNode;
  children: ReactNode;
  onCancel: () => void;
  onTest: () => void;
  onCancelTest?: () => void;
  onSave: () => void;
}) {
  const { t } = useTranslation();
  const form = useRef<HTMLFormElement>(null);
  const ime = useImeGuard();
  const testing = busy === 'test';
  const locked = busy === 'save' || (testing && !onCancelTest);
  async function cancel() {
    if (locked) return;
    if (!dirty || await confirmAction(t('settings.remoteSsh.discardMessage'), () => !!form.current, {
      title: t('settings.remoteSsh.discardTitle'), confirmLabel: t('settings.remoteSsh.discard'), destructive: true,
    })) onCancel();
  }

  return <SettingsSubView title={title} backDisabled={locked} onBack={() => void cancel()}
    onEscape={() => testing && onCancelTest ? onCancelTest() : void cancel()}>
    <form ref={form} className={styles.form} aria-label={title} noValidate autoComplete="off"
      onCompositionStart={ime.onCompositionStart} onCompositionEnd={ime.onCompositionEnd} onBlur={ime.reset}
      onKeyDown={event => {
        if (ime.isImeEvent(event)) {
          event.stopPropagation();
          if (!event.nativeEvent.isComposing && ['Enter', 'Escape'].includes(event.key)) event.preventDefault();
        }
      }}
      onSubmit={event => {
        event.preventDefault();
        if (!busy && !ime.composingRef.current) onSave();
      }}>
      <div className={styles.scroll}>
        <fieldset disabled={busy === 'save'}>{children}</fieldset>
      </div>
      <div className={styles.footer}>
        {!!result && <div className={styles.outcome} key={busy} data-connection-result="">{result}</div>}
        <div className={styles.actions}>
          {testing && onCancelTest
            ? <Button icon={<Icon name="close" size={14} />} onClick={onCancelTest}>{t('settings.remoteSsh.cancelTest')}</Button>
            : <Button icon={<Icon name="plug" size={14} />} disabled={!!busy} loading={testing} onClick={onTest}>
              {t(testing ? 'settings.remoteSsh.testing' : 'settings.remoteSsh.test')}
            </Button>}
          <span />
          <Button disabled={locked} onClick={() => void cancel()}>{t('settings.remoteSsh.cancel')}</Button>
          <Button type="submit" variant="primary" data-dialog-save="" title={t('common.document.saveHint', { mod: modLabel })}
            disabled={!!busy} loading={busy === 'save'}>{t('settings.remoteSsh.save')}</Button>
        </div>
      </div>
    </form>
  </SettingsSubView>;
}
