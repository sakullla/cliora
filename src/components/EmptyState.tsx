import type { ReactNode } from 'react';
import { Icon } from './Icon';
import type { IconName } from './Icon';

/** `icon={null}` gives a plain empty state: the title and detail carry the message on their own. */
export function EmptyState({ title, detail, action, icon = 'leaf' }: { title: string; detail?: string; action?: ReactNode; icon?: IconName | null }) {
  return <div className="empty-state">{icon && <div className="empty-symbol" aria-hidden="true"><Icon name={icon} size={24} /></div>}<h2>{title}</h2>{detail && <p>{detail}</p>}{action}</div>;
}
