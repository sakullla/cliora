import { Icon } from '../Icon';
import { Button, cx } from './Button';
import type { ButtonProps } from './Button';
import styles from './FoldButton.module.css';

export type FoldButtonProps = Omit<ButtonProps, 'variant' | 'icon' | 'loading' | 'aria-expanded'> & {
  /** Whether the content above is shown in full. */
  expanded: boolean;
};

/**
 * The button after content that opens in place. The arrow points where the content's end will go:
 * down to show more, up to fold it. A disclosure at the start of a row is a different control: its
 * arrow points right when closed and down when open.
 */
export function FoldButton({ expanded, size = 'sm', className, children, ...rest }: FoldButtonProps) {
  return <Button {...rest} variant="ghost" size={size} className={cx(styles.fold, className)} aria-expanded={expanded}>
    {children}
    <Icon name={expanded ? 'chevronUp' : 'chevronDown'} size={14} />
  </Button>;
}
