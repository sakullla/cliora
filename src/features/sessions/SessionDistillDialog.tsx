import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { open as pickFolder } from '@tauri-apps/plugin-dialog';
import { FilterSelect } from '../../components/FilterSelect';
import { FlowGap, FlowPanel, type FlowStep } from '../../components/FlowPanel';
import { StatusBanner } from '../../components/StatusBanner';
import { WritePreview } from '../../components/WritePreview';
import type { FocusFallback } from '../../components/useModalSurface';
import { Icon } from '../../components/Icon';
import { Button } from '../../components/ui';
import { formatFailure } from '../../lib/feedback';
import { native, nativeAvailable } from '../../lib/native';
import type { AdapterDescriptor, MemoryTarget } from '../../types/native';
import type { SavedAsset } from '../../lib/savedAsset';
import { displayPath } from '../../lib/paths';
import type { SkillImportPreview, SkillManifest, SkillPackage } from '../../types/resources';
import { SkillManifestView, isSkillManifest } from '../tools/SkillManifestView';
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

type Checked = {
  conflict: MemoryConflict | null; again: boolean; manifest: SkillManifest | null;
  /** The package of the same name that the Skill draft would replace. */
  replaces: SkillImportPreview | null;
};
type Draft = { title: string; tags: string; body: string; memoryId: string; skillName: string };

/**
 * Turns text of a session into a prompt, a memory of a CLI, or a Skill draft in a side panel:
 * saves directly in one step when there is no conflict, and opens a wide diff confirmation view
 * only when overwriting an existing memory/Skill or deleting existing Skill files.
 */
export function SessionDistillDialog({
  request,
  tools,
  onOpenSaved,
  fallbackFocus,
  onClose,
}: {
  request: SessionDistillRequest;
  tools?: AdapterDescriptor[];
  /** Opens the new entry. Without it the result only says where it is. */
  onOpenSaved?: (asset: SavedAsset) => void;
  fallbackFocus?: FocusFallback;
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
  /** The target chosen for the user. Another one is a change worth a question before closing. */
  const [seedTarget, setSeedTarget] = useState<{ toolId: string; scope: 'global' | 'project' } | null>(null);
  const [movedTo, setMovedTo] = useState('');
  /** What the preview found at the destination; null while the draft is being edited. */
  const [checked, setChecked] = useState<Checked | null>(null);
  const [saved, setSaved] = useState<{ asset: SavedAsset; message: string; path: string | null } | null>(null);
  const [seed, setSeed] = useState<Draft | null>(null);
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
    setSeedTarget(null);
    setMovedTo('');
    setMemoryProjectPath(request.projectPath?.trim() ?? '');
    setMemoryId(slugifyAscii(baseTitle, '_', 'session_note'));
    setChecked(null);
    setSaved(null);
    setSkillName(slugSkill);
    setSkillOverwrite(false);
    setExistingSkills([]);
    setSaving(false);
    setError('');
    const nextBody = request.kind === 'prompt' ? safeBody.text : request.kind === 'memory'
      ? buildMemoryDraftText(baseTitle, safeBody.text)
      : buildSkillSkeleton(slugSkill, baseTitle, safeBody.text);
    setBody(nextBody);
    setSeed({ title: baseTitle, tags: request.tags ?? '', body: nextBody, memoryId: slugifyAscii(baseTitle, '_', 'session_note'), skillName: slugSkill });
  }, [request, t]);

  // A catalog refresh or locale change must never reset an edited draft.
  useEffect(() => {
    if (request.kind !== 'memory' || !memoryTools.length || memoryTools.some(item => item.id === targetToolId)) return;
    const selected = memoryTools.find(item => item.id === request.sourceToolId) ?? memoryTools[0];
    const offered = selected.management?.memory?.scope;
    const scope = request.projectPath && offered?.project ? 'project' : offered?.global ? 'global' : 'project';
    setTargetToolId(selected.id);
    setMemoryScope(scope);
    setSeedTarget({ toolId: selected.id, scope });
    // What was read at the former target says nothing about this one.
    setChecked(null);
    setMovedTo(targetToolId ? selected.name : '');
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

  const cleanSkill = skillName.trim();
  const cleanMemoryId = memoryId.trim();
  const cleanProject = memoryProjectPath.trim();
  const memoryTarget: MemoryTarget | null = selectedMemoryTool && (memoryScope === 'global' || cleanProject)
    ? { toolId: selectedMemoryTool.id, scope: memoryScope, projectPath: memoryScope === 'project' ? cleanProject : null } : null;
  const skillBody = request.kind === 'skill' ? syncSkillFrontmatterName(body, cleanSkill) : body;
  // A name that cannot be used says so; an empty one only waits.
  const memoryIdInvalid = !!cleanMemoryId && !validMemorySlug(cleanMemoryId);
  const skillNameInvalid = !!cleanSkill && !validSkillSlug(cleanSkill);
  const complete = !!body.trim() && (request.kind === 'prompt' ? !!title.trim()
    : request.kind === 'memory' ? !!memoryTarget && validMemorySlug(cleanMemoryId)
      : !loadingSkills && validSkillSlug(cleanSkill));
  const dirty = !saved && !!seed && (title !== seed.title || tags !== seed.tags || body !== seed.body && skillBody !== syncSkillFrontmatterName(seed.body, cleanSkill)
    || memoryId !== seed.memoryId || skillName !== seed.skillName
    || !!seedTarget && (targetToolId !== seedTarget.toolId || memoryScope !== seedTarget.scope || memoryScope === 'project' && cleanProject !== (request.projectPath?.trim() ?? '')));
  const targetKey = JSON.stringify(memoryTarget);
  const liveTarget = useRef(targetKey); liveTarget.current = targetKey;

  /** One read or write at a time; an answer only counts while its request is still on screen. */
  async function act(run: (current: () => boolean) => Promise<void>) {
    const current = () => liveRequest.current === request;
    setMovedTo('');
    if (writing.current || !current() || !nativeAvailable || !complete) return;
    writing.current = true;
    setSaving(true);
    setError('');
    try { await run(current); }
    catch (err) { if (current()) setError(formatFailure(err, t('records.page.operationFailed'), '')); }
    finally {
      writing.current = false;
      if (current()) setSaving(false);
    }
  }

  async function readReplaced(): Promise<SkillImportPreview | null> {
    const found = await native.previewSkillDraft(cleanSkill, skillBody);
    if (!found) return null;
    const removes = found.changes.some(file => file.beforeSize !== null && file.afterSize === null);
    return found.existingDigest || removes ? found : null;
  }

  function submit() {
    if (checked?.replaces && !skillOverwrite) return;
    return act(async current => {
      if (request.kind === 'prompt') {
        const cleanTitle = title.trim();
        const document = await native.savePrompt({ targetId: null }, {
          id: null, title: cleanTitle, body: body.trim(),
          tags: tags.split(/[,，、]/).map((item) => item.trim()).filter(Boolean),
          scope: { kind: 'global' }, expectedVersion: null,
        });
        notifyPromptsChanged();
        if (current()) setSaved({ asset: { kind: 'prompt', id: document.id }, message: t('records.reader.distillPromptSaved', { title: cleanTitle }), path: null });
      } else if (request.kind === 'memory') {
        const target = memoryTarget!;
        const approved = checked?.conflict ?? null;
        const result = await writeMemoryDraft(target, cleanMemoryId, body, approved, current);
        if (!result) return;
        if (result.conflict) {
          if (current() && liveTarget.current === targetKey) {
            setChecked({ conflict: result.conflict, again: Boolean(approved), manifest: null, replaces: null });
          }
          return;
        }
        window.dispatchEvent(new CustomEvent('cliora:memories-changed', { detail: { toolId: target.toolId } }));
        const path = result.saved?.path ?? null;
        if (current()) setSaved({
          asset: { kind: 'memory', toolId: target.toolId, scope: target.scope, projectPath: target.projectPath ?? null, id: result.saved?.id ?? cleanMemoryId, path },
          message: t('records.reader.distillMemorySaved', { tool: selectedMemoryTool!.name, id: cleanMemoryId }), path,
        });
      } else {
        if (!checked) {
          const replaces = await readReplaced();
          if (replaces) {
            const manifest = await native.analyzeSkillDocument(cleanSkill, skillBody).catch(() => null);
            if (current()) setChecked({ conflict: null, again: false, manifest: isSkillManifest(manifest) ? manifest : null, replaces });
            return;
          }
        }
        const expectedExisting = checked?.replaces?.existingDigest ?? null;
        const pkg = await native.saveSkillDraft(cleanSkill, skillBody, expectedExisting).catch(async error => {
          // The package of that name may have appeared or changed: compare again and ask for the overwrite anew.
          if (current()) { setSkillOverwrite(false); setRetry(value => value + 1); }
          const replaces = await readReplaced().catch(() => checked?.replaces ?? null);
          if (replaces && current()) {
            const manifest = checked?.manifest ?? await native.analyzeSkillDocument(cleanSkill, skillBody).catch(() => null);
            setChecked({
              conflict: null,
              manifest: isSkillManifest(manifest) ? manifest : checked?.manifest ?? null,
              replaces,
              again: Boolean(checked?.replaces) && replaces.existingDigest !== checked?.replaces?.existingDigest,
            });
          }
          throw error;
        });
        if (current()) setSaved({ asset: { kind: 'skill', id: pkg.id }, message: t('records.reader.distillSkillSaved', { name: cleanSkill }), path: null });
      }
    });
  }

  const conflict = checked?.conflict ?? null;
  const replaces = checked?.replaces ?? null;
  const replacedDocument = replaces?.changes.find(file => file.path === 'SKILL.md');
  /** A document that does not appear among the changes stays as it is; one without a text is not readable here. */
  const replacedText = !replaces ? null : replacedDocument ? replacedDocument.before : skillBody;
  const removedFiles = replaces?.changes.filter(file => file.beforeSize !== null && file.afterSize === null).map(file => file.path) ?? [];
  const step: FlowStep = saved ? 'result' : checked ? 'confirm' : 'source';
  const dialogTitle = request.kind === 'prompt' ? t('records.reader.distillPromptTitle')
    : request.kind === 'skill' ? t('records.reader.distillSkillTitle')
      : conflict && !saved ? t('records.reader.distillMemoryConflictTitle') : t('records.reader.distillMemoryTitle');
  const hint = conflict && !saved ? t('records.reader.distillMemoryConflictHint') : undefined;
  const place = request.kind === 'skill'
    ? t('records.reader.distillPlaceSkill', { name: cleanSkill })
    : [selectedMemoryTool?.name, memoryScope === 'project' ? cleanProject : t('records.reader.distillMemoryScopeGlobal'), cleanMemoryId].filter(Boolean).join(' · ');

  return (
    <FlowPanel
      open
      step={step}
      size={checked && !saved ? 'wide' : 'medium'}
      title={dialogTitle}
      hint={hint}
      busy={saving}
      dirty={dirty}
      fallbackFocus={fallbackFocus}
      onClose={() => { if (!writing.current) onClose(); }}
      footer={close => saved ? <>
        <Button onClick={onClose}>{t('records.reader.distillStay')}</Button>
        <FlowGap />
        {onOpenSaved && <Button variant="primary" data-flow-open="" onClick={() => { onClose(); onOpenSaved(saved.asset); }}>{t(`records.reader.distillOpen.${request.kind}`)}</Button>}
      </> : checked ? <>
        <Button disabled={saving} onClick={() => { setChecked(null); setSkillOverwrite(false); setError(''); }}>{t('records.reader.distillEditAgain')}</Button>
        <FlowGap />
        <Button
          variant="primary"
          loading={saving}
          disabled={!!replaces && !skillOverwrite}
          data-distill-confirm=""
          data-distill-confirm-overwrite={conflict ? '' : undefined}
          onClick={() => void submit()}
        >
          {saving ? t('records.reader.distillSaving') : t(conflict ? 'records.reader.distillMemoryConflictConfirm' : 'records.reader.distillSave')}
        </Button>
      </> : <>
        <Button disabled={saving} onClick={close}>{t('common.dialog.cancel')}</Button>
        <FlowGap />
        <Button
          variant="primary"
          loading={saving}
          disabled={!complete}
          data-distill-save=""
          data-distill-confirm=""
          onClick={() => void submit()}
        >
          {saving ? t('records.reader.distillSaving') : t('records.reader.distillSave')}
        </Button>
      </>}
    >
      <div className={styles.form} data-session-distill-dialog={request.kind} data-distill-dialog={request.kind}>
        {saved ? <>
          <StatusBanner tone="success">{saved.message}</StatusBanner>
          {saved.path && <p className={styles.place}>{displayPath(saved.path)}</p>}
        </> : <>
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
        {checked && <>
          <p className={styles.place}><strong>{t('records.reader.distillPlace')}</strong> {place}</p>
          {conflict?.path && <p className={styles.place}>{displayPath(conflict.path)}</p>}
          {replaces && <>
            <p className={styles.conflictNote} role="status">{t('records.reader.distillSkillConflictNote', { name: replaces.name })}</p>
            {removedFiles.length > 0 && <div className={styles.conflictNote} data-distill-removed="">
              {t('records.reader.distillSkillRemoves', { count: removedFiles.length })}
              <ul className={styles.removed}>{removedFiles.map(path => <li key={path}><code>{path}</code></li>)}</ul>
            </div>}
            <label className={styles.checkboxRow}>
              <input disabled={saving} type="checkbox" checked={skillOverwrite} onChange={(event) => setSkillOverwrite(event.currentTarget.checked)} />
              <span>{t('records.reader.distillSkillOverwrite')}</span>
            </label>
          </>}
          {checked.manifest && <SkillManifestView manifest={checked.manifest} directory={cleanSkill} />}
          <WritePreview
            title={request.kind === 'skill' ? 'SKILL.md' : cleanMemoryId}
            current={replaces ? replacedText : conflict?.currentContent ?? null}
            next={request.kind === 'skill' ? skillBody : body}
            changedAgain={checked.again}
            note={request.kind === 'skill' && replaces ? t('records.reader.distillSkillUnreadable') : undefined}
          />
        </>}

        {!checked && request.kind === 'prompt' && (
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
                rows={16}
                value={body}
                onChange={(event) => setBody(event.currentTarget.value)}
              />
            </label>
          </>
        )}

        {!checked && request.kind === 'memory' && (
          !memoryTools.length ? (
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
                    onChange={(next) => { setMemoryScope(next as 'global' | 'project'); }}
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
                      onChange={(event) => { setMemoryProjectPath(event.currentTarget.value); }}
                    />
                    {nativeAvailable && (
                      <Button
                        disabled={saving}
                        size="sm"
                        onClick={() => {
                          void pickFolder({ directory: true, multiple: false }).then((picked) => {
                            if (liveRequest.current === request && !writing.current && typeof picked === 'string' && picked) {
                              setMemoryProjectPath(picked);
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
                  aria-invalid={memoryIdInvalid || undefined}
                  onChange={(event) => { setMemoryId(event.currentTarget.value); }}
                />
              </label>
              {memoryIdInvalid && <p className={styles.alert} role="alert" data-distill-name-invalid="">{t('common.memory.idInvalid')}</p>}
              <label className={styles.field}>
                <span>{t('records.reader.distillMemoryBodyLabel')}</span>
                <textarea
                  disabled={saving}
                  className={styles.textarea}
                  data-distill-body=""
                  rows={16}
                  value={body}
                  onChange={(event) => setBody(event.currentTarget.value)}
                />
              </label>
            </>
          )
        )}

        {!checked && request.kind === 'skill' && (
          <>
            <div className={styles.grid}>
              <label className={styles.field}>
                <span>{t('records.reader.distillSkillNameLabel')}</span>
                <input
                  disabled={saving}
                  type="text"
                  data-distill-skill-name=""
                  aria-invalid={skillNameInvalid || undefined}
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
            </div>
            {skillNameInvalid && <p className={styles.alert} role="alert" data-distill-name-invalid="">{t('records.reader.distillSkillNameInvalid')}</p>}
            <label className={styles.field}>
              <span>{t('records.reader.distillSkillBodyLabel')}</span>
              <textarea
                disabled={saving}
                className={styles.textarea}
                data-distill-body=""
                rows={16}
                value={body}
                onChange={(event) => setBody(event.currentTarget.value)}
              />
            </label>
          </>
        )}

        {movedTo && <p className={styles.alert} role="alert" data-distill-moved="">{t('records.reader.distillMemoryMoved', { tool: movedTo })}</p>}
        {error && <p className={styles.alert} role="alert">{error}</p>}
        {error && ((loadingSkills && request.kind === 'skill') || (needsCatalog && !catalog.length)) && (
          <Button size="sm" onClick={() => { setError(''); setRetry(n => n + 1); }}>{t('common.editor.retry')}</Button>
        )}
        </>}
      </div>
    </FlowPanel>
  );
}
