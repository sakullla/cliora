import type { ReactNode } from 'react';
import type { IconName } from './Icon';
import { StatePanel } from './ui/StatePanel';

/**
 * A page-sized state with a title of its own. `state="error"` is for content that failed to load: it
 * takes the danger colors, the alert icon and `role="alert"`. `icon={null}` leaves the icon out.
 */
export function EmptyState({ title, detail, action, icon, state = 'empty' }: { title: string; detail?: ReactNode; action?: ReactNode; icon?: IconName | null; state?: 'empty' | 'error' }) {
  return <StatePanel state={state} title={title} detail={detail} action={action} icon={icon} />;
}
