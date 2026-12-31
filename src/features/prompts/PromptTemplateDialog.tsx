import { useEffect, useId, useMemo, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { GuideDialog } from '../../components/GuideDialog';
import { Icon } from '../../components/Icon';
import { Button } from '../../components/ui';
import { maskPlainSecrets } from './plainSecrets';
import {
  hasSecretReferences,
  initialTemplateValues,
  parsePromptTemplateVariables,
  renderPromptTemplate,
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
  const variables = useMemo(() => parsePromptTemplateVariables(template), [template]);
  const [values, setValues] = useState<Record<string, string>>(() => initialTemplateValues(variables));

  useEffect(() => {
    if (open) setValues(initialTemplateValues(variables));
  }, [open, template, variables]);

  const rendered = useMemo(() => renderPromptTemplate(template, values), [template, values]);
  const containsSecrets = useMemo(() => hasSecretReferences(template), [template]);

  // Run the existing plainSecrets heuristic on user-provided values and rendered text.
  const plainSecretCount = useMemo(() => {
    const joinedValues = Object.entries(values)
      .map(([name, val]) => `${name}: ${val}`)
      .join('\n');
    const inValues = maskPlainSecrets(joinedValues).count;
    const inRendered = maskPlainSecrets(rendered).count;
    return Math.max(inValues, inRendered);
  }, [values, rendered]);

  function submit() {
    onConfirm(rendered, { ...values });
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    submit();
  }

  function handleInputKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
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
          <Button variant="primary" data-prompt-template-confirm="" onClick={submit}>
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
                  <span className={styles.fieldMeta}>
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

        {plainSecretCount > 0 && (
          <p className={styles.warning} role="alert" data-template-plain-secret-warning="">
            <Icon name="alert" size={14} />
            <span>{t('prompts.template.plainSecretsWarning', { count: plainSecretCount })}</span>
          </p>
        )}

        {containsSecrets && (
          <p className={styles.secretNote} data-template-secret-preserved="">
            <Icon name="lock" size={14} />
            <span>{t('prompts.template.secretsPreservedNote')}</span>
          </p>
        )}

        <div className={styles.previewBlock}>
          <div className={styles.previewHead}>
            <span>{t('prompts.template.previewTitle')}</span>
            <span>{t('prompts.chars', { count: rendered.length })}</span>
          </div>
          <pre className={styles.previewBody} data-template-preview="">
            {rendered}
          </pre>
        </div>
      </form>
    </GuideDialog>
  );
}
