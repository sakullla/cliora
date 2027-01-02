import { useId, useMemo, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { FilterSelect, type FilterSelectOption } from '../../../components/FilterSelect';
import { Icon } from '../../../components/Icon';
import { ToolIcon } from '../../../components/ToolIcon';
import { Button, Segmented } from '../../../components/ui';
import { hasAcpChat, launchYoloSupport, type AdapterDescriptor } from '../../../types/native';
import type { CreateTeamMemberInput, MemberLaunchMode } from '../../../types/team';
import {
  acpConfigCatalogVersion, readAcpConfigCatalog, subscribeAcpConfigCatalog,
} from '../../sessions/acp/acpConfigCatalog';
import {
  inferRolePresetId, memberStart, memberSupportsModelOverride, TEAM_ROLES, type RoleText, type TeamRoleId,
} from '../teamModel';
import styles from '../TeamLaunchDialog.module.css';

/** Borderless summary row by default; clicking expands all member settings in place. */
export function TeamMemberRow({ member, index, tools, missing, open, removable, tooLong, roleText, onToggle, onChange, onRemove }: {
  member: CreateTeamMemberInput;
  index: number;
  tools: readonly AdapterDescriptor[];
  /** Enabled, but not found on this computer. */
  missing: ReadonlySet<string>;
  open: boolean;
  removable: boolean;
  tooLong: boolean;
  roleText: RoleText;
  onToggle: () => void;
  onChange: (patch: Partial<CreateTeamMemberInput>) => void;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
  const moreId = useId();
  const catalogVersion = useSyncExternalStore(subscribeAcpConfigCatalog, acpConfigCatalogVersion);
  const tool = tools.find((item) => item.id === member.toolId) ?? null;
  const mode = member.launchMode ?? 'terminal';
  const preset = inferRolePresetId(member.role);
  const yolo = launchYoloSupport(tool, mode).available;
  const modelSupport = useMemo(() => memberSupportsModelOverride(tool, mode), [tool, mode]);
  const displayName = member.name.trim() || t('sessions.teamMemberUnnamed');
  const roleLabel = member.role?.trim() ?? '';
  const showRole = !!roleLabel && roleLabel !== member.name.trim();
  const cliName = tool?.name ?? member.toolId;
  const summaryMeta = [
    tool && missing.has(tool.id) ? `${cliName} (${t('sessions.teamToolMissingShort')})` : cliName,
    modelSupport.supported && member.model?.trim() ? member.model.trim() : null,
    t(mode === 'acp' ? 'sessions.acpModeChat' : 'sessions.acpModeTerminal'),
    !member.sharedDirectory ? t('sessions.teamOwnWorktree') : null,
  ].filter(Boolean).join(' · ');

  const modelOptions = useMemo<FilterSelectOption[]>(() => {
    void catalogVersion;
    const autoCatalog = readAcpConfigCatalog(member.toolId, 'auto');
    const v1Catalog = readAcpConfigCatalog(member.toolId, 'v1');
    const choices = autoCatalog?.selectors.find((s) => s.selector === 'model')?.options
      ?? v1Catalog?.selectors.find((s) => s.selector === 'model')?.options
      ?? [];
    const options: FilterSelectOption[] = [
      { value: '', label: t('sessions.teamMemberModelPlaceholder') },
      ...choices.map((choice) => ({
        value: choice.value,
        label: choice.name,
        detail: choice.name !== choice.value ? choice.value : undefined,
      })),
    ];
    const current = member.model?.trim() ?? '';
    if (current && !options.some((item) => item.value === current)) {
      options.push({ value: current, label: current });
    }
    return options;
  }, [member.toolId, member.model, catalogVersion, t]);

  const roleOptions = useMemo<FilterSelectOption[]>(() => {
    const base: FilterSelectOption[] = TEAM_ROLES.map((roleId) => ({
      value: roleId,
      label: roleText(roleId).name,
    }));
    const customLabel = member.role?.trim() ?? '';
    if (preset === 'custom' && customLabel) {
      base.push({ value: `custom:${customLabel}`, label: customLabel });
    }
    return base;
  }, [member.role, preset, roleText]);

  const selectedRoleValue = preset !== 'custom'
    ? preset
    : member.role?.trim()
      ? `custom:${member.role.trim()}`
      : '';

  return <li className={styles.member} data-team-member-draft={index} data-open={open || undefined}>
    <button
      type="button"
      className={styles.memberSummary}
      data-team-member-more={index}
      aria-expanded={open}
      aria-controls={open ? moreId : undefined}
      title={t('sessions.teamMemberSettings', { name: displayName })}
      onClick={onToggle}
    >
      <span className={styles.lead}>
        {member.isLead && <span role="img" aria-label={t('sessions.teamLeadBadge')} title={t('sessions.teamLeadBadge')} data-team-lead=""><Icon name="star" size={13} /></span>}
      </span>
      <span className={styles.memberIcon} aria-hidden="true"><ToolIcon toolId={member.toolId} size={16} /></span>
      <span className={styles.memberIdentity}>
        <strong className={styles.memberSummaryName}>{displayName}</strong>
        {showRole && <span className={styles.memberSummaryRole}>{roleLabel}</span>}
      </span>
      <span className={styles.memberSummaryMeta}>{summaryMeta}</span>
      <span className={styles.memberChevron} aria-hidden="true"><Icon name={open ? 'chevronUp' : 'chevronDown'} size={14} /></span>
    </button>
    {open && <div className={styles.memberMore} id={moreId}>
      <div className={styles.memberEditGrid}>
        <label className={styles.field}>
          <span>{t('sessions.teamMemberName')}</span>
          <input
            type="text"
            className={styles.memberName}
            value={member.name}
            aria-label={t('sessions.teamMemberName')}
            placeholder={t('sessions.teamMemberName')}
            onChange={(event) => onChange({ name: event.currentTarget.value })}
          />
        </label>
        <div className={styles.field}>
          <span>{t('sessions.teamMemberRole')}</span>
          <FilterSelect
            className={styles.cell}
            label={t('sessions.teamMemberRole')}
            value={selectedRoleValue}
            placeholder={t('sessions.teamRolePreset_custom')}
            options={roleOptions}
            creatable
            createLabel={(typed) => t('sessions.teamMemberRoleUseCustom', { role: typed })}
            triggerData={{ 'data-team-member-role': String(index) }}
            onChange={(next) => {
              if (TEAM_ROLES.includes(next as TeamRoleId)) {
                const roleId = next as TeamRoleId;
                const { name, prompt } = roleText(roleId);
                const matchesDefault = !member.name.trim() || TEAM_ROLES.some((r) => roleText(r).name === member.name.trim());
                const writes = roleId === 'worker' || roleId === 'frontend' || roleId === 'backend';
                onChange({
                  role: name,
                  rolePrompt: prompt,
                  ...(matchesDefault ? { name } : {}),
                  sharedDirectory: !writes,
                });
              } else if (next.startsWith('custom:')) {
                onChange({ role: next.slice('custom:'.length) });
              } else {
                onChange({ role: next.trim() });
              }
            }}
          />
        </div>
        <div className={styles.field}>
          <span>{t('sessions.teamMemberCli')}</span>
          <FilterSelect
            className={styles.cell}
            label={t('sessions.teamMemberCli')}
            value={member.toolId}
            options={tools.map((item) => ({
              value: item.id,
              label: item.name,
              note: missing.has(item.id) ? t('sessions.teamToolMissingShort') : undefined,
              icon: <ToolIcon toolId={item.id} size={14} />,
            }))}
            onChange={(toolId) => {
              if (toolId === member.toolId) return;
              const start = memberStart(tools.find((item) => item.id === toolId));
              // Another CLI never gets more than the member had.
              onChange({ toolId, model: '', ...start, ...(member.permissionProfile === 'manual' ? { permissionProfile: 'manual' } : {}) });
            }}
          />
        </div>
        <div className={styles.field}>
          <span>{t('sessions.teamMemberModel')}</span>
          <FilterSelect
            className={styles.cell}
            label={t('sessions.teamMemberModel')}
            value={modelSupport.supported ? (member.model ?? '') : ''}
            disabled={!modelSupport.supported}
            placeholder={t('sessions.teamMemberModelPlaceholder')}
            options={modelOptions}
            creatable={modelSupport.supported}
            createLabel={(typed) => t('sessions.teamMemberModelUseCustom', { model: typed })}
            triggerData={{ 'data-team-member-model': String(index) }}
            onChange={(model) => onChange({ model })}
          />
          {!modelSupport.supported && (
            <span className={styles.mutedHint} data-team-model-unsupported="">
              {t('sessions.teamMemberModelTerminalUnsupported')}
            </span>
          )}
        </div>
      </div>
      <div className={styles.memberControls}>
        <Segmented<MemberLaunchMode>
          size="sm"
          label={t('sessions.teamMemberMode')}
          value={mode}
          onChange={(launchMode) => {
            const nextSupport = memberSupportsModelOverride(tool, launchMode);
            onChange({
              launchMode,
              permissionProfile: launchMode === 'acp' ? 'workspace_safe' : 'manual',
              ...(nextSupport.supported ? {} : { model: '' }),
            });
          }}
          options={[
            { value: 'acp', label: t('sessions.acpModeChat'), disabled: !hasAcpChat(tool) },
            { value: 'terminal', label: t('sessions.acpModeTerminal') },
          ]}
        />
        <FilterSelect
          className={styles.select}
          label={t('sessions.acpPermissionProfileLabel')}
          value={member.permissionProfile ?? 'manual'}
          options={[
            { value: 'manual', label: t('sessions.acpPermissionProfile_manual') },
            ...(mode === 'acp' ? [{ value: 'workspace_safe', label: t('sessions.acpPermissionProfile_workspace_safe') }] : []),
            ...(yolo ? [{ value: 'auto_yolo', label: t('sessions.acpPermissionProfile_auto_yolo') }] : []),
          ]}
          onChange={(permissionProfile) => onChange({ permissionProfile })}
        />
        <Segmented<'worktree' | 'shared'>
          size="sm"
          label={t('sessions.teamMemberDirectoryMode')}
          value={member.sharedDirectory ? 'shared' : 'worktree'}
          onChange={(dirMode) => onChange({ sharedDirectory: dirMode === 'shared' })}
          options={[
            { value: 'worktree', label: t('sessions.teamOwnWorktree') },
            { value: 'shared', label: t('sessions.teamSharedDirectory') },
          ]}
        />
        {!member.isLead ? (
          <Button
            size="sm"
            variant="ghost"
            icon={<Icon name="star" size={12} />}
            data-team-set-lead={index}
            onClick={() => onChange({ isLead: true })}
          >
            {t('sessions.teamSetAsLead')}
          </Button>
        ) : (
          <span className={styles.leadPill}>
            <Icon name="star" size={12} />
            <span>{t('sessions.teamLeadBadge')}</span>
          </span>
        )}
      </div>
      <label className={styles.field}>
        <span>{t('sessions.teamMemberRolePrompt')}</span>
        <textarea
          rows={3}
          className={styles.textarea}
          data-team-member-role-prompt={index}
          value={member.rolePrompt ?? ''}
          onChange={(event) => onChange({ rolePrompt: event.currentTarget.value })}
        />
      </label>
      {removable && <Button size="sm" variant="ghost" className={styles.remove} data-team-remove-member={index} onClick={onRemove}>{t('sessions.teamRemoveMember')}</Button>}
    </div>}
    {tool && missing.has(tool.id) && <p role="alert" className={styles.error} data-team-member-missing={index}>{t('sessions.teamToolMissing', { tool: tool.name })}</p>}
    {tooLong && <p role="alert" className={styles.error}>{t('sessions.teamIssue_member_size')}</p>}
  </li>;
}
