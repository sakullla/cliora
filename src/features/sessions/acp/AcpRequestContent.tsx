import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import type { AcpInboxRequest } from '../acpStore';
import { clipText, type PreviewField } from '../requestPreview';
import styles from './AcpRequestContent.module.css';

const PROSE = new Set<PreviewField['role']>(['title', 'reason', 'question', 'options']);
/** Names shown for the parameters that are folded away. */
const NAMED = 6;
const COMPACT_MAX_CHARS = 120;
const COMPACT_MAX_LINES = 2;
const COMPACT_HEAD_CHARS = 64;
const COMPACT_TAIL_CHARS = 48;

export type AcpRequestContentProps = {
  request?: AcpInboxRequest;
  id?: string;
  /** Tight 1–2 line summary layout for inbox rows and team action strips while preserving all safety markers. */
  compact?: boolean;
};

/** Clips long request values more tightly in compact mode so head, clip marker and tail remain visible without scrolling. */
export function clipRequestText(text: string, compact: boolean): { head: string; hidden: number; tail: string } {
  if (!compact) return clipText(text);
  const lines = text.split('\n');
  if (text.length <= COMPACT_MAX_CHARS && lines.length <= COMPACT_MAX_LINES) return { head: text, hidden: 0, tail: '' };
  let head = lines[0].slice(0, COMPACT_HEAD_CHARS);
  let tailLine = lines[lines.length - 1];
  if (!tailLine) {
    for (let i = lines.length - 2; i > 0; i -= 1) {
      if (lines[i].length > 0) { tailLine = lines[i]; break; }
    }
  }
  let tail = tailLine
    ? tailLine.slice(-COMPACT_TAIL_CHARS)
    : lines[0].length > head.length ? lines[0].slice(head.length).slice(-COMPACT_TAIL_CHARS) : '';
  if (/[\ud800-\udbff]$/.test(head)) head = head.slice(0, -1);
  if (/^[\udc00-\udfff]/.test(tail)) tail = tail.slice(1);
  const hidden = text.length - head.length - tail.length;
  return hidden > 0 ? { head, hidden, tail } : { head: text, hidden: 0, tail: '' };
}

function fieldValueText(field: PreviewField): string {
  return field.key && field.role !== 'other' ? `${field.key}: ${field.text}` : field.text;
}

/**
 * What a waiting request asks for, in fields. The global inbox and the team workspace both show
 * this one, so a request reads the same in both. A secret request has no preview and shows nothing.
 */
export function AcpRequestContent({ request, id, compact = false }: AcpRequestContentProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const preview = request?.preview;
  if (!preview) return null;
  const { main, more, raw, incomplete, masked, marked } = preview;
  const unread = raw !== null && request.kind === 'approval';
  const clip = (text: string) => clipRequestText(text, compact);
  const foldable = more.length > 0 || main.some((field) => clip(fieldValueText(field)).hidden > 0) || (raw !== null && clip(raw).hidden > 0);

  function label(field: PreviewField) {
    if (field.role === 'other') return field.key ?? '';
    return field.access ? t(`sessions.inboxAccess_${field.access}`)
      : field.change ? t(`sessions.inboxChange_${field.change}`) : t(`sessions.inboxField_${field.role}`);
  }
  function value(text: string, prose = false) {
    const clipped = clip(text);
    // An opened long value scrolls, so the keyboard has to reach it.
    const scrolls = open && clipped.hidden > 0;
    return <pre className={styles.value} data-prose={prose || undefined} dir={prose ? 'auto' : 'ltr'} tabIndex={scrolls ? 0 : undefined}>
      {open || !clipped.hidden ? text : <>{clipped.head}{'\n'}<em className={styles.gap} data-request-clipped={clipped.hidden}>{t('sessions.inboxClipped', { count: clipped.hidden })}</em>{'\n'}{clipped.tail}</>}
    </pre>;
  }

  return <div className={styles.content} id={id} data-request-content="" data-compact={compact || undefined} data-open={open || undefined}>
    <dl className={styles.fields} id={bodyId}>
      {[...main, ...(open ? more : [])].map((field, index) => <div key={index} className={styles.field} data-request-field={field.role} data-request-key={field.key}>
        <dt>{label(field)}</dt>
        <dd>{value(fieldValueText(field), PROSE.has(field.role))}</dd>
      </div>)}
      {raw !== null && <div className={styles.field} data-request-field="raw">
        <dt>{t('sessions.inboxField_raw')}</dt>
        <dd>{value(raw)}</dd>
      </div>}
    </dl>
    {(masked > 0 || incomplete || unread || marked) && <ul className={styles.notes}>
      {masked > 0 && <li data-request-masked={masked}>{t(request.kind === 'approval' ? 'sessions.inboxMaskedApproval' : 'sessions.inboxMasked', { count: masked })}</li>}
      {incomplete && <li data-request-incomplete="">{t(request.kind === 'approval' ? 'sessions.inboxIncompleteApproval' : 'sessions.inboxIncomplete')}</li>}
      {unread && <li data-request-unread="">{t('sessions.inboxUnreadApproval')}</li>}
      {marked && <li data-request-marked="">{t('sessions.inboxMarked')}</li>}
    </ul>}
    {!open && more.length > 0 && <p className={styles.rest} data-request-rest={more.length}>
      {t('sessions.inboxMoreFields', { count: more.length, names: more.slice(0, NAMED).map((field) => field.key ?? label(field)).join(', ') + (more.length > NAMED ? ', …' : '') })}
    </p>}
    {foldable && <button type="button" className={styles.toggle} data-request-toggle="" aria-expanded={open} aria-controls={bodyId}
      onClick={() => setOpen((shown) => !shown)}>
      <Icon name={open ? 'chevronUp' : 'chevronDown'} size={11} />
      {t(open ? 'sessions.inboxShowLess' : 'sessions.inboxShowAll')}
    </button>}
  </div>;
}
