import { useRef, type InputHTMLAttributes } from 'react';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { IconSearch, IconX } from '../Icons';
import { IconButton } from './Page';
import styles from './SearchField.module.css';

type SearchFieldProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'type'> & {
  label: string;
  value: string;
  onChange: (value: string) => void;
  testId?: string;
};

export function SearchField({ label, value, onChange, testId, onKeyDown, ...props }: SearchFieldProps) {
  const { t } = useMobileI18n();
  const input = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  function clear() {
    onChange('');
    input.current?.focus({ preventScroll: true });
  }
  return (
    <div className={styles.field} role="search">
      <IconSearch size={18} />
      <input
        type="search"
        ref={input}
        value={value}
        aria-label={label}
        placeholder={label}
        enterKeyHint="search"
        autoComplete="off"
        spellCheck={false}
        autoCapitalize="off"
        onChange={event => onChange(event.currentTarget.value)}
        data-testid={testId}
        onKeyDown={event => {
          if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) {
            event.stopPropagation();
            return;
          }
          if (event.key === 'Escape' && value) {
            event.preventDefault();
            event.stopPropagation();
            clear();
            return;
          }
          onKeyDown?.(event);
          if (event.key === 'Enter' && !event.defaultPrevented) {
            event.preventDefault();
            event.currentTarget.blur();
          }
        }}
        {...props}
        onCompositionStart={event => { composing.current = true; props.onCompositionStart?.(event); }}
        onCompositionEnd={event => { composing.current = false; props.onCompositionEnd?.(event); }}
        onBlur={event => { composing.current = false; props.onBlur?.(event); }}
      />
      {value && (
        <IconButton label={t('search.clear')} onClick={clear} disabled={props.disabled} testId={testId && `${testId}-clear`}>
          <IconX size={18} />
        </IconButton>
      )}
    </div>
  );
}
