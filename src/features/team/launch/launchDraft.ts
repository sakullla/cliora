import type { AdapterDescriptor } from '../../../types/native';
import type { CreateTeamInput, CreateTeamMemberInput } from '../../../types/team';
import { taskInput, type EditableTask } from '../taskDraft.ts';
import { limitDraft, parseLimits, type LimitDraft } from '../limitDraft.ts';
import { createDraftMemberId, inferRolePresetId, suggestTeamMembers, TEAM_COMBOS, type RoleText, type TeamComboId } from '../teamModel.ts';

/** What the page or session the form was opened from already knows. */
export type TeamSeed = {
  goal?: string;
  directory?: string | null;
  projectId?: string | null;
  toolId?: string | null;
};

export type TeamDraft = {
  goal: string;
  /** Empty: the goal names the team. */
  name: string;
  workspaceDir: string;
  /** The project belongs to the directory it came with, not to one typed later. */
  project: { id: string; directory: string } | null;
  preferredToolId: string | null;
  combo: TeamComboId;
  /** Null until one of them is changed: the suggestion then follows the CLIs, the directory and the language. */
  members: CreateTeamMemberInput[] | null;
  /** The suggested members keep their ids, so that a task can already name one. */
  memberIds: string[];
  tasks: EditableTask[];
  nextTaskKey: number;
  limits: LimitDraft;
  leadOnlyPlanning: boolean;
  autoLaunch: boolean;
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

export function newTeamDraft(seed: TeamSeed = {}): TeamDraft {
  const directory = seed.directory?.trim() ?? '';
  const goal = seed.goal?.trim() ?? '';
  return {
    goal, name: '', workspaceDir: directory,
    project: seed.projectId && directory ? { id: seed.projectId, directory } : null,
    preferredToolId: seed.toolId ?? null, combo: 'review', members: null,
    memberIds: Array.from({ length: Math.max(...TEAM_COMBOS.map(({ roles }) => roles.length)) }, createDraftMemberId),
    tasks: [], nextTaskKey: 1, limits: limitDraft(), leadOnlyPlanning: false, autoLaunch: true,
    openMembers: [], tasksOpen: false, settingsOpen: false, touched: !!goal,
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
  if ((goal && goal !== draft.goal.trim()) || (directory && directory !== draft.workspaceDir.trim())) {
    changeLaunch(memory, { offers: [seed, ...withoutSeed(memory.offers, seed)] });
  }
}

const goalOf = (seed: TeamSeed) => seed.goal?.trim() ?? '';
/** One entry for each goal, and one folder that came without a goal: that is only where the user was. */
const withoutSeed = (offers: readonly TeamSeed[], seed: TeamSeed) => offers.filter((item) => goalOf(item) !== goalOf(seed));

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
    draft: { ...draft, goal: next.goal || draft.goal, ...(next.workspaceDir ? { workspaceDir: next.workspaceDir, project: next.project } : {}) },
  });
}

/** The team was created. The next goal that waits becomes the draft; a folder alone is no work that could be lost. */
export function finishLaunch(memory: TeamLaunchMemory) {
  const [next, ...rest] = memory.offers.filter(goalOf);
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

export function launchInput(draft: TeamDraft, members: readonly CreateTeamMemberInput[], fallbackName: string): CreateTeamInput {
  const { maxTotalWakes, ...limits } = parseLimits(draft.limits);
  const workspaceDir = draft.workspaceDir.trim();
  return {
    name: draft.name.trim() || teamNameOf(draft.goal) || teamNameOf(draft.tasks[0]?.title ?? '') || fallbackName,
    goal: draft.goal.trim(),
    projectId: draft.project?.directory === workspaceDir ? draft.project.id : null,
    workspaceDir,
    ...limits,
    maxGateRetries: Number(draft.limits.maxGateRetries),
    config: { maxTotalWakes, leadOnlyPlanning: draft.leadOnlyPlanning },
    members: members.map((member) => ({
      ...member,
      model: member.launchMode === 'acp' && member.model?.trim() ? member.model.trim() : null,
      rolePrompt: member.rolePrompt?.trim() ?? '',
    })),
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
