import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { Segmented } from '../../components/ui';

type Interaction = 'acp' | 'terminal';

/** The same one-launch choice on Home and in the full launcher. */
export function InteractionPicker({ value, onChange, className, size = 'sm', acpUnavailable = false }: {
  value: Interaction;
  onChange: (value: Interaction) => void;
  className?: string;
  size?: 'sm' | 'md';
  acpUnavailable?: boolean;
}) {
  const { t } = useTranslation();
  return <Segmented<Interaction>
    className={className}
    size={size}
    label={t('sessions.launchInteractionLabel')}
    value={value}
    options={[
      { value: 'acp', label: t('sessions.acpModeChat'), ariaLabel: t('sessions.acpModeChat'), title: t('sessions.acpModeChatHint'), icon: <Icon name="chat" size={14} />, disabled: acpUnavailable },
      { value: 'terminal', label: t('sessions.acpModeTerminal'), ariaLabel: t('sessions.acpModeTerminal'), title: t('sessions.acpModeTerminalHint'), icon: <Icon name="terminal" size={14} /> },
    ]}
    onChange={onChange}
  />;
}
