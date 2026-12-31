import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FilterSelect } from '../../components/FilterSelect';
import { GuideDialog } from '../../components/GuideDialog';
import { Icon } from '../../components/Icon';
import { ToolIcon } from '../../components/ToolIcon';
import { Button, Segmented } from '../../components/ui';
import { redactContextText } from '../../lib/contextText';
import { formatFailure } from '../../lib/feedback';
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
  changesUnavailable: boolean;
  changesTruncated: boolean;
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
  if (source.changedFiles.length || source.changesTruncated) {
    const files: string[] = [];
    let room = 1800;
    for (const path of source.changedFiles) {
      const line = '- ' + redactContextText(path).replace(/[\u0000-\u001f\u007f]/g, ' ');
      if (line.length + 1 > room) continue;
      files.push(line);
      room -= line.length + 1;
      if (files.length === 30) break;
    }
    if (files.length < source.changedFiles.length || source.changesTruncated) {
      files.push(translate('sessions.quickHandoffFilesPartial'));
    }
    parts.push([translate('sessions.quickHandoffFilesHeading'), ...files].join('\n'));
  }
  if (source.summary.trim()) {
    parts.push(`${translate('sessions.quickHandoffSummaryHeading')}\n${source.summary.trim()}`);
  }
  if (source.changesUnavailable) parts.push(translate('sessions.quickHandoffFilesUnavailable'));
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
    () => tools.filter((tool) => tool.launchForm !== 'desktop' && tool.launch?.state !== 'unsupported'),
    [tools],
  );
  const [role, setRole] = useState<QuickHandoffRole>('review');
  const [targetToolId, setTargetToolId] = useState('');
  const [interaction, setInteraction] = useState<'acp' | 'terminal'>('acp');
  const [drafts, setDrafts] = useState<Partial<Record<QuickHandoffRole, string>>>({});
  const previous = useRef<QuickHandoffSource | null>(null);
  const submitting = useRef(false);
  const [error, setError] = useState('');

  useLayoutEffect(() => {
    if (previous.current === source) return;
    previous.current = source;
    if (!source) return;
    const alternative = launchableTools.find((tool) => tool.id !== source.toolId) ?? launchableTools[0];
    const nextToolId = alternative?.id ?? '';
    const nextInteraction = alternative?.acp?.state === 'supported' ? 'acp' : 'terminal';
    setRole('review');
    setTargetToolId(nextToolId);
    setInteraction(nextInteraction);
    setDrafts({});
    setError('');
  }, [source, launchableTools]);

  const prompt = useMemo(() => !source ? '' : drafts[role] ??
    buildRolePrompt(role, source, (key, opts) => opts ? t(key, opts) : t(key)), [source, drafts, role, t]);
  if (!source) return null;

  const selectedTool = launchableTools.find((item) => item.id === targetToolId) ?? null;
  const acpSupported = selectedTool?.acp?.state === 'supported';

  async function submit() {
    if (!source || !selectedTool || !prompt.trim() || launching || submitting.current) return;
    submitting.current = true;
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
      setError(formatFailure(err, t('sessions.quickHandoffFailed'), ''));
    } finally {
      submitting.current = false;
    }
  }

  return (
    <GuideDialog
      open
      title={t('sessions.quickHandoffTitle')}
      hint={t('sessions.quickHandoffHint', { title: source.title })}
      onClose={onClose}
      closeDisabled={launching}
      footer={
        <>
          <span className="dialog-footer-gap" />
          <Button disabled={launching} onClick={onClose}>{t('common.dialog.cancel')}</Button>
          <Button
            variant="primary"
            loading={launching}
            disabled={launching || !selectedTool || !prompt.trim()}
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
              onChange={setRole}
              options={[
                { disabled: launching, value: 'review', label: t('sessions.quickHandoffRoleReview') },
                { disabled: launching, value: 'fix', label: t('sessions.quickHandoffRoleFix') },
                { disabled: launching, value: 'continue', label: t('sessions.quickHandoffRoleContinue') },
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
              disabled={launching}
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
                  { disabled: launching, value: 'acp', label: t('sessions.acpModeChat'), icon: <Icon name="chat" size={11} /> },
                  { disabled: launching, value: 'terminal', label: t('sessions.acpModeTerminal'), icon: <Icon name="terminal" size={11} /> },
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
                <span key={file} className={styles.fileChip} title={file}>{file}</span>
              ))}
              {source.changedFiles.length > 8 && (
                <span className={styles.fileMore}>+{source.changedFiles.length - 8}</span>
              )}
            </div>
          </div>
        )}

        <label className={styles.field}>
          <span>{t('sessions.quickHandoffPromptLabel')} · {t('sessions.quickHandoffCharCount', { count: prompt.length })}</span>
          <textarea
            className={styles.textarea}
            data-quick-handoff-prompt=""
            rows={8}
            disabled={launching}
            value={prompt}
            onChange={(event) => setDrafts({ ...drafts, [role]: event.currentTarget.value })}
          />
        </label>

        {!selectedTool && <p className={styles.error} role="alert">{t('sessions.quickHandoffNoTool')}</p>}
        {error && <p className={styles.error} role="alert">{error}</p>}
      </div>
    </GuideDialog>
  );
}
