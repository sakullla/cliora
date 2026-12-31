import type { Project } from '../../types/launch';
import type { AppliedBinding, ProfileChoice, RegisteredToolWorkspace } from '../../types/native';
import type { UsageQuery } from '../../types/usage';
import { normalizeRailDirectoryKey } from './railTitle.ts';

/** Where a switch writes. A project always names its folder: a missing one never means the global configuration. */
export type ProfileTarget = { scope: 'global' } | { scope: 'project'; path: string };

/** What the backend recorded for one scope, or that it could not be read. */
export type BindingRead = { binding: AppliedBinding | null; profiles: Array<Pick<RegisteredToolWorkspace['profiles'][number], 'id' | 'version' | 'authentication'>> } | null;

export type EffectiveProfile = {
  state: 'known';
  target: ProfileTarget;
  /** The saved project of the folder, for its name. */
  project: Pick<Project, 'name'> | null;
  /** Null when nothing was applied: the CLI then uses its own login and files. */
  profileId: string | null;
  /** The account the applied configuration signs in with, when the record names one. */
  accountId: string | null;
  /** The configuration was changed after it was applied. */
  outdated: boolean;
  /** Chosen for the project but not applied there, so nothing uses it yet. */
  pending: { profileId: string; target: ProfileTarget } | null;
} | {
  state: 'unknown';
  /** `directory`: the record of the session's folder cannot be read. `global`: the global one cannot. */
  reason: 'directory' | 'global';
};

/** Only a drive path is surely compared without case; on other disks a different case may be another folder. */
function directoryKey(path: string): string {
  return normalizeRailDirectoryKey(path, { caseInsensitive: /^(?:[\\/]{2}\?[\\/])?[a-z]:/i.test(path.trim()) });
}

export function projectAt(directory: string, projects: readonly Project[]): Project | null {
  const key = directoryKey(directory);
  return key ? projects.find(item => !!item.path?.trim() && directoryKey(item.path) === key) ?? null : null;
}

/**
 * The configuration a new session in this folder starts with, by the rule of the backend
 * (`accounts/selection.rs` and `launch.rs`): the record applied to exactly this folder, else the global one.
 * `directory` is null without a session, and empty when the session does not say where it runs.
 */
export function effectiveProfile({ toolId, directory, projects, choices, own, global }: {
  toolId: string;
  directory: string | null;
  projects: readonly Project[] | null;
  choices: readonly ProfileChoice[] | null;
  /** The record of `directory`; not used without a session. */
  own: BindingRead;
  global: BindingRead;
}): EffectiveProfile {
  const project = directory === null ? null : projectAt(directory, projects ?? []);
  const selected = project?.selectedProfiles?.[toolId];
  const known = (target: ProfileTarget, profileId: string | null, read: BindingRead): EffectiveProfile => {
    const binding = read?.binding?.profileId === profileId ? read?.binding : null;
    const saved = read?.profiles.find(item => item.id === profileId);
    const outdated = !!binding && !!saved && saved.version !== binding.profileVersion;
    const authentication = binding?.appliedSummary?.authentication ?? (binding && !outdated ? saved?.authentication : null);
    return {
      state: 'known', target, project, profileId, outdated,
      accountId: authentication?.kind === 'oauth' ? authentication.accountId : null,
      pending: project?.path && selected && selected !== profileId ? { profileId: selected, target: { scope: 'project', path: project.path } } : null,
    };
  };
  if (directory !== null) {
    if (!directory.trim()) return { state: 'unknown', reason: 'directory' };
    const recorded = own?.binding?.scopeKey.startsWith('project:') ? own.binding.profileId : null;
    const profileId = recorded ?? project?.appliedProfiles?.[toolId];
    if (profileId) return known({ scope: 'project', path: project?.path ?? directory }, profileId, own);
    // The project list leaves out a record whose configuration was edited later, so its silence proves nothing.
    if (!own) return { state: 'unknown', reason: 'directory' };
  }
  const active = choices?.find(item => item.toolId === toolId && item.active)?.profileId;
  if (!global && !active) return { state: 'unknown', reason: 'global' };
  return known({ scope: 'global' }, global?.binding?.profileId ?? active ?? null, global);
}

/** The quotas that are surely about this configuration. An official one of another account is not. */
export function profileQueries(current: EffectiveProfile, toolId: string, queries: readonly UsageQuery[]): UsageQuery[] {
  if (current.state === 'unknown') return [];
  const linked = current.profileId ? queries.filter(query => query.config.identity?.profileId === current.profileId) : [];
  if (linked.length) return linked;
  return queries.filter(({ config }) => !config.identity?.profileId && config.program.kind === 'official' && config.program.tool === toolId
    && (!current.profileId || !!current.accountId && config.identity?.accountId === current.accountId));
}
