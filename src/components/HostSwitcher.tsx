import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { hostAddress } from '../lib/hostList';
import { usePendingHost } from '../lib/pendingHost';
import { HostPicker, type HostPickerProps } from './HostPicker';
import { Icon } from './Icon';

export { HostPickerOutlet, openHostPicker } from './HostPicker';

/** The button that names where things run and opens the shared host picker. */
export function HostSwitcher({ variant = 'sidebar', collapsed = false, ...picker }: HostPickerProps & {
  variant?: 'sidebar' | 'chip';
  collapsed?: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const { targets } = picker;
  const value = usePendingHost() ?? picker.value;
  const target = useMemo(() => value === 'local' ? undefined : targets.find((item) => item.id === value), [targets, value]);
  // Another host with the same name: the name alone would not say which one this is.
  const ambiguous = useMemo(() => !!target && targets.some((item) => item !== target && item.name === target.name), [targets, target]);
  const name = target?.name ?? t('common.host.local');
  const detail = target ? hostAddress(target) : t('common.host.localDetail');
  const label = `${picker.label ?? t('common.host.label')}：${name}`;

  return <>
    <button
      ref={trigger}
      type="button"
      className="host-switcher-trigger"
      data-variant={variant}
      data-remote={target ? true : undefined}
      data-open={open || undefined}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-label={ambiguous ? `${label} · ${detail}` : label}
      {...(collapsed ? { 'data-tip': `${label}\n${detail}` } : { title: `${label} · ${detail}` })}
      onClick={() => setOpen((value) => !value)}
      onKeyDown={(event) => { if (!open && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) { event.preventDefault(); setOpen(true); } }}
    >
      <span className="host-switcher-glyph" data-remote={target ? true : undefined} aria-hidden="true"><Icon name={target ? 'server' : 'laptop'} size={variant === 'chip' ? 13 : 16} /></span>
      <span className="host-switcher-copy"><strong>{name}</strong>{variant === 'sidebar' && <small>{detail}</small>}</span>
      <Icon name="chevronsUpDown" size={14} className="host-switcher-caret" />
    </button>
    {open && <HostPicker {...picker} anchor={trigger.current} side={collapsed} onClose={() => setOpen(false)} />}
  </>;
}
