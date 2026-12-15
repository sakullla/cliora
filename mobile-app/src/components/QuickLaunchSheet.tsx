import { useEffect, useMemo, useState } from 'react';
import { useMobileI18n } from '../i18n/mobileI18n';
import { normalizeCommandError, remoteRpc } from '../lib/mobileClient';
import type { CapabilitySet } from '../models/companionModels';
import type {
  HistorySession,
  LaunchCatalogPayload,
  LaunchResult,
  RemoteLaunchInteraction,
  RemoteLaunchMode,
  RemoteLaunchRequest,
} from '../types/companion';
import { IconLock } from './Icons';
import { MobileSheet } from './MobileSheet';

type QuickLaunchSheetProps = {
  open: boolean;
  capabilities: CapabilitySet;
  recentHistory: HistorySession[];
  initialResumeSession?: HistorySession | null;
  onClose: () => void;
  onLaunched: (result: LaunchResult, interaction: RemoteLaunchInteraction) => void;
};

export function QuickLaunchSheet({
  open,
  capabilities,
  recentHistory,
  initialResumeSession,
  onClose,
  onLaunched,
}: QuickLaunchSheetProps) {
  const { t } = useMobileI18n();
  const [catalog, setCatalog] = useState<LaunchCatalogPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [launchMode, setLaunchMode] = useState<'new' | 'resume'>('new');
  const [interaction, setInteraction] = useState<RemoteLaunchInteraction>('acp');
  const [targetId, setTargetId] = useState<string>('local');
  const [projectId, setProjectId] = useState<string>('');
  const [worktreePath, setWorktreePath] = useState<string>('');
  const [toolId, setToolId] = useState<string>('');
  const [presetId, setPresetId] = useState<string>('');
  const [permMode, setPermMode] = useState<RemoteLaunchMode>('normal');
  const [initialPrompt, setInitialPrompt] = useState('');
  const [resumeNativeId, setResumeNativeId] = useState<string>('');
  const [submitting, setSubmitting] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setStatusMessage(null);
    if (initialResumeSession?.nativeId) {
      setLaunchMode('resume');
      setResumeNativeId(initialResumeSession.nativeId);
      setToolId(initialResumeSession.toolId);
    } else {
      setLaunchMode('new');
      setResumeNativeId('');
    }

    let cancelled = false;
    setLoading(true);
    remoteRpc
      .launchCatalog()
      .then((data) => {
        if (cancelled) return;
        setCatalog(data);
        const firstLocal = data.projects.find((p) => !p.isRemote);
        if (firstLocal && !projectId) {
          setProjectId(firstLocal.id);
        }
        const firstAdapter = data.adapters[0];
        const adapterId = firstAdapter?.descriptor?.id ?? firstAdapter?.id ?? '';
        if (adapterId && !initialResumeSession?.toolId) {
          setToolId((prev) => prev || adapterId);
        }
      })
      .catch((err) => {
        if (!cancelled) setError(normalizeCommandError(err).message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, initialResumeSession]);

  const filteredProjects = useMemo(() => {
    if (!catalog) return [];
    if (targetId === 'local') {
      return catalog.projects.filter((p) => !p.isRemote);
    }
    const target = catalog.remote_targets.find((item) => item.id === targetId);
    if (target?.projects && target.projects.length > 0) {
      return target.projects.map((rp) => ({
        id: rp.remoteProjectKey ?? `remote:${rp.id}`,
        name: rp.name,
        path: rp.path,
        available: true,
        preferredTool: rp.preferredTool ?? null,
        lastOpened: rp.updatedAt,
        modelOverrides: {},
        selectedProfiles: {},
        appliedProfiles: {},
        reapplyProfiles: {},
        isRemote: true,
        targetId: rp.targetId,
        worktrees: [],
      }));
    }
    return catalog.projects.filter((p) => p.isRemote && p.targetId === targetId);
  }, [catalog, targetId]);

  useEffect(() => {
    if (!filteredProjects.length) {
      setProjectId('');
      setWorktreePath('');
      return;
    }
    if (!filteredProjects.some((p) => p.id === projectId)) {
      setProjectId(filteredProjects[0].id);
      setWorktreePath('');
    }
  }, [filteredProjects, projectId]);

  const selectedProject = useMemo(
    () => filteredProjects.find((p) => p.id === projectId) ?? null,
    [filteredProjects, projectId],
  );

  const adapters = useMemo(() => {
    if (!catalog) return [];
    return catalog.adapters
      .map((a) => ({
        id: a.descriptor?.id ?? a.id ?? '',
        name: a.descriptor?.name ?? a.name ?? a.id ?? '',
      }))
      .filter((a) => Boolean(a.id));
  }, [catalog]);

  const resumableHistory = useMemo(() => {
    const out: HistorySession[] = [];
    const seen = new Set<string>();
    if (initialResumeSession?.nativeId) {
      seen.add(initialResumeSession.nativeId);
      out.push(initialResumeSession);
    }
    for (const item of recentHistory) {
      if (!item.nativeId || seen.has(item.nativeId)) continue;
      seen.add(item.nativeId);
      out.push(item);
    }
    return out;
  }, [recentHistory, initialResumeSession]);

  if (!open) return null;

  const resolveRemoteTargetIdForProject = (rawProjectId: string | null | undefined): string | null => {
    if (!rawProjectId || !rawProjectId.startsWith('remote:')) return null;
    const bareId = rawProjectId.slice('remote:'.length);
    for (const target of catalog?.remote_targets ?? []) {
      if (
        target.projects?.some(
          (rp) => rp.id === bareId || rp.remoteProjectKey === rawProjectId,
        )
      ) {
        return target.id;
      }
    }
    const matchingProj = catalog?.projects.find(
      (p) => p.isRemote && (p.id === bareId || p.remoteProjectKey === rawProjectId),
    );
    return matchingProj?.targetId ?? null;
  };

  const handleSubmit = async () => {
    if (!capabilities.canLaunchNormal) {
      setError(t('launch.readonlyDenied'));
      return;
    }
    if (permMode === 'yolo' && !capabilities.canLaunchYolo) {
      setError(t('launch.yoloLocked'));
      return;
    }

    const isResume = launchMode === 'resume';
    const chosenHistory = isResume
      ? resumableHistory.find((item) => item.nativeId === resumeNativeId) ??
        (initialResumeSession?.nativeId === resumeNativeId ? initialResumeSession : null)
      : null;

    const resolvedTool = isResume
      ? chosenHistory?.toolId || toolId || adapters[0]?.id || 'claude'
      : toolId || adapters[0]?.id || 'claude';

    const request: RemoteLaunchRequest = isResume
      ? {
          tool_id: resolvedTool,
          interaction,
          project_id: chosenHistory?.projectId ?? null,
          directory: chosenHistory?.cwd ?? null,
          worktree_path: null,
          target_id: resolveRemoteTargetIdForProject(chosenHistory?.projectId),
          preset_id: interaction === 'acp' && presetId ? presetId : null,
          mode: permMode,
          initial_prompt: null,
          resume_native_id: resumeNativeId || chosenHistory?.nativeId || null,
        }
      : {
          tool_id: resolvedTool,
          interaction,
          project_id: selectedProject ? selectedProject.id : null,
          directory: selectedProject?.path ?? null,
          worktree_path: targetId === 'local' && worktreePath ? worktreePath : null,
          target_id: targetId === 'local' ? null : targetId,
          preset_id: interaction === 'acp' && presetId ? presetId : null,
          mode: permMode,
          initial_prompt: initialPrompt.trim() ? initialPrompt.trim() : null,
          resume_native_id: null,
        };

    setSubmitting(true);
    setError(null);
    setStatusMessage(t('launch.starting'));
    try {
      const result = await remoteRpc.launchSession(request);
      setInitialPrompt('');
      onLaunched(result, interaction);
    } catch (err) {
      const norm = normalizeCommandError(err);
      setError(t('launch.failed', { error: norm.message }));
      setStatusMessage(null);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <MobileSheet
      open={open}
      onClose={onClose}
      dismissible={!submitting}
      testId="quick-launch-sheet"
    >
      <div className="sheet__header">
        <h2 className="sheet__title">{t('launch.title')}</h2>
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          onClick={onClose}
          disabled={submitting}
        >
          {t('common.close')}
        </button>
      </div>

        <div className="sheet__body">
          {!capabilities.canLaunchNormal && (
            <div className="notice-box notice-box--warning">{t('launch.readonlyDenied')}</div>
          )}

          <div className="segmented">
            <button
              type="button"
              className={`segmented__btn ${launchMode === 'new' ? 'is-active' : ''}`}
              onClick={() => setLaunchMode('new')}
              data-testid="launch-mode-new"
            >
              {t('launch.modeNew')}
            </button>
            <button
              type="button"
              className={`segmented__btn ${launchMode === 'resume' ? 'is-active' : ''}`}
              onClick={() => setLaunchMode('resume')}
              data-testid="launch-mode-resume"
            >
              {t('launch.modeResume')}
            </button>
          </div>

          <div className="segmented">
            <button
              type="button"
              className={`segmented__btn ${interaction === 'acp' ? 'is-active' : ''}`}
              onClick={() => setInteraction('acp')}
              data-testid="launch-interaction-acp"
            >
              {t('launch.interactionAcp')}
            </button>
            <button
              type="button"
              className={`segmented__btn ${interaction === 'terminal' ? 'is-active' : ''}`}
              onClick={() => setInteraction('terminal')}
              data-testid="launch-interaction-pty"
            >
              {t('launch.interactionPty')}
            </button>
          </div>

          {loading ? (
            <div className="muted-center">{t('common.loading')}</div>
          ) : launchMode === 'resume' ? (
            <label className="field">
              <span className="field__label">{t('launch.resumeSelect')}</span>
              {resumableHistory.length === 0 ? (
                <div className="notice-box notice-box--info">{t('launch.resumeEmpty')}</div>
              ) : (
                <select
                  className="field__select"
                  value={resumeNativeId}
                  onChange={(e) => setResumeNativeId(e.target.value)}
                  data-testid="launch-resume-select"
                >
                  <option value="">-- {t('launch.resumeSelect')} --</option>
                  {resumableHistory.map((item) => (
                    <option key={item.id} value={item.nativeId ?? ''}>
                      [{item.toolId}] {item.title || item.id}
                    </option>
                  ))}
                </select>
              )}
            </label>
          ) : (
            <>
              <label className="field">
                <span className="field__label">{t('launch.hostLabel')}</span>
                <select
                  className="field__select"
                  value={targetId}
                  onChange={(e) => setTargetId(e.target.value)}
                  data-testid="launch-target-select"
                >
                  <option value="local">{t('common.local')}</option>
                  {(catalog?.remote_targets ?? []).map((target) => (
                    <option key={target.id} value={target.id}>
                      SSH · {target.name} ({target.host})
                    </option>
                  ))}
                </select>
              </label>

              <label className="field">
                <span className="field__label">{t('launch.projectLabel')}</span>
                <select
                  className="field__select"
                  value={projectId}
                  onChange={(e) => {
                    setProjectId(e.target.value);
                    setWorktreePath('');
                  }}
                  data-testid="launch-project-select"
                >
                  {filteredProjects.map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.name} {project.path ? `(${project.path})` : ''}
                    </option>
                  ))}
                </select>
              </label>

              {targetId === 'local' && selectedProject?.worktrees && selectedProject.worktrees.length > 0 && (
                <label className="field">
                  <span className="field__label">{t('launch.worktreeLabel')}</span>
                  <select
                    className="field__select"
                    value={worktreePath}
                    onChange={(e) => setWorktreePath(e.target.value)}
                    data-testid="launch-worktree-select"
                  >
                    <option value="">{selectedProject.path ?? t('common.none')}</option>
                    {selectedProject.worktrees.map((wt) => (
                      <option key={wt.path} value={wt.path}>
                        {wt.branch ? `${wt.branch} · ` : ''}
                        {wt.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              <label className="field">
                <span className="field__label">{t('launch.toolLabel')}</span>
                <select
                  className="field__select"
                  value={toolId}
                  onChange={(e) => setToolId(e.target.value)}
                  data-testid="launch-tool-select"
                >
                  {adapters.map((adapter) => (
                    <option key={adapter.id} value={adapter.id}>
                      {adapter.name} ({adapter.id})
                    </option>
                  ))}
                </select>
              </label>

              {interaction === 'acp' && (
                <label className="field">
                  <span className="field__label">{t('launch.presetLabel')}</span>
                  <select
                    className="field__select"
                    value={presetId}
                    onChange={(e) => setPresetId(e.target.value)}
                    data-testid="launch-preset-select"
                  >
                    <option value="">{t('launch.presetNone')}</option>
                    {(catalog?.presets ?? []).map((preset) => (
                      <option key={preset.id} value={preset.id}>
                        {preset.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              <div className="field">
                <span className="field__label">{t('launch.permLabel')}</span>
                <div className="segmented">
                  <button
                    type="button"
                    className={`segmented__btn ${permMode === 'normal' ? 'is-active' : ''}`}
                    onClick={() => setPermMode('normal')}
                  >
                    {t('launch.permNormal')}
                  </button>
                  <button
                    type="button"
                    className={`segmented__btn ${permMode === 'yolo' ? 'is-active' : ''}`}
                    onClick={() => setPermMode('yolo')}
                    disabled={!capabilities.canLaunchYolo}
                    data-testid="launch-perm-yolo"
                  >
                    {!capabilities.canLaunchYolo && <IconLock size={12} />} {t('launch.permYolo')}
                  </button>
                </div>
                {!capabilities.canLaunchYolo && (
                  <div className="field__hint">{t('launch.yoloLocked')}</div>
                )}
              </div>

              <label className="field">
                <span className="field__label">{t('launch.promptLabel')}</span>
                <textarea
                  className="field__textarea"
                  rows={2}
                  value={initialPrompt}
                  onChange={(e) => setInitialPrompt(e.target.value)}
                  placeholder={t('launch.promptPlaceholder')}
                  data-testid="launch-prompt-input"
                />
              </label>
            </>
          )}

          {statusMessage && <div className="notice-box notice-box--info">{statusMessage}</div>}
          {error && (
            <div className="notice-box notice-box--danger" role="alert" data-testid="launch-error">
              {error}
            </div>
          )}
        </div>

        <div className="sheet__footer">
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={submitting}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="btn btn--primary"
            onClick={handleSubmit}
            disabled={
              submitting ||
              !capabilities.canLaunchNormal ||
              (launchMode === 'resume' && !resumeNativeId)
            }
            data-testid="launch-submit-btn"
          >
            {submitting ? t('launch.starting') : t('launch.submit')}
          </button>
        </div>
    </MobileSheet>
  );
}
