import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FilterSelect } from '../../components/FilterSelect';
import { GuideDialog } from '../../components/GuideDialog';
import { Icon } from '../../components/Icon';
import { ToolIcon } from '../../components/ToolIcon';
import { Button, Segmented } from '../../components/ui';
import type { AdapterDescriptor } from '../../types/native';
import styles from './QuickHandoffDialog.module.css';

export type QuickHandoffRole = 'review' | 'fix' | 'continue';

export type QuickHandoffSource = {
  sessionId: string;
  title: string;
  toolId: string;
  toolName: string;
  directory: string;
  projectId: string | null;
  summary: string;
  changedFiles: string[];
};

export type QuickHandoffLaunchPayload = {
  sourceSessionId: string;
  targetToolId: string;
  interaction: 'acp' | 'terminal';
  role: QuickHandoffRole;
  prompt: string;
  directory: string;
  projectId: string | null;
};

function buildRolePrompt(
  role: QuickHandoffRole,
  source: QuickHandoffSource,
  translate: (key: string, opts?: Record<string, unknown>) => string,
): string {
  const header = role === 'review'
    ? translate('sessions.quickHandoffPromptReview', { source: source.toolName, title: source.title })
    : role === 'fix'
      ? translate('sessions.quickHandoffPromptFix', { source: source.toolName, title: source.title })
      : translate('sessions.quickHandoffPromptContinue', { source: source.toolName, title: source.title });
  const parts = [header];
  if (source.changedFiles.length > 0) {
    parts.push(
      `${translate('sessions.quickHandoffFilesHeading')}\n${source.changedFiles.slice(0, 30).map((path) => `- ${path}`).join('\n')}`,
    );
  }
  if (source.summary.trim()) {
    parts.push(`${translate('sessions.quickHandoffSummaryHeading')}\n${source.summary.trim()}`);
  }
  return parts.join('\n\n');
}

/**
 * One-click cross-CLI Review / Fix / Continue Handoff dialog (R2).
 * Works for both ACP conversations and Terminal sessions; defaults to a different
 * enabled CLI without hardcoding any CLI ID.
 */
export function QuickHandoffDialog({
  source,
  tools,
  launching = false,
  onLaunch,
  onClose,
}: {
  source: QuickHandoffSource | null;
  tools: AdapterDescriptor[];
  launching?: boolean;
  onLaunch: (payload: QuickHandoffLaunchPayload) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const launchableTools = useMemo(
    () => tools.filter((tool) => tool.launchForm !== 'desktop'),
    [tools],
  );
  const [role, setRole] = useState<QuickHandoffRole>('review');
  const [targetToolId, setTargetToolId] = useState('');
  const [interaction, setInteraction] = useState<'acp' | 'terminal'>('acp');
  const [prompt, setPrompt] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (!source) return;
    const alternative = launchableTools.find((tool) => tool.id !== source.toolId) ?? launchableTools[0];
    const nextToolId = alternative?.id ?? '';
    const nextInteraction = alternative?.acp?.state === 'supported' ? 'acp' : 'terminal';
    setRole('review');
    setTargetToolId(nextToolId);
    setInteraction(nextInteraction);
    setPrompt(buildRolePrompt('review', source, (key, opts) => (opts ? t(key, opts) : t(key))));
    setError('');
  }, [source, launchableTools, t]);

  if (!source) return null;

  const selectedTool = launchableTools.find((item) => item.id === targetToolId) ?? null;
  const acpSupported = selectedTool?.acp?.state === 'supported';

  function handleRoleChange(nextRole: QuickHandoffRole) {
    setRole(nextRole);
    if (source) setPrompt(buildRolePrompt(nextRole, source, (key, opts) => (opts ? t(key, opts) : t(key))));
  }

  async function submit() {
    if (!source || !targetToolId || !prompt.trim() || launching) return;
    setError('');
    try {
      await onLaunch({
        sourceSessionId: source.sessionId,
        targetToolId,
        interaction: acpSupported ? interaction : 'terminal',
        role,
        prompt: prompt.trim(),
        directory: source.directory,
        projectId: source.projectId,
      });
      onClose();
    } catch (err) {
      const message = err && typeof err === 'object' && 'message' in err
        ? String((err as { message?: unknown }).message ?? '')
        : String(err ?? '');
      setError(message || t('sessions.quickHandoffFailed'));
    }
  }

  return (
    <GuideDialog
      open
      title={t('sessions.quickHandoffTitle')}
      hint={t('sessions.quickHandoffHint', { title: source.title })}
      onClose={onClose}
      footer={
        <>
          <span className="dialog-footer-gap" />
          <Button onClick={onClose}>{t('common.dialog.cancel')}</Button>
          <Button
            variant="primary"
            loading={launching}
            disabled={launching || !targetToolId || !prompt.trim()}
            data-quick-handoff-launch=""
            onClick={() => void submit()}
          >
            {t('sessions.quickHandoffSubmit')}
          </Button>
        </>
      }
    >
      <div className={styles.body} data-quick-handoff-dialog="">
        <div className={styles.row}>
          <div className={styles.field}>
            <span>{t('sessions.quickHandoffRoleLabel')}</span>
            <Segmented<QuickHandoffRole>
              size="sm"
              label={t('sessions.quickHandoffRoleLabel')}
              value={role}
              onChange={handleRoleChange}
              options={[
                { value: 'review', label: t('sessions.quickHandoffRoleReview') },
                { value: 'fix', label: t('sessions.quickHandoffRoleFix') },
                { value: 'continue', label: t('sessions.quickHandoffRoleContinue') },
              ]}
            />
          </div>
        </div>

        <div className={styles.grid}>
          <label className={styles.field}>
            <span>{t('sessions.quickHandoffTargetCli')}</span>
            <FilterSelect
              label={t('sessions.quickHandoffTargetCli')}
              value={targetToolId}
              options={launchableTools.map((tool) => ({
                value: tool.id,
                label: tool.name,
                icon: <ToolIcon toolId={tool.id} size={15} />,
              }))}
              onChange={(nextId) => {
                setTargetToolId(nextId);
                const nextTool = launchableTools.find((item) => item.id === nextId);
                setInteraction(nextTool?.acp?.state === 'supported' ? 'acp' : 'terminal');
              }}
            />
          </label>
          {acpSupported && (
            <div className={styles.field}>
              <span>{t('sessions.quickHandoffMode')}</span>
              <Segmented<'acp' | 'terminal'>
                size="sm"
                label={t('sessions.quickHandoffMode')}
                value={interaction}
                onChange={setInteraction}
                options={[
                  { value: 'acp', label: t('sessions.acpModeChat'), icon: <Icon name="chat" size={11} /> },
                  { value: 'terminal', label: t('sessions.acpModeTerminal'), icon: <Icon name="terminal" size={11} /> },
                ]}
              />
            </div>
          )}
        </div>

        {source.changedFiles.length > 0 && (
          <div className={styles.filesBox}>
            <span className={styles.filesHead}>
              <Icon name="branch" size={12} />
              <span>{t('sessions.quickHandoffChangedFiles', { count: source.changedFiles.length })}</span>
            </span>
            <div className={styles.filesList}>
              {source.changedFiles.slice(0, 8).map((file) => (
                <span key={file} className={styles.fileChip}>{file}</span>
              ))}
              {source.changedFiles.length > 8 && (
                <span className={styles.fileMore}>+{source.changedFiles.length - 8}</span>
              )}
            </div>
          </div>
        )}

        <label className={styles.field}>
          <span>{t('sessions.quickHandoffPromptLabel')}</span>
          <textarea
            className={styles.textarea}
            data-quick-handoff-prompt=""
            rows={8}
            value={prompt}
            onChange={(event) => setPrompt(event.currentTarget.value)}
          />
        </label>

        {error && <p className={styles.error} role="alert">{error}</p>}
      </div>
    </GuideDialog>
  );
}
