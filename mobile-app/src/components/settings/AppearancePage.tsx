import { useMobileI18n } from '../../i18n/mobileI18n';
import { isWakeLockSupported, useWakeLockPreference } from '../../lib/wakeLock';
import type { MobileThemePreference } from '../../types/companion';
import { IconCheck } from '../Icons';
import { ListGroup, ListRow, Page, PageHeader, SwitchRow } from '../ui';
import styles from './settings.module.css';

const THEMES: MobileThemePreference[] = ['system', 'light', 'dark'];

type AppearancePageProps = {
  value: MobileThemePreference;
  onChange: (value: MobileThemePreference) => void;
  onBack: () => void;
};

/** Theme selection and optional Screen Wake Lock while work runs on screen (R8). */
export function AppearancePage({ value, onChange, onBack }: AppearancePageProps) {
  const { t } = useMobileI18n();
  const [wakeLock, setWakeLock] = useWakeLockPreference();
  const wakeLockSupported = isWakeLockSupported();

  return (
    <Page header={<PageHeader title={t('settings.appearance')} onBack={onBack} backTestId="settings-back-btn" />}>
      <ListGroup title={t('settings.themeSection')}>
        <div role="radiogroup" aria-label={t('settings.themeSection')} className={styles.themeChoices}>
          {THEMES.map((option, index) => (
            <button
              key={option}
              type="button"
              role="radio"
              aria-checked={option === value}
              className={styles.themeChoice}
              tabIndex={option === value ? 0 : -1}
              onKeyDown={event => {
                const delta = ['ArrowLeft', 'ArrowUp'].includes(event.key) ? -1 : ['ArrowRight', 'ArrowDown'].includes(event.key) ? 1 : 0;
                if (!delta) return;
                event.preventDefault();
                const next = (THEMES.length + index + delta) % THEMES.length;
                onChange(THEMES[next]);
                event.currentTarget.parentElement?.querySelectorAll('button')[next]?.focus();
              }}
              onClick={() => onChange(option)}
              data-testid={`settings-theme-${option}`}
            >
              <span className={styles.preview} data-option={option} aria-hidden="true">
                <span className={styles.previewLight} />
                <span className={styles.previewDark} />
              </span>
              <span className={styles.choiceName}>
                {option === value && <IconCheck size={16} />}
                {t(`theme.${option}`)}
              </span>
            </button>
          ))}
        </div>
      </ListGroup>

      <ListGroup title={t('settings.screenSection')} testId="settings-wake-lock-section">
        {wakeLockSupported ? (
          <SwitchRow
            title={t('settings.wakeLock')}
            note={t('settings.wakeLockHint')}
            checked={wakeLock}
            onChange={setWakeLock}
            testId="settings-wake-lock-toggle"
          />
        ) : (
          <ListRow
            title={t('settings.wakeLock')}
            note={t('settings.wakeLockUnsupported')}
            wrapNote
            testId="settings-wake-lock-unsupported"
          />
        )}
      </ListGroup>
    </Page>
  );
}
