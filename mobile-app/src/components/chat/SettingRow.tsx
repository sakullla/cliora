import type { ReactNode } from 'react';
import type { AcpSetting } from '@cliora/features/sessions/acp/composerModel';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { ListGroup, Select, SwitchRow } from '../ui';
import styles from './SettingRow.module.css';

/** A name and its drop-down on one line of a sheet. */
export function SettingRow({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className={styles.row}>
      <span className={styles.name}>{name}</span>
      {children}
    </div>
  );
}

/** Model, mode and whatever else the CLI lets one choose. */
export function SessionSettings({
  settings,
  disabled,
  onChange,
}: {
  settings: readonly AcpSetting[];
  disabled: boolean;
  onChange: (target: AcpSetting['target'], value: string | boolean) => void;
}) {
  const { t } = useMobileI18n();
  if (settings.length === 0) return null;
  return (
    <ListGroup title={t('chat.modelSettings')} testId="composer-settings">
      {settings.map((setting) =>
        setting.type === 'boolean' ? (
          <SwitchRow
            key={setting.key}
            title={setting.name}
            checked={setting.value === true}
            disabled={disabled}
            onChange={(next) => onChange(setting.target, next)}
            testId={`config-opt-${setting.key}`}
          />
        ) : (
          <SettingRow key={setting.key} name={setting.name}>
            <Select
              label={setting.name}
              value={String(setting.value)}
              disabled={disabled}
              options={setting.options.map((option) => ({
                value: option.value,
                label: option.name,
                note: option.description ?? undefined,
              }))}
              onChange={(value) => onChange(setting.target, value)}
              testId={`config-opt-${setting.key}`}
            />
          </SettingRow>
        ),
      )}
    </ListGroup>
  );
}
