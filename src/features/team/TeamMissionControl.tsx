import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FilterSelect } from '../../components/FilterSelect';
import { GuideDialog } from '../../components/GuideDialog';
import { Icon } from '../../components/Icon';
import { ToolIcon } from '../../components/ToolIcon';
import { Badge, Button, Segmented } from '../../components/ui';
import { confirmAction } from '../../lib/confirm';
import { formatFailure } from '../../lib/feedback';
import { agentTeam } from '../../lib/native';
import type { AdapterDescriptor } from '../../types/native';
import type {
  MailboxKind,
  MemberStatus,
  TaskStatus,
  TaskReference,
  TeamBoardQuery,
  TeamMemberRecord,
  TeamRecord,
  TeamStatus,
} from '../../types/team';
import type { GlobalInboxItem } from '../sessions/GlobalInboxPopover';
import { inlineActions, jumpReason } from '../sessions/inboxDecision';
import {
  TASK_STATUS_ORDER,
  wakeLimitReached,
  isTeamTerminal,
  MAX_MAILBOX_BYTES,
  utf8ByteLength,
} from './teamModel';
import { useTeamBoard } from './useTeamBoard';
import { TeamCoordination, TeamLimitsEditor, TeamMemberStats } from './TeamCoordination';
import { startTaskEdit, TeamTaskEditor, type TaskEditorState } from './TeamTaskEditor';
import { TeamTaskPicker } from './TeamTaskPicker';
import { TeamTaskCard } from './TeamTaskCard';
import { TeamTerminalHelp } from './TeamTerminalHelp';
import styles from './TeamMissionControl.module.css';

export type TeamMissionControlProps = {
  open: boolean;
  teams: TeamRecord[];
  selectedTeamId: string | null;
  tools: AdapterDescriptor[];
  inboxItems: readonly GlobalInboxItem[];
  launchNotice?: string | null;
  onDismissLaunchNotice?: () => void;
  onSelectTeam: (teamId: string) => void;
  onOpenCreateTeam: () => void;
  onTeamsChanged: () => void;
  onLaunchMember?: (team: TeamRecord, member: TeamMemberRecord) => Promise<void>;
  onFocusSession: (sessionId: string) => void;
  onInspectDiff?: (sessionId: string) => void;
  onReviewTwiglane?: (sessionId: string) => void;
  onRespondInboxInline?: (item: GlobalInboxItem, decision: 'approve' | 'deny') => Promise<void>;
  onSelectInboxItem?: (item: GlobalInboxItem) => void;
  onClose: () => void;
};

type MissionTab = TeamBoardQuery['view'];

function teamStatusTone(status: TeamStatus): 'success' | 'warning' | 'danger' | 'neutral' {
  if (status === 'active') return 'success';
  if (status === 'paused' || status === 'waiting_human') return 'warning';
  if (status === 'failed') return 'danger';
  return 'neutral';
}

function memberStatusTone(status: MemberStatus): 'success' | 'warning' | 'danger' | 'neutral' {
  if (status === 'busy') return 'success';
  if (status === 'waiting_approval' || status === 'paused') return 'warning';
  if (status === 'failed') return 'danger';
  return 'neutral';
}

/**
 * Autonomous Cross-CLI Agent Team Mission Control (R2).
 * Opens on demand; occupies zero main-workbench space when no team exists.
 * Follows R13 strictly: read-only Diff & Twiglane review links only (no inline Git commit/merge/PR).
 */
export function TeamMissionControl(props: TeamMissionControlProps) {
  const { open, selectedTeamId, teams, onSelectTeam } = props;
  const activeTeamId = teams.find((team) => team.id === selectedTeamId)?.id ?? teams[0]?.id ?? null;
  useEffect(() => {
    if (open && activeTeamId && activeTeamId !== selectedTeamId) onSelectTeam(activeTeamId);
  }, [open, activeTeamId, selectedTeamId, onSelectTeam]);
  if (!open) return null;
  return <TeamDialog key={activeTeamId} {...props} selectedTeamId={activeTeamId} />;
}

function TeamDialog({
  open,
  teams,
  selectedTeamId: activeTeamId,
  tools,
  inboxItems,
  launchNotice,
  onDismissLaunchNotice,
  onSelectTeam,
  onOpenCreateTeam,
  onTeamsChanged,
  onLaunchMember,
  onFocusSession,
  onInspectDiff,
  onReviewTwiglane,
  onRespondInboxInline,
  onSelectInboxItem,
  onClose,
}: TeamMissionControlProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState<TeamBoardQuery>({ view: 'tasks', page: 0 });
  const [search, setSearch] = useState('');
  const [dependency, setDependency] = useState<TaskReference | null>(null);
  const [error, setError] = useState('');
  const [busyAction, setBusyAction] = useState('');
  const [editingLimits, setEditingLimits] = useState(false);
  const [editor, setEditor] = useState<TaskEditorState | null>(null);
  const [mailTo, setMailTo] = useState('__broadcast__');
  const [mailSubject, setMailSubject] = useState('');
  const [mailBody, setMailBody] = useState('');
  const [inboxOnly, setInboxOnly] = useState(false);
  const [mailTask, setMailTask] = useState<TaskReference | null>(null);
  const { board: detail, loading, failure, refresh } = useTeamBoard(activeTeamId, query);
  const tab = query.view;
  const mounted = useRef(false);
  const acting = useRef(false);
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (search.trim() === (query.search ?? '')) return;
    const timer = window.setTimeout(() => {
      setQuery((prev) => ({ ...prev, page: 0, search: search.trim() }));
    }, 180);
    return () => window.clearTimeout(timer);
  }, [search, query.search]);

  function filter(patch: Partial<TeamBoardQuery>) {
    setQuery((prev) => ({ ...prev, page: 0, ...patch }));
    panel.current?.scrollTo(0, 0);
  }

  const focusTask = useCallback((id: string) => {
    setDependency(null);
    setSearch(id);
    setQuery({ view: 'tasks', page: 0, search: id });
    panel.current?.scrollTo(0, 0);
  }, []);

  const memberById = useMemo(
    () => new Map((detail?.members ?? []).map((m) => [m.id, m])),
    [detail?.members],
  );
  const memberSessionIds = useMemo(
    () => new Set((detail?.members ?? []).map((m) => m.sessionId).filter((id): id is string => Boolean(id))),
    [detail?.members],
  );
  const teamApprovals = useMemo(
    () => inboxItems.filter((item) => item.section === 'blocking' && memberSessionIds.has(item.sessionId)),
    [inboxItems, memberSessionIds],
  );

  const visibleTasks = detail?.tasks ?? [];
  const taskRefs = useMemo(
    () => new Map((detail?.references ?? []).map((task) => [task.id, task])),
    [detail?.references],
  );
  const toolName = (toolId: string) => tools.find((item) => item.id === toolId)?.name ?? toolId;
  const readOnly = !detail || isTeamTerminal(detail.team.status);

  const runAction = useCallback(async (key: string, fn: () => Promise<unknown>, confirmation?: [string, string], refreshBoard = true) => {
    if (!activeTeamId || acting.current) return;
    acting.current = true;
    setBusyAction(key);
    setError('');
    try {
      if (confirmation && !await confirmAction(confirmation[1], () => mounted.current, {
        title: confirmation[0], confirmLabel: confirmation[0], destructive: true,
      })) return;
      await fn();
      if (refreshBoard) {
        refresh();
        onTeamsChanged();
      }
    } catch (err) {
      if (refreshBoard) refresh();
      setError(formatFailure(err, t('sessions.teamActionFailed'), ''));
    } finally {
      acting.current = false;
      setBusyAction('');
    }
  }, [activeTeamId, onTeamsChanged, refresh, t]);

  async function handleSendMailbox() {
    if (!activeTeamId || !mailBody.trim()) return;
    if (utf8ByteLength(mailBody) > MAX_MAILBOX_BYTES) {
      setError(t('sessions.teamMailboxTooLarge'));
      return;
    }
    const isBroadcast = mailTo === '__broadcast__';
    const kind: MailboxKind = isBroadcast ? 'broadcast' : 'direct';
    await runAction('send-mail', async () => {
      await agentTeam.sendMessage(activeTeamId, mailSubject.trim() || t('sessions.teamMailboxDefaultSubject'), mailBody.trim(), {
        toMemberId: isBroadcast ? null : mailTo,
        taskId: mailTask?.id,
        inboxOnly,
        kind,
      });
      setMailSubject('');
      setMailBody('');
      setMailTask(null);
      setInboxOnly(false);
      if (query.page) filter({});
    });
  }

  const team = detail?.team ?? null;
  const mailBytes = utf8ByteLength(mailBody);

  return (
    <GuideDialog
      open={open}
      wide
      title={t('sessions.teamMissionTitle')}
      onClose={onClose}
      footer={
        <>
          <Button
            size="sm"
            variant="ghost"
            icon={<Icon name="plus" size={13} />}
            data-team-open-create=""
            onClick={() => {
              onClose();
              onOpenCreateTeam();
            }}
          >
            {t('sessions.teamNewButton')}
          </Button>
          <span className="dialog-footer-gap" />
          {detail && (tab === 'tasks' || tab === 'mailbox') && detail.matching > detail.pageSize && (
            <div className={styles.pagination} data-team-pagination="">
              <span>{t('sessions.teamPage', {
                first: detail.page * detail.pageSize + 1,
                last: Math.min((detail.page + 1) * detail.pageSize, detail.matching),
                count: detail.matching,
              })}</span>
              <Button size="sm" disabled={!detail.page || loading} data-team-previous=""
                onClick={() => filter({ page: detail.page - 1 })}>{t('sessions.teamPrevious')}</Button>
              <Button size="sm" disabled={(detail.page + 1) * detail.pageSize >= detail.matching || loading} data-team-next=""
                onClick={() => filter({ page: detail.page + 1 })}>{t('sessions.teamNext')}</Button>
            </div>
          )}
          <Button onClick={onClose}>{t('common.dialog.close')}</Button>
        </>
      }
    >
      <div className={styles.root} data-team-mission-control="">
        {teams.length === 0 ? (
          <div className={styles.empty}>
            <strong>{t('sessions.teamEmptyTitle')}</strong>
            <p>{t('sessions.teamEmptyDetail')}</p>
            <Button
              variant="primary"
              size="sm"
              icon={<Icon name="plus" size={13} />}
              onClick={() => {
                onClose();
                onOpenCreateTeam();
              }}
            >
              {t('sessions.teamNewButton')}
            </Button>
          </div>
        ) : (
          <>
            <div className={styles.topBar}>
              {teams.length > 1 && activeTeamId && (
                <FilterSelect
                  className={styles.teamSelect}
                  label={t('sessions.teamSelectLabel')}
                  value={activeTeamId}
                  options={teams.map((item) => ({
                    value: item.id,
                    label: `${item.name} · ${t(`sessions.teamStatus_${item.status}`)}`,
                  }))}
                  disabled={!!busyAction}
                  onChange={onSelectTeam}
                />
              )}
              {team && (
                <div className={styles.teamHeadInfo}>
                  <strong>{team.name}</strong>
                  <Badge tone={teamStatusTone(team.status)} dot data-team-status={team.status}>
                    {t(`sessions.teamStatus_${team.status}`)}
                  </Badge>
                  {team.pauseReason && <span className={styles.pauseReason}>{team.pauseReason}</span>}
                </div>
              )}
              {team && !isTeamTerminal(team.status) && (
                <div className={styles.teamControls}>
                  <Button
                    size="sm" variant="ghost" data-team-edit-limits="" disabled={!!busyAction}
                    aria-expanded={editingLimits} onClick={() => setEditingLimits(!editingLimits)}
                  >{t('sessions.teamEditLimits')}</Button>
                  {team.status === 'active' ? (
                    <Button
                      size="sm"
                      disabled={!!busyAction}
                      data-team-pause=""
                      onClick={() => void runAction('pause', async () => { await agentTeam.pause(team.id, t('sessions.teamPausedByUser')); })}
                    >
                      {t('sessions.teamPause')}
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={!!busyAction || wakeLimitReached(team)}
                      data-team-resume=""
                      onClick={() => void runAction('resume', async () => { await agentTeam.resume(team.id); })}
                    >
                      {t('sessions.teamResume')}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={!!busyAction}
                    data-team-disband=""
                    onClick={() => void runAction('disband', () => agentTeam.disband(team.id), [
                      t('sessions.teamDisband'), t('sessions.teamConfirmDisband', { name: team.name }),
                    ])}
                  >
                    {t('sessions.teamDisband')}
                  </Button>
                </div>
              )}
            </div>

            {team?.goal && <details className={styles.goal}>
              <summary>{t('sessions.teamGoalLabel')}<span> · {team.goal}</span></summary>
              <p className={styles.cardDesc}>{team.goal}</p>
            </details>}
            {detail && <TeamCoordination detail={detail} />}
            {team && !readOnly && editingLimits && (
              <TeamLimitsEditor
                team={team} busy={!!busyAction} onCancel={() => setEditingLimits(false)}
                onSave={(limits) => void runAction('limits', async () => {
                  await agentTeam.updateLimits(team.id, limits);
                  setEditingLimits(false);
                })}
              />
            )}
            {team && !readOnly && !editingLimits && wakeLimitReached(team) && (
              <p className={styles.warnBanner} role="status">{t('sessions.teamLimitsExhausted')}</p>
            )}

            <div className={styles.tabRow}>
              <Segmented<MissionTab>
                size="sm"
                label={t('sessions.teamMissionTitle')}
                value={tab}
                onChange={(view) => filter({ view })}
                options={[
                  { value: 'tasks', label: `${t('sessions.teamTabTasks')} (${detail?.metrics.totalTasks ?? 0})` },
                  { value: 'members', label: `${t('sessions.teamTabMembers')} (${detail?.members.length ?? 0})` },
                  { value: 'mailbox', label: `${t('sessions.teamTabMailbox')} (${detail?.metrics.mailboxCount ?? 0})` },
                  { value: 'approvals', label: `${t('sessions.teamTabApprovals')} (${teamApprovals.length})` },
                ]}
              />
              {loading && <span className={styles.loadingNote}>{t('sessions.loading')}</span>}
            </div>

            {launchNotice && (
              <p className={styles.error} role="alert" data-team-launch-notice="">
                {launchNotice}
              </p>
            )}
            {!!failure && <div role="alert" className={styles.error}>
              {formatFailure(failure, t('sessions.teamLoadFailed'), '')}
              <Button size="sm" onClick={refresh}>{t('sessions.teamRetryTask')}</Button>
            </div>}
            {error && <p className={styles.error} role="alert" data-team-error="">{error}</p>}

            {detail && tab === 'tasks' && (
              <section className={styles.panel} ref={panel} data-team-tasks-panel="" aria-busy={loading}>
                <div className={styles.filterBar}>
                  <input
                    type="search" className={styles.search} value={search} data-team-search=""
                    aria-label={t('sessions.teamSearch')} placeholder={t('sessions.teamSearch')}
                    onChange={(event) => setSearch(event.currentTarget.value)}
                  />
                  <FilterSelect
                    className={styles.filterSelect}
                    label={t('sessions.teamFilterStatus')}
                    value={query.status ?? 'all'}
                    options={[
                      { value: 'all', label: t('sessions.teamFilterAll') },
                      ...TASK_STATUS_ORDER.map((status) => ({ value: status, label: t(`sessions.teamTaskStatus_${status}`) })),
                    ]}
                    onChange={(status) => filter({ status: status === 'all' ? undefined : status as TaskStatus })}
                  />
                  <FilterSelect
                    className={styles.filterSelect}
                    label={t('sessions.teamFilterMember')}
                    value={query.memberId ?? 'all'}
                    options={[
                      { value: 'all', label: t('sessions.teamFilterAllMembers') },
                      ...detail.members.map((member) => ({ value: member.id, label: member.name })),
                    ]}
                    onChange={(memberId) => filter({ memberId: memberId === 'all' ? undefined : memberId })}
                  />
                  {!readOnly && (
                    <Button size="sm" variant="ghost" icon={<Icon name="plus" size={13} />}
                      disabled={!!busyAction || !!editor} data-team-toggle-add-task="" onClick={() => setEditor(startTaskEdit(null, taskRefs))}>
                      {t('sessions.teamAddTask')}
                    </Button>
                  )}
                </div>
                {detail.metrics.totalTasks > 0 && (
                  <TeamTaskPicker
                    teamId={detail.team.id} selected={dependency ? [dependency] : []}
                    label={t('sessions.teamFilterDependency')}
                    onChange={([task]) => {
                      setDependency(task ?? null);
                      filter({ dependsOn: task?.id });
                    }}
                  />
                )}
                {editor && !readOnly && (
                  <TeamTaskEditor key={editor.original?.id ?? 'new'}
                    detail={detail} editor={editor} onChange={setEditor} busy={!!busyAction}
                    onCancel={() => setEditor(null)}
                    onSave={(save) => void runAction('save-task', async () => {
                      await save();
                      setEditor(null);
                      if (!editor.original) {
                        setSearch('');
                        setDependency(null);
                        setQuery({ view: 'tasks', page: 0 });
                      }
                    })}
                  />
                )}

                {visibleTasks.length === 0 ? (
                  <p className={styles.emptyNote}>{t('sessions.teamNoTasks')}</p>
                ) : (
                  <ul className={styles.cardList}>
                    {visibleTasks.map((task) => (
                      <TeamTaskCard
                        key={task.id} task={task} detail={detail} members={memberById} refs={taskRefs}
                        busy={!!busyAction}
                        onEdit={editor ? undefined : () => setEditor(startTaskEdit(task, taskRefs))}
                        onFocusTask={focusTask}
                        runAction={runAction}
                      />
                    ))}
                  </ul>
                )}
              </section>
            )}

            {detail && tab === 'members' && (
              <section className={styles.panel} data-team-members-panel="">
                <ul className={styles.cardList}>
                  {detail.members.map((member: TeamMemberRecord) => (
                    <li key={member.id} className={styles.card} data-team-member-card={member.id}>
                      <div className={styles.cardHead}>
                        <ToolIcon toolId={member.toolId} size={16} />
                        <strong>{member.name}</strong>
                        {member.isLead && <Badge>{t('sessions.teamLeadBadge')}</Badge>}
                        <Badge tone={memberStatusTone(member.status)} dot data-team-member-status={member.status}>
                          {t(`sessions.teamMemberStatus_${member.status}`)}
                        </Badge>
                        <span className={styles.metaChip}>{toolName(member.toolId)}</span>
                        <span className={styles.metaChip}>
                          {member.launchMode === 'acp' ? t('sessions.acpModeChat') : t('sessions.acpModeTerminal')}
                        </span>
                        {member.model && <span className={styles.metaChip} data-team-member-model-badge="">{member.model}</span>}
                        <span className={styles.metaChip}>
                          {t(`sessions.acpPermissionProfile_${member.permissionProfile}`, { defaultValue: member.permissionProfile })}
                        </span>
                        <span className={styles.metaChip}>
                          {member.transportMode === 'mcp' ? 'MCP' : 'CLI env'}
                        </span>
                      </div>
                      <div className={styles.metaRow}>
                        <span className={styles.metaText}>{member.role}</span>
                        <span className={styles.metaText}>
                          {member.worktreePath
                            ? member.worktreePath
                            : member.sharedDirectory
                              ? t('sessions.teamSharedDirectory')
                              : detail.team.workspaceDir}
                        </span>
                      </div>
                      <TeamMemberStats member={member} />
                      {member.launchMode === 'terminal' && !readOnly && <TeamTerminalHelp />}
                      <div className={styles.cardActions}>
                        {!member.sessionId && onLaunchMember && !isTeamTerminal(detail.team.status) && (
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={!!busyAction}
                            data-team-launch-member={member.id}
                            onClick={() =>
                              void runAction(`launch:${member.id}`, async () => {
                                onDismissLaunchNotice?.();
                                await onLaunchMember(detail.team, member);
                              })
                            }
                          >
                            {t('sessions.teamLaunchMember')}
                          </Button>
                        )}
                        {member.sessionId && (
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => {
                              onFocusSession(member.sessionId!);
                              onClose();
                            }}
                          >
                            {t('sessions.teamFocusSession')}
                          </Button>
                        )}
                        {member.sessionId && member.launchMode === 'acp' && onInspectDiff && (
                          <Button
                            size="sm"
                            variant="ghost"
                            icon={<Icon name="gitCompare" size={13} />}
                            data-team-inspect-diff={member.id}
                            onClick={() => {
                              onInspectDiff(member.sessionId!);
                              onClose();
                            }}
                          >
                            {t('sessions.teamInspectDiff')}
                          </Button>
                        )}
                        {member.sessionId && onReviewTwiglane && (
                          <Button
                            size="sm"
                            variant="ghost"
                            icon={<Icon name="arrowUpRight" size={13} />}
                            data-team-review-twiglane={member.id}
                            onClick={() => {
                              onReviewTwiglane(member.sessionId!);
                              onClose();
                            }}
                          >
                            {t('sessions.teamReviewTwiglane')}
                          </Button>
                        )}
                        {member.sessionId && !readOnly && (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={!!busyAction}
                            data-team-stop-member={member.id}
                            onClick={() =>
                              void runAction(`stop:${member.id}`, async () => {
                                await agentTeam.stopMember(detail.team.id, member.id);
                              }, [t('sessions.teamStopMember'), t('sessions.teamConfirmStop', { name: member.name })])
                            }
                          >
                            {t('sessions.teamStopMember')}
                          </Button>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {detail && tab === 'mailbox' && (
              <section className={styles.panel} ref={panel} data-team-mailbox-panel="" aria-busy={loading}>
                {!readOnly && <div className={styles.mailComposer} inert={!!busyAction}>
                  <div className={styles.inlineFormRow}>
                    <FilterSelect
                      label={t('sessions.teamMailboxRecipient')}
                      value={mailTo}
                      options={[
                        { value: '__broadcast__', label: t('sessions.teamMailboxBroadcast') },
                        ...detail.members.map((m) => ({ value: m.id, label: m.name })),
                      ]}
                      onChange={setMailTo}
                    />
                    <input
                      type="text"
                      aria-label={t('sessions.teamMailboxSubjectPlaceholder')}
                      value={mailSubject}
                      placeholder={t('sessions.teamMailboxSubjectPlaceholder')}
                      onChange={(event) => setMailSubject(event.currentTarget.value)}
                    />
                  </div>
                  {detail.metrics.totalTasks > 0 && (
                    <TeamTaskPicker
                      teamId={detail.team.id} label={t('sessions.teamMailLinkTask')}
                      selected={mailTask ? [mailTask] : []} onChange={([task]) => setMailTask(task ?? null)}
                    />
                  )}
                  <textarea
                    rows={3}
                    aria-label={t('sessions.teamMailboxBodyPlaceholder')}
                    value={mailBody}
                    data-team-mailbox-input=""
                    placeholder={t('sessions.teamMailboxBodyPlaceholder')}
                    onChange={(event) => setMailBody(event.currentTarget.value)}
                  />
                  <div className={styles.inlineFormActions}>
                    <label className={styles.inboxOnly}>
                      <input type="checkbox" data-team-inbox-only="" checked={inboxOnly} onChange={event => setInboxOnly(event.currentTarget.checked)} />
                      {t('sessions.teamMailboxInboxOnly')}
                    </label>
                    <span className={styles.byteCount} data-over={mailBytes > MAX_MAILBOX_BYTES || undefined}>
                      {mailBytes} / {MAX_MAILBOX_BYTES} B
                    </span>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={!mailBody.trim() || mailBytes > MAX_MAILBOX_BYTES || !!busyAction}
                      data-team-mailbox-send=""
                      onClick={() => void handleSendMailbox()}
                    >
                      {t('sessions.teamMailboxSend')}
                    </Button>
                  </div>
                </div>}

                {detail.mailbox.length === 0 ? (
                  <p className={styles.emptyNote}>{t('sessions.teamMailboxEmpty')}</p>
                ) : (
                  <ul className={styles.cardList}>
                    {[...detail.mailbox].reverse().map((msg) => {
                      const fromName = msg.fromMemberId ? memberById.get(msg.fromMemberId)?.name ?? msg.fromMemberId : t('sessions.teamMailboxSystem');
                      const toName = msg.toMemberId ? memberById.get(msg.toMemberId)?.name ?? msg.toMemberId : t('sessions.teamMailboxBroadcast');
                      return (
                        <li key={msg.id} className={styles.card} data-team-mail-item={msg.id}>
                          <div className={styles.cardHead}>
                            <strong>{msg.subject || msg.kind}</strong>
                            <span className={styles.metaChip}>{fromName} → {toName}</span>
                            <Badge>{t(`sessions.teamDelivery_${msg.deliveryState}`)}</Badge>
                            <time className={styles.metaText} dateTime={new Date(msg.createdAt).toISOString()}>
                              {new Date(msg.createdAt).toLocaleString()}
                            </time>
                            {msg.taskId && <button type="button" className={styles.depChip} onClick={() => focusTask(msg.taskId!)}>
                              {taskRefs.get(msg.taskId)?.title ?? msg.taskId}
                            </button>}
                          </div>
                          <p className={styles.mailBody}>{msg.body}</p>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            )}

            {detail && tab === 'approvals' && (
              <section className={styles.panel} data-team-approvals-panel="">
                {teamApprovals.length === 0 ? (
                  <p className={styles.emptyNote}>{t('sessions.teamNoApprovals')}</p>
                ) : (
                  <ul className={styles.cardList}>
                    {teamApprovals.map((item) => {
                      const actions = inlineActions(onRespondInboxInline && !readOnly ? item.request : undefined);
                      const hint = jumpReason(item.request);
                      return (
                        <li key={item.id} className={styles.card} data-team-approval={item.request?.id}>
                          <div className={styles.cardHead}>
                            <ToolIcon toolId={item.toolId} size={15} />
                            <strong>{item.title}</strong>
                            <Badge tone="warning" dot>{item.detail}</Badge>
                          </div>
                          {hint && <span className={styles.reasonNote} data-team-jump-only="">{t(hint)}</span>}
                          {item.request?.summary && <pre className={styles.diagnostic}>{item.request.summary}</pre>}
                          <div className={styles.cardActions}>
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => {
                                onSelectInboxItem?.(item);
                                onClose();
                              }}
                            >
                              {t('sessions.teamJumpToSession')}
                            </Button>
                            {(['deny', 'approve'] as const).map((decision) => {
                              if (!actions[decision] || !onRespondInboxInline) return null;
                              const key = decision + item.id;
                              return (
                                <Button
                                  key={decision} size="sm" variant={decision === 'deny' ? 'ghost' : 'secondary'}
                                  disabled={!!busyAction} loading={busyAction === key} data-team-decision={decision}
                                  onClick={() => void runAction(key, () => onRespondInboxInline(item, decision), undefined, false)}
                                >
                                  {t(decision === 'deny' ? 'sessions.inboxInlineDeny' : 'sessions.inboxInlineApprove')}
                                </Button>
                              );
                            })}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            )}
          </>
        )}
      </div>
    </GuideDialog>
  );
}
