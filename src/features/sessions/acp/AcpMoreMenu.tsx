import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type Ref } from 'react';
import { Icon } from '../../../components/Icon';
import { writeClipboard } from '../../../lib/clipboard';
import { useTranslation } from 'react-i18next';
import { WorkbenchMenu } from '../WorkbenchMenu';
import { pruneMenuNodes, type MenuRect, type WorkbenchMenuNode } from '../workbenchMenuModel';
import styles from './acp.module.css';

export type MenuCopyResult = '' | 'copied' | 'failed';

/** Copying closes the menu, so the button that opened it says for a moment how it went. */
export function useMenuCopy(): [MenuCopyResult, (text: string) => void] {
  const [result, setResult] = useState<MenuCopyResult>('');
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return [result, (text) => {
    // The clipboard call runs first, inside the click (see writeClipboard).
    void writeClipboard(text).then((ok) => {
      setResult(ok ? 'copied' : 'failed');
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setResult(''), 1600);
    });
  }];
}

/**
 * The one "⋯" menu of a conversation card or toolbar: everything beside its main action,
 * one click away. No entry answers to a single key, and keys pressed inside the menu never
 * reach the card or drawer that owns it.
 */
export function AcpMoreMenu({
  label,
  nodes,
  disabled = false,
  busy = false,
  result = '',
  className,
  triggerAttrs,
  buttonRef,
  onTriggerKeyDown,
  children,
}: {
  label: string;
  /** Read each time the open menu renders. */
  nodes: () => WorkbenchMenuNode[];
  disabled?: boolean;
  busy?: boolean;
  result?: MenuCopyResult;
  className?: string;
  triggerAttrs?: Record<string, string>;
  buttonRef?: Ref<HTMLButtonElement>;
  onTriggerKeyDown?: (event: ReactKeyboardEvent<HTMLButtonElement>) => void;
  /** Replaces the "⋯" mark, e.g. the current value of a choice. */
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const [anchor, setAnchor] = useState<{ rect: MenuRect; trigger: HTMLButtonElement } | null>(null);
  const openOnPress = useRef(false);
  useEffect(() => { if (disabled) setAnchor(null); }, [disabled]);
  const status = result === 'copied' ? t('sessions.acpCopied') : result === 'failed' ? t('sessions.acpCopyFailed') : '';

  return <>
    <button
      ref={buttonRef}
      type="button"
      className={className ?? styles.actionMore}
      aria-label={label}
      title={status || label}
      aria-haspopup="menu"
      aria-expanded={!!anchor}
      aria-busy={busy || undefined}
      data-copy-result={result || undefined}
      disabled={disabled}
      {...triggerAttrs}
      // Pressing the button closes an open menu before the click arrives.
      onPointerDown={() => { openOnPress.current = !!anchor; }}
      onKeyDown={(event) => { openOnPress.current = false; onTriggerKeyDown?.(event); }}
      onClick={(event) => {
        const wasOpen = openOnPress.current;
        openOnPress.current = false;
        if (wasOpen) { setAnchor(null); return; }
        const { left, top, right, bottom, width, height } = event.currentTarget.getBoundingClientRect();
        setAnchor({ rect: { left, top, right, bottom, width, height }, trigger: event.currentTarget });
      }}
    >
      {children ?? <Icon name={result === 'copied' ? 'check' : result === 'failed' ? 'alert' : 'more'} size={16} strokeWidth={result ? undefined : 2.6} />}
    </button>
    {status && <span className={styles.srOnly} role="status">{status}</span>}
    {anchor && <span
      className={styles.menuHost}
      onKeyDown={(event) => { if (!event.ctrlKey && !event.metaKey) event.stopPropagation(); }}
    >
      <WorkbenchMenu
        menuKey={label}
        nodes={pruneMenuNodes(nodes())}
        anchor={{ x: anchor.rect.left, y: anchor.rect.bottom }}
        anchorRect={anchor.rect}
        ariaLabel={label}
        trigger={anchor.trigger}
        onClose={() => setAnchor(null)}
      />
    </span>}
  </>;
}
