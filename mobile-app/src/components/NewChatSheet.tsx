import { useEffect, useMemo, useRef, useState } from 'react';
import { useMobileI18n } from '../i18n/mobileI18n';
import { normalizeCommandError, remoteRpc } from '../lib/mobileClient';
import {
  extractDirectoryBasename,
  type CapabilitySet,
} from '../models/companionModels';
import {
  buildBasicCompatLaunchRequest,
  buildNewSessionRequest,
  normalizeCatalogAdapters,
} from '../models/launcherModels';
import type {
  LaunchCatalogPayload,
  LaunchResult,
} from '../types/companion';
import { BottomSheet } from './BottomSheet';
import { IconCheck, IconFolder } from './Icons';
import styles from './NewChatSheet.module.css';

type NewChatSheetProps = {
  open: boolean;
  hostId: string | null;
  catalog: LaunchCatalogPayload | null;
  capabilities: CapabilitySet;
  onEnsureCatalog: () => Promise<LaunchCatalogPayload | null>;
  onLaunched: (result: LaunchResult) => void;
  onClose: () => void;
};

export function NewChatSheet({
  open,
  catalog,
  capabilities,
  onEnsureCatalog,
  onLaunched,
  onClose,
}: NewChatSheetProps) {
  const { t } = useMobileI18n();
  const [loading, setLoading] = useState(false);
  const [selectedProjectId, setSelectedProjectId] = useState<string>('');
  const [useCustomPath, setUseCustomPath] = useState(false);
  const [customPath, setCustomPath] = useState('');
  const [selectedToolId, setSelectedToolId] = useState<string>('');
  const [promptText, setPromptText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onEnsureCatalogRef = useRef(onEnsureCatalog);
  onEnsureCatalogRef.current = onEnsureCatalog;

  useEffect(() => {
    if (!open) return;
    setError(null);
    if (!catalog) {
      setLoading(true);
      void onEnsureCatalogRef.current().finally(() => setLoading(false));
    }
  }, [open, catalog]);

  const projects = useMemo(
    () => (catalog?.projects ?? []).filter((p) => !p.isRemote),
    [catalog],
  );

  const acpAdapters = useMemo(() => {
    const normalized = normalizeCatalogAdapters(catalog?.adapters ?? []);
    return normalized.filter((a) => a.acpSupported && a.installed);
  }, [catalog]);

  // Initialize sensible defaults only AFTER catalog has actually loaded
  useEffect(() => {
    if (!open || !catalog) return;
    if (projects.length > 0) {
      if (!selectedProjectId) {
        setSelectedProjectId(projects[0].id);
      }
      if (useCustomPath && !customPath.trim()) {
        setUseCustomPath(false);
      }
    } else if (!useCustomPath) {
      setUseCustomPath(true);
      if (!customPath && catalog.home_directory) {
        setCustomPath(catalog.home_directory);
      }
    }
  }, [open, catalog, projects, selectedProjectId, useCustomPath, customPath]);

  useEffect(() => {
    if (!open) return;
    if (!selectedToolId && acpAdapters.length > 0) {
      setSelectedToolId(acpAdapters[0].id);
    }
  }, [open, acpAdapters, selectedToolId]);

  const selectedProject = useMemo(
    () => projects.find((p) => p.id === selectedProjectId) ?? null,
    [projects, selectedProjectId],
  );

  const canStart =
    capabilities.canLaunchNormal &&
    Boolean(selectedToolId) &&
    (useCustomPath ? customPath.trim().length > 0 : Boolean(selectedProject)) &&
    !submitting;

  const handleStart = async () => {
    if (!canStart) return;
    setSubmitting(true);
    setError(null);
    try {
      const req = buildNewSessionRequest({
        toolId: selectedToolId,
        interaction: 'acp',
        targetId: 'local',
        locationKind: useCustomPath ? 'custom' : 'project',
        projectId: useCustomPath ? null : selectedProject?.id ?? null,
        workspaceId: null,
        repositoryId: null,
        directory: useCustomPath ? customPath.trim() : selectedProject?.path ?? null,
        worktreeChoice: 'current',
        existingWorktreePath: null,
        worktreeBase: null,
        worktreeBranch: '',
        presetId: null,
        permMode: 'normal',
        initialPrompt: promptText.trim(),
        attachments: [],
        acpInitialSettings: [],
        catalogEntry: null,
      });
      let result: LaunchResult;
      try {
        result = await remoteRpc.launchSession(req);
      } catch {
        const basic = buildBasicCompatLaunchRequest(req);
        result = await remoteRpc.launchSession(basic);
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
      onClose={onClose}
      title={t('newChat.title')}
      testId="new-chat-sheet"
    >
      <div className={styles.stack}>
        {loading && !catalog ? (
          <div className={styles.loading}>{t('common.loading')}</div>
        ) : (
          <>
            <div className={styles.section}>
              <div className={styles.labelRow}>
                <span className={styles.label}>{t('newChat.project')}</span>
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

              {useCustomPath ? (
                <input
                  type="text"
                  className={styles.pathInput}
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
                    const active = proj.id === selectedProjectId;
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
              {acpAdapters.length === 0 ? (
                <div className={styles.emptyHint}>{t('newChat.noAgents')}</div>
              ) : (
                <div className={styles.chipRow}>
                  {acpAdapters.map((adapter) => {
                    const active = adapter.id === selectedToolId;
                    return (
                      <button
                        key={adapter.id}
                        type="button"
                        className={`${styles.chip} ${active ? styles.chipActive : ''}`}
                        onClick={() => setSelectedToolId(adapter.id)}
                        data-testid={`new-chat-tool-${adapter.id}`}
                      >
                        {adapter.name}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div className={styles.section}>
              <span className={styles.label}>{t('newChat.prompt')}</span>
              <textarea
                className={styles.textarea}
                rows={3}
                value={promptText}
                onChange={(e) => setPromptText(e.target.value)}
                placeholder={t('newChat.promptPlaceholder')}
                data-testid="new-chat-prompt-input"
              />
            </div>

            {error && (
              <div className={styles.error} role="alert">
                {error}
              </div>
            )}

            <button
              type="button"
              className={styles.startBtn}
              disabled={!canStart}
              onClick={() => void handleStart()}
              data-testid="new-chat-submit-btn"
            >
              {submitting ? t('newChat.starting') : t('newChat.start')}
            </button>
          </>
        )}
      </div>
    </BottomSheet>
  );
}
