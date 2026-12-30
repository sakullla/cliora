import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { Button, IconButton } from '../../components/ui';

type OnboardingStep = { id: string; label: string; detail: string; action: string; done: boolean; run: () => void };

/** Non-modal first-run checklist (R5): completion is detected, never blocking or overlaying. */
export function OnboardingCard({ doneTools, doneConfig, doneLaunch, onManageTools, onCreateConfig, onGoLaunch, onClose }: {
  doneTools: boolean;
  doneConfig: boolean;
  doneLaunch: boolean;
  onManageTools: () => void;
  onCreateConfig: () => void;
  onGoLaunch: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const steps: OnboardingStep[] = [
    { id: 'tools', label: t('home.onboarding.stepTools'), detail: t('home.onboarding.stepToolsDetail'), action: t('home.onboarding.goTools'), done: doneTools, run: onManageTools },
    { id: 'config', label: t('home.onboarding.stepConfig'), detail: t('home.onboarding.stepConfigDetail'), action: t('home.onboarding.goConfig'), done: doneConfig, run: onCreateConfig },
    { id: 'launch', label: t('home.onboarding.stepLaunch'), detail: t('home.onboarding.stepLaunchDetail'), action: t('home.onboarding.goLaunch'), done: doneLaunch, run: onGoLaunch },
  ];
  const nextStep = steps.findIndex(step => !step.done);
  return <section className="onboarding-card" aria-label={t('home.onboarding.label')}>
    <div className="onboarding-head">
      <h2>{t('home.onboarding.title')}</h2>
      <span className="onboarding-progress" role="status">{t('home.onboarding.progress', { done: steps.filter((step) => step.done).length, total: steps.length })}</span>
      <IconButton size="sm" aria-label={t('home.onboarding.close')} icon={<Icon name="close" size={14} />} onClick={onClose} />
    </div>
    <ol className="onboarding-steps">
      {steps.map((step, index) => <li key={step.id} data-done={step.done || undefined} aria-current={index === nextStep ? 'step' : undefined}>
        <span className="onboarding-check" aria-hidden="true">{step.done ? <Icon name="check" size={14} /> : index + 1}</span>
        <div className="onboarding-copy">
          <strong>{step.label}</strong>
          <span>{step.done ? t('home.onboarding.done') : step.detail}</span>
          {!step.done && <span className="sr-only">{t('home.onboarding.pending')}</span>}
        </div>
        {!step.done && (index === 0 || doneTools) && <Button size="sm" variant={index === 0 ? 'primary' : 'ghost'}
          aria-description={step.detail} onClick={step.run}>{step.action}</Button>}
      </li>)}
    </ol>
  </section>;
}
