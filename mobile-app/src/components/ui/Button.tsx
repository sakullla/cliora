import type { ButtonHTMLAttributes } from 'react';
import styles from './Button.module.css';

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  /** `primary` is the one filled button of a screen. `danger` confirms a deletion. */
  variant?: 'primary' | 'secondary' | 'danger';
  /** The width of the container, for the button at the bottom of a page or a sheet. */
  block?: boolean;
};

export function Button({ variant = 'secondary', block, className = '', ...props }: ButtonProps) {
  return (
    <button
      type="button"
      {...props}
      className={`${styles.button} ${styles[variant]} ${block ? styles.block : ''} ${className}`}
    />
  );
}
