import { useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import type { AcpElicitation, AcpElicitationField } from '../../../types/acp';
import {
  fieldChoices, initialFormValues, normalizeElicitationCopy, normalizeElicitationField, validateForm,
  type FormErrors, type FormValue,
} from './composerModel';
import { visibleControls } from './acpView';
import styles from './acpComposer.module.css';
import cardStyles from './acp.module.css';

export type ElicitationAction = 'accept' | 'decline' | 'cancel';

/**
 * A url request the agent asked for: where the page leads, which site it belongs
 * to and what will happen. Accepting opens it in the desktop browser; a page the
 * browser refused stays visible with its reason and can be opened again, which is
 * kept apart from "open, waiting for the agent to report completion".
 */
function UrlElicitationCard({ item, toolName, answerable, docked = false, precedingAgentText, onRespond, onOpen }: {
  item: AcpElicitation;
  toolName: string;
  answerable: boolean;
  docked?: boolean;
  precedingAgentText?: string | null;
  onRespond?: (requestId: string, action: ElicitationAction) => Promise<void>;
  onOpen?: (elicitationId: string) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState('');
  const [failure, setFailure] = useState('');
  const pending = item.decision === 'pending' && answerable && !!item.requestId;
  const state = item.decision === 'accepted' || item.decision === 'completed' || item.decision === 'open_failed'
    ? item.decision
    : '';
  const copy = normalizeElicitationCopy(item.message, null, precedingAgentText);

  async function respond(action: ElicitationAction) {
    if (!pending || busy || !item.requestId || !onRespond) return;
    setBusy(action);
    setFailure('');
    try { await onRespond(item.requestId, action); }
    catch (value) { setFailure(String((value as { message?: string })?.message ?? value)); }
    finally { setBusy(''); }
  }

  async function reopen() {
    if (busy || !item.elicitationId || !onOpen) return;
    setBusy('open');
    setFailure('');
    try { await onOpen(item.elicitationId); }
    catch (value) { setFailure(String((value as { message?: string })?.message ?? value)); }
    finally { setBusy(''); }
  }

  return <section
    className={docked ? styles.askDockedForm : cardStyles.card}
    data-item-id={item.id}
    data-card="url-elicitation"
    data-decision={item.decision}
    data-request-id={item.requestId ?? undefined}
    data-elicitation-id={item.elicitationId ?? undefined}
    aria-label={t('sessions.acpUrlTitle', { tool: toolName })}
  >
    {!docked && <div className={cardStyles.cardHead}>
      <strong className={cardStyles.cardTitle}><Icon name="link" size={13} />{t('sessions.acpUrlTitle', { tool: toolName })}</strong>
      <span className={cardStyles.cardTag}>{t('sessions.acpCardUrl')}</span>
    </div>}
    {copy.continuesInBackground && <p className={styles.askBackgroundNote} data-ask-background-note="">
      <Icon name="info" size={12} />
      <span>{t('sessions.acpAskDockBackgroundNote')}</span>
    </p>}
    {copy.message && !copy.redundantMessage && <p className={cardStyles.plainText}>{visibleControls(copy.message)}</p>}
    <dl className={cardStyles.accessFacts}>
      <dt>{t('sessions.acpUrlSite')}</dt><dd><span data-url-site="">{item.site ?? t('sessions.acpUrlSiteUnknown')}</span></dd>
      <dt>{t('sessions.acpUrlAddress')}</dt><dd><code data-url-address="">{visibleControls(item.url ?? '')}</code></dd>
      <dt>{t('sessions.acpUrlAction')}</dt><dd>{t('sessions.acpUrlActionHint')}</dd>
    </dl>
    {state && <p className={cardStyles.plainText} data-url-state={state}>
      {t(state === 'accepted' ? 'sessions.acpUrlWaiting'
        : state === 'completed' ? 'sessions.acpUrlDone'
          : 'sessions.acpUrlOpenFailed')}
    </p>}
    {item.detail && <p className={styles.error} role="alert">{visibleControls(item.detail)}</p>}
    {failure && <p className={styles.error} role="alert">{failure}</p>}
    <div className={styles.askActions}>
      {pending && <>
        <button type="button" className={styles.button} data-variant="primary" disabled={!!busy} onClick={() => void respond('accept')}>{t('sessions.acpUrlAccept')}</button>
        <button type="button" className={styles.button} disabled={!!busy} onClick={() => void respond('decline')}>{t('sessions.acpUrlDecline')}</button>
        <button type="button" className={styles.button} data-variant="quiet" disabled={!!busy} onClick={() => void respond('cancel')}>{t('sessions.acpFormCancel')}</button>
      </>}
      {item.decision === 'open_failed' && onOpen && item.elicitationId &&
        <button type="button" className={styles.button} disabled={!!busy} onClick={() => void reopen()}>{t('sessions.acpUrlReopen')}</button>}
    </div>
  </section>;
}

function inputType(field: AcpElicitationField): string {
  if (field.type === 'number' || field.type === 'integer') return 'number';
  switch (field.format) {
    case 'email': return 'email';
    case 'uri': return 'url';
    case 'date': return 'date';
    default: return 'text';
  }
}

/**
 * A structured question the agent asked, as a form. Single- and multi-choice fields
 * render as keyboard-friendly clickable option cards (never native `<select>`), with
 * full choice descriptions and localized bridge boilerplate copy (R7). Draft values
 * can be owned externally by `AcpAskUserDock` (keyed per requestId) so concurrent
 * questions and background streaming never wipe user input.
 */
export function AcpElicitationForm({
  item,
  toolName,
  answerable,
  onRespond,
  onRespondUrl,
  onOpenUrl,
  draftValues,
  onDraftChange,
  precedingAgentText,
  docked = false,
}: {
  item: AcpElicitation;
  toolName: string;
  answerable: boolean;
  onRespond: (requestId: string, action: ElicitationAction, content: Record<string, unknown> | null) => Promise<void>;
  /** url mode: accept/decline/cancel, answered by its own request id. */
  onRespondUrl?: (requestId: string, action: ElicitationAction) => Promise<void>;
  /** url mode: try opening the accepted page again. */
  onOpenUrl?: (elicitationId: string) => Promise<void>;
  /** Controlled draft values isolated by requestId in AcpAskUserDock. */
  draftValues?: Record<string, FormValue>;
  onDraftChange?: (values: Record<string, FormValue>) => void;
  /** Adjacent agent reply text used to deduplicate identical question copy. */
  precedingAgentText?: string | null;
  /** Compact presentation when rendered inside AcpAskUserDock. */
  docked?: boolean;
}) {
  const { t } = useTranslation();
  const formId = useId();
  const schema = item.requestedSchema ?? { properties: {} };
  const [localValues, setLocalValues] = useState<Record<string, FormValue>>(() => initialFormValues(schema));
  const [errors, setErrors] = useState<FormErrors>({});
  const [busy, setBusy] = useState('');
  const [failure, setFailure] = useState('');
  const radioRefs = useRef(new Map<string, Array<HTMLButtonElement | null>>());
  const values = draftValues ?? localValues;
  const required = new Set(schema.required ?? []);
  const fields = Object.entries(schema.properties ?? {});
  const disabled = !answerable || !!busy || !item.requestId;

  function commitValues(next: Record<string, FormValue>) {
    if (onDraftChange) onDraftChange(next);
    else setLocalValues(next);
  }

  function update(name: string, value: FormValue): Record<string, FormValue> {
    const next = { ...values, [name]: value };
    commitValues(next);
    if (errors[name]) {
      setErrors((current) => {
        const cleaned = { ...current };
        delete cleaned[name];
        return cleaned;
      });
    }
    return next;
  }

  async function respond(action: ElicitationAction, overrideValues?: Record<string, FormValue>) {
    if (disabled || !item.requestId) return;
    let content: Record<string, unknown> | null = null;
    if (action === 'accept') {
      const checked = validateForm(schema, overrideValues ?? values);
      setErrors(checked.errors);
      if (!checked.content) return;
      content = checked.content;
    }
    setBusy(action);
    setFailure('');
    try { await onRespond(item.requestId, action, content); }
    catch (value) { setFailure(String((value as { message?: string })?.message ?? value)); }
    finally { setBusy(''); }
  }

  // A url request has no fields: it shows where the page leads and answers once.
  if (item.mode === 'url') {
    return <UrlElicitationCard
      item={item}
      toolName={toolName}
      answerable={answerable}
      docked={docked}
      precedingAgentText={precedingAgentText}
      onRespond={onRespondUrl}
      onOpen={onOpenUrl}
    />;
  }

  const copy = normalizeElicitationCopy(item.message, schema, precedingAgentText);
  const errorCount = Object.keys(errors).length;
  const hasChoiceField = fields.some(([, field]) =>
    field.type === 'array' ? fieldChoices(field.items ?? {}).length > 0 : fieldChoices(field).length > 0);

  function focusRadio(name: string, index: number) {
    radioRefs.current.get(name)?.[index]?.focus();
  }

  function handleRadioKeyDown(
    event: ReactKeyboardEvent<HTMLButtonElement>,
    name: string,
    choices: ReturnType<typeof fieldChoices>,
    index: number,
  ) {
    if (disabled || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
      event.preventDefault();
      const next = (index + 1) % choices.length;
      update(name, choices[next].value);
      focusRadio(name, next);
      return;
    }
    if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
      event.preventDefault();
      const next = (index - 1 + choices.length) % choices.length;
      update(name, choices[next].value);
      focusRadio(name, next);
      return;
    }
    if (event.key === 'Home') {
      event.preventDefault();
      update(name, choices[0].value);
      focusRadio(name, 0);
      return;
    }
    if (event.key === 'End') {
      event.preventDefault();
      const last = choices.length - 1;
      update(name, choices[last].value);
      focusRadio(name, last);
      return;
    }
    if (!event.ctrlKey && !event.metaKey && !event.altKey && /^[1-9]$/.test(event.key)) {
      const target = Number(event.key) - 1;
      if (target >= 0 && target < choices.length) {
        event.preventDefault();
        update(name, choices[target].value);
        focusRadio(name, target);
      }
      return;
    }
    if (event.key === ' ') {
      event.preventDefault();
      update(name, choices[index].value);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const nextValues = update(name, choices[index].value);
      void respond('accept', nextValues);
    }
  }

  function fieldView(name: string, field: AcpElicitationField) {
    const id = `${formId}-${name}`;
    const fieldCopy = normalizeElicitationField(name, field);
    const labelText = fieldCopy.labelKey ? t(fieldCopy.labelKey) : fieldCopy.label;
    const error = errors[name];
    const describedBy = [fieldCopy.description ? `${id}-hint` : '', error ? `${id}-error` : ''].filter(Boolean).join(' ') || undefined;
    const value = values[name];
    const head = <span className={styles.fieldHead}>{visibleControls(labelText)}{required.has(name) && <span className={styles.fieldRequired} aria-hidden="true">*</span>}</span>;
    const hint = fieldCopy.description ? <span id={`${id}-hint`} className={styles.fieldHint}>{visibleControls(fieldCopy.description)}</span> : null;
    const message = error ? <span id={`${id}-error`} className={styles.fieldError}>{error.values ? t(error.key, error.values) : t(error.key)}</span> : null;

    if (field.type === 'boolean') {
      return <div key={name} className={styles.field} data-field={name}>
        <label className={styles.fieldInline}>
          <input type="checkbox" role="switch" checked={value === true} disabled={disabled} aria-describedby={describedBy} onChange={(event) => update(name, event.currentTarget.checked)} />
          {head}
        </label>
        {hint}{message}
      </div>;
    }

    if (field.type === 'array') {
      const choices = fieldChoices(field.items ?? {});
      const list = Array.isArray(value) ? value : [];
      return <fieldset key={name} className={styles.field} data-field={name} aria-invalid={!!error || undefined} aria-describedby={describedBy}>
        <legend>{head}</legend>
        <div className={styles.choiceList} data-choice-mode="multi">
          {choices.map((choice) => {
            const checked = list.includes(choice.value);
            return <label key={choice.value} className={styles.choiceCard} data-selected={checked || undefined} data-disabled={disabled || undefined}>
              <input
                type="checkbox"
                className={styles.choiceCheckbox}
                checked={checked}
                disabled={disabled}
                onChange={(event) => update(name, event.currentTarget.checked ? [...list, choice.value] : list.filter((entry) => entry !== choice.value))}
              />
              <span className={styles.choiceCopy}>
                <span className={styles.choiceTitle}>{visibleControls(choice.title)}</span>
                {choice.description && <span className={styles.choiceDesc}>{visibleControls(choice.description)}</span>}
              </span>
            </label>;
          })}
        </div>
        {hint}{message}
      </fieldset>;
    }

    const choices = fieldChoices(field);
    if (choices.length) {
      const selectedValue = typeof value === 'string' ? value : '';
      const selectedIndex = choices.findIndex((choice) => choice.value === selectedValue);
      const tabIndexTarget = selectedIndex >= 0 ? selectedIndex : 0;
      return <div key={name} className={styles.field} data-field={name}>
        <span id={`${id}-label`} className={styles.fieldLabel}>{head}</span>
        <div
          id={id}
          role="radiogroup"
          aria-labelledby={`${id}-label`}
          aria-required={required.has(name) || undefined}
          aria-invalid={!!error || undefined}
          aria-describedby={describedBy}
          className={styles.choiceList}
          data-choice-mode="single"
        >
          {choices.map((choice, index) => {
            const selected = choice.value === selectedValue;
            return <button
              key={choice.value}
              ref={(node) => {
                const list = radioRefs.current.get(name) ?? [];
                list[index] = node;
                radioRefs.current.set(name, list);
              }}
              type="button"
              role="radio"
              aria-checked={selected}
              tabIndex={index === tabIndexTarget ? 0 : -1}
              className={styles.choiceCard}
              data-choice-value={choice.value}
              data-selected={selected || undefined}
              disabled={disabled}
              onClick={() => update(name, choice.value)}
              onKeyDown={(event) => handleRadioKeyDown(event, name, choices, index)}
            >
              {index < 9 && <span className={styles.choiceIndex} aria-hidden="true">{index + 1}</span>}
              <span className={styles.choiceRadioMark} aria-hidden="true">{selected && <Icon name="check" size={10} />}</span>
              <span className={styles.choiceCopy}>
                <span className={styles.choiceTitle}>{visibleControls(choice.title)}</span>
                {choice.description && <span className={styles.choiceDesc}>{visibleControls(choice.description)}</span>}
              </span>
            </button>;
          })}
        </div>
        {hint}{message}
      </div>;
    }

    return <div key={name} className={styles.field} data-field={name} data-note-field={fieldCopy.isNoteField || undefined}>
      <label htmlFor={id}>{head}</label>
      <input
        id={id}
        className={styles.fieldInput}
        type={inputType(field)}
        inputMode={field.type === 'integer' ? 'numeric' : field.type === 'number' ? 'decimal' : undefined}
        step={field.type === 'integer' ? 1 : field.type === 'number' ? 'any' : undefined}
        placeholder={fieldCopy.isNoteField ? t('sessions.acpAskAdditionalPlaceholder') : undefined}
        value={typeof value === 'string' ? value : ''}
        disabled={disabled}
        aria-required={required.has(name) || undefined}
        aria-invalid={!!error || undefined}
        aria-describedby={describedBy}
        onChange={(event) => update(name, event.currentTarget.value)}
      />
      {hint}{message}
    </div>;
  }

  return <form
    className={docked ? `${styles.askDockedForm} ${styles.form}` : `${cardStyles.card} ${styles.form}`}
    data-item-id={item.id}
    data-card="elicitation"
    data-decision={item.decision}
    data-request-id={item.requestId ?? undefined}
    aria-label={t('sessions.acpElicitationTitle', { tool: toolName })}
    aria-busy={!!busy || undefined}
    noValidate
    onKeyDown={(event) => {
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        void respond('accept');
      }
    }}
    onSubmit={(event) => { event.preventDefault(); void respond('accept'); }}
  >
    {!docked && <div className={cardStyles.cardHead}>
      <strong className={cardStyles.cardTitle}><Icon name="info" size={13} />{t('sessions.acpElicitationTitle', { tool: toolName })}</strong>
      <span className={cardStyles.cardTag}>{t('sessions.acpCardElicitation')}</span>
    </div>}
    {copy.continuesInBackground && <p className={styles.askBackgroundNote} data-ask-background-note="">
      <Icon name="info" size={12} />
      <span>{t('sessions.acpAskDockBackgroundNote')}</span>
    </p>}
    {copy.message && !copy.redundantMessage && <p className={styles.askPromptMessage}>{visibleControls(copy.message)}</p>}
    {fields.map(([name, field]) => fieldView(name, field))}
    {errorCount > 0 && <p className={styles.error} role="alert">{t('sessions.acpFormInvalid', { count: errorCount })}</p>}
    {failure && <p className={styles.error} role="alert">{failure}</p>}
    <div className={styles.askFooter}>
      <div className={styles.askActions}>
        <button type="submit" className={styles.button} data-variant="primary" disabled={disabled}>{busy === 'accept' ? t('sessions.acpSending') : t('sessions.acpFormSubmit')}</button>
        <button type="button" className={styles.button} disabled={disabled} onClick={() => void respond('decline')}>{t('sessions.acpFormDecline')}</button>
        <button type="button" className={styles.button} data-variant="quiet" disabled={disabled} onClick={() => void respond('cancel')}>{t('sessions.acpFormCancel')}</button>
      </div>
      {hasChoiceField && <span className={styles.askShortcutHint}>{t('sessions.acpAskShortcutHint')}</span>}
    </div>
  </form>;
}
