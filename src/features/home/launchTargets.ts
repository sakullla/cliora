import type { AdapterDescriptor } from '../../types/native';
import type { Project } from '../../types/launch';
import type { RemoteProject } from '../../types/remote';
import type { BusinessWorkspace, WorkspaceRepository } from '../../types/workspaces';
import { lastOpenedMs } from './relativeTime';

/** Everything the home page can start in, as its lists last read it. */
export type LaunchTargets = { projects: Project[]; workspaces: BusinessWorkspace[]; remoteProjects: RemoteProject[] };

/** A row can change where the task is written, never start it or replace its text. */
export type ComposeTarget = { place: string; tool: string; checkout?: string };

/** Match the workbench launcher. A missing CLI still offers installation. */
export function canCompose(tool: AdapterDescriptor | undefined): tool is AdapterDescriptor {
  return !!tool && tool.launchForm !== 'desktop' && tool.launch?.state !== 'unsupported';
}

/** One place of the composer: a business project's repository, a directory, a host folder or the home folder. */
export type ComposerPlace =
  | { kind: 'home' }
  | { kind: 'repository'; workspace: BusinessWorkspace; repository: WorkspaceRepository; path: string; projectId: string | null }
  | { kind: 'project'; project: Project }
  | { kind: 'remote'; project: RemoteProject };

const HOME_PLACE = 'home';
export const repositoryValue = (workspaceId: string, repositoryId: string) => `repo:${workspaceId}/${repositoryId}`;
export const directoryValue = (projectId: string) => `project:${projectId}`;
export const remoteValue = (projectId: string) => `remote:${projectId}`;

/** Every place that can start now, by the value its option has. A missing directory is repaired in the list, not chosen here. */
export function composerPlaces(targets: LaunchTargets, remoteTargetId: string): Map<string, ComposerPlace> {
  const places = new Map<string, ComposerPlace>();
  if (remoteTargetId !== 'local') {
    for (const project of targets.remoteProjects) if (project.targetId === remoteTargetId) places.set(remoteValue(project.id), { kind: 'remote', project });
    return places.set(HOME_PLACE, { kind: 'home' });
  }
  for (const workspace of targets.workspaces) for (const repository of [...workspace.repositories].sort((a, b) => Number(b.favorite) - Number(a.favorite))) {
    const location = repository.locations.find((item) => item.available && item.path);
    if (location) places.set(repositoryValue(workspace.id, repository.id), { kind: 'repository', workspace, repository, path: location.path!, projectId: location.projectId });
  }
  for (const project of targets.projects) if (project.available && project.path && !project.workspaceBacked) places.set(directoryValue(project.id), { kind: 'project', project });
  return places.set(HOME_PLACE, { kind: 'home' });
}

/** Where the last session started, so the next one only needs its task. */
export function recentPlace(places: Map<string, ComposerPlace>, projects: Project[]): string {
  const used = new Map(projects.map((project) => [project.id, lastOpenedMs(project.lastOpened) ?? 0]));
  let best = '';
  let latest = -1;
  for (const [value, place] of places) {
    const id = place.kind === 'project' ? place.project.id : place.kind === 'repository' ? place.projectId : null;
    // Without any record the first place listed is taken; the home folder only when there is nothing else.
    const stamp = place.kind === 'home' ? -1 : (id && used.get(id)) || 0;
    if (stamp > latest) { latest = stamp; best = value; }
  }
  return best || HOME_PLACE;
}
