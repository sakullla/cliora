import { useTranslation } from 'react-i18next';
import { FilterSelect } from '../../../components/FilterSelect';
import { Icon } from '../../../components/Icon';
import { ToolIcon } from '../../../components/ToolIcon';
import { Button, Segmented } from '../../../components/ui';
import type { TaskReference, TeamActivityItem, TeamMemberRecord } from '../../../types/team';
import { isValidTimestamp, relativeTime } from '../../home/relativeTime';
import {
  activityKey, filterActivityItems, isValidActivityTimestamp, messageExcerpt, messageLabel,
  type ActivityKindFilter,
} from './workspaceModel';
import styles from '../TeamWorkspace.module.css';

const ACTIVITY_KINDS: readonly ActivityKindFilter[] = ['all', 'user', 'collaboration', 'tasks'];

type EntryProps = {
  item: TeamActivityItem;
  members: ReadonlyMap<string, TeamMemberRecord>;
  opened: boolean;
  onToggle: () => void;
  onOpenTask: (id: string) => void;
};

function Entry({ item, members, opened, onToggle, onOpenTask }: EntryProps) {
  const { t, i18n } = useTranslation();
  const message = item.kind === 'message' ? item.message : null;
  const label = message && messageLabel(message);
  const fromId = item.kind === 'message' ? item.message.fromMemberId : item.memberId;
  const from = fromId ? members.get(fromId) : undefined;
  const who = from?.name ?? (fromId ? t('sessions.teamFormerMember') : message && !label ? t('sessions.teamYou') : 'Cliora');
  const to = message && (message.toMemberId ? members.get(message.toMemberId)?.name ?? t('sessions.teamFormerMember') : t('sessions.teamMailboxBroadcast'));
  const task: TaskReference | null = item.task;
  const untitled = (subject: string) => ['zh', 'en'].some((language) => i18n.getFixedT(language)('sessions.teamMailboxDefaultSubject') === subject);
  const headline = message
    ? label ? t(`sessions.teamMessage_${label}`) : untitled(message.subject) ? '' : message.subject
    : t(item.kind === 'task_started' ? 'sessions.teamTaskStarted' : 'sessions.teamTaskFinished');
  const text = item.kind === 'message' ? item.message.body : item.kind === 'task_completed' ? item.summary : '';
  const excerpt = label ? '' : messageExcerpt(text);
  const shown = opened || excerpt === null ? text : excerpt;
  const validTime = isValidActivityTimestamp(item.at) && isValidTimestamp(item.at);
  const timeText = validTime ? relativeTime(item.at, i18n.language, 'short') : '';

  return <li className={styles.entry} data-team-activity={item.kind} data-team-mail-item={message?.id} data-message-kind={message?.kind}>
    <span className={styles.entryIcon} aria-hidden="true">{from ? <ToolIcon toolId={from.toolId} size={16} /> : <Icon name={who === 'Cliora' ? 'leaf' : 'user'} size={15} />}</span>
    <div className={styles.entryBody}>
      <p className={styles.entryHead}>
        <strong>{who}</strong>{to && <span> → {to}</span>}
        {validTime && timeText && <time dateTime={new Date(item.at).toISOString()} title={new Date(item.at).toLocaleString(i18n.language)}>{timeText}</time>}
        {message && !label && message.deliveryState !== 'read' && <span className={styles.quiet}>{t(`sessions.teamDelivery_${message.deliveryState}`)}</span>}
      </p>
      {(headline || task) && <p className={styles.entryLine}>
        {headline}{headline && task && (message && !label ? ' · ' : ' ')}
        {task && <button type="button" className={styles.link} onClick={() => onOpenTask(task.id)}>{task.title}</button>}
      </p>}
      {shown && <p className={styles.prose} data-team-message-text="">{shown}</p>}
      {text && excerpt !== null && <button type="button" className={styles.more} data-team-message-toggle="" aria-expanded={opened} onClick={onToggle}>
        {t(opened ? 'sessions.teamMessageLess' : label ? 'sessions.teamMessageOpen' : 'sessions.teamMessageMore')}
      </button>}
    </div>
  </li>;
}

export function TeamFeed({
  items,
  more,
  busy,
  members,
  opened,
  kind = 'all',
  showSystem = false,
  memberFilter = null,
  onKindChange,
  onShowSystemChange,
  onMemberFilterChange,
  onToggle,
  onMore,
  onOpenTask,
}: {
  items: readonly TeamActivityItem[];
  more: boolean;
  busy: boolean;
  members: ReadonlyMap<string, TeamMemberRecord>;
  opened: readonly string[];
  kind?: ActivityKindFilter;
  showSystem?: boolean;
  memberFilter?: string | null;
  onKindChange?: (kind: ActivityKindFilter) => void;
  onShowSystemChange?: (show: boolean) => void;
  onMemberFilterChange?: (memberId: string | null) => void;
  onToggle: (key: string) => void;
  onMore: () => void;
  onOpenTask: (id: string) => void;
}) {
  const { t } = useTranslation();
  const { visible, hiddenSystemCount } = filterActivityItems(items, { showSystem, kind });

  return <div className={styles.activityStream} data-team-activity-panel="">
    {(onKindChange || onMemberFilterChange) && (
      <div className={styles.activityControls}>
        {onKindChange && (
          <Segmented<ActivityKindFilter>
            size="sm"
            label={t('sessions.teamActivityFilterLabel')}
            value={kind}
            onChange={onKindChange}
            options={ACTIVITY_KINDS.map((value) => ({
              value,
              label: t(`sessions.teamActivityKind_${value}`),
            }))}
          />
        )}
        {onMemberFilterChange && (
          <FilterSelect
            className={styles.feedFilter}
            label={t('sessions.teamFilterMember')}
            value={memberFilter ?? 'all'}
            options={[
              { value: 'all', label: t('sessions.teamFilterAllMembers') },
              ...[...members.values()].map((member) => ({ value: member.id, label: member.name })),
            ]}
            onChange={(value) => onMemberFilterChange(value === 'all' ? null : value)}
          />
        )}
      </div>
    )}

    {onShowSystemChange && (hiddenSystemCount > 0 || showSystem) && (
      <div className={styles.systemNoiseBar}>
        <button
          type="button"
          className={styles.systemNoiseToggle}
          data-team-activity-system-toggle=""
          aria-pressed={showSystem}
          onClick={() => onShowSystemChange(!showSystem)}
        >
          <Icon name={showSystem ? 'eyeOff' : 'eye'} size={13} />
          <span>
            {showSystem
              ? t('sessions.teamActivityHideSystem')
              : t('sessions.teamActivityShowSystem', { count: hiddenSystemCount })}
          </span>
        </button>
      </div>
    )}

    {!visible.length ? (
      <p className={styles.note}>{t('sessions.teamFeedEmpty')}</p>
    ) : (
      <ul className={styles.feed} data-team-feed="" aria-busy={busy}>
        {visible.map((item) => {
          const key = activityKey(item);
          return <Entry key={key} item={item} members={members} opened={opened.includes(key)} onToggle={() => onToggle(key)} onOpenTask={onOpenTask} />;
        })}
      </ul>
    )}
    {more && <Button size="sm" variant="ghost" loading={busy} data-team-feed-more="" onClick={onMore}>{t('sessions.teamFeedMore')}</Button>}
  </div>;
}
