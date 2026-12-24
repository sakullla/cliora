import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { Button } from '../../components/ui';
import { HostSwitcher } from '../../components/HostSwitcher';
import type { Project } from '../../types/launch';
import type { AdapterDescriptor } from '../../types/native';
import type { RemoteProject, RemoteTarget } from '../../types/remote';
import styles from './SessionWorkbench.module.css';

/**
 * Compact fallback empty view retained for compatibility.
 * The active workbench renders `WorkbenchLauncher` directly on the main canvas.
 */
export function WorkbenchEmpty({ tools, remoteTargets = [], remoteEnabled = false, activeTargetId = 'local', onTargetChange, onManageHosts, onNewSession, onOpenHome }: {
  tools: AdapterDescriptor[];
  projects: Project[];
  remoteProjects?: RemoteProject[];
  remoteTargets?: RemoteTarget[];
  remoteEnabled?: boolean;
  activeTargetId?: string;
  onTargetChange?: (targetId: string) => void;
  onManageHosts?: () => void;
  onNewSession: (prefill?: { toolId?: string; projectId?: string; remoteProjectId?: string }) => void;
  onOpenHome: () => void;
}) {
  const { t } = useTranslation();
  return <div className={styles.empty}>
    <div className={styles.emptyShell}>
      <header className={styles.emptyHero}>
        <span className={styles.emptyEyebrow}><Icon name="leaf" size={12} /><span>{t('common.pages.sessions.title')}</span></span>
        <h2>{t('sessions.emptyTitle')}</h2>
        <p>{t('sessions.emptyDetail')}</p>
        <div className={styles.emptyActions}>
          {tools.length > 0
            ? <Button variant="primary" className={styles.emptyAction} onClick={() => onNewSession()} icon={<Icon name="plus" size={14} />}><span>{t('sessions.newSession')}</span></Button>
            : <Button variant="primary" className={styles.emptyAction} onClick={onOpenHome}><span>{t('sessions.openHome')}</span><Icon name="arrowRight" size={14} /></Button>}
        </div>
      </header>
      <footer className={styles.emptyFoot}>
        <div className={styles.emptyFootHost}>
          {remoteEnabled ? <HostSwitcher variant="chip" targets={remoteTargets} value={activeTargetId} onChange={(targetId) => onTargetChange?.(targetId)} onManage={onManageHosts} /> : <span className={styles.localOnly}><Icon name="lock" size={12} />{t('sessions.localSessions')}</span>}
        </div>
      </footer>
    </div>
  </div>;
}
