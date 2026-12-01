import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import type { AcpElicitation, AcpElicitationField } from '../../../types/acp';
import { fieldChoices, initialFormValues, validateForm, type FormErrors, type FormValue } from './composerModel';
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
function UrlElicitationCard({ item, toolName, answerable, onRespond, onOpen }: {
  item: AcpElicitation;
  toolName: string;
  answerable: boolean;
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

  return <section className={cardStyles.card} data-item-id={item.id} data-card="url-elicitation" data-decision={item.decision}
    data-request-id={item.requestId ?? undefined} data-elicitation-id={item.elicitationId ?? undefined}
    aria-label={t('sessions.acpUrlTitle', { tool: toolName })}>
    <div className={cardStyles.cardHead}>
      <strong className={cardStyles.cardTitle}><Icon name="link" size={13} />{t('sessions.acpUrlTitle', { tool: toolName })}</strong>
      <span className={cardStyles.cardTag}>{t('sessions.acpCardUrl')}</span>
    </div>
    {item.message && <p className={cardStyles.plainText}>{visibleControls(item.message)}</p>}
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
    <div className={cardStyles.cardActions}>
      {pending && <>
        <button type="button" className={cardStyles.action} data-variant="primary" disabled={!!busy} onClick={() => void respond('accept')}>{t('sessions.acpUrlAccept')}</button>
        <button type="button" className={cardStyles.action} disabled={!!busy} onClick={() => void respond('decline')}>{t('sessions.acpUrlDecline')}</button>
        <button type="button" className={cardStyles.action} data-variant="quiet" disabled={!!busy} onClick={() => void respond('cancel')}>{t('sessions.acpFormCancel')}</button>
      </>}
      {item.decision === 'open_failed' && onOpen && item.elicitationId &&
        <button type="button" className={cardStyles.action} disabled={!!busy} onClick={() => void reopen()}>{t('sessions.acpUrlReopen')}</button>}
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
 * A structured question the agent asked, as a form. Every field follows its schema
 * (text with its format, numbers, a switch, a single or multiple choice); a value
 * that does not fit is marked and nothing is sent. Decline and cancel each send
 * their own answer. The answer is sent once; the card closes when the host confirms.
 */
export function AcpElicitationForm({ item, toolName, answerable, onRespond, onRespondUrl, onOpenUrl }: {
  item: AcpElicitation;
  toolName: string;
  answerable: boolean;
  onRespond: (requestId: string, action: ElicitationAction, content: Record<string, unknown> | null) => Promise<void>;
  /** url mode: accept/decline/cancel, answered by its own request id. */
  onRespondUrl?: (requestId: string, action: ElicitationAction) => Promise<void>;
  /** url mode: try opening the accepted page again. */
  onOpenUrl?: (elicitationId: string) => Promise<void>;
}) {
  const { t } = useTranslation();
  const formId = useId();
  const schema = item.requestedSchema ?? { properties: {} };
  const [values, setValues] = useState<Record<string, FormValue>>(() => initialFormValues(schema));
  const [errors, setErrors] = useState<FormErrors>({});
  const [busy, setBusy] = useState('');
  const [failure, setFailure] = useState('');
  const required = new Set(schema.required ?? []);
  const fields = Object.entries(schema.properties ?? {});
  const disabled = !answerable || !!busy || !item.requestId;

  function update(name: string, value: FormValue) {
    setValues((current) => ({ ...current, [name]: value }));
    if (errors[name]) setErrors((current) => { const next = { ...current }; delete next[name]; return next; });
  }

  async function respond(action: ElicitationAction) {
    if (disabled || !item.requestId) return;
    let content: Record<string, unknown> | null = null;
    if (action === 'accept') {
      const checked = validateForm(schema, values);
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

  const errorCount = Object.keys(errors).length;

  // A url request has no fields: it shows where the page leads and answers once.
  if (item.mode === 'url') {
    return <UrlElicitationCard item={item} toolName={toolName} answerable={answerable} onRespond={onRespondUrl} onOpen={onOpenUrl} />;
  }

  function fieldView(name: string, field: AcpElicitationField) {
    const id = `${formId}-${name}`;
    const label = field.title || name;
    const error = errors[name];
    const describedBy = [field.description ? `${id}-hint` : '', error ? `${id}-error` : ''].filter(Boolean).join(' ') || undefined;
    const value = values[name];
    const head = <span className={styles.fieldHead}>{label}{required.has(name) && <span className={styles.fieldRequired} aria-hidden="true">*</span>}</span>;
    const hint = field.description ? <span id={`${id}-hint`} className={styles.fieldHint}>{visibleControls(field.description)}</span> : null;
    const message = error ? <span id={`${id}-error`} className={styles.fieldError}>{t(error.key, error.values)}</span> : null;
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
        <div className={styles.fieldChoices}>
          {choices.map((choice) => <label key={choice.value} className={styles.fieldInline}>
            <input type="checkbox" checked={list.includes(choice.value)} disabled={disabled} onChange={(event) => update(name, event.currentTarget.checked ? [...list, choice.value] : list.filter((entry) => entry !== choice.value))} />
            <span>{choice.title}</span>
          </label>)}
        </div>
        {hint}{message}
      </fieldset>;
    }
    const choices = fieldChoices(field);
    if (choices.length) {
      return <div key={name} className={styles.field} data-field={name}>
        <label htmlFor={id}>{head}</label>
        <span className={`${styles.selectWrap} ${styles.fieldSelect}`}><select id={id} className={styles.fieldInput} value={typeof value === 'string' ? value : ''} disabled={disabled} aria-required={required.has(name) || undefined} aria-invalid={!!error || undefined} aria-describedby={describedBy} onChange={(event) => update(name, event.currentTarget.value)}>
          <option value="">{t('sessions.acpFormChoose')}</option>
          {choices.map((choice) => <option key={choice.value} value={choice.value}>{choice.title}</option>)}
        </select></span>
        {hint}{message}
      </div>;
    }
    return <div key={name} className={styles.field} data-field={name}>
      <label htmlFor={id}>{head}</label>
      <input id={id} className={styles.fieldInput} type={inputType(field)} inputMode={field.type === 'integer' ? 'numeric' : field.type === 'number' ? 'decimal' : undefined}
        step={field.type === 'integer' ? 1 : field.type === 'number' ? 'any' : undefined}
        value={typeof value === 'string' ? value : ''} disabled={disabled} aria-required={required.has(name) || undefined} aria-invalid={!!error || undefined} aria-describedby={describedBy}
        onChange={(event) => update(name, event.currentTarget.value)} />
      {hint}{message}
    </div>;
  }

  return <form className={`${cardStyles.card} ${styles.form}`} data-item-id={item.id} data-card="elicitation" data-decision={item.decision} data-request-id={item.requestId ?? undefined}
    aria-label={t('sessions.acpElicitationTitle', { tool: toolName })} noValidate onSubmit={(event) => { event.preventDefault(); void respond('accept'); }}>
    <div className={cardStyles.cardHead}>
      <strong className={cardStyles.cardTitle}><Icon name="info" size={13} />{t('sessions.acpElicitationTitle', { tool: toolName })}</strong>
      <span className={cardStyles.cardTag}>{t('sessions.acpCardElicitation')}</span>
    </div>
    <p className={cardStyles.plainText}>{visibleControls(item.message)}</p>
    {fields.map(([name, field]) => fieldView(name, field))}
    {errorCount > 0 && <p className={styles.error} role="alert">{t('sessions.acpFormInvalid', { count: errorCount })}</p>}
    {failure && <p className={styles.error} role="alert">{failure}</p>}
    <div className={cardStyles.cardActions}>
      <button type="submit" className={cardStyles.action} data-variant="primary" disabled={disabled}>{t('sessions.acpFormSubmit')}</button>
      <button type="button" className={cardStyles.action} disabled={disabled} onClick={() => void respond('decline')}>{t('sessions.acpFormDecline')}</button>
      <button type="button" className={cardStyles.action} data-variant="quiet" disabled={disabled} onClick={() => void respond('cancel')}>{t('sessions.acpFormCancel')}</button>
    </div>
  </form>;
}
