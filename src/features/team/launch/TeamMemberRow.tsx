import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { FilterSelect } from '../../../components/FilterSelect';
import { Icon } from '../../../components/Icon';
import { ToolIcon } from '../../../components/ToolIcon';
import { Button, Segmented } from '../../../components/ui';
import { launchYoloSupport, type AdapterDescriptor } from '../../../types/native';
import type { CreateTeamMemberInput, MemberLaunchMode } from '../../../types/team';
import { inferRolePresetId, memberStart, TEAM_ROLES, type RoleText, type TeamRoleId } from '../teamModel';
import { leavesFilesAlone } from './launchDraft';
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
  const tool = tools.find((item) => item.id === member.toolId) ?? null;
  const mode = member.launchMode ?? 'terminal';
  const preset = inferRolePresetId(member.role);
  const yolo = launchYoloSupport(tool, mode).available;
  const displayName = member.name.trim() || t('sessions.teamMemberUnnamed');
  const roleLabel = member.role?.trim() ?? '';
  const showRole = !!roleLabel && roleLabel !== member.name.trim();
  const cliName = tool?.name ?? member.toolId;
  const summaryMeta = [
    tool && missing.has(tool.id) ? `${cliName} (${t('sessions.teamToolMissingShort')})` : cliName,
    mode === 'acp' && member.model?.trim() ? member.model.trim() : null,
    t(mode === 'acp' ? 'sessions.acpModeChat' : 'sessions.acpModeTerminal'),
    !member.sharedDirectory ? t('sessions.teamOwnWorktree') : null,
  ].filter(Boolean).join(' · ');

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
          <input type="text" className={styles.memberName} value={member.name} aria-label={t('sessions.teamMemberName')} placeholder={t('sessions.teamMemberName')}
            onChange={(event) => onChange({ name: event.currentTarget.value })} />
        </label>
        <div className={styles.field}>
          <span>{t('sessions.teamMemberRole')}</span>
          <FilterSelect className={styles.cell} label={t('sessions.teamMemberRole')} value={preset}
            options={[
              ...TEAM_ROLES.map((role) => ({ value: role as string, label: roleText(role).name })),
              { value: 'custom', label: (preset === 'custom' && member.role?.trim()) || t('sessions.teamRolePreset_custom') },
            ]}
            onChange={(next) => {
              if (next !== 'custom') {
                const { name, prompt } = roleText(next as TeamRoleId);
                onChange({ role: name, rolePrompt: prompt });
              } else {
                onChange({ role: '' });
              }
            }} />
        </div>
        <div className={styles.field}>
          <span>{t('sessions.teamMemberCli')}</span>
          <FilterSelect className={styles.cell} label={t('sessions.teamMemberCli')} value={member.toolId}
            options={tools.map((item) => ({ value: item.id, label: item.name, note: missing.has(item.id) ? t('sessions.teamToolMissingShort') : undefined, icon: <ToolIcon toolId={item.id} size={14} /> }))}
            onChange={(toolId) => {
              if (toolId === member.toolId) return;
              const start = memberStart(tools.find((item) => item.id === toolId));
              // Another CLI never gets more than the member had.
              onChange({ toolId, model: '', ...start, ...(member.permissionProfile === 'manual' ? { permissionProfile: 'manual' } : {}) });
            }} />
        </div>
        <label className={styles.field}>
          <span>{t('sessions.teamMemberModel')}</span>
          <input type="text" className={styles.memberModel} disabled={mode !== 'acp'} data-team-member-model={index} value={member.model ?? ''}
            aria-label={t('sessions.teamMemberModel')} placeholder={t('sessions.teamMemberModelPlaceholder')}
            onChange={(event) => onChange({ model: event.currentTarget.value })} />
        </label>
      </div>
      <div className={styles.memberControls}>
        <label className={styles.inlineCheck}>
          <input type="radio" name="team-lead-radio" checked={Boolean(member.isLead)} onChange={() => onChange({ isLead: true })} />
          <span>{t('sessions.teamLeadBadge')}</span>
        </label>
        <label className={styles.inlineCheck}>
          <input type="checkbox" data-team-member-worktree={index} checked={!member.sharedDirectory} onChange={(event) => onChange({ sharedDirectory: !event.currentTarget.checked })} />
          <span>{t('sessions.teamOwnWorktree')}</span>
        </label>
        <Segmented<MemberLaunchMode> size="sm" label={t('sessions.teamMemberMode')} value={mode}
          onChange={(launchMode) => onChange({ launchMode, permissionProfile: 'manual', model: '' })}
          options={[
            { value: 'acp', label: t('sessions.acpModeChat'), disabled: tool?.acp?.state !== 'supported' },
            { value: 'terminal', label: t('sessions.acpModeTerminal') },
          ]} />
        <FilterSelect className={styles.select} label={t('sessions.acpPermissionProfileLabel')} value={member.permissionProfile ?? 'manual'}
          options={[
            { value: 'manual', label: t('sessions.acpPermissionProfile_manual') },
            ...(mode === 'acp' ? [{ value: 'workspace_safe', label: t('sessions.acpPermissionProfile_workspace_safe') }] : []),
            ...(yolo ? [{ value: 'auto_yolo', label: t('sessions.acpPermissionProfile_auto_yolo') }] : []),
          ]}
          onChange={(permissionProfile) => onChange({ permissionProfile })} />
      </div>
      <label className={styles.field}>
        <span>{t('sessions.teamMemberRoleName')}</span>
        <input type="text" data-team-member-role={index} value={member.role ?? ''} onChange={(event) => onChange({ role: event.currentTarget.value })} />
      </label>
      <label className={styles.field}>
        <span>{t('sessions.teamMemberRolePrompt')}</span>
        <textarea rows={3} className={styles.textarea} data-team-member-role-prompt={index} value={member.rolePrompt ?? ''}
          onChange={(event) => onChange({ rolePrompt: event.currentTarget.value })} />
      </label>
      {leavesFilesAlone(member) && <p className={styles.mutedHint} data-team-member-duty="">{t('sessions.teamMemberDutyNote')}</p>}
      {removable && <Button size="sm" variant="ghost" className={styles.remove} data-team-remove-member={index} onClick={onRemove}>{t('sessions.teamRemoveMember')}</Button>}
    </div>}
    {tool && missing.has(tool.id) && <p role="alert" className={styles.error} data-team-member-missing={index}>{t('sessions.teamToolMissing', { tool: tool.name })}</p>}
    {tooLong && <p role="alert" className={styles.error}>{t('sessions.teamIssue_member_size')}</p>}
  </li>;
}
