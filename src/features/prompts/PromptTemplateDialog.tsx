import { useId, useLayoutEffect, useMemo, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { GuideDialog } from '../../components/GuideDialog';
import { Icon } from '../../components/Icon';
import { Button } from '../../components/ui';
import { useImeGuard } from '../../lib/useImeGuard';
import { maskPlainSecrets } from './plainSecrets';
import {
  hasSecretReferences,
  initialTemplateValues,
  preparePromptTemplate,
  TEMPLATE_BODY_BYTES,
} from './promptTemplate';
import styles from './PromptTemplateDialog.module.css';

export type PromptTemplateDialogProps = {
  open: boolean;
  /** Prompt title displayed in the dialog header. */
  title?: string;
  /** Saved prompt template body (never mutated). */
  template: string;
  /** Primary action label; defaults to inserting the rendered prompt. */
  confirmLabel?: string;
  /** Called with the rendered text and filled parameter map when confirmed. */
  onConfirm: (rendered: string, values: Record<string, string>) => void;
  onCancel: () => void;
};

/**
 * Lightweight parameter fill-in overlay for parameterized prompt templates (R10).
 *
 * Pre-fills defaults, updates a live preview, warns via `plainSecrets.ts` when a
 * typed value looks like a plaintext credential, preserves `{{cliora-secret:...}}`
 * references verbatim, and submits on Enter.
 */
export function PromptTemplateDialog({
  open,
  title,
  template,
  confirmLabel,
  onConfirm,
  onCancel,
}: PromptTemplateDialogProps) {
  const { t } = useTranslation();
  const idBase = useId();
  const ime = useImeGuard();
  const prepared = useMemo(() => preparePromptTemplate(template), [template]);
  const { variables } = prepared;
  const [values, setValues] = useState<Record<string, string>>(() => initialTemplateValues(variables));

  useLayoutEffect(() => {
    setValues(open ? initialTemplateValues(variables) : {});
  }, [open, variables]);

  const rendered = useMemo(() => prepared.preview(values), [prepared, values]);
  const containsSecrets = useMemo(() => hasSecretReferences(template), [template]);

  const preview = useMemo(() => {
    if (rendered == null) return { text: '', count: 0 };
    const masked = { ...values };
    let count = 0;
    for (const [name, value] of Object.entries(values)) {
      if (!maskPlainSecrets(name + ': ' + value).count) continue;
      masked[name] = '••••••';
      count++;
    }
    const checked = maskPlainSecrets(rendered);
    const text = count ? maskPlainSecrets(prepared.preview(masked) ?? '').text : checked.text;
    return { text, count: Math.max(count, checked.count) };
  }, [values, rendered, prepared]);

  function submit() {
    if (rendered !== null) onConfirm(rendered, { ...values });
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    submit();
  }

  function handleInputKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (ime.isImeEvent(event)) {
      if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.preventDefault();
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      if (!event.repeat) submit();
    }
  }

  const dialogTitle = title
    ? t('prompts.template.dialogTitleNamed', { title })
    : t('prompts.template.dialogTitle');

  return (
    <GuideDialog
      open={open}
      title={dialogTitle}
      hint={t('prompts.template.dialogHint')}
      onClose={onCancel}
      footer={
        <>
          <span className={styles.hint}>{t('prompts.template.enterHint')}</span>
          <span className="dialog-footer-gap" />
          <Button onClick={onCancel}>{t('prompts.cancel')}</Button>
          <Button variant="primary" data-prompt-template-confirm="" disabled={rendered === null} onClick={submit}>
            {confirmLabel ?? t('prompts.template.confirmInsert')}
          </Button>
        </>
      }
    >
      <form className={styles.form} data-prompt-template-dialog="" onSubmit={handleSubmit}>
        <div className={styles.fields}>
          {variables.map((variable, index) => {
            const inputId = `${idBase}-var-${index}`;
            return (
              <label key={variable.name} htmlFor={inputId} className={styles.field}>
                <span className={styles.fieldHead}>
                  <span className={styles.fieldLabel}>{variable.name}</span>
                  <span className={styles.fieldMeta} title={variable.defaultValue}>
                    {variable.hasDefault
                      ? t('prompts.template.defaultTag', { value: variable.defaultValue || t('prompts.template.emptyDefault') })
                      : t('prompts.template.requiredOptional')}
                    {variable.count > 1 ? ` · ×${variable.count}` : ''}
                  </span>
                </span>
                <input
                  id={inputId}
                  type="text"
                  autoFocus={index === 0}
                  data-template-var={variable.name}
                  value={values[variable.name] ?? ''}
                  placeholder={variable.hasDefault ? variable.defaultValue : t('prompts.template.inputPlaceholder', { name: variable.name })}
                  onCompositionStart={ime.onCompositionStart}
                  onCompositionEnd={ime.onCompositionEnd}
                  onBlur={ime.reset}
                  onKeyDown={handleInputKeyDown}
                  onChange={(event) => {
                    const next = event.currentTarget.value;
                    setValues((previous) => ({ ...previous, [variable.name]: next }));
                  }}
                />
              </label>
            );
          })}
        </div>

        {preview.count > 0 && (
          <p className={styles.warning} role="alert" data-template-plain-secret-warning="">
            <Icon name="alert" size={14} />
            <span>{t('prompts.template.plainSecretsWarning', { count: preview.count })}</span>
          </p>
        )}

        {containsSecrets && (
          <p className={styles.secretNote} data-template-secret-preserved="">
            <Icon name="lock" size={14} />
            <span>{t('prompts.template.secretsPreservedNote')}</span>
          </p>
        )}

        {rendered === null ? (
          <p className={styles.warning} role="alert" data-template-too-large="">
            {t('prompts.template.expansionTooLarge', { limit: TEMPLATE_BODY_BYTES })}
          </p>
        ) : <div className={styles.previewBlock}>
          <div className={styles.previewHead}>
            <span>{t('prompts.template.previewTitle')}</span>
            <span>{t('prompts.chars', { count: rendered.length })}</span>
          </div>
          <pre className={styles.previewBody} data-template-preview="">
            {preview.text}
          </pre>
        </div>}
      </form>
    </GuideDialog>
  );
}
