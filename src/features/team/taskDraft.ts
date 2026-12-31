import type { CreateTeamMemberInput, CreateTeamTaskInput, TeamTaskRecord, VerificationGate } from '../../types/team';
import { inferRolePresetId } from './teamModel.ts';

export type EditableTask = {
  clientKey: string;
  title: string;
  goal: string;
  assignedMemberId: string;
  ownedPathsRaw: string;
  onePathPerLine?: boolean;
  acceptanceRaw: string;
  originalCriteria?: string[];
  dependsOn: string[];
  gateKind: 'none' | 'command' | 'reviewer';
  gateCommand: string;
  gateReviewerMemberId: string;
  gateReviewerInstructions: string;
  gateTimeoutSecs?: number | null;
  gateCwd?: string | null;
};

export function editTask(clientKey: string, task?: TeamTaskRecord): EditableTask {
  const gate = task?.verificationGate;
  return {
    clientKey,
    title: task?.title ?? '',
    goal: task?.goal ?? '',
    assignedMemberId: task?.assignedMemberId ?? '',
    ownedPathsRaw: task?.ownedPaths.join('\n') ?? '',
    onePathPerLine: task?.ownedPaths.some((path) => path.includes(',')),
    acceptanceRaw: task?.acceptanceCriteria.join('\n') ?? '',
    originalCriteria: task?.acceptanceCriteria,
    dependsOn: task?.dependsOn ?? [],
    gateKind: gate?.kind ?? 'none',
    gateCommand: gate?.kind === 'command' ? formatCommand(gate) : '',
    gateReviewerMemberId: gate?.kind === 'reviewer' ? gate.reviewerMemberId : '',
    gateReviewerInstructions: gate?.kind === 'reviewer' ? gate.instructions ?? '' : '',
    gateTimeoutSecs: gate?.kind === 'command' ? gate.timeoutSecs : undefined,
    gateCwd: gate?.kind === 'command' ? gate.cwd : undefined,
  };
}

// This is argv for a fixed executable, with no shell expansion. Keep literal
// backslashes in paths. Inside double quotes escape only a quote or backslash.
export function parseGateCommand(line: string): string[] | null {
  if (/[\0\r\n]/.test(line)) return null;
  const parts: string[] = [];
  let quote = '';
  let word = '';
  let started = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (quote) {
      if (char === quote) quote = '';
      else if (char === '\\' && quote === '"' && (line[i + 1] === '"' || line[i + 1] === '\\')) word += line[++i];
      else word += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) parts.push(word);
      word = '';
      started = false;
    } else {
      const escaped = char === '\\' && i + 1 < line.length && /[\s'"]/.test(line[i + 1]);
      word += escaped ? line[++i] : char;
      started = true;
    }
  }
  if (started) parts.push(word);
  return quote || !parts[0]?.trim() ? null : parts;
}

export function formatCommand(gate: Extract<VerificationGate, { kind: 'command' }>): string {
  return [gate.command, ...gate.args ?? []].map((part) =>
    !part || /[\s'"\\]/.test(part) ? '"' + part.replace(/["\\]/g, '\\$&') + '"' : part
  ).join(' ');
}

export function chooseReviewer(members: readonly CreateTeamMemberInput[], assigned: string, current = '') {
  const options = members.filter((m) => m.id && m.id !== assigned);
  return (options.find((m) => m.id === current)
    ?? options.find((m) => inferRolePresetId(m.role) === 'reviewer')
    ?? options.find((m) => m.isLead) ?? options[0])?.id ?? '';
}

export function taskInput(task: EditableTask): Omit<CreateTeamTaskInput, 'maxRetries' | 'clientKey' | 'priority'> {
  let verificationGate: VerificationGate | null = null;
  if (task.gateKind === 'command') {
    const [command = '', ...args] = parseGateCommand(task.gateCommand) ?? [];
    verificationGate = { kind: 'command', command, args, cwd: task.gateCwd, timeoutSecs: task.gateTimeoutSecs };
  } else if (task.gateKind === 'reviewer') {
    const instructions = task.gateReviewerInstructions.trim();
    verificationGate = {
      kind: 'reviewer',
      reviewerMemberId: task.gateReviewerMemberId,
      ...(instructions ? { instructions } : {}),
    };
  }
  return {
    title: task.title.trim(),
    goal: task.goal.trim(),
    assignedMemberId: task.assignedMemberId || null,
    dependsOn: task.dependsOn,
    ownedPaths: task.ownedPathsRaw.split(task.onePathPerLine ? /[\r\n]+/ : /[\r\n,]+/)
      .map((part) => part.trim()).filter(Boolean),
    acceptanceCriteria: task.originalCriteria?.join('\n') === task.acceptanceRaw
      ? task.originalCriteria
      : task.acceptanceRaw.split(/\r?\n/).map((part) => part.trim()).filter(Boolean),
    verificationGate,
  };
}
