import { useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { StatusBanner } from '../../components/StatusBanner';
import { ToolIcon } from '../../components/ToolIcon';
import { Button } from '../../components/ui';
import { errorMessage } from '../../lib/feedback';
import type { InstalledToolScanItem } from '../../types/native';
import { useInstalledTools } from '../tools/useInstalledTools';
import styles from './EnableTools.module.css';

export type ToolSetup = {
  /** Ids of the CLIs that are enabled already. */
  managed: string[];
  busy: boolean;
  /** Rejects when nothing was enabled; the choice then stays for another try. */
  onEnable: (ids: string[]) => Promise<void>;
  /** Enables one that is not installed and opens its installation. */
  onInstall: (toolId: string) => Promise<void>;
};

const CAPABILITIES = [
  ['acp', 'capAcp'], ['accounts', 'capAccounts'], ['officialQuota', 'capQuota'], ['mcp', 'capMcp'], ['skills', 'capSkills'], ['memory', 'capMemory'],
] as const;

/**
 * Finds the installed CLIs and enables the chosen ones in one press. The home page's guide and the
 * workbench without a CLI both use it, so a first task never needs the settings.
 */
export function EnableTools({ setup: { managed, busy, onEnable, onInstall }, primary = true, onEnabled, onChooseInSettings, children }: {
  setup: ToolSetup;
  /** False where the page has a primary button of its own. */
  primary?: boolean;
  onEnabled?: (ids: string[]) => void;
  onChooseInSettings: () => void;
  /** Further ways on, beside the button. */
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const { items, scanning, failed, rescan } = useInstalledTools();
  const [showAll, setShowAll] = useState(false);
  const [selection, setSelection] = useState<Map<string, boolean>>(() => new Map());
  const [working, setWorking] = useState('');
  const [error, setError] = useState('');
  const installed = useMemo(() => items.filter(item => item.installed), [items]);
  // Without a single installed CLI the others are the next step, each with its installation.
  const none = !failed && !scanning && items.length > 0 && !installed.length;
  const shown = showAll || none ? items : installed;
  const enabled = new Set(managed);
  const selected = shown.filter(item => !enabled.has(item.toolId) && (selection.get(item.toolId) ?? item.installed)).map(item => item.toolId);
  const waits = !!working || scanning || busy;

  async function act(key: string, run: () => Promise<void>, done?: () => void) {
    if (waits) return;
    setWorking(key);
    setError('');
    try {
      await run();
      done?.();
    } catch (reason) {
      setError(t('home.onboardingScan.enableFailed', { detail: errorMessage(reason) }));
    } finally { setWorking(''); }
  }
  const enable = () => selected.length && void act('enable', () => onEnable(selected), () => { setSelection(new Map()); onEnabled?.(selected); });
  const about = (item: InstalledToolScanItem) => {
    const names = CAPABILITIES.flatMap(([key, label]) => item.capabilities?.[key] ? [t(`settings.managedScan.${label}`)] : []);
    return names.length ? t('home.onboardingScan.supports', { list: names.join(' · ') }) : undefined;
  };

  return <div className={styles.setup} data-onboarding-scan="">
    {failed && <StatusBanner tone="error" action={<Button size="sm" disabled={waits} onClick={() => void rescan()}>{t('home.onboardingScan.retry')}</Button>}>{t('settings.managedScan.failed')}</StatusBanner>}
    {error && <StatusBanner tone="error">{error}</StatusBanner>}
    {scanning && !items.length && <p className={styles.muted} role="status">{t('home.onboardingScan.scanning')}</p>}
    {!scanning && !failed && !installed.length && <p className={styles.muted} role="status">{t('home.onboardingScan.empty')}</p>}
    {shown.length > 0 && <ul className={styles.list} aria-label={t('home.onboardingScan.title')}>
      {shown.map(item => {
        const here = enabled.has(item.toolId);
        const checked = here || selected.includes(item.toolId);
        return <li key={item.toolId} className={styles.item} data-scan-tool={item.toolId}>
          <label title={about(item)}>
            <input type="checkbox" checked={checked} disabled={here || waits} aria-description={about(item)} onChange={() => setSelection(current => new Map(current).set(item.toolId, !checked))} />
            <ToolIcon toolId={item.toolId} size={18} />
            <strong>{item.name}</strong>
            <span className={styles.version}>{!item.installed ? t('home.onboardingScan.notInstalled') : item.version ? `v${item.version.replace(/^v/i, '')}` : t('settings.managedScan.installed')}</span>
          </label>
          {here ? <span className={styles.enabledNote}>{t('home.onboardingScan.alreadyEnabled')}</span>
            : !item.installed && <Button size="sm" variant="ghost" loading={working === item.toolId} disabled={waits} aria-label={t('home.onboardingScan.installNamed', { name: item.name })} onClick={() => void act(item.toolId, () => onInstall(item.toolId))}>{t('home.onboardingScan.install')}</Button>}
        </li>;
      })}
    </ul>}
    <div className={styles.foot}>
      {(selected.length > 0 || working === 'enable') && <Button variant={primary ? 'primary' : 'secondary'} loading={working === 'enable'} disabled={waits} onClick={enable}>
        {working === 'enable' ? t('home.onboardingScan.enabling') : t('home.onboardingScan.enableSelected', { count: selected.length })}
      </Button>}
      {children}
      <span className={styles.more}>
        {!none && items.length > installed.length && <Button size="sm" variant="ghost" className={styles.link} disabled={!!working} onClick={() => setShowAll(value => !value)}>
          {showAll ? t('home.onboardingScan.showDetected') : t('home.onboardingScan.showAll', { count: items.length })}
        </Button>}
        <Button size="sm" variant="ghost" className={styles.link} loading={scanning} disabled={waits} icon={<Icon name="refresh" size={13} />} onClick={() => { setError(''); void rescan(); }}>{t('home.onboardingScan.rescan')}</Button>
        <Button size="sm" variant="ghost" className={styles.link} onClick={onChooseInSettings}>{t('home.onboarding.goTools')}</Button>
      </span>
    </div>
  </div>;
}
