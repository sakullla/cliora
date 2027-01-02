import type { ReactNode } from 'react';
import type { FilterSelectOption } from '../../components/FilterSelect';
import { displayPath, shortPath } from '../../lib/paths.ts';
import type { Project } from '../../types/launch';
import type { RemoteProject } from '../../types/remote';
import type { BusinessWorkspace, WorkspaceRepository, WorkspaceSelection } from '../../types/workspaces';
import { remoteBaseName } from '../remote/remotePath.ts';

export type WorkspaceOptionIcon = 'home' | 'package' | 'gitWorktree' | 'branch' | 'folder';

export type BusinessRepositoryOption = {
  value: string;
  label: string;
  detail: string;
  worktree: boolean;
  workspaceId: string;
  workspaceName: string;
  selection: WorkspaceSelection;
};

export type WorkspaceSelectOption = FilterSelectOption & {
  iconKind: WorkspaceOptionIcon;
};

export type LocalWorkspaceTarget = {
  directory: string;
  projectId: string | null;
  workspaceSelection?: WorkspaceSelection | null;
};

function normalizeLocalPath(path: string): string {
  const normalized = displayPath(path).trim().replace(/\\/g, '/');
  if (!normalized) return '';
  if (/^[A-Za-z]:\/?$/.test(normalized)) return normalized.slice(0, 2).toLowerCase() + '/';
  if (normalized === '/') return '/';
  return normalized.replace(/\/+$/, '').toLowerCase();
}

/** Worktree choices of one repository: its main checkout first, then attached worktrees. */
export function repositoryWorktreePlaces(
  repository: WorkspaceRepository,
  mainLabel: string,
  worktreeLabel: string,
): Map<string, { label: string; main: boolean }> {
  const places = new Map<string, { label: string; main: boolean }>();
  for (const location of repository.locations.filter((item) => item.available && item.path)) {
    const main = location.worktrees.find((tree) => tree.path === location.path);
    places.set(location.path!, { label: main?.branch || mainLabel, main: true });
    for (const tree of location.worktrees) {
      if (tree.path !== location.path) {
        places.set(tree.path, { label: `${tree.branch || tree.name} · ${worktreeLabel}`, main: false });
      }
    }
  }
  return places;
}

/**
 * Builds deduplicated repository & worktree options across all business workspaces,
 * ordering favorite repositories first inside each workspace.
 */
export function buildBusinessRepositoryOptions(
  businessWorkspaces: readonly BusinessWorkspace[],
  labels: { mainCheckout: string; worktreeKind: string },
): BusinessRepositoryOption[] {
  const options: BusinessRepositoryOption[] = [];
  const seen = new Set<string>();
  for (const workspace of businessWorkspaces) {
    const repositories = [...workspace.repositories].sort((a, b) => Number(b.favorite) - Number(a.favorite));
    for (const repository of repositories) {
      const location = repository.locations.find((item) => item.available && item.path);
      if (!location) continue;
      for (const [path, place] of repositoryWorktreePlaces(repository, labels.mainCheckout, labels.worktreeKind)) {
        if (seen.has(path)) continue;
        seen.add(path);
        options.push({
          value: `custom:${path}`,
          label: place.main ? repository.name : `${repository.name} · ${place.label}`,
          detail: shortPath(displayPath(path)),
          worktree: !place.main,
          workspaceId: workspace.id,
          workspaceName: workspace.name,
          selection: {
            workspaceId: workspace.id,
            repositoryId: repository.id,
            directory: path,
            projectId: location.projectId,
            label: `${workspace.name} / ${repository.name}`,
          },
        });
      }
    }
  }
  return options;
}

export type LocalWorkspaceOptionsParams = {
  businessRepositoryOptions: readonly BusinessRepositoryOption[];
  availableProjects: readonly Pick<Project, 'id' | 'name' | 'path' | 'workspaceBacked'>[];
  workspaceValue?: string;
  customFolderPath?: string;
  /** Whether to include the `__home` option (true for WorkbenchLauncher, false for TeamLaunchDialog). */
  includeHome?: boolean;
  homeLabel?: string;
  renderIcon?: (kind: WorkspaceOptionIcon) => ReactNode;
};

/** Builds local project/business-workspace options without any `launcherOpen` short-circuit. */
export function buildLocalWorkspaceOptions({
  businessRepositoryOptions,
  availableProjects,
  workspaceValue = '',
  customFolderPath = '',
  includeHome = true,
  homeLabel = '',
  renderIcon,
}: LocalWorkspaceOptionsParams): WorkspaceSelectOption[] {
  const iconOf = (kind: WorkspaceOptionIcon) => renderIcon?.(kind);
  const list: WorkspaceSelectOption[] = [];

  if (includeHome) {
    list.push({
      value: '__home',
      label: homeLabel,
      iconKind: 'home',
      icon: iconOf('home'),
    });
  }

  for (let index = 0; index < businessRepositoryOptions.length; index += 1) {
    const item = businessRepositoryOptions[index];
    if (index === 0 || businessRepositoryOptions[index - 1].workspaceId !== item.workspaceId) {
      list.push({
        value: `group:${item.workspaceId}`,
        label: item.workspaceName,
        group: true,
        iconKind: 'package',
        icon: iconOf('package'),
      });
    }
    const kind: WorkspaceOptionIcon = item.worktree ? 'gitWorktree' : 'branch';
    list.push({
      value: item.value,
      label: item.label,
      detail: item.detail,
      parent: `group:${item.workspaceId}`,
      keywords: item.workspaceName,
      triggerLabel: item.label === item.workspaceName ? undefined : `${item.workspaceName} / ${item.label}`,
      iconKind: kind,
      icon: iconOf(kind),
    });
  }

  for (const project of availableProjects) {
    if (project.workspaceBacked && workspaceValue !== `project:${project.id}`) continue;
    list.push({
      value: `project:${project.id}`,
      label: project.name,
      detail: project.path ? shortPath(displayPath(project.path)) : undefined,
      iconKind: 'folder',
      icon: iconOf('folder'),
    });
  }

  const trimmedCustom = customFolderPath.trim();
  if (
    trimmedCustom &&
    !businessRepositoryOptions.some((option) => option.value === `custom:${trimmedCustom}`) &&
    !availableProjects.some(
      (project) =>
        (!project.workspaceBacked || workspaceValue === `project:${project.id}`) &&
        project.path &&
        normalizeLocalPath(project.path) === normalizeLocalPath(trimmedCustom) &&
        workspaceValue === `project:${project.id}`,
    )
  ) {
    list.push({
      value: `custom:${trimmedCustom}`,
      label: shortPath(displayPath(trimmedCustom)),
      detail: displayPath(trimmedCustom),
      iconKind: 'folder',
      icon: iconOf('folder'),
    });
  }

  return list;
}

export type RemoteWorkspaceOptionsParams = {
  targetName: string;
  remoteHomePath: string;
  availableRemoteProjects: readonly Pick<RemoteProject, 'id' | 'name' | 'path'>[];
  goneRemoteIds?: ReadonlySet<string> | null;
  customRemotePath?: string;
  homeLabel: string;
  goneNote: string;
  renderIcon?: (kind: WorkspaceOptionIcon) => ReactNode;
};

/** Builds remote host project options, sinking reported-missing folders to the bottom. */
export function buildRemoteWorkspaceOptions({
  targetName,
  remoteHomePath,
  availableRemoteProjects,
  goneRemoteIds,
  customRemotePath = '',
  homeLabel,
  goneNote,
  renderIcon,
}: RemoteWorkspaceOptionsParams): WorkspaceSelectOption[] {
  const iconOf = (kind: WorkspaceOptionIcon) => renderIcon?.(kind);
  const list: WorkspaceSelectOption[] = [
    {
      value: '__home',
      label: homeLabel,
      detail: `${targetName} · ${remoteHomePath}`,
      iconKind: 'home',
      icon: iconOf('home'),
    },
    ...availableRemoteProjects
      .filter((project) => project.path !== remoteHomePath && project.path !== customRemotePath)
      .map((project) => ({ project, gone: !!goneRemoteIds?.has(project.id) }))
      .sort((a, b) => Number(a.gone) - Number(b.gone))
      .map(({ project, gone }): WorkspaceSelectOption => ({
        value: `remote:${project.id}`,
        label: project.name,
        detail: project.path,
        note: gone ? goneNote : undefined,
        disabled: gone,
        iconKind: 'folder',
        icon: iconOf('folder'),
      })),
  ];

  if (customRemotePath) {
    list.push({
      value: `rpath:${customRemotePath}`,
      label: remoteBaseName(customRemotePath) || customRemotePath,
      detail: customRemotePath,
      iconKind: 'folder',
      icon: iconOf('folder'),
    });
  }

  return list;
}

export type WorkspaceSelectOptionsParams =
  | ({ remote: RemoteWorkspaceOptionsParams } & Partial<LocalWorkspaceOptionsParams>)
  | ({ remote?: null } & LocalWorkspaceOptionsParams);

/** Unified workspace selector option builder for both `WorkbenchLauncher` and `TeamLaunchDialog`. */
export function buildWorkspaceSelectOptions(params: WorkspaceSelectOptionsParams): WorkspaceSelectOption[] {
  if (params.remote) {
    return buildRemoteWorkspaceOptions(params.remote);
  }
  return buildLocalWorkspaceOptions(params as LocalWorkspaceOptionsParams);
}

/** Resolves a local `FilterSelect` value (`project:<id>` or `custom:<path>`) back to directory + projectId. */
export function resolveLocalWorkspaceSelection(
  value: string,
  params: {
    businessRepositoryOptions: readonly BusinessRepositoryOption[];
    availableProjects: readonly Pick<Project, 'id' | 'path'>[];
  },
): LocalWorkspaceTarget | null {
  if (!value || value === '__home' || value.startsWith('group:')) return null;
  if (value.startsWith('custom:')) {
    const directory = value.slice('custom:'.length).trim();
    if (!directory) return null;
    const repo = params.businessRepositoryOptions.find((option) => option.value === value);
    if (repo) {
      return {
        directory: repo.selection.directory,
        projectId: repo.selection.projectId,
        workspaceSelection: repo.selection,
      };
    }
    const normalized = normalizeLocalPath(directory);
    const project = params.availableProjects.find((item) => item.path && normalizeLocalPath(item.path) === normalized);
    return { directory, projectId: project?.id ?? null, workspaceSelection: null };
  }
  if (value.startsWith('project:')) {
    const id = value.slice('project:'.length);
    const project = params.availableProjects.find((item) => item.id === id);
    if (!project?.path?.trim()) return null;
    return { directory: project.path.trim(), projectId: project.id, workspaceSelection: null };
  }
  return null;
}

/** Finds the matching `FilterSelect` option value for a given local directory and optional projectId. */
export function findLocalWorkspaceValue(
  directory: string,
  projectId: string | null | undefined,
  params: {
    businessRepositoryOptions: readonly BusinessRepositoryOption[];
    availableProjects: readonly Pick<Project, 'id' | 'path' | 'workspaceBacked'>[];
  },
): string {
  const trimmed = directory.trim();
  if (!trimmed) return '';
  const targetKey = normalizeLocalPath(trimmed);

  const repoMatch = params.businessRepositoryOptions.find(
    (option) => normalizeLocalPath(option.selection.directory) === targetKey,
  );
  if (repoMatch) return repoMatch.value;

  if (projectId) {
    const byId = params.availableProjects.find(
      (project) => project.id === projectId && project.path && normalizeLocalPath(project.path) === targetKey,
    );
    if (byId) return `project:${byId.id}`;
  }

  const byPath = params.availableProjects.find(
    (project) => !project.workspaceBacked && project.path && normalizeLocalPath(project.path) === targetKey,
  );
  if (byPath) return `project:${byPath.id}`;

  return `custom:${trimmed}`;
}
