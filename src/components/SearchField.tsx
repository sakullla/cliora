import type { AriaAttributes, KeyboardEvent, KeyboardEventHandler, Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from './Icon';
import { cx } from './ui/Button';
import styles from './ui/SearchField.module.css';

export interface SearchFieldProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  title?: string;
  pageSearch?: boolean;
  className?: string;
  type?: 'text' | 'search';
  size?: 'md' | 'sm';
  disabled?: boolean;
  autoFocus?: boolean;
  inputRef?: Ref<HTMLInputElement>;
  inputData?: Record<`data-${string}`, string> & Pick<AriaAttributes, 'aria-controls' | 'aria-activedescendant'>;
  onKeyDown?: KeyboardEventHandler<HTMLInputElement>;
}

/**
 * Shared search input primitive with a single outer focus frame, crisp leading search
 * glyph, Escape-to-clear, and clear button. Uses `data-field-frame` so the inner input
 * stays flat and never draws a duplicate focus ring or browser-injected search icon.
 */
export function SearchField({
  label,
  value,
  onChange,
  placeholder,
  title,
  pageSearch = false,
  className,
  type = 'text',
  size = 'md',
  disabled = false,
  autoFocus,
  inputRef,
  inputData,
  onKeyDown: onKeyDownProp,
}: SearchFieldProps) {
  const { t } = useTranslation();

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    onKeyDownProp?.(event);
    if (event.defaultPrevented || event.key !== 'Escape' || !value) return;
    event.preventDefault();
    event.stopPropagation();
    onChange('');
  }

  return <span className={cx('search-field', styles.field, className)} data-field-frame="" data-size={size} data-disabled={disabled || undefined}>
    <span className={styles.icon} aria-hidden="true"><Icon name="search" size={size === 'sm' ? 14 : 15} /></span>
    <input
      {...inputData}
      ref={inputRef}
      className={styles.input}
      type={type}
      aria-label={label}
      data-page-search={pageSearch ? '' : undefined}
      title={title}
      value={value}
      placeholder={placeholder}
      disabled={disabled}
      autoFocus={autoFocus}
      spellCheck={false}
      autoComplete="off"
      onChange={(event) => onChange(event.target.value)}
      onKeyDown={onKeyDown}
    />
    {value && !disabled && <button
      type="button"
      className={cx('search-clear', styles.clear)}
      aria-label={t('common.search.clear')}
      onClick={(event) => {
        // The clear button is removed as soon as the query empties.
        event.currentTarget.parentElement?.querySelector('input')?.focus({ preventScroll: true });
        onChange('');
      }}
    ><Icon name="close" size={14} /></button>}
  </span>;
}
