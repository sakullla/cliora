import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { FilterSelect } from '../../../components/FilterSelect';
import { Icon } from '../../../components/Icon';
import { ToolIcon } from '../../../components/ToolIcon';
import { Button, IconButton } from '../../../components/ui';
import type { TeamMemberRecord } from '../../../types/team';
import { MAX_MAILBOX_BYTES, utf8ByteLength } from '../teamModel';
import { TeamTaskPicker } from '../TeamTaskPicker';
import { insertMention, mailRecipient, mentionAt, mentionChoices } from './mentions';
import { BROADCAST, type TeamViewState } from './workspaceModel';
import styles from '../TeamWorkspace.module.css';

type Mail = TeamViewState['mail'];

export function TeamComposer({ teamId, members, hasTasks, mail, busy, sending, error, onChange, onSend }: {
  teamId: string;
  members: readonly TeamMemberRecord[];
  hasTasks: boolean;
  mail: Mail;
  busy: boolean;
  /** This message is under way, maybe since before the page was left and opened again. */
  sending: boolean;
  /** Why the last message was not sent. */
  error: string;
  onChange: (patch: Partial<Mail>) => void;
  onSend: (to: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const listId = useId();
  const input = useRef<HTMLTextAreaElement>(null);
  /** Where the last typed character ended. Null once the caret was moved: only typing opens the list. */
  const [caret, setCaret] = useState<number | null>(null);
  const [composing, setComposing] = useState(false);
  /** The @ whose list was closed, for as long as this text stands there: after a choice, the whole name. */
  const [dismissed, setDismissed] = useState<{ start: number; text: string } | null>(null);
  const [active, setActive] = useState(0);
  const [asking, setAsking] = useState(false);
  const nextCaret = useRef<number | null>(null);

  const everyone = t('sessions.teamMailboxBroadcast');
  // Two members can have the same name. Then the role tells them apart, or else their place in the team.
  const people = useMemo(() => members.map((member, index) => {
    const same = members.filter((other) => other !== member && other.name.trim().toLowerCase() === member.name.trim().toLowerCase());
    const role = member.role.trim();
    const detail = !same.length ? undefined : role && !same.some((other) => other.role.trim() === role) ? role : `#${index + 1}`;
    return { id: member.id, name: member.name, toolId: member.toolId, detail };
  }), [members]);
  const targets = useMemo(() => [
    ...people, ...['zh', 'en'].map((language) => ({ id: BROADCAST, name: i18n.getFixedT(language)('sessions.teamMailboxBroadcast') })),
  ], [people, i18n]);
  const recipient = useMemo(() => mailRecipient(mail, targets, BROADCAST), [mail, targets]);
  const nameOf = (id: string) => {
    const person = people.find((item) => item.id === id);
    return person ? person.name + (person.detail ? ` (${person.detail})` : '') : everyone;
  };

  const mention = caret === null || composing ? null : mentionAt(mail.body, caret);
  const choices = mention && !(dismissed?.start === mention.start && mail.body.startsWith(dismissed.text, dismissed.start))
    ? mentionChoices(mention.query, [...people, { id: BROADCAST, name: everyone, toolId: '', detail: undefined }]) : [];
  const open = choices.length > 0;
  const current = Math.min(active, choices.length - 1);
  useEffect(() => { setActive(0); }, [mention?.start, mention?.query]);
  useEffect(() => { if (dismissed && !mail.body.startsWith(dismissed.text, dismissed.start)) setDismissed(null); }, [mail.body, dismissed]);
  useEffect(() => {
    if (open) document.getElementById(`${listId}-${current}`)?.scrollIntoView({ block: 'nearest' });
  }, [open, current, listId]);
  useLayoutEffect(() => {
    if (nextCaret.current === null) return;
    input.current?.setSelectionRange(nextCaret.current, nextCaret.current);
    nextCaret.current = null;
  }, [mail.body]);

  function choose(index: number) {
    if (!mention || caret === null) return;
    const next = insertMention(mail.body, caret, mention.start, choices[index], targets);
    if (next.body !== mail.body) nextCaret.current = next.caret;
    setCaret(null);
    setDismissed({ start: mention.start, text: '@' + choices[index].name.trim() });
    setAsking(false);
    onChange({ body: next.body, mention: next.mention });
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (!open || event.nativeEvent.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    if (event.key === 'ArrowDown') setActive((current + 1) % choices.length);
    else if (event.key === 'ArrowUp') setActive((current + choices.length - 1) % choices.length);
    else if (event.key === 'Enter' || event.key === 'Tab') choose(current);
    else if (event.key === 'Escape') setDismissed({ start: mention!.start, text: mail.body[mention!.start] });
    else return;
    // The panel around it would close with the same Escape.
    event.preventDefault();
    event.stopPropagation();
    event.nativeEvent.stopPropagation();
  }

  /** For the names that are in the text now, and without any for the messages after this one too. */
  function pick(to: string) {
    setAsking(false);
    onChange(recipient.key ? { to, mention: { to, key: recipient.key } } : { to });
  }
  function submit() {
    if (recipient.to === null) setAsking(true);
    else onSend(recipient.to);
  }

  const bytes = utf8ByteLength(mail.body);
  const tooLong = bytes > MAX_MAILBOX_BYTES;
  const blocked = !mail.body.trim() || tooLong || busy;
  return <div className={styles.composer} data-team-composer="" aria-busy={sending}>
    {open && <ul className={styles.mentions} id={listId} role="listbox" aria-label={t('sessions.teamMailMentionList')} data-team-mentions="">
      {choices.map((choice, index) => <li
        key={choice.id} id={`${listId}-${index}`} role="option" aria-selected={index === current} data-team-mention={choice.id}
        onMouseDown={(event) => event.preventDefault()} onMouseMove={() => { if (index !== current) setActive(index); }} onClick={() => choose(index)}
      >
        {choice.toolId ? <ToolIcon toolId={choice.toolId} size={16} /> : <Icon name="user" size={15} />}
        <span data-name="">{choice.name}</span>{choice.detail && <span data-detail="">{choice.detail}</span>}
      </li>)}
    </ul>}
    {error && <p className={styles.error} role="alert" data-team-error="">{t('sessions.teamMailNotSent')} {error}</p>}
    {mail.optionsOpen && <div className={styles.composerOptions}>
      <input type="text" aria-label={t('sessions.teamMailboxSubjectPlaceholder')} placeholder={t('sessions.teamMailboxSubjectPlaceholder')}
        value={mail.subject} onChange={(event) => onChange({ subject: event.currentTarget.value })} />
      {hasTasks && <TeamTaskPicker teamId={teamId} label={t('sessions.teamMailLinkTask')} selected={mail.task ? [mail.task] : []} onChange={([task]) => onChange({ task: task ?? null })} />}
      <label className={styles.check}>
        <input type="checkbox" data-team-inbox-only="" checked={mail.inboxOnly} onChange={(event) => onChange({ inboxOnly: event.currentTarget.checked })} />
        <span>{t('sessions.teamMailboxInboxOnly')}</span>
      </label>
    </div>}
    <textarea ref={input} rows={2} data-team-mailbox-input="" aria-label={t('sessions.teamMailboxBodyPlaceholder')} placeholder={t('sessions.teamMailboxBodyPlaceholder')}
      aria-autocomplete="list" aria-haspopup="listbox" aria-controls={open ? listId : undefined} aria-activedescendant={open ? `${listId}-${current}` : undefined}
      value={mail.body}
      onChange={(event) => { setCaret(event.currentTarget.selectionStart); setAsking(false); onChange({ body: event.currentTarget.value }); }}
      onSelect={(event) => { const { selectionStart, selectionEnd } = event.currentTarget; if (selectionStart !== caret || selectionEnd !== caret) setCaret(null); }}
      onBlur={() => { setCaret(null); setComposing(false); }}
      onCompositionStart={() => setComposing(true)}
      onCompositionEnd={(event) => { setComposing(false); setCaret(event.currentTarget.selectionStart); }}
      onKeyDown={onKeyDown} />
    {bytes > MAX_MAILBOX_BYTES * .75 && <span className={styles.quiet} data-over={tooLong || undefined} role={tooLong ? 'alert' : undefined}>
      {tooLong ? t('sessions.teamMailboxTooLarge') : `${bytes} / ${MAX_MAILBOX_BYTES} B`}
    </span>}
    {asking && recipient.issue && <div className={styles.composerOptions} data-team-mail-who={recipient.issue.kind}>
      <p className={styles.warnBanner} role="alert">{t(`sessions.teamMailWho_${recipient.issue.kind}`, { name: recipient.issue.name })}</p>
      <div className={styles.whoButtons}>
        {recipient.issue.choices.map((to) => <Button key={to} size="sm" data-team-mail-to={to} disabled={blocked} onClick={() => { setAsking(false); onSend(to); }}>
          {t('sessions.teamMailSendTo', { name: nameOf(to) })}
        </Button>)}
      </div>
    </div>}
    {sending && <span className={styles.quiet} role="status" data-team-mail-sending="">{t('sessions.teamMailSending')}</span>}
    <div className={styles.composerBar}>
      <FilterSelect className={styles.recipient} label={t('sessions.teamMailboxRecipient')} value={recipient.to ?? ''} placeholder={t('sessions.teamMailPickRecipient')}
        triggerData={{ 'data-team-mail-recipient': recipient.to ?? '' }}
        options={[{ value: BROADCAST, label: everyone }, ...people.map(({ id, name, detail }) => ({ value: id, label: name, detail }))]}
        onChange={pick} />
      <IconButton size="sm" aria-label={t('sessions.teamMailOptions')} aria-expanded={mail.optionsOpen} data-team-mail-options=""
        data-active={mail.inboxOnly || !!mail.task || !!mail.subject || undefined}
        icon={<Icon name="sliders" size={15} />} onClick={() => onChange({ optionsOpen: !mail.optionsOpen })} />
      <Button size="sm" data-team-mailbox-send="" loading={sending} disabled={blocked} onClick={submit}>{t('sessions.teamMailboxSend')}</Button>
    </div>
  </div>;
}
