import { useTranslation } from 'react-i18next';
import type { ConfigurationContentProps } from './contract';
import { ConfigurationField } from '../components/configuration/ConfigurationField';
import styles from '../components/configuration/configuration.module.css';

type Settings = {
  name: string;
  labels: Record<string, string>;
  providerField?: string;
  zh: string;
  en: string;
};
type View = { values?: Record<string, unknown>; paths?: Record<string, string>; providers?: string[] };

export function nativeSettingsEditor(settings: Settings) {
  return function NativeSettingsEditor(props: ConfigurationContentProps) {
    const { i18n } = useTranslation();
    const en = i18n.language.startsWith('en');
    const view = (props.draft.view ?? {}) as View;
    return <section className={styles.controls} aria-label={settings.name}>
      <p>{en ? settings.en : settings.zh}</p>
      <div className={styles.fieldGrid}>{props.descriptor.fields.map(field => {
        const path = view.paths?.[field.id];
        const choices = field.id === settings.providerField ? view.providers ?? [] : field.choices;
        const run = (operation: string, value: unknown = null) => props.onAction({
          version: props.descriptor.version, target: 'settings', operation, field: field.id, value,
        });
        return <ConfigurationField
          key={`${props.draft.sessionId}:${field.id}:${path}`}
          field={{ ...field, choices, label: en ? settings.labels[field.id] ?? field.label : field.label }}
          value={view.values?.[field.id]}
          resetEpoch={props.rawResetEpoch}
          disabled={props.disabled || !path}
          presentation={{ origin: field.origin, nativeField: path ?? field.id }}
          issues={props.draft.issues.filter(issue => issue.field === field.id)}
          onChange={next => next === '' || next == null ? run('reset') : run('set', next)}
          onReset={() => run('reset')}
          onValidityChange={valid => props.onValidityChange(field.id, valid)}
        />;
      })}</div>
    </section>;
  };
}
