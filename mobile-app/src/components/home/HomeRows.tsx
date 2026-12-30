import { MatchedText } from '@cliora/components/MatchedText';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { formatToolDisplayName, type AdapterCatalogLookupInput } from '../../models/companionModels';
import { formatListTime, type HomeRow, type HomeSecret } from '../../models/homeModel';
import { IconLock } from '../Icons';
import { SecretExpiryCountdown } from '../LiveTimers';
import { ToolIcon } from '../ToolIcon';
import { ListRow } from '../ui';
import styles from './HomeRows.module.css';

const NEED_TEXT = {
  approval: ['home.need.approval', 'home.need.approvals'],
  answer: ['home.need.answer', 'home.need.answers'],
  auth: ['home.need.auth', 'home.need.auth'],
  failure: ['home.need.failure', 'home.need.failure'],
} as const;

type SessionRowProps = {
  row: HomeRow;
  /** The command or question it waits with. */
  detail?: string;
  adapterCatalog?: AdapterCatalogLookupInput;
  current?: boolean;
  query?: string;
  onOpen: (row: HomeRow) => void;
};

/** One session, in the home list, the archive and the search. */
export function SessionRow({ row, detail, adapterCatalog, current, query = '', onOpen }: SessionRowProps) {
  const { t, locale } = useMobileI18n();
  const tool = formatToolDisplayName(row.toolId, adapterCatalog) || row.toolId;
  const title = row.title ?? tool;
  const place = [
    row.kind === 'pty' && t('newChat.terminal'),
    // A session without a title is named after its folder; the CLI then says more than the folder again.
    row.project && row.project !== title ? row.project : row.kind === 'acp' && tool,
  ].filter(Boolean).join(' · ');

  const location = <MatchedText text={place} query={query} />;
  const computer = row.hostLabel ?? (row.need ? row.otherHost?.hostName : null);
  let note = location;
  if (row.need) {
    const words = t(NEED_TEXT[row.need][row.count > 1 ? 1 : 0], { count: row.count });
    note = (
      <>
        <span className={row.need === 'failure' ? styles.failed : styles.waiting}>{words}</span>
        {detail ? `${t('home.need.colon')}${detail}` : place && <> · {location}</>}
      </>
    );
  } else if (row.running) {
    note = <><span className={styles.live} aria-hidden="true" />{t('wb.state.running')}{place && <> · {location}</>}</>;
  } else if (row.ended) {
    note = <>{t('wb.state.closed')}{place && <> · {location}</>}</>;
  }

  if (row.muted) note = <>{t('home.muted')}{(row.need || row.running || row.ended || place) && ' · '}{note}</>;

  const time = formatListTime(row.time, Date.now(), locale, t('home.yesterday'));
  const button = (
    <ListRow
      icon={<ToolIcon toolId={row.toolId} size={32} />}
      title={row.unread ? (
        <span className={styles.unread}>
          <span className={styles.spoken}>{t('home.unread')} </span>
          <MatchedText text={title} query={query} />
        </span>
      ) : <MatchedText text={title} query={query} />}
      note={computer ? <><MatchedText text={computer} query={query} />{(row.muted || row.need || row.running || row.ended || place) && ' · '}{note}</> : note}
      end={row.unread
        ? <>{time}<span className={styles.unreadDot} data-testid="unread-dot" aria-hidden="true" /></>
        : time || undefined}
      current={current}
      onClick={() => onOpen(row)}
      testId={row.otherHost && row.attentionId
        ? `pending-cross-host-${row.otherHost.hostId}-${row.attentionId}`
        : `${row.kind === 'pty' ? 'terminal' : 'conversation'}-row-${row.otherHost ? `${row.otherHost.hostId}-` : ''}${row.sessionId}`}
    />
  );
  return row.need && !row.otherHost && row.attentionId
    ? <div data-testid={`pending-item-${row.attentionId}`}>{button}</div>
    : button;
}

/** A Prompt Secret can only be approved on the desktop: words, nothing to tap. */
export function SecretRow({ secret }: { secret: HomeSecret }) {
  const { t } = useMobileI18n();
  return (
    <ListRow
      icon={<span className={styles.lock}><IconLock size={18} /></span>}
      title={secret.aliases.join(', ') || secret.source}
      note={[secret.hostName, t('home.need.secret')].filter(Boolean).join(' · ')}
      end={secret.expiresAt != null && (
        <SecretExpiryCountdown
          expiresAt={secret.expiresAt}
          formatLabel={(time) => t('wb.secretExpires', { time })}
        />
      )}
      testId="secret-readonly-notice"
    />
  );
}
