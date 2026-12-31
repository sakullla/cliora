import { useEffect, useMemo, useRef, useState } from 'react';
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
import { contextExcerpt, safeTruncatePreservingSecrets } from '../../lib/contextText';
import { writeMemoryDraft, type MemoryConflict } from '../memory/memoryWrites';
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
  tags?: string;
};

function slugifyAscii(value: string, separator: '-' | '_', fallback: string): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, separator)
    .replace(new RegExp(`^\\${separator}+|\\${separator}+$`, 'g'), '')
    .replace(new RegExp(`\\${separator}{2,}`, 'g'), separator)
    .slice(0, 48)
    .replace(/[-_]+$/, '');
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
  const snippet = contextExcerpt(sourceText.trim(), 4000);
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
    'description: Distilled from session',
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
  request: SessionDistillRequest;
  tools?: AdapterDescriptor[];
  onSaved?: (message: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [catalog, setCatalog] = useState<AdapterDescriptor[]>([]);
  const memoryTools = useMemo(
    () => (tools?.length ? tools : catalog).filter(tool => tool.management?.memory?.operations.includes('create')),
    [tools, catalog],
  );

  const [title, setTitle] = useState('');
  const [tags, setTags] = useState('');
  const [body, setBody] = useState('');
  const [targetToolId, setTargetToolId] = useState('');
  const [memoryScope, setMemoryScope] = useState<'global' | 'project'>('global');
  const [memoryProjectPath, setMemoryProjectPath] = useState('');
  const [memoryId, setMemoryId] = useState('');
  const [memoryConflict, setMemoryConflict] = useState<MemoryConflict | null>(null);
  const [skillName, setSkillName] = useState('');
  const [skillOverwrite, setSkillOverwrite] = useState(false);
  const [existingSkills, setExistingSkills] = useState<SkillPackage[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const [loadingSkills, setLoadingSkills] = useState(request.kind === 'skill');
  const [hiddenSecrets, setHiddenSecrets] = useState(0);
  const [retry, setRetry] = useState(0);
  const liveRequest = useRef<SessionDistillRequest | null>(request);
  const writing = useRef(false);
  const seeded = useRef<SessionDistillRequest | null>(null);
  useEffect(() => {
    liveRequest.current = request;
    return () => { liveRequest.current = null; };
  }, [request]);

  useEffect(() => {
    if (seeded.current === request) return;
    seeded.current = request;
    const safeTitle = maskPlainSecrets(request.title.trim().replace(/[\r\n]+/g, ' '));
    const baseTitle = safeTruncatePreservingSecrets(safeTitle.text, 120) || t('sessions.distillDefaultTitle');
    const safeBody = maskPlainSecrets(request.content.trim());
    const slugSkill = slugifyAscii(baseTitle, '-', 'session-skill');
    setHiddenSecrets(safeTitle.count + safeBody.count);
    setTitle(baseTitle);
    setTags(request.tags ?? '');
    setTargetToolId('');
    setMemoryProjectPath(request.projectPath?.trim() ?? '');
    setMemoryId(slugifyAscii(baseTitle, '_', 'session_note'));
    setMemoryConflict(null);
    setSkillName(slugSkill);
    setSkillOverwrite(false);
    setExistingSkills([]);
    setSaving(false);
    setError('');
    setBody(request.kind === 'prompt' ? safeBody.text : request.kind === 'memory'
      ? buildMemoryDraftText(baseTitle, safeBody.text)
      : buildSkillSkeleton(slugSkill, baseTitle, safeBody.text));
  }, [request, t]);

  // A catalog refresh or locale change must never reset an edited draft.
  useEffect(() => {
    if (request.kind !== 'memory' || !memoryTools.length || memoryTools.some(item => item.id === targetToolId)) return;
    const selected = memoryTools.find(item => item.id === request.sourceToolId) ?? memoryTools[0];
    const scope = selected.management?.memory?.scope;
    setTargetToolId(selected.id);
    setMemoryScope(request.projectPath && scope?.project ? 'project' : scope?.global ? 'global' : 'project');
    setMemoryConflict(null);
  }, [request, memoryTools, targetToolId]);

  const needsCatalog = request.kind === 'memory' && !tools?.length;
  useEffect(() => {
    if (!nativeAvailable) return;
    let active = true;
    function fail(error: unknown) {
      if (active) setError(formatFailure(error, t('records.page.operationFailed'), ''));
    }
    if (needsCatalog) {
      void native.listCliAdapters().then(result => {
        if (!active || !result) return;
        const managed = new Set(result.managedIds);
        setCatalog(result.registered.filter(item => managed.has(item.id)));
      }).catch(fail);
    } else if (request.kind === 'skill') {
      setLoadingSkills(true);
      void native.listSkillPackages().then(list => {
        if (!active) return;
        setExistingSkills(list ?? []);
        setLoadingSkills(false);
      }).catch(fail);
    }
    return () => { active = false; };
  }, [request, needsCatalog, retry, t]);

  const plainSecrets = useMemo(() => maskPlainSecrets([title, tags, body].join('\n')), [title, tags, body]);
  const selectedMemoryTool = useMemo(
    () => memoryTools.find((item) => item.id === targetToolId) ?? null,
    [memoryTools, targetToolId],
  );
  const skillMatch = useMemo(
    () => existingSkills.find((item) => item.name === skillName.trim()) ?? null,
    [existingSkills, skillName],
  );

  async function handleSubmit(confirmMemoryOverwrite = false) {
    const current = () => liveRequest.current === request;
    if (writing.current || !current() || !nativeAvailable) return;
    writing.current = true;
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
        if (!current()) return;
        onSaved?.(t('records.reader.distillPromptSaved', { title: cleanTitle }));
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
        const result = await writeMemoryDraft(target, cleanId, body, confirmMemoryOverwrite ? memoryConflict : null, current);
        if (!result) return;
        if (result.conflict) {
          if (current()) setMemoryConflict(result.conflict);
          return;
        }
        window.dispatchEvent(new CustomEvent('cliora:memories-changed', { detail: { toolId: selectedMemoryTool.id } }));
        if (!current()) return;
        onSaved?.(t('records.reader.distillMemorySaved', { tool: selectedMemoryTool.name, id: cleanId }));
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
      if (!current()) return;
      onSaved?.(t('records.reader.distillSkillSaved', { name: cleanName }));
      onClose();
    } catch (err) {
      if (current()) setError(formatFailure(err, t('records.page.operationFailed'), ''));
    } finally {
      writing.current = false;
      if (current()) setSaving(false);
    }
  }

  const dialogTitle = request.kind === 'prompt' ? t('records.reader.distillPromptTitle')
    : request.kind === 'skill' ? t('records.reader.distillSkillTitle')
      : memoryConflict ? t('records.reader.distillMemoryConflictTitle') : t('records.reader.distillMemoryTitle');
  const hint = request.kind === 'prompt' ? t('records.reader.distillPromptHint')
    : request.kind === 'skill' ? t('records.reader.distillSkillHint')
      : memoryConflict ? t('records.reader.distillMemoryConflictHint') : t('records.reader.distillMemoryHint');

  return (
    <GuideDialog
      open
      wide
      title={dialogTitle}
      hint={hint}
      closeDisabled={saving}
      onClose={() => { if (!writing.current) onClose(); }}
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
            <Button disabled={saving} onClick={onClose}>{t('common.dialog.cancel')}</Button>
            <Button
              variant="primary"
              loading={saving}
              disabled={
                saving
                || !body.trim()
                || (request.kind === 'prompt' && !title.trim())
                || (request.kind === 'memory' && (!selectedMemoryTool || !validMemorySlug(memoryId.trim()) || (memoryScope === 'project' && !memoryProjectPath.trim())))
                || (request.kind === 'skill' && (loadingSkills || !validSkillSlug(skillName.trim()) || (Boolean(skillMatch) && !skillOverwrite)))
              }
              data-distill-save=""
              data-distill-confirm=""
              onClick={() => void handleSubmit(false)}
            >
              {saving ? t('records.reader.distillSaving') : t('records.reader.distillSave')}
            </Button>
          </>
        )
      }
    >
      <div className={styles.form} data-session-distill-dialog={request.kind} data-distill-dialog={request.kind}>
        {request.fromSelection && <span className={styles.note}>{t('records.reader.distillFromSelection')}</span>}
        {hiddenSecrets > 0 && <div className={styles.warning} role="status" data-distill-masked="">
          <Icon name="lock" size={14} />
          <span>{t('records.reader.distillMasked', { count: hiddenSecrets })}</span>
        </div>}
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
                  disabled={saving}
                  type="text"
                  data-distill-title=""
                  maxLength={160}
                  value={title}
                  onChange={(event) => setTitle(event.currentTarget.value)}
                />
              </label>
              <label className={styles.field}>
                <span>{t('records.reader.distillPromptTagsLabel')}</span>
                <input
                  disabled={saving}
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
                disabled={saving}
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
                    disabled={saving}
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
                    disabled={saving}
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
                      disabled={saving}
                      type="text"
                      value={memoryProjectPath}
                      onChange={(event) => { setMemoryProjectPath(event.currentTarget.value); setMemoryConflict(null); }}
                    />
                    {nativeAvailable && (
                      <Button
                        disabled={saving}
                        size="sm"
                        onClick={() => {
                          void pickFolder({ directory: true, multiple: false }).then((picked) => {
                            if (liveRequest.current === request && !writing.current && typeof picked === 'string' && picked) {
                              setMemoryProjectPath(picked);
                              setMemoryConflict(null);
                            }
                          }).catch(failure => {
                            if (liveRequest.current === request) setError(formatFailure(failure, t('common.memory.pickFailed'), ''));
                          });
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
                  disabled={saving}
                  type="text"
                  data-distill-memory-id=""
                  value={memoryId}
                  onChange={(event) => { setMemoryId(event.currentTarget.value); setMemoryConflict(null); }}
                />
              </label>
              <label className={styles.field}>
                <span>{t('records.reader.distillMemoryBodyLabel')}</span>
                <textarea
                  disabled={saving}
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
                  disabled={saving}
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
              {skillMatch && <p className={styles.conflictNote} role="status">{t('records.reader.distillSkillConflictNote', { name: skillMatch.name })}</p>}
              {skillMatch && (
                <label className={styles.checkboxRow}>
                  <input
                    disabled={saving}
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
                disabled={saving}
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
        {error && ((loadingSkills && request.kind === 'skill') || (needsCatalog && !catalog.length)) && (
          <Button size="sm" onClick={() => { setError(''); setRetry(n => n + 1); }}>{t('common.editor.retry')}</Button>
        )}
      </div>
    </GuideDialog>
  );
}
