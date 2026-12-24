import { useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import type { AcpElicitation, AcpElicitationField } from '../../../types/acp';
import { askUserCopy } from './askUserCopy';
import type { AskUserFormStep, AskUserStepField } from './askUserModel';
import {
  fieldAllowsOther, fieldChoices, initialFormValues, normalizeElicitationCopy, normalizeElicitationField, validateForm,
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
function UrlElicitationCard({
  item,
  toolName,
  answerable,
  docked = false,
  hideFooter = false,
  precedingAgentText,
  onRespond,
  onOpen,
}: {
  item: AcpElicitation;
  toolName: string;
  answerable: boolean;
  docked?: boolean;
  hideFooter?: boolean;
  precedingAgentText?: string | null;
  onRespond?: (requestId: string, action: ElicitationAction) => Promise<void>;
  onOpen?: (elicitationId: string) => Promise<void>;
}) {
  const { t, i18n } = useTranslation();
  const uiCopy = askUserCopy(i18n.resolvedLanguage ?? i18n.language);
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
    {copy.message && !copy.redundantMessage && <p className={styles.askStepTitle} data-ask-step-title="">{visibleControls(copy.message)}</p>}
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
    {!hideFooter && <div className={styles.askActions}>
      {pending && <>
        <button type="button" className={styles.button} data-variant="primary" data-acp-url-accept="" disabled={!!busy} onClick={() => void respond('accept')}>{uiCopy.urlAccept}</button>
        <button type="button" className={styles.button} data-variant="quiet" data-acp-url-decline="" disabled={!!busy} onClick={() => void respond('decline')}>{uiCopy.urlDecline}</button>
      </>}
      {item.decision === 'open_failed' && onOpen && item.elicitationId &&
        <button type="button" className={styles.button} disabled={!!busy} onClick={() => void reopen()}>{t('sessions.acpUrlReopen')}</button>}
    </div>}
  </section>;
}

function composeMultiValues(presets: readonly string[], otherOn: boolean, custom: string): string[] {
  const result = [...presets];
  if (otherOn && custom.trim() && !result.includes(custom)) {
    result.push(custom);
  }
  return result;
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
 * A structured question the agent asked, as a form. Strictly orders every field top-down:
 * Title → Full question description/context → Options/input → Optional supplementary note →
 * Concise action bar (R9). When docked inside `AcpAskUserDock`, renders a single focused
 * `AskUserFormStep` with external draft & step-navigation control.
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
  formId: externalFormId,
  step,
  externalErrors,
  onClearFieldError,
  onFieldTouched,
  onSingleChoiceSelect,
  onAdvanceStep,
  onSubmitRequest,
  isMultiStep = false,
  isLastStep = true,
  hideFooter = false,
  externalBusy = false,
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
  /** Optional form element id so an external fixed dock footer can submit the form. */
  formId?: string;
  /** Focused single logical step (primary field + paired note) when docked in the AskUser wizard. */
  step?: AskUserFormStep;
  /** Controlled field validation errors from the wizard host. */
  externalErrors?: FormErrors;
  onClearFieldError?: (fieldName: string) => void;
  onFieldTouched?: (fieldName: string) => void;
  /** Invoked when a single-choice radio option is deliberately chosen (click or 1–9). */
  onSingleChoiceSelect?: (fieldName: string, value: string, nextValues: Record<string, FormValue>) => void;
  /** Advances to the next step on Enter in a multi-step wizard without submitting mid-form. */
  onAdvanceStep?: () => void;
  /** Invoked when submitting from the final step or via Ctrl/Cmd+Enter. */
  onSubmitRequest?: (overrideValues?: Record<string, FormValue>) => void | Promise<void>;
  isMultiStep?: boolean;
  isLastStep?: boolean;
  /** Suppresses the internal footer when AcpAskUserDock renders a fixed bottom bar. */
  hideFooter?: boolean;
  externalBusy?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const uiCopy = askUserCopy(i18n.resolvedLanguage ?? i18n.language);
  const generatedId = useId();
  const formId = externalFormId ?? generatedId;
  const schema = item.requestedSchema ?? { properties: {} };
  const [localValues, setLocalValues] = useState<Record<string, FormValue>>(() => initialFormValues(schema));
  const [localErrors, setLocalErrors] = useState<FormErrors>({});
  const [otherActive, setOtherActive] = useState<Record<string, boolean>>({});
  const [otherDrafts, setOtherDrafts] = useState<Record<string, string>>({});
  const [multiPresetState, setMultiPresetState] = useState<Record<string, string[]>>({});
  const [busy, setBusy] = useState('');
  const [failure, setFailure] = useState('');
  const radioRefs = useRef(new Map<string, Array<HTMLButtonElement | null>>());
  const otherInputRefs = useRef(new Map<string, HTMLInputElement | null>());
  const otherDraftsRef = useRef<Record<string, string>>({});
  const values = draftValues ?? localValues;
  const errors = externalErrors ?? localErrors;
  const required = new Set(schema.required ?? []);
  const fields = Object.entries(schema.properties ?? {});
  const disabled = !answerable || !!busy || externalBusy || !item.requestId;

  function commitValues(next: Record<string, FormValue>) {
    if (onDraftChange) onDraftChange(next);
    else setLocalValues(next);
  }

  function update(name: string, value: FormValue): Record<string, FormValue> {
    const next = { ...values, [name]: value };
    commitValues(next);
    onFieldTouched?.(name);
    if (errors[name]) {
      if (onClearFieldError) {
        onClearFieldError(name);
      } else {
        setLocalErrors((current) => {
          const cleaned = { ...current };
          delete cleaned[name];
          return cleaned;
        });
      }
    }
    return next;
  }

  async function respond(action: ElicitationAction, overrideValues?: Record<string, FormValue>) {
    if (disabled || !item.requestId) return;
    if (action === 'accept' && onSubmitRequest) {
      await onSubmitRequest(overrideValues);
      return;
    }
    let content: Record<string, unknown> | null = null;
    if (action === 'accept') {
      const checked = validateForm(schema, overrideValues ?? values);
      setLocalErrors(checked.errors);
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
      hideFooter={hideFooter}
      precedingAgentText={precedingAgentText}
      onRespond={onRespondUrl}
      onOpen={onOpenUrl}
    />;
  }

  const copy = normalizeElicitationCopy(item.message, schema, precedingAgentText);
  const errorCount = Object.keys(errors).length;
  const hasChoiceField = step
    ? Boolean(step.primaryField && (step.primaryField.inputKind === 'single' || step.primaryField.inputKind === 'multi'))
    : fields.some(([, field]) =>
      field.type === 'array' ? fieldChoices(field.items ?? {}).length > 0 : fieldChoices(field).length > 0);

  function focusRadio(name: string, index: number) {
    radioRefs.current.get(name)?.[index]?.focus();
  }

  function handleRadioChoose(name: string, choiceValue: string) {
    setOtherActive((current) => (current[name] ? { ...current, [name]: false } : current));
    const nextValues = update(name, choiceValue);
    onSingleChoiceSelect?.(name, choiceValue, nextValues);
  }

  function activateOtherChoice(name: string, currentValue: string, isCustom: boolean) {
    const restored = otherActive[name]
      ? (otherDraftsRef.current[name] ?? currentValue)
      : (isCustom ? currentValue : (otherDraftsRef.current[name] ?? ''));
    setOtherActive((current) => ({ ...current, [name]: true }));
    setOtherDrafts((current) => ({ ...current, [name]: restored }));
    otherDraftsRef.current[name] = restored;
    update(name, restored);
    requestAnimationFrame(() => {
      otherInputRefs.current.get(name)?.focus();
    });
  }

  function handleRadioKeyDown(
    event: ReactKeyboardEvent<HTMLButtonElement>,
    name: string,
    choices: ReturnType<typeof fieldChoices>,
    index: number,
    allowsOther: boolean,
    currentValue: string,
    isCustom: boolean,
  ) {
    if (disabled || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    const total = choices.length + (allowsOther ? 1 : 0);
    const selectAt = (target: number, deliberate: boolean) => {
      if (allowsOther && target === choices.length) {
        focusRadio(name, target);
        if (deliberate) {
          activateOtherChoice(name, currentValue, isCustom);
        } else {
          const restored = otherActive[name]
            ? (otherDraftsRef.current[name] ?? currentValue)
            : (isCustom ? currentValue : (otherDraftsRef.current[name] ?? ''));
          setOtherActive((current) => ({ ...current, [name]: true }));
          setOtherDrafts((current) => ({ ...current, [name]: restored }));
          otherDraftsRef.current[name] = restored;
          update(name, restored);
        }
        return;
      }
      if (target < 0 || target >= choices.length) return;
      focusRadio(name, target);
      if (deliberate) handleRadioChoose(name, choices[target].value);
      else {
        setOtherActive((current) => (current[name] ? { ...current, [name]: false } : current));
        update(name, choices[target].value);
      }
    };
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
      event.preventDefault();
      selectAt((index + 1) % total, false);
      return;
    }
    if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
      event.preventDefault();
      selectAt((index - 1 + total) % total, false);
      return;
    }
    if (event.key === 'Home') {
      event.preventDefault();
      selectAt(0, false);
      return;
    }
    if (event.key === 'End') {
      event.preventDefault();
      selectAt(total - 1, false);
      return;
    }
    if (!event.ctrlKey && !event.metaKey && !event.altKey && /^[1-9]$/.test(event.key)) {
      const target = Number(event.key) - 1;
      if (target >= 0 && target < total) {
        event.preventDefault();
        selectAt(target, true);
      }
      return;
    }
    if (event.key === ' ') {
      event.preventDefault();
      if (allowsOther && index === choices.length) {
        activateOtherChoice(name, currentValue, isCustom);
      } else {
        setOtherActive((current) => (current[name] ? { ...current, [name]: false } : current));
        update(name, choices[index].value);
      }
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      if (allowsOther && index === choices.length) {
        activateOtherChoice(name, currentValue, isCustom);
        return;
      }
      setOtherActive((current) => (current[name] ? { ...current, [name]: false } : current));
      const nextValues = update(name, choices[index].value);
      if (isMultiStep && !isLastStep) {
        onAdvanceStep?.();
      } else {
        void respond('accept', nextValues);
      }
    }
  }

  function renderField(
    name: string,
    field: AcpElicitationField,
    options?: {
      headingOverride?: string;
      contextLead?: string | null;
      asNote?: boolean;
      stepField?: AskUserStepField;
    },
  ) {
    const id = `${formId}-${name}`;
    const fieldCopy = options?.stepField
      ? {
        labelKey: options.stepField.labelKey,
        label: options.stepField.label,
        description: options.stepField.description,
        isNoteField: options.stepField.isNoteField,
      }
      : normalizeElicitationField(name, field);
    const labelText = options?.headingOverride ?? (fieldCopy.labelKey ? t(fieldCopy.labelKey) : fieldCopy.label);
    const error = errors[name];
    const hasDesc = Boolean(fieldCopy.description);
    const hasLead = Boolean(options?.contextLead);
    const describedBy = [
      hasLead ? `${id}-lead` : '',
      hasDesc ? `${id}-hint` : '',
      error ? `${id}-error` : '',
    ].filter(Boolean).join(' ') || undefined;
    const value = values[name];
    const isRequired = required.has(name);
    const isPrimaryStep = Boolean(step && !options?.asNote);
    const titleClass = isPrimaryStep ? styles.askStepTitle : styles.fieldHead;
    const head = <span className={titleClass} data-ask-step-title={isPrimaryStep ? '' : undefined}>
      {visibleControls(labelText)}
      {isRequired && <span className={styles.fieldRequired} aria-hidden="true">*</span>}
    </span>;
    const leadNode = hasLead && options?.contextLead
      ? <p id={`${id}-lead`} className={styles.askStepLead} data-ask-step-context="">{visibleControls(options.contextLead)}</p>
      : null;
    const descNode = hasDesc && fieldCopy.description
      ? <p id={`${id}-hint`} className={isPrimaryStep ? styles.askStepDescription : styles.fieldDescription} data-ask-step-description="">{visibleControls(fieldCopy.description)}</p>
      : null;
    const message = error
      ? <span id={`${id}-error`} className={styles.fieldError} role="alert">{error.values ? t(error.key, error.values) : t(error.key)}</span>
      : null;

    if (field.type === 'boolean') {
      return <div key={name} className={styles.field} data-field={name}>
        <div className={styles.askFieldHeader}>
          <label htmlFor={id} id={`${id}-label`} className={styles.fieldLabel}>{head}</label>
          {leadNode}
          {descNode}
        </div>
        <label className={styles.fieldInline}>
          <input
            id={id}
            type="checkbox"
            role="switch"
            checked={value === true}
            disabled={disabled}
            aria-labelledby={`${id}-label`}
            aria-describedby={describedBy}
            onChange={(event) => update(name, event.currentTarget.checked)}
          />
          <span className={styles.fieldSwitchState}>{t(value === true ? 'sessions.acpSettingOn' : 'sessions.acpSettingOff')}</span>
        </label>
        {message}
      </div>;
    }

    if (field.type === 'array') {
      const choices = fieldChoices(field.items ?? {});
      const otherSpec = fieldAllowsOther(field.items);
      const list = Array.isArray(value) ? value : [];
      const presetValues = new Set(choices.map((choice) => choice.value));
      const inferredCustom = list.find((entry) => !presetValues.has(entry)) ?? '';
      const inferredPresets = list.filter((entry) => presetValues.has(entry));
      const isOtherActive = name in otherActive ? otherActive[name] : inferredCustom.length > 0;
      const customText = name in otherDrafts ? otherDrafts[name] : inferredCustom;
      const checkedPresets = otherSpec.allowed
        ? (name in multiPresetState ? multiPresetState[name] : inferredPresets)
        : list;
      const otherChecked = otherSpec.allowed && isOtherActive;
      return <fieldset key={name} className={styles.field} data-field={name} aria-invalid={!!error || undefined} aria-describedby={describedBy}>
        <legend className={styles.askFieldLegend}>
          {head}
          <span className={styles.askMultiBadge}>{uiCopy.multiChoiceHint}</span>
        </legend>
        {leadNode}
        {descNode}
        <div className={styles.choiceList} data-choice-mode="multi">
          {choices.map((choice, index) => {
            const checked = checkedPresets.includes(choice.value);
            return <label key={choice.value} className={styles.choiceCard} data-selected={checked || undefined} data-disabled={disabled || undefined} data-choice-value={choice.value}>
              {index < 9 && <span className={styles.choiceIndex} aria-hidden="true">{index + 1}</span>}
              <input
                type="checkbox"
                className={styles.choiceCheckbox}
                checked={checked}
                disabled={disabled}
                onChange={(event) => {
                  const isChecked = event.currentTarget.checked;
                  if (!otherSpec.allowed) {
                    update(name, isChecked ? [...list, choice.value] : list.filter((entry) => entry !== choice.value));
                    return;
                  }
                  const nextPresets = isChecked
                    ? (checkedPresets.includes(choice.value) ? checkedPresets : [...checkedPresets, choice.value])
                    : checkedPresets.filter((entry) => entry !== choice.value);
                  setMultiPresetState((current) => ({ ...current, [name]: nextPresets }));
                  if (!(name in otherActive) && otherChecked) {
                    setOtherActive((current) => ({ ...current, [name]: true }));
                  }
                  if (!(name in otherDrafts) && customText) {
                    setOtherDrafts((current) => ({ ...current, [name]: customText }));
                    otherDraftsRef.current[name] = customText;
                  }
                  update(name, composeMultiValues(nextPresets, otherChecked, customText));
                }}
              />
              <span className={styles.choiceCopy}>
                <span className={styles.choiceTitle}>{visibleControls(choice.title)}</span>
                {choice.description && <span className={styles.choiceDesc}>{visibleControls(choice.description)}</span>}
              </span>
            </label>;
          })}
          {otherSpec.allowed && <label className={styles.choiceCard} data-selected={otherChecked || undefined} data-disabled={disabled || undefined} data-choice-other="">
            {choices.length < 9 && <span className={styles.choiceIndex} aria-hidden="true">{choices.length + 1}</span>}
            <input
              type="checkbox"
              className={styles.choiceCheckbox}
              checked={otherChecked}
              disabled={disabled}
              onChange={(event) => {
                const checked = event.currentTarget.checked;
                setOtherActive((current) => ({ ...current, [name]: checked }));
                setMultiPresetState((current) => (name in current ? current : { ...current, [name]: checkedPresets }));
                if (checked) {
                  const saved = name in otherDrafts ? otherDrafts[name] : (otherDraftsRef.current[name] ?? customText);
                  setOtherDrafts((current) => ({ ...current, [name]: saved }));
                  otherDraftsRef.current[name] = saved;
                  update(name, composeMultiValues(checkedPresets, true, saved));
                  requestAnimationFrame(() => { otherInputRefs.current.get(name)?.focus(); });
                } else {
                  setOtherDrafts((current) => (name in current ? current : { ...current, [name]: customText }));
                  otherDraftsRef.current[name] = customText;
                  update(name, composeMultiValues(checkedPresets, false, customText));
                }
              }}
            />
            <span className={styles.choiceCopy}>
              <span className={styles.choiceTitle}>{visibleControls(otherSpec.label || t('sessions.acpAskOtherOption'))}</span>
            </span>
          </label>}
        </div>
        {otherChecked && <div className={styles.askOtherInputWrap}>
          <input
            ref={(node) => { otherInputRefs.current.set(name, node); }}
            type="text"
            className={styles.fieldInput}
            data-acp-other-input={name}
            placeholder={t('sessions.acpAskOtherPlaceholder')}
            value={customText}
            disabled={disabled}
            onChange={(event) => {
              const nextText = event.currentTarget.value;
              setOtherActive((current) => (current[name] ? current : { ...current, [name]: true }));
              setMultiPresetState((current) => (name in current ? current : { ...current, [name]: checkedPresets }));
              setOtherDrafts((current) => ({ ...current, [name]: nextText }));
              otherDraftsRef.current[name] = nextText;
              update(name, composeMultiValues(checkedPresets, true, nextText));
            }}
          />
        </div>}
        {message}
      </fieldset>;
    }

    const choices = fieldChoices(field);
    if (choices.length) {
      const otherSpec = fieldAllowsOther(field);
      const selectedValue = typeof value === 'string' ? value : '';
      const selectedIndex = choices.findIndex((choice) => choice.value === selectedValue);
      const isCustomSelected = otherSpec.allowed && selectedValue.length > 0 && selectedIndex < 0;
      const otherExplicit = Boolean(otherActive[name]);
      const otherSelected = otherSpec.allowed && (otherExplicit || isCustomSelected);
      const otherInputValue = otherExplicit
        ? (otherDrafts[name] ?? selectedValue)
        : (isCustomSelected ? selectedValue : '');
      const tabIndexTarget = otherSelected ? choices.length : (selectedIndex >= 0 ? selectedIndex : 0);
      return <div key={name} className={styles.field} data-field={name}>
        <div className={styles.askFieldHeader}>
          <span id={`${id}-label`} className={styles.fieldLabel}>{head}</span>
          {leadNode}
          {descNode}
        </div>
        <div
          id={id}
          role="radiogroup"
          aria-labelledby={`${id}-label`}
          aria-required={isRequired || undefined}
          aria-invalid={!!error || undefined}
          aria-describedby={describedBy}
          className={styles.choiceList}
          data-choice-mode="single"
        >
          {choices.map((choice, index) => {
            const selected = !otherSelected && choice.value === selectedValue;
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
              onClick={() => handleRadioChoose(name, choice.value)}
              onKeyDown={(event) => handleRadioKeyDown(event, name, choices, index, otherSpec.allowed, selectedValue, isCustomSelected)}
            >
              {index < 9 && <span className={styles.choiceIndex} aria-hidden="true">{index + 1}</span>}
              <span className={styles.choiceRadioMark} aria-hidden="true">{selected && <Icon name="check" size={10} />}</span>
              <span className={styles.choiceCopy}>
                <span className={styles.choiceTitle}>{visibleControls(choice.title)}</span>
                {choice.description && <span className={styles.choiceDesc}>{visibleControls(choice.description)}</span>}
              </span>
            </button>;
          })}
          {otherSpec.allowed && <button
            ref={(node) => {
              const list = radioRefs.current.get(name) ?? [];
              list[choices.length] = node;
              radioRefs.current.set(name, list);
            }}
            type="button"
            role="radio"
            aria-checked={otherSelected}
            tabIndex={tabIndexTarget === choices.length ? 0 : -1}
            className={styles.choiceCard}
            data-choice-other=""
            data-selected={otherSelected || undefined}
            disabled={disabled}
            onClick={() => activateOtherChoice(name, selectedValue, isCustomSelected)}
            onKeyDown={(event) => handleRadioKeyDown(event, name, choices, choices.length, true, selectedValue, isCustomSelected)}
          >
            {choices.length < 9 && <span className={styles.choiceIndex} aria-hidden="true">{choices.length + 1}</span>}
            <span className={styles.choiceRadioMark} aria-hidden="true">{otherSelected && <Icon name="check" size={10} />}</span>
            <span className={styles.choiceCopy}>
              <span className={styles.choiceTitle}>{visibleControls(otherSpec.label || t('sessions.acpAskOtherOption'))}</span>
            </span>
          </button>}
        </div>
        {otherSelected && <div className={styles.askOtherInputWrap}>
          <input
            ref={(node) => { otherInputRefs.current.set(name, node); }}
            type="text"
            className={styles.fieldInput}
            data-acp-other-input={name}
            placeholder={t('sessions.acpAskOtherPlaceholder')}
            value={otherInputValue}
            disabled={disabled}
            aria-required={isRequired || undefined}
            aria-invalid={!!error || undefined}
            aria-describedby={describedBy}
            onChange={(event) => {
              const nextText = event.currentTarget.value;
              setOtherActive((current) => (current[name] ? current : { ...current, [name]: true }));
              setOtherDrafts((current) => ({ ...current, [name]: nextText }));
              otherDraftsRef.current[name] = nextText;
              update(name, nextText);
            }}
          />
        </div>}
        {message}
      </div>;
    }

    const useTextarea = Boolean(options?.asNote || fieldCopy.isNoteField) && field.type === 'string' && !field.format;
    return <div
      key={name}
      className={options?.asNote ? `${styles.field} ${styles.askNoteBlock}` : styles.field}
      data-field={name}
      data-note-field={(options?.asNote || fieldCopy.isNoteField) || undefined}
    >
      <label htmlFor={id} className={options?.asNote ? styles.askNoteLabel : styles.fieldLabel}>{head}</label>
      {leadNode}
      {descNode}
      {useTextarea ? <textarea
        id={id}
        rows={2}
        className={styles.askNoteTextarea}
        placeholder={t('sessions.acpAskAdditionalPlaceholder')}
        value={typeof value === 'string' ? value : ''}
        disabled={disabled}
        aria-required={isRequired || undefined}
        aria-invalid={!!error || undefined}
        aria-describedby={describedBy}
        onChange={(event) => update(name, event.currentTarget.value)}
      /> : <input
        id={id}
        className={styles.fieldInput}
        type={inputType(field)}
        inputMode={field.type === 'integer' ? 'numeric' : field.type === 'number' ? 'decimal' : undefined}
        step={field.type === 'integer' ? 1 : field.type === 'number' ? 'any' : undefined}
        placeholder={fieldCopy.isNoteField ? t('sessions.acpAskAdditionalPlaceholder') : undefined}
        value={typeof value === 'string' ? value : ''}
        disabled={disabled}
        aria-required={isRequired || undefined}
        aria-invalid={!!error || undefined}
        aria-describedby={describedBy}
        onChange={(event) => update(name, event.currentTarget.value)}
      />}
      {message}
    </div>;
  }

  function handleFormKeyDown(event: ReactKeyboardEvent<HTMLFormElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      void respond('accept');
      return;
    }
    if (
      event.key === 'Enter'
      && !event.shiftKey
      && !event.ctrlKey
      && !event.metaKey
      && !event.altKey
      && isMultiStep
      && !isLastStep
    ) {
      const target = event.target as HTMLElement | null;
      if (target && target.tagName !== 'TEXTAREA' && target.tagName !== 'BUTTON') {
        event.preventDefault();
        onAdvanceStep?.();
      }
    }
  }

  return <form
    id={formId}
    className={docked ? `${styles.askDockedForm} ${styles.form}` : `${cardStyles.card} ${styles.form}`}
    data-item-id={item.id}
    data-card="elicitation"
    data-decision={item.decision}
    data-request-id={item.requestId ?? undefined}
    aria-label={t('sessions.acpElicitationTitle', { tool: toolName })}
    aria-busy={(!!busy || externalBusy) || undefined}
    noValidate
    onKeyDown={handleFormKeyDown}
    onSubmit={(event) => {
      event.preventDefault();
      if (isMultiStep && !isLastStep) {
        onAdvanceStep?.();
      } else {
        void respond('accept');
      }
    }}
  >
    {!docked && <div className={cardStyles.cardHead}>
      <strong className={cardStyles.cardTitle}><Icon name="info" size={13} />{t('sessions.acpElicitationTitle', { tool: toolName })}</strong>
      <span className={cardStyles.cardTag}>{t('sessions.acpCardElicitation')}</span>
    </div>}
    {(step ? step.continuesInBackground : copy.continuesInBackground) && <p className={styles.askBackgroundNote} data-ask-background-note="">
      <Icon name="info" size={12} />
      <span>{t('sessions.acpAskDockBackgroundNote')}</span>
    </p>}

    {step ? <>
      {step.primaryField
        ? renderField(step.primaryField.name, step.primaryField.field, {
          headingOverride: step.title,
          contextLead: step.promptMessage,
          stepField: step.primaryField,
        })
        : <div className={styles.askFieldHeader}>
          <span className={styles.askStepTitle} data-ask-step-title="">
            {visibleControls(step.title || uiCopy.emptyStepFallbackTitle)}
          </span>
          {step.promptMessage && step.promptMessage !== step.title && <p className={styles.askStepLead} data-ask-step-context="">
            {visibleControls(step.promptMessage)}
          </p>}
        </div>}
      {step.noteField && renderField(step.noteField.name, step.noteField.field, {
        asNote: true,
        stepField: step.noteField,
      })}
    </> : <>
      {copy.message && !copy.redundantMessage && <p className={styles.askPromptMessage}>{visibleControls(copy.message)}</p>}
      {fields.map(([name, field]) => renderField(name, field))}
    </>}

    {!externalErrors && errorCount > 0 && <p className={styles.error} role="alert">{t('sessions.acpFormInvalid', { count: errorCount })}</p>}
    {failure && <p className={styles.error} role="alert">{failure}</p>}

    {!hideFooter && <div className={styles.askFooter}>
      <div className={styles.askActions}>
        <button type="submit" className={styles.button} data-variant="primary" data-acp-ask-submit="" disabled={disabled}>
          {busy === 'accept' ? t('sessions.acpSending') : uiCopy.submitSingle}
        </button>
        <button type="button" className={styles.button} data-variant="quiet" data-acp-ask-skip="" disabled={disabled} onClick={() => void respond('cancel')}>
          {uiCopy.skipCancel}
        </button>
      </div>
      {hasChoiceField && <span className={styles.askShortcutHint}>{uiCopy.shortcutSingleChoice}</span>}
    </div>}
  </form>;
}
