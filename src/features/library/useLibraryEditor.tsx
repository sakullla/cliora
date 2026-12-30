import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { Button, IconButton } from '../../components/ui';
import styles from './LibraryEditor.module.css';

/** Both editors keep their live document mounted while the writer sets other fields aside. */
export function useLibraryEditor(title: string | undefined) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const titleInput = useRef<HTMLInputElement>(null);
  const focus = useRef<'title' | 'body' | null>(null);
  const open = title !== undefined;
  useLayoutEffect(() => {
    if (!open) { focus.current = null; setExpanded(false); return; }
    const target = focus.current;
    focus.current = null;
    if (target === 'title') {
      titleInput.current?.focus();
      titleInput.current?.select();
    } else if (target === 'body') {
      const field = body.current?.querySelector<HTMLElement>('[data-prompt-code-editor-input], .cm-content');
      field?.focus({ preventScroll: true });
      body.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, [open, expanded]);

  function toggle() {
    focus.current = 'body';
    setExpanded(value => !value);
  }
  const label = t(expanded ? 'library.detail.restoreEditor' : 'library.detail.expandEditor');
  return {
    frame: styles.frame,
    expanded,
    onEscape: expanded ? toggle : undefined,
    body,
    titleInput,
    titleButton: expanded && <Button
      variant="ghost"
      size="sm"
      className={styles.title}
      title={title?.trim() || t('library.detail.nameRequired')}
      aria-label={t('library.detail.editName')}
      icon={<Icon name="pencil" size={13} />}
      onClick={() => { focus.current = 'title'; setExpanded(false); }}
    ><span>{title?.trim() || t('library.detail.nameRequired')}</span></Button>,
    button: <IconButton
      size="sm"
      variant="ghost"
      icon={<Icon name={expanded ? 'minimize' : 'maximize'} size={15} />}
      title={label}
      aria-label={label}
      aria-pressed={expanded}
      onClick={toggle}
    />,
  };
}
