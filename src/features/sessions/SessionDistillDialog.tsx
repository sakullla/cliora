import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { open as pickFolder } from '@tauri-apps/plugin-dialog';
import { ConflictCompare } from '../../components/configuration/ConflictCompare';
import { FilterSelect } from '../../components/FilterSelect';
import { GuideDialog } from '../../components/GuideDialog';
import { Icon } from '../../components/Icon';
import { Button } from '../../components/ui';
import { formatFailure } from '../../lib/feedback';
import { native, nativeAvailable } from '../../lib/native';
import type { AdapterDescriptor, MemoryTarget } from '../../types/native';
import type { SkillPackage } from '../../types/resources';
import { maskPlainSecrets } from '../prompts/plainSecrets';
import { notifyPromptsChanged } from '../prompts/usePromptQuery';
import styles from './SessionDistillDialog.module.css';

export type SessionDistillKind = 'prompt' | 'memory' | 'skill';

export type SessionDistillRequest = {
  kind: SessionDistillKind;
  title: string;
  content: string;
  sourceToolId?: string | null;
  projectPath?: string | null;
  fromSelection?: boolean;
};

function slugifyAscii(value: string, separator: '-' | '_', fallback: string): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, separator)
    .replace(new RegExp(`^\\${separator}+|\\${separator}+$`, 'g'), '')
    .replace(new RegExp(`\\${separator}{2,}`, 'g'), separator)
    .slice(0, 48);
  return cleaned || fallback;
}

function validSkillSlug(name: string): boolean {
  return /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,63}$/.test(name);
}

function validMemorySlug(id: string): boolean {
  return /^[A-Za-z0-9_-]{1,80}$/.test(id) && id !== '_unbound';
}

function buildSkillSkeleton(name: string, title: string, sourceText: string): string {
  const safeDesc = title.replace(/[\r\n]+/g, ' ').trim().slice(0, 140) || `Reusable workflow distilled from ${name}`;
  const snippet = sourceText.trim().slice(0, 4000);
  return [
    '---',
    `name: ${name}`,
    `description: ${JSON.stringify(safeDesc)}`,
    '---',
    '',
    `# ${title || name}`,
    '',
    '## 使用场景 / When to Use',
    '- 在需要复用此流程或排查同类问题时启用。',
    '',
    '## 执行步骤 / Steps',
    '1. 确认上下文与目标文件范围。',
    '2. 按以下参考方案执行并核对验证结果。',
    '',
    '## 参考记录 / Reference Notes',
    snippet,
    '',
  ].join('\n');
}

function syncSkillFrontmatterName(body: string, nextName: string): string {
  const lines = body.split('\n');
  if (!lines.length || lines[0].replace(/^\uFEFF/, '').replace(/\r$/, '') !== '---') return body;
  let closeIdx = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].replace(/\r$/, '') === '---') {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx < 0) return body;
  const eol = lines[0].endsWith('\r') ? '\r' : '';
  const nameLine = `name: ${nextName.trim()}${eol}`;
  const nameIdx = lines.slice(1, closeIdx).findIndex((line) => /^name\s*:/.test(line));
  if (nameIdx >= 0) {
    lines[1 + nameIdx] = nameLine;
  } else {
    lines.splice(1, 0, nameLine);
  }
  return lines.join('\n');
}

function buildMemoryDraftText(title: string, sourceText: string): string {
  const safeTitle = title.replace(/[\r\n]+/g, ' ').trim().slice(0, 120) || 'Session Note';
  return [
    '---',
    `name: ${JSON.stringify(safeTitle)}`,
    'description: Distilled from workbench session',
    'type: reference',
    '---',
    '',
    sourceText.trim(),
    '',
  ].join('\n');
}

/**
 * Reusable workbench session knowledge distill dialog (R9):
 * Save to Prompt Library, Extract to CLI Memory (with conflict check & `cliora:memories-changed`
 * invalidation event), or Generate Skill Draft (reusing `native.saveSkillDraft` and frontmatter sync).
 */
export function SessionDistillDialog({
  request,
  tools,
  onSaved,
  onClose,
}: {
  request: SessionDistillRequest | null;
  tools: AdapterDescriptor[];
  onSaved: (message: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const memoryTools = useMemo(
    () => tools.filter((tool) => Boolean(tool.management?.memory?.operations.includes('create'))),
    [tools],
  );

  const [title, setTitle] = useState('');
  const [tags, setTags] = useState('');
  const [body, setBody] = useState('');
  const [targetToolId, setTargetToolId] = useState('');
  const [memoryScope, setMemoryScope] = useState<'global' | 'project'>('global');
  const [memoryProjectPath, setMemoryProjectPath] = useState('');
  const [memoryId, setMemoryId] = useState('');
  const [memoryConflict, setMemoryConflict] = useState<{ currentContent: string; baseline: string } | null>(null);
  const [skillName, setSkillName] = useState('');
  const [skillOverwrite, setSkillOverwrite] = useState(false);
  const [existingSkills, setExistingSkills] = useState<SkillPackage[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!request) return;
    const baseTitle = request.title.trim().slice(0, 80) || t('sessions.distillDefaultTitle');
    const defaultMemoryAdapter =
      memoryTools.find((item) => item.id === request.sourceToolId)
      ?? memoryTools[0]
      ?? null;
    const projectPath = request.projectPath?.trim() ?? '';
    const defaultScope: 'global' | 'project' =
      projectPath && defaultMemoryAdapter?.management?.memory?.scope.project
        ? 'project'
        : defaultMemoryAdapter?.management?.memory?.scope.global
          ? 'global'
          : 'project';
    const slugSkill = slugifyAscii(baseTitle, '-', 'session-skill');
    const slugMem = slugifyAscii(baseTitle, '_', 'session_note');

    setTitle(baseTitle);
    setTags('');
    setTargetToolId(defaultMemoryAdapter?.id ?? '');
    setMemoryScope(defaultScope);
    setMemoryProjectPath(projectPath);
    setMemoryId(slugMem);
    setMemoryConflict(null);
    setSkillName(slugSkill);
    setSkillOverwrite(false);
    setSaving(false);
    setError('');
    if (request.kind === 'prompt') {
      setBody(request.content.trim());
    } else if (request.kind === 'memory') {
      setBody(buildMemoryDraftText(baseTitle, request.content));
    } else {
      setBody(buildSkillSkeleton(slugSkill, baseTitle, request.content));
      if (nativeAvailable) {
        void native.listSkillPackages().then((list) => {
          if (Array.isArray(list)) setExistingSkills(list);
        }).catch(() => {});
      }
    }
  }, [request, memoryTools, t]);

  const plainSecrets = useMemo(() => maskPlainSecrets(body), [body]);
  const selectedMemoryTool = useMemo(
    () => memoryTools.find((item) => item.id === targetToolId) ?? null,
    [memoryTools, targetToolId],
  );
  const skillMatch = useMemo(
    () => existingSkills.find((item) => item.name === skillName.trim()) ?? null,
    [existingSkills, skillName],
  );

  if (!request) return null;

  async function handleSubmit(confirmMemoryOverwrite = false) {
    if (!request || saving || !nativeAvailable) return;
    setSaving(true);
    setError('');
    try {
      if (request.kind === 'prompt') {
        const cleanTitle = title.trim();
        const cleanBody = body.trim();
        if (!cleanTitle || !cleanBody) return;
        const tagList = tags.split(/[,，、]/).map((item) => item.trim()).filter(Boolean);
        await native.savePrompt(
          { targetId: null },
          {
            id: null,
            title: cleanTitle,
            body: cleanBody,
            tags: tagList,
            scope: { kind: 'global' },
            expectedVersion: null,
          },
        );
        notifyPromptsChanged();
        onSaved(t('records.reader.distillPromptSaved', { title: cleanTitle }));
        onClose();
        return;
      }

      if (request.kind === 'memory') {
        if (!selectedMemoryTool) return;
        const cleanId = memoryId.trim();
        if (!validMemorySlug(cleanId)) {
          setError(t('common.memory.idInvalid'));
          return;
        }
        const cleanProject = memoryProjectPath.trim();
        if (memoryScope === 'project' && !cleanProject) {
          setError(t('records.reader.distillMemoryPickProject'));
          return;
        }
        const target: MemoryTarget = {
          toolId: selectedMemoryTool.id,
          scope: memoryScope,
          projectPath: memoryScope === 'project' ? cleanProject : null,
        };
        const baseline = memoryConflict?.baseline ?? '';
        if (!confirmMemoryOverwrite) {
          const existing = await native.readMemory(target, cleanId).catch(() => null);
          if (existing) {
            setMemoryConflict({ currentContent: existing.text, baseline: existing.text });
            return;
          }
        }
        await native.saveMemory({
          target,
          id: cleanId,
          text: body,
          baseline,
          confirmExternal: confirmMemoryOverwrite,
        });
        window.dispatchEvent(new CustomEvent('cliora:memories-changed', { detail: { toolId: selectedMemoryTool.id } }));
        onSaved(t('records.reader.distillMemorySaved', { tool: selectedMemoryTool.name, id: cleanId }));
        onClose();
        return;
      }

      const cleanName = skillName.trim();
      if (!validSkillSlug(cleanName)) {
        setError(t('records.reader.distillSkillNameInvalid'));
        return;
      }
      if (skillMatch && !skillOverwrite) {
        setError(t('records.reader.distillSkillConflictNote', { name: cleanName }));
        return;
      }
      const syncedBody = syncSkillFrontmatterName(body, cleanName);
      await native.saveSkillDraft(cleanName, syncedBody, skillMatch && skillOverwrite ? skillMatch.digest : null);
      onSaved(t('records.reader.distillSkillSaved', { name: cleanName }));
      onClose();
    } catch (err) {
      setError(formatFailure(err, t('records.page.operationFailed'), ''));
    } finally {
      setSaving(false);
    }
  }

  const dialogTitle = request.kind === 'prompt'
    ? t('records.reader.distillPrompt')
    : request.kind === 'memory'
      ? t('records.reader.distillMemory')
      : t('records.reader.distillSkill');

  return (
    <GuideDialog
      open
      title={dialogTitle}
      onClose={onClose}
      footer={
        request.kind === 'memory' && memoryConflict ? (
          <>
            <Button disabled={saving} onClick={() => setMemoryConflict(null)}>{t('common.dialog.back')}</Button>
            <span className="dialog-footer-gap" />
            <Button
              variant="primary"
              loading={saving}
              disabled={saving}
              data-distill-confirm-overwrite=""
              onClick={() => void handleSubmit(true)}
            >
              {t('records.reader.distillMemoryConflictConfirm')}
            </Button>
          </>
        ) : (
          <>
            <span className="dialog-footer-gap" />
            <Button onClick={onClose}>{t('common.dialog.cancel')}</Button>
            <Button
              variant="primary"
              loading={saving}
              disabled={
                saving
                || !body.trim()
                || (request.kind === 'prompt' && !title.trim())
                || (request.kind === 'memory' && (!selectedMemoryTool || !validMemorySlug(memoryId.trim()) || (memoryScope === 'project' && !memoryProjectPath.trim())))
                || (request.kind === 'skill' && (!validSkillSlug(skillName.trim()) || (Boolean(skillMatch) && !skillOverwrite)))
              }
              data-distill-save=""
              onClick={() => void handleSubmit(false)}
            >
              {saving ? t('records.reader.distillSaving') : t('records.reader.distillSave')}
            </Button>
          </>
        )
      }
    >
      <div className={styles.form} data-session-distill-dialog={request.kind}>
        {plainSecrets.count > 0 && (
          <div className={styles.warning} role="alert" data-distill-secret-warning="">
            <Icon name="alert" size={14} />
            <span>{t('records.reader.distillPlainSecretWarn', { count: plainSecrets.count })}</span>
          </div>
        )}

        {request.kind === 'prompt' && (
          <>
            <div className={styles.grid}>
              <label className={styles.field}>
                <span>{t('records.reader.distillPromptTitleLabel')}</span>
                <input
                  type="text"
                  data-distill-title=""
                  value={title}
                  onChange={(event) => setTitle(event.currentTarget.value)}
                />
              </label>
              <label className={styles.field}>
                <span>{t('records.reader.distillPromptTagsLabel')}</span>
                <input
                  type="text"
                  data-distill-tags=""
                  value={tags}
                  onChange={(event) => setTags(event.currentTarget.value)}
                />
              </label>
            </div>
            <label className={styles.field}>
              <span>{t('records.reader.distillPromptBodyLabel')}</span>
              <textarea
                className={styles.textarea}
                data-distill-body=""
                rows={10}
                value={body}
                onChange={(event) => setBody(event.currentTarget.value)}
              />
            </label>
          </>
        )}

        {request.kind === 'memory' && (
          memoryConflict ? (
            <div className={styles.conflictBox}>
              <ConflictCompare
                title={`${selectedMemoryTool?.name ?? targetToolId} · ${memoryId}`}
                currentContent={memoryConflict.currentContent}
                nextContent={body}
                format="markdown"
                actions={false}
                onUseNext={() => undefined}
                onKeepCurrent={() => undefined}
              />
            </div>
          ) : !memoryTools.length ? (
            <p className={styles.alert} role="alert">{t('records.reader.distillMemoryNoTarget')}</p>
          ) : (
            <>
              <div className={styles.grid}>
                <div className={styles.field}>
                  <span>{t('records.reader.distillMemoryCliLabel')}</span>
                  <FilterSelect
                    label={t('records.reader.distillMemoryCliLabel')}
                    value={targetToolId}
                    options={memoryTools.map((tool) => ({ value: tool.id, label: tool.name }))}
                    onChange={(next) => {
                      const adapter = memoryTools.find((item) => item.id === next);
                      const nextScope: 'global' | 'project' = adapter?.management?.memory?.scope.global ? 'global' : 'project';
                      setTargetToolId(next);
                      setMemoryScope(nextScope);
                      setMemoryConflict(null);
                    }}
                  />
                </div>
                <div className={styles.field}>
                  <span>{t('records.reader.distillMemoryScopeLabel')}</span>
                  <FilterSelect
                    label={t('records.reader.distillMemoryScopeLabel')}
                    value={memoryScope}
                    options={[
                      ...(selectedMemoryTool?.management?.memory?.scope.global ? [{ value: 'global', label: t('records.reader.distillMemoryScopeGlobal') }] : []),
                      ...(selectedMemoryTool?.management?.memory?.scope.project ? [{ value: 'project', label: t('records.reader.distillMemoryScopeProject') }] : []),
                    ]}
                    onChange={(next) => { setMemoryScope(next as 'global' | 'project'); setMemoryConflict(null); }}
                  />
                </div>
              </div>
              {memoryScope === 'project' && (
                <label className={styles.field}>
                  <span>{t('records.reader.distillMemoryProjectPath')}</span>
                  <div className={styles.pathRow}>
                    <input
                      type="text"
                      value={memoryProjectPath}
                      onChange={(event) => { setMemoryProjectPath(event.currentTarget.value); setMemoryConflict(null); }}
                    />
                    {nativeAvailable && (
                      <Button
                        size="sm"
                        onClick={() => {
                          void pickFolder({ directory: true, multiple: false }).then((picked) => {
                            if (typeof picked === 'string' && picked) {
                              setMemoryProjectPath(picked);
                              setMemoryConflict(null);
                            }
                          }).catch(() => {});
                        }}
                      >
                        {t('records.reader.distillMemoryPickProject')}
                      </Button>
                    )}
                  </div>
                </label>
              )}
              <label className={styles.field}>
                <span>{t('records.reader.distillMemoryIdLabel')}</span>
                <input
                  type="text"
                  data-distill-memory-id=""
                  value={memoryId}
                  onChange={(event) => { setMemoryId(event.currentTarget.value); setMemoryConflict(null); }}
                />
              </label>
              <label className={styles.field}>
                <span>{t('records.reader.distillMemoryBodyLabel')}</span>
                <textarea
                  className={styles.textarea}
                  data-distill-body=""
                  rows={10}
                  value={body}
                  onChange={(event) => setBody(event.currentTarget.value)}
                />
              </label>
            </>
          )
        )}

        {request.kind === 'skill' && (
          <>
            <div className={styles.grid}>
              <label className={styles.field}>
                <span>{t('records.reader.distillSkillNameLabel')}</span>
                <input
                  type="text"
                  data-distill-skill-name=""
                  value={skillName}
                  onChange={(event) => {
                    const next = event.currentTarget.value;
                    setSkillName(next);
                    setSkillOverwrite(false);
                    setBody((prev) => syncSkillFrontmatterName(prev, next));
                  }}
                />
              </label>
              {skillMatch && (
                <label className={styles.checkboxRow}>
                  <input
                    type="checkbox"
                    checked={skillOverwrite}
                    onChange={(event) => setSkillOverwrite(event.currentTarget.checked)}
                  />
                  <span>{t('records.reader.distillSkillOverwrite')}</span>
                </label>
              )}
            </div>
            <label className={styles.field}>
              <span>{t('records.reader.distillSkillBodyLabel')}</span>
              <textarea
                className={styles.textarea}
                data-distill-body=""
                rows={10}
                value={body}
                onChange={(event) => setBody(event.currentTarget.value)}
              />
            </label>
          </>
        )}

        {error && <p className={styles.alert} role="alert">{error}</p>}
      </div>
    </GuideDialog>
  );
}
