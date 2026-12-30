import type { ReactNode, Ref } from 'react';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { IconChevronLeft } from '../Icons';
import styles from './Page.module.css';

type PageHeaderProps = {
  title: ReactNode;
  /** Leaves out the back button on a top-level page. */
  onBack?: () => void;
  /** Buttons at the end, 44px each. Use IconButton and MoreMenu. */
  actions?: ReactNode;
  backTestId?: string;
  titleTestId?: string;
};

/** One line, 52px without the safe area: back, title, actions. */
export function PageHeader({ title, onBack, actions, backTestId, titleTestId }: PageHeaderProps) {
  const { t } = useMobileI18n();
  return (
    <header className={styles.header}>
      {onBack && (
        <IconButton label={t('common.back')} onClick={onBack} testId={backTestId}>
          <IconChevronLeft size={22} />
        </IconButton>
      )}
      <h1 className={`${styles.title} ${onBack ? '' : styles.titleFirst}`} data-testid={titleTestId}>
        {title}
      </h1>
      {actions}
    </header>
  );
}

type IconButtonProps = {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  testId?: string;
  children: ReactNode;
};

export function IconButton({ label, onClick, disabled, testId, children }: IconButtonProps) {
  return (
    <button
      type="button"
      className={styles.iconButton}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      data-testid={testId}
    >
      {children}
    </button>
  );
}

type PageProps = {
  scrollRef?: Ref<HTMLDivElement>;
  contentClassName?: string;
  header: ReactNode;
  children: ReactNode;
  /** Stays below the scrolling content and above the keyboard: the one primary button. */
  footer?: ReactNode;
  testId?: string;
};

/** A full screen inside the app shell: header, scrolling content, optional footer. */
export function Page({ header, scrollRef, contentClassName, children, footer, testId }: PageProps) {
  return (
    <section className={styles.page} data-testid={testId}>
      {header}
      <div ref={scrollRef} className={`${styles.content} ${contentClassName ?? ''}`} data-toast-room>{children}</div>
      {footer && <div className={styles.footer}>{footer}</div>}
    </section>
  );
}
