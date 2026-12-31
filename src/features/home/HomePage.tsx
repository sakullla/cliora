import { useEffect, useRef, useState, type ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { ToolIcon } from '../../components/ToolIcon';
import { Button, StatePanel } from '../../components/ui';
import { nativeAvailable } from '../../lib/native';
import { altLabel } from '../../lib/shortcut';
import type { HistorySession } from '../../types/history';
import type { AdapterDescriptor } from '../../types/native';
import { HomeComposer, type HomeComposerHandle } from './HomeComposer';
import { homeMemory } from './homeMemory';
import type { LaunchTargets } from './launchTargets';
import { ManagedTools, type ToolInstalls } from './ManagedTools';
import { OnboardingCard } from './OnboardingCard';
import { ProjectLauncher } from './ProjectLauncher';
import { RecentSessions } from './RecentSessions';
import { useLaunchSettings } from './useLaunchSettings';

type LauncherProps = ComponentProps<typeof ProjectLauncher>;

export interface HomePageProps {
  title: string;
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
  /** The first-run guide; null once it is finished or closed. */
  onboarding: Omit<ComponentProps<typeof OnboardingCard>, 'onGoLaunch' | 'onEnabled'> | null;
  /** Absent while no managed CLI can start a session. */
  onNewSession?: () => void;
  onManageTools: () => void;
  onOpenTool: ComponentProps<typeof ManagedTools>['onOpenTool'];
  onResumeSession: ComponentProps<typeof RecentSessions>['onResume'];
  onOpenSessionRecord: (session: HistorySession) => void;
  onOpenRecords: () => void;
  onOpenLauncherPrefill: LauncherProps['onOpenLauncherPrefill'];
  /** Absent while teams are off. */
  onCreateTeam?: ComponentProps<typeof HomeComposer>['onCreateTeam'];
  onWorkbenchSession: LauncherProps['onWorkbenchSession'];
  onWorkbenchFailure: LauncherProps['onWorkbenchFailure'];
}

/** Time-of-day greeting key for the page heading. */
function greetingPart(): 'morning' | 'afternoon' | 'evening' | 'night' {
  const hour = new Date().getHours();
  return hour < 5 ? 'night' : hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : hour < 23 ? 'evening' : 'night';
}

/** Everything on the home page. App owns the data shared with other pages and hands it down. */
export function HomePage({
  title, tools, previewTools, remoteTargetId, remoteIdentity, remoteSshEnabled,
  projectQuery, onProjectQueryChange, incomingManifest, onManifestConsumed, repair, spotlight, onboarding,
  onNewSession, onManageTools, onOpenTool, onResumeSession, onOpenSessionRecord, onOpenRecords,
  onOpenLauncherPrefill, onCreateTeam, onWorkbenchSession, onWorkbenchFailure,
}: HomePageProps) {
  const { t } = useTranslation();
  const launchPreferences = useLaunchSettings();

  const [targets, setTargets] = useState<LaunchTargets>(() => ({ projects: homeMemory.projects ?? [], workspaces: homeMemory.workspaces ?? [], remoteProjects: homeMemory.remoteProjects ?? [] }));
  /** Of the host they were read on: another one starts with nothing known. */
  const [installs, setInstalls] = useState<{ host: string; tools: ToolInstalls }>({ host: '', tools: {} });
  const [resumeOpen, setResumeOpen] = useState(false);
  const resumeButton = useRef<HTMLButtonElement>(null);
  const [resumeSlot, setResumeSlot] = useState<HTMLElement | null>(null);
  const composer = useRef<HomeComposerHandle>(null);
  const [taskPlace, setTaskPlace] = useState('');
  const canStart = nativeAvailable && !!onNewSession;
  // The session-id form launches a local CLI. Remote sessions are resumed in Records.
  const canResumeById = remoteTargetId === 'local' && tools.some(tool => tool.launchForm !== 'desktop');
  useEffect(() => {
    if (!canResumeById) setResumeOpen(false);
  }, [canResumeById]);
  function closeResume() {
    setResumeOpen(false);
    resumeButton.current?.focus();
  }
  function revealLaunchArea() {
    if (!previewTools.length) onManageTools();
    else if (composer.current) composer.current.focus();
    else document.querySelector('[data-home-section="tools"]')?.scrollIntoView({ block: 'nearest' });
  }

  // Enabled from the guide: the next thing to do is the first task. The composer only arrives with the CLI.
  const [enabledHere, setEnabledHere] = useState(false);
  useEffect(() => {
    if (!enabledHere || !previewTools.length) return;
    setEnabledHere(false);
    // Not cancelled: clearing the flag runs this effect again.
    requestAnimationFrame(revealLaunchArea);
  }, [enabledHere, previewTools.length]);

  return <div className="home">
    <div className="home-start">
      <div className="home-task">
        {/* The heading keeps the page's name for assistive technology and the shell; the eye gets a greeting. */}
        <header className="page-head home-head" data-compact>
          <h1 tabIndex={-1} aria-label={title}>{t(`home.hero.${greetingPart()}`)}</h1>
          <div className="page-head-actions">
            {onNewSession && <Button variant="ghost" size="sm" icon={<Icon name="plus" size={14} />} title={`${t('home.hero.newSessionTitle')} (${altLabel}+N)`} aria-keyshortcuts="Alt+N" onClick={onNewSession}>{t('home.hero.newSession')}<kbd aria-hidden="true">{altLabel} N</kbd></Button>}
          </div>
        </header>
        {onboarding && <OnboardingCard {...onboarding} onGoLaunch={revealLaunchArea} onEnabled={() => setEnabledHere(true)} />}
        {canStart && <HomeComposer key={remoteIdentity} ref={composer} onPlaceChange={setTaskPlace} tools={tools} targets={targets} settings={launchPreferences.settings}
          remoteTargetId={remoteTargetId} remoteIdentity={remoteIdentity}
          installs={installs.host === remoteIdentity ? installs.tools : {}}
          onInstall={(toolId) => onOpenTool(toolId, { resource: 'config' })} onLaunch={(request) => onOpenLauncherPrefill?.(request)} onCreateTeam={onCreateTeam} />}
      </div>
      {nativeAvailable && <RecentSessions key={remoteIdentity} settings={launchPreferences.settings}
        tools={tools} active remoteTargetId={remoteTargetId} onResume={onResumeSession} onOpenSession={onOpenSessionRecord} onOpenLive={onWorkbenchSession} onOpenRecords={onOpenRecords}
        actions={canResumeById && <Button ref={resumeButton} size="sm" variant="ghost" icon={<Icon name="terminal" size={14} />} aria-label={t('home.launcher.resumeTitle')} aria-expanded={resumeOpen} aria-controls={resumeOpen ? 'home-resume-by-id' : undefined} title={t('home.launcher.resumeHint')} onClick={() => setResumeOpen(!resumeOpen)}><span>{t('home.launcher.resumeTitle')}</span></Button>}
      >
        {canResumeById && resumeOpen && <div ref={setResumeSlot} className="home-resume" />}
      </RecentSessions>}
    </div>
    {nativeAvailable
      ? <ProjectLauncher
        launchPreferences={launchPreferences}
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
        taskPlace={canStart ? taskPlace : undefined}
        onChooseTarget={canStart ? (target) => composer.current?.choose(target) : undefined}
        resumeSlot={canResumeById && resumeOpen ? resumeSlot : null}
        onCloseResume={closeResume}
        onWorkbenchSession={onWorkbenchSession}
        onWorkbenchFailure={onWorkbenchFailure}
        onOpenLauncherPrefill={remoteTargetId === 'local' ? onOpenLauncherPrefill : undefined}
      />
      : <section className="home-secondary">
          <div className="section-heading"><h2>{t('home.projects.title')}</h2></div>
          <div className="subtle-panel"><span className="empty-symbol" aria-hidden="true"><Icon name="folder" size={20} /></span><strong>{t('home.projects.panelTitle')}</strong><p>{t('home.projects.panelDetail')}</p></div>
        </section>}
    {previewTools.length > 0 ? <section className="home-tools" data-home-section="tools">
      <div className="section-heading">
        <h2 id="home-tools-title"><Icon name="connections" size={18} />{t('home.managed.title')}<small>{previewTools.length}</small></h2>
        <Button variant="ghost" size="sm" icon={<Icon name="sliders" size={14} />} onClick={onManageTools}>{t('home.managed.adjust')}</Button>
      </div>
      {nativeAvailable
          ? <ManagedTools key={remoteIdentity} visible tools={tools} launchPreferences={launchPreferences} remoteTargetId={remoteTargetId} onInstalls={(found) => setInstalls({ host: remoteIdentity, tools: found })} onOpenTool={onOpenTool} onWorkbenchSession={onWorkbenchSession} onWorkbenchFailure={onWorkbenchFailure} />
          : <div className="tool-table">
            <div className="table-head"><span>{t('home.preview.tool')}</span><span>{t('home.preview.state')}</span><span>{t('home.preview.actions')}</span></div>
            {previewTools.map((item) => <div className="tool-row" key={item.id}>
              <div className="tool-identity"><span className="tool-icon" aria-hidden="true"><ToolIcon toolId={item.id} /></span><strong>{item.name}</strong></div>
              <div className="tool-state">{t('home.preview.unchecked')}</div>
              <Button size="sm" className="tool-row-action" onClick={() => onOpenTool(item.id)}>{t('home.preview.open')} <span aria-hidden="true">→</span></Button>
            </div>)}
          </div>}
    </section> : !onboarding && <StatePanel state="empty" layout="inline" icon={null}
      title={t('home.empty.title')} detail={t('home.empty.detail')}
      action={<Button variant="primary" size="sm" onClick={onManageTools}>{t('common.goSettings')}</Button>} />}
  </div>;
}
