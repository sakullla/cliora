import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { FilterSelect, type FilterSelectOption } from '../../components/FilterSelect';
import { ToolIcon } from '../../components/ToolIcon';
import { Button, Segmented } from '../../components/ui';
import { hasAcpChat, type AdapterDescriptor } from '../../types/native';
import type {
  CreateTeamMemberInput, MemberLaunchMode, TeamMemberRecord, TeamTaskRow, UpdateTeamMemberInput,
} from '../../types/team';
import {
  acpConfigCatalogVersion, readAcpConfigCatalog, subscribeAcpConfigCatalog,
} from '../sessions/acp/acpConfigCatalog';
import {
  inferRolePresetId, isTeamTool, memberStart, memberSupportsModelOverride, TEAM_ROLES, utf8ByteLength,
  type TeamRoleId,
} from './teamModel';
import styles from './TeamWorkspace.module.css';

type PermissionProfile = 'workspace_safe' | 'manual' | 'auto_yolo';
const PERMISSION_PROFILES: readonly PermissionProfile[] = ['workspace_safe', 'manual', 'auto_yolo'];

type Props = {
  /** Null when adding a new member; existing record when editing. */
  member: TeamMemberRecord | null;
  members: readonly TeamMemberRecord[];
  tasks: readonly TeamTaskRow[];
  tools: readonly AdapterDescriptor[];
  busy: boolean;
  saving: boolean;
  onCancel: () => void;
  onAdd: (input: CreateTeamMemberInput, startImmediately: boolean) => void;
  onUpdate: (memberId: string, patch: UpdateTeamMemberInput, restartMember: boolean) => void;
  onRemove?: (member: TeamMemberRecord) => void;
};

/**
 * Runtime member composer/editor rendered inside the right-hand inspector drawer (R5).
 * Supports adding new members, editing role/model/permissions/worktree mode (with optional
 * save-and-restart for live sessions), and safely removing idle non-lead members.
 */
export function TeamMemberEditor({
  member,
  tasks,
  tools,
  busy,
  saving,
  onCancel,
  onAdd,
  onUpdate,
  onRemove,
}: Props) {
  const { t } = useTranslation();
  const isAdd = member === null;
  const launchableTools = useMemo(() => tools.filter(isTeamTool), [tools]);
  const defaultTool = useMemo(
    () => launchableTools.find(hasAcpChat) ?? launchableTools[0] ?? tools[0] ?? null,
    [launchableTools, tools],
  );

  const [name, setName] = useState(() => member?.name ?? '');
  const [role, setRole] = useState(() => member?.role ?? t('sessions.teamRole_worker'));
  const [rolePrompt, setRolePrompt] = useState(() => member?.rolePrompt ?? t('sessions.teamRolePrompt_worker'));
  const [toolId, setToolId] = useState(() => member?.toolId ?? defaultTool?.id ?? '');
  const [launchMode, setLaunchMode] = useState<MemberLaunchMode>(() =>
    member?.launchMode ?? (defaultTool ? memberStart(defaultTool).launchMode : 'acp'),
  );
  const [model, setModel] = useState(() => member?.model ?? '');
  const [permissionProfile, setPermissionProfile] = useState<string>(() =>
    member?.permissionProfile ?? (defaultTool ? memberStart(defaultTool).permissionProfile : 'workspace_safe'),
  );
  const [sharedDirectory, setSharedDirectory] = useState(() => member?.sharedDirectory ?? false);

  const nameRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    nameRef.current?.focus({ preventScroll: true });
  }, []);

  const catalogVersion = useSyncExternalStore(subscribeAcpConfigCatalog, acpConfigCatalogVersion);
  const selectedTool = useMemo(() => tools.find((item) => item.id === toolId) ?? null, [tools, toolId]);
  const supportsAcp = hasAcpChat(selectedTool);
  const modelSupport = useMemo(
    () => memberSupportsModelOverride(selectedTool, launchMode),
    [selectedTool, launchMode],
  );

  const modelOptions = useMemo<FilterSelectOption[]>(() => {
    void catalogVersion;
    const autoCatalog = readAcpConfigCatalog(toolId, 'auto');
    const v1Catalog = readAcpConfigCatalog(toolId, 'v1');
    const choices = (autoCatalog?.selectors.find((s) => s.selector === 'model')?.options
      ?? v1Catalog?.selectors.find((s) => s.selector === 'model')?.options
      ?? []);
    const options: FilterSelectOption[] = [
      { value: '', label: t('sessions.teamMemberModelPlaceholder') },
      ...choices.map((choice) => ({ value: choice.value, label: choice.name, detail: choice.name !== choice.value ? choice.value : undefined })),
    ];
    if (model.trim() && !options.some((item) => item.value === model.trim())) {
      options.push({ value: model.trim(), label: model.trim() });
    }
    return options;
  }, [toolId, catalogVersion, model, t]);

  const rolePreset = inferRolePresetId(role);
  function applyRolePreset(preset: TeamRoleId) {
    const nextName = t(`sessions.teamRole_${preset}`);
    const nextPrompt = t(`sessions.teamRolePrompt_${preset}`);
    setRole(nextName);
    setRolePrompt(nextPrompt);
    if (isAdd && (!name.trim() || TEAM_ROLES.some((r) => t(`sessions.teamRole_${r}`) === name.trim()))) {
      setName(nextName);
    }
  }

  function selectTool(nextToolId: string) {
    setToolId(nextToolId);
    const nextTool = tools.find((item) => item.id === nextToolId);
    if (!hasAcpChat(nextTool)) {
      setLaunchMode('terminal');
      setPermissionProfile('manual');
    } else if (isAdd) {
      setLaunchMode('acp');
      setPermissionProfile('workspace_safe');
    }
  }

  const trimmedName = name.trim();
  const trimmedRole = role.trim();
  const trimmedPrompt = rolePrompt.trim();
  const trimmedModel = modelSupport.supported ? model.trim() : '';

  const validationError = !trimmedName
    ? t('sessions.teamIssue_missing_member_name')
    : !toolId.trim()
      ? t('sessions.teamIssue_missing_member_tool')
      : utf8ByteLength(trimmedName) > 120 || utf8ByteLength(trimmedRole) > 64 || utf8ByteLength(trimmedPrompt) > 4096
        ? t('sessions.teamIssue_member_size')
        : '';

  const launchConfigChanged = !isAdd && (
    (trimmedModel || null) !== (member.model?.trim() || null)
    || permissionProfile !== member.permissionProfile
    || sharedDirectory !== member.sharedDirectory
  );
  const runningMemberNeedsRestart = !isAdd && !!member.sessionId && launchConfigChanged;

  const hasActiveTask = !isAdd && tasks.some(
    (task) =>
      (task.status === 'in_progress' || task.status === 'verifying')
      && (task.claimedByMemberId === member.id || task.assignedMemberId === member.id),
  );
  const isActiveReviewer = !isAdd && tasks.some(
    (task) =>
      task.status !== 'completed'
      && task.status !== 'failed'
      && task.status !== 'cancelled'
      && task.reviewerMemberId === member.id,
  );
  const canRemove = !isAdd && !!onRemove && !member.isLead && !member.sessionId && !hasActiveTask && !isActiveReviewer;
  const removeDisabledReason = isAdd
    ? ''
    : member.isLead
      ? t('sessions.teamMemberCannotRemoveLead')
      : member.sessionId
        ? t('sessions.teamMemberCannotRemoveRunning')
        : hasActiveTask
          ? t('sessions.teamMemberCannotRemoveBusy')
          : isActiveReviewer
            ? t('sessions.teamMemberCannotRemoveReviewer')
            : '';

  function submitAdd(startImmediately: boolean) {
    if (validationError) return;
    onAdd({
      name: trimmedName,
      role: trimmedRole,
      rolePrompt: trimmedPrompt,
      isLead: false,
      toolId,
      launchMode,
      model: trimmedModel || null,
      permissionProfile,
      sharedDirectory,
    }, startImmediately);
  }

  function submitUpdate(restartMember: boolean) {
    if (!member || validationError) return;
    onUpdate(member.id, {
      name: trimmedName,
      role: trimmedRole,
      rolePrompt: trimmedPrompt,
      model: trimmedModel || null,
      permissionProfile,
      sharedDirectory,
    }, restartMember);
  }

  const toolOptions: FilterSelectOption[] = launchableTools.map((tool) => ({
    value: tool.id,
    label: tool.name,
    icon: <ToolIcon toolId={tool.id} size={14} />,
  }));

  return (
    <div className={styles.inlineForm} data-team-member-editor={isAdd ? 'new' : member.id} inert={busy}>
      <label className={styles.formField}>
        <span>{t('sessions.teamMemberName')}</span>
        <input
          ref={nameRef}
          type="text"
          value={name}
          data-team-member-editor-name=""
          placeholder={t('sessions.teamMemberName')}
          onChange={(event) => setName(event.currentTarget.value)}
        />
      </label>

      <div className={styles.formField}>
        <span>{t('sessions.teamMemberRole')}</span>
        <div className={styles.roleChips} role="group" aria-label={t('sessions.teamMemberRole')}>
          {TEAM_ROLES.map((preset) => (
            <button
              key={preset}
              type="button"
              className={styles.roleChip}
              data-active={rolePreset === preset || undefined}
              onClick={() => applyRolePreset(preset)}
            >
              {t(`sessions.teamRole_${preset}`)}
            </button>
          ))}
        </div>
        <input
          type="text"
          value={role}
          data-team-member-editor-role=""
          placeholder={t('sessions.teamMemberRoleName')}
          onChange={(event) => setRole(event.currentTarget.value)}
        />
      </div>

      <label className={styles.formField}>
        <span>{t('sessions.teamMemberRolePrompt')}</span>
        <textarea
          rows={3}
          value={rolePrompt}
          data-team-member-editor-prompt=""
          placeholder={t('sessions.teamMemberRolePrompt')}
          onChange={(event) => setRolePrompt(event.currentTarget.value)}
        />
      </label>

      <div className={styles.editorGrid}>
        <div className={styles.formField}>
          <span>{t('sessions.teamMemberCli')}</span>
          {isAdd ? (
            <FilterSelect
              className={styles.fieldSelect}
              label={t('sessions.teamMemberCli')}
              value={toolId}
              options={toolOptions}
              onChange={selectTool}
            />
          ) : (
            <div className={styles.readOnlyField}>
              <ToolIcon toolId={toolId} size={15} />
              <span>{selectedTool?.name ?? toolId}</span>
            </div>
          )}
        </div>

        <div className={styles.formField}>
          <span>{t('sessions.teamMemberMode')}</span>
          {isAdd && supportsAcp ? (
            <Segmented<MemberLaunchMode>
              size="sm"
              label={t('sessions.teamMemberMode')}
              value={launchMode}
              onChange={(mode) => {
                setLaunchMode(mode);
                if (mode === 'terminal' && permissionProfile === 'workspace_safe') {
                  setPermissionProfile('manual');
                }
              }}
              options={[
                { value: 'acp', label: t('sessions.acpModeChat') },
                { value: 'terminal', label: t('sessions.acpModeTerminal') },
              ]}
            />
          ) : (
            <div className={styles.readOnlyField}>
              <span>{t(launchMode === 'acp' ? 'sessions.acpModeChat' : 'sessions.acpModeTerminal')}</span>
            </div>
          )}
        </div>
      </div>

      <div className={styles.editorGrid}>
        <div className={styles.formField}>
          <span>{t('sessions.teamMemberModel')}</span>
          <FilterSelect
            className={styles.fieldSelect}
            label={t('sessions.teamMemberModel')}
            value={modelSupport.supported ? model : ''}
            disabled={!modelSupport.supported}
            placeholder={t('sessions.teamMemberModelPlaceholder')}
            options={modelOptions}
            creatable={modelSupport.supported}
            createLabel={(typed) => t('sessions.teamMemberModelUseCustom', { model: typed })}
            triggerData={{ 'data-team-member-editor-model': '' }}
            onChange={setModel}
          />
          {!modelSupport.supported && (
            <span className={styles.quiet} data-team-model-unsupported="">
              {t('sessions.teamMemberModelTerminalUnsupported')}
            </span>
          )}
        </div>

        <div className={styles.formField}>
          <span>{t('sessions.acpPermissionProfileLabel')}</span>
          <FilterSelect
            className={styles.fieldSelect}
            label={t('sessions.acpPermissionProfileLabel')}
            value={permissionProfile}
            options={PERMISSION_PROFILES.map((profile) => ({
              value: profile,
              label: t(`sessions.acpPermissionProfile_${profile}`, { defaultValue: profile }),
            }))}
            onChange={setPermissionProfile}
          />
        </div>
      </div>

      {permissionProfile === 'auto_yolo' && (
        <p className={styles.warnBanner}>{t('sessions.teamYoloWarning')}</p>
      )}

      <div className={styles.formField}>
        <span>{t('sessions.teamMemberDirectoryMode')}</span>
        <Segmented<'worktree' | 'shared'>
          size="sm"
          label={t('sessions.teamMemberDirectoryMode')}
          value={sharedDirectory ? 'shared' : 'worktree'}
          onChange={(mode) => setSharedDirectory(mode === 'shared')}
          options={[
            { value: 'worktree', label: t('sessions.teamOwnWorktree') },
            { value: 'shared', label: t('sessions.teamSharedDirectory') },
          ]}
        />
        <span className={styles.quiet}>
          {t(sharedDirectory ? 'sessions.teamMemberSharedDirHint' : 'sessions.teamMemberOwnWorktreeHint')}
        </span>
      </div>

      {runningMemberNeedsRestart && (
        <p className={styles.warnBanner} data-team-member-restart-notice="">
          {t('sessions.teamMemberRestartNotice')}
        </p>
      )}

      {validationError && (
        <p className={styles.error} role="alert">{validationError}</p>
      )}

      {!isAdd && onRemove && !canRemove && removeDisabledReason && (
        <p className={styles.quiet} data-team-member-remove-reason="">{removeDisabledReason}</p>
      )}

      <div className={styles.inlineFormActions}>
        {!isAdd && onRemove && (
          <Button
            size="sm"
            variant="ghost"
            className={styles.dangerGhost}
            disabled={busy || !canRemove}
            title={removeDisabledReason || undefined}
            data-team-remove-member={member.id}
            onClick={() => onRemove(member)}
          >
            {t('sessions.teamRemoveMember')}
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={onCancel}>{t('common.dialog.cancel')}</Button>
        {isAdd ? (
          <>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy || !!validationError}
              loading={saving}
              data-team-member-save=""
              onClick={() => submitAdd(false)}
            >
              {t('sessions.teamAddMember')}
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={busy || !!validationError}
              loading={saving}
              data-team-member-save-start=""
              onClick={() => submitAdd(true)}
            >
              {t('sessions.teamAddAndStartMember')}
            </Button>
          </>
        ) : runningMemberNeedsRestart ? (
          <>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy || !!validationError}
              loading={saving}
              data-team-member-save=""
              onClick={() => submitUpdate(false)}
            >
              {t('sessions.teamMemberSaveOnly')}
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={busy || !!validationError}
              loading={saving}
              data-team-member-save-restart=""
              onClick={() => submitUpdate(true)}
            >
              {t('sessions.teamMemberSaveAndRestart')}
            </Button>
          </>
        ) : (
          <Button
            size="sm"
            variant="primary"
            disabled={busy || !!validationError}
            loading={saving}
            data-team-member-save=""
            onClick={() => submitUpdate(false)}
          >
            {t('sessions.teamMemberSaveOnly')}
          </Button>
        )}
      </div>
    </div>
  );
}
