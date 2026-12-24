import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../Icon';
import type { IconName } from '../Icon';
import { SkeletonList } from '../Skeleton';
import { cx } from './Button';

export type StateKind = 'loading' | 'empty' | 'no-results' | 'error' | 'stale' | 'offline';

export interface StatePanelProps {
  state: StateKind;
  /** What happened. Every state but `empty` has a generic title to fall back to. */
  title?: string;
  /** Why, and what still works. */
  detail?: ReactNode;
  /** The next step: retry, clear the filter, open settings. */
  action?: ReactNode;
  /** `page` stands in for the content. `inline` is a strip beside content that is still shown. */
  layout?: 'page' | 'inline';
  /** Replaces the state's own icon; `null` leaves it out. */
  icon?: IconName | null;
  /** Loading only: how many placeholder rows, and whether the real rows have two lines. */
  rows?: number;
  twoLine?: boolean;
  className?: string;
}

const icons: Record<Exclude<StateKind, 'loading'>, IconName> = {
  empty: 'leaf',
  'no-results': 'search',
  error: 'alert',
  stale: 'clock',
  offline: 'ban',
};

const titleKeys = {
  loading: 'common.state.loading',
  empty: 'common.state.empty',
  'no-results': 'common.state.noResults',
  error: 'common.state.error',
  stale: 'common.state.stale',
  offline: 'common.state.offline',
} as const satisfies Record<StateKind, string>;

/**
 * The one shape for every state that is not plain content: an icon, what happened, why, and the
 * next step. Each state differs by icon and words as well as color. Loading draws rows of the
 * same height as the list it stands in for, so nothing jumps when the data arrives.
 */
export function StatePanel({ state, title, detail, action, layout = 'page', icon, rows = 5, twoLine = false, className }: StatePanelProps) {
  const { t } = useTranslation();
  const heading = title ?? t(titleKeys[state]);
  if (state === 'loading' && layout === 'page') {
    return <div className={className} data-state="loading" role="status" aria-busy="true">
      <span className="sr-only">{heading}</span>
      <SkeletonList count={rows} twoLine={twoLine} />
    </div>;
  }
  const glyph = icon === undefined && state !== 'loading' ? icons[state] : icon;
  const inline = layout === 'inline';
  const symbol = state === 'loading'
    ? <span className="empty-symbol" aria-hidden="true"><span className="spinner" /></span>
    : glyph && <div className="empty-symbol" aria-hidden="true"><Icon name={glyph} size={inline ? 14 : 20} /></div>;
  const role = state === 'error' ? 'alert' : state === 'empty' ? undefined : 'status';
  return <div className={cx('empty-state', className)} data-state={state} data-layout={layout} role={role} aria-busy={state === 'loading' || undefined}>
    {symbol}
    {inline
      ? <div className="state-copy"><strong>{heading}</strong>{detail && <p>{detail}</p>}</div>
      : <><h2>{heading}</h2>{detail && <p>{detail}</p>}</>}
    {inline ? action && <div className="empty-state-action">{action}</div> : action}
  </div>;
}
