import { useEffect, useMemo, useState } from 'react';
import { useMobileI18n } from '../i18n/mobileI18n';
import { isUnsupportedHostMethodError, normalizeCommandError, remoteRpc } from '../lib/mobileClient';
import {
  extractDirectoryBasename,
  type CapabilitySet,
} from '../models/companionModels';
import {
  buildBasicCompatLaunchRequest,
  buildNewSessionRequest,
  normalizeCatalogAdapters,
  supportsLaunchYolo,
} from '../models/launcherModels';
import type {
  LaunchCatalogPayload,
  LaunchResult,
} from '../types/companion';
import { BottomSheet } from './BottomSheet';
import { DirectoryPicker } from './DirectoryPicker';
import { IconCheck, IconFolder } from './Icons';
import styles from './NewChatSheet.module.css';

type NewChatSheetProps = {
  open: boolean;
  hostId: string | null;
  catalog: LaunchCatalogPayload | null;
  capabilities: CapabilitySet;
  onRefreshCatalog: () => Promise<LaunchCatalogPayload | null>;
  onLaunched: (result: LaunchResult) => void;
  onClose: () => void;
};

export function NewChatSheet({
  open,
  hostId,
  catalog,
  capabilities,
  onRefreshCatalog,
  onLaunched,
  onClose,
}: NewChatSheetProps) {
  const { t } = useMobileI18n();
  const [catalogState, setCatalogState] = useState<'loading' | 'failed' | 'ready'>('loading');
  const [retry, setRetry] = useState(0);
  const [browsing, setBrowsing] = useState(false);
  const [selectedProjectId, setSelectedProjectId] = useState<string>('');
  const [useCustomPath, setUseCustomPath] = useState(false);
  const [pathDraft, setCustomPath] = useState<string | null>(null);
  const [selectedToolId, setSelectedToolId] = useState<string>('');
  const [interaction, setInteraction] = useState<'acp' | 'terminal'>('acp');
  const [yoloTool, setYoloTool] = useState<string | null>(null);
  const [promptText, setPromptText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setInteraction('acp');
      setYoloTool(null);
      setBrowsing(false);
      setCatalogState('loading');
      return;
    }
    let active = true;
    setError(null);
    setCatalogState('loading');
    void onRefreshCatalog().then((data) => {
      if (active) setCatalogState(data ? 'ready' : 'failed');
    });
    return () => { active = false; };
  }, [open, retry, onRefreshCatalog]);

  const projects = useMemo(
    () => (catalog?.projects ?? []).filter((p) => !p.isRemote),
    [catalog],
  );

  const adapters = useMemo(() => {
    const normalized = normalizeCatalogAdapters(catalog?.adapters ?? []);
    return normalized.filter((a) => a.launchSupported && a.installed &&
      (interaction === 'acp' ? a.acpSupported : !a.custom));
  }, [catalog, interaction]);

  const selectedProject = projects.find((p) => p.id === selectedProjectId) ?? projects[0];
  const selectedTool = adapters.find((tool) => tool.id === selectedToolId) ?? adapters[0];
  const supportsYolo = supportsLaunchYolo(selectedTool, interaction);
  const allowYolo = capabilities.canLaunchYolo && supportsYolo;
  const yolo = allowYolo && yoloTool === selectedTool?.id;
  useEffect(() => {
    if (!allowYolo || selectedTool?.id !== yoloTool) setYoloTool(null);
  }, [allowYolo, selectedTool?.id, yoloTool]);

  const switchInteraction = (mode: typeof interaction) => {
    if (interaction === mode) return;
    setSelectedToolId(selectedTool?.id ?? '');
    setInteraction(mode);
    setYoloTool(null);
    setError(null);
  };
  const custom = useCustomPath || projects.length === 0;
  const customPath = pathDraft ?? (projects.length === 0 ? catalog?.home_directory ?? '' : '');

  const canStart =
    capabilities.canLaunchNormal &&
    catalogState === 'ready' && Boolean(hostId) && Boolean(selectedTool) &&
    (custom ? customPath.trim().length > 0 : Boolean(selectedProject)) &&
    !submitting;

  const handleStart = async () => {
    if (!canStart) return;
    setSubmitting(true);
    setError(null);
    try {
      const req = buildNewSessionRequest({
        toolId: selectedTool.id,
        interaction,
        targetId: 'local',
        locationKind: custom ? 'custom' : 'project',
        projectId: custom ? null : selectedProject?.id ?? null,
        workspaceId: null,
        repositoryId: null,
        directory: custom ? customPath.trim() : selectedProject?.path ?? null,
        worktreeChoice: 'current',
        existingWorktreePath: null,
        worktreeBase: null,
        worktreeBranch: '',
        presetId: null,
        permMode: yolo ? 'yolo' : 'normal',
        initialPrompt: promptText.trim(),
        attachments: [],
        acpInitialSettings: [],
        catalogEntry: null,
      });
      let result: LaunchResult;
      try {
        result = await remoteRpc.launchSession(req, hostId);
      } catch (err) {
        if (!isUnsupportedHostMethodError(err)) throw err;
        const basic = buildBasicCompatLaunchRequest(req);
        result = await remoteRpc.launchSession(basic, hostId);
      }
      setPromptText('');
      onLaunched(result);
    } catch (err) {
      setError(normalizeCommandError(err).message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <BottomSheet
      open={open}
      onClose={() => browsing ? setBrowsing(false) : onClose()}
      title={t(browsing ? 'newChat.browse' : 'newChat.title')}
      testId="new-chat-sheet"
    >
      <div className={styles.stack}>
        {catalogState === 'loading' ? (
          <div className={styles.loading}>{t('common.loading')}</div>
        ) : catalogState === 'failed' || !catalog || !hostId ? (
          <div className={styles.section}>
            <div className={styles.error} role="alert">{t('newChat.catalogFailed')}</div>
            <button type="button" className={styles.chip} onClick={() => setRetry((n) => n + 1)}>
              {t('common.retry')}
            </button>
          </div>
        ) : browsing ? (
          <DirectoryPicker hostId={hostId}
            initialPath={(custom && customPath.trim()) || catalog.home_directory || '~'}
            onSelect={(path) => {
              setCustomPath(path);
              setUseCustomPath(true);
              setBrowsing(false);
              setError(null);
            }}
            onCancel={() => setBrowsing(false)}
          />
        ) : (
          <fieldset className={styles.options} disabled={submitting}>
            <div className={styles.chipRow}>
              {(['acp', 'terminal'] as const).map((mode) => (
                <button key={mode} type="button" aria-pressed={interaction === mode}
                  className={`${styles.chip} ${interaction === mode ? styles.chipActive : ''}`}
                  data-testid={`new-chat-mode-${mode}`} onClick={() => switchInteraction(mode)}>
                  {t(mode === 'acp' ? 'newChat.chat' : 'newChat.terminal')}
                </button>
              ))}
            </div>
            <div className={styles.section}>
              <div className={styles.labelRow}>
                <span className={styles.label}>{t('newChat.project')}</span>
                <button type="button" className={styles.toggleLink} onClick={() => setBrowsing(true)}>
                  {t('newChat.browse')}
                </button>
                {projects.length > 0 && (
                  <button
                    type="button"
                    className={styles.toggleLink}
                    onClick={() => setUseCustomPath((v) => !v)}
                  >
                    {useCustomPath ? t('newChat.chooseProject') : t('newChat.customPath')}
                  </button>
                )}
              </div>

              {custom ? (
                <input
                  type="text"
                  className={styles.pathInput}
                  aria-label={t('launch.customDirPathLabel')}
                  value={customPath}
                  onChange={(e) => setCustomPath(e.target.value)}
                  placeholder={t('newChat.customPathPlaceholder')}
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  data-testid="new-chat-custom-path"
                />
              ) : (
                <div className={styles.projectList}>
                  {projects.map((proj) => {
                    const active = proj.id === selectedProject?.id;
                    return (
                      <button
                        key={proj.id}
                        type="button"
                        className={`${styles.projectRow} ${active ? styles.projectRowActive : ''}`}
                        onClick={() => setSelectedProjectId(proj.id)}
                        data-testid={`new-chat-project-${proj.id}`}
                      >
                        <IconFolder size={16} className={styles.folderIcon} />
                        <span className={styles.projectMeta}>
                          <span className={styles.projectName}>
                            {proj.name || extractDirectoryBasename(proj.path ?? '')}
                          </span>
                          <span className={styles.projectDir}>{proj.path ?? ''}</span>
                        </span>
                        {active && <IconCheck size={16} className={styles.checkIcon} />}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div className={styles.section}>
              <span className={styles.label}>{t('newChat.agent')}</span>
              {adapters.length === 0 ? (
                <div className={styles.emptyHint}>{t(interaction === 'acp' ? 'newChat.noAgents' : 'newChat.noTerminal')}</div>
              ) : (
                <div className={styles.chipRow}>
                  {adapters.map((adapter) => {
                    const active = adapter.id === selectedTool?.id;
                    return (
                      <button
                        key={adapter.id}
                        aria-pressed={active}
                        type="button"
                        className={`${styles.chip} ${active ? styles.chipActive : ''}`}
                        onClick={() => {
                          setSelectedToolId(adapter.id);
                          setError(null);
                        }}
                        data-testid={`new-chat-tool-${adapter.id}`}
                      >
                        {adapter.name}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {selectedTool && (
              <div className={styles.section}>
                <span className={styles.label}>{t('launch.permLabel')}</span>
                <div className={styles.chipRow}>
                  <button type="button" aria-pressed={!yolo} onClick={() => setYoloTool(null)}
                    className={`${styles.chip} ${!yolo ? styles.chipActive : ''}`}>
                    {t('launch.permNormal')}
                  </button>
                  <button type="button" disabled={!allowYolo} aria-pressed={yolo}
                    onClick={() => setYoloTool(selectedTool.id)} data-testid="new-chat-yolo"
                    className={`${styles.chip} ${yolo ? styles.chipActive : ''}`}>
                    {t('launch.permYolo')}
                  </button>
                </div>
                {!allowYolo && <span className={styles.hint}>
                  {t(supportsYolo ? 'launch.yoloLocked' : 'launch.yoloUnsupportedTool')}
                </span>}
              </div>
            )}
            <div className={styles.section}>
              <span className={styles.label}>{t('newChat.prompt')}</span>
              <textarea
                className={styles.textarea}
                rows={3}
                value={promptText}
                onChange={(e) => setPromptText(e.target.value)}
                placeholder={t(interaction === 'acp' ? 'newChat.promptPlaceholder' : 'launch.promptPlaceholderPty')}
                data-testid="new-chat-prompt-input"
              />
            </div>

            {error && (
              <div className={styles.error} role="alert">
                {error}
                {interaction === 'acp' && selectedTool && !selectedTool.custom && (
                  <div><button type="button" className={styles.toggleLink}
                    onClick={() => switchInteraction('terminal')}>{t('launch.guard.switchToPty')}</button></div>
                )}
              </div>
            )}

            <button
              type="button"
              className={styles.startBtn}
              disabled={!canStart}
              onClick={() => void handleStart()}
              data-testid="new-chat-submit-btn"
            >
              {submitting ? t('newChat.starting') : t(interaction === 'acp' ? 'newChat.start' : 'newChat.startTerminal')}
            </button>
          </fieldset>
        )}
      </div>
    </BottomSheet>
  );
}
