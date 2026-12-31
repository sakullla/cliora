import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { Button, IconButton } from '../../components/ui';
import { EnableTools, type ToolSetup } from './EnableTools';

/**
 * The first-run guide. Enabling one CLI finishes it; saving a configuration is only a suggestion
 * afterwards. Opened again from the settings it stays until it is closed.
 */
export function OnboardingCard({ stage, setup, onManageTools, onCreateConfig, onGoLaunch, onEnabled, onClose }: {
  /** `ready`: a CLI was just enabled here and the first task can be typed. */
  stage: 'setup' | 'ready';
  setup: ToolSetup;
  onManageTools: () => void;
  onCreateConfig: () => void;
  onGoLaunch: () => void;
  onEnabled: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const close = <IconButton size="sm" aria-label={t('home.onboarding.close')} icon={<Icon name="close" size={14} />} onClick={onClose} />;
  if (stage === 'ready') return <section className="onboarding-ready" aria-label={t('home.onboarding.label')} data-onboarding="ready">
    <Icon name="check" size={15} />
    <p><strong role="status">{t('home.onboarding.ready', { count: setup.managed.length })}</strong> <span>{t('home.onboarding.configHint')}</span></p>
    <Button size="sm" variant="ghost" onClick={onCreateConfig}>{t('home.onboarding.goConfig')}</Button>
    {close}
  </section>;
  const usable = setup.managed.length > 0;
  return <section className="onboarding-card" aria-label={t('home.onboarding.label')} data-onboarding="setup">
    <div className="onboarding-head">
      <h2>{t('home.onboarding.title')}</h2>
      {close}
    </div>
    <p>{t('home.onboarding.detail')}</p>
    <EnableTools setup={setup} primary={!usable} onEnabled={onEnabled} onChooseInSettings={onManageTools}>
      {usable && <>
        <Button size="sm" variant="ghost" onClick={onGoLaunch}>{t('home.onboarding.goLaunch')}</Button>
        <Button size="sm" variant="ghost" title={t('home.onboarding.configHint')} onClick={onCreateConfig}>{t('home.onboarding.goConfig')}</Button>
      </>}
    </EnableTools>
  </section>;
}
