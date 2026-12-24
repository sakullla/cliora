import { Fragment } from 'react';
import type { ComponentPropsWithoutRef, ReactNode } from 'react';
import { cx } from './Button';
import styles from './InlineMeta.module.css';

export type InlineMetaItem = {
  /** Stable key; defaults to the position. */
  key?: string;
  content: ReactNode;
  /** Full text, for content that may be cut. */
  title?: string;
  /** Paths, branches and ids. */
  mono?: boolean;
  /** Gives way before the other items when the line is too narrow. */
  shrink?: boolean;
  /** Never gives way to the others: a short fact that is useless when cut. Only very long text is. */
  keep?: boolean;
};

export type InlineMetaProps = Omit<ComponentPropsWithoutRef<'span'>, 'children'> & {
  /** Empty entries are left out together with their separator. */
  items: ReadonlyArray<InlineMetaItem | string | null | undefined | false>;
};

/** Secondary facts on one line, as plain text with separators. States use StatusBadge instead. */
export function InlineMeta({ items, className, ...rest }: InlineMetaProps) {
  const shown = items.flatMap((item): InlineMetaItem[] => {
    if (!item) return [];
    const entry = typeof item === 'string' ? { content: item } : item;
    return entry.content === null || entry.content === undefined || entry.content === false || entry.content === '' ? [] : [entry];
  });
  if (!shown.length) return null;
  return <span {...rest} className={cx(styles.meta, className)}>
    {shown.map((item, index) => <Fragment key={item.key ?? index}>
      {index > 0 && <span className={styles.separator} aria-hidden="true">·</span>}
      <span className={styles.item} title={item.title ?? (typeof item.content === 'string' ? item.content : undefined)} data-mono={item.mono || undefined} data-shrink={item.shrink || undefined} data-keep={item.keep || undefined}>{item.content}</span>
    </Fragment>)}
  </span>;
}
