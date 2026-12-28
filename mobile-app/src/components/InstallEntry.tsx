import { useState } from 'react';
import type { PwaInstall } from '../hooks/usePwaInstall';
import { useMobileI18n } from '../i18n/mobileI18n';
import { BottomSheet } from './BottomSheet';
import { IconCheck, IconDownload, IconMoreHorizontal, IconPlus, IconShare, IconX } from './Icons';
import { IconButton, ListRow } from './ui';
import styles from './InstallEntry.module.css';

/** Installing the web app: a row that can be dismissed on the home page and always stays in the settings. */
export function InstallEntry({ state, settings = false }: { state: PwaInstall; settings?: boolean }) {
  const { t } = useMobileI18n();
  const [open, setOpen] = useState(false);
  if (!state || (state.hidden && !settings)) return null;

  const { platform, install, busy, dismiss } = state;
  const ios = platform === 'ios' || platform === 'iosChrome';
  const showInstall = () => {
    if (install) void install().catch(() => setOpen(true));
    else setOpen(true);
  };

  return (
    <>
      <div className={`${styles.entry} ${settings ? '' : styles.home}`}>
        <ListRow
          icon={<IconDownload size={20} />}
          title={t('install.title')}
          note={t(install || busy ? 'install.prompt' : `install.${platform}`)}
          wrapNote
          disabled={busy}
          onClick={showInstall}
          testId="pwa-install"
        />
        {!settings && (
          <IconButton label={t('install.dismiss')} onClick={dismiss} testId="pwa-install-dismiss">
            <IconX size={18} />
          </IconButton>
        )}
      </div>
      <BottomSheet open={open} onClose={() => setOpen(false)} title={t('install.title')} testId="install-guide">
        <ol className={styles.steps}>
          <li>{ios ? <IconShare /> : <IconMoreHorizontal />}<span>{t(`install.${platform}`)}</span></li>
          {platform !== 'wechat' && (
            <li><IconPlus /><span>{ios ? t('install.addApple') : t('install.addAndroid')}</span></li>
          )}
          <li><IconCheck /><span>{t(ios ? 'install.confirmApple' : platform === 'wechat'
            ? 'install.browser' : 'install.confirmAndroid')}</span></li>
        </ol>
        <p className={styles.note}>{t(ios ? 'install.pairApple' : 'install.pair')}</p>
      </BottomSheet>
    </>
  );
}
