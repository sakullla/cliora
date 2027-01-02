import type { AcpAttachment } from '../../../types/acp';
import type { AdapterDescriptor } from '../../../types/native';
import type {
  CreateTeamInput, CreateTeamMemberInput, OrchestrationMode, TeamMemberRecord, TeamRecord,
} from '../../../types/team';
import { taskInput, type EditableTask } from '../taskDraft.ts';
import { limitDraft, parseLimits, type LimitDraft } from '../limitDraft.ts';
import {
  createDraftMemberId, inferRolePresetId, memberSupportsModelOverride, suggestTeamMembers,
  TEAM_COMBOS, teamOrchestrationMode, type RoleText, type TeamComboId,
} from '../teamModel.ts';

/** What the page or session the form was opened from already knows. */
export type TeamSeed = {
  goal?: string;
  name?: string;
  directory?: string | null;
  projectId?: string | null;
  toolId?: string | null;
  baseRef?: string | null;
  combo?: TeamComboId;
  orchestrationMode?: OrchestrationMode;
  /** Pre-populated roster (e.g. cloned from a historical team). */
  members?: CreateTeamMemberInput[];
  limits?: Partial<LimitDraft>;
  leadOnlyPlanning?: boolean;
  attachments?: AcpAttachment[];
  /** Human-readable origin label when cloned from an existing team or expanded from a session. */
  sourceLabel?: string;
};

export type TeamDraft = {
  goal: string;
  /** Empty: the goal names the team. */
  name: string;
  workspaceDir: string;
  /** The project belongs to the directory it came with, not to one typed later. */
  project: { id: string; directory: string } | null;
  /** Optional Git base ref selected for new member worktrees. */
  baseRef: string | null;
  preferredToolId: string | null;
  combo: TeamComboId;
  /** Null until one of them is changed: the suggestion then follows the CLIs, the directory and the language. */
  members: CreateTeamMemberInput[] | null;
  /** The suggested members keep their ids, so that a task can already name one. */
  memberIds: string[];
  tasks: EditableTask[];
  nextTaskKey: number;
  limits: LimitDraft;
  orchestrationMode: OrchestrationMode;
  leadOnlyPlanning: boolean;
  autoLaunch: boolean;
  attachments: AcpAttachment[];
  openMembers: string[];
  tasksOpen: boolean;
  settingsOpen: boolean;
  /** Something was typed or chosen, so nothing may replace it without a question. */
  touched: boolean;
};

/**
 * The one team being set up. It lives in the workbench until the app closes: neither another page nor
 * a creation under way loses it. Change it through `changeLaunch`.
 */
export type TeamLaunchMemory = {
  draft: TeamDraft;
  /** What the form was opened with while it still held another draft, the newest first. None is dropped unasked. */
  offers: readonly TeamSeed[];
  action: { busy: boolean; error: string };
  listeners: Set<() => void>;
};

function cloneDraftMembers(members: readonly CreateTeamMemberInput[]): CreateTeamMemberInput[] {
  let seenLead = false;
  const cloned = members.map((member) => {
    const isLead = Boolean(member.isLead) && !seenLead;
    if (isLead) seenLead = true;
    return {
      ...member,
      id: createDraftMemberId(),
      isLead,
      model: member.model ?? '',
      rolePrompt: member.rolePrompt ?? '',
      // Fresh team must allocate its own worktrees rather than reusing an archived team's paths.
      worktreePath: null,
    };
  });
  if (cloned.length > 0 && !seenLead) {
    cloned[0] = { ...cloned[0], isLead: true };
  }
  return cloned;
}

/** Builds a reusable launch seed that clones members, worktree settings, orchestration mode, and limits from a previous team (R5/R7). */
export function buildCloneTeamSeed(source: {
  team: Pick<
    TeamRecord,
    'name' | 'workspaceDir' | 'projectId' | 'maxConcurrency' | 'maxAutoRounds' | 'maxGateRetries' | 'costBudgetUsd' | 'config'
  >;
  members: readonly Pick<
    TeamMemberRecord,
    'name' | 'role' | 'rolePrompt' | 'isLead' | 'toolId' | 'launchMode' | 'model' | 'permissionProfile' | 'sharedDirectory'
  >[];
}): TeamSeed {
  const { team, members } = source;
  const clonedMembers = cloneDraftMembers(
    members.map((member) => ({
      name: member.name,
      role: member.role,
      rolePrompt: member.rolePrompt,
      isLead: member.isLead,
      toolId: member.toolId,
      launchMode: member.launchMode,
      model: member.model ?? '',
      permissionProfile: member.permissionProfile,
      sharedDirectory: member.sharedDirectory,
      worktreePath: null,
    })),
  );
  return {
    goal: '',
    directory: team.workspaceDir,
    projectId: team.projectId,
    baseRef: typeof team.config?.baseRef === 'string' && team.config.baseRef.trim() ? team.config.baseRef.trim() : null,
    orchestrationMode: teamOrchestrationMode(team),
    leadOnlyPlanning: Boolean(team.config?.leadOnlyPlanning),
    members: clonedMembers.length ? clonedMembers : undefined,
    limits: {
      maxConcurrency: String(team.maxConcurrency),
      maxAutoRounds: String(team.maxAutoRounds),
      maxGateRetries: String(team.maxGateRetries),
      maxTotalWakes: team.config?.maxTotalWakes != null ? String(team.config.maxTotalWakes) : '',
      costBudgetUsd: team.costBudgetUsd != null ? String(team.costBudgetUsd) : '',
    },
    sourceLabel: team.name,
  };
}

export function newTeamDraft(seed: TeamSeed = {}): TeamDraft {
  const directory = seed.directory?.trim() ?? '';
  const goal = seed.goal?.trim() ?? '';
  const members = seed.members?.length ? cloneDraftMembers(seed.members) : null;
  const baseLimits = limitDraft();
  return {
    goal,
    name: seed.name?.trim() ?? '',
    workspaceDir: directory,
    project: seed.projectId && directory ? { id: seed.projectId, directory } : null,
    baseRef: seed.baseRef?.trim() || null,
    preferredToolId: seed.toolId ?? null,
    combo: seed.combo ?? 'review',
    members,
    memberIds: Array.from({ length: Math.max(...TEAM_COMBOS.map(({ roles }) => roles.length)) }, createDraftMemberId),
    tasks: [],
    nextTaskKey: 1,
    limits: seed.limits ? { ...baseLimits, ...seed.limits } : baseLimits,
    orchestrationMode: seed.orchestrationMode ?? 'auto',
    leadOnlyPlanning: Boolean(seed.leadOnlyPlanning),
    autoLaunch: true,
    attachments: seed.attachments ? [...seed.attachments] : [],
    openMembers: [],
    tasksOpen: false,
    settingsOpen: false,
    touched: Boolean(goal || members),
  };
}

export function newLaunchMemory(): TeamLaunchMemory {
  return { draft: newTeamDraft(), offers: [], action: { busy: false, error: '' }, listeners: new Set() };
}

export function changeLaunch(memory: TeamLaunchMemory, patch: Partial<Pick<TeamLaunchMemory, 'draft' | 'offers' | 'action'>>) {
  Object.assign(memory, patch);
  for (const listener of memory.listeners) listener();
}

/** Opens the form with what is known. An unfinished draft stays; what is new is offered beside it. */
export function seedLaunch(memory: TeamLaunchMemory, seed: TeamSeed) {
  const { draft, action } = memory;
  if (!draft.touched && !action.busy) {
    changeLaunch(memory, { draft: newTeamDraft(seed), action: { busy: false, error: '' } });
    return;
  }
  const goal = seed.goal?.trim();
  const directory = seed.directory?.trim();
  const hasRoster = Boolean(seed.members?.length);
  if ((goal && goal !== draft.goal.trim()) || (directory && directory !== draft.workspaceDir.trim()) || hasRoster) {
    changeLaunch(memory, { offers: [seed, ...withoutSeed(memory.offers, seed)] });
  }
}

const goalOf = (seed: TeamSeed) => seed.goal?.trim() ?? '';
const offerKey = (seed: TeamSeed) => `${goalOf(seed)}::${seed.sourceLabel ?? ''}::${seed.members?.length ? 'roster' : ''}`;
/** One entry for each goal/cloned-roster offer, and one folder that came without a goal: that is only where the user was. */
const withoutSeed = (offers: readonly TeamSeed[], seed: TeamSeed) => offers.filter((item) => offerKey(item) !== offerKey(seed));

export function dropOffer(memory: TeamLaunchMemory, offer: TeamSeed) {
  changeLaunch(memory, { offers: memory.offers.filter((item) => item !== offer) });
}

/** Puts an offer into the form. A goal that was there takes its place among the offers. */
export function takeOffer(memory: TeamLaunchMemory, offer: TeamSeed) {
  const { draft } = memory;
  if (!memory.offers.includes(offer)) return;
  const next = newTeamDraft(offer);
  const rest = memory.offers.filter((item) => item !== offer);
  const former: TeamSeed = { goal: draft.goal, directory: draft.workspaceDir, projectId: draft.project?.id ?? null };
  changeLaunch(memory, {
    offers: next.goal && goalOf(former) && goalOf(former) !== next.goal ? [former, ...withoutSeed(rest, former)] : rest,
    draft: {
      ...draft,
      goal: next.goal || draft.goal,
      ...(offer.name?.trim() ? { name: next.name } : {}),
      ...(next.workspaceDir ? { workspaceDir: next.workspaceDir, project: next.project } : {}),
      ...(offer.baseRef !== undefined ? { baseRef: next.baseRef } : {}),
      ...(offer.combo ? { combo: next.combo } : {}),
      ...(offer.orchestrationMode ? { orchestrationMode: next.orchestrationMode } : {}),
      ...(offer.leadOnlyPlanning !== undefined ? { leadOnlyPlanning: next.leadOnlyPlanning } : {}),
      ...(offer.limits ? { limits: next.limits } : {}),
      ...(next.members ? { members: next.members } : {}),
      ...(offer.attachments ? { attachments: next.attachments } : {}),
      touched: draft.touched || next.touched,
    },
  });
}

/** The team was created. The next goal or cloned roster that waits becomes the draft; a folder alone is no work that could be lost. */
export function finishLaunch(memory: TeamLaunchMemory) {
  const [next, ...rest] = memory.offers.filter((item) => Boolean(goalOf(item) || item.members?.length));
  changeLaunch(memory, { draft: newTeamDraft(next), offers: rest });
}

const NAME_LENGTH = 40;
/** The mark of a heading or a list item is no part of a name. "1.5" is no mark. */
const LINE_MARK = /^(?:#{1,6}\s+|[-*+•]\s+|[（(]?\d{1,3}[.)、．）]\s*(?!\d))+/;

/** The first sentence of the goal, short enough for a list. */
export function teamNameOf(goal: string): string {
  const lines = goal.split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
  const line = lines.map((item) => item.replace(LINE_MARK, '').trim()).find(Boolean) ?? lines[0] ?? '';
  const sentence = line.split(/[。！？；]|[.!?;](?=\s|$)/)[0].trim() || line;
  const letters = Array.from(sentence);
  return letters.length > NAME_LENGTH ? letters.slice(0, NAME_LENGTH - 1).join('').trimEnd() + '…' : sentence;
}

export function draftMembers(draft: TeamDraft, tools: readonly AdapterDescriptor[], text: RoleText, worktrees: boolean): CreateTeamMemberInput[] {
  return draft.members ?? suggestTeamMembers(draft.combo, tools, { preferredToolId: draft.preferredToolId, ids: draft.memberIds, text, worktrees });
}

export function launchInput(
  draft: TeamDraft,
  members: readonly CreateTeamMemberInput[],
  fallbackName: string,
  tools?: readonly Pick<AdapterDescriptor, 'id' | 'projectModelOverride'>[],
): CreateTeamInput {
  const { maxTotalWakes, ...limits } = parseLimits(draft.limits);
  const workspaceDir = draft.workspaceDir.trim();
  const baseRef = draft.baseRef?.trim() || null;
  const toolsById = tools ? new Map(tools.map((tool) => [tool.id, tool])) : null;
  return {
    name: draft.name.trim() || teamNameOf(draft.goal) || teamNameOf(draft.tasks[0]?.title ?? '') || fallbackName,
    goal: draft.goal.trim(),
    projectId: draft.project?.directory === workspaceDir ? draft.project.id : null,
    workspaceDir,
    baseRef,
    ...(draft.attachments.length ? { initialAttachments: draft.attachments } : {}),
    ...limits,
    maxGateRetries: Number(draft.limits.maxGateRetries),
    config: {
      maxTotalWakes,
      leadOnlyPlanning: draft.leadOnlyPlanning,
      orchestrationMode: draft.orchestrationMode,
      ...(baseRef ? { baseRef } : {}),
    },
    members: members.map((member) => {
      const trimmedModel = member.model?.trim() || null;
      const mode = member.launchMode ?? 'acp';
      const allowModel = toolsById
        ? memberSupportsModelOverride(toolsById.get(member.toolId), mode).supported
        : true;
      return {
        ...member,
        model: trimmedModel && allowModel ? trimmedModel : null,
        rolePrompt: member.rolePrompt?.trim() ?? '',
      };
    }),
    tasks: draft.tasks.map((task) => ({ ...taskInput(task), clientKey: task.clientKey })),
  };
}

const SMALL_CHANGE = /错别字|拼写|笔误|文案|改名|重命名|改成|改为|注释|颜色|间距|版本号|\b(?:typo|rename|wording|comment|colou?r|padding|margin|label|bump)\b/i;
const SEVERAL_PARTS = /[\n；;、]|并且|以及|同时|然后|\b(?:and|then|also|across)\b/i;

/** Looks like one small change, which one session does for less. Only a hint: it never stops a team. */
export function looksSmall(goal: string): boolean {
  const text = goal.trim();
  return !!text && Array.from(text).length <= 80 && SMALL_CHANGE.test(text) && !SEVERAL_PARTS.test(text);
}

/** Members whose role is to plan, look or check. Nothing enforces that they leave files alone. */
export function leavesFilesAlone(member: Pick<CreateTeamMemberInput, 'role'>): boolean {
  const preset = inferRolePresetId(member.role);
  return preset === 'planner' || preset === 'reviewer' || preset === 'researcher';
}
