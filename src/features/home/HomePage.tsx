import { useState, type ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyState } from '../../components/EmptyState';
import { Icon } from '../../components/Icon';
import { ToolIcon } from '../../components/ToolIcon';
import { Button } from '../../components/ui';
import { nativeAvailable } from '../../lib/native';
import { altLabel } from '../../lib/shortcut';
import type { HistorySession } from '../../types/history';
import type { AdapterDescriptor } from '../../types/native';
import { HomeComposer } from './HomeComposer';
import { homeMemory } from './homeMemory';
import type { LaunchTargets } from './launchTargets';
import { ManagedTools, type ToolInstalls } from './ManagedTools';
import { OnboardingCard } from './OnboardingCard';
import { ProjectLauncher } from './ProjectLauncher';
import { RecentSessions } from './RecentSessions';

type LauncherProps = ComponentProps<typeof ProjectLauncher>;

export interface HomePageProps {
  title: string;
  subtitle: string;
  /** Managed CLIs with their capabilities. */
  tools: AdapterDescriptor[];
  /** The same CLIs by name only: all the browser preview knows about them. */
  previewTools: ReadonlyArray<{ id: string; name: string }>;
  remoteTargetId: string;
  /** Changes with the host's connection details, not only with its id. */
  remoteIdentity: string;
  remoteSshEnabled: boolean;
  projectQuery: string;
  onProjectQueryChange: (query: string) => void;
  incomingManifest: LauncherProps['incomingManifest'];
  onManifestConsumed: LauncherProps['onManifestConsumed'];
  repair: LauncherProps['repair'];
  spotlight: LauncherProps['spotlight'];
  /** The first-run checklist; null once it is finished or closed. */
  onboarding: Omit<ComponentProps<typeof OnboardingCard>, 'onGoLaunch'> | null;
  /** Absent while no managed CLI can start a session. */
  onNewSession?: () => void;
  onManageTools: () => void;
  onOpenTool: ComponentProps<typeof ManagedTools>['onOpenTool'];
  onResumeSession: ComponentProps<typeof RecentSessions>['onResume'];
  onOpenSessionRecord: (session: HistorySession) => void;
  onOpenRecords: () => void;
  onOpenLauncherPrefill: LauncherProps['onOpenLauncherPrefill'];
  onWorkbenchSession: LauncherProps['onWorkbenchSession'];
  onWorkbenchFailure: LauncherProps['onWorkbenchFailure'];
}

/** Time-of-day greeting key for the page heading. */
function greetingPart(): 'morning' | 'afternoon' | 'evening' | 'night' {
  const hour = new Date().getHours();
  return hour < 5 ? 'night' : hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : hour < 23 ? 'evening' : 'night';
}

function revealLaunchArea() {
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  document.querySelector<HTMLElement>('.home-launcher')?.scrollIntoView({ block: 'start', behavior: reduced ? 'auto' : 'smooth' });
}

/** Everything on the home page. App owns the data shared with other pages and hands it down. */
export function HomePage({
  title, subtitle, tools, previewTools, remoteTargetId, remoteIdentity, remoteSshEnabled,
  projectQuery, onProjectQueryChange, incomingManifest, onManifestConsumed, repair, spotlight, onboarding,
  onNewSession, onManageTools, onOpenTool, onResumeSession, onOpenSessionRecord, onOpenRecords,
  onOpenLauncherPrefill, onWorkbenchSession, onWorkbenchFailure,
}: HomePageProps) {
  const { t, i18n } = useTranslation();
  const today = new Intl.DateTimeFormat(i18n.language?.startsWith('en') ? 'en-US' : 'zh-CN', { month: 'long', day: 'numeric', weekday: 'short' }).format(new Date());

  const [targets, setTargets] = useState<LaunchTargets>(() => ({ projects: homeMemory.projects ?? [], workspaces: homeMemory.workspaces ?? [], remoteProjects: homeMemory.remoteProjects ?? [] }));
  /** Of the host they were read on: another one starts with nothing known. */
  const [installs, setInstalls] = useState<{ host: string; tools: ToolInstalls }>({ host: '', tools: {} });
  const [resumeOpen, setResumeOpen] = useState(false);
  const [resumeSlot, setResumeSlot] = useState<HTMLElement | null>(null);
  const canStart = nativeAvailable && !!onNewSession;

  return <div className="home">
    {/* The heading keeps the page's name for assistive technology and the shell; the eye gets a greeting. */}
    <header className="page-head home-head" data-compact>
      <div><h1 tabIndex={-1} aria-label={title}>{t('home.hero.greeting', { part: t(`home.hero.${greetingPart()}`) })}</h1><p title={subtitle}>{today}</p></div>
      <div className="page-head-actions">
        {onNewSession && <Button variant="ghost" size="sm" icon={<Icon name="plus" size={14} />} title={`${t('home.hero.newSessionTitle')} (${altLabel}+N)`} aria-keyshortcuts="Alt+N" onClick={onNewSession}>{t('home.hero.newSession')}</Button>}
      </div>
    </header>
    {onboarding && <OnboardingCard {...onboarding} onGoLaunch={revealLaunchArea} />}
    {canStart && <HomeComposer key={remoteIdentity} tools={tools} targets={targets} remoteTargetId={remoteTargetId} installs={installs.host === remoteIdentity ? installs.tools : {}} onInstall={(toolId) => onOpenTool(toolId, { resource: 'config' })} onLaunch={(request) => onOpenLauncherPrefill?.(request)} />}
    {nativeAvailable && <RecentSessions
      tools={tools} active remoteTargetId={remoteTargetId} onResume={onResumeSession} onOpenSession={onOpenSessionRecord} onOpenLive={onWorkbenchSession} onOpenRecords={onOpenRecords}
      actions={previewTools.length > 0 && <Button size="sm" variant="ghost" aria-expanded={resumeOpen} aria-controls={resumeOpen ? 'home-resume-by-id' : undefined} title={t('home.launcher.resumeHint')} onClick={() => setResumeOpen(!resumeOpen)}>{t('home.launcher.resumeTitle')}</Button>}
    />}
    {resumeOpen && <div ref={setResumeSlot} className="home-resume" />}
    <section className="home-tools" data-home-section="tools">
      <div className="section-heading">
        <h2 id="home-tools-title">{t('home.managed.title')}<small aria-hidden="true">{previewTools.length}</small></h2>
        <Button variant="ghost" size="sm" onClick={onManageTools}>{t('home.managed.adjust')} <span aria-hidden="true">→</span></Button>
      </div>
      {!previewTools.length
        ? <EmptyState title={t('home.empty.title')} detail={t('home.empty.detail')} action={<Button variant="primary" size="sm" className="empty-state-action" onClick={onManageTools}>{t('common.goSettings')}</Button>} />
        : nativeAvailable
          ? <ManagedTools key={remoteIdentity} visible tools={tools} remoteTargetId={remoteTargetId} onInstalls={(found) => setInstalls({ host: remoteIdentity, tools: found })} onOpenTool={onOpenTool} onWorkbenchSession={onWorkbenchSession} onWorkbenchFailure={onWorkbenchFailure} />
          : <div className="tool-table">
            <div className="table-head"><span>{t('home.preview.tool')}</span><span>{t('home.preview.state')}</span><span>{t('home.preview.actions')}</span></div>
            {previewTools.map((item) => <div className="tool-row" key={item.id}>
              <div className="tool-identity"><span className="tool-icon" aria-hidden="true"><ToolIcon toolId={item.id} /></span><strong>{item.name}</strong></div>
              <div className="tool-state">{t('home.preview.unchecked')}</div>
              <Button size="sm" className="tool-row-action" onClick={() => onOpenTool(item.id)}>{t('home.preview.open')} <span aria-hidden="true">→</span></Button>
            </div>)}
          </div>}
    </section>
    {nativeAvailable
      ? <ProjectLauncher
        incomingManifest={incomingManifest}
        onManifestConsumed={onManifestConsumed}
        tools={tools}
        projectQuery={projectQuery}
        onQueryChange={onProjectQueryChange}
        remoteSshEnabled={remoteSshEnabled}
        remoteTargetId={remoteTargetId}
        repair={repair}
        spotlight={spotlight}
        onTargets={setTargets}
        resumeSlot={resumeOpen ? resumeSlot : null}
        onCloseResume={() => setResumeOpen(false)}
        onWorkbenchSession={onWorkbenchSession}
        onWorkbenchFailure={onWorkbenchFailure}
        onOpenLauncherPrefill={remoteTargetId === 'local' ? onOpenLauncherPrefill : undefined}
      />
      : <section className="home-secondary">
          <div className="section-heading"><h2>{t('home.projects.title')}</h2></div>
          <div className="subtle-panel"><span className="empty-symbol" aria-hidden="true"><Icon name="folder" size={20} /></span><strong>{t('home.projects.panelTitle')}</strong><p>{t('home.projects.panelDetail')}</p></div>
        </section>}
  </div>;
}
