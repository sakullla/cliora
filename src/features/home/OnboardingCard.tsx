import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { ToolIcon } from '../../components/ToolIcon';
import { StatusBanner } from '../../components/StatusBanner';
import { Badge, Button, IconButton } from '../../components/ui';
import { native, nativeAvailable } from '../../lib/native';
import type { InstalledToolScanItem } from '../../types/native';
import styles from './OnboardingCard.module.css';

type OnboardingStep = { id: string; label: string; detail: string; action: string; done: boolean; run: () => void };

function capabilityLabels(item: InstalledToolScanItem, t: (key: string) => string): string[] {
  const tags: string[] = [];
  if (item.capabilities.acp) tags.push(t('settings.managedScan.capAcp'));
  if (item.capabilities.accounts) tags.push(t('settings.managedScan.capAccounts'));
  if (item.capabilities.officialQuota) tags.push(t('settings.managedScan.capQuota'));
  if (item.capabilities.mcp) tags.push(t('settings.managedScan.capMcp'));
  if (item.capabilities.skills) tags.push(t('settings.managedScan.capSkills'));
  if (item.capabilities.memory) tags.push(t('settings.managedScan.capMemory'));
  return tags;
}

/** Non-modal first-run checklist with fast installed CLI auto-detection & capability tags (R5). */
export function OnboardingCard({
  doneTools,
  doneConfig,
  doneLaunch,
  onManageTools,
  onCreateConfig,
  onGoLaunch,
  onClose,
  onBatchEnableTools,
}: {
  doneTools: boolean;
  doneConfig: boolean;
  doneLaunch: boolean;
  onManageTools: () => void;
  onCreateConfig: () => void;
  onGoLaunch: () => void;
  onClose: () => void;
  onBatchEnableTools?: (ids: string[]) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [scanItems, setScanItems] = useState<InstalledToolScanItem[]>([]);
  const [scanning, setScanning] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [enabling, setEnabling] = useState(false);
  const [scanNotice, setScanNotice] = useState('');
  const [scanError, setScanError] = useState('');

  const runScan = useCallback(async () => {
    if (!nativeAvailable) return;
    setScanning(true);
    setScanError('');
    try {
      const items = await native.scanInstalledToolsFast(true);
      if (!Array.isArray(items)) return;
      setScanItems(items);
      setSelectedIds(new Set(items.filter(item => item.installed && !item.managed).map(item => item.toolId)));
    } catch {
      /* Non-blocking scan: keep checklist usable even if scan fails. */
    } finally {
      setScanning(false);
    }
  }, []);

  useEffect(() => {
    void runScan();
  }, [runScan]);

  const installedItems = useMemo(() => scanItems.filter(item => item.installed), [scanItems]);
  const visibleScanItems = showAll ? scanItems : installedItems;

  function toggleTool(toolId: string) {
    setSelectedIds(current => {
      const next = new Set(current);
      if (next.has(toolId)) next.delete(toolId);
      else next.add(toolId);
      return next;
    });
  }

  async function enableSelected() {
    const ids = [...selectedIds];
    if (!ids.length || enabling) return;
    setEnabling(true);
    setScanError('');
    setScanNotice('');
    try {
      if (onBatchEnableTools) {
        await onBatchEnableTools(ids);
      } else {
        const currentManaged = scanItems.filter(item => item.managed).map(item => item.toolId);
        await native.setRegisteredManagedTools([...new Set([...currentManaged, ...ids])]);
      }
      setScanItems(items => items.map(item => (selectedIds.has(item.toolId) ? { ...item, managed: true } : item)));
      setSelectedIds(new Set());
      setScanNotice(t('home.onboardingScan.enabledNotice', { count: ids.length }));
    } catch (err) {
      const detail = err && typeof err === 'object' && 'message' in err ? String((err as { message: unknown }).message) : String(err);
      setScanError(t('home.onboardingScan.enableFailed', { detail }));
    } finally {
      setEnabling(false);
    }
  }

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

    {nativeAvailable && (
      <div className={styles.scanBox} data-onboarding-scan="">
        <div className={styles.scanHead}>
          <strong>{t('home.onboardingScan.title')}</strong>
          <div className={styles.scanHeadActions}>
            {scanItems.length > installedItems.length && (
              <Button size="sm" variant="ghost" onClick={() => setShowAll(value => !value)}>
                {showAll ? t('home.onboardingScan.showDetected') : t('home.onboardingScan.showAll', { count: scanItems.length })}
              </Button>
            )}
            <Button size="sm" variant="ghost" loading={scanning} disabled={scanning} icon={<Icon name="refresh" size={13} />} onClick={() => void runScan()}>
              {t('home.onboardingScan.rescan')}
            </Button>
          </div>
        </div>

        {scanNotice && <StatusBanner tone="success">{scanNotice}</StatusBanner>}
        {scanError && <StatusBanner tone="error">{scanError}</StatusBanner>}

        {scanning && !scanItems.length ? (
          <p className={styles.muted} role="status">{t('home.onboardingScan.scanning')}</p>
        ) : !visibleScanItems.length ? (
          <p className={styles.muted}>{t('home.onboardingScan.empty')}</p>
        ) : (
          <>
            <ul className={styles.scanList}>
              {visibleScanItems.map((item) => {
                const caps = capabilityLabels(item, t);
                const checked = item.managed || selectedIds.has(item.toolId);
                return (
                  <li key={item.toolId} className={styles.scanItem} data-scan-tool={item.toolId}>
                    <label className={styles.scanRow}>
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={item.managed || enabling}
                        onChange={() => toggleTool(item.toolId)}
                      />
                      <ToolIcon toolId={item.toolId} size={18} />
                      <div className={styles.scanCopy}>
                        <div className={styles.scanTitle}>
                          <strong>{item.name}</strong>
                          {item.installed ? (
                            <Badge tone="success">
                              {item.version ? `v${item.version.replace(/^v/i, '')}` : t('settings.managedScan.installed')}
                            </Badge>
                          ) : (
                            <Badge>{t('home.onboardingScan.notInstalled')}</Badge>
                          )}
                          {item.managed && <Badge>{t('home.onboardingScan.alreadyEnabled')}</Badge>}
                        </div>
                        {caps.length > 0 && (
                          <div className={styles.capTags}>
                            {caps.map(tag => <span key={tag} className={styles.capTag}>{tag}</span>)}
                          </div>
                        )}
                      </div>
                    </label>
                  </li>
                );
              })}
            </ul>
            {selectedIds.size > 0 && (
              <div className={styles.scanFoot}>
                <Button
                  size="sm"
                  variant="secondary"
                  loading={enabling}
                  disabled={enabling}
                  icon={<Icon name="check" size={14} />}
                  onClick={() => void enableSelected()}
                >
                  {enabling ? t('home.onboardingScan.enabling') : t('home.onboardingScan.enableSelected', { count: selectedIds.size })}
                </Button>
              </div>
            )}
          </>
        )}
      </div>
    )}
  </section>;
}
