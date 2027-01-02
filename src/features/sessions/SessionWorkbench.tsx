import { changedWorkspace, WORKSPACES_CHANGED } from '../workspaces/WorkspaceBrowser';
import { FOCUS_REFRESH_INTERVAL } from '../../lib/workspaceEvents';
import { describeReturnedReview } from './TwiglaneReviewResult';
import type { BusinessWorkspace, WorkspaceSelection, WorkspaceSessionContext } from '../../types/workspaces';
import { Fragment, Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MutableRefObject, type PointerEvent as ReactPointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { createPortal } from 'react-dom';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWebview, type DragDropEvent } from '@tauri-apps/api/webview';
import { open } from '@tauri-apps/plugin-dialog';
import { useLaunchSettings } from '../home/useLaunchSettings';
import { acp, agentTeam, getRemoteHostResults, getRemoteIdentity, localSessionPrompt, mobileRemote, native, nativeAvailable, onAcpDependencyChanged, onAcpEvent, SESSION_CLOSED_EVENT, SESSION_CREATED_EVENT, SESSION_GRID_EVENT, workbenchMeta } from '../../lib/native';
import type { TeamDetail, TeamListItem, TeamMemberRecord, TeamRecord, TeamRecoveryReport } from '../../types/team';
import type { WorkbenchEdit, WorkbenchSessionMetaPatch, WorkbenchSessionMetaRecord } from '../../types/workbenchMeta';
import { buildCloneTeamSeed, newLaunchMemory, seedLaunch, type TeamSeed } from '../team/launch/launchDraft';
import { TeamLaunchDialog } from '../team/TeamLaunchDialog';
import { isTeamActive } from '../team/teamModel';
import { useTeamList } from '../team/useTeamData';
import type { TeamStarts } from '../team/workspace/TeamMembers';
import { TeamWorkspace } from '../team/workspace/TeamWorkspace';
import { newTeamViewMemory, type TeamViewMemory } from '../team/workspace/workspaceModel';
import { buildBusinessRepositoryOptions, buildWorkspaceSelectOptions, type WorkspaceOptionIcon } from './workspaceOptions';
import { buildTeamCleanupCandidates, type WorktreeCleanupPort } from './worktreeCleanup';
import { useInboxDecisions } from './useInboxDecisions';
import { compareEdits, createWorkbenchWriter, editSessionMetadata, hydrateWorkbench, legacyWorkbenchData, restoreStars } from './workbenchPersistence';
import { mapSettled } from '../../lib/mapSettled';
import { contextExcerpt, redactContextText, safeTruncatePreservingSecrets, terminalHandoffExcerpt } from '../../lib/contextText';
import { beginAcpSend, endAcpSend } from './acp/acpQueue';
import { broadcastToCandidates, terminalBroadcastInput } from './compare/compareBroadcast';
import type { SavedAsset } from '../../lib/savedAsset';
import { SessionDistillDialog, type SessionDistillKind, type SessionDistillRequest } from './SessionDistillDialog';
import { QuickHandoffDialog, type QuickHandoffLaunchPayload, type QuickHandoffSource } from './QuickHandoffDialog';
import { buildAcpConversationSummary } from './acp/acpSummary';
import { normalizeSessionGridEvent, type PtyGridState, type SessionGridEvent } from '../../types/mobileRemote';
import { deleteAcpLaunchPreset, listAcpLaunchPresets, saveAcpLaunchPreset } from '../../lib/acpPresetsApi';
import { promptSecretTokens } from '../../lib/secretCommands';
import { type WindowChrome } from '../../components/WindowControls';
import { errorMessage, extractLaunchStage, formatFailure } from '../../lib/feedback';
import { displayPath, shortPath } from '../../lib/paths';
import { writeClipboard } from '../../lib/clipboard';
import { uiAdapterFor } from '../../adapters';
import { attachmentPastes } from '../../adapters/attachments';
import { confirmAction } from '../../lib/confirm';
import { altLabel, isEditableTarget, modLabel } from '../../lib/shortcut';
import type { FilterSelectOption } from '../../components/FilterSelect';
import { GuideDialog } from '../../components/GuideDialog';
import type { ToolSetup } from '../home/EnableTools';
import { Icon } from '../../components/Icon';
import { Button, IconButton } from '../../components/ui';
import { ToastPlacement } from '../../components/Toast';
import { ToolIcon, toolOptions } from '../../components/ToolIcon';
import type { GitRootInfo, LaunchEnvironmentSelection, LaunchMode, LaunchRequest, LaunchResult, LaunchSettings, Project, SavedWorkbenchSession, TwiglaneFeedbackPreview, TwiglaneReviewSignal, TwiglaneReviewState, WorkbenchCodeStatus, WorkbenchExit, WorkbenchGitContext, WorkbenchWorktree, WorkbenchOutput, WorkbenchRestoreCandidate, WorkbenchRestoreEvent, WorkbenchRestoreStage, WorkbenchSession, WorktreeBase, WorktreeBasePreview, WorktreeCleanupInspection, WorktreeCopySummary, WorktreeLaunchEvent, WorktreeLaunchIntent, WorktreeLaunchStage, WorktreeLedgerEntry, WorktreeMenuStatus } from '../../types/launch';
import { cappedLaunchMode, preferredLaunchMode } from '../../types/launch';
import { emptyEnvironmentSelection, extractSkippedProtectedKeys, formatSkippedProtectedKeysNotice, normalizeEnvironmentSelection } from '../../lib/envVars';
import type { PromptContext } from '../../types/prompts';
import { inferWorkspaceScope } from '../../lib/workspaceScope';
import { defaultAcpProtocol, hasAcpChat, launchInteraction, launchYoloSupport, type AdapterDescriptor } from '../../types/native';
import type { HistorySession } from '../../types/history';
import type { TerminalSemantics } from '../../adapters/contract';
import type { RemoteProject, RemoteTarget } from '../../types/remote';
import { SessionTitle, stableTitle } from './SessionTitle';
import { clearActivityGlyph, SessionTerminal, ActivityGlyph, backgroundScrollbackRows, cleanTerminalTitle, encodeBase64, keyboardMovedToField, popupOwnsFocus, publishActivityGlyph, type OutputChunk, type TerminalBridge, type TerminalHandle, type TerminalMatch } from './SessionTerminal';
import { PendingTerminalOutput } from './pendingOutput';
import { SessionActivityIcon } from './SessionActivityIcon';
import { SessionFind } from './SessionFind';
import { splitActivityGlyph } from './railTitle';
import type { TerminalTheme } from './terminalTheme';
import { useAppTheme } from '../../lib/useAppTheme';
import { TERMINAL_FONT_SIZE_DEFAULT, TERMINAL_FONT_SIZE_MAX, TERMINAL_FONT_SIZE_MIN, TERMINAL_LINE_HEIGHT, getTerminalPreferences, setTerminalCursorBlink, setTerminalDensity, setTerminalFontSize, setTerminalScrollSpeed, setTerminalSoundEnabled, setTerminalThemePreference, useTerminalPreferences, type TerminalDensity, type TerminalScrollSpeed, type TerminalThemePreference } from '../../lib/terminalPreferences';
import { commandActivityTone, commandReplacesTask, groupRailSessions, shortWaitLabel, type RailProjectPrefill, type RailSession, type RailStatusFilter, type SessionCommand, type SessionTone } from './railGroups';
import { PlaceLabel, SessionRail } from './SessionRail';
import { remoteSessionMayExist, sessionConfirmedEnded } from './sessionState';
import { buildAttentionSnapshot, completedTurns } from '../../lib/attention';
import { DEFAULT_SIDEBAR_WIDTH, FOLDED_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH, readSidebarWidth, storeSidebarWidth } from '../../lib/sidebarWidth';
import { notificationPreferences, type NotificationPreferences } from '../../types/attention';
import { reviewEvidenceVerified, taskBucketFor, taskStateFor, taskStateHintKey, taskStateLabelKey, type TaskEvidence, type TaskState } from './sessionTaskState';
import { commandHint, type TerminalCommandState } from './terminalCommandState';
import { archiveRemoteKey, disambiguateDirectoryLabels, isSessionArchived, lookupGitRoot, migrateCollapsedProjectKeys, normalizeRailDirectoryKey, placeParts, projectForSessionDirectory, promptName, railPlace, railTaskTitle, recordTitleFor, remapArchivedIds, reorderSubsetInPlace, resolveLocalRepoGroup, sessionNames } from './railTitle';
import { GlobalInboxPanel, GlobalInboxTrigger, type GlobalInboxItem } from './GlobalInboxPopover';
import { CompanionTerminalDrawer } from './CompanionTerminalDrawer';
import { TwiglaneDeliveryBanner } from './TwiglaneDeliveryBanner';
import type { CommandItem } from '../../components/CommandPalette';
import type { LaunchStage, Theme } from '../../types/domain';
import { WorktreeCloseDialog } from './WorktreeCloseDialog';
import { useWorktreeCleanup } from './useWorktreeCleanup';
import { sameInspection } from './worktreeInspection';
import { describeGridLayout, gridLayoutAvailable, TOPOLOGY_LABEL_KEY, WorkbenchGridPicker } from './grid/WorkbenchGrid';
import gridStyles from './grid/WorkbenchGrid.module.css';
import {
  addPaneToGrid,
  assignSessionToPane,
  ALL_GRID_TOPOLOGIES,
  clampGridRatio,
  closePaneFromGrid,
  cycleSwapGridPane,
  focusAdjacentPane,
  GRID_MIN_PANE_HEIGHT,
  GRID_MIN_PANE_WIDTH,
  hasGridRoom,
  normalizeGridState,
  openSessionsInGrid,
  paneGridPlacement,
  pruneGridSessions,
  readStoredGridLayout,
  remapGridSessionIds,
  resolveEffectiveGrid,
  setGridTopology,
  splitRatioBounds as gridSplitRatioBounds,
  writeStoredGridLayout,
  type GridDirection,
  type WorkbenchGridState,
  type WorkbenchGridTopology,
} from './grid/workbenchGridModel';
import { CompareWorkspace } from './compare/CompareWorkspace';
import { compareGroupListed, newCompareViewMemory, type CompareViewMemory, type SessionsRead } from './compare/compareWorkspaceModel';
import { StageHeader, type StageFrame } from './StageHeader';
import { resolveStageView, SESSIONS_VIEW, steppedSession, type StageView } from './stageView';
import { createDefaultCompareCandidates } from './compare/CompareLauncherPanel';
import {
  buildCompareGroupTitle,
  compareGridTopology,
  markCompareCandidateAdopted,
  markCompareCandidatesCleaned,
  readStoredCompareGroups,
  finishCompareCandidates,
  remapCompareGroupSessionIds,
  validateCompareLaunch,
  writeStoredCompareGroups,
  type CompareAdoptHandoff,
  type CompareCandidateRecord,
  type CompareCandidateSpec,
  type CompareGroup,
} from './compare/compareGroupModel';
import { searchOpenAcpSessions, type CrossSessionAcpMatch } from './acp/acpSearch';
import { attachmentPayload, composePromptWithContexts, stripFileReferences, stripImageReferences, submittedAttachmentText } from './acp/composerModel';
import { launchAttachmentBlock, type AttachmentTarget, type LaunchAttachment } from './useLauncherAttachments';
import { useRemoteIdentity } from '../../lib/remoteReads';
import { uploadDisplayName, useSessionUploads, type SessionUploadTask } from './sessionUploads';
import uploadStyles from './sessionUploads.module.css';
import { AcpConversation, type AcpConversationBridge, type AcpConversationHandle, type AcpFindMatch, type AcpInspectorSummary } from './AcpConversation';
import type { AcpPresetStore, AcpServerDraft } from './acpPresetModel';
import { readTaskStars, TaskHandoffDialog, writeTaskStars } from './TaskCenter';
import { readLastLaunchTool, readProjectChoice, rememberLaunchTool, writeProjectChoice, type LauncherPrefillRequest } from './projectLaunchChoice';
import { publishLiveSessions } from './liveSessions';
import type { TaskEntry } from './taskCenterModel';
import { visibleMessageText } from './acp/acpView';
import { searchWords } from '../../components/MatchedText';
import { finishedPlanLabel } from './acp/timelineModel';
import { WorkbenchLauncher, type LauncherQuickProject, type QuickProjectDirectory } from './WorkbenchLauncher';
import { acpIsLive, acpRow, acpTurnActive } from './acpSession';
import { acpInboxRequests, createAcpStore, type AcpInboxRequest, type AcpSummary } from './acpStore';
import { releaseAcpMedia, retainAcpMedia } from './acp/acpMediaCache';
import { AcpRepositoryRootContext, repositoryRootOf } from './acp/repositoryPath';
import {
  ACP_DRAFT_ATTACHMENTS_MOVED_EVENT,
  clearAcpDraft,
  clearUnsavedAcpDraftAttachments,
  remapAcpDraft,
  writeAcpDraft,
} from './acp/acpDraftStorage';
import { launchInitialSettings, readAcpConfigCatalog } from './acp/acpConfigCatalog';
import { isAcpDetailChord, readAcpDetail, toggleAcpDetail } from './acp/acpDetailContext';
import { clearDiffComments, remapDiffComments } from './acp/diffCommentsModel';
import { clearDiffKept, remapDiffKept } from './acp/diffKeptModel';
import { acpDisplayVars, acpNoticeAllowed, acpNoticeChime, acpNoticeEdge, acpZoomAction, type AcpNoticeState } from './acp/acpDisplay';
import { WorkbenchMenu } from './WorkbenchMenu';
import { buildConversationTargetMenu, buildSessionRowMenu, buildStageMoreMenu, type ConversationTargetCallbacks, type WorkbenchMenuNode } from './workbenchMenuModel';
import {
  buildCloneAcpRequest,
  buildCloneEndpointOptions,
  buildCloneTerminalRequest,
  insertAfterInArrangement,
  isEndpointSession,
  resolveEndpointId,
} from './sessionClone';
import { readAcpContextTarget, type AcpContextActions } from './acp/acpContextTarget';
import type {
  AcpAttachment,
  AcpCustomAgentSummary,
  AcpEndpointSummary,
  AcpEvent,
  AcpInitialSetting,
  AcpMcpServer,
  AcpProtocolPreference,
  AcpSessionEnvironment,
  AcpSessionSnapshot,
  CustomAgentLaunchOptions,
  AcpSystemPromptMode,
  EndpointLaunchOptions,
} from '../../types/acp';
import { WorkbenchComposer } from './WorkbenchComposer';
import { TerminalAppearance } from './TerminalAppearance';
import { WorkbenchShortcuts } from './WorkbenchShortcuts';
import { ensureRemoteProject, lastRemoteDir, missingRemoteProjects, rememberRemoteDir, rememberedRemoteDir, remoteStartPath, useRemoteFolderPicker } from '../remote/remoteLaunch';
import type { MobileHandoffTarget } from '../remote/mobileRemoteHelpers';
import { requestWriteRecovery, useWriteRecoveryNeeded } from '../remote/writeReceipts';
const RemoteSshSettings = lazy(() => import('../settings/GeneralSettings').then((m) => ({ default: m.RemoteSshSettings })));
import styles from './SessionWorkbench.module.css';

import { isAcpLaunch, recentResumePlan, workbenchSessionId, type WorkbenchFailure, type RemoteWorkbenchIntent } from './workbenchLaunch';

type WorkbenchFindMatch = { kind: 'terminal'; match: TerminalMatch } | { kind: 'acp'; match: AcpFindMatch };

function subscribeVisibility(notify: () => void): () => void {
  document.addEventListener('visibilitychange', notify);
  return () => document.removeEventListener('visibilitychange', notify);
}
const documentVisible = () => document.visibilityState !== 'hidden';

function sameDirectory(left: string, right: string): boolean {
  const norm = (value: string) => displayPath(value).replace(/\\/g, '/').replace(/\/+$/, '');
  return norm(left) === norm(right) || norm(left).toLowerCase() === norm(right).toLowerCase();
}

/** Whether `child` is `root` itself or lies inside it. A sibling such as `repo-other`
 *  never matches `repo`, so a running session guard cannot pass for the wrong checkout. */
function withinDirectory(root: string, child: string): boolean {
  const norm = (value: string) => {
    const clean = value.replace(/\\/g, '/').replace(/\/+$/, '');
    return /^[a-zA-Z]:/.test(clean) ? clean.toLowerCase() : clean;
  };
  const base = norm(root);
  const target = norm(child);
  if (!base || !target) return false;
  return target === base || target.startsWith(base + '/');
}

/** One explicit worktree creation or prepare retry the user is waiting for.
 *  It is a progress notice, not a task store: nothing else is persisted. */
type WorktreeOperation = {
  operationId: string;
  stage: WorktreeLaunchStage;
  worktreePath: string | null;
  branch: string | null;
  sessionId: string | null;
  error: string | null;
  /** Repeated when a creation failed before any worktree existed. */
  request: LaunchRequest;
  /** A prepare retry reuses an existing worktree: it never reports `creating` again. */
  retry: boolean;
  /** The stage that was running when the operation failed, so the steps can show where. */
  failedAt: WorktreeLaunchStage | null;
  /** The repository has a setup command. Without one the setup step is not shown:
   *  native still reports a momentary `preparing`, which then reads as starting. */
  prepare: boolean;
  /** Bounded streaming stdout/stderr lines from the prepare command (R1). */
  logs?: string[];
  /** Declarative ignored-file copy summary emitted before prepare runs (R1). */
  copySummary?: WorktreeCopySummary | null;
};
const WORKTREE_STAGE_RANK: Record<WorktreeLaunchStage, number> = { creating: 0, preparing: 1, starting: 2, succeeded: 3, failed: 4 };
type WorktreeStep = 'creating' | 'preparing' | 'starting';
type WorktreeStepState = 'done' | 'active' | 'failed' | 'pending';

function worktreeSteps(operation: WorktreeOperation): WorktreeStep[] {
  return operation.prepare ? ['creating', 'preparing', 'starting'] : ['creating', 'starting'];
}

/** The step an operation is on, or failed at. A failure without a recorded stage is
 *  placed by what exists: no worktree means creation failed, an existing one means
 *  the setup command (or, without one, the start) did. */
function worktreeCurrentStep(operation: WorktreeOperation): WorktreeStep {
  const failed = operation.stage === 'failed';
  let at: WorktreeLaunchStage = failed ? (operation.failedAt ?? 'creating') : operation.stage;
  if (failed && (at === 'failed' || at === 'succeeded' || (at === 'creating' && operation.worktreePath))) at = operation.worktreePath ? 'preparing' : 'creating';
  if (at === 'preparing' && !operation.prepare) return 'starting';
  return at === 'succeeded' || at === 'failed' ? 'starting' : at;
}

/** Visual progress of one creation. */
function worktreeStepStates(operation: WorktreeOperation): WorktreeStepState[] {
  const steps = worktreeSteps(operation);
  if (operation.stage === 'succeeded') return steps.map(() => 'done');
  const failed = operation.stage === 'failed';
  const index = steps.indexOf(worktreeCurrentStep(operation));
  return steps.map((_, step) => step < index ? 'done' : step === index ? (failed ? 'failed' : 'active') : 'pending');
}

/**
 * The launch request an interactive ACP login uses: the same tool, target and
 * directory as the conversation, a normal mode and no prompt. The confirmation
 * dialog previews exactly this request, and the launch itself sends it, so the
 * program, arguments and directory shown are the ones that run.
 */
function terminalLoginRequest(session: WorkbenchSession): LaunchRequest {
  return {
    toolId: session.toolId,
    projectId: session.projectId,
    sessionId: null,
    mode: 'normal',
    acpTerminalLogin: true,
    directory: session.directory || null,
    worktreeIntent: 'given',
    initialPrompt: null,
    resumeLatest: false,
    interaction: 'terminal',
  };
}

/**
 * A closed history dialog names the list it no longer needs: the agent is asked
 * to withdraw that request (`$/cancel_request`) instead of it waiting for the
 * deadline. Only this conversation's own `session/list` requests are touched.
 */
async function cancelHistoryRequests(sessionId: string) {
  try {
    const waiting = await acp.outgoingRequests(sessionId);
    for (const request of waiting) {
      if (request.method !== 'session/list') continue;
      await acp.cancelRequest(sessionId, request.id).catch(() => undefined);
    }
  } catch {
    // The dialog is already closed; a failed withdrawal changes nothing for it.
  }
}

function newWorktreeOperationId(): string {  return 'wt-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}

/** A remote session's library prompts come from that host. `null` means the host is not known yet. */
export function libraryHostId(projectId: string | null | undefined, remoteProjects: RemoteProject[]): string | null {
  if (!projectId?.startsWith('remote:')) return 'local';
  return remoteProjects.find((item) => `remote:${item.id}` === projectId)?.targetId ?? null;
}

/** How long a host the reader has left may go on connecting (ms). */
const LEFT_HOST_GRACE = 5_000;
/** A host that answered before gets this long (ms) before the launcher says it is connecting. */
const KNOWN_HOST_QUIET = 400;
const MAC = /Mac/i.test(navigator.platform || navigator.userAgent);

function readStoredEndedCollapsed(): boolean {
  try { return localStorage.getItem('cliora:workbench-ended-collapsed') === 'true'; }
  catch { return false; }
}

const PROJECT_COLLAPSED_KEY = 'cliora:workbench-project-collapsed';
function readStoredCollapsedProjects(): Set<string> {
  try {
    const raw = localStorage.getItem(PROJECT_COLLAPSED_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((item): item is string => typeof item === 'string' && item.length > 0));
  } catch {
    return new Set();
  }
}
function writeStoredCollapsedProjects(keys: ReadonlySet<string>) {
  try {
    if (keys.size === 0) localStorage.removeItem(PROJECT_COLLAPSED_KEY);
    else localStorage.setItem(PROJECT_COLLAPSED_KEY, JSON.stringify([...keys]));
  } catch { /* Storage is optional. */ }
}

const ARCHIVED_SESSIONS_KEY = 'cliora:workbench-archived-sessions';
const ARCHIVED_COLLAPSED_KEY = 'cliora:workbench-archived-collapsed';
function readStoredArchivedSessions(): Set<string> {
  try {
    const raw = localStorage.getItem(ARCHIVED_SESSIONS_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((item): item is string => typeof item === 'string' && item.length > 0));
  } catch {
    return new Set();
  }
}
function writeStoredArchivedSessions(keys: ReadonlySet<string>) {
  try {
    if (keys.size === 0) localStorage.removeItem(ARCHIVED_SESSIONS_KEY);
    else localStorage.setItem(ARCHIVED_SESSIONS_KEY, JSON.stringify([...keys]));
  } catch { /* Storage is optional; degrade to in-memory silently. */ }
}
/** Comparisons without a session: one line until the user opens it. */
const CLOSED_COMPARES_KEY = 'cliora:workbench-closed-compares-collapsed';
function readStoredClosedCompares(): boolean {
  try { return localStorage.getItem(CLOSED_COMPARES_KEY) !== 'false'; } catch { return true; }
}

function readStoredArchivedCollapsed(): boolean {
  try { return localStorage.getItem(ARCHIVED_COLLAPSED_KEY) !== 'false'; }
  catch { return true; }
}
function writeStoredArchivedCollapsed(collapsed: boolean) {
  try { localStorage.setItem(ARCHIVED_COLLAPSED_KEY, String(collapsed)); }
  catch { /* Storage is optional. */ }
}

function toggleInSet(current: Set<string>, id: string, present: boolean): Set<string> {
  if (current.has(id) === present) return current;
  const next = new Set(current);
  if (present) next.add(id); else next.delete(id);
  return next;
}

/**
 * The session that takes the selection when `closed` leave the list, the way closing a tab
 * hands focus to its neighbour: the next one in list order, else the previous one. A list
 * filtered down to nothing falls back to the remaining sessions, a running one first.
 */
function selectionAfterClose(current: string | null, closed: ReadonlySet<string>, order: readonly string[], remaining: readonly WorkbenchSession[]): string | null {
  if (current && !closed.has(current)) return current;
  const index = current ? order.indexOf(current) : -1;
  if (index >= 0) {
    for (let next = index + 1; next < order.length; next += 1) if (!closed.has(order[next])) return order[next];
    for (let previous = index - 1; previous >= 0; previous -= 1) if (!closed.has(order[previous])) return order[previous];
  }
  const rest = remaining.filter((item) => !closed.has(item.id));
  return rest.find((item) => item.running)?.id ?? rest[0]?.id ?? null;
}

/** Rail display preferences. Only ids and states: never a prompt, a path or a review body. */
type RailArrangement = {
  pinned: string[];
  order: string[];
};
const RAIL_ARRANGE_KEY = 'cliora:workbench-rail-arrange';
/** Pure-frontend custom session display names, keyed by session id (R4, ADR-1). */
const SESSION_NAMES_KEY = 'cliora:workbench-session-names';
const SESSION_NAME_MAX_CHARS = 120;
/** Ranks kept for sessions that are not on screen (waiting for a restore) are capped here. */
const RAIL_ORDER_LIMIT = 200;

function readStoredSessionNames(): Record<string, string> {
  try {
    const raw = localStorage.getItem(SESSION_NAMES_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const clean: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof key === 'string' && key && typeof value === 'string' && value.trim()) {
        clean[key] = value.trim().slice(0, SESSION_NAME_MAX_CHARS);
      }
    }
    return clean;
  } catch {
    return {};
  }
}

function writeStoredSessionNames(names: Record<string, string>) {
  try {
    if (Object.keys(names).length === 0) localStorage.removeItem(SESSION_NAMES_KEY);
    else localStorage.setItem(SESSION_NAMES_KEY, JSON.stringify(names));
  } catch { /* Storage is optional; degrade to in-memory silently. */ }
}

/** Carry ranks across a restore: each restored session takes its old id's place. A new id
 *  that was already ranked (listed before the report arrived) gives up that later slot only
 *  when its old id is still present to replace it, so repeated remaps stay idempotent. */
export function remapArrangement(current: RailArrangement, restored: Record<string, string>): RailArrangement {
  const remap = (ids: string[]) => {
    const present = new Set(ids);
    const superseded = new Set(
      Object.entries(restored)
        .filter(([oldId, newId]) => oldId !== newId && present.has(oldId))
        .map(([, newId]) => newId),
    );
    const mapped = ids
      .map((id) => restored[id] ?? (superseded.has(id) ? null : id))
      .filter((id): id is string => id !== null);
    return mapped.filter((id, index) => mapped.indexOf(id) === index);
  };
  return { ...current, pinned: remap(current.pinned), order: remap(current.order) };
}

/** The session the user last had selected; a restore maps it to its new id. */
function readStoredSelection(targetId = 'local'): string | null {
  try {
    return localStorage.getItem(`cliora:workbench-selected:${encodeURIComponent(targetId)}`)
      ?? (targetId === 'local' ? localStorage.getItem('cliora:workbench-selected') : null);
  } catch { return null; }
}

/** Native skips a saved record whose id is already live (`restore_with` keeps `!live`), and a
 *  launch writes the record with the session's own id. The view must agree, or a session started
 *  before the workbench opened leaves a "waiting to restore" row that nothing can clear.
 *  A record with another id still describes the same terminal when the directory, the CLI and the
 *  start time (the store's own 2 s precision window) match a running session. */
function savedRecordIsLive(saved: SavedWorkbenchSession, sessions: WorkbenchSession[]): boolean {
  return sessions.some((session) => {
    if (session.projectId?.startsWith('remote:')) return false;
    if (session.id === saved.id) return true;
    // A record that names its native session has an exact identity: a shared
    // directory and a close start time must not make it look like that terminal.
    if (saved.nativeId) return false;
    if (!session.running || session.toolId !== saved.toolId || !sameDirectory(session.directory, saved.directory)) return false;
    const started = session.startedAt ?? 0;
    return started > 0 && started >= saved.startedAt - 2000 && started <= saved.startedAt + 2000;
  });
}

/** One saved record on screen before it becomes a real session again. */
type RestoreRow = {
  saved: SavedWorkbenchSession;
  stage: 'queued' | 'discovering' | 'starting' | 'failed';
  detail: string;
  candidates: WorkbenchRestoreCandidate[];
};

/** Stage order inside one restore: a repeat or a late event never moves a row backwards. */
const RESTORE_STAGE_RANK: Record<WorkbenchRestoreStage, number> = { discovering: 1, starting: 2, restored: 3, failed: 3 };

function readRailArrangement(): RailArrangement {
  try {
    const raw = JSON.parse(localStorage.getItem(RAIL_ARRANGE_KEY) ?? '') as Partial<RailArrangement> | null;
    if (raw && Array.isArray(raw.pinned) && Array.isArray(raw.order)) {
      return {
        pinned: raw.pinned.filter((id) => typeof id === 'string'),
        order: raw.order.filter((id) => typeof id === 'string'),
      };
    }
  } catch { /* Storage is optional. */ }
  return { pinned: [], order: [] };
}


function formatDuration(startedAt: number | undefined, now: number): string {
  if (!startedAt || startedAt <= 0 || now < startedAt) return '';
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`;
}

let sharedAudioCtx: AudioContext | null = null;
let lastChimeAt = 0;

function playWorkbenchChime(kind: 'bell' | 'exit') {
  const now = performance.now();
  if (now - lastChimeAt < 350) return;
  lastChimeAt = now;
  try {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return;
    if (!sharedAudioCtx) sharedAudioCtx = new Ctx();
    if (sharedAudioCtx.state === 'suspended') void sharedAudioCtx.resume().catch(() => {});
    const t0 = sharedAudioCtx.currentTime;
    const osc = sharedAudioCtx.createOscillator();
    const gain = sharedAudioCtx.createGain();
    osc.type = 'sine';
    if (kind === 'bell') {
      osc.frequency.setValueAtTime(587.33, t0);
      osc.frequency.exponentialRampToValueAtTime(880, t0 + 0.09);
    } else {
      osc.frequency.setValueAtTime(523.25, t0);
      osc.frequency.exponentialRampToValueAtTime(659.25, t0 + 0.11);
    }
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(0.06, t0 + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.22);
    osc.connect(gain);
    gain.connect(sharedAudioCtx.destination);
    osc.start(t0);
    osc.stop(t0 + 0.23);
  } catch { /* Audio is unavailable in restricted contexts. */ }
}

type MenuState = (
  | { kind: 'session'; sessionId: string; x: number; y: number; besideId: string | null }
  /** Unified top-bar ⋯ menu for both ACP conversations and terminal sessions. */
  | { kind: 'stage'; sessionId: string; x: number; y: number }
  | { kind: 'terminal'; sessionId: string; x: number; y: number; hasSelection: boolean; selection: string; findSelection: string; surface: boolean }
  /** Right-click on a conversation: what acts on its text, then on the part clicked
   *  (ADR-6), then the session menu. The part's actions are read when the menu opens. */
  | { kind: 'conversation'; sessionId: string; x: number; y: number; selection: string; target: AcpContextActions | null }
) & {
  /** The control the menu was opened from, when it had one. Closing the menu gives the
   *  keyboard back to it, the same way a popup returns focus to its trigger. */
  trigger: HTMLElement | null;
};

const MENU_ITEM = '[role="menuitem"]:not(:disabled), [role="menuitemradio"]:not(:disabled)';
/** A repository can carry hundreds of worktrees. The menu filters once the list is long, renders a
 *  bounded slice and reads Git status only for the rows it shows; the dialog pages its list. */
const WORKTREE_FILTER_MIN = 8;
const WORKTREE_MENU_LIMIT = 30;
const LEDGER_FILTER_MIN = 6;
const LEDGER_PAGE = 60;
const FIND_SELECTION_PREVIEW_MAX = 16;

function findSelectionPreview(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  const chars = Array.from(clean);
  return chars.length > FIND_SELECTION_PREVIEW_MAX
    ? `${chars.slice(0, FIND_SELECTION_PREVIEW_MAX).join('')}…`
    : clean;
}

/** One notice for everything a launch has to say: a later notice replaces the one before it. */
const noticeLines = (...lines: string[]) => lines.filter(Boolean).join('\n');

/** Every whitespace-separated term must appear in one of the fields (case-insensitive). */
function matchesQuery(query: string, ...fields: Array<string | null | undefined>): boolean {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return true;
  const haystack = fields.filter(Boolean).join('\n').toLowerCase().replace(/\\/g, '/');
  return terms.every((term) => haystack.includes(term.replace(/\\/g, '/')));
}

/** The current checkout first, then the rest in Git's order; filtered, then bounded. */
/** `hits` counts real matches only; the current checkout is kept on top even when it does not match. */
function menuWorktrees(trees: WorkbenchWorktree[], query: string): { shown: WorkbenchWorktree[]; matched: number; hits: number } {
  const ordered = [...trees.filter((tree) => tree.current), ...trees.filter((tree) => !tree.current)];
  const matched = ordered.filter((tree) => tree.current || matchesQuery(query, tree.name, tree.branch, tree.path));
  const hits = matched.filter((tree) => matchesQuery(query, tree.name, tree.branch, tree.path)).length;
  return { shown: matched.slice(0, WORKTREE_MENU_LIMIT), matched: matched.length, hits };
}

/** Last path segment, used to name a repository in the worktree dialog. */
/**
 * A directory label that gives way from the left: the parent folders fold first, then the shared
 * head of the folder name, so the end that tells sibling checkouts apart stays readable.
 */
function PathLabel({ text }: { text: string }) {
  const cut = Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\')) + 1;
  const name = text.slice(cut);
  if (!cut || !name) return <PlaceLabel text={text} parts={placeParts([text]).get(text)} />;
  return <><span className={styles.pathParent}>{text.slice(0, cut)}</span><span className={styles.pathName}><PlaceLabel text={name} parts={placeParts([name]).get(name)} /></span></>;
}

function folderName(path: string): string {
  const parts = displayPath(path).split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}
/** 等不到 accepted/rejected 的期限：超过它只能显示"打开结果未知"。 */
const REVIEW_UNKNOWN_MS = 10_000;
/** 协议里的稳定错误码到界面文案。未知码回退到通用说明，不显示后端原始文本。 */
const REVIEW_REASON_KEYS: Record<string, string> = {
  session_unknown: 'sessions.reviewCodeSessionUnknown',
  target_changed: 'sessions.reviewTargetChanged',
  remote_review_restart: 'sessions.reviewRemoteRestart',
  cancelled: 'sessions.reviewCancelled',
  busy: 'sessions.reviewRemoteBusy',
  invalid_baseline: 'sessions.reviewInvalidBaseline',
  remote_session: 'sessions.reviewCodeRemoteSession',
  invalid_path: 'sessions.reviewCodeInvalidPath',
  not_a_worktree: 'sessions.reviewCodeNotAWorktree',
  git_missing: 'sessions.reviewCodeGitMissing',
  open_failed: 'sessions.reviewCodeOpenFailed',
  output_too_large: 'sessions.reviewCodeOutputTooLarge',
  path_too_long: 'sessions.reviewCodePathTooLong',
  read_failed: 'sessions.reviewCodeReadFailed',
  malformed_request: 'sessions.reviewCodeMalformedRequest',
  unsupported_version: 'sessions.reviewCodeUnsupportedVersion',
};
function reviewReasonText(t: (key: string) => string, code: string | null | undefined): string {
  return t(code && REVIEW_REASON_KEYS[code] ? REVIEW_REASON_KEYS[code] : 'sessions.reviewCodeUnknown');
}

function reviewResultKey(review: TwiglaneReviewState): string {
  return `${review.reviewId}:${review.resultRevision ?? 0}`;
}

/** The rail's own actions; the memoised list keeps their identity and reads the latest ones. */
const EMPTY_OPEN_NATIVE_IDS: ReadonlySet<string> = new Set();

type RailHandlers = {
  onOpenCompare: (groupId: string) => void;
  onFocusCompare: (groupId: string) => void;
  onOpenTeam: (teamId: string, memberId?: string) => void;
  onCreateTeam: () => void;
  onFocusTeamGrid: (teamId: string, sessionIds: string[]) => void;
  onRecoverTeam: (teamId: string, memberIds?: string[]) => void;
  onCloneTeam: (team: TeamListItem) => void;
  onDeleteTeam: (team: TeamListItem) => void;
  onStartMember: (teamId: string, memberId: string) => void;
  onSelect: (id: string, focusTerminal?: boolean) => void;
  onNewSession: () => void;
  onNewSessionForProject: (prefill: RailProjectPrefill) => void;
  onOpenMenu: (session: WorkbenchSession, x: number, y: number, trigger?: HTMLElement | null) => void;
  onRemove: (session: WorkbenchSession) => void;
  onClearEnded: () => void;
  onClearArchived: () => void;
  onBatchArchive: (targets: WorkbenchSession[], archived: boolean) => void;
  onToggleSlim: () => void;
  onToggleProjectGroup: (groupKey: string) => void;
  onReorder: (group: string, ids: string[]) => void;
  onCommitRename: (id: string, name: string) => void;
  onCancelRename: () => void;
};


function firstTaskLine(text: string | null | undefined): string | null {
  const line = text?.split(/\r?\n/).map((item) => item.trim()).find(Boolean);
  return line || null;
}

/** Why the host in use cannot be reached, from the failures the workbench already sees. */
export type WorkbenchHostIssue = { targetId: string; detail: string };
/** What the shell needs to know about the session list: `docked` when there is one to show in the sidebar. */
export type WorkbenchRailLayout = { docked: boolean; focus: boolean };

/** Per-pane upload feedback for a remote session: an n/m progress badge or a
    failure banner whose retry re-runs the same dropped inputs. */
function SessionUploadNotice({ task, progressLabel, progressText, failedTitle, retryLabel, dismissLabel, onRetry, onDismiss }: {
  task: SessionUploadTask;
  progressLabel: string;
  progressText: string;
  failedTitle: string;
  retryLabel: string;
  dismissLabel: string;
  onRetry: () => void;
  onDismiss: () => void;
}) {
  if (task.phase === 'uploading') {
    return <div className={`${uploadStyles.notice} ${uploadStyles.progress}`} role="status" title={task.names.join('、')} aria-label={progressLabel}><Icon name="upload" size={12} /><span>{progressText}</span></div>;
  }
  return <div className={`${uploadStyles.notice} ${uploadStyles.failure}`} role="alert">
    <div className={uploadStyles.failureCopy}><strong>{failedTitle}</strong><span className={uploadStyles.failureDetail} title={task.error}>{task.error}</span></div>
    <div className={uploadStyles.failureActions}>
      <Button variant="primary" size="sm" onClick={onRetry} icon={<Icon name="refresh" size={13} />}>{retryLabel}</Button>
      <IconButton size="sm" icon={<Icon name="close" size={14} />} aria-label={dismissLabel} onClick={onDismiss} />
    </div>
  </div>;
}

/** A forgotten conversation's draft attachments go with it (ADR-6). */
function forgetDraftAttachments(id: string) {
  clearUnsavedAcpDraftAttachments(id);
  void acp.deleteDraftAttachments(id).catch(() => {});
}

/** A restored conversation's new id takes over the attachments its draft kept, unless
 *  it already keeps some of its own. */
async function moveDraftAttachments(fromId: string, toId: string) {
  try {
    const kept = await acp.draftAttachments(fromId);
    if (!kept.length) return;
    const present = await acp.draftAttachments(toId);
    if (!present.length) await acp.setDraftAttachments(toId, kept);
    await acp.deleteDraftAttachments(fromId);
    if (!present.length) window.dispatchEvent(new CustomEvent(ACP_DRAFT_ATTACHMENTS_MOVED_EVENT, { detail: toId }));
  } catch {
    // Kept under the old id; nothing is lost.
  }
}

const EMPTY_COMMAND_ITEMS: CommandItem[] = [];
const EMPTY_REMOTE_TARGETS: RemoteTarget[] = [];
const NO_TEAM_STARTS: TeamStarts = { busy: new Set(), errors: {} };

export function SessionWorkbench({ active, tools, remoteSshEnabled = false, agentTeamsEnabled = false, agentTeamsAutoResume = false, remoteTargetId = 'local', syncedRemoteTargets = EMPTY_REMOTE_TARGETS, onRemoteTargetChange, focusSessionId, focusToken, reviewSignal = null, feedback = null, onFeedbackChange, failure, onFailure, onOpenHome, onManageTools, toolSetup, onOpenRecords, onOpenLibrary, onOpenSaved, onOpenTool, onOpenMobileHandoff, onAdoptCompareCandidate, theme, onThemeChange, paletteOpen = false, onTogglePalette, onRegisterPaletteCommands, remoteIntent, launcherPrefill = null, teamPrefill = null, railHost = null, railSlim = false, onToggleRailSlim, onRailLayout, onHostIssue, onLiveCountChange, onAttentionCountChange, railToggleRef, sessionTitleRef, windowChrome = null, captionSlotRef, notifications }: {
  remoteIntent?: RemoteWorkbenchIntent | null;
  /** Home-to-Workbench launcher prefill request (e.g. "New Worktree thread", R1). */
  launcherPrefill?: (LauncherPrefillRequest & { token: number }) | null;
  /** The home page asked for a team; a new token is a new request. */
  teamPrefill?: (TeamSeed & { token: number }) | null;
  /** The native window frame; set, the session title bar is also the window's title bar. */
  windowChrome?: WindowChrome | null;
  /** Receives the title-bar slot where the app places the window's caption buttons. */
  captionSlotRef?: (node: HTMLElement | null) => void;
  /** Saved notification policy; undefined reads as the defaults. */
  notifications?: NotificationPreferences;
  /** Unified app theme & update callback (R2 single-source theme sync). */
  theme?: Theme;
  onThemeChange?: (theme: Theme) => void;
  /** Unified app CommandPalette state & command registration (R2 single-track Cmd+K). */
  paletteOpen?: boolean;
  onTogglePalette?: () => void;
  onRegisterPaletteCommands?: (commands: CommandItem[]) => void;
  /** The slot in the app sidebar that shows the list. Null keeps the list behind the title bar's switcher. */
  railHost?: HTMLElement | null;
  /** A folded sidebar shows session icons only. */
  railSlim?: boolean;
  onToggleRailSlim?: () => void;
  onRailLayout?: (layout: WorkbenchRailLayout) => void;
  /** Reports a broken connection to the host in use, and null once it works again. */
  onHostIssue?: (issue: WorkbenchHostIssue | null) => void;
  /**
   * How many sessions, on any host, hold something to handle or look at: the sessions behind the
   * global inbox, each counted once. Called with the first count above zero and on every change,
   * also while another page is on screen, and with 0 when the workbench unmounts.
   */
  onAttentionCountChange?: (count: number) => void;
  onLiveCountChange?: (count: number) => void;
  /** The sidebar toggle calls this so focus mode is left before the sidebar folds. */
  railToggleRef?: MutableRefObject<(() => void) | null>;
  /** Lets the command palette name running sessions while another page is open; '' when a session has no title. */
  sessionTitleRef?: MutableRefObject<((id: string) => string) | null>;
  active: boolean;
  tools: AdapterDescriptor[];
  remoteSshEnabled?: boolean;
  /** The opt-in switch. Off, nothing here offers or reads teams. */
  agentTeamsEnabled?: boolean;
  agentTeamsAutoResume?: boolean;
  remoteTargetId?: string;
  /** Hosts the shell already loaded. The workbench list starts empty, and must not treat that gap as "no such host". */
  syncedRemoteTargets?: RemoteTarget[];
  onRemoteTargetChange?: (targetId: string) => void;
  focusSessionId: string | null;
  focusToken: number;
  /** A routed cliora://review receipt for one session; a new token means re-read it. */
  reviewSignal?: TwiglaneReviewSignal | null;
  /** One received feedback-v1 batch, already validated and staged by native. Preview only. */
  feedback?: TwiglaneFeedbackPreview | null;
  /** Replaces or clears the preview after a send, a cancel or an expiry. */
  onFeedbackChange?: (feedback: TwiglaneFeedbackPreview | null) => void;
  failure: WorkbenchFailure | null;
  onFailure: (failure: WorkbenchFailure | null) => void;
  onOpenHome: () => void;
  onManageTools: () => void;
  toolSetup: ToolSetup;
  onOpenRecords?: () => void;
  onOpenLibrary?: () => void;
  /** Opens a prompt, memory or Skill that was just saved from a session. */
  onOpenSaved?: (asset: SavedAsset) => void;
  onOpenTool?: (toolId: string, resource?: 'config' | 'skills') => void;
  /** Opens the lightweight "Continue on phone" handoff dialog targeting the given session. */
  onOpenMobileHandoff?: (target?: MobileHandoffTarget) => void;
  /** Optional handoff hook invoked when a Compare Group candidate is adopted (connects to R1 Git merge/commit/PR). */
  onAdoptCompareCandidate?: (handoff: CompareAdoptHandoff) => void;
}) {
  const { t, i18n } = useTranslation();
  const writeRecoveryNeeded = useWriteRecoveryNeeded(remoteTargetId);
  const windowVisible = useSyncExternalStore(subscribeVisibility, documentVisible);
  const renderActive = active && windowVisible;
  /** Where the session list was scrolled to, for when another page has had the sidebar. */
  const railScroll = useRef(0);
  const [sessions, setSessions] = useState<WorkbenchSession[]>([]);
  const [ptyGrids, setPtyGrids] = useState<Record<string, SessionGridEvent>>({});
  const [reclaimingWidthId, setReclaimingWidthId] = useState<string | null>(null);
  /** ACP conversations this window holds. They are not PTY sessions, so they keep
   *  their own ordered snapshots in a store outside React: each mounted conversation
   *  subscribes to its own session, and the frame only to the summaries it shows. A
   *  conversation the user closed is retired there, so a later read never puts it back. */
  const [acpStore] = useState(() => createAcpStore({ onMediaChange: retainAcpMedia }));
  useEffect(() => () => acpStore.dispose(), [acpStore]);
  const conversations = useSyncExternalStore(acpStore.subscribeSummaries, acpStore.summaries);
  const readAcpSnapshot = useCallback((id: string) => acpStore.get(id)?.snapshot, [acpStore]);
  const sessionStateUpdates = useRef(new Map<string, WorkbenchSession>());
  /** A restored snapshot can arrive before any list contains it. It survives the list reads
   *  that have not seen it yet; once the native list names that id, the list is authoritative. */
  const pendingRestored = useRef(new Map<string, WorkbenchSession>());
  /** Ids the workbench has listed or restored. Kept in step with every list, so a restore can tell
   *  whether a real session is already on screen without waiting for a render. */
  const liveSessionIds = useRef(new Set<string>());
  // A list read started before a close/restore may still contain a retired id.
  const retiredSessionIds = useRef(new Set<string>());
  const remoteReplacements = useRef(new Map<string, string>());
  function applyListedSessions(listed: WorkbenchSession[]) {
    listed = listed.filter((item) => !retiredSessionIds.current.has(item.id));
    const known = new Set(listed.map((item) => item.id));
    for (const id of [...pendingRestored.current.keys()]) if (known.has(id)) pendingRestored.current.delete(id);
    const extra = [...pendingRestored.current.values()].filter((item) => !known.has(item.id));
    if (pendingRestored.current.size > 16) pendingRestored.current.clear();
    const rows = extra.length ? [...listed, ...extra] : listed;
    liveSessionIds.current = new Set(rows.map((item) => item.id));
    pruneLiveRestoreRows(rows);
    setSessions((current) => rows.map((item) => {
      const candidates = [item, current.find(session => session.id === item.id), sessionStateUpdates.current.get(item.id)];
      return candidates.reduce<WorkbenchSession>((newest, candidate) => candidate && (candidate.stateRevision ?? 0) > (newest.stateRevision ?? 0) ? { ...item, ...candidate } : newest, item);
    }));
  }
  /** Registers a native conversation snapshot. A snapshot the window already holds with a
   *  newer sequence is kept: an older read must not undo output that already arrived. */
  function registerConversation(snapshot: AcpSessionSnapshot | null | undefined) {
    if (snapshot && retiredSessionIds.current.has(snapshot.id)) return;
    acpStore.register(snapshot);
  }
  const conversationRead = useRef<Promise<void> | null>(null);
  /** Reads the conversations this window lacks, one bounded answer after another. What it
   *  holds stays current through the event stream and is not sent again. */
  function readConversations(): Promise<void> {
    const read = async () => {
      for (;;) {
        // What already arrived counts as held.
        acpStore.flush();
        const known = acpStore.held();
        const listed = await acp.list(known);
        if (!Array.isArray(listed)) return;
        for (const snapshot of listed) registerConversation(snapshot);
        if (listed.every((snapshot) => snapshot.id in known || !acpStore.has(snapshot.id))) return;
      }
    };
    return conversationRead.current ??= read().finally(() => { conversationRead.current = null; });
  }
  /** The summary of a session's native conversation, or null for a terminal session. */
  function conversationOf(id: string): AcpSummary | null {
    return conversations.get(id) ?? null;
  }
  const allSessionsRef = useRef(sessions);
  allSessionsRef.current = sessions;
  const [projects, setProjects] = useState<Project[]>([]);
  const [businessWorkspaces, setBusinessWorkspaces] = useState<BusinessWorkspace[]>([]);
  const [businessContexts, setBusinessContexts] = useState<WorkspaceSessionContext[]>([]);
  const [businessSelection, setBusinessSelection] = useState<WorkspaceSelection | null>(null);
  const businessSessionKey = sessions.map(item => item.id).join('|');
  useEffect(() => {
    if (!active || !nativeAvailable) return;
    let live = true;
    let generation = 0;
    const reload = () => {
      const request = ++generation;
      void Promise.allSettled([native.listBusinessWorkspaces(), native.listWorkspaceSessionContexts()]).then(([workspaces, contexts]) => {
        if (!live || request !== generation) return;
        if (workspaces.status === 'fulfilled') setBusinessWorkspaces(Array.isArray(workspaces.value) ? workspaces.value : []);
        // Projects only add choices to the new-session picker and a label to a session; a failed
        // read keeps the previous values instead of interrupting the workbench with a banner.
        if (contexts.status === 'fulfilled') setBusinessContexts(Array.isArray(contexts.value) ? contexts.value : []);
      });
    };
    // A change that carries its project patches that one; anything else lists again.
    const changed = (event: Event) => {
      const workspace = changedWorkspace(event).workspace;
      if (!workspace) { reload(); return; }
      setBusinessWorkspaces(previous => previous.some(item => item.id === workspace.id) ? previous.map(item => item.id === workspace.id ? workspace : item) : previous);
    };
    // Twiglane edits the same shared projects; coming back to the window lists them again.
    let loadedAt = Date.now();
    const focused = () => { if (Date.now() - loadedAt >= FOCUS_REFRESH_INTERVAL) { loadedAt = Date.now(); reload(); } };
    reload(); window.addEventListener(WORKSPACES_CHANGED, changed); window.addEventListener('focus', focused);
    return () => { live = false; generation++; window.removeEventListener(WORKSPACES_CHANGED, changed); window.removeEventListener('focus', focused); };
  }, [active, businessSessionKey]);
  const [remoteProjects, setRemoteProjects] = useState<RemoteProject[]>([]);
  const [loadedRemoteTargets, setLoadedRemoteTargets] = useState<RemoteTarget[] | null>(null);
  const remoteTargets = loadedRemoteTargets ?? syncedRemoteTargets;
  const [activeTargetId, setActiveTargetId] = useState(remoteTargetId);
  const [hostManagerOpen, setHostManagerOpen] = useState(false);
  const { settings: launchSettings, unread: launchSettingsUnread, ready: launchSettingsReady, adopt: setLaunchSettings } = useLaunchSettings(active);
  /** How the next local session talks to its CLI. A stored value that cannot be
   *  recognized reads as the terminal, exactly as the settings row does. */
  const savedInteraction: 'terminal' | 'acp' = launchSettings?.interactionError ? 'terminal' : launchSettings?.interaction === 'acp' ? 'acp' : 'terminal';
  /** The new-session dialog's own choice for this launch (advanced settings). Each
   *  opening starts from the saved start mode; the choice is never written back. */
  const [interactionChoice, setInteractionChoice] = useState<'terminal' | 'acp' | null>(null);
  const dialogInteraction: 'terminal' | 'acp' = interactionChoice ?? savedInteraction;
  const [selectedId, setSelectedId] = useState<string | null>(focusSessionId);
  const pendingSelectionId = useRef<string | null>(focusSessionId);
  const selectionTarget = useRef(activeTargetId);
  const selectedByTarget = useRef(new Map<string, string>());
  function rememberSelection(targetId: string, id: string) {
    if (selectedByTarget.current.get(targetId) === id) return;
    selectedByTarget.current.delete(targetId);
    selectedByTarget.current.set(targetId, id);
    if (selectedByTarget.current.size > 64) selectedByTarget.current.delete(selectedByTarget.current.keys().next().value!);
    try {
      const remoteId = targetId === 'local' ? undefined : allSessionsRef.current.find((session) => session.id === id)?.remoteSessionId;
      localStorage.setItem(`cliora:workbench-selected:${encodeURIComponent(targetId)}`, remoteId ? `remote:${remoteId}` : id);
      // Keep the legacy local restore preference; a remote selection must not replace it.
      if (targetId === 'local') localStorage.setItem('cliora:workbench-selected', id);
    } catch { /* Host switching still remembers the selection without storage. */ }
  }
  function remapLocalSelection(restored: Record<string, string>) {
    const previous = selectedByTarget.current.get('local') ?? readStoredSelection();
    if (previous && restored[previous]) rememberSelection('local', restored[previous]);
  }
  function targetIdOfProject(projectId: string | null | undefined): string {
    if (!projectId || !projectId.startsWith('remote:')) return 'local';
    const remoteId = projectId.slice('remote:'.length);
    return remoteProjects.find((item) => item.id === remoteId)?.targetId ?? activeTargetId;
  }
  const [stageViewState, setStageView] = useState<StageView>(SESSIONS_VIEW);
  /** Every way a user reaches a session ends here: whatever covers the panes gives way to them,
   *  also a new conversation that was left open behind another view. */
  function showSession(id: string) {
    setStageView(SESSIONS_VIEW);
    setNewDialogOpen(false);
    setSelectedId(id);
  }
  function selectPendingSession(id: string, projectId?: string | null) {
    if (projectId !== undefined) {
      const target = targetIdOfProject(projectId);
      if (target && target !== activeTargetId) {
        selectionTarget.current = target;
        setActiveTargetId(target);
        onRemoteTargetChange?.(target);
      }
    }
    setNewDialogOpen(false);
    setNarrowRailOpen(false);
    if (selectedIdRef.current !== id) setWorktreeMenuOpen(false);
    setGridLayout((current) => current.topology !== '1' && !current.panes.includes(id) ? { topology: '1', panes: [], ratio: 0.5 } : current);
    setRailSearch('');
    setRailStatusFilter('all');
    setCollapsedProjects((current) => {
      if (!current.size) return current;
      const key = projectId || null;
      if (!key || !current.has(key)) return current;
      const next = new Set(current);
      next.delete(key);
      return next;
    });
    pendingSelectionId.current = id;
    pendingCrossActionRef.current = null;
    showSession(id);
  }
  const [loading, setLoading] = useState(nativeAvailable);
  const [sessionListSucceeded, setSessionListSucceeded] = useState(false);
  const sessionListSucceededRef = useRef(false);
  sessionListSucceededRef.current = sessionListSucceeded;
  /** The list answered at least once: reading it again does not make what it says unknown. */
  const [sessionsListed, setSessionsListed] = useState(false);
  const [acpListReady, setAcpListReady] = useState(false);
  const [acpListFailed, setAcpListFailed] = useState(false);
  const [listError, setListError] = useState('');
  const [actionError, setActionError] = useState('');
  /** The last attempt to reach a host's saved sessions failed; a working session there clears it. */
  const [hostFailure, setHostFailure] = useState<WorkbenchHostIssue | null>(null);
  const [notice, setNotice] = useState('');
  const [noticePaused, setNoticePaused] = useState(false);
  useEffect(() => {
    if (!notice) {
      setNoticePaused(false);
      return;
    }
    if (noticePaused) return;
    const timer = window.setTimeout(() => setNotice(''), 5000);
    return () => window.clearTimeout(timer);
  }, [notice, noticePaused]);
  const [busy, setBusy] = useState('');
  const [retrying, setRetrying] = useState(false);
  const [reload, setReload] = useState(0);

  const [railWidth, setRailWidth] = useState<number>(readSidebarWidth);
  const [focusMode, setFocusMode] = useState(false);
  const [endedCollapsed, setEndedCollapsed] = useState<boolean>(readStoredEndedCollapsed);
  const [closedComparesCollapsed, setClosedComparesCollapsed] = useState<boolean>(readStoredClosedCompares);
  const [archivedCollapsed, setArchivedCollapsed] = useState<boolean>(readStoredArchivedCollapsed);
  const [archivedIds, setArchivedIds] = useState<Set<string>>(readStoredArchivedSessions);
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(readStoredCollapsedProjects);
  const [attentionSyncSeq, setAttentionSyncSeq] = useState(0);
  const [worktreeMenuBox, setWorktreeMenuBox] = useState<{ top: number; left: number } | null>(null);
  const [railSearch, setRailSearch] = useState('');
  const [railStatusFilter, setRailStatusFilter] = useState<RailStatusFilter>('all');
  // A host switch and a folded rail must not leave a filter with no visible way to clear it.
  useLayoutEffect(() => {
    setRailSearch('');
    setRailStatusFilter('all');
  }, [activeTargetId]);
  useLayoutEffect(() => {
    if (railSlim && railHost) {
      setRailSearch('');
      setRailStatusFilter('all');
    }
  }, [railSlim, railHost]);
  const [starredKeys, setStarredKeys] = useState<Set<string>>(readTaskStars);
  const [gitRoots, setGitRoots] = useState<Record<string, GitRootInfo>>({});
  const [inboxOpen, setInboxOpen] = useState(false);
  /** `undefined` = closed, `null` = source picker, `string` = direct handoff from that session id. */
  const [handoffSourceId, setHandoffSourceId] = useState<string | null | undefined>(undefined);
  const inboxAnchorRef = useRef<HTMLElement | null>(null);
  const toggleInbox = useCallback((anchor?: HTMLElement | null) => {
    inboxAnchorRef.current = anchor ?? null;
    setInboxOpen((v) => !v);
  }, []);
  const inboxWaitSinceRef = useRef<Map<string, number>>(new Map());
  const pendingCrossActionRef = useRef<
    | { kind: 'locatePending'; sessionId: string; request: AcpInboxRequest }
    | { kind: 'locateItem'; sessionId: string; itemId: string }
    | { kind: 'revealMatch'; sessionId: string; hit: CrossSessionAcpMatch }
    | null
  >(null);
  const [crossActionTick, setCrossActionTick] = useState(0);
  const [stageReviewFallback, setStageReviewFallback] = useState<{ sessionId: string; message: string } | null>(null);
  const [companionOpen, setCompanionOpen] = useState(false);
  const companionIdsByOwner = useRef<Map<string, Set<string>>>(new Map());
  const companionTerminalIds = useRef<Set<string>>(new Set());
  const registerCompanionId = useCallback((ownerId: string, terminalId: string, present: boolean) => {
    if (present) {
      let bucket = companionIdsByOwner.current.get(ownerId);
      if (!bucket) {
        bucket = new Set();
        companionIdsByOwner.current.set(ownerId, bucket);
      }
      bucket.add(terminalId);
      companionTerminalIds.current.add(terminalId);
    } else {
      const bucket = companionIdsByOwner.current.get(ownerId);
      if (bucket) {
        bucket.delete(terminalId);
        if (bucket.size === 0) companionIdsByOwner.current.delete(ownerId);
      }
      let stillTracked = false;
      for (const set of companionIdsByOwner.current.values()) {
        if (set.has(terminalId)) { stillTracked = true; break; }
      }
      if (!stillTracked) companionTerminalIds.current.delete(terminalId);
    }
  }, []);
  const clearCompanionsForOwner = useCallback((ownerId: string) => {
    const bucket = companionIdsByOwner.current.get(ownerId);
    if (!bucket) return;
    for (const terminalId of bucket) {
      companionTerminalIds.current.delete(terminalId);
    }
    companionIdsByOwner.current.delete(ownerId);
  }, []);
  const [findMode, setFindMode] = useState<'current' | 'all'>('current');
  const [initialAttachments, setInitialAttachments] = useState<LaunchAttachment[]>([]);
  const [worktreeCopyFiles, setWorktreeCopyFiles] = useState<string[]>([]);
  const [worktreeCopyFilesSaved, setWorktreeCopyFilesSaved] = useState<string[] | null>(null);
  const [worktreeCopyFilesTarget, setWorktreeCopyFilesTarget] = useState<string | null>(null);
  const [worktreeCopyFilesError, setWorktreeCopyFilesError] = useState('');
  const [expandedWorktreeLogs, setExpandedWorktreeLogs] = useState<Set<string>>(() => new Set());
  const [dismissedDeliveryKeys, setDismissedDeliveryKeys] = useState<Set<string>>(() => new Set());
  const [worktreeCloseState, setWorktreeCloseState] = useState<{
    session: WorkbenchSession | null;
    worktreePath: string;
    branch: string | null;
    cleanupOnly: boolean;
    inspection: WorktreeCleanupInspection | null;
    loading: boolean;
    busy: boolean;
    error: string;
  } | null>(null);
  const [acpDependencySeq, setAcpDependencySeq] = useState(0);
  const appliedLauncherPrefillToken = useRef<number | null>(null);
  const [customSessionNames, setCustomSessionNames] = useState<Record<string, string>>(readStoredSessionNames);
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null);
  const [arrangement, setArrangement] = useState<RailArrangement>(readRailArrangement);
  const terminalPrefs = useTerminalPreferences();
  const { fontSize, soundEnabled, cursorBlink, density, scrollSpeed } = terminalPrefs;
  const themePreference = terminalPrefs.theme;
  const appTheme = useAppTheme();
  const [gridLayout, setGridLayout] = useState<WorkbenchGridState>(readStoredGridLayout);
  const [enlargedPane, setEnlargedPane] = useState<string | null>(null);
  const [stageWidth, setStageWidth] = useState(0);
  const [canvasWidth, setCanvasWidth] = useState(0);
  const [canvasHeight, setCanvasHeight] = useState(0);
  const [compareGroups, setCompareGroups] = useState<CompareGroup[]>(readStoredCompareGroups);
  const [collapsedTeams, setCollapsedTeams] = useState<Set<string>>(() => new Set());
  const [archivedTeamsCollapsed, setArchivedTeamsCollapsed] = useState(true);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const autoResumeTeamsAttempted = useRef(false);
  const deletingTeamIdsRef = useRef<Set<string>>(new Set());
  const expandTeamGeneration = useRef(0);
  const [collapsedCompareGroups, setCollapsedCompareGroups] = useState<Set<string>>(() => new Set());
  const [compareMode, setCompareMode] = useState(false);
  const [compareCandidates, setCompareCandidates] = useState<CompareCandidateSpec[]>([]);
  const [compareLaunching, setCompareLaunching] = useState(false);
  const compareGeneration = useRef(0);
  const { teams, setTeams, reloadTeams } = useTeamList(active, agentTeamsEnabled);
  const stageView = resolveStageView(stageViewState, { teams: agentTeamsEnabled, compareGroupIds: compareGroups.map((item) => item.id) });
  const sessionsShown = stageView.kind === 'sessions';
  const comparedGroup = stageView.kind === 'compare' ? compareGroups.find((item) => item.id === stageView.groupId) : undefined;
  const sessionsShownRef = useRef(sessionsShown);
  sessionsShownRef.current = sessionsShown;
  /** The draft of a new team and a creation under way, until the app closes. */
  const [teamLaunch] = useState(newLaunchMemory);
  /** The form stays mounted behind other views, so looking something up does not lose its place. */
  const [teamDraftOpen, setTeamDraftOpen] = useState(false);
  /** The team seen last, for the entries that do not name one. */
  const [lastTeamId, setLastTeamId] = useState<string | null>(null);
  // A view that lost its switch or its group is left for good: it must not come back by itself.
  useEffect(() => {
    if (stageView !== stageViewState) setStageView(stageView);
  }, [stageView, stageViewState]);
  const agentTeamsRef = useRef(agentTeamsEnabled);
  agentTeamsRef.current = agentTeamsEnabled;
  useEffect(() => {
    if (agentTeamsEnabled) return;
    setTeamDraftOpen(false);
    setLastTeamId(null);
    teamViews.current.clear();
    setTeamStarts(NO_TEAM_STARTS);
  }, [agentTeamsEnabled]);
  function openTeam(teamId: string | null = lastTeamId, memberId?: string) {
    setNarrowRailOpen(false);
    if (teamId) {
      setLastTeamId(teamId);
      if (memberId) {
        // The page reads this when it opens. One that is already in front opens anew.
        const memory = teamViewOf(teamId);
        memory.state = { ...memory.state, workspaceView: 'overview', inspector: { kind: 'member', memberId }, panelOpen: false, taskId: null, editing: null };
        setTeamViewSeq((seq) => seq + 1);
      }
    }
    setStageView({ kind: 'team', teamId });
  }
  /** Without a seed the team works where the user is: the session, the open launcher, or the team in front. */
  function openTeamForm(seed?: TeamSeed) {
    setNarrowRailOpen(false);
    const local = selected && !selected.projectId?.startsWith('remote:') ? selected : null;
    const shownTeam = stageView.kind === 'team' ? teams.find((team) => team.id === (stageView.teamId ?? teams[0]?.id)) : undefined;
    seedLaunch(teamLaunch, seed ?? (shownTeam ? { directory: shownTeam.workspaceDir, projectId: shownTeam.projectId }
      : local ? { directory: local.directory, projectId: local.projectId, toolId: local.toolId }
        : { directory: activeTargetId === 'local' ? dialogDirectory ?? availableProjects[0]?.path : null }));
    setTeamDraftOpen(true);
    setStageView({ kind: 'team-new' });
  }
  /** What was chosen and typed on each comparison's page. */
  const compareViews = useRef(new Map<string, CompareViewMemory>());
  function compareViewOf(groupId: string): CompareViewMemory {
    let memory = compareViews.current.get(groupId);
    if (!memory) compareViews.current.set(groupId, memory = newCompareViewMemory());
    return memory;
  }
  function openCompare(groupId: string) {
    setNarrowRailOpen(false);
    setStageView({ kind: 'compare', groupId });
  }
  /** Back to the session that was selected, which takes the keyboard again. */
  const leaveStageView = useCallback(() => {
    setStageView(SESSIONS_VIEW);
    requestAnimationFrame(() => {
      if (sessionsShownRef.current && !popupOwnsFocus() && !keyboardMovedToField(document.body)) focusSessionRef.current(selectedIdRef.current);
    });
  }, []);
  /** What was chosen, typed and scrolled on each team's page. */
  const teamViews = useRef(new Map<string, TeamViewMemory>());
  const [teamViewSeq, setTeamViewSeq] = useState(0);
  function teamViewOf(teamId: string): TeamViewMemory {
    let memory = teamViews.current.get(teamId);
    if (!memory) teamViews.current.set(teamId, memory = newTeamViewMemory());
    return memory;
  }
  const [teamStarts, setTeamStarts] = useState<TeamStarts>(NO_TEAM_STARTS);
  const startingMembers = useRef(new Set<string>());
  const [sessionMetaById, setSessionMetaById] = useState<ReadonlyMap<string, WorkbenchSessionMetaRecord>>(() => new Map());
  const [distillRequest, setDistillRequest] = useState<SessionDistillRequest | null>(null);
  const handoffGeneration = useRef(0);
  const distillGeneration = useRef(0);
  const [quickHandoffSource, setQuickHandoffSource] = useState<QuickHandoffSource | null>(null);
  const [quickHandoffLaunching, setQuickHandoffLaunching] = useState(false);
  const [lineageMenuSessionId, setLineageMenuSessionId] = useState<string | null>(null);
  const [metaWriter] = useState(() => createWorkbenchWriter(workbenchMeta.apply, () => {
    setActionError(i18n.t('sessions.workbenchMetaSaveFailed'));
  }));
  const savedCompareRef = useRef<CompareGroup[]>(compareGroups);
  const allSessionsForMetaRef = useRef<WorkbenchSession[]>([]);
  allSessionsForMetaRef.current = sessions;
  const remoteProjectsForMetaRef = useRef(remoteProjects);
  remoteProjectsForMetaRef.current = remoteProjects;
  const gridHydratedRef = useRef(false);
  const switchableSessionIdsRef = useRef<string[]>([]);
  const [unreadIds, setUnreadIds] = useState<Set<string>>(() => new Set());
  const [dismissedInboxDoneIds, setDismissedInboxDoneIds] = useState<Set<string>>(() => new Set());
  const dismissedInboxDoneIdsRef = useRef(dismissedInboxDoneIds);
  dismissedInboxDoneIdsRef.current = dismissedInboxDoneIds;
  const previousCommandByIdRef = useRef<Map<string, TerminalCommandState | null>>(new Map());
  const prevSessionRunningRef = useRef<Map<string, boolean>>(new Map());
  const dismissInboxReadIds = useCallback((ids: Iterable<string>) => {
    const toAdd = Array.from(ids);
    if (!toAdd.length) return;
    const currentRef = dismissedInboxDoneIdsRef.current;
    let needsChange = false;
    for (const id of toAdd) {
      if (!currentRef.has(id)) { needsChange = true; break; }
    }
    if (!needsChange) return;
    const nextRef = new Set(currentRef);
    for (const id of toAdd) nextRef.add(id);
    dismissedInboxDoneIdsRef.current = nextRef;
    setDismissedInboxDoneIds((current) => {
      let changed = false;
      const next = new Set(current);
      for (const id of toAdd) {
        if (!next.has(id)) { next.add(id); changed = true; }
      }
      return changed ? next : current;
    });
  }, []);
  const clearDismissedInboxReadIds = useCallback((ids: Iterable<string>) => {
    const toDelete = Array.from(ids);
    if (!toDelete.length) return;
    const currentRef = dismissedInboxDoneIdsRef.current;
    let needsChange = false;
    for (const id of toDelete) {
      if (currentRef.has(id)) { needsChange = true; break; }
    }
    if (!needsChange) return;
    const nextRef = new Set(currentRef);
    for (const id of toDelete) nextRef.delete(id);
    dismissedInboxDoneIdsRef.current = nextRef;
    setDismissedInboxDoneIds((current) => {
      let changed = false;
      const next = new Set(current);
      for (const id of toDelete) {
        if (next.delete(id)) changed = true;
      }
      return changed ? next : current;
    });
  }, []);
  const [gitContexts, setGitContexts] = useState<Map<string, WorkbenchGitContext | null>>(() => new Map());
  // Keep only the current menu's list, rather than every repository ever visited.
  const [gitWorktrees, setGitWorktrees] = useState<{ anchor: string; trees: WorkbenchWorktree[] } | null>(null);
  // An empty list and a failed read are different facts: the menu says which one it saw.
  const [worktreeListState, setWorktreeListState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [worktreeListError, setWorktreeListError] = useState('');
  const [worktreeStatuses, setWorktreeStatuses] = useState<Map<string, { status: WorktreeMenuStatus | null; error: string }>>(() => new Map());
  const [worktreeStatusSeq, setWorktreeStatusSeq] = useState(0);
  const gitReadPending = useRef<Promise<unknown> | null>(null);
  const codeReadPending = useRef<Promise<unknown> | null>(null);
  const [worktreeMenuOpen, setWorktreeMenuOpen] = useState(false);
  const [worktreeQuery, setWorktreeQuery] = useState('');
  const statusRequested = useRef(new Set<string>());
  const [gitReadSeq, setGitReadSeq] = useState(0);
  // 审查状态只在 native 注册表里判定；这里是它的展示副本，按 sessionId 索引。
  const [reviewStates, setReviewStates] = useState<Map<string, TwiglaneReviewState>>(() => new Map());
  const [reviewBusy, setReviewBusy] = useState<string | null>(null);
  /** One feedback batch at a time: sending is a single explicit action, never retried on its own. */
  const [feedbackBusy, setFeedbackBusy] = useState(false);
  const [feedbackError, setFeedbackError] = useState('');
  /** The latest batch, read by restore callbacks that run after the render that started them. */
  const feedbackRef = useRef<TwiglaneFeedbackPreview | null>(feedback);
  useEffect(() => { feedbackRef.current = feedback; }, [feedback]);
  const [reviewError, setReviewError] = useState('');
  const [codeStatuses, setCodeStatuses] = useState<Map<string, WorkbenchCodeStatus>>(() => new Map());
  const [codeStatusUnknown, setCodeStatusUnknown] = useState<Map<string, boolean>>(() => new Map());
  /** Review keys a real Git re-read confirmed: the only input of the "verified" label. */
  const [codeStatusReviews, setCodeStatusReviews] = useState<Map<string, string>>(() => new Map());
  /** Review keys whose status read finished; evidence that a read ran, never that it passed. */
  const [reviewReadKeys, setReviewReadKeys] = useState<Map<string, string>>(() => new Map());
  const [codeReadSeq, setCodeReadSeq] = useState(0);
  const [reviewClock, setReviewClock] = useState(() => Date.now());
  const announcedReviews = useRef(new Set<string>());
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [findCase, setFindCase] = useState(false);
  const terminalMode: TerminalTheme = themePreference === 'auto' ? appTheme : themePreference;

  const [attentionIds, setAttentionIds] = useState<Set<string>>(() => new Set());
  /** When each session entered the attention list; only the frontend owns this clock. */
  const attentionSince = useRef<Record<string, number>>({});
  /** One sample of task states, used to detect a working turn that just finished. */
  const previousTaskStates = useRef<Record<string, TaskState>>({});
  // 每个会话当前屏幕的适配器证据；shared 工作台从不按 CLI ID 解析屏幕。
  const [semanticsById, setSemanticsById] = useState<Map<string, TerminalSemantics | null>>(() => new Map());
  // 终端自己上报的命令阶段与程序进度（OSC 133 / 9;4）。它们描述命令，不参与 AI 任务状态。
  const [commandById, setCommandById] = useState<Map<string, TerminalCommandState | null>>(() => new Map());
  const [activeOutputIds, setActiveOutputIds] = useState<Set<string>>(() => new Set());
  const [scrolledIds, setScrolledIds] = useState<Set<string>>(() => new Set());
  const [titles, setTitles] = useState<Map<string, string>>(() => new Map());
  /** Saved records, read only while a session has no title of its own. */
  const [nameRecords, setNameRecords] = useState<HistorySession[]>([]);
  const firstPrompts = useRef(new Map<string, string>());
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const worktreeMenuRef = useRef<HTMLDivElement>(null);
  const worktreeSwitchRef = useRef<HTMLSpanElement>(null);
  const gitChipRef = useRef<HTMLButtonElement>(null);
  // Worktree management (cleanup and the repository setup command) lives in its own dialog.
  // `directory` is the repository the setup command belongs to; null means none was chosen.
  // The same prepare state backs the new-session dialog, which is never open at the same time.
  const [worktreeSetup, setWorktreeSetup] = useState<{ directory: string | null } | null>(null);
  const [prepareSavedCommand, setPrepareSavedCommand] = useState<string | null>(null);
  const [prepareJustSaved, setPrepareJustSaved] = useState(false);
  const [prepareCommand, setPrepareCommand] = useState('');
  const [prepareTarget, setPrepareTarget] = useState<string | null>(null);
  const [prepareError, setPrepareError] = useState('');
  const [prepareSaving, setPrepareSaving] = useState(false);
  const [ledger, setLedger] = useState<WorktreeLedgerEntry[]>([]);
  const [ledgerQuery, setLedgerQuery] = useState('');
  const [ledgerScope, setLedgerScope] = useState<'repo' | 'all'>('repo');
  const [ledgerLimit, setLedgerLimit] = useState(LEDGER_PAGE);
  const ledgerRead = useRef(0);
  const [cleanupError, setCleanupError] = useState('');
  const cleanup = useWorktreeCleanup(refreshLedger);
  const prepareRequest = useRef(0);
  // The per-launch worktree choice; the saved preference only seeds it.
  const [dialogPlace, setDialogPlace] = useState<'direct' | 'worktree'>('direct');
  const dialogPlaceTouched = useRef(false);
  const [baseChoice, setBaseChoice] = useState<WorktreeBase | null>(null);
  const basePreviewContext = useRef('');
  const skipPreviewContext = useRef<string | null>(null);
  const [baseDefaultRef, setBaseDefaultRef] = useState<string | null>(null);
  const [basePreview, setBasePreview] = useState<WorktreeBasePreview | null>(null);
  const [baseBusy, setBaseBusy] = useState(false);
  const [baseError, setBaseError] = useState('');
  const [baseStale, setBaseStale] = useState(false);
  const [branchDraft, setBranchDraft] = useState('');
  const baseRequest = useRef(0);
  const [worktreeOps, setWorktreeOps] = useState<WorktreeOperation[]>([]);
  const launcherDrop = useRef<((event: DragDropEvent) => void) | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const [narrowFrame, setNarrowFrame] = useState(false);
  const [compactFrame, setCompactFrame] = useState(false);
  const [tightFrame, setTightFrame] = useState(false);
  const [wideShell, setWideShell] = useState(() => matchMedia('(min-width: 761px)').matches);
  useEffect(() => {
    const media = matchMedia('(min-width: 761px)');
    const update = () => setWideShell(media.matches);
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  const stageWindowChrome = windowChrome && wideShell ? windowChrome : null;
  const [narrowRailOpen, setNarrowRailOpen] = useState(false);
  const narrowTriggerRef = useRef<HTMLButtonElement>(null);
  const narrowPopoverRef = useRef<HTMLDivElement>(null);
  const [narrowPopoverBox, setNarrowPopoverBox] = useState<CSSProperties | null>(null);
  const [launcherRecentHistory, setLauncherRecentHistory] = useState<HistorySession[]>([]);
  const [quickBusyId, setQuickBusyId] = useState<string | null>(null);
  const [quickError, setQuickError] = useState<{ message: string; stage?: LaunchStage | null; toolId?: string; fallbackProject?: LauncherQuickProject } | null>(null);
  const stageRef = useRef<HTMLElement | null>(null);
  const splitRoom = hasGridRoom(stageWidth, canvasWidth);

  const [newDialogOpen, setNewDialogOpen] = useState(false);
  const dialogPrefillDraftOnly = useRef(false);
  const launcherGeneration = useRef(0);
  const [launchToolId, setLaunchToolId] = useState(readLastLaunchTool);
  const [workspaceValue, setWorkspaceValue] = useState('__home');
  // The last name each workspace value had while it was still offered, so a vanished choice
  // can still be named when the user has to fix it.
  const workspaceLabels = useRef(new Map<string, string>());
  // Each place belongs to one host. The dialog keeps the last place per host, so switching
  // hosts brings back that host's own choice instead of carrying a local project to SSH.
  const workspaceOwner = useRef(activeTargetId);
  const workspaceByTarget = useRef(new Map<string, { value: string; remotePath: string }>());
  const [customFolderPath, setCustomFolderPath] = useState('');
  const [launchMode, setLaunchMode] = useState<LaunchMode>('normal');
  // The dialog's mode follows the saved default until the user picks one for this launch.
  const launchModeTouched = useRef(false);
  /** The mode the page that opened the launcher showed: the saved preference starts no more than that. */
  const launchModeShown = useRef<LaunchMode>('yolo');
  const launchModeBasis = useRef<{ target: 'cli' | 'project'; toolId: string; interaction: 'acp' | 'terminal' | null }>({ target: 'cli', toolId: '', interaction: null });
  const [resumeLatest, setResumeLatest] = useState(false);
  // Advanced options start folded on every opening; the drafts they hold are dialog state.
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [initialPrompt, setInitialPrompt] = useState('');
  const [launchEnv, setLaunchEnv] = useState<LaunchEnvironmentSelection>(emptyEnvironmentSelection);
  const [skippedEnvKeys, setSkippedEnvKeys] = useState<string[]>([]);
  const launchEnvRef = useRef<LaunchEnvironmentSelection>(emptyEnvironmentSelection());
  const sessionEnvsRef = useRef(new Map<string, LaunchEnvironmentSelection>());
  function launchResultWarnings(result: LaunchResult): string[] {
    const skipped = extractSkippedProtectedKeys(result.envSummary);
    setSkippedEnvKeys(skipped);
    const skippedNotice = formatSkippedProtectedKeysNotice(result.envSummary, t);
    return [...(result.warnings ?? []), ...(skippedNotice ? [skippedNotice] : [])];
  }
  // ACP session options of the next conversation: the protocol preference, the
  // extra working directories, the system prompt and the MCP servers. The
  // protocol follows the selected tool's adapter declaration until the user
  // picks one for this launch; the environment starts empty.
  const [acpProtocol, setAcpProtocol] = useState<AcpProtocolPreference>('v1');
  const acpProtocolTouched = useRef(false);
  const [acpDirectories, setAcpDirectories] = useState<string[]>([]);
  const [acpDirectoryDraft, setAcpDirectoryDraft] = useState('');
  const [acpPrompt, setAcpPrompt] = useState('');
  const [acpPromptMode, setAcpPromptMode] = useState<AcpSystemPromptMode>('append');
  const [acpServers, setAcpServers] = useState<AcpServerDraft[]>([]);
  // Mode, model and thought level of the next conversation. Empty keeps every agent
  // default; the launcher's Advanced Settings modal only shows them once the tool has a catalog.
  const [acpInitialSettings, setAcpInitialSettings] = useState<AcpInitialSetting[]>([]);
  const [inspectorPrefs, setInspectorPrefs] = useState<Record<string, boolean | null>>({});
  const [inspectorStates, setInspectorStates] = useState<Record<string, AcpInspectorSummary>>({});
  const [launchingNew, setLaunchingNew] = useState(false);
  const newLaunchPending = useRef(false);
  /** A saved endpoint is a launch source of its own: it has no local tool or
   *  directory, and it is never replaced by one when it fails. */
  const [endpointRows, setEndpointRows] = useState<AcpEndpointSummary[]>([]);
  const [customAgentRows, setCustomAgentRows] = useState<AcpCustomAgentSummary[]>([]);
  const [endpointId, setEndpointId] = useState('');
  /** In-memory session environment (additionalDirectories, systemPrompt, mcpServers) launched in this window so clones inherit it without persisting credentials. */
  const acpEnvironmentsRef = useRef<Map<string, AcpSessionEnvironment>>(new Map());
  const [dialogError, setDialogErrorRaw] = useState('');
  const [dialogErrorStage, setDialogErrorStage] = useState<LaunchStage | null>(null);
  const [dialogFallbackFailed, setDialogFallbackFailed] = useState(false);
  const setDialogError = useCallback((message: string, stage: LaunchStage | null = null, fallbackFailed = false) => {
    setDialogErrorRaw(message);
    setDialogErrorStage(message ? stage : null);
    setDialogFallbackFailed(message ? fallbackFailed : false);
  }, []);
  const [customRemotePath, setCustomRemotePath] = useState('');
  // Saved folders the selected host reported as gone, keyed by host so a switch never borrows another host's answer.
  const [goneRemote, setGoneRemote] = useState<{ targetId: string; ids: Set<string> } | null>(null);
  const [pruningRemote, setPruningRemote] = useState(false);
  const remotePicker = useRemoteFolderPicker();

  const conversationRows = useMemo(() => [...conversations.values()].map(item => acpRow(item)), [conversations]);
  function sessionsForTarget(targetId: string) {
    const rows = [...sessions, ...conversationRows];
    if (targetId === 'local') return rows.filter(item => !item.projectId?.startsWith('remote:'));
    const remoteProjectIds = new Set(remoteProjects.filter(item => item.targetId === targetId).map(item => `remote:${item.id}`));
    return rows.filter(item => !!item.projectId && remoteProjectIds.has(item.projectId));
  }
  function preferredSessionId(targetId: string, rows: WorkbenchSession[]) {
    const remembered = selectedByTarget.current.get(targetId) ?? readStoredSelection(targetId);
    const restored = remembered && rows.find((item) => item.id === remembered
      || (item.remoteSessionId && `remote:${item.remoteSessionId}` === remembered));
    if (restored) return restored.id;
    return rows.find((item) => item.running)?.id ?? rows[0]?.id ?? null;
  }
  /** Another host shows its sessions. A new conversation in front stays, since it chooses the host itself;
   *  one left behind another view does not come forward in their place. */
  function showSessionsOfHost() {
    if (!sessionsShownRef.current) setNewDialogOpen(false);
    setStageView(SESSIONS_VIEW);
  }
  // Select an already loaded pane in the same commit as the host. An empty frame
  // in between would evict the returning terminal from the single warm WebGL slot.
  function switchHost(targetId: string) {
    if (targetId !== selectionTarget.current) {
      showSessionsOfHost();
      setSelectedId(preferredSessionId(targetId, sessionsForTarget(targetId)));
    }
    setActiveTargetId(targetId);
  }
  const scopedSessions = useMemo(() => sessionsForTarget(activeTargetId), [activeTargetId, remoteProjects, sessions, conversationRows]);
  useEffect(() => {
    const targetChanged = selectionTarget.current !== activeTargetId;
    selectionTarget.current = activeTargetId;
    if (targetChanged) {
      pendingSelectionId.current = null;
      showSessionsOfHost();
    }
    const takePendingFocus = !!focusSessionId
      && appliedFocusToken.current !== focusToken
      && scopedSessions.some((item) => item.id === focusSessionId);
    if (takePendingFocus) {
      setRailSearch('');
      setRailStatusFilter('all');
      appliedFocusToken.current = focusToken;
      if (pendingSelectionId.current === focusSessionId) pendingSelectionId.current = null;
      setNewDialogOpen(false);
      setNarrowRailOpen(false);
      if (selectedIdRef.current !== focusSessionId) setWorktreeMenuOpen(false);
      setGridLayout((current) => current.topology !== '1' && !current.panes.includes(focusSessionId) ? { topology: '1', panes: [], ratio: 0.5 } : current);
      const focusedRow = scopedSessions.find((item) => item.id === focusSessionId);
      if (focusedRow && isSessionArchived(focusedRow, archivedIds)) setArchivedCollapsed(false);
      if (focusedRow?.projectId) {
        setCollapsedProjects((current) => {
          if (!current.has(focusedRow.projectId!)) return current;
          const next = new Set(current);
          next.delete(focusedRow.projectId!);
          return next;
        });
      }
      showSession(focusSessionId);
      requestAnimationFrame(() => {
        document.querySelector<HTMLElement>(`[data-session-id="${CSS.escape(focusSessionId)}"]`)?.scrollIntoView({ block: 'nearest' });
      });
      return;
    }
    setSelectedId((current) => {
      if (!targetChanged && current && scopedSessions.some((item) => item.id === current)) {
        if (pendingSelectionId.current === current) pendingSelectionId.current = null;
        return current;
      }
      if (current && pendingSelectionId.current === current) {
        const existsElsewhere = sessions.some((item) => item.id === current)
          || conversationRows.some((item) => item.id === current);
        if (!existsElsewhere) return current;
        // A freshly focused remote session can arrive via ACP events before remoteProjects finishes reloading.
        const focusedRemotePending = current === focusSessionId
          && appliedFocusToken.current !== focusToken
          && activeTargetId !== 'local';
        if (focusedRemotePending) return current;
        // The pending session belongs to another host scope; never trap this host
        // on "正在读取会话" waiting for an item that cannot enter `scopedSessions`.
        pendingSelectionId.current = null;
      }
      return preferredSessionId(activeTargetId, scopedSessions);
    });
    const validIds = new Set(scopedSessions.map((item) => item.id));
    if (validIds.size > 0) {
      setGridLayout((current) => pruneGridSessions(current, validIds));
    }
  }, [activeTargetId, scopedSessions, focusSessionId, focusToken]);

  useEffect(() => { setActiveTargetId(remoteTargetId); }, [remoteTargetId]);
  useEffect(() => { setQuickError(null); }, [activeTargetId]);
  useEffect(() => {
    const onTarget = (event: Event) => switchHost((event as CustomEvent<string>).detail || 'local');
    const onManage = () => { setHostManagerOpen(true); };
    const onOpenRemote = (event: Event) => {
      const detail = (event as CustomEvent<{ toolId?: string; targetId?: string; quickLaunch?: boolean; chooseDirectory?: boolean }>).detail;
      const targetId = detail?.targetId || activeTargetId;
      if (targetId) setActiveTargetId(targetId);
      window.setTimeout(() => {
        const toolId = detail?.toolId && tools.some((item) => item.id === detail.toolId && item.launchForm !== 'desktop' && item.launch?.state !== 'unsupported') ? detail.toolId : undefined;
        if (!detail?.quickLaunch || !targetId || targetId === 'local') {
          openNewSessionDialog(toolId ? { toolId } : undefined, targetId);
          return;
        }
        void quickRemoteLaunch(targetId, toolId, !!detail.chooseDirectory);
      }, 0);
    };
    window.addEventListener('cliora:remote-target-changed', onTarget);
    window.addEventListener('cliora:manage-hosts', onManage);
    window.addEventListener('cliora:open-remote-session', onOpenRemote);
    return () => { window.removeEventListener('cliora:remote-target-changed', onTarget); window.removeEventListener('cliora:manage-hosts', onManage); window.removeEventListener('cliora:open-remote-session', onOpenRemote); };
  }, [activeTargetId, remoteProjects, tools, sessions, conversationRows]);

  // Carry the launch through the first lazy mount, after the event listener is ready.
  const handledRemoteIntent = useRef<number | null>(null);
  useEffect(() => {
    if (!active || !remoteIntent || handledRemoteIntent.current === remoteIntent.token) return;
    handledRemoteIntent.current = remoteIntent.token;
    window.dispatchEvent(new CustomEvent('cliora:open-remote-session', { detail: remoteIntent }));
  }, [active, remoteIntent]);

  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findMatches, setFindMatches] = useState<WorkbenchFindMatch[]>([]);
  const [findIndex, setFindIndex] = useState(0);
  const [findRevision, setFindRevision] = useState(0);
  const findInputRef = useRef<HTMLInputElement>(null);
  const findIndexRef = useRef(0);
  const findKeyRef = useRef('');
  const findSessionRef = useRef<string | null>(null);
  const findMatchesCountRef = useRef(0);
  const findRefreshTimer = useRef(0);

  const [composerOpen, setComposerOpen] = useState(false);
  const [gridPickerOpen, setGridPickerOpen] = useState(false);
  const stageMoreRef = useRef<HTMLButtonElement>(null);
  const [composerDrafts, setComposerDrafts] = useState<Record<string, string>>({});
  const [composerHistory, setComposerHistory] = useState<Record<string, string[]>>({});
  const [composerSendingIds, setComposerSendingIds] = useState<Set<string>>(() => new Set());
  const composerSending = useRef(new Set<string>());
  const composerInputRef = useRef<HTMLTextAreaElement>(null);
  const [copiedState, setCopiedState] = useState<'path' | 'output' | 'selection' | 'empty' | 'branch' | null>(null);
  const copyTimerRef = useRef<number>(0);
  const linkErrorTimer = useRef<number>(0);

  const firstSeenAt = useRef(new Map<string, number>());
  // Running time stops when the process does. A session that was already over when it was first
  // listed has no known end, so it shows no duration instead of the time since it started.
  const seenRunning = useRef(new Set<string>());
  const endedSeenAt = useRef(new Map<string, number>());
  const lastRemoteDiscovery = useRef(new Map<string, number>());
  /** Reads of a host's running sessions that have not settled, by host. */
  const remoteDiscoveries = useRef(new Map<string, { key: string; read: ReturnType<typeof native.listRemoteSessions>; controller: AbortController; leaving?: number }>());
  const [connectingHost, setConnectingHost] = useState<string | null>(null);
  const autoLocalRestoreAttempted = useRef(false);
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState('');
  // Saved records are shown before anything is restored, then replaced one by one as each
  // session reports its own result. A slow or failing record never hides the other rows.
  const [restoreRows, setRestoreRows] = useState<RestoreRow[]>([]);
  // The ref is the source of truth: native events can arrive before React commits a render,
  // and a stale read there would drop a row or place it twice.
  const restoreRowsRef = useRef<RestoreRow[]>([]);
  const dismissedRestoreIds = useRef(new Set<string>());
  function writeRestoreRows(next: RestoreRow[]) {
    restoreRowsRef.current = next;
    setRestoreRows(next);
  }
  // Until the saved-record read answers, an empty session list means "unknown", not "empty".
  const [restoreListReady, setRestoreListReady] = useState(false);
  // The saved-record read can land before the session list. Rows may show at once, but the batch
  // waits for that first list so a record for an already-running session starts no pointless
  // restore. The promise resolves on success, on failure and when the list is not read at all.
  const sessionListReady = useRef<Promise<void> | null>(null);
  const resolveSessionList = useRef<(() => void) | null>(null);
  if (!sessionListReady.current) {
    sessionListReady.current = new Promise<void>((resolve) => { resolveSessionList.current = resolve; });
  }
  const [restoringIds, setRestoringIds] = useState<Set<string>>(() => new Set());
  const [restoreChoice, setRestoreChoice] = useState<import('../../types/launch').WorkbenchRestoreReport['failures'][number] | null>(null);
  const [restoreChoiceError, setRestoreChoiceError] = useState('');
  // One restore call shares a restore id; (restoreId, savedSessionId) publishes an ordered
  // stage stream, so a repeated or late event is dropped instead of reopening a done row.
  const restoreStages = useRef(new Map<string, number>());
  /** Only the first completion (or the record selected before the restart) takes the selection. */
  const restoreSelectionTaken = useRef(false);
  const restorePreferred = useRef<string | null>(readStoredSelection());
  function toRestoreRows(saved: SavedWorkbenchSession[]): RestoreRow[] {
    return saved.map((session) => ({ saved: session, stage: 'queued' as const, detail: '', candidates: [] }));
  }
  function markRestoreRowFailed(saved: SavedWorkbenchSession, detail: string, candidates: WorkbenchRestoreCandidate[]) {
    if (dismissedRestoreIds.current.has(saved.id)) return;
    const row: RestoreRow = { saved, stage: 'failed', detail, candidates };
    const index = restoreRowsRef.current.findIndex((item) => item.saved.id === saved.id);
    if (index < 0) { writeRestoreRows([...restoreRowsRef.current, row]); return; }
    const copy = [...restoreRowsRef.current];
    copy[index] = row;
    writeRestoreRows(copy);
  }
  function setRestoreRowStage(savedId: string, stage: RestoreRow['stage']) {
    const index = restoreRowsRef.current.findIndex((item) => item.saved.id === savedId);
    if (index < 0) return;
    const copy = [...restoreRowsRef.current];
    copy[index] = { ...copy[index], stage, detail: '' };
    writeRestoreRows(copy);
  }
  function dropRestoreRow(savedId: string) {
    if (!restoreRowsRef.current.some((item) => item.saved.id === savedId)) return;
    writeRestoreRows(restoreRowsRef.current.filter((item) => item.saved.id !== savedId));
  }
  /** A batch response may still mention the record after its failure was dismissed. */
  async function forgetRestoreRow(savedId: string) {
    try {
      await native.forgetWorkbenchRestore(savedId);
      dismissedRestoreIds.current.add(savedId);
      dropRestoreRow(savedId);
      updateCustomSessionNames((current) => {
        if (!Object.hasOwn(current, savedId)) return current;
        const next = { ...current };
        delete next[savedId];
        return next;
      });
      clearAcpDraft(savedId);
      forgetDraftAttachments(savedId);
    } catch (value) {
      setActionError(formatFailure(value, t('sessions.closeFailed'), t('sessions.closeNext')));
    }
  }
  /** Forgets every failed row at once; rows still waiting keep their own exit. */
  function forgetFailedRestoreRows() {
    const failed = restoreRowsRef.current.filter((row) => row.stage === 'failed' && !restoringIds.has(row.saved.id));
    void Promise.all(failed.map((row) => forgetRestoreRow(row.saved.id)));
  }
  /** The session list is the authority on what already runs: a saved record that is live must not
   *  keep a pending row, or it would wait forever for a restore that native deliberately skips. */
  function pruneLiveRestoreRows(sessions: WorkbenchSession[]) {
    const current = restoreRowsRef.current;
    if (!current.length) return;
    const next = current.filter((row) => !savedRecordIsLive(row.saved, sessions));
    if (next.length !== current.length) writeRestoreRows(next);
  }
  /** Replace one pending row with the real session, without waiting for a second list IPC. */
  function applyRestoredSession(savedId: string, snapshot: WorkbenchSession) {
    if (retiredSessionIds.current.has(snapshot.id)) return;
    remapLocalSelection({ [savedId]: snapshot.id });
    setArrangement((current) => remapArrangement(current, { [savedId]: snapshot.id }));
    remapSessionMetadata({ [savedId]: snapshot.id });
    if (savedId !== snapshot.id) { forgetSession(savedId, { preserveArrangement: true }); rebindFeedback({ [savedId]: snapshot.id }); }
    if (!firstSeenAt.current.has(snapshot.id)) firstSeenAt.current.set(snapshot.id, snapshot.startedAt ?? Date.now());
    pendingRestored.current.set(snapshot.id, snapshot);
    setSessions((current) => {
      const copy = current.filter((item) => item.id !== savedId || savedId === snapshot.id);
      const index = copy.findIndex((item) => item.id === snapshot.id);
      if (index < 0) return [...copy, snapshot];
      copy[index] = { ...copy[index], ...snapshot };
      return copy;
    });
    dropRestoreRow(savedId);
    liveSessionIds.current.add(snapshot.id);
    setSelectedId((current) => current === savedId ? snapshot.id : current);
    // The workbench already shows a real session: a restore fills a gap, it never takes the
    // selection from what the user is working in.
    if (liveSessionIds.current.size > 1) return;
    if (restoreSelectionTaken.current && restorePreferred.current !== savedId) return;
    restoreSelectionTaken.current = true;
    setSelectedId(snapshot.id);
  }
  async function applyRestoreReport(report: import('../../types/launch').WorkbenchRestoreReport, selectedRestoreId?: string) {
    // Older preview bridges may not implement restoration.
    if (!report || !report.restored || !Array.isArray(report.failures)) return;
    // A failure keeps its saved record and its own retry; the other rows are untouched.
    for (const failure of report.failures) {
      if (!failure?.session?.id || report.restored[failure.session.id]) continue;
      markRestoreRowFailed(failure.session, failure.detail, Array.isArray(failure.candidates) ? failure.candidates : []);
    }
    if (!Object.keys(report.restored).length) return;
    remapLocalSelection(report.restored);
    setArrangement((current) => remapArrangement(current, report.restored));
    remapSessionMetadata(report.restored);
    // 恢复后的会话是新 id：这批意见跟着新会话继续显示，是否再发仍要用户确认。
    rebindFeedback(report.restored);
    // Reports also replace old tabs when the progress event was not delivered.
    const replaced = new Set(Object.keys(report.restored).filter((id) => id !== report.restored[id]));
    for (const id of replaced) forgetSession(id, { preserveArrangement: true });
    setSessions((current) => current.filter((item) => !replaced.has(item.id)));
    writeRestoreRows(restoreRowsRef.current.filter((row) => !report.restored[row.saved.id]));
    // The per-record events already delivered their snapshots. Only a record whose event never
    // arrived (an older bridge) needs one list read as a completeness correction.
    const missing = Object.values(report.restored).filter((id) => !acpStore.known(id) && !allSessionsRef.current.some((item) => item.id === id));
    if (missing.length) applyListedSessions(await native.listWorkbenchSessions());
    setSelectedId((current) => {
      const mapped = (selectedRestoreId && report.restored[selectedRestoreId]) || (current && report.restored[current]);
      if (mapped) return mapped;
      const preferred = restorePreferred.current;
      if (preferred && report.restored[preferred] && !restoreSelectionTaken.current) {
        restoreSelectionTaken.current = true;
        return report.restored[preferred];
      }
      return current ?? null;
    });
  }
  async function restoreLocalSessions() {
    if (restoring) return;
    setRestoring(true);
    setRestoreError('');
    writeRestoreRows(restoreRowsRef.current.map((row) => row.stage === 'failed' ? row : { ...row, stage: 'queued', detail: '' }));
    restoreSelectionTaken.current = false;
    restoreStages.current.clear();
    try {
      const report = await native.restoreWorkbenchSessions();
      await applyRestoreReport(report);
      await settleRestoreRows(report);
    } catch (value) { setRestoreError(formatFailure(value, t('sessions.restoreFailed'), t('sessions.closeNext'))); }
    finally { setRestoring(false); }
  }
  /** The batch has answered: every record is either restored (row gone), failed (row kept with its
   *  retry) or already running (row pruned). Anything else would wait forever, so reconcile the
   *  leftovers against the real list once, then say so instead of leaving a dead row. */
  async function settleRestoreRows(report: import('../../types/launch').WorkbenchRestoreReport | null) {
    const restored = report?.restored ?? {};
    const failed = new Set((report?.failures ?? []).map((item) => item.session?.id));
    const unsettled = () => restoreRowsRef.current.filter((row) => !restored[row.saved.id] && !failed.has(row.saved.id));
    if (!unsettled().length) return;
    const listed = await native.listWorkbenchSessions().catch(() => null);
    const sessions = Array.isArray(listed) ? listed : allSessionsRef.current;
    if (Array.isArray(listed)) applyListedSessions(listed);
    for (const row of unsettled()) {
      if (savedRecordIsLive(row.saved, sessions)) dropRestoreRow(row.saved.id);
      else markRestoreRowFailed(row.saved, t('sessions.restoreOutcomeUnknown'), []);
    }
  }
  /** Retry one saved record on its own: a failure never re-runs the other rows. */
  async function retryRestoreRow(row: RestoreRow, nativeId: string | null = null): Promise<boolean> {
    const savedId = row.saved.id;
    setRestoringIds((current) => new Set(current).add(savedId));
    setRestoreRowStage(savedId, 'starting');
    setRestoreError('');
    try {
      const report = await native.restoreWorkbenchSession(savedId, nativeId);
      await applyRestoreReport(report, savedId);
      if (report?.restored?.[savedId]) return true;
      const failure = report?.failures?.find((item) => item.session?.id === savedId);
      // An older bridge that answers neither keeps the row, but never leaves it spinning.
      if (!failure) markRestoreRowFailed(row.saved, t('sessions.restoreFailed'), []);
      return false;
    } catch (value) {
      markRestoreRowFailed(row.saved, formatFailure(value, t('sessions.restoreFailed'), t('sessions.retryRestore')), row.candidates);
      return false;
    } finally {
      setRestoringIds((current) => { const next = new Set(current); next.delete(savedId); return next; });
    }
  }
  async function restoreChosenCandidate(nativeId: string) {
    const choice = restoreChoice;
    if (!choice || restoring) return;
    const row = restoreRowsRef.current.find((item) => item.saved.id === choice.session.id);
    if (!row) { setRestoreChoice(null); return; }
    setRestoreChoiceError('');
    const done = await retryRestoreRow(row, nativeId);
    if (done) { setRestoreChoice(null); return; }
    const failed = restoreRowsRef.current.find((item) => item.saved.id === choice.session.id);
    setRestoreChoiceError(failed?.detail ?? t('sessions.restoreFailed'));
  }
  async function reconnectLocalSession(session: WorkbenchSession) {
    if (busy || restoring || session.running) return;
    setBusy(`restore:${session.id}`);
    setRestoring(true);
    setActionError('');
    try {
      const report = await native.restoreWorkbenchSession(session.id);
      await applyRestoreReport(report, session.id);
      const failure = report.failures.find(item => item.session.id === session.id);
      if (failure?.candidates.length) {
        setRestoreChoiceError('');
        setRestoreChoice(failure);
      } else if (failure) setActionError(failure.detail);
    } catch (value) {
      setActionError(formatFailure(value, t('sessions.restoreFailed'), t('sessions.retryRestore')));
    } finally { setBusy(''); setRestoring(false); }
  }
  const remoteAcpRestore = useRef(new Set<string>());
  async function reconnectHostedConversation(id: string) {
    if (remoteAcpRestore.current.has(id)) return;
    remoteAcpRestore.current.add(id);
    setRestoringIds((current) => new Set(current).add(id));
    setActionError('');
    try {
      const report = await native.restoreWorkbenchSession(id);
      const replacement = report.restored[id];
      if (!replacement) throw new Error(report.failures.find((item) => item.session.id === id)?.detail || t('sessions.restoreFailed'));
      if (!acpStore.has(replacement)) registerConversation(await acp.session(replacement));
      await applyRestoreReport(report);
    } finally {
      remoteAcpRestore.current.delete(id);
      setRestoringIds((current) => { const next = new Set(current); next.delete(id); return next; });
    }
  }
  // Retry a dropped transport once when the selected conversation was live here.
  // A failed attempt leaves its original tab and manual recovery available.
  const lastLiveHostedTab = useRef<string | null>(null);
  const selectedConversation = selectedId ? conversations.get(selectedId) : undefined;
  useEffect(() => {
    if (!active || !selectedConversation?.hasSshOwner || !scopedSessions.some((row) => row.id === selectedConversation.id)) {
      lastLiveHostedTab.current = null;
      return;
    }
    if (acpIsLive(selectedConversation)) {
      lastLiveHostedTab.current = selectedConversation.id;
      return;
    }
    if (lastLiveHostedTab.current !== selectedConversation.id) return;
    lastLiveHostedTab.current = null;
    if (selectedConversation.endReason !== 'exited' || busy || restoring || !acpStore.get(selectedConversation.id)?.snapshot.nativeSessionId) return;
    void reconnectHostedConversation(selectedConversation.id).catch((error) => {
      setActionError(formatFailure(error, t('sessions.reattachFailed'), t('sessions.acpReattachHint')));
    });
  }, [active, selectedConversation, scopedSessions, busy, restoring]);
  // The saved records arrive beside the in-memory list: the pending rows are on screen before
  // any session has been restored. A bridge that does not answer this read keeps the old batch.
  useEffect(() => {
    if (!active || !nativeAvailable || autoLocalRestoreAttempted.current) return;
    autoLocalRestoreAttempted.current = true;
    let alive = true;
    // The attempt counts only once it has decided: rows shown and the batch started, or
    // nothing to restore. A run torn down earlier (leaving the workbench during startup,
    // StrictMode's double mount) releases the attempt, or its records would never restore.
    let decided = false;
    void native.listWorkbenchRestoreSessions().then((saved) => {
      if (!alive) return;
      if (!Array.isArray(saved)) { decided = true; void restoreLocalSessions(); return; }
      // Team member sessions belong solely to team recovery and are never restored as standalone tabs.
      const rows = toRestoreRows(saved.filter((item) => !!item && typeof item.id === 'string' && !item.teamId && !item.teamMemberId));
      const known = new Set(restoreRowsRef.current.map((row) => row.saved.id));
      // A record whose session is already running is not pending: native skips exactly those
      // records without an event or a failure, so a row for one could never settle.
      const pending = rows.filter((row) => !known.has(row.saved.id) && !savedRecordIsLive(row.saved, allSessionsRef.current));
      if (pending.length) writeRestoreRows([...restoreRowsRef.current, ...pending]);
      // Rows an earlier, torn-down run already showed are still waiting for their batch.
      const savedIds = new Set(rows.map((row) => row.saved.id));
      const ids = new Set(restoreRowsRef.current.filter((row) => row.stage === 'queued' && savedIds.has(row.saved.id)).map((row) => row.saved.id));
      if (!ids.size) { decided = true; return; }
      void sessionListReady.current?.then(() => {
        if (!alive) return;
        decided = true;
        // Every row was healed as already live: there is nothing to restore.
        if (!restoreRowsRef.current.some((row) => ids.has(row.saved.id))) return;
        void restoreLocalSessions();
      });
    }).catch(() => { if (alive) { decided = true; void restoreLocalSessions(); } })
      .finally(() => { if (alive) setRestoreListReady(true); });
    return () => {
      alive = false;
      if (!decided) autoLocalRestoreAttempted.current = false;
    };
  }, [active]);
  /**
   * Conversations live in the shared native host, not in this component. Keep the
   * ordered event stream subscribed even while the workbench page is inactive so
   * pending approvals/answers resolved elsewhere never leave stale Dock badges (R8).
   */
  useEffect(() => {
    if (!nativeAvailable) return;
    let alive = true;
    let stop: (() => void) | undefined;
    const reading = new Set<string>();
    const hydrate = () => {
      void readConversations().then(() => {
        if (alive) { setAcpListReady(true); setAcpListFailed(false); }
      }).catch(() => { if (alive) setAcpListFailed(true); /* The event stream is then the only source. */ });
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') hydrate();
    };
    // Subscribe BEFORE hydrating so events emitted while acp.list() is in
    // flight are buffered and folded instead of falling into an unlistened gap.
    void onAcpEvent((event: AcpEvent) => {
      if (!alive || !event || typeof event.sessionId !== 'string') return;
      if (acpStore.retired(event.sessionId) || retiredSessionIds.current.has(event.sessionId)) return;
      const known = acpStore.known(event.sessionId);
      // Folded with the other events of this frame, then only that session's view renders.
      acpStore.push(event);
      if (event.kind === 'status' && event.status.state === 'running') {
        clearDismissedInboxReadIds([event.sessionId]);
      } else if (event.kind === 'item' && event.item.kind === 'turn') {
        clearDismissedInboxReadIds([event.sessionId]);
        if (!inView(event.sessionId)) {
          setUnreadIds((current) => toggleInSet(current, event.sessionId, true));
        }
      }
      // A conversation this window has not seen yet (another window started it): read the
      // full snapshot rather than rendering a fragment of its event stream.
      if (!known && event.kind !== 'snapshot' && !reading.has(event.sessionId)) {
        reading.add(event.sessionId);
        void acp.session(event.sessionId).then(snapshot => { if (alive) registerConversation(snapshot); })
          .catch(() => {}).finally(() => reading.delete(event.sessionId));
      }
    }).then((unlisten) => {
      if (!alive) { unlisten(); return; }
      stop = unlisten;
      hydrate();
    }).catch(() => {
      if (alive) hydrate();
    });
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      alive = false;
      document.removeEventListener('visibilitychange', onVisible);
      stop?.();
    };
  }, []);
  useEffect(() => {
    if (!active || !nativeAvailable) return;
    let alive = true;
    void readConversations().then(() => {
      if (alive) { setAcpListReady(true); setAcpListFailed(false); }
    }).catch(() => { if (alive) setAcpListFailed(true); });
    return () => { alive = false; };
  }, [active, reload]);
  // Each saved record publishes its own stages. A restored record becomes a real session at
  // once; a failed one keeps the record and its retry, and never blocks the others.
  useEffect(() => {
    if (!nativeAvailable) return;
    let alive = true;
    let stop: (() => void) | undefined;
    void listen<WorkbenchRestoreEvent>('cliora:workbench-restore', (event) => {
      if (!alive) return;
      const payload = event.payload;
      if (!payload || typeof payload.restoreId !== 'string' || typeof payload.savedSessionId !== 'string') return;
      const rank = RESTORE_STAGE_RANK[payload.stage];
      if (!rank) return;
      const key = payload.restoreId + ':' + payload.savedSessionId;
      const seen = restoreStages.current.get(key) ?? 0;
      // A repeated stage, a step backwards, or anything after the final stage is a late
      // duplicate of a record that already settled.
      if (rank <= seen || seen >= RESTORE_STAGE_RANK.restored) return;
      restoreStages.current.set(key, rank);
      if (restoreStages.current.size > 512) restoreStages.current.clear();
      if (payload.stage === 'restored') {
        if (payload.session && typeof payload.session.id === 'string') applyRestoredSession(payload.savedSessionId, payload.session);
        // A restored conversation is not a PTY session: it publishes its own snapshot.
        else if (payload.acpSession && typeof payload.acpSession.id === 'string') {
          const restoredAcpId = payload.acpSession.id;
          registerConversation(payload.acpSession);
          remapLocalSelection({ [payload.savedSessionId]: restoredAcpId });
          setArrangement((current) => remapArrangement(current, { [payload.savedSessionId]: restoredAcpId }));
          remapSessionMetadata({ [payload.savedSessionId]: restoredAcpId });
          if (payload.savedSessionId !== restoredAcpId) {
            setSelectedId((current) => current === payload.savedSessionId ? restoredAcpId : current);
            forgetSession(payload.savedSessionId, { preserveArrangement: true });
            rebindFeedback({ [payload.savedSessionId]: restoredAcpId });
          }
          dropRestoreRow(payload.savedSessionId);
        }
        else dropRestoreRow(payload.savedSessionId);
        return;
      }
      if (payload.stage === 'failed') {
        const row = restoreRowsRef.current.find((item) => item.saved.id === payload.savedSessionId);
        if (row) markRestoreRowFailed(row.saved, payload.detail || t('sessions.restoreFailed'), Array.isArray(payload.candidates) ? payload.candidates : []);
        return;
      }
      setRestoreRowStage(payload.savedSessionId, payload.stage === 'starting' ? 'starting' : 'discovering');
    }).then((unlisten) => { if (alive) stop = unlisten; else unlisten(); }).catch(() => {});
    return () => { alive = false; stop?.(); };
  }, [t]);
  useEffect(() => {
    // On a host-change render selectedId can still name the previous host.
    // An empty/loading scope must not overwrite that host's remembered choice.
    if (!selectedId || restoring || !scopedSessions.some(item => item.id === selectedId)) return;
    rememberSelection(activeTargetId, selectedId);
  }, [activeTargetId, selectedId, scopedSessions, restoring]);
  const [clock, setClock] = useState(() => Date.now());
  const writers = useRef(new Map<string, (chunk: OutputChunk) => void>());
  const pending = useRef(new PendingTerminalOutput());
  const handles = useRef(new Map<string, TerminalHandle>());
  /** Mounted conversations: the quick input, a native drop and the pane menu reach them here. */
  const acpHandles = useRef(new Map<string, AcpConversationHandle>());

  const pasteAttachmentPaths = useCallback(async (sessionId: string, paths: string[]) => {
    // An upload can finish after switching hosts while its terminal stays mounted.
    const session = allSessionsRef.current.find((item) => item.id === sessionId);
    const handle = handles.current.get(sessionId);
    if (!session?.running || !handle) throw new Error(t('sessions.pasteFilesSessionUnavailable'));
    await handle.pasteAttachments(attachmentPastes(uiAdapterFor(session.toolId), paths));
    if (selectedIdRef.current === sessionId) handle.focus();
  }, [t]);
  const uploads = useSessionUploads({
    onUploaded: pasteAttachmentPaths,
    formatError: (error) => formatFailure(error, t('sessions.pasteFilesFailedTitle'), t('common.nativeError.retry')),
  });
  // Ended sessions keep their xterm buffers alive; mounting only the running, selected,
  // and most recently selected terminal bounds WebView memory. Re-selecting remounts from replay.
  const MOUNTED_ENDED_LIMIT = 1;
  const [recentSessionIds, setRecentSessionIds] = useState<string[]>([]);
  useEffect(() => {
    if (!selectedId) return;
    setRecentSessionIds((current) => current[0] === selectedId ? current : [selectedId, ...current.filter((id) => id !== selectedId)].slice(0, MOUNTED_ENDED_LIMIT));
  }, [selectedId]);

  // Hydrate persisted 2–4 pane grid layout from workbench_restore (SQLite) once on mount.
  useEffect(() => {
    if (!nativeAvailable || gridHydratedRef.current) return;
    gridHydratedRef.current = true;
    void native.getWorkbenchGridLayout().then((saved) => {
      if (!saved) return;
      setGridLayout((current) => (current.topology === '1' && current.panes.length === 0 ? normalizeGridState(saved as Partial<WorkbenchGridState>) : current));
    }).catch(() => {});
  }, []);

  // Persist grid layout to localStorage and workbench_restore (SQLite) whenever it changes.
  useEffect(() => {
    writeStoredGridLayout(gridLayout);
    if (!nativeAvailable) return undefined;
    const timer = window.setTimeout(() => {
      void native.saveWorkbenchGridLayout(gridLayout).catch(() => {});
    }, 180);
    return () => window.clearTimeout(timer);
  }, [gridLayout]);

  // Only measure sessions observed running here or started by this window.
  // A restored, already-ended candidate has no trustworthy completion time.
  const trackedCandidates = useRef(new Set<string>());
  useEffect(() => {
    const finished = new Map<string, number>();
    const watch: Array<() => void> = [];
    for (const group of compareGroups) {
      for (const candidate of group.candidates) {
        const id = candidate.sessionId;
        if (!id || candidate.finishedAt != null || candidate.cleanedUp) continue;
        const observe = (initial: boolean) => {
          const snapshot = acpStore.get(id)?.snapshot;
          const terminal = !snapshot && sessions.find(row => row.id === id);
          const ended = snapshot
            ? snapshot.state === 'closed' || snapshot.state === 'failed' || (snapshot.state === 'ready' && !!snapshot.lastTurnReason)
            : terminal && !terminal.running && (terminal.exitCode != null || terminal.exitReason === 'process_exit');
          if (ended && trackedCandidates.current.delete(id)) {
            const now = Date.now();
            if (initial) finished.set(id, now);
            else setCompareGroups(groups => finishCompareCandidates(groups, new Map([[id, now]])));
          } else if (snapshot?.state === 'running' || (terminal && terminal.running)) {
            trackedCandidates.current.add(id);
          }
        };
        observe(true);
        if (candidate.interaction === 'acp') watch.push(acpStore.subscribe(id, () => observe(false)));
      }
    }
    if (finished.size) setCompareGroups(groups => finishCompareCandidates(groups, finished));
    return () => watch.forEach(unsubscribe => unsubscribe());
  }, [compareGroups, sessions, acpStore]);

  const persistSessionEdits = useCallback((edits: WorkbenchEdit[]) => {
    if (!edits.length) return;
    setSessionMetaById(current => editSessionMetadata(current, edits));
    if (nativeAvailable) metaWriter.enqueue(...edits);
  }, [metaWriter]);

  const persistSessionMeta = useCallback((...patches: WorkbenchSessionMetaPatch[]) => {
    persistSessionEdits(patches.map(meta => ({ kind: 'patch', meta })));
  }, [persistSessionEdits]);

  // Dismiss the branch lineage menu on outside pointerdown or Escape (R3).
  useEffect(() => {
    if (!lineageMenuSessionId) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      const wrap = target?.closest('[data-branch-lineage-wrap]');
      if (wrap?.getAttribute('data-branch-lineage-wrap') === lineageMenuSessionId) return;
      setLineageMenuSessionId(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setLineageMenuSessionId(null);
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [lineageMenuSessionId]);

  // Hydrate Compare groups and session organization metadata from SQLite on mount,
  // performing a one-time idempotent migration from legacy localStorage if the import marker is absent (R2).
  useEffect(() => {
    if (!nativeAvailable) return;
    let cancelled = false;
    async function load() {
      let snapshot = await workbenchMeta.read();
      if (cancelled || !snapshot?.sessionMeta || !snapshot.compareGroups) return;
      if (!snapshot.legacyMigrated) {
        // Capture the initial state from this mount. Clicks and restores during
        // the read are queued separately, then applied over the saved rows.
        const payload = legacyWorkbenchData(compareGroups, customSessionNames, archivedIds, arrangement, starredKeys);
        const imported = await workbenchMeta.migrateFromLegacy(payload);
        if (cancelled) return;
        if (imported.alreadyMigrated || imported.importedCompareGroups || imported.importedSessionMeta) {
          snapshot = await workbenchMeta.read();
          if (cancelled) return;
        }
      }
      const { saved, groups, meta } = hydrateWorkbench(snapshot, metaWriter.start());
      savedCompareRef.current = saved;
      setCompareGroups(groups);
      setSessionMetaById(meta);
      const names: Record<string, string> = {};
      const archived = new Set<string>();
      const stars = new Set<string>();
      const sessionsById = new Map(allSessionsForMetaRef.current.map(row => [row.id, row]));
      const pinned: WorkbenchSessionMetaRecord[] = [];
      const ordered: WorkbenchSessionMetaRecord[] = [];
      for (const item of meta.values()) {
        if (item.customName) names[item.sessionId] = item.customName;
        if (item.archived) archived.add(item.sessionId);
        if (item.pinned) pinned.push(item);
        else if (item.sortOrder != null) ordered.push(item);
        if (item.starred) {
          const live = sessionsById.get(item.sessionId);
          const hostId = typeof item.meta?.starHostId === 'string' && item.meta.starHostId
            || (live && (libraryHostId(live.projectId, remoteProjectsForMetaRef.current) ?? live.targetId))
            || 'local';
          stars.add(JSON.stringify([hostId, item.sessionId]));
        }
      }
      const sort = (items: WorkbenchSessionMetaRecord[]) => items.sort((a, b) =>
        ((a.sortOrder ?? Number.MAX_SAFE_INTEGER) - (b.sortOrder ?? Number.MAX_SAFE_INTEGER))
          || (a.updatedAt - b.updatedAt)).map(item => item.sessionId);
      const pinnedIds = sort(pinned);
      const order = sort(ordered);
      const ranked = new Set([...pinnedIds, ...order]);
      setArrangement((prev) => ({
        ...prev, pinned: pinnedIds, order: [...order, ...prev.order.filter(id => !ranked.has(id))],
      }));
      setCustomSessionNames(names);
      writeStoredSessionNames(names);
      setArchivedIds(archived);
      writeStoredArchivedSessions(archived);
      setStarredKeys(stars);
      writeTaskStars(stars);
    }
    void load().catch(() => {
      if (!cancelled) setNotice(t('sessions.workbenchMetaReadFailed'));
    }).finally(() => {
      if (!cancelled) metaWriter.start();
    });
    return () => { cancelled = true; };
  }, [metaWriter]);

  useEffect(() => {
    writeStoredCompareGroups(compareGroups);
    if (!nativeAvailable) return;
    metaWriter.enqueue(...compareEdits(savedCompareRef.current, compareGroups));
    savedCompareRef.current = compareGroups;
  }, [compareGroups, metaWriter]);

  // Multi-pane grid keeps panes in fixed slots. Selecting a session that is not on screen
  // replaces the previously focused pane slot; selecting another visible pane only moves focus.
  const previousSelectedRef = useRef(selectedId);
  useEffect(() => {
    const previous = previousSelectedRef.current;
    previousSelectedRef.current = selectedId;
    if (!selectedId) return;
    setGridLayout((current) => {
      if (current.topology === '1' || current.panes.length === 0 || current.panes.includes(selectedId)) return current;
      const slot = previous ? current.panes.indexOf(previous) : -1;
      const nextPanes = [...current.panes];
      nextPanes[slot >= 0 ? slot : 0] = selectedId;
      const deduped = nextPanes.filter((id, idx) => nextPanes.indexOf(id) === idx);
      if (deduped.length <= 1) return { topology: '1', panes: [], ratio: 0.5 };
      return { ...current, panes: deduped };
    });
  }, [selectedId]);

  const availableScopedIds = useMemo(() => scopedSessions.map((item) => item.id), [scopedSessions]);
  const effectiveGrid = useMemo(
    () => resolveEffectiveGrid(gridLayout, {
      stageWidth,
      canvasWidth,
      focusedSessionId: selectedId,
      availableSessionIds: availableScopedIds,
    }),
    [gridLayout, stageWidth, canvasWidth, selectedId, availableScopedIds],
  );
  // Enlarging a pane is temporary. The picker, rail numbers and directional shortcuts
  // still describe the saved layout. Only on-screen sessions are marked as read.
  const gridSlots = effectiveGrid.multiPane ? effectiveGrid.visiblePanes : null;
  const enlargedId = enlargedPane && enlargedPane === selectedId && gridSlots?.includes(enlargedPane)
    ? enlargedPane : null;
  useEffect(() => {
    if (enlargedPane && !enlargedId) setEnlargedPane(null);
  }, [enlargedPane, enlargedId]);
  const split = enlargedId ? null : gridSlots;
  const visibleIds = useMemo(() => enlargedId ? [enlargedId] : effectiveGrid.visiblePanes, [effectiveGrid, enlargedId]);
  const visibleIdsRef = useRef(visibleIds);
  visibleIdsRef.current = visibleIds;
  const effectiveGridRef = useRef(effectiveGrid);
  effectiveGridRef.current = effectiveGrid;
  const activeRef = useRef(active);
  activeRef.current = active;
  // A session is in view only while the workbench is the page on screen: one that is merely
  // selected behind another page still has to say that its turn ended.
  // The same holds for one behind a team or a comparison.
  const inView = (id: string) => activeRef.current && sessionsShownRef.current && visibleIdsRef.current.includes(id);
  useEffect(() => {
    if (!active || !sessionsShown) return;
    for (const id of visibleIds) handles.current.get(id)?.seen();
    setUnreadIds((current) => visibleIds.some((id) => current.has(id)) ? new Set([...current].filter((id) => !visibleIds.includes(id))) : current);
    setAttentionIds((current) => visibleIds.some((id) => current.has(id)) ? new Set([...current].filter((id) => !visibleIds.includes(id))) : current);
    clearDismissedInboxReadIds(visibleIds);
  }, [active, sessionsShown, visibleIds, clearDismissedInboxReadIds]);
  // Returning focus or visibility to the workbench immediately clears bell/unread marks on
  // currently visible sessions and forces an authoritative attention snapshot sync (R8).
  useEffect(() => {
    const clearVisibleAndSync = () => {
      if (!activeRef.current || document.visibilityState !== 'visible') return;
      const shown = sessionsShownRef.current ? visibleIdsRef.current : [];
      if (shown.length) {
        setAttentionIds((current) => shown.some((id) => current.has(id)) ? new Set([...current].filter((id) => !shown.includes(id))) : current);
        setUnreadIds((current) => shown.some((id) => current.has(id)) ? new Set([...current].filter((id) => !shown.includes(id))) : current);
        clearDismissedInboxReadIds(shown);
      }
      setAttentionSyncSeq((seq) => seq + 1);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') clearVisibleAndSync();
    };
    window.addEventListener('focus', clearVisibleAndSync);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('focus', clearVisibleAndSync);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [clearDismissedInboxReadIds]);
  useEffect(() => {
    if (!active) return;
    setAttentionSyncSeq((seq) => seq + 1);
  }, [active]);
  // Ended or gone sessions must never retain a lingering terminal bell mark (R8).
  useEffect(() => {
    const runningIds = new Set(sessions.filter((item) => item.running).map((item) => item.id));
    setAttentionIds((current) => {
      let changed = false;
      for (const id of current) {
        if (!runningIds.has(id)) { changed = true; break; }
      }
      if (!changed) return current;
      return new Set([...current].filter((id) => runningIds.has(id)));
    });
  }, [sessions]);
  // Real process exit (running: true -> false) un-mutes dismissed inbox read state
  // and marks background confirmed-ended sessions unread (R13).
  useEffect(() => {
    const prevMap = prevSessionRunningRef.current;
    const currentIds = new Set<string>();
    const exitedIds: string[] = [];
    const unreadExitedIds: string[] = [];
    for (const item of sessions) {
      currentIds.add(item.id);
      const wasRunning = prevMap.get(item.id);
      if (wasRunning === true && !item.running) {
        exitedIds.push(item.id);
        if (!inView(item.id) && sessionConfirmedEnded(item)) {
          unreadExitedIds.push(item.id);
        }
      }
      prevMap.set(item.id, item.running);
    }
    for (const id of [...prevMap.keys()]) {
      if (!currentIds.has(id)) prevMap.delete(id);
    }
    if (exitedIds.length) clearDismissedInboxReadIds(exitedIds);
    if (unreadExitedIds.length) {
      setUnreadIds((current) => {
        let changed = false;
        const next = new Set(current);
        for (const id of unreadExitedIds) {
          if (!next.has(id)) { next.add(id); changed = true; }
        }
        return changed ? next : current;
      });
    }
  }, [sessions, clearDismissedInboxReadIds]);
  // Prune stale dismissed read-mute records once session/ACP lists settle (R13).
  useEffect(() => {
    if (!sessionListSucceeded || !acpListReady) return;
    const activeSessionIds = new Set<string>();
    for (const item of sessions) activeSessionIds.add(item.id);
    for (const id of conversations.keys()) activeSessionIds.add(id);
    const stale: string[] = [];
    for (const id of dismissedInboxDoneIdsRef.current) {
      if (!activeSessionIds.has(id)) stale.push(id);
    }
    if (stale.length) clearDismissedInboxReadIds(stale);
  }, [sessions, conversations, sessionListSucceeded, acpListReady, clearDismissedInboxReadIds]);
  useEffect(() => {
    const validIds = new Set(scopedSessions.map((item) => item.id));
    if (validIds.size > 0) {
      setGridLayout((current) => pruneGridSessions(current, validIds));
    }
  }, [scopedSessions]);

  const soundEnabledRef = useRef(soundEnabled);
  soundEnabledRef.current = soundEnabled;
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  const sessionsRef = useRef(scopedSessions);
  sessionsRef.current = scopedSessions;
  const findOpenRef = useRef(findOpen);
  findOpenRef.current = findOpen;
  const findQueryRef = useRef(findQuery);
  findQueryRef.current = findQuery;

  /**
   * 提示音 for conversations (R16), with the terminal's own rules: a finished turn, a
   * request waiting for this person, and an unexpected disconnect sound once; the
   * person already reading the session in a focused window is not reminded again, a
   * background conversation sounds whatever is on screen, and the gap keeps a burst
   * of turns from becoming a flood. Streamed output never reminds.
   */
  const acpNoticeRef = useRef(new Map<string, { previous: AcpNoticeState; at: number }>());
  useEffect(() => {
    const unmuteAcpIds: string[] = [];
    const unreadAcpIds: string[] = [];
    for (const [id, summary] of conversations) {
      const snapshot = acpStore.get(id)?.snapshot;
      const next: AcpNoticeState = {
        state: snapshot?.state ?? summary.state,
        pendingCount: summary.pendingCount,
        endReason: snapshot?.endReason ?? '',
      };
      const entry = acpNoticeRef.current.get(id) ?? null;
      const kind = entry ? acpNoticeEdge(entry.previous, next) : null;
      if (entry) {
        const wasRunning = entry.previous.state === 'running' || entry.previous.state === 'stopping';
        const startedNewTurn = entry.previous.state !== 'running' && next.state === 'running';
        const finishedTurn = kind === 'turn'
          || kind === 'disconnected'
          || (wasRunning && (next.state === 'ready' || next.state === 'ended' || next.state === 'failed'))
          || (entry.previous.state !== 'failed' && next.state === 'failed');
        if (startedNewTurn || finishedTurn) {
          unmuteAcpIds.push(id);
        }
        if (finishedTurn && !inView(id)) {
          unreadAcpIds.push(id);
        }
      }
      // The first sight of a conversation only records where it already stands.
      const now = Date.now();
      const allowed = kind != null && acpNoticeAllowed({
        soundEnabled: soundEnabledRef.current,
        viewing: activeRef.current && sessionsShownRef.current && id === selectedIdRef.current,
        windowFocused: documentVisible() && document.hasFocus(),
        now,
        lastAt: entry?.at ?? 0,
      });
      acpNoticeRef.current.set(id, { previous: next, at: allowed ? now : entry?.at ?? 0 });
      if (allowed && kind) playWorkbenchChime(acpNoticeChime(kind));
    }
    if (unmuteAcpIds.length) clearDismissedInboxReadIds(unmuteAcpIds);
    if (unreadAcpIds.length) {
      setUnreadIds((current) => {
        let changed = false;
        const next = new Set(current);
        for (const id of unreadAcpIds) {
          if (!next.has(id)) { next.add(id); changed = true; }
        }
        return changed ? next : current;
      });
    }
    // A closed conversation starts over if it ever comes back: nothing is remembered for it.
    for (const id of [...acpNoticeRef.current.keys()]) if (!conversations.has(id)) acpNoticeRef.current.delete(id);
  }, [conversations, acpStore, clearDismissedInboxReadIds]);

  // WebView2 can resolve a stale container query width; observe the actual workbench instead.
  useEffect(() => {
    const node = rootRef.current;
    if (!node) return;
    // The breakpoints were tuned with only an icon rail beside the workbench. What the open sidebar
    // takes beyond that comes from the same frame, so it still counts.
    const sidebar = railHost?.closest<HTMLElement>('.sidebar') ?? null;
    const update = () => {
      const width = node.clientWidth + Math.max(0, (sidebar?.getBoundingClientRect().width ?? 0) - FOLDED_SIDEBAR_WIDTH);
      const stageWidth = stageRef.current?.clientWidth ?? width;
      const captionReserve = stageWindowChrome === 'windows' ? 146 : stageWindowChrome === 'linux' ? 120 : 0;
      const barWidth = Math.max(0, stageWidth - captionReserve);
      const nextNarrow = width <= 720;
      const nextCompact = width <= 720;
      const nextTight = barWidth <= 760;
      node.toggleAttribute('data-narrow', nextNarrow);
      node.toggleAttribute('data-compact', nextCompact);
      node.toggleAttribute('data-tight', nextTight);
      setNarrowFrame((current) => current === nextNarrow ? current : nextNarrow);
      setCompactFrame((current) => current === nextCompact ? current : nextCompact);
      // The header lives in the stage column, so its room depends on the usable stage bar width
      // after subtracting desktop caption buttons, not the outer window width.
      setTightFrame((current) => current === nextTight ? current : nextTight);
      setStageWidth((current) => current === width ? current : width);
      const nextCanvasWidth = canvasRef.current?.clientWidth || stageWidth;
      setCanvasWidth((current) => current === nextCanvasWidth ? current : nextCanvasWidth);
      const nextCanvasHeight = canvasRef.current?.clientHeight || 0;
      setCanvasHeight((current) => current === nextCanvasHeight ? current : nextCanvasHeight);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    if (stageRef.current) observer.observe(stageRef.current);
    if (sidebar) observer.observe(sidebar);
    window.addEventListener('resize', update);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', update);
    };
  }, [railHost, stageWindowChrome]);

  // An empty list is the real empty state only once the saved records are known to be empty:
  // otherwise the pending rows (or one line of them) would flash away and come back.
  const restorePreviewKnown = !nativeAvailable || restoreListReady;
  const hasOrphanFeedback = !!feedback && activeTargetId === 'local' && !scopedSessions.some((item) => item.id === feedback.sessionId);
  const showEmpty = !loading && !scopedSessions.length && !restoreRows.length && restorePreviewKnown && !hasOrphanFeedback;
  // Unified direct-chat launcher state: empty workbench and explicit Alt+N share one data pipeline.
  const launcherOpen = sessionsShown && ((showEmpty && !listError) || newDialogOpen);
  useEffect(() => {
    if (!newDialogOpen || !launcherOpen) dialogPrefillDraftOnly.current = false;
  }, [newDialogOpen, launcherOpen]);

  const terminalTools = useMemo(
    // The host switch changes where a CLI runs. It does not change which CLI
    // choices are available in the launcher. Remote probing is shown on the
    // quick-start page, but must never hide options from the normal launcher.
    () => {
      const builtIn = tools.filter((item) => item.launchForm !== 'desktop' && item.launch?.state !== 'unsupported');
      if (activeTargetId !== 'local' || customAgentRows.length === 0) return builtIn;
      const customDescriptors: AdapterDescriptor[] = customAgentRows.map((agent) => ({
        id: agent.toolId,
        name: agent.name,
        interfaceFormats: [],
        projectModelOverride: false,
        yoloAvailable: true,
        launchForm: 'terminal',
        nativeConfig: { state: 'unsupported', reason: '' },
        launch: { state: 'supported', reason: '' },
        resume: { state: 'unsupported', reason: '' },
        resources: { state: 'unsupported', reason: '' },
        history: { state: 'unsupported', reason: '' },
        acp: {
          state: 'supported',
          evidence: 'handshake',
          reason: agent.description ?? '',
          defaultProtocol: 'auto',
          entry: {
            executable: agent.command,
            args: agent.args,
            origin: 'native',
            environment: { set: [], bindInstallation: [], remove: [] },
            versionRangeReason: '',
            capabilities: { session: true, authorization: true, cancel: true, resume: true },
            rejectsSystemProgram: false,
            yolo: { kind: 'client' },
          },
        },
      }));
      return [...builtIn, ...customDescriptors];
    },
    [tools, activeTargetId, customAgentRows],
  );
  // Custom agents start through their own API without worktree isolation.
  const compareTools = useMemo(() => terminalTools.filter(
    (tool) => !customAgentRows.some((custom) => custom.toolId === tool.id),
  ), [terminalTools, customAgentRows]);
  // Keep default compare candidates seeded once tools are loaded.
  useEffect(() => {
    if (compareCandidates.length === 0 && compareTools.length > 0) {
      setCompareCandidates(createDefaultCompareCandidates(compareTools, launchToolId));
    }
  }, [compareCandidates.length, compareTools, launchToolId]);
  const [choiceVersion, setChoiceVersion] = useState(0);
  const savedChoice = useMemo(
    () => launcherOpen ? readProjectChoice(activeTargetId, workspaceValue) : null,
    [activeTargetId, workspaceValue, launcherOpen, choiceVersion],
  );
  const choiceUnavailable = savedChoice?.tool === launchToolId && !terminalTools.some(tool => tool.id === launchToolId);
  const effectiveLaunchToolId = useMemo(
    () => choiceUnavailable ? '' : terminalTools.some((item) => item.id === launchToolId) ? launchToolId : terminalTools[0]?.id ?? '',
    [terminalTools, launchToolId, choiceUnavailable],
  );
  // Invalidating on cleanup also covers closing and reopening the exact same
  // workspace, switching away and back, or unmounting during a native prompt.
  useLayoutEffect(() => () => { launcherGeneration.current++; },
    [active, activeTargetId, effectiveLaunchToolId, workspaceValue, endpointId, launcherOpen, newDialogOpen, dialogInteraction, compareMode]);
  // An empty launcher disappears naturally when the first Compare session
  // arrives. Only an explicit change of launch intent cancels grid selection.
  useLayoutEffect(() => () => { compareGeneration.current++; },
    [active, activeTargetId, workspaceValue, endpointId, compareMode]);
  const launchSelection = useRef({ host: activeTargetId, tool: effectiveLaunchToolId, workspace: workspaceValue, open: launcherOpen });
  launchSelection.current = { host: activeTargetId, tool: effectiveLaunchToolId, workspace: workspaceValue, open: launcherOpen };
  const selectedLaunchTool = useMemo(
    () => terminalTools.find((item) => item.id === effectiveLaunchToolId) ?? null,
    [terminalTools, effectiveLaunchToolId],
  );
  /**
   * The selected tool's own ACP declaration, read from the adapter catalog instead of
   * assumed from the global start mode: a tool without a declared entry cannot hold a
   * conversation, and "declared" is not the same evidence as "verified".
   */
  const launchAcp = useMemo(() => {
    const capability = selectedLaunchTool?.acp ?? null;
    const state = capability?.state ?? 'unsupported';
    const refusal = remoteSshEnabled && activeTargetId !== 'local' ? capability?.remoteRefusal?.trim() : '';
    return {
      capability,
      state,
      usable: state !== 'unsupported' && !refusal,
      reason: refusal || capability?.reason?.trim() || '',
    };
  }, [selectedLaunchTool, activeTargetId, remoteSshEnabled]);
  /** The saved start mode is a conversation this tool cannot open; the dialog says so
   *  and offers the terminal instead of sending a launch the host would refuse. */
  const acpUnavailable = dialogInteraction === 'acp' && !launchAcp.usable;
  /** YOLO for this launch: a conversation reads the ACP entry's own YOLO declaration
   *  (every registered entry approves on the client side), a terminal the adapter's
   *  YOLO arguments. */
  const dialogYolo = useMemo(() => launchYoloSupport(selectedLaunchTool, dialogInteraction), [selectedLaunchTool, dialogInteraction]);
  useEffect(() => {
    if (!launcherOpen || acpProtocolTouched.current) return;
    setAcpProtocol(defaultAcpProtocol(selectedLaunchTool));
  }, [launcherOpen, selectedLaunchTool]);
  const selected = scopedSessions.find((item) => item.id === selectedId) ?? null;
  // Refresh the cheap branch hint while visible; enumerate checkouts only in the open menu.
  // A newly created worktree is read on each opening and while that menu remains visible.
  // A remote session reads its branch over the host's agent channel, like a local one;
  // its checkouts are not enumerated (the worktree menu stays local-only).
  const gitTarget = active && selected ? selected.id : null;
  const worktreeAnchor = gitTarget && selected && !selected.projectId?.startsWith('remote:')
    ? selected.directory || projects.find((item) => item.id === selected.projectId)?.path || null
    : null;
  const reviewTarget = active && selected ? selected.id : null;
  const selectedReview = reviewTarget ? reviewStates.get(reviewTarget) : null;
  const returnedReviewId = selectedReview?.status === 'returned' ? reviewResultKey(selectedReview) : null;
  const codeStatusNeeded = worktreeMenuOpen || (!!gitTarget && !!returnedReviewId);
  useEffect(() => {
    const ids = new Set([...sessions.map(session => session.id), ...conversations.keys()]);
    const retain = <T,>(current: Map<string, T>) => {
      if ([...current.keys()].every((id) => ids.has(id))) return current;
      return new Map([...current].filter(([id]) => ids.has(id)));
    };
    setGitContexts(retain);
    setCodeStatuses(retain);
    setCodeStatusUnknown(retain);
    setCodeStatusReviews(retain);
    setReviewReadKeys(retain);
    setReviewStates(retain);
  }, [sessions, conversations]);
  useEffect(() => {
    const reviews = new Set([...reviewStates.values()].map(reviewResultKey));
    for (const id of announcedReviews.current) {
      if (!reviews.has(id)) announcedReviews.current.delete(id);
    }
  }, [reviewStates]);
  useEffect(() => {
    setGitWorktrees(null);
    setWorktreeListState('idle');
    setWorktreeListError('');
    setWorktreeStatuses(new Map());
  }, [worktreeAnchor]);
  useEffect(() => {
    if (!nativeAvailable || !gitTarget) return;
    let alive = true;
    let requested = false;
    let fallbackRead = false;
    const visible = () => document.visibilityState !== 'hidden';
    const read = async () => {
      if (!visible() || requested) return;
      requested = true;
      // An effect restart (menu/focus/session change) waits for the prior read.
      // Its obsolete queued work is discarded before starting more native I/O.
      await gitReadPending.current;
      if (!alive || !visible()) { requested = false; return; }
      let needsFallback = false;
      const context = native.workbenchGitContext(gitTarget).then((value) => {
        if (!alive) return;
        const next = value && (value.branch || value.commit) ? value : null;
        // A missing/unreadable HEAD must not hide otherwise discoverable worktrees.
        // Probe once for this target, rather than enumerating on every idle tick.
        needsFallback = !next && !fallbackRead;
        if (needsFallback) fallbackRead = true;
        setGitContexts((current) => {
          if (current.has(gitTarget) && JSON.stringify(current.get(gitTarget)) === JSON.stringify(next)) return current;
          const map = new Map(current);
          map.set(gitTarget, next);
          return map;
        });
      }).catch(() => {
        needsFallback = alive && !fallbackRead;
        if (needsFallback) fallbackRead = true;
      });
      const worktrees = context.then(() => {
        if (!alive || !worktreeAnchor || (!worktreeMenuOpen && !needsFallback)) return;
        setWorktreeListState((current) => current === 'loading' ? current : 'loading');
        return native.gitWorktrees(worktreeAnchor).then((list) => {
          if (!alive) return;
          const next = Array.isArray(list) ? list : [];
          setGitWorktrees((current) => {
            if (current?.anchor === worktreeAnchor && JSON.stringify(current.trees) === JSON.stringify(next)) return current;
            return { anchor: worktreeAnchor, trees: next };
          });
          setWorktreeListState('ready');
          setWorktreeListError('');
        }).catch((error) => {
          // A read failure is not an empty repository: keep whatever list was read last
          // and let the menu retry instead of claiming there is nothing to switch to.
          if (!alive) return;
          setWorktreeListState('error');
          setWorktreeListError(formatFailure(error, t('sessions.worktreeListFailed'), t('sessions.failureHint')));
        });
      }).catch(() => {});
      const pending = Promise.all([context, worktrees]);
      gitReadPending.current = pending;
      await pending;
      if (gitReadPending.current === pending) gitReadPending.current = null;
      requested = false;
    };
    read();
    const timer = window.setInterval(read, 15_000);
    window.addEventListener('focus', read);
    document.addEventListener('visibilitychange', read);
    return () => { alive = false; window.clearInterval(timer); window.removeEventListener('focus', read); document.removeEventListener('visibilitychange', read); };
  }, [gitTarget, worktreeAnchor, nativeAvailable, gitReadSeq, worktreeMenuOpen]);
  // Full status is needed only in the menu or to verify a returned review.
  // Keep at most one native scan in flight, even across session switches.
  // 迟到响应直接丢弃；读取失败保留上一次可读的值，但明确标成未知并允许重试。
  useEffect(() => {
    if (!nativeAvailable || !reviewTarget || !codeStatusNeeded) return;
    let alive = true;
    // A read settling is not a review passing: only a ready state records the review key.
    const markReadSettled = () => {
      if (!returnedReviewId) return;
      setReviewReadKeys((current) => {
        if (current.get(reviewTarget) === returnedReviewId) return current;
        const map = new Map(current);
        map.set(reviewTarget, returnedReviewId);
        return map;
      });
    };
    // The verified key is written only after workbench_code_status answered state=ready.
    const markReviewVerified = () => {
      if (!returnedReviewId) return;
      setCodeStatusReviews((current) => {
        if (current.get(reviewTarget) === returnedReviewId) return current;
        const map = new Map(current);
        map.set(reviewTarget, returnedReviewId);
        return map;
      });
    };
    const read = async () => {
      await codeReadPending.current;
      if (!alive) return;
      const pending = native.workbenchCodeStatus(reviewTarget).then((value) => {
        if (!alive || !value || value.sessionId !== reviewTarget || (value.state !== 'ready' && value.state !== 'unknown')) return;
        setCodeStatuses((current) => { const map = new Map(current); map.set(reviewTarget, value); return map; });
        if (value.state === 'ready') {
          setCodeStatusUnknown((current) => { if (!current.get(reviewTarget)) return current; const map = new Map(current); map.delete(reviewTarget); return map; });
          markReviewVerified();
        } else {
          // An unknown state leaves the review unverified and the retry available.
          setCodeStatusUnknown((current) => { if (current.get(reviewTarget)) return current; const map = new Map(current); map.set(reviewTarget, true); return map; });
        }
        markReadSettled();
      }).catch(() => {
        if (!alive) return;
        // A failed read is unknown, never a confirmed review or "no changes".
        setCodeStatusUnknown((current) => { if (current.get(reviewTarget)) return current; const map = new Map(current); map.set(reviewTarget, true); return map; });
        markReadSettled();
      });
      codeReadPending.current = pending;
      await pending;
      if (codeReadPending.current === pending) codeReadPending.current = null;
    };
    void read();
    return () => { alive = false; };
  }, [reviewTarget, worktreeAnchor, codeStatusNeeded, returnedReviewId, codeReadSeq, nativeAvailable, focusToken, reviewSignal?.token]);
  // A fresh menu (or repository, list or retry) starts from nothing known: an unread status
  // must never render as "0 changes". The filter alone keeps what was already read.
  useEffect(() => {
    setWorktreeStatuses(new Map());
    statusRequested.current = new Set();
    if (!worktreeMenuOpen) setWorktreeQuery('');
  }, [worktreeMenuOpen, worktreeAnchor, gitWorktrees, worktreeStatusSeq]);
  const shownWorktreeKey = worktreeMenuOpen && worktreeAnchor && worktreeAnchor === gitWorktrees?.anchor
    ? menuWorktrees(gitWorktrees.trees, worktreeQuery).shown.map((tree) => tree.path).join('\n') : '';
  // Status is read only for the checkouts the open menu shows, in small batches, so a repository
  // with hundreds of worktrees costs a screenful of reads. Closing the menu or switching
  // repository drops every late answer.
  useEffect(() => {
    if (!nativeAvailable || !shownWorktreeKey) return;
    let alive = true;
    const paths = shownWorktreeKey.split('\n').filter((path) => !statusRequested.current.has(path));
    if (!paths.length) return;
    const done = new Set<string>();
    for (const path of paths) statusRequested.current.add(path);
    const readOne = async (path: string) => {
      try {
        const value = await native.worktreeStatus(path);
        if (!alive) return;
        done.add(path);
        const usable = !!value && typeof value === 'object' && (value.state === 'ready' || value.state === 'unknown');
        setWorktreeStatuses((current) => {
          const map = new Map(current);
          map.set(path, usable ? { status: value, error: '' } : { status: null, error: t('sessions.worktreeStatusFailed') });
          return map;
        });
      } catch (error) {
        if (!alive) return;
        done.add(path);
        setWorktreeStatuses((current) => {
          const map = new Map(current);
          map.set(path, { status: null, error: formatFailure(error, t('sessions.worktreeStatusFailed'), '') });
          return map;
        });
      }
    };
    void (async () => {
      for (let index = 0; index < paths.length && alive; index += 3) {
        await Promise.all(paths.slice(index, index + 3).map(readOne));
      }
    })();
    // Reads cut short by a new filter are asked again if their rows are still shown.
    const requested = statusRequested.current;
    return () => { alive = false; for (const path of paths) if (!done.has(path)) requested.delete(path); };
  }, [shownWorktreeKey, worktreeMenuOpen, worktreeAnchor, gitWorktrees, nativeAvailable, worktreeStatusSeq, t]);
  // Real stages of an explicit creation. An event only updates an operation this page
  // started; unknown or late ids are dropped and the command result stays final.
  useEffect(() => {
    if (!nativeAvailable) return;
    let alive = true;
    let stop: (() => void) | undefined;
    void listen<WorktreeLaunchEvent>('cliora:worktree-launch', (event) => {
      if (!alive) return;
      const payload = event.payload;
      if (!payload || typeof payload.operationId !== 'string') return;
      setWorktreeOps((current) => {
        const index = current.findIndex((item) => item.operationId === payload.operationId);
        if (index < 0) return current;
        const operation = current[index];
        // A finished operation is final; a late event must not reopen it.
        if (operation.stage === 'succeeded') return current;
        // A prepare retry reuses an existing worktree, so the planner's leading
        // "creating" must not move the row backwards.
        if (operation.retry && payload.stage === 'creating') return current;
        if (payload.stage !== 'failed' && WORKTREE_STAGE_RANK[payload.stage] < WORKTREE_STAGE_RANK[operation.stage]) return current;
        const copy = [...current];
        const nextLogs = payload.logLine
          ? [...(operation.logs ?? []), payload.logLine].slice(-200)
          : operation.logs;
        copy[index] = {
          ...operation,
          stage: payload.stage,
          worktreePath: payload.worktreePath ?? operation.worktreePath,
          branch: payload.branch ?? operation.branch,
          sessionId: payload.sessionId ?? operation.sessionId,
          error: payload.stage === 'failed' ? payload.error ?? operation.error : operation.error,
          failedAt: payload.stage === 'failed' && operation.stage !== 'failed' ? operation.stage : operation.failedAt,
          logs: nextLogs,
          copySummary: payload.copySummary ?? operation.copySummary,
        };
        return copy;
      });
    }).then((unlisten) => { if (alive) stop = unlisten; else unlisten(); }).catch(() => {});
    return () => { alive = false; stop?.(); };
  }, []);
  // A finished creation is announced once and then leaves the stage on its own.
  useEffect(() => {
    if (!worktreeOps.some((item) => item.stage === 'succeeded')) return;
    const timer = window.setTimeout(() => setWorktreeOps((current) => current.filter((item) => item.stage !== 'succeeded')), 4000);
    return () => window.clearTimeout(timer);
  }, [worktreeOps]);
  // 审查状态由 native 注册表判定，这里只读取最新一条。打开菜单、收到回执和切换会话
  // 都会重读，因此被新链接取代的旧请求不会被迟到的回执改写。
  useEffect(() => {
    if (!nativeAvailable || !reviewTarget) return;
    let alive = true;
    void native.twiglaneReviewState(reviewTarget).then((value) => {
      if (!alive || !value || typeof value.reviewId !== 'string' || value.sessionId !== reviewTarget) return;
      setReviewStates((current) => { const map = new Map(current); map.set(value.sessionId, value); return map; });
      setReviewClock(Date.now());
    }).catch(() => {});
    return () => { alive = false; };
  }, [reviewTarget, nativeAvailable, reviewSignal?.token, gitReadSeq, focusToken, focusSessionId]);
  // 10 秒内没有 accepted/rejected 就是"打开结果未知"：系统接受 URL 不等于 Twiglane 已打开。
  useEffect(() => {
    if (!reviewTarget) return;
    const review = reviewStates.get(reviewTarget);
    if (!review || review.status !== 'opening') return;
    const left = review.createdAt + REVIEW_UNKNOWN_MS - Date.now();
    if (left <= 0) return;
    const timer = window.setTimeout(() => setReviewClock(Date.now()), left + 20);
    return () => window.clearTimeout(timer);
  }, [reviewTarget, reviewStates, reviewClock]);
  // 返回结果只在一次新的 returned 到达时说一次；状态还没读到时先不宣布，避免把
  // 待复核声明当成成功。
  useEffect(() => {
    if (!reviewTarget) return;
    const review = reviewStates.get(reviewTarget);
    if (!review || review.status !== 'returned' || announcedReviews.current.has(reviewResultKey(review))) return;
    if (review.protocolVersion === 1) {
      if (!review.remoteCheck) return;
      announcedReviews.current.add(reviewResultKey(review));
      setNotice(describeReview(review, review.remoteCheck, false).text);
      return;
    }
    // The notice may report an unconfirmed result, so a settled read is enough here;
    // the verified label itself is still written only by a ready state.
    if (reviewReadKeys.get(reviewTarget) !== reviewResultKey(review)) return;
    const status = codeStatuses.get(reviewTarget) ?? null;
    const unknownStatus = !!codeStatusUnknown.get(reviewTarget);
    if (!status && !unknownStatus) return;
    announcedReviews.current.add(reviewResultKey(review));
    setNotice(describeReview(review, status, unknownStatus).text);
  }, [reviewTarget, reviewStates, codeStatuses, codeStatusUnknown, reviewReadKeys]);
  const sessionPromptContext = useCallback((session: WorkbenchSession): PromptContext | null => {
    const host = libraryHostId(session.projectId, remoteProjects);
    if (!host) return null;
    // The binding saved at launch wins while its project still has that repository. A session continued
    // from 记录 or restored by an older build has none, so a local one falls back to its directory.
    const saved = businessContexts.find(item => item.sessionId === session.id);
    const valid = saved && businessWorkspaces.some(workspace => workspace.id === saved.workspaceId && workspace.repositories.some(repository => repository.id === saved.repositoryId)) ? saved : null;
    // Until the project list has loaded, a saved binding is kept as-is rather than judged stale.
    const scope = valid ?? (host === 'local' ? inferWorkspaceScope(session, businessWorkspaces) : null) ?? (businessWorkspaces.length ? null : saved);
    return { targetId: host === 'local' ? null : host, workspaceId: scope?.workspaceId ?? null, repositoryId: scope?.repositoryId ?? null };
  }, [remoteProjects, businessContexts, businessWorkspaces]);
  const promptContextBySessionId = useMemo(() => {
    const map = new Map<string, PromptContext | null>();
    for (const session of sessions) {
      map.set(session.id, sessionPromptContext(session));
    }
    for (const session of conversationRows) {
      map.set(session.id, sessionPromptContext(session));
    }
    return map;
  }, [sessions, conversationRows, sessionPromptContext]);
  /** The project binding a launch derived from a local session carries over (a new conversation
   *  in its directory, a restart or copy, a native session continued in a new pane), so the new
   *  session keeps the project its prompts, label and records belong to. */
  function inheritedBinding(session: WorkbenchSession): { workspaceId: string; repositoryId: string } | Record<string, never> {
    if (session.remoteSessionId || session.projectId?.startsWith('remote:')) return {};
    const context = sessionPromptContext(session);
    return context?.workspaceId && context.repositoryId ? { workspaceId: context.workspaceId, repositoryId: context.repositoryId } : {};
  }
  const dialogPromptContext: PromptContext = {
    targetId: activeTargetId === 'local' ? null : activeTargetId,
    workspaceId: activeTargetId === 'local' ? businessSelection?.workspaceId ?? null : null,
    repositoryId: activeTargetId === 'local' ? businessSelection?.repositoryId ?? null : null,
  };
  const runningCount = scopedSessions.filter((item) => item.running).length;
  const endedCount = scopedSessions.filter(sessionConfirmedEnded).length;

  function flashCopied(state: 'path' | 'output' | 'selection' | 'empty' | 'branch') {
    window.clearTimeout(copyTimerRef.current);
    setCopiedState(state);
    copyTimerRef.current = window.setTimeout(() => setCopiedState(null), 1800);
  }

  const updateFontSize = useCallback((nextSize: number) => setTerminalFontSize(nextSize), []);

  function focusSession(id: string | null | undefined) {
    if (!id) return;
    const conversation = acpHandles.current.get(id);
    if (conversation) {
      conversation.focus();
      return;
    }
    handles.current.get(id)?.focus();
  }

  const focusSessionRef = useRef(focusSession);
  focusSessionRef.current = focusSession;

  const scheduleFindRefresh = useCallback((id: string) => {
    if (!findOpenRef.current || !findQueryRef.current.trim() || findRefreshTimer.current) return;
    if (id !== selectedIdRef.current) return;
    findRefreshTimer.current = window.setTimeout(() => {
      findRefreshTimer.current = 0;
      setFindRevision((current) => current + 1);
    }, 140);
  }, []);

  function openFind() {
    setAppearanceOpen(false);
    setShortcutsOpen(false);
    setFindOpen(true);
    requestAnimationFrame(() => { findInputRef.current?.focus(); findInputRef.current?.select(); });
  }

  function toggleComposer(target?: boolean) {
    const currentId = selectedIdRef.current;
    if (currentId && acpStore.has(currentId)) {
      setAppearanceOpen(false);
      setComposerOpen(false);
      if (target !== false) requestAnimationFrame(() => acpHandles.current.get(currentId)?.focus());
      return;
    }
    const next = target ?? !composerOpen;
    setAppearanceOpen(false);
    setComposerOpen(next);
    if (next) requestAnimationFrame(() => {
      const node = composerInputRef.current;
      if (node) {
        node.focus();
        node.setSelectionRange(node.value.length, node.value.length);
      }
    });
    else focusSession(selectedId);
  }

  const closeAppearance = useCallback(() => setAppearanceOpen(false), []);
  const closeShortcuts = useCallback(() => setShortcutsOpen(false), []);
  const toggleProjectGroup = useCallback((groupKey: string) => {
    setCollapsedProjects((current) => {
      const next = new Set(current);
      if (next.has(groupKey)) next.delete(groupKey);
      else next.add(groupKey);
      writeStoredCollapsedProjects(next);
      return next;
    });
  }, []);

  // Losslessly migrate legacy collapsed group keys (`project:<id>`, `remote:<id>`,
  // un-normalized `dir:<path>`) once project metadata arrives (R1 + R2).
  useEffect(() => {
    if (!projects.length && !remoteProjects.length) return;
    setCollapsedProjects((current) => {
      if (!current.size) return current;
      const migrated = migrateCollapsedProjectKeys(current, projects, remoteProjects);
      if (!migrated.changed) return current;
      writeStoredCollapsedProjects(migrated.keys);
      return migrated.keys;
    });
  }, [projects, remoteProjects]);

  const toggleClosedCompares = useCallback(() => {
    setClosedComparesCollapsed((current) => {
      try { localStorage.setItem(CLOSED_COMPARES_KEY, String(!current)); } catch { /* Storage is optional. */ }
      return !current;
    });
  }, []);

  const toggleArchivedCollapsed = useCallback(() => {
    setArchivedCollapsed((current) => {
      const next = !current;
      writeStoredArchivedCollapsed(next);
      return next;
    });
  }, []);

  // Prune stale local archive ids only once PTY listing, ACP listing, and local restore have all
  // succeeded and settled, preventing startup races or list failures from wiping valid archives (R1).
  useEffect(() => {
    if (loading || !sessionListSucceeded || !acpListReady || !restoreListReady || restoring || restoreRows.length > 0) return;
    const liveIds = new Set<string>([
      ...sessions.map((item) => item.id),
      ...conversationRows.map((item) => item.id),
    ]);
    setArchivedIds((current) => {
      if (!current.size) return current;
      let changed = false;
      const next = new Set<string>();
      for (const token of current) {
        if (token.startsWith('remote:') || liveIds.has(token)) {
          next.add(token);
        } else {
          changed = true;
        }
      }
      if (!changed) return current;
      writeStoredArchivedSessions(next);
      return next;
    });
  }, [loading, sessionListSucceeded, acpListReady, restoreListReady, restoring, restoreRows.length, sessions, conversationRows]);

  const bridge = useRef<TerminalBridge>(null as unknown as TerminalBridge);
  bridge.current = {
    writeError: (error) => setActionError(formatFailure(error, t('sessions.writeFailed'), t('sessions.retry'))),
    linkError: (error) => {
      // A link that does not resolve is a passing note, not a standing error: it clears itself.
      const message = formatFailure(error, t('sessions.openLinkFailed'), t('sessions.retry'));
      setActionError(message);
      window.clearTimeout(linkErrorTimer.current);
      linkErrorTimer.current = window.setTimeout(() => setActionError((value) => value === message ? '' : value), 6000);
    },
    bell: (id) => {
      if (soundEnabledRef.current) playWorkbenchChime('bell');
      if (activeRef.current && sessionsShownRef.current && id === selectedIdRef.current && document.hasFocus()) return;
      setAttentionIds((current) => {
        if (current.has(id)) return current;
        const next = new Set(current);
        next.add(id);
        return next;
      });
    },
    title: (id, raw) => {
      const cleaned = cleanTerminalTitle(raw);
      // The spinner frame a CLI prepends to its title advances many times a second. It lives in
      // its own store, so only the span that shows it re-renders; the workbench keeps the title
      // text, which is what the list, the search and the header actually show.
      const { glyph, text } = splitActivityGlyph(cleaned);
      publishActivityGlyph(id, glyph);
      setTitles((current) => {
        const previous = current.get(id) ?? '';
        if (splitActivityGlyph(previous).text === text) return current;
        const next = new Map(current);
        if (cleaned) next.set(id, cleaned); else next.delete(id);
        return next;
      });
    },
    semantics: (id, value) => {
      setSemanticsById((current) => {
        if (current.has(id) && current.get(id) === value) return current;
        const next = new Map(current);
        if (value) next.set(id, value); else next.delete(id);
        return next;
      });
    },
    command: (id, value) => {
      const prev = previousCommandByIdRef.current.get(id) ?? null;
      if (value) previousCommandByIdRef.current.set(id, value);
      else previousCommandByIdRef.current.delete(id);
      if (value) {
        const commandFinished = prev?.phase === 'running' && (value.phase === 'finished' || (value.finished && !prev.finished));
        const programFinished = prev?.program?.state === 'working' && value.program?.state !== 'working';
        const programErrored = prev?.program?.state !== 'error' && value.program?.state === 'error';
        if ((commandFinished || programFinished || programErrored) && dismissedInboxDoneIdsRef.current.has(id)) {
          clearDismissedInboxReadIds([id]);
          if (!inView(id)) {
            setUnreadIds((current) => toggleInSet(current, id, true));
          }
        }
      }
      setCommandById((current) => {
        if (current.has(id) && current.get(id) === value) return current;
        const next = new Map(current);
        if (value) next.set(id, value); else next.delete(id);
        return next;
      });
    },
    inView,
    outputActive: (id, isActive) => {
      setActiveOutputIds((current) => toggleInSet(current, id, isActive));
      if (isActive && !inView(id) && !dismissedInboxDoneIdsRef.current.has(id)) {
        setUnreadIds((current) => toggleInSet(current, id, true));
      }
    },
    outputWritten: (id) => scheduleFindRefresh(id),
    shortcut: (action) => {
      if (action === 'find') openFind();
      else if (action === 'composer') { if (selected?.running) toggleComposer(); }
      else if (action === 'split') toggleSplit();
      else if (action === 'rail') toggleRail();
      else if (action === 'inbox') setInboxOpen((v) => !v);
      else if (action === 'palette') onTogglePalette?.();
      else if (action === 'companionTerminal') {
        const cur = sessionsRef.current.find((item) => item.id === selectedIdRef.current);
        const snap = cur ? acpStore.get(cur.id)?.snapshot : null;
        const isLocal = !!cur && !cur.projectId?.startsWith('remote:') && snap?.transport?.target !== 'endpoint' && cur.toolId !== 'endpoint';
        if (isLocal) setCompanionOpen((v) => !v);
      }
      else if (action === 'zoomIn') updateFontSize(fontSize + 1);
      else if (action === 'zoomOut') updateFontSize(fontSize - 1);
      else if (action === 'zoomReset') updateFontSize(TERMINAL_FONT_SIZE_DEFAULT);
      else if (action === 'newSession') { if (terminalTools.length) openNewSessionDialog(); }
      else if (action.startsWith('slot')) {
        const slot = Number(action.slice(4));
        if (slot >= 1 && slot <= 9) switchWorkbenchSlot(slot - 1);
      }
      else stepSession(action === 'nextSession' ? 1 : -1);
    },
    canSwitch: () => {
      const ids = switchableSessionIdsRef.current;
      return ids.length > 1 || (!!selectedIdRef.current && ids.length > 0 && !ids.includes(selectedIdRef.current));
    },
    scrolled: (id, away) => setScrolledIds((current) => {
      if (current.has(id) === away) return current;
      const next = new Set(current);
      if (away) next.add(id); else next.delete(id);
      return next;
    }),
    copied: () => flashCopied('selection'),
    // Status bar removed: hovered terminal links fall back to pointer-anchored floating tooltips.
    linkHintHost: () => null,
    grid: () => {},
    directory: (id, directory) => {
      void native.setWorkbenchDirectory(id, directory).then((canonical) => {
        setSessions((current) => current.map((item) => item.id === id ? { ...item, directory: canonical } : item));
        setGitContexts((current) => {
          if (!current.has(id)) return current;
          const next = new Map(current);
          next.delete(id);
          return next;
        });
      }).catch(() => {});
    },
  };

  const acpBridge = useRef<AcpConversationBridge>(null as unknown as AcpConversationBridge);
  const acpSessionRow = (id: string): WorkbenchSession | null =>
    conversationRows.find((item) => item.id === id) ?? allSessionsRef.current.find((item) => item.id === id) ?? null;
  acpBridge.current = {
    send: (id, text, attachments) => promptConversation(id, text, attachments),
    stop: (id) => stopConversation(id),
    forceStop: (id, turnId) => forceStopConversation(id, turnId),
    answer: (id, requestId, optionId) => answerConversation(id, requestId, optionId),
    answerAccess: (id, accessId, decision) => answerConversationAccess(id, accessId, decision),
    revokeGrants: (id, kinds) => acp.revokeGrants(id, kinds),
    killTerminal: (id, terminalId) => acp.killTerminal(id, terminalId),
    cancelWorkItem: (id, kind, target, subagent) => acp.cancelWorkItem(id, kind, target, subagent),
    openPath: (id, target, options) => openConversationPath(id, target, options),
    openTwiglane: async (id) => { const row = acpSessionRow(id); if (row) await startReview(row, true); },
    setMode: (id, modeId) => acp.setMode(id, modeId),
    setConfig: (id, configId, value) => acp.setConfig(id, configId, value),
    setAutoApprove: (id, enabled) => acp.setAutoApprove(id, enabled),
    setPermissionProfile: (id, profile) => acp.setPermissionProfile(id, profile),
    addPermissionRule: async (id, requestId) => { await acp.addPermissionRule(id, requestId); },
    authenticate: (id, methodId) => acp.authenticate(id, methodId),
    loginTerminal: async (id) => { const row = acpSessionRow(id); if (row) await launchInDirectory(row, 'terminal', true); },
    openTerminal: async (id) => { const row = acpSessionRow(id); if (row) await launchInDirectory(row, 'terminal'); },
    previewTerminalLogin: (id) => {
      const row = acpSessionRow(id);
      if (!row) return Promise.reject(new Error(t('sessions.listFailed')));
      return native.previewLaunch(terminalLoginRequest(row));
    },
    logout: (id, methodId) => acp.logout(id, methodId),
    cancelHistory: (id) => cancelHistoryRequests(id),
    respondElicitation: (id, requestId, action, content) => acp.respondElicitation(id, requestId, action, content),
    respondUrlElicitation: (id, requestId, action) => acp.respondUrlElicitation(id, requestId, action),
    openUrlElicitation: (id, elicitationId) => acp.openElicitationUrl(id, elicitationId),
    listFiles: (id, query) => acp.listFiles(id, query, 50),
    readImage: (id, path) => acp.readImage(id, path),
    readWorkspaceImage: (id, path) => acp.readWorkspaceImage(id, path),
    nativeSessions: (id, cursor) => acp.nativeSessions(id, cursor),
    deleteNativeSession: (id, nativeId) => acp.deleteNativeSession(id, nativeId),
    resumeNative: async (id, nativeId) => { const row = acpSessionRow(id); if (row) await resumeNativeConversation(row, nativeId); },
    reattachRemote: (id) => reconnectHostedConversation(id),
    newConversation: async (id) => { const row = acpSessionRow(id); if (row) await cloneSession(row); },
    reconnect: async (id) => {
      const reconnected = await acp.reconnect(id);
      if (reconnected) registerConversation(reconnected);
    },
    resumeHistory: async (id) => {
      const current = acpStore.get(id)?.snapshot;
      // An endpoint session whose transport is already closed/failed must open a live
      // transport generation first before invoking session/resume on the remote peer (R2).
      if (current?.transport?.target === 'endpoint' && current.transport.phase !== 'ready') {
        const reconnected = await acp.reconnect(id);
        if (reconnected) registerConversation(reconnected);
      }
      const resumed = await acp.resumeSession(id);
      if (resumed) registerConversation(resumed);
    },
    worktreeChanges: (id) => acp.worktreeChanges(id),
    worktreeFileDiff: (id, path) => acp.worktreeFileDiff(id, path),
    checkpoints: (id) => acp.checkpoints(id),
    previewRevert: (id, turnId, path) => acp.previewRevert(id, turnId, path),
    revertCheckpoint: (id, turnId, path) => acp.revertCheckpoint(id, turnId, path),
    reviewFileDiff: (id, scope, path) => acp.reviewFileDiff(id, scope, path),
    revertHunk: (id, scope, path, baseRef, expectedHash, hunk) => acp.revertHunk(id, scope, path, baseRef, expectedHash, hunk),
    undoRevert: (id, undoId) => acp.undoRevert(id, undoId),
    forkSession: async (id, sourceNativeId, messageId, options) => {
      // An edited prompt is sent by the new conversation once the fork is resumed
      // (ADR-4); nothing is prefilled then.
      const forked = await acp.forkSession(id, sourceNativeId, messageId, options?.initialPrompt ?? null);
      if (forked) {
        persistSessionMeta({
          sessionId: forked.id,
          parentSessionId: id,
          forkAnchorId: messageId ?? null,
        });
        const prefill = options?.initialPrompt ? '' : options?.prefillDraft ?? '';
        if (prefill.trim()) writeAcpDraft(forked.id, prefill);
        registerConversation(forked);
        onFailure(null);
        if (options?.notice) setNotice(options.notice);
        selectPendingSession(forked.id, forked.projectId);
        if (prefill.trim()) {
          requestAnimationFrame(() => {
            const handle = acpHandles.current.get(forked.id);
            handle?.fillDraft(prefill);
            handle?.focus();
          });
        }
      }
    },
    newConversationWithSummary: async (id, summaryPrompt, options) => {
      const row = acpSessionRow(id);
      const snap = acpStore.get(id)?.snapshot;
      if (options?.openDialog || !row || snap?.transport?.target === 'endpoint' || row.toolId === 'endpoint') {
        const remoteId = row?.projectId?.startsWith('remote:') ? row.projectId.slice('remote:'.length) : undefined;
        const remoteProject = remoteId ? remoteProjects.find((item) => item.id === remoteId) : undefined;
        if (options?.notice) setNotice(options.notice);
        openNewSessionDialog({
          ...(row && row.toolId !== 'endpoint' ? { toolId: row.toolId } : {}),
          ...(remoteId ? { remoteProjectId: remoteId } : row?.projectId ? { projectId: row.projectId } : row?.directory ? { directory: row.directory } : {}),
          initialPrompt: summaryPrompt,
          interaction: 'acp',
          prefillDraftOnly: !!options?.prefillDraft,
        }, remoteProject?.targetId);
        return;
      }
      await launchInDirectory(row, 'acp', false, summaryPrompt, {
        notice: options?.notice,
        rethrow: !!options?.prefillDraft,
      });
    },
    exportMarkdown: (destination, content) => acp.exportMarkdown(destination, content),
    searchRevision: scheduleFindRefresh,
    inspectorState: (id, next) => {
      setInspectorStates((current) => {
        const prev = current[id];
        if (
          prev
          && prev.open === next.open
          && prev.hasContent === next.hasContent
          && prev.badgeCount === next.badgeCount
          && prev.badgeWarning === next.badgeWarning
          && prev.dockedWidth === next.dockedWidth
          && prev.changesCount === next.changesCount
          && prev.view === next.view
        ) {
          return current;
        }
        return { ...current, [id]: next };
      });
    },
    setInspectorOpen: (id, open) => {
      setInspectorPrefs((current) => (current[id] === open ? current : { ...current, [id]: open }));
    },
    openCompanionTerminal: (id) => {
      const row = acpSessionRow(id);
      const snap = acpStore.get(id)?.snapshot;
      if (!row || row.projectId?.startsWith('remote:') || snap?.transport?.target === 'endpoint') return;
      selectSession(id, false);
      setCompanionOpen(true);
    },
    distillMessage: (id, kind, text) => {
      ++distillGeneration.current;
      const row = acpSessionRow(id);
      const snap = acpStore.get(id)?.snapshot;
      setDistillRequest({
        kind,
        title: row ? stableTitle(taskTitle(row)) : (snap?.info?.title ?? ''),
        content: text,
        sourceToolId: row?.toolId ?? snap?.toolId ?? null,
        projectPath: row?.remoteSessionId || row?.projectId?.startsWith('remote:') || snap?.transport?.target === 'remote'
          ? null : row?.directory ?? snap?.directory ?? null,
      });
    },
    quickHandoffMessage: (id, text) => {
      const row = acpSessionRow(id);
      if (row) void openQuickHandoff(row, text);
    },
    openLibrary: onOpenLibrary,
  };

  // Subscribe to ACP bridge package lifecycle events from Tools so launcher readiness refreshes immediately (R9).
  useEffect(() => {
    if (!nativeAvailable) return;
    let alive = true;
    let stop: (() => void) | undefined;
    void onAcpDependencyChanged(() => {
      if (!alive) return;
      setAcpDependencySeq((value) => value + 1);
      setReload((value) => value + 1);
    }).then((unlisten) => { if (alive) stop = unlisten; else unlisten(); }).catch(() => {});
    return () => { alive = false; stop?.(); };
  }, []);

  // Resolve canonical Git repository main checkouts for all loaded local session directories (R2).
  const localDirectoriesKey = useMemo(() => {
    const dirs = new Set<string>();
    for (const session of [...sessions, ...conversationRows]) {
      if (session.projectId?.startsWith('remote:') || !session.directory) continue;
      const snap = acpStore.get(session.id)?.snapshot;
      if (snap?.transport?.target === 'endpoint' || session.toolId === 'endpoint') continue;
      dirs.add(session.directory);
    }
    return [...dirs].sort().join('\n');
  }, [sessions, conversationRows, acpStore]);

  useEffect(() => {
    if (!nativeAvailable || !localDirectoriesKey) return;
    const dirs = localDirectoriesKey.split('\n').filter(Boolean);
    if (!dirs.length) return;
    let alive = true;
    void native.resolveGitRoots(dirs).then((resolved) => {
      if (!alive || !resolved || typeof resolved !== 'object') return;
      setGitRoots((current) => ({ ...current, ...resolved }));
    }).catch(() => {});
    return () => { alive = false; };
  }, [localDirectoriesKey, gitReadSeq, ledger]);

  const appliedTeamPrefill = useRef<number | null>(null);
  useEffect(() => {
    if (!teamPrefill || !agentTeamsEnabled || appliedTeamPrefill.current === teamPrefill.token) return;
    appliedTeamPrefill.current = teamPrefill.token;
    const { token: _, ...seed } = teamPrefill;
    openTeamForm(seed);
  }, [teamPrefill, agentTeamsEnabled]);

  // Consume Home-to-Workbench launcher prefill intents (e.g. "New Worktree thread", R1).
  useEffect(() => {
    if (!launcherPrefill || appliedLauncherPrefillToken.current === launcherPrefill.token) return;
    appliedLauncherPrefillToken.current = launcherPrefill.token;
    const { token, submit, targetId = 'local', ...prefill } = launcherPrefill;
    const opened = openNewSessionDialog(prefill, targetId);
    if (!submit) return;
    // A project added on the other page a moment ago is missing from the lists read here earlier.
    const listed = !nativeAvailable ? null
      : prefill.projectId ? native.listProjects().then((rows) => { if (Array.isArray(rows)) setProjects(rows); })
      : prefill.remoteProjectId ? native.listRemoteProjects().then((rows) => { if (Array.isArray(rows)) setRemoteProjects(rows); }) : null;
    void Promise.allSettled([opened, listed]).then(() => setSubmittedPrefill(token));
  }, [launcherPrefill]);
  // Everything the request chose is in the launcher now: this is its own start button, with its own checks and errors.
  const [submittedPrefill, setSubmittedPrefill] = useState(0);
  useEffect(() => {
    if (!submittedPrefill) return;
    setSubmittedPrefill(0);
    if (newDialogOpen && submittedPrefill === appliedLauncherPrefillToken.current) void launchFromDialog();
  }, [submittedPrefill]);

  // A launch elsewhere asks the workbench to focus its new session once. Returning to the
  // page later must keep whatever the user selected since, not jump back to that launch.
  const appliedFocusToken = useRef<number | null>(null);
  // A conversation started from another page (Records, Library…) is not in the PTY list,
  // and this inactive workbench heard none of its events. Read it directly so the terminal
  // list arriving first cannot drop the pending focus and fall back to an older selection.
  const focusLookup = useRef<string | null>(null);
  useEffect(() => {
    if (!focusSessionId) return;
    const knownSnapshot = acpStore.get(focusSessionId)?.snapshot ?? null;
    const knownTerminal = allSessionsRef.current.find((item) => item.id === focusSessionId) ?? null;
    selectPendingSession(focusSessionId, knownSnapshot?.projectId ?? knownTerminal?.projectId);
    if (!nativeAvailable || acpStore.known(focusSessionId)) return;
    const id = focusSessionId;
    focusLookup.current = id;
    void acp.session(id).then((snapshot) => {
      if (snapshot && snapshot.id === id) {
        registerConversation(snapshot);
        selectPendingSession(id, snapshot.projectId);
      }
    }).catch(() => {}).finally(() => {
      if (focusLookup.current !== id) return;
      focusLookup.current = null;
      // Do not release pending selection for a PTY session whose listWorkbenchSessions() is still in flight.
      if (!sessionListSucceededRef.current || acpStore.known(id) || allSessionsRef.current.some((item) => item.id === id)) return;
      // Neither a conversation nor a listed terminal: release the pending selection.
      if (pendingSelectionId.current === id) pendingSelectionId.current = null;
      setSelectedId((current) => current === id && !allSessionsRef.current.some((item) => item.id === id)
        ? sessionsRef.current.find((item) => item.running)?.id ?? sessionsRef.current[0]?.id ?? null
        : current);
    });
  }, [focusSessionId, focusToken]);

  useEffect(() => {
    if (!selectedId) return;
    setAttentionIds((current) => {
      if (!current.has(selectedId)) return current;
      const next = new Set(current);
      next.delete(selectedId);
      return next;
    });
  }, [selectedId]);

  useEffect(() => () => {
    window.clearTimeout(copyTimerRef.current);
    window.clearTimeout(linkErrorTimer.current);
    window.clearTimeout(findRefreshTimer.current);
  }, []);

  const hasRunningScoped = scopedSessions.some((item) => item.running);
  useEffect(() => {
    if (!active || !hasRunningScoped) return;
    setClock(Date.now());
    const timer = window.setInterval(() => setClock(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [active, hasRunningScoped]);

  // A terminal whose CLI names no task takes the title of its saved record, which appears after the first question.
  const untitledKey = sessions.filter((item) => item.running && !item.projectId?.startsWith('remote:') && !ownTitle(item)).map((item) => item.id).join('|');
  useEffect(() => {
    if (!nativeAvailable || !untitledKey) return;
    let alive = true;
    const read = () => {
      if (document.visibilityState === 'hidden') return;
      void native.listHistorySessions({ limit: 60 }).then((listed) => {
        if (alive && Array.isArray(listed)) setNameRecords((current) => JSON.stringify(current) === JSON.stringify(listed) ? current : listed);
      }).catch(() => { /* The CLI and branch still name the session. */ });
    };
    read();
    const timer = window.setInterval(read, 60_000);
    return () => { alive = false; window.clearInterval(timer); };
  }, [untitledKey]);

  useEffect(() => {
    if (!nativeAvailable) { setLoading(false); return; }
    let alive = true;
    const stops: Array<() => void> = [];
    const push = (sessionId: string, chunk: OutputChunk) => {
      if (retiredSessionIds.current.has(sessionId)) return;
      const write = writers.current.get(sessionId);
      if (write) write(chunk);
      else pending.current.push(sessionId, chunk);
    };
    void listen<WorkbenchOutput>('cliora:session-output', (event) => {
      if (!alive || companionTerminalIds.current.has(event.payload.sessionId)) return;
      push(event.payload.sessionId, { data: event.payload.dataBase64, offset: typeof event.payload.offset === 'number' ? event.payload.offset : undefined });
    }).then((stop) => { if (alive) stops.push(stop); else stop(); }).catch(() => {});
    void listen<WorkbenchSession>(SESSION_CREATED_EVENT, (event) => {
      if (!alive) return;
      const created = event.payload;
      if (!created?.id || retiredSessionIds.current.has(created.id) || companionTerminalIds.current.has(created.id)) return;
      if (!firstSeenAt.current.has(created.id)) firstSeenAt.current.set(created.id, created.startedAt ?? Date.now());
      liveSessionIds.current.add(created.id);
      const cached = sessionStateUpdates.current.get(created.id);
      const merged = cached && (cached.stateRevision ?? 0) > (created.stateRevision ?? 0)
        ? { ...created, ...cached }
        : created;
      setSessions((current) => {
        const index = current.findIndex((item) => item.id === merged.id);
        if (index >= 0) {
          if ((current[index].stateRevision ?? 0) > (merged.stateRevision ?? 0)) return current;
          const updated = [...current];
          updated[index] = { ...updated[index], ...merged };
          return updated;
        }
        return [...current, merged];
      });
    }).then((stop) => { if (alive) stops.push(stop); else stop(); }).catch(() => {});
    void listen<SessionGridEvent | PtyGridState>(SESSION_GRID_EVENT, (event) => {
      if (!alive || !event.payload) return;
      const grid = normalizeSessionGridEvent(event.payload);
      if (!grid.sessionId) return;
      setPtyGrids((current) => ({ ...current, [grid.sessionId]: grid }));
    }).then((stop) => { if (alive) stops.push(stop); else stop(); }).catch(() => {});
    void mobileRemote.listPtyGrids().then((grids) => {
      if (!alive || !Array.isArray(grids) || grids.length === 0) return;
      setPtyGrids((current) => {
        const next = { ...current };
        for (const item of grids) {
          const grid = normalizeSessionGridEvent(item);
          if (grid.sessionId && !next[grid.sessionId]) next[grid.sessionId] = grid;
        }
        return next;
      });
    }).catch(() => {});
    void listen<WorkbenchSession>('cliora:session-state', (event) => {
      if (!alive) return;
      const next = event.payload;
      if (retiredSessionIds.current.has(next.id) || companionTerminalIds.current.has(next.id)) return;
      const known = sessionStateUpdates.current.get(next.id);
      if (known && (known.stateRevision ?? 0) > (next.stateRevision ?? 0)) return;
      sessionStateUpdates.current.set(next.id, next);
      // Exit events can trail tab removal. Bound the small pre-list/tail cache
      // rather than retaining one snapshot for every session ever closed.
      const limit = allSessionsRef.current.length + 32;
      while (sessionStateUpdates.current.size > limit) {
        const oldest = sessionStateUpdates.current.keys().next().value;
        if (oldest === undefined) break;
        sessionStateUpdates.current.delete(oldest);
      }
      setSessions((current) => {
        const index = current.findIndex((item) => item.id === next.id);
        if (index < 0 || (current[index].stateRevision ?? 0) > (next.stateRevision ?? 0)) return current;
        const updated = [...current];
        updated[index] = { ...updated[index], ...next };
        return updated;
      });
    }).then((stop) => { if (alive) stops.push(stop); else stop(); }).catch(() => {});
    void listen<{ sessionId: string }>(SESSION_CLOSED_EVENT, (event) => {
      if (!alive || !event.payload?.sessionId) return;
      handleExternalSessionClosedRef.current(event.payload.sessionId);
    }).then((stop) => { if (alive) stops.push(stop); else stop(); }).catch(() => {});
    void listen<WorkbenchExit>('cliora:session-exit', (event) => {
      if (!alive || retiredSessionIds.current.has(event.payload.sessionId) || companionTerminalIds.current.has(event.payload.sessionId)) return;
      if (soundEnabledRef.current) playWorkbenchChime('exit');
      setActiveOutputIds((current) => {
        if (!current.has(event.payload.sessionId)) return current;
        const next = new Set(current);
        next.delete(event.payload.sessionId);
        return next;
      });
      setSessions((current) => current.map((item) => item.id === event.payload.sessionId
        && (event.payload.stateRevision === undefined || (item.stateRevision ?? 0) <= event.payload.stateRevision)
        ? { ...item, running: false, exitCode: event.payload.exitCode ?? null, ...(event.payload.stateRevision === undefined ? {} : { stateRevision: event.payload.stateRevision }) } : item));
    }).then((stop) => { if (alive) stops.push(stop); else stop(); }).catch(() => {});
    return () => { alive = false; pending.current.clear(); stops.forEach((stop) => { void Promise.resolve(stop()).catch(() => {}); }); };
  }, []);

  useEffect(() => {
    if (!active || !nativeAvailable) return;
    let alive = true;
    setLoading(true);
    setSessionListSucceeded(false);
    // Attach the terminal as soon as its in-memory session is available. Project
    // directory checks and host/settings discovery can finish after CLI output.
    const listedSessions = native.listWorkbenchSessions();
    void listedSessions.then((listed) => {
      if (!alive) return;
      if (!Array.isArray(listed)) return;
      const next = listed;
      const now = Date.now();
      for (const item of next) if (!firstSeenAt.current.has(item.id)) firstSeenAt.current.set(item.id, item.startedAt ?? now);
      applyListedSessions(next);
      setSessionListSucceeded(true);
      setSessionsListed(true);
      setListError('');
      const takeFocus = !!focusSessionId
        && appliedFocusToken.current !== focusToken
        && (next.some((item) => item.id === focusSessionId) || acpStore.known(focusSessionId));
      if (takeFocus) appliedFocusToken.current = focusToken;
      setSelectedId((current) => {
        if (takeFocus) return focusSessionId;
        if (current && (acpStore.known(current) || next.some((item) => item.id === current))) return current;
        if (current && pendingSelectionId.current === current && (acpStore.known(current) || newLaunchPending.current || focusLookup.current === current)) return current;
        if (current && pendingSelectionId.current === current) pendingSelectionId.current = null;
        // Only the scoped selection effect may choose a fallback. The global
        // list can arrive before remote projects and must not pick another host.
        return null;
      });
      for (const session of next) {
        const write = writers.current.get(session.id);
        if (write) pending.current.drain(session.id).forEach(write);
      }
    }).catch((value) => {
      if (alive) setListError(formatFailure(value, t('sessions.listFailed'), t('sessions.listNext')));
    }).finally(() => {
      if (alive) setLoading(false);
      // Whatever the outcome, the restore batch must not wait on this forever.
      resolveSessionList.current?.();
    });
    void native.listProjects().then((listed) => {
      if (alive) setProjects(Array.isArray(listed) ? listed : []);
    }).catch(() => {});
    refreshLedger();
    return () => { alive = false; };
  }, [active, focusToken, focusSessionId, reload, remoteSshEnabled, t]);

  useEffect(() => { lastRemoteDiscovery.current.clear(); }, [reload, remoteSshEnabled]);
  // The shell reads the hosts again after each change in settings. Its newer list replaces the one read
  // here, or choosing a host saved a moment ago would fall back to this device.
  useEffect(() => { setLoadedRemoteTargets(null); }, [syncedRemoteTargets]);
  useEffect(() => {
    if (!active || !nativeAvailable) return;
    const last = lastRemoteDiscovery.current.get(activeTargetId);
    if (last !== undefined && Date.now() - last < FOCUS_REFRESH_INTERVAL) return;
    let alive = true;
    let quiet: number | undefined;
    let reported = '';
    // One read per visit. Coming back while it runs joins it; a host left behind gets a moment to finish
    // connecting, so a short look elsewhere does not start over, and is then let go.
    const discover = () => {
      const key = JSON.stringify([getRemoteIdentity(activeTargetId), reload]);
      let discovery = remoteDiscoveries.current.get(activeTargetId);
      if (discovery?.key !== key) {
        discovery?.controller.abort();
        const controller = new AbortController();
        const started = { key, controller, read: native.listRemoteSessions(activeTargetId, { signal: controller.signal }) };
        discovery = started;
        remoteDiscoveries.current.set(activeTargetId, started);
        const settled = () => { if (remoteDiscoveries.current.get(activeTargetId) === started) remoteDiscoveries.current.delete(activeTargetId); };
        void started.read.then(settled, settled);
      }
      window.clearTimeout(discovery.leaving);
      if (getRemoteHostResults().get(activeTargetId) === 'ok') quiet = window.setTimeout(() => setConnectingHost(activeTargetId), KNOWN_HOST_QUIET);
      else setConnectingHost(activeTargetId);
      return discovery.read;
    };
    const connected = () => { if (alive) { window.clearTimeout(quiet); setConnectingHost(null); } };
    const report = (detail: string) => { reported = detail; setActionError(detail); };
    const listedRemoteProjects = remoteSshEnabled ? native.listRemoteProjects().catch(() => null) : Promise.resolve([] as RemoteProject[]);
    const listedRemoteTargets = remoteSshEnabled ? native.listRemoteTargets().catch(() => null) : Promise.resolve([] as RemoteTarget[]);
    void listedRemoteProjects.then((listed) => {
      if (alive && Array.isArray(listed)) setRemoteProjects(listed);
    });
    void listedRemoteTargets.then((listed) => {
      // Keep the shell's saved hosts until a real query finishes.
      if (alive && remoteSshEnabled && Array.isArray(listed)) setLoadedRemoteTargets(listed);
    });
    const listedRemoteSessions = remoteSshEnabled && activeTargetId !== 'local'
      ? discover().catch((error) => {
          if (alive) {
            const detail = formatFailure(error, t('sessions.reattachFailed'), t('sessions.reattachNext'));
            report(detail);
            setHostFailure({ targetId: activeTargetId, detail });
          }
          return null;
        })
      : Promise.resolve([]);
    void listedRemoteSessions.then(connected);
    void Promise.all([listedRemoteProjects, listedRemoteTargets, listedRemoteSessions]).then(async ([remoteProjects, remoteTargets, remoteSessions]) => {
      if (!alive
        || !Array.isArray(remoteProjects) || !Array.isArray(remoteTargets) || !Array.isArray(remoteSessions)) return;
      if (!remoteSessions.length) {
        setHostFailure((current) => current?.targetId === activeTargetId ? null : current);
        lastRemoteDiscovery.current.set(activeTargetId, Date.now());
        return;
      }
      // Discovery can finish after local restoration or a user launch. Compare
      // the index with a fresh, unscoped list instead of the startup snapshot.
      const latest = await native.listWorkbenchSessions();
      if (!alive) return;
      if (Array.isArray(latest)) {
        lastRemoteDiscovery.current.set(activeTargetId, Date.now());
        const projectTargets = new Map(remoteProjects.map((item) => [`remote:${item.id}`, item.targetId]));
        const validTargetIds = new Set(remoteTargets.filter((item) => item.enabled).map((item) => item.id));
        const identity = (targetId: string, remoteSessionId: string) => JSON.stringify([targetId, remoteSessionId]);
        const attached = new Set([...latest, ...allSessionsRef.current].flatMap((session) => {
          const targetId = session.projectId ? projectTargets.get(session.projectId) : undefined;
          return targetId && session.remoteSessionId ? [identity(targetId, session.remoteSessionId)] : [];
        }));
        const indexed = remoteSessions.filter((item) => {
            if (!item?.remoteSessionId || item.controlled || !item.projectId || !item.toolId || projectTargets.get(`remote:${item.projectId}`) !== item.targetId || !validTargetIds.has(item.targetId)) return false;
            const key = identity(item.targetId, item.remoteSessionId);
            if (attached.has(key)) return false;
            attached.add(key);
            return true;
          });
        const requests = indexed.map((item) => native.launchCli({
          toolId: item.toolId,
          projectId: `remote:${item.projectId}`,
          sessionId: null,
          remoteIntent: { kind: 'reattach', remoteSessionId: item.remoteSessionId },
          ...(item.interaction === 'acp' ? { interaction: 'acp' as const, protocol: 'auto' as const } : {}),
          mode: item.mode ?? 'normal',
          directory: item.directory ?? null,
          initialPrompt: null,
          resumeLatest: false,
          worktreeIntent: 'given',
        }));
        if (requests.length) void Promise.allSettled(requests).then((results) => {
          const failure = results.find((result) => result.status === 'rejected');
          if (failure) {
            lastRemoteDiscovery.current.delete(activeTargetId);
            const detail = formatFailure(failure.reason, t('sessions.reattachFailed'), t('sessions.reattachNext'));
            if (alive) report(detail);
            setHostFailure({ targetId: activeTargetId, detail });
          } else setHostFailure((current) => current?.targetId === activeTargetId ? null : current);
          return native.listWorkbenchSessions();
        }).then((sessions) => { if (alive && Array.isArray(sessions)) applyListedSessions(sessions); }).catch(() => {});
      }
    }).catch(() => { /* Session list failures are reported by the attachment above. */ });
    return () => {
      alive = false;
      window.clearTimeout(quiet);
      setConnectingHost(null);
      // This host's failure must not stay on screen under the next host's name.
      if (reported) setActionError((current) => current === reported ? '' : current);
      const discovery = remoteDiscoveries.current.get(activeTargetId);
      if (discovery) discovery.leaving = window.setTimeout(() => discovery.controller.abort(), LEFT_HOST_GRACE);
    };
  }, [active, activeTargetId, reload, remoteSshEnabled, t]);

  useEffect(() => {
    // The dialog keeps only a YOLO choice this launch can express: a conversation's entry
    // must declare a YOLO form, a terminal launch needs the adapter's YOLO arguments, and
    // an endpoint launch carries its own client-side YOLO mode regardless of the local tool.
    if (!endpointId && !dialogYolo.available && launchMode === 'yolo') setLaunchMode('normal');
    if (!selectedLaunchTool?.resumeLatestAvailable && resumeLatest) setResumeLatest(false);
    if (dialogInteraction === 'acp' && resumeLatest) setResumeLatest(false);
  }, [endpointId, selectedLaunchTool, launchMode, resumeLatest, dialogInteraction, dialogYolo]);

  useEffect(() => {
    const previousId = findSessionRef.current;
    if (previousId && previousId !== selectedId) {
      handles.current.get(previousId)?.highlightMatches([], -1);
      handles.current.get(previousId)?.revealMatch(null);
      // Paused, not cleared: coming back to the same match must not reopen what the reader folded.
      acpHandles.current.get(previousId)?.revealMatch(null, { suspend: true });
    }
    if (!findOpen || !selectedId || !findQuery.trim()) {
      setFindMatches([]);
      setFindIndex(0);
      findIndexRef.current = 0;
      findKeyRef.current = '';
      findSessionRef.current = null;
      findMatchesCountRef.current = 0;
      if (selectedId) {
        handles.current.get(selectedId)?.highlightMatches([], -1);
        handles.current.get(selectedId)?.revealMatch(null);
        acpHandles.current.get(selectedId)?.revealMatch(null);
      }
      return;
    }
    // Find was closed or empty until now: the reader asks for a match, wherever they closed it.
    const started = findSessionRef.current === null;
    findSessionRef.current = selectedId;
    const acpHandle = acpHandles.current.get(selectedId);
    if (acpHandle) {
      const matches: WorkbenchFindMatch[] = acpHandle.findMatches(findQuery, findCase).map((match) => ({ kind: 'acp', match }));
      const key = selectedId + '\n' + findQuery + '\n' + findCase;
      const nextIndex = key === findKeyRef.current ? Math.min(findIndexRef.current, Math.max(0, matches.length - 1)) : 0;
      findKeyRef.current = key;
      findIndexRef.current = nextIndex;
      findMatchesCountRef.current = matches.length;
      setFindMatches(matches);
      setFindIndex(nextIndex);
      acpHandle.revealMatch(matches[nextIndex]?.kind === 'acp' ? matches[nextIndex].match : null, { repeat: started });
      return;
    }
    const handle = handles.current.get(selectedId);
    if (!handle) {
      setFindMatches([]);
      setFindIndex(0);
      findMatchesCountRef.current = 0;
      return;
    }
    const terminalMatches = handle.findMatches(findQuery, findCase);
    const matches: WorkbenchFindMatch[] = terminalMatches.map((match) => ({ kind: 'terminal', match }));
    const key = selectedId + '\n' + findQuery + '\n' + findCase;
    const sameQuery = key === findKeyRef.current;
    const hadMatches = findMatchesCountRef.current > 0;
    const nextIndex = sameQuery ? Math.min(findIndexRef.current, Math.max(0, matches.length - 1)) : 0;
    findKeyRef.current = key;
    findIndexRef.current = nextIndex;
    findMatchesCountRef.current = terminalMatches.length;
    setFindMatches(matches);
    setFindIndex(nextIndex);
    handle.highlightMatches(terminalMatches, terminalMatches.length ? nextIndex : -1);
    if (!sameQuery || !hadMatches || !terminalMatches.length) {
      handle.revealMatch(terminalMatches[nextIndex] ?? null);
    }
  }, [findOpen, findQuery, findCase, selectedId, findRevision, activeTargetId, conversations]);

  // Persisted grid layout handles narrow collapse gracefully via effectiveGrid without clearing gridLayout.

  function updateCustomSessionNames(updater: (current: Record<string, string>) => Record<string, string>) {
    setCustomSessionNames((current) => {
      const next = updater(current);
      if (next !== current) writeStoredSessionNames(next);
      return next;
    });
  }

  function startRenameSession(id: string) {
    if (focusMode) setFocusMode(false);
    if (railHost && railSlim) onToggleRailSlim?.();
    if (!railHost) setNarrowRailOpen(true);
    setRenamingSessionId(id);
  }

  function commitRenameSession(id: string, rawName: string) {
    const trimmed = rawName.trim().slice(0, SESSION_NAME_MAX_CHARS);
    updateCustomSessionNames((current) => {
      if (!trimmed) {
        if (!Object.hasOwn(current, id)) return current;
        const next = { ...current };
        delete next[id];
        return next;
      }
      if (current[id] === trimmed) return current;
      return { ...current, [id]: trimmed };
    });
    setRenamingSessionId((current) => (current === id ? null : current));
    persistSessionMeta({ sessionId: id, customName: trimmed || null });
  }

  function remapSessionMetadata(restored: Record<string, string>) {
    const entries = Object.entries(restored).filter(([oldId, newId]) => oldId && newId && oldId !== newId);
    if (!entries.length) return;
    persistSessionEdits([{ kind: 'restore', restored }]);
    setStarredKeys(current => {
      if (!current.size) return current;
      const next = restoreStars(current, restored);
      writeTaskStars(next);
      return next;
    });
    setArchivedIds((current) => {
      if (!current.size) return current;
      const next = remapArchivedIds(current, restored);
      const changed = next.size !== current.size || [...next].some((id) => !current.has(id));
      if (!changed) return current;
      writeStoredArchivedSessions(next);
      return next;
    });
    updateCustomSessionNames((current) => {
      let changed = false;
      const next = { ...current };
      for (const [oldId, newId] of entries) {
        if (!Object.hasOwn(next, oldId)) continue;
        const name = next[oldId];
        delete next[oldId];
        if (!Object.hasOwn(next, newId) && name.trim()) next[newId] = name;
        changed = true;
      }
      return changed ? next : current;
    });
    for (const [oldId, newId] of entries) {
      remapAcpDraft(oldId, newId);
      void moveDraftAttachments(oldId, newId);
      // The diff review (comments and kept hunks) follows the conversation to its new id.
      remapDiffComments(oldId, newId);
      remapDiffKept(oldId, newId);
    }
    setInspectorPrefs((current) => {
      let changed = false;
      const next = { ...current };
      for (const [oldId, newId] of entries) {
        if (!Object.hasOwn(next, oldId)) continue;
        const pref = next[oldId];
        delete next[oldId];
        if (!Object.hasOwn(next, newId)) next[newId] = pref;
        changed = true;
      }
      return changed ? next : current;
    });
    setInspectorStates((current) => {
      let changed = false;
      const next = { ...current };
      for (const [oldId, newId] of entries) {
        if (!Object.hasOwn(next, oldId)) continue;
        const state = next[oldId];
        delete next[oldId];
        if (!Object.hasOwn(next, newId)) next[newId] = state;
        changed = true;
      }
      return changed ? next : current;
    });
    // Never discard gridLayout on narrow width: effectiveGrid collapses to 1-pane at 720px and
    // auto-restores the saved 2–4 pane topology when widened back.
    setGridLayout((current) => remapGridSessionIds(current, restored));
    setCompareGroups((current) => remapCompareGroupSessionIds(current, restored));
  }

  function enlargePane(id: string) {
    selectSession(id);
    setEnlargedPane(id);
  }

  function restorePanes(id: string) {
    setEnlargedPane(null);
    selectSession(id);
  }

  function selectGridTopology(topology: WorkbenchGridTopology) {
    setEnlargedPane(null);
    const currentFocused = selectedIdRef.current;
    const candidates = [
      ...(currentFocused ? [currentFocused] : []),
      ...recentSessionIds,
      ...sessionsRef.current.filter((item) => item.running).map((item) => item.id),
      ...sessionsRef.current.map((item) => item.id),
    ];
    const next = setGridTopology(gridLayout, topology, currentFocused, candidates);
    setGridLayout(next);
    if (next.topology !== '1' && !splitRoom) {
      setNotice(t('sessions.gridCollapsedHint'));
    }
    if (next.panes.length >= 2) {
      setInspectorPrefs((prefs) => {
        const updated = { ...prefs };
        let changed = false;
        for (const id of next.panes) {
          if (updated[id] != null) { updated[id] = null; changed = true; }
        }
        return changed ? updated : prefs;
      });
    }
  }

  function assignGridPane(id: string, replacing: string | null) {
    if (!splitRoom || !sessionsRef.current.some(item => item.id === id)) return;
    const slot = replacing ? gridLayout.panes.indexOf(replacing) : -1;
    if (replacing && slot < 0) return;
    if (!replacing && gridLayout.panes.length >= 4) return;
    const next = replacing
      ? assignSessionToPane(gridLayout, slot, id)
      : addPaneToGrid(gridLayout, id, selectedIdRef.current);
    if (!next.panes.includes(id)) return;
    setEnlargedPane(null);
    setGridLayout(next);
    selectSession(id);
  }

  function focusGridDirection(direction: GridDirection) {
    const activeGrid = effectiveGridRef.current;
    const target = focusAdjacentPane(activeGrid.visiblePanes, selectedIdRef.current, direction, activeGrid.effectiveTopology);
    if (target && target !== selectedIdRef.current) {
      selectSession(target, true);
    }
  }

  function startSplitResize(event: ReactPointerEvent<HTMLDivElement>) {
    if (!split || (effectiveGrid.effectiveTopology !== '2h' && effectiveGrid.effectiveTopology !== '2v')) return;
    event.preventDefault();
    const box = canvasRef.current?.getBoundingClientRect();
    if (!box) return;
    const vertical = effectiveGrid.effectiveTopology === '2v';
    const axisSize = vertical ? box.height : box.width;
    if (axisSize <= 0) return;
    document.body.dataset.resizing = vertical ? 'row' : 'col';
    const onMove = (moveEvent: PointerEvent) => {
      const nextRatio = vertical
        ? clampGridRatio((moveEvent.clientY - box.top) / axisSize, axisSize, GRID_MIN_PANE_HEIGHT)
        : clampGridRatio((moveEvent.clientX - box.left) / axisSize, axisSize, GRID_MIN_PANE_WIDTH);
      setGridLayout((prev) => ({ ...prev, ratio: nextRatio }));
    };
    const onUp = () => {
      delete document.body.dataset.resizing;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }

  function swapSplitPanes(paneIndex = 0) {
    setGridLayout((current) => cycleSwapGridPane(current, paneIndex));
    requestAnimationFrame(() => {
      const id = selectedIdRef.current;
      if (id && !popupOwnsFocus()) focusSession(id);
    });
  }

  function toggleSplit() {
    if (enlargedId) {
      restorePanes(enlargedId);
      return;
    }
    if (gridLayout.topology !== '1') {
      setGridLayout({ topology: '1', panes: [], ratio: 0.5 });
      return;
    }
    const current = selectedIdRef.current;
    if (!current) return;
    // A narrow window cannot split; say so instead of swallowing the key.
    if (!splitRoom) {
      setNotice(t('sessions.splitNeedsWidth'));
      return;
    }
    const others = sessionsRef.current.filter((item) => item.id !== current);
    if (!others.length) return;
    const partner = recentSessionIds.find((id) => id !== current && others.some((item) => item.id === id))
      ?? (others.find((item) => item.running) ?? others[0]).id;
    setGridLayout({ topology: '2h', panes: [current, partner], ratio: 0.5 });
    setInspectorPrefs((prefs) => {
      if (prefs[current] == null && prefs[partner] == null) return prefs;
      return { ...prefs, [current]: null, [partner]: null };
    });
  }

  function toggleInspectorFor(sessionId: string) {
    const handle = acpHandles.current.get(sessionId);
    if (handle) {
      handle.toggleInspector();
      return;
    }
    const currentOpen = inspectorStates[sessionId]?.open ?? false;
    setInspectorPrefs((current) => ({ ...current, [sessionId]: !currentOpen }));
  }

  function closePane(id: string) {
    const outcome = closePaneFromGrid(gridLayout, id, selectedIdRef.current);
    setGridLayout(outcome.state);
    if (outcome.nextFocusedId && outcome.nextFocusedId !== selectedIdRef.current) {
      setSelectedId(outcome.nextFocusedId);
    }
  }

  const updateDensity = useCallback((next: TerminalDensity) => setTerminalDensity(next), []);
  const updateScrollSpeed = useCallback((next: TerminalScrollSpeed) => setTerminalScrollSpeed(next), []);

  const toggleEndedCollapsed = useCallback(() => {
    setEndedCollapsed((current) => {
      const next = !current;
      try { localStorage.setItem('cliora:workbench-ended-collapsed', String(next)); } catch { /* Storage is optional. */ }
      return next;
    });
  }, []);

  /** Double-clicking a session icon, or Mod+Shift+B, flips the rail; focus mode returns to the rail first. */
  function toggleRail() {
    if (focusMode) { setFocusMode(false); return; }
    // Narrow windows show the list as a strip, which has nothing to fold.
    if (railHost) onToggleRailSlim?.();
  }
  if (railToggleRef) railToggleRef.current = active ? toggleRail : null;

  const toggleSound = useCallback(() => {
    const next = !getTerminalPreferences().soundEnabled;
    setTerminalSoundEnabled(next);
    if (next) playWorkbenchChime('bell');
  }, []);

  const toggleCursorBlink = useCallback(() => {
    setTerminalCursorBlink(!getTerminalPreferences().cursorBlink);
  }, []);

  const setTerminalTheme = useCallback((next: TerminalThemePreference) => setTerminalThemePreference(next), []);

  const updateRailWidth = useCallback((next: number) => setRailWidth(storeSidebarWidth(next)), []);

  function startRailResize(event: ReactPointerEvent<HTMLDivElement>) {
    event.preventDefault();
    const startX = event.clientX;
    const startW = railWidth;
    document.body.dataset.resizing = 'col';
    const onMove = (moveEvent: PointerEvent) => updateRailWidth(startW + (moveEvent.clientX - startX));
    const onUp = () => {
      delete document.body.dataset.resizing;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  function placeOf(session: WorkbenchSession): string {
    // Sessions are named by where they run; business projects are a management grouping only.
    const project = projectForSessionDirectory(session, projects);
    if (project?.name) return project.name;
    if (session.directory) return shortPath(displayPath(session.directory));
    return t('sessions.placeUnknown');
  }

  function toolName(session: WorkbenchSession): string {
    return tools.find((item) => item.id === session.toolId)?.name ?? session.toolId;
  }

  function meaningfulTitle(session: WorkbenchSession, raw: string): string {
    const project = projectForSessionDirectory(session, projects);
    const remoteProject = remoteProjects.find((item) => `remote:${item.id}` === session.projectId);
    // A CLI in a linked worktree may append the repository's name instead of the checkout folder.
    const git = gitContexts.get(session.id);
    return railTaskTitle(raw, toolName(session), [project?.name ?? '', remoteProject?.name ?? '', session.directory ?? '', git?.repository ?? '', git?.worktree ?? '']);
  }

  /** The first question of a conversation or of a terminal launched with one, kept in memory only. */
  function firstPromptOf(id: string): string {
    const known = firstPrompts.current.get(id);
    if (known) return known;
    const message = acpStore.get(id)?.snapshot?.timeline.find((item) => item.kind === 'message' && item.role === 'user' && !item.subagent);
    const name = message?.kind === 'message' ? promptName(message.text) : '';
    if (name) firstPrompts.current.set(id, name);
    return name;
  }

  function elapsedOf(session: WorkbenchSession): string {
    const startedAt = session.startedAt ?? firstSeenAt.current.get(session.id);
    if (session.running) {
      seenRunning.current.add(session.id);
      endedSeenAt.current.delete(session.id);
      return formatDuration(startedAt, clock);
    }
    if (!seenRunning.current.has(session.id)) return '';
    if (!endedSeenAt.current.has(session.id)) endedSeenAt.current.set(session.id, Date.now());
    return formatDuration(startedAt, endedSeenAt.current.get(session.id) ?? clock);
  }

  /** The title a session has of its own, or '' when only its CLI and place describe it. */
  function ownTitle(session: WorkbenchSession): string {
    return customSessionNames[session.id]?.trim()
      || meaningfulTitle(session, titles.get(session.id) ?? conversationOf(session.id)?.title ?? '')
      || meaningfulTitle(session, recordTitleFor(session, sessions, nameRecords))
      || firstPromptOf(session.id);
  }

  const sessionNameById = useMemo(() => {
    const rows = [...new Map([...sessions, ...conversationRows].map((session) => [session.id, session])).values()];
    return sessionNames(rows.map((session) => {
      const git = gitContexts.get(session.id);
      const root = session.projectId?.startsWith('remote:') ? undefined : lookupGitRoot(session.directory, gitRoots);
      const startedAt = session.startedAt ?? firstSeenAt.current.get(session.id);
      const id = (session.remoteSessionId || session.id).slice(-8);
      return {
        id: session.id,
        group: `${session.projectId?.startsWith('remote:') ? session.projectId : ''}\0${normalizeRailDirectoryKey(root?.mainCheckout || session.directory)}`,
        toolName: toolName(session),
        custom: customSessionNames[session.id],
        titles: [ownTitle(session)],
        place: git?.branch || root?.branch || git?.worktree || root?.worktree,
        // A remote session keeps its id: it is what the host lists it under.
        marks: session.projectId?.startsWith('remote:') || !startedAt ? [id]
          : [new Date(startedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }), id],
      };
    }));
  }, [sessions, conversationRows, projects, remoteProjects, gitContexts, gitRoots, titles, conversations, customSessionNames, nameRecords, tools]);

  /** What a session is called everywhere: list, header, inbox, palettes, search and notifications. */
  function taskTitle(session: WorkbenchSession): string {
    return sessionNameById.get(session.id) ?? toolName(session);
  }

  function railPlaceOf(session: WorkbenchSession): string {
    const project = projectForSessionDirectory(session, projects);
    return railPlace(project?.name, session.directory) || placeOf(session);
  }

  function modeLabel(mode: LaunchMode): string {
    return mode === 'yolo' ? t('sessions.modeYolo') : t('sessions.modeNormal');
  }

  function sessionTone(session: WorkbenchSession): SessionTone {
    const conversation = conversationOf(session.id);
    if (conversation) {
      if (conversation.state === 'failed') return 'error';
      // Only real open cards ask for this person; orphaned pending ids are filtered in acpSummary (R8).
      if (conversation.pendingCount > 0) return 'bell';
      if (conversation.state === 'auth_required') return 'warning';
      if (conversation.state === 'running' || conversation.state === 'starting' || conversation.state === 'stopping') return 'live';
      return acpIsLive(conversation) ? 'idle' : 'ended';
    }
    if (!session.running && remoteSessionMayExist(session)) return 'ended';
    if (!session.running) return session.exitCode != null && session.exitCode !== 0 ? 'error' : 'ended';
    if (attentionIds.has(session.id)) return 'bell';
    // The adapter's own screen evidence asks for a person exactly when the task label says so;
    // the tone has to read the same fact, or "等待批准" would be painted as live work.
    if (semanticsById.get(session.id)?.attention) return 'bell';
    const program = commandById.get(session.id)?.program;
    if (program?.state === 'blocked') return program.kind === 'auth' ? 'warning' : 'bell';
    if (program?.state === 'error') return 'error';
    if (program) return program.state === 'working' ? 'live' : 'idle';
    if (activeOutputIds.has(session.id)) return 'live';
    return 'idle';
  }

  /**
   * Everything the shared task state may consult for one session. The terminal's own adapter
   * publishes the screen evidence; this function only assembles facts it did not invent.
   */
  function taskEvidenceOf(session: WorkbenchSession): TaskEvidence {
    // A conversation's evidence is its own protocol state plus verified Twiglane review state (R6).
    const conversation = conversationOf(session.id);
    const review = reviewStates.get(session.id) ?? null;
    const verified = !!review && review.status === 'returned' && reviewEvidenceVerified(reviewResultKey(review), codeStatusReviews.get(session.id));
    if (conversation) {
      return {
        running: acpIsLive(conversation),
        exitCode: conversation.state === 'failed' ? 1 : null,
        remoteUnconfirmed: false,
        attention: conversation.attentionKind,
        bell: false,
        outputActive: conversation.state === 'running',
        resting: conversation.state === 'ready',
        verified,
        unread: unreadIds.has(session.id),
      };
    }
    const semantics = semanticsById.get(session.id) ?? null;
    return {
      running: session.running,
      exitCode: session.exitCode,
      // A remote transport that may still hold the session says nothing about the CLI task.
      remoteUnconfirmed: !session.running && remoteSessionMayExist(session),
      attention: semantics?.attention ?? null,
      bell: attentionIds.has(session.id),
      outputActive: activeOutputIds.has(session.id),
      resting: semantics?.inputReady === true,
      program: commandById.get(session.id)?.program,
      // A returned result counts only after a real Git re-read recorded its own key.
      verified,
      unread: unreadIds.has(session.id),
    };
  }
  function taskStateOf(session: WorkbenchSession): TaskState {
    return taskStateFor(taskEvidenceOf(session));
  }
  function taskLabelOf(session: WorkbenchSession): string {
    const conversation = conversationOf(session.id);
    // A conversation's own phase words it here, in the timeline's status line and on
    // the input's main button: one source, so the three never contradict each other.
    if (conversation) return t(conversation.phase.labelKey);
    const evidence = taskEvidenceOf(session);
    return t(taskStateLabelKey(taskStateFor(evidence), evidence));
  }
  function taskHintOf(session: WorkbenchSession): string | null {
    const evidence = taskEvidenceOf(session);
    const key = taskStateHintKey(taskStateFor(evidence), evidence);
    const program = evidence.running ? evidence.program : undefined;
    const progress = program?.progress;
    return [key ? t(key) : '', program?.app, program?.message || program?.title,
      progress !== undefined ? t('sessions.commandProgress', { percent: progress }) : ''].filter(Boolean).join(' · ') || null;
  }
  /**
   * What the terminal's own program reported, worded for the rail, the stage title and assistive
   * tech. It stays outside `taskStateFor`: a command exit, a full bar or a progress error never
   * makes the AI task look delivered, crashed or waiting for approval.
   */
  function commandOf(session: WorkbenchSession): SessionCommand | null {
    const state = commandById.get(session.id);
    if (!state) return null;
    // An ended session keeps its last result but has no live program: no bar survives its process.
    // A remote transport that may still hold the session reports the connection, not a progress bar.
    if (!session.running && remoteSessionMayExist(session)) return null;
    if (session.running && state.program) return null;
    const hint = commandHint(session.running ? state : { ...state, progress: null });
    return hint ? { tone: hint.tone, label: hint.params ? t(hint.key, hint.params) : t(hint.key), activityTone: commandActivityTone(hint.tone) } : null;
  }

  function forgetSession(id: string, options?: { preserveArrangement?: boolean }) {
    if (acpStore.known(id)) {
      acpStore.retire(id);
      releaseAcpMedia(id);
    }
    const retired = retiredSessionIds.current;
    retired.delete(id);
    retired.add(id);
    if (retired.size > 512) retired.delete(retired.values().next().value!);
    remoteReplacements.current.delete(id);
    pendingRestored.current.delete(id);
    liveSessionIds.current.delete(id);
    clearCompanionsForOwner(id);
    acpEnvironmentsRef.current.delete(id);
    sessionStateUpdates.current.delete(id);
    firstSeenAt.current.delete(id);
    seenRunning.current.delete(id);
    endedSeenAt.current.delete(id);
    setTitles((current) => { if (!current.has(id)) return current; const next = new Map(current); next.delete(id); return next; });
    clearActivityGlyph(id);
    setActiveOutputIds((current) => { if (!current.has(id)) return current; const next = new Set(current); next.delete(id); return next; });
    setScrolledIds((current) => { if (!current.has(id)) return current; const next = new Set(current); next.delete(id); return next; });
    setAttentionIds((current) => { if (!current.has(id)) return current; const next = new Set(current); next.delete(id); return next; });
    setSemanticsById((current) => { if (!current.has(id)) return current; const next = new Map(current); next.delete(id); return next; });
    setCommandById((current) => { if (!current.has(id)) return current; const next = new Map(current); next.delete(id); return next; });
    if (!options?.preserveArrangement) {
      const knownSession = allSessionsRef.current.find((item) => item.id === id);
      const remoteArchiveKey = knownSession ? archiveRemoteKey(knownSession) : null;
      setArchivedIds((current) => {
        if (!current.has(id) && (!remoteArchiveKey || !current.has(remoteArchiveKey))) return current;
        const next = new Set(current);
        next.delete(id);
        if (remoteArchiveKey) next.delete(remoteArchiveKey);
        writeStoredArchivedSessions(next);
        return next;
      });
      updateCustomSessionNames((current) => {
        if (!Object.hasOwn(current, id)) return current;
        const next = { ...current };
        delete next[id];
        return next;
      });
      clearAcpDraft(id);
      forgetDraftAttachments(id);
      // A closed conversation's diff review goes with it.
      clearDiffComments(id);
      clearDiffKept(id);
    }
    setRenamingSessionId((current) => (current === id ? null : current));
    setInspectorPrefs((current) => {
      if (!Object.hasOwn(current, id)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
    setInspectorStates((current) => {
      if (!Object.hasOwn(current, id)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
    setUnreadIds((current) => toggleInSet(current, id, false));
    clearDismissedInboxReadIds([id]);
    previousCommandByIdRef.current.delete(id);
    prevSessionRunningRef.current.delete(id);
    setGitContexts((current) => { if (!current.has(id)) return current; const next = new Map(current); next.delete(id); return next; });
    setReviewStates((current) => { if (!current.has(id)) return current; const next = new Map(current); next.delete(id); return next; });
    setCodeStatuses((current) => { if (!current.has(id)) return current; const next = new Map(current); next.delete(id); return next; });
    setCodeStatusUnknown((current) => { if (!current.has(id)) return current; const next = new Map(current); next.delete(id); return next; });
    setCodeStatusReviews((current) => { if (!current.has(id)) return current; const next = new Map(current); next.delete(id); return next; });
    setReviewReadKeys((current) => { if (!current.has(id)) return current; const next = new Map(current); next.delete(id); return next; });
    setComposerDrafts((current) => {
      if (!(id in current)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
    setComposerHistory((current) => {
      if (!(id in current)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
    composerSending.current.delete(id);
    setComposerSendingIds((current) => toggleInSet(current, id, false));
    pending.current.delete(id);
    writers.current.delete(id);
    handles.current.delete(id);
  }

  useEffect(() => {
    for (const [replacementId, oldId] of remoteReplacements.current) {
      const replacement = sessions.find((session) => session.id === replacementId);
      if (!replacement || replacement.connectionState === 'connecting') continue;
      remoteReplacements.current.delete(replacementId);
      if (replacement.connectionState !== 'connected' || !replacement.running) continue;
      void native.closeWorkbenchSession(oldId).then(() => {
        setArrangement((current) => remapArrangement(current, { [oldId]: replacementId }));
        remapSessionMetadata({ [oldId]: replacementId });
        forgetSession(oldId, { preserveArrangement: true });
        setSessions((current) => current.filter((session) => session.id !== oldId));
      }).catch(() => {});
    }
  }, [sessions]);

  /** Permanently close a session without running Worktree preflight (used after confirmation/dialog). */
  const handleExternalSessionClosedRef = useRef<(sessionId: string) => void>(() => {});
  handleExternalSessionClosedRef.current = (sessionId: string) => {
    const known = acpStore.known(sessionId) || allSessionsRef.current.some((item) => item.id === sessionId);
    if (!known && retiredSessionIds.current.has(sessionId)) return;
    const order = switchableSessionIdsRef.current;
    forgetSession(sessionId);
    const closed = new Set([sessionId]);
    const rest = sessionsRef.current.filter((item) => item.id !== sessionId);
    setSessions((current) => current.filter((item) => item.id !== sessionId));
    setSelectedId((current) => selectionAfterClose(current, closed, order, rest));
  };

  async function performCloseSessionNow(session: WorkbenchSession): Promise<boolean> {
    if (busy) return false;
    if (conversationOf(session.id)) return closeConversation(session);
    setBusy(session.id);
    setActionError('');
    const order = switchableSessionIdsRef.current;
    try {
      await native.closeWorkbenchSession(session.id);
      forgetSession(session.id);
      const closed = new Set([session.id]);
      const rest = sessionsRef.current.filter((item) => item.id !== session.id);
      setSessions((current) => current.filter((item) => item.id !== session.id));
      setSelectedId((current) => selectionAfterClose(current, closed, order, rest));
      return true;
    } catch (value) {
      setActionError(formatFailure(value, t('sessions.closeFailed'), t('sessions.closeNext')));
      return false;
    } finally { setBusy(''); }
  }

  function managedLedgerForDirectory(directory: string | null | undefined): WorktreeLedgerEntry | null {
    if (!directory) return null;
    return ledger.find((row) => sameDirectory(row.worktreePath, directory) || withinDirectory(row.worktreePath, directory)) ?? null;
  }

  /** Open the 4-way safe Worktree teardown dialog after preflight inspection (R7). */
  async function openWorktreeCloseFlow(options: { session: WorkbenchSession | null; worktreePath: string; branch?: string | null; cleanupOnly?: boolean }) {
    const { session, worktreePath, branch = null, cleanupOnly = false } = options;
    setWorktreeCloseState({
      session,
      worktreePath,
      branch,
      cleanupOnly,
      inspection: null,
      loading: true,
      busy: false,
      error: '',
    });
    try {
      const inspection = await native.inspectWorktreeCleanup(worktreePath, session?.id ?? null);
      if (!inspection?.managed && session && !cleanupOnly) {
        // Main checkout or external worktree: never offer destructive worktree removal.
        setWorktreeCloseState(null);
        await endSessionDirectly(session);
        return;
      }
      setWorktreeCloseState((current) => current && current.worktreePath === worktreePath
        ? { ...current, inspection, loading: false }
        : current);
    } catch (value) {
      setWorktreeCloseState((current) => current && current.worktreePath === worktreePath
        ? { ...current, loading: false, error: formatFailure(value, t('sessions.worktreeCleanupFailed'), t('sessions.failureHint')) }
        : current);
    }
  }

  async function endSessionDirectly(session: WorkbenchSession) {
    if (busy) return;
    if (conversationOf(session.id)) {
      const accepted = session.running
        ? await confirmAction(
          t('sessions.endConfirmMessage', { tool: toolName(session), place: placeOf(session) }),
          () => sessionsRef.current.some((item) => item.id === session.id),
          { title: t('sessions.endConfirmTitle'), confirmLabel: t('sessions.endConfirmAction'), destructive: true },
        )
        : true;
      if (!accepted) return;
      await closeConversation(session);
      return;
    }
    if (session.running || remoteSessionMayExist(session)) {
      const accepted = await confirmAction(
        t('sessions.endConfirmMessage', { tool: toolName(session), place: placeOf(session) }),
        () => sessionsRef.current.some((item) => item.id === session.id),
        { title: t('sessions.endConfirmTitle'), confirmLabel: t('sessions.endConfirmAction'), destructive: true },
      );
      if (!accepted || busy) return;
    }
    await performCloseSessionNow(session);
  }

  async function endSession(session: WorkbenchSession) {
    if (busy) return;
    // Local session inside a Cliora-managed worktree runs read-only preflight inspection (R7).
    const isLocal = !session.projectId?.startsWith('remote:') && session.toolId !== 'endpoint';
    if (nativeAvailable && isLocal && session.directory) {
      const ledgerRow = managedLedgerForDirectory(session.directory);
      const gitRoot = lookupGitRoot(session.directory, gitRoots);
      if (ledgerRow || gitRoot?.isWorktree) {
        const targetPath = ledgerRow?.worktreePath ?? session.directory;
        const targetBranch = ledgerRow?.branch ?? gitRoot?.branch ?? null;
        await openWorktreeCloseFlow({ session, worktreePath: targetPath, branch: targetBranch, cleanupOnly: false });
        return;
      }
    }
    await endSessionDirectly(session);
  }

  async function findUnsafeManagedWorktree(session: WorkbenchSession): Promise<{
    worktreePath: string;
    branch: string | null;
    inspection: WorktreeCleanupInspection;
  } | null> {
    const isLocal = !session.projectId?.startsWith('remote:') && session.toolId !== 'endpoint';
    if (!nativeAvailable || !isLocal || !session.directory) return null;
    const ledgerRow = managedLedgerForDirectory(session.directory);
    const gitRoot = lookupGitRoot(session.directory, gitRoots);
    if (!ledgerRow && !gitRoot?.isWorktree) return null;
    const worktreePath = ledgerRow?.worktreePath ?? session.directory;
    const branch = ledgerRow?.branch ?? gitRoot?.branch ?? null;
    const inspection = await native.inspectWorktreeCleanup(worktreePath, session.id);
    if (
      inspection?.managed
      && (!inspection.cleanAndMerged
        || inspection.dirtyFiles.length > 0
        || inspection.unmergedCommits.length > 0
        || inspection.otherRunningSessions.length > 0)
    ) {
      return { worktreePath, branch, inspection };
    }
    return null;
  }

  async function reattachSession(session: WorkbenchSession) {
    if (busy || session.running || !session.reattachable) return;
    setBusy('reattach:' + session.id);
    setActionError('');
    try {
      await native.reattachWorkbenchSession(session.id, handles.current.get(session.id)?.size());
      const listed = await native.listWorkbenchSessions();
      applyListedSessions(listed);
      showSession(session.id);
    } catch (value) {
      setActionError(formatFailure(value, t('sessions.reattachFailed'), t('sessions.reattachNext')));
    } finally { setBusy(''); }
  }

  /** Capture exactly the rows under this heading, including its folded matches. Changes
   * during a prompt can remove a target but must never add another session to the batch. */
  async function clearRailGroup(group: 'endedSessions' | 'archivedSessions') {
    const targets = railGroups[group];
    if (!targets.length || busy) return;
    const currentTarget = (id: string) => railGroupsRef.current[group].find((item) => item.session.id === id)?.session;
    const archived = group === 'archivedSessions';
    if (archived) {
      const confirmed = await confirmAction(
        t('sessions.railClearArchivedConfirm', { count: targets.length }),
        () => targets.some(({ session }) => !!currentTarget(session.id)),
        { title: t('sessions.railClearArchivedTitleDialog'), confirmLabel: t('sessions.railClearArchivedAction'), destructive: true },
      );
      if (!confirmed) return;
    }
    setBusy(archived ? '__clear_archived' : '__clear_ended');
    setActionError('');
    const order = railGroups.renderedIds;
    const closedIds = new Set<string>();
    try {
      for (const { session: { id } } of targets) {
        const candidate = currentTarget(id);
        if (!candidate) continue;
        const unsafeWorktree = await findUnsafeManagedWorktree(candidate);
        const session = currentTarget(id);
        if (!session) continue;
        if (unsafeWorktree) {
          setWorktreeCloseState({
            session,
            worktreePath: unsafeWorktree.worktreePath,
            branch: unsafeWorktree.branch,
            cleanupOnly: false,
            inspection: unsafeWorktree.inspection,
            loading: false,
            busy: false,
            error: '',
          });
          break;
        }
        if (!sessionConfirmedEnded(session)) {
          if (!archived) continue;
          const stop = await confirmAction(
            t('sessions.endConfirmMessage', { tool: toolName(session), place: placeOf(session) }),
            () => !!currentTarget(id),
            { title: t('sessions.railStopArchived', { name: stableTitle(taskTitle(session)) }), confirmLabel: t('sessions.endConfirmAction'), destructive: true },
          );
          if (!stop) break;
          if (!currentTarget(id)) continue;
        }
        if (conversationOf(id)) await acp.close(id);
        else await native.closeWorkbenchSession(id);
        closedIds.add(id);
        forgetSession(id);
      }
    } catch (value) {
      setActionError(formatFailure(value, t('sessions.closeFailed'), t('sessions.closeNext')));
    } finally {
      // A failure part-way keeps the sessions it could not close, including their archive state.
      if (closedIds.size) {
        const remaining = sessionsRef.current.filter((item) => !closedIds.has(item.id));
        setSessions((current) => current.filter((item) => !closedIds.has(item.id)));
        setSelectedId((current) => selectionAfterClose(current, closedIds, order, remaining));
      }
      setBusy('');
    }
  }

  async function retry() {
    if (!failure || retrying) return;
    setRetrying(true);
    setNotice('');
    setActionError('');
    try {
      const result = failure.retry.kind === 'launch' ? await native.launchCli(failure.retry.request)
        : failure.retry.targetId ? await native.resumeRemoteHistorySession(failure.retry.targetId, failure.retry.id, failure.retry.mode, failure.retry.interaction, failure.retry.environment)
        : await native.resumeHistorySession(failure.retry.id, failure.retry.mode, failure.retry.directoryOverride, undefined, failure.retry.environment);
      const warnings = launchResultWarnings(result);
      if (warnings.length) setNotice(warnings.join('\n'));
      const opened = await adoptLaunchResult(result);
      if (opened) {
        onFailure(null);
        selectPendingSession(opened, result.projectId);
        const listed = await native.listWorkbenchSessions().catch(() => sessionsRef.current);
        if (Array.isArray(listed)) applyListedSessions(listed);
        return;
      }
      onFailure(null);
      setNotice(noticeLines(result.status === 'desktop_requested' ? t('sessions.desktopOpened') : t('sessions.externalOpened'), ...warnings));
    } catch (value) {
      onFailure({ ...failure, detail: formatFailure(value, t('sessions.launchFailed'), t('sessions.failureHint')) });
    } finally { setRetrying(false); }
  }

  /** Projects, remote projects and business repositories use the project default; anything else the CLI default. */
  function dialogModeTarget(value: string): 'cli' | 'project' {
    return value.startsWith('project:') || value.startsWith('remote:') || businessRepositoryOptions.some((option) => option.value === value) ? 'project' : 'cli';
  }
  function applyPreferredMode(settings: LaunchSettings | null, target: 'cli' | 'project', toolId: string, choice = interactionChoice) {
    launchModeBasis.current = { target, toolId, interaction: choice };
    const tool = terminalTools.find((item) => item.id === toolId);
    const interaction = choice ?? launchInteraction(tool, settings);
    setLaunchMode(cappedLaunchMode(launchModeShown.current, preferredLaunchMode(settings, target, launchYoloSupport(tool, interaction).available)));
  }

  /**
   * Make the dialog's place belong to `targetId`: the current place is kept for its own host
   * and the place last used on `targetId` comes back (that host's home the first time).
   * A remembered place that has since disappeared is still named, never replaced.
   */
  function adoptWorkspaceTarget(targetId: string): string {
    const owner = workspaceOwner.current;
    if (owner === targetId) return workspaceValue;
    workspaceByTarget.current.set(owner, { value: workspaceValue, remotePath: customRemotePath });
    const saved = workspaceByTarget.current.get(targetId);
    workspaceOwner.current = targetId;
    const value = saved?.value ?? '__home';
    setWorkspaceValue(value);
    setCustomRemotePath(saved?.remotePath ?? '');
    return value;
  }

  useEffect(() => {
    if (!launcherOpen || !nativeAvailable) return;
    let live = true;
    void acp.endpoints().then((rows) => {
      if (live) setEndpointRows(Array.isArray(rows) ? rows : []);
    }).catch(() => { if (live) setEndpointRows([]); });
    void acp.customAgentsEnabled().then((rows) => {
      if (live) setCustomAgentRows(Array.isArray(rows) ? rows : []);
    }).catch(() => { if (live) setCustomAgentRows([]); });
    return () => { live = false; };
  }, [launcherOpen]);

  // Empty-state launcher shares the same host workspace & saved preference defaults as Alt+N.
  useEffect(() => {
    if (!launcherOpen) return;
    if (workspaceOwner.current !== activeTargetId) {
      const workspace = adoptWorkspaceTarget(activeTargetId);
      const choice = readProjectChoice(activeTargetId, workspace);
      if (choice) {
        setLaunchToolId(choice.tool);
        if (!dialogPrefillDraftOnly.current) setInteractionChoice(choice.interaction);
      }
    }
  }, [launcherOpen, activeTargetId]);
  useEffect(() => {
    if (!launcherOpen || !launchSettings && !launchSettingsUnread) return;
    if (!dialogPlaceTouched.current) {
      setDialogPlace(launchSettings?.worktreeLaunch === 'worktree' && !launchSettings.worktreeLaunchError ? 'worktree' : 'direct');
    }
    if (!launchModeTouched.current && effectiveLaunchToolId) {
      applyPreferredMode(launchSettings, dialogModeTarget(workspaceValue), effectiveLaunchToolId);
    }
  }, [launcherOpen, launchSettings, launchSettingsUnread, effectiveLaunchToolId]);

  /** Resolves once the saved settings have decided what the prefill left open. */
  function openNewSessionDialog(prefill?: Omit<LauncherPrefillRequest, 'targetId' | 'submit'> & { prefillDraftOnly?: boolean; compare?: boolean }, targetOverride?: string): Promise<void> {
    compareGeneration.current++;
    setWorktreeMenuOpen(false);
    setDialogError('');
    setEndpointId('');
    launcherGeneration.current++;
    dialogPrefillDraftOnly.current = !!prefill?.prefillDraftOnly;
    launchModeShown.current = prefill?.shownMode ?? 'yolo';
    setCompareMode(Boolean(prefill?.compare));
    setInitialPrompt(prefill?.initialPrompt ?? '');
    const initialEnv = prefill?.environment ?? emptyEnvironmentSelection();
    launchEnvRef.current = initialEnv;
    setLaunchEnv(initialEnv);
    setInitialAttachments([]);
    const dialogTarget = targetOverride || activeTargetId;
    const inheritedValue = adoptWorkspaceTarget(dialogTarget);
    // A repository chosen last time keeps its project scope (prompts, worktree base).
    setBusinessSelection(dialogTarget === 'local' ? businessRepositoryOptions.find((option) => option.value === inheritedValue)?.selection ?? null : null);
    // Each opening starts from the saved preference; the dialog decides this launch.
    // An entry that asked for a worktree (or Compare mode) is an explicit choice, not the preference.
    dialogPlaceTouched.current = !!prefill?.place || !!prefill?.compare;
    const placeOf = (settings: LaunchSettings | null) => settings?.worktreeLaunchError ? 'direct' : settings?.worktreeLaunch === 'worktree' ? 'worktree' : 'direct';
    setDialogPlace(prefill?.compare ? 'worktree' : (prefill?.place ?? placeOf(launchSettings)));
    // An untouched choice follows the settings. When they cannot be read it falls back to normal mode.
    const settled = !nativeAvailable ? Promise.resolve() : launchSettingsReady().then(({ settings, unread }) => {
      if (unread) setNotice(t('home.launcher.settingsUnreadDefault'));
      if (!dialogPlaceTouched.current) setDialogPlace(placeOf(settings));
      if (!launchModeTouched.current) applyPreferredMode(settings, launchModeBasis.current.target, launchModeBasis.current.toolId, launchModeBasis.current.interaction);
    });
    setBaseChoice(prefill?.base ? { kind: 'reference', reference: prefill.base } : null);
    setBaseDefaultRef(null);
    skipPreviewContext.current = null;
    setBasePreview(null);
    setBaseError('');
    setBaseStale(false);
    // The setup command is read again for each opening; typed edits survive place toggles only.
    setPrepareTarget(null);
    setPrepareSavedCommand(null);
    setBranchDraft('');
    if (targetOverride && targetOverride !== activeTargetId) setActiveTargetId(targetOverride);
    let nextToolId = effectiveLaunchToolId;
    let nextWorkspaceValue = inheritedValue;
    if (prefill?.projectId) {
      const project = projects.find((item) => item.id === prefill.projectId);
      const repoOption = project?.workspaceBacked ? businessRepositoryOptions.find((option) => !option.worktree && option.selection.projectId === prefill.projectId) : undefined;
      if (repoOption) {
        nextWorkspaceValue = repoOption.value;
        setWorkspaceValue(repoOption.value);
        setBusinessSelection(repoOption.selection);
        if (!prefill.place && !prefill.compare) {
          setDialogPlace('direct');
          dialogPlaceTouched.current = true;
        }
      } else {
        nextWorkspaceValue = 'project:' + prefill.projectId;
        setBusinessSelection(null);
        setWorkspaceValue(nextWorkspaceValue);
      }
      if (project?.preferredTool && terminalTools.some((item) => item.id === project.preferredTool)) nextToolId = project.preferredTool;
    } else if (prefill?.remoteProjectId) {
      const project = remoteProjects.find((item) => item.id === prefill.remoteProjectId);
      nextWorkspaceValue = 'remote:' + prefill.remoteProjectId;
      setBusinessSelection(null);
      setWorkspaceValue(nextWorkspaceValue);
      if (project?.preferredTool && terminalTools.some((item) => item.id === project.preferredTool)) nextToolId = project.preferredTool;
    } else if (prefill?.directory) {
      const repoOption = dialogTarget === 'local'
        ? businessRepositoryOptions.find((option) => sameDirectory(option.selection.directory, prefill.directory!))
        : undefined;
      // A checkout can belong to more than one project. Keep the member chosen on Home
      // even if our de-duplicated picker lists this path under a different project.
      const selection = dialogTarget === 'local' && prefill.selection && sameDirectory(prefill.selection.directory, prefill.directory)
        ? prefill.selection : repoOption?.selection;
      nextWorkspaceValue = repoOption?.value ?? 'custom:' + prefill.directory;
      setWorkspaceValue(nextWorkspaceValue);
      setBusinessSelection(selection ?? null);
      if (!repoOption) setCustomFolderPath(prefill.directory);
      if (selection && !prefill.place && !prefill.compare) {
        setDialogPlace('direct');
        dialogPlaceTouched.current = true;
      }
    }
    if (prefill?.home) {
      nextWorkspaceValue = '__home';
      setBusinessSelection(null);
      setWorkspaceValue(nextWorkspaceValue);
    }
    if (prefill?.toolId && terminalTools.some((item) => item.id === prefill.toolId)) nextToolId = prefill.toolId;
    const choice = prefill?.toolId ? null : readProjectChoice(dialogTarget, nextWorkspaceValue);
    if (choice) nextToolId = choice.tool;
    if (prefill || choice) setLaunchToolId(nextToolId);
    // Each opening starts from the saved default mode, not the previous dialog's choice.
    launchModeTouched.current = false;
    const initialInteraction = prefill?.interaction ?? choice?.interaction ?? null;
    applyPreferredMode(launchSettings, dialogModeTarget(nextWorkspaceValue), nextToolId, initialInteraction);
    setAdvancedOpen(false);
    // Every opening starts from the tool's declared default protocol (until the
    // user changes it in this dialog) and an empty session environment.
    acpProtocolTouched.current = false;
    setAcpProtocol(defaultAcpProtocol(terminalTools.find((item) => item.id === nextToolId)));
    setAcpDirectories([]);
    setAcpDirectoryDraft('');
    setAcpPrompt('');
    setAcpPromptMode('append');
    setAcpServers([]);
    setAcpInitialSettings([]);
    setInteractionChoice(initialInteraction);
    setStageView(SESSIONS_VIEW);
    setNewDialogOpen(true);
    return settled;
  }

  /** Forget saved folders the host says are gone; folders an open session still names are kept. */
  async function pruneGoneRemoteFolders(ids: string[]) {
    const used = new Set(allSessionsRef.current.map((session) => session.projectId));
    const removable = ids.filter((id) => !used.has(`remote:${id}`));
    if (!removable.length || pruningRemote) return;
    setPruningRemote(true);
    setDialogError('');
    const results = await Promise.allSettled(removable.map((id) => native.deleteRemoteProject(id)));
    const removed = new Set(removable.filter((_, index) => results[index].status === 'fulfilled'));
    setRemoteProjects((current) => current.filter((item) => !removed.has(item.id)));
    if (removed.has(workspaceValue.slice('remote:'.length)) && workspaceValue.startsWith('remote:')) setWorkspaceValue('__home');
    const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failed) setDialogError(formatFailure(failed.reason, t('sessions.remoteGonePruneFailed'), t('sessions.failureHint')));
    setPruningRemote(false);
  }

  async function ensureAcpDependency(tool: AdapterDescriptor | null | undefined, targetId: string, isCurrent: () => boolean) {
    const dependency = tool?.acp?.entry?.dependency;
    if (!tool || !dependency?.installer) return true;
    if (await acp.dependencyInstalled(tool.id, targetId === 'local' ? null : targetId)) return isCurrent();
    const host = targetId === 'local' ? t('common.host.local') : remoteTargets.find(item => item.id === targetId)?.name ?? targetId;
    const confirmed = await confirmAction(t('sessions.acpInstallConfirm', { name: dependency.name, host }), isCurrent,
      { title: t('sessions.acpInstallTitle'), confirmLabel: t('sessions.acpInstallContinue') });
    if (!confirmed) return false;
    if (targetId === 'local') await native.maintainRegisteredCli(tool.id, 'install_acp');
    else await native.maintainRemoteCli(targetId, tool.id, 'install_acp');
    return isCurrent();
  }

  async function launchRemoteProject(project: RemoteProject, toolOverride?: string) {
    const toolId = toolOverride && terminalTools.some((item) => item.id === toolOverride)
      ? toolOverride
      : project.preferredTool && terminalTools.some((item) => item.id === project.preferredTool)
        ? project.preferredTool
        : effectiveLaunchToolId;
    if (!toolId || newLaunchPending.current) return;
    newLaunchPending.current = true;
    setLaunchingNew(true);
    setDialogError('');
    setActionError('');
    setNotice('');
    try {
      const tool = terminalTools.find((item) => item.id === toolId);
      if (savedInteraction === 'acp' && !await ensureAcpDependency(tool, project.targetId, () => launchSelection.current.host === project.targetId)) return;
      const { settings, unread } = await launchSettingsReady();
      const unreadNote = unread ? t('home.launcher.settingsUnreadMode') : '';
      if (unreadNote) setNotice(unreadNote);
      const mode = preferredLaunchMode(settings, 'project', launchYoloSupport(tool, savedInteraction).available);
      const userEnvironment = normalizeEnvironmentSelection(launchEnvRef.current);
      const result = await native.launchCli({
        toolId,
        projectId: `remote:${project.id}`,
        sessionId: null,
        ...(savedInteraction === 'acp' ? { interaction: savedInteraction } : {}),
        remoteIntent: { kind: 'new' },
        mode,
        directory: null,
        initialPrompt: null,
        resumeLatest: false,
        worktreeIntent: 'given',
        ...(userEnvironment ? { environment: userEnvironment } : {}),
      });
      const warnings = launchResultWarnings(result);
      if (warnings.length) setNotice(noticeLines(unreadNote, ...warnings));
      const opened = await adoptLaunchResult(result);
      if (opened) {
        if (userEnvironment) sessionEnvsRef.current.set(opened, userEnvironment);
        onFailure(null);
        setNewDialogOpen(false);
        selectPendingSession(opened, result.projectId);
        const listed = await native.listWorkbenchSessions().catch(() => sessionsRef.current);
        if (Array.isArray(listed)) applyListedSessions(listed);
      } else {
        setNotice(noticeLines(t(result.status === 'desktop_requested' ? 'sessions.desktopOpened' : 'sessions.externalOpened'), unreadNote, ...warnings));
      }
    } catch (value) {
      setActionError(formatFailure(value, t('sessions.launchFailed'), t('sessions.failureHint')));
    } finally { newLaunchPending.current = false; setLaunchingNew(false); }
  }

  function mergeRemoteProject(project: RemoteProject) {
    setRemoteProjects((current) => [...current.filter((item) => item.id !== project.id), project]);
  }

  /** The tool-row launch for a host: remembered folder, else the folder picker, then launch. */
  async function quickRemoteLaunch(targetId: string, toolOverride: string | undefined, chooseDirectory: boolean) {
    const toolId = toolOverride ?? effectiveLaunchToolId;
    if (!toolId || newLaunchPending.current || remotePicker.picking) return;
    const remembered = rememberedRemoteDir(targetId, toolId);
    const path = (!chooseDirectory && remembered) || await remotePicker.pick(targetId, { initialPath: remembered || lastRemoteDir(targetId) });
    if (!path) return;
    try {
      const project = await ensureRemoteProject(targetId, path, toolId, remoteProjects);
      mergeRemoteProject(project);
      rememberRemoteDir(targetId, toolId, path);
      await launchRemoteProject(project, toolId);
    } catch (value) {
      setActionError(formatFailure(value, t('sessions.launchFailed'), t('sessions.failureHint')));
    }
  }

  async function pickCustomWorkspaceFolder() {
    if (activeRemoteTarget) {
      const path = await remotePicker.pick(activeRemoteTarget.id, { initialPath: customRemotePath || lastRemoteDir(activeRemoteTarget.id) });
      if (path) {
        setCustomRemotePath(path);
        setWorkspaceValue(`rpath:${path}`);
        restoreChoiceForWorkspace(`rpath:${path}`);
      }
      return;
    }
    try {
      const picked = await open({ directory: true, multiple: false, title: t('sessions.pickFolder') });
      // Cancelling the dialog resolves null and needs no feedback.
      if (typeof picked === 'string' && picked.trim()) {
        const clean = picked.trim();
        const repoOption = businessRepositoryOptions.find((option) => sameDirectory(option.selection.directory, clean));
        restoreChoiceForWorkspace(repoOption?.value ?? `custom:${clean}`);
        if (repoOption) {
          setBusinessSelection(repoOption.selection);
          setWorkspaceValue(repoOption.value);
          setDialogPlace('direct');
          dialogPlaceTouched.current = true;
        } else {
          setBusinessSelection(null);
          setCustomFolderPath(clean);
          setWorkspaceValue(`custom:${clean}`);
        }
        setDialogError('');
      }
    } catch (value) {
      // The system dialog itself failed. Stay in the dialog with every choice intact.
      setDialogError(formatFailure(value, t('sessions.pickFolderFailed'), t('sessions.pickFolderNext')));
    }
  }

  async function pickAdditionalAcpFolder(): Promise<string | null> {
    if (activeRemoteTarget) {
      const path = await remotePicker.pick(activeRemoteTarget.id, { initialPath: customRemotePath || lastRemoteDir(activeRemoteTarget.id) });
      return path?.trim() ? path.trim() : null;
    }
    try {
      const picked = await open({ directory: true, multiple: false, title: t('sessions.acpBrowseFolder', '浏览本地文件夹') });
      return typeof picked === 'string' && picked.trim() ? picked.trim() : null;
    } catch {
      return null;
    }
  }

  const loadMcpDefinitions = useCallback(() => native.listMcpDefinitions(), []);
  const acpPresetStore = useMemo<AcpPresetStore>(() => ({
    loadPresets: listAcpLaunchPresets,
    savePreset: saveAcpLaunchPreset,
    deletePreset: deleteAcpLaunchPreset,
  }), []);

  /** Patch one MCP server row while the dialog edits it. */
  function updateAcpServer(index: number, patch: Partial<AcpServerDraft>) {
    setAcpServers((current) => current.map((server, at) => at === index ? { ...server, ...patch } : server));
  }

  /** Add one absolute directory to this conversation's additional directories. */
  function addAcpDirectory(value: string) {
    const directory = value.trim();
    if (!directory) return;
    setAcpDirectories((current) => current.includes(directory) ? current : [...current, directory]);
    setAcpDirectoryDraft('');
  }

  /** The MCP servers of the request, in the shape the host encodes per version. */
  function acpServerSpecs(): AcpMcpServer[] {
    return acpServers
      .map((server) => ({ ...server, name: server.name.trim() }))
      .filter((server) => !!server.name)
      .map((server) => server.transport === 'stdio'
        ? { name: server.name, transport: 'stdio' as const, command: server.command.trim(), args: server.args.split(/\s+/).filter(Boolean) }
        : { name: server.name, transport: server.transport, url: server.url.trim() });
  }

  /** `fallback` retries the same launch as an explicit terminal start in the same
   *  directory, which is the documented recovery when a conversation cannot start. */
  async function launchFromDialog(fallback?: 'terminal') {
    const generation = launcherGeneration.current;
    const prefillOnly = dialogPrefillDraftOnly.current;
    const rawDraft = initialPrompt;
    const isCurrent = () => generation === launcherGeneration.current && launchSelection.current.open;
    if (prefillOnly && (fallback || dialogInteraction !== 'acp')) {
      setDialogError(t('sessions.launchDraftOnly'));
      return;
    }
    // Recheck the exact destination before any native side effect, including alternate
    // launch paths such as a terminal retry or an endpoint chosen after composing.
    const blocked = launchAttachmentBlock(initialAttachments, attachmentScope, fallback ?? attachmentTarget);
    if (blocked) {
      setDialogError(t(blocked.message));
      return;
    }
    if (choiceUnavailable && !endpointId) {
      setDialogError(t('sessions.launchUnavailable'));
      return;
    }
    if (endpointId) {
      if (newLaunchPending.current) return;
      newLaunchPending.current = true;
      setLaunchingNew(true);
      setDialogError('');
      setActionError('');
      setNotice('');
      try {
        const servers = acpServerSpecs();
        const hasEnv = acpDirectories.length > 0 || !!acpPrompt.trim() || servers.length > 0;
        const endpointOptions: EndpointLaunchOptions = {
          protocol: acpProtocol,
          mode: launchMode,
          ...(hasEnv ? {
            sessionEnvironment: {
              ...(acpDirectories.length ? { additionalDirectories: acpDirectories } : {}),
              ...(acpPrompt.trim() ? { systemPrompt: { text: acpPrompt.trim(), mode: acpPromptMode } } : {}),
              ...(servers.length ? { mcpServers: servers } : {}),
            },
          } : {}),
        };
        const snapshot = await acp.startEndpoint(endpointId, prefillOnly ? null : (rawDraft.trim() || null), endpointOptions);
        if (endpointOptions.sessionEnvironment) acpEnvironmentsRef.current.set(snapshot.id, endpointOptions.sessionEnvironment);
        if (prefillOnly && rawDraft.trim()) writeAcpDraft(snapshot.id, rawDraft);
        registerConversation(snapshot);
        if (!isCurrent()) return;
        onFailure(null);
        dialogPrefillDraftOnly.current = false;
        setNewDialogOpen(false);
        setInitialPrompt('');
        setInitialAttachments([]);
        setEndpointId('');
        // An endpoint conversation has no local project; it belongs to this
        // machine's workbench list even while the rail is showing a host.
        setActiveTargetId('local');
        pendingSelectionId.current = snapshot.id;
        showSession(snapshot.id);
        if (prefillOnly && rawDraft.trim()) {
          requestAnimationFrame(() => {
            const handle = acpHandles.current.get(snapshot.id);
            handle?.fillDraft(rawDraft);
            handle?.focus();
          });
        }
      } catch (value) {
        if (isCurrent()) setDialogError(formatFailure(value, t('sessions.acpEndpointLaunchFailed'), t('sessions.failureHint')));
      } finally {
        newLaunchPending.current = false;
        setLaunchingNew(false);
      }
      return;
    }
    if (workspaceUnavailable) {
      // The inherited place is gone: ask for a fix instead of choosing another one.
      setDialogError(t('sessions.workspaceUnavailable', { path: workspaceValueLabel(workspaceValue) }));
      return;
    }
    if (!effectiveLaunchToolId || newLaunchPending.current) return;
    if (!fallback && acpUnavailable) {
      // The stored start mode is a conversation and this tool publishes no entry for it.
      // Nothing is sent: the reason is shown in the dialog and the terminal stays available.
      setDialogError(launchAcp.reason || t('sessions.launchAcpUnavailable', { tool: selectedLaunchTool?.name ?? '' }));
      return;
    }
    newLaunchPending.current = true;
    setLaunchingNew(true);
    setDialogError('');
    setActionError('');
    setNotice('');
    try {
      if (activeTargetId !== 'local' && !activeRemoteTarget) throw new Error(t('sessions.workspaceUnavailable', { path: activeTargetId }));
      if (!fallback && dialogInteraction === 'acp' && !await ensureAcpDependency(selectedLaunchTool, activeTargetId, isCurrent)) return;
      if (!isCurrent()) return;
      let useWorkbench = launchSettings?.selected === 'workbench';
      if (launchSettings ? launchSettings.selected !== 'workbench' : launchSettingsUnread) {
        const updated = await native.setPreferredTerminal('workbench').catch(() => null);
        if (!isCurrent()) return;
        if (updated) setLaunchSettings(updated);
        useWorkbench = updated?.selected === 'workbench';
      }
      let projectId = workspaceValue.startsWith('project:') && !activeRemoteTarget
        ? workspaceValue.slice('project:'.length)
        : workspaceValue.startsWith('remote:')
          ? workspaceValue
          : null;
      // On a host, the home entry and a picked folder resolve to that host's project record.
      const remotePath = !activeRemoteTarget ? '' : workspaceValue === '__home' ? remoteHomePath : workspaceValue.startsWith('rpath:') ? workspaceValue.slice('rpath:'.length) : '';
      if (activeRemoteTarget && remotePath) {
        const project = await ensureRemoteProject(activeRemoteTarget.id, remotePath, effectiveLaunchToolId, remoteProjects);
        if (!isCurrent()) return;
        mergeRemoteProject(project);
        rememberRemoteDir(activeRemoteTarget.id, effectiveLaunchToolId, remotePath);
        projectId = `remote:${project.id}`;
      }
      const directory = !activeRemoteTarget && workspaceValue.startsWith('custom:') ? workspaceValue.slice('custom:'.length) : null;
      const payloadAttachments = attachmentPayload(initialAttachments);
      const composedPrompt = composePromptWithContexts(submittedAttachmentText(rawDraft, initialAttachments), initialAttachments, { zh: !i18n.language?.startsWith('en') });
      const promptText = prefillOnly ? null : (composedPrompt.trim() || null);
      const remoteLaunch = !!projectId?.startsWith('remote:');
      const resume = !remoteLaunch && (fallback ?? dialogInteraction) === 'terminal' && resumeLatest && !!selectedLaunchTool?.resumeLatestAvailable;
      const taskLine = firstTaskLine(promptText);
      // The dialog's own choice decides this launch. It only falls back to the
      // saved preference when that preference picked the worktree and no base can
      // be confirmed, which keeps the historical plain-directory behaviour.
      if (customLaunch && !remoteLaunch) {
        const resolvedDirectory = dialogPrepareDirectory() ?? '';
        const servers = acpServerSpecs();
        const effectiveInitialSettings = launchInitialSettings(
          acpInitialSettings,
          readAcpConfigCatalog(effectiveLaunchToolId, acpProtocol),
        );
        const hasEnv = acpDirectories.length > 0 || !!acpPrompt.trim() || servers.length > 0 || effectiveInitialSettings.length > 0;
        const userEnvironment = normalizeEnvironmentSelection(launchEnvRef.current);
        const customOptions: CustomAgentLaunchOptions = {
          protocol: acpProtocol,
          mode: launchMode,
          projectId,
          initialPrompt: promptText,
          ...(userEnvironment ? { environment: userEnvironment } : {}),
          ...(hasEnv ? {
            sessionEnvironment: {
              ...(acpDirectories.length ? { additionalDirectories: acpDirectories } : {}),
              ...(acpPrompt.trim() ? { systemPrompt: { text: acpPrompt.trim(), mode: acpPromptMode } } : {}),
              ...(servers.length ? { mcpServers: servers } : {}),
              ...(effectiveInitialSettings.length ? { initialSettings: effectiveInitialSettings } : {}),
            },
          } : {}),
        };
        if (!isCurrent()) return;
        const snapshot = await acp.startCustomAgent(effectiveLaunchToolId, resolvedDirectory, customOptions);
        if (customOptions.sessionEnvironment) acpEnvironmentsRef.current.set(snapshot.id, customOptions.sessionEnvironment);
        if (userEnvironment) sessionEnvsRef.current.set(snapshot.id, userEnvironment);
        if (prefillOnly && rawDraft.trim()) writeAcpDraft(snapshot.id, rawDraft);
        registerConversation(snapshot);
        if (!isCurrent()) return;
        onFailure(null);
        dialogPrefillDraftOnly.current = false;
        setNewDialogOpen(false);
        setInitialPrompt('');
        setInitialAttachments([]);
        pendingSelectionId.current = snapshot.id;
        showSession(snapshot.id);
        return;
      }
      const wantsWorktree = !remoteLaunch && !resume && useWorkbench && dialogPlace === 'worktree';
      const target = wantsWorktree ? dialogPrepareDirectory() : null;
      // The creation always follows the current task text, so a preview left over
      // from an earlier keystroke must not decide this launch: re-read it now.
      let preview = basePreview;
      if (wantsWorktree && target) {
        try {
          const fresh = await native.worktreeBasePreview(target, baseChoice, taskLine);
          if (!isCurrent()) return;
          preview = fresh && typeof fresh === 'object' ? fresh : null;
          setBasePreview(preview);
          setBaseError('');
        } catch (error) {
          preview = null;
          setBasePreview(null);
          setBaseError(formatFailure(error, t('sessions.worktreeBaseFailed'), t('sessions.failureHint')));
        }
      }
      if (!isCurrent()) return;
      const confirmed = wantsWorktree && !!target && !!preview?.available;
      // A repository that answered "no usable base" has to be answered by the
      // user, never silently created from HEAD (R2). An unanswered preview means
      // the directory is not a repository, where R1 keeps the historical direct
      // start and the saved preference still decides.
      const preferenceFallback = wantsWorktree && !confirmed
        && (preview === null || !preview.reference)
        && !dialogPlaceTouched.current;
      if (wantsWorktree && !confirmed && !preferenceFallback) {
        setDialogError(!target
          ? t('sessions.worktreeNeedsFolder')
          : baseError || preview?.reason || t('sessions.worktreeBaseUnavailable'));
        return;
      }
      rememberLaunchTool(effectiveLaunchToolId);
      const branchName = branchDraft.trim();
      const baseOf = (preview: WorktreeBasePreview): WorktreeBase => preview.kind === 'reference'
        ? { kind: 'reference', reference: preview.reference ?? '' }
        : { kind: preview.kind === 'head' ? 'head' : 'default' };
      const worktreeIntent: WorktreeLaunchIntent = confirmed ? 'explicit' : preferenceFallback ? 'preference' : 'given';
      // The preference picked the worktree, but no base could be confirmed here: say so
      // instead of either failing the launch or silently pretending the base is known.
      if (preferenceFallback && target) setNotice(t('sessions.worktreePreferenceFallback'));
      const explicitBranch = confirmed && branchName ? branchName : undefined;
      const baseOptions: { base?: WorktreeBase; branch?: string } = confirmed
        ? { ...(preview ? { base: baseOf(preview) } : {}), ...(explicitBranch ? { branch: explicitBranch } : {}) }
        : {};
      const effectiveBusinessSelection = !remoteLaunch && businessSelection && (
        directory
          ? sameDirectory(businessSelection.directory, directory)
          : projectId
            ? businessSelection.projectId === projectId
            : false
      )
        ? businessSelection
        : null;
      const effectiveInitialSettings = !fallback && dialogInteraction === 'acp'
        ? launchInitialSettings(acpInitialSettings, readAcpConfigCatalog(effectiveLaunchToolId, acpProtocol))
        : [];
      const userEnvironment = normalizeEnvironmentSelection(launchEnvRef.current);
      const request: LaunchRequest = {
        ...(effectiveBusinessSelection ? { workspaceId: effectiveBusinessSelection.workspaceId, repositoryId: effectiveBusinessSelection.repositoryId } : {}),
        toolId: effectiveLaunchToolId,
        projectId,
        sessionId: null,
        ...(remoteLaunch ? { remoteIntent: { kind: 'new' as const } } : {}),
        // A terminal retry uses the terminal's YOLO arguments; a
        // conversation uses its entry's declaration.
        mode: (fallback === 'terminal' ? !!selectedLaunchTool?.yoloAvailable : dialogYolo.available) ? launchMode : 'normal',
        directory,
        ...(promptText ? { initialPrompt: promptText } : {}),
        ...(!prefillOnly && !fallback && dialogInteraction === 'acp' && payloadAttachments.length > 0 ? { initialAttachments: payloadAttachments } : {}),
        ...(resume ? { resumeLatest: true } : {}),
        worktreeIntent,
        ...(userEnvironment ? { environment: userEnvironment } : {}),
        // Only an ACP conversation, a retry that explicitly fell back to a terminal, or a
        // terminal chosen over a saved conversation mode needs the field (the host would
        // otherwise apply the saved mode): a plain terminal launch keeps its historical
        // request shape.
        ...(fallback || dialogInteraction === 'acp' || savedInteraction === 'acp' ? { interaction: fallback ?? dialogInteraction } : {}),
        ...(!remoteLaunch && !resume && useWorkbench && taskLine ? { taskText: taskLine } : {}),
        // The conversation's own version and environment. A terminal retry never
        // carries them: the host refuses them for a terminal launch.
        ...(!fallback && dialogInteraction === 'acp' ? {
          protocol: acpProtocol,
          ...(acpDirectories.length ? { additionalDirectories: acpDirectories } : {}),
          ...(acpPrompt.trim() ? { systemPrompt: { text: acpPrompt.trim(), mode: acpPromptMode } } : {}),
          ...(acpServerSpecs().length ? { mcpServers: acpServerSpecs() } : {}),
          ...(effectiveInitialSettings.length ? { acpInitialSettings: effectiveInitialSettings } : {}),
        } : {}),
      };
      const launchAcpEnv: AcpSessionEnvironment | null = !fallback && dialogInteraction === 'acp'
        ? (() => {
          const servers = acpServerSpecs();
          const hasEnv = acpDirectories.length > 0 || !!acpPrompt.trim() || servers.length > 0 || effectiveInitialSettings.length > 0;
          if (!hasEnv) return null;
          return {
            ...(acpDirectories.length ? { additionalDirectories: [...acpDirectories] } : {}),
            ...(acpPrompt.trim() ? { systemPrompt: { text: acpPrompt.trim(), mode: acpPromptMode } } : {}),
            ...(servers.length ? { mcpServers: servers } : {}),
            ...(effectiveInitialSettings.length ? { initialSettings: effectiveInitialSettings } : {}),
          };
        })()
        : null;
      // An explicit creation runs in the background: the dialog closes at once,
      // real stages arrive as events and no other session is blocked.
      if (confirmed) {
        // The setup command is edited where it is used. A change is saved for the
        // repository before the creation, which reads it natively; a failed save
        // keeps the dialog open instead of creating with the old command.
        let setupCommand = target && prepareTarget && sameDirectory(prepareTarget, target) ? prepareCommand : '';
        const setupKnown = prepareSavedCommand !== null;
        if (target && (setupKnown ? setupCommand.trim() !== prepareSavedCommand.trim() : !!setupCommand.trim())) {
          try {
            const saved = await native.saveWorktreePrepare(target, setupCommand);
            if (!isCurrent()) return;
            setupCommand = saved.command;
            setPrepareCommand(saved.command);
            setPrepareSavedCommand(saved.command);
          } catch (error) {
            setDialogError(formatFailure(error, t('sessions.worktreePrepareFailed'), t('sessions.failureHint')));
            return;
          }
        }
        // Save declarative ignored-file copy list before creating the worktree if edited (R1).
        if (target && worktreeCopyFilesTarget && sameDirectory(worktreeCopyFilesTarget, target)) {
          const savedList = worktreeCopyFilesSaved ?? [];
          const changedCopy = savedList.length !== worktreeCopyFiles.length
            || savedList.some((item, idx) => item !== worktreeCopyFiles[idx]);
          if (changedCopy) {
            try {
              const savedCopy = await native.saveWorktreeCopyFiles(target, worktreeCopyFiles);
              if (!isCurrent()) return;
              setWorktreeCopyFiles(savedCopy.paths);
              setWorktreeCopyFilesSaved(savedCopy.paths);
              setWorktreeCopyFilesError('');
            } catch (error) {
              setWorktreeCopyFilesError(formatFailure(error, t('sessions.worktreePrepareFailed'), ''));
              setDialogError(formatFailure(error, t('sessions.worktreePrepareFailed'), t('sessions.failureHint')));
              return;
            }
          }
        }
        // An unread command is assumed to exist, so a real setup step is never hidden.
        const prepare = !!setupCommand.trim() || !setupKnown;
        const operationId = newWorktreeOperationId();
        const watched = selectedIdRef.current;
        if (!isCurrent()) return;
        const tracked: LaunchRequest = { ...request, worktree: { ...baseOptions, operationId } };
        setWorktreeOps((current) => [...current, {
          operationId,
          stage: 'creating',
          worktreePath: null,
          branch: explicitBranch ?? null,
          sessionId: null,
          error: null,
          request: tracked,
          retry: false,
          failedAt: null,
          prepare,
        }]);
        onFailure(null);
        dialogPrefillDraftOnly.current = false;
        setNewDialogOpen(false);
        setInitialPrompt('');
        setInitialAttachments([]);
        setDialogError('');
        void native.launchCli(tracked).then((result) => {
          const openedId = workbenchSessionId(result);
          if (openedId && promptText) firstPrompts.current.set(openedId, promptName(promptText));
          if (openedId && launchAcpEnv) acpEnvironmentsRef.current.set(openedId, launchAcpEnv);
          if (openedId && userEnvironment) sessionEnvsRef.current.set(openedId, userEnvironment);
          if (openedId && prefillOnly && rawDraft.trim()) writeAcpDraft(openedId, rawDraft);
          void settleWorktreeOperation(operationId, result, watched);
        }).catch((error) => {
          failWorktreeOperation(operationId, formatFailure(error, t('sessions.worktreeOpCreateFailed'), t('sessions.failureHint')));
        });
        return;
      }
      if (!isCurrent()) return;
      const result = await native.launchCli(request);
      const warnings = launchResultWarnings(result);
      if (warnings.length) setNotice(warnings.join('\n'));
      const opened = await adoptLaunchResult(result);
      if (opened) {
        if (promptText) firstPrompts.current.set(opened, promptName(promptText));
        if (launchAcpEnv) acpEnvironmentsRef.current.set(opened, launchAcpEnv);
        if (userEnvironment) sessionEnvsRef.current.set(opened, userEnvironment);
        if (prefillOnly && rawDraft.trim()) writeAcpDraft(opened, rawDraft);
        if (!isCurrent()) return;
        dialogPrefillDraftOnly.current = false;
        onFailure(null);
        setNewDialogOpen(false);
        setInitialPrompt('');
        setInitialAttachments([]);
        selectPendingSession(opened, result.projectId);
        if (prefillOnly && rawDraft.trim()) {
          requestAnimationFrame(() => {
            const handle = acpHandles.current.get(opened);
            handle?.fillDraft(rawDraft);
            handle?.focus();
          });
        }
        const listed = await native.listWorkbenchSessions().catch(() => sessions);
        if (Array.isArray(listed)) applyListedSessions(listed);
        return;
      }
      if (!isCurrent()) return;
      dialogPrefillDraftOnly.current = false;
      setNewDialogOpen(false);
      setNotice(noticeLines(result.status === 'desktop_requested' ? t('sessions.desktopOpened') : t('sessions.externalOpened'), ...warnings));
    } catch (value) {
      if (isCurrent()) {
        const stage = extractLaunchStage(value);
        if (fallback === 'terminal') setInteractionChoice('terminal');
        setDialogError(
          formatFailure(value, t('sessions.launchFailed'), t('sessions.failureHint')),
          stage,
          fallback === 'terminal',
        );
      }
    } finally { newLaunchPending.current = false; setLaunchingNew(false); refreshLedger(); }
  }

  /** A creation's command result is final: it converges the row even when no event
   *  arrived, and never steals the selection the user made afterwards. */
  async function settleWorktreeOperation(operationId: string, result: LaunchResult, watched: string | null) {
    const opened = await adoptLaunchResult(result);
    setWorktreeOps((current) => current.map((item) => item.operationId === operationId
      ? { ...item, stage: 'succeeded', sessionId: opened ?? item.sessionId }
      : item));
    const warnings = launchResultWarnings(result);
    if (warnings.length) setNotice(warnings.join('\n'));
    // Adopt the new session only if the user has not chosen another one since.
    const adopt = () => { if (opened && sessionsShownRef.current && selectedIdRef.current === watched) selectPendingSession(opened, result.projectId); };
    void native.listWorkbenchSessions().then((listed) => {
      if (Array.isArray(listed)) applyListedSessions(listed);
      adopt();
    }).catch(adopt);
    refreshLedger();
  }

  function failWorktreeOperation(operationId: string, detail: string) {
    setWorktreeOps((current) => current.map((item) => item.operationId === operationId
      ? (item.stage === 'failed' ? (item.error ? item : { ...item, error: detail }) : { ...item, stage: 'failed', error: detail, failedAt: item.stage })
      : item));
    refreshLedger();
  }

  /** Retry only the environment step of the worktree that already exists: no new
   *  branch or directory is allocated. */
  function retryWorktreePrepare(operation: WorktreeOperation) {
    const directory = operation.worktreePath;
    if (!directory) return;
    const operationId = newWorktreeOperationId();
    const watched = selectedIdRef.current;
    const request: LaunchRequest = {
      ...operation.request,
      worktreeIntent: 'prepareRetry',
      worktree: { ...(operation.request.worktree ?? {}), operationId, retryDirectory: directory },
    };
    setWorktreeOps((current) => [
      ...current.filter((item) => item.operationId !== operation.operationId),
      { ...operation, operationId, stage: 'preparing', error: null, sessionId: null, request, retry: true, failedAt: null },
    ]);
    void native.launchCli(request)
      .then((result) => settleWorktreeOperation(operationId, result, watched))
      .catch((error) => failWorktreeOperation(operationId, formatFailure(error, t('sessions.worktreeOpPrepareFailed'), t('sessions.failureHint'))));
  }

  /** Skip a failed prepare command and open the thread directly in the created worktree (R1). */
  function skipPrepareAndOpenWorktree(operation: WorktreeOperation) {
    const directory = operation.worktreePath;
    if (!directory) return;
    const watched = selectedIdRef.current;
    const request: LaunchRequest = {
      ...operation.request,
      projectId: null,
      directory,
      worktreeIntent: 'given',
      worktree: undefined,
    };
    setWorktreeOps((current) => current.filter((item) => item.operationId !== operation.operationId));
    void native.launchCli(request).then(async (result) => {
      const opened = await adoptLaunchResult(result);
      const warnings = launchResultWarnings(result);
      if (warnings.length) setNotice(warnings.join('\n'));
      const adopt = () => { if (opened && sessionsShownRef.current && selectedIdRef.current === watched) selectPendingSession(opened, result.projectId); };
      void native.listWorkbenchSessions().then((listed) => {
        if (Array.isArray(listed)) applyListedSessions(listed);
        adopt();
      }).catch(adopt);
      refreshLedger();
    }).catch((error) => {
      setActionError(formatFailure(error, t('sessions.launchFailed'), t('sessions.failureHint')));
    });
  }

  /** A creation that never produced a worktree starts over, with a fresh operation id. */
  function retryWorktreeCreate(operation: WorktreeOperation) {
    const operationId = newWorktreeOperationId();
    const watched = selectedIdRef.current;
    const request: LaunchRequest = { ...operation.request, worktree: { ...(operation.request.worktree ?? {}), operationId } };
    setWorktreeOps((current) => [
      ...current.filter((item) => item.operationId !== operation.operationId),
      { ...operation, operationId, stage: 'creating', error: null, sessionId: null, request, failedAt: null },
    ]);
    void native.launchCli(request)
      .then((result) => settleWorktreeOperation(operationId, result, watched))
      .catch((error) => failWorktreeOperation(operationId, formatFailure(error, t('sessions.worktreeOpCreateFailed'), t('sessions.failureHint'))));
  }

  function worktreeStageText(operation: WorktreeOperation): string {
    if (operation.stage === 'creating') return t('sessions.worktreeOpCreating');
    if (operation.stage === 'preparing') return operation.prepare ? t('sessions.worktreeOpPreparing') : t('sessions.worktreeOpStarting');
    if (operation.stage === 'starting') return t('sessions.worktreeOpStarting');
    if (operation.stage === 'succeeded') return t('sessions.worktreeOpSucceeded');
    if (!operation.worktreePath) return t('sessions.worktreeOpCreateFailed');
    return worktreeCurrentStep(operation) === 'preparing' ? t('sessions.worktreeOpPrepareFailed') : t('sessions.worktreeOpStartFailed');
  }

  /** The repository a creation belongs to: its project, else the folder it was asked for. */
  function operationRepository(operation: WorktreeOperation): string | null {
    const projectId = operation.request.projectId;
    if (projectId && !projectId.startsWith('remote:')) return availableProjects.find((item) => item.id === projectId)?.path ?? null;
    return operation.request.directory || null;
  }

  /**
   * A launch answer becomes a session the workbench can show. A conversation is read
   * from the shared host so the panel renders the real snapshot, not a guess built from
   * the launch request; a terminal session is already in the native list.
   */
  async function adoptLaunchResult(result: LaunchResult): Promise<string | null> {
    const opened = workbenchSessionId(result);
    if (opened && isAcpLaunch(result)) registerConversation(await acp.session(opened).catch(() => null));
    return opened;
  }

  /** One prompt in an existing conversation. The launch's own first prompt was already
   *  submitted by the native host, so nothing here resends it. */
  async function prepareConversationText(sessionId: string, text: string) {
    // A local conversation's agent reaches the secret broker through its own local session,
    // like a workbench terminal: a draft holding {{cliora-secret:…}} references (a prompt
    // inserted from the library, a reused message) gets the same local access instructions
    // the terminal composer adds. The host still forwards the text verbatim and resolves
    // nothing; a remote conversation has no local broker and sends the text unchanged.
    const session = acpSessionRow(sessionId);
    const target = acpStore.get(sessionId)?.snapshot.transport?.target;
    const local = !!session
      && !session.remoteSessionId
      && !session.projectId?.startsWith('remote:')
      && target !== 'remote'
      && target !== 'endpoint';
    return local && promptSecretTokens(text).length ? localSessionPrompt(text, session.toolId) : text;
  }

  async function promptConversation(sessionId: string, text: string, attachments: AcpAttachment[] = []) {
    const outgoing = await prepareConversationText(sessionId, text);
    clearDismissedInboxReadIds([sessionId]);
    await acp.prompt(sessionId, outgoing, attachments);
  }

  /** Stable host scope key for matching live ACP sessions on the same host (R8). */
  function acpHostScopeKey(session: { projectId: string | null }, snapshot?: AcpSessionSnapshot | null): string {
    const transport = snapshot?.transport;
    if (transport?.target === 'endpoint') {
      return `endpoint:${transport.endpointId ?? transport.host ?? transport.name ?? ''}`;
    }
    if (session.projectId?.startsWith('remote:')) {
      const remoteId = session.projectId.slice('remote:'.length);
      const targetId = remoteProjects.find((item) => item.id === remoteId)?.targetId;
      return `remote:${targetId ?? transport?.host ?? session.projectId}`;
    }
    if (transport?.target === 'remote') {
      return `remote:${transport.host ?? transport.name ?? ''}`;
    }
    return 'local';
  }

  /** Continue one of the agent's own sessions in a new pane: the same tool, directory and
   *  project, as a conversation that resumes (or loads) that native session. */
  async function resumeNativeConversation(session: WorkbenchSession, nativeId: string) {
    // The conversation keeps the version it negotiated: reopening a v2 session
    // as v1 would hand it a different handshake.
    const original = acpStore.get(session.id)?.snapshot;
    const targetScope = acpHostScopeKey(session, original);
    // R8: if a live ACP session on the same host & tool already holds this native session,
    // focus it directly instead of starting a conflicting duplicate process.
    for (const [candidateId, summary] of acpStore.summaries().entries()) {
      if (!acpIsLive(summary) || summary.toolId !== session.toolId) continue;
      const snap = acpStore.get(candidateId)?.snapshot;
      if (!snap?.nativeSessionId || snap.nativeSessionId !== nativeId) continue;
      if (acpHostScopeKey(summary, snap) !== targetScope) continue;
      onFailure(null);
      selectSession(candidateId);
      return;
    }
    const preference = original?.connection?.preference;
    const inheritedEnv = sessionEnvsRef.current.get(session.id) ?? normalizeEnvironmentSelection(launchEnvRef.current);
    const result = await native.launchCli({
      ...inheritedBinding(session),
      toolId: session.toolId,
      projectId: session.projectId,
      sessionId: null,
      mode: session.mode,
      directory: session.directory || null,
      worktreeIntent: 'given',
      initialPrompt: null,
      resumeLatest: false,
      interaction: 'acp',
      resumeNativeId: nativeId,
      ...(preference ? { protocol: preference } : {}),
      ...(inheritedEnv ? { environment: inheritedEnv } : {}),
    });
    const warnings = launchResultWarnings(result);
    if (warnings.length) setNotice(warnings.join('\n'));
    const opened = await adoptLaunchResult(result);
    if (opened) {
      const resumed = acpStore.get(opened)?.snapshot;
      if (session.projectId?.startsWith('remote:') && original && !original.hasSshOwner && !acpIsLive(original)
        && original.nativeSessionId === nativeId && resumed?.nativeSessionId === nativeId && ['loaded', 'resumed'].includes(resumed.resume)
        && opened !== session.id) {
        await acp.close(session.id);
        setArrangement((current) => remapArrangement(current, { [session.id]: opened }));
        remapSessionMetadata({ [session.id]: opened });
        rebindFeedback({ [session.id]: opened });
        forgetSession(session.id, { preserveArrangement: true });
      }
      onFailure(null);
      selectPendingSession(opened, result.projectId);
    }
  }

  /** Withdraw the turn: pending authorizations are withdrawn by the host until the turn
   *  reports its own result, so the panel keeps reading "stopping" until then. */
  async function stopConversation(sessionId: string) {
    try {
      await acp.cancel(sessionId);
    } catch (error) {
      // If the turn already settled on the host while this view still held a
      // stale "running" snapshot, re-sync from the authoritative snapshot so
      // the conversation never stays stuck with a Stop button.
      const fresh = await acp.session(sessionId).catch(() => null);
      if (fresh) {
        registerConversation(fresh);
        if (!acpTurnActive(fresh) && fresh.state !== 'waiting_permission') return;
      }
      throw error;
    }
  }

  /** Force-stop a stuck turn after the stopping grace period expires (ADR-12). */
  async function forceStopConversation(sessionId: string, turnId?: string) {
    try {
      await acp.forceStop(sessionId, turnId);
    } catch (error) {
      const fresh = await acp.session(sessionId).catch(() => null);
      if (fresh) {
        registerConversation(fresh);
        if (!acpTurnActive(fresh) && fresh.state !== 'waiting_permission') return;
      }
      throw error;
    }
  }

  /** Answer exactly the request the card was rendered for. */
  async function answerConversation(sessionId: string, requestId: string, optionId: string | null) {
    await acp.respondPermission(sessionId, requestId, optionId);
  }

  /** Answer one out-of-directory approval card; a late answer rejects with the host's reason. */
  async function answerConversationAccess(sessionId: string, accessId: string, decision: 'once' | 'session' | 'deny') {
    await acp.respondAccess(sessionId, accessId, decision);
  }

  /** A location from the conversation opens like a terminal path; the host
   *  resolves it against the conversation's own directory. */
  async function openConversationPath(sessionId: string, target: string, options?: { allowOutside?: boolean }) {
    await native.openWorkbenchPath(sessionId, target, options?.allowOutside);
  }

  /** Closing a conversation is a native close plus a local row removal: the host may still
   *  report its own exit, and a later list read must not put the row back. Its queued
   *  prompts and the pictures kept for its messages go with it. */
  async function closeConversationNow(sessionId: string) {
    const order = switchableSessionIdsRef.current;
    await acp.close(sessionId);
    forgetSession(sessionId);
    const rest = sessionsRef.current.filter((item) => item.id !== sessionId);
    setSelectedId((current) => selectionAfterClose(current, new Set([sessionId]), order, rest));
  }

  async function closeConversation(session: WorkbenchSession): Promise<boolean> {
    if (busy) return false;
    setBusy(session.id);
    setActionError('');
    try { await closeConversationNow(session.id); return true; }
    catch (value) {
      setActionError(formatFailure(value, t('sessions.closeFailed'), t('sessions.closeNext')));
      return false;
    }
    finally { setBusy(''); }
  }

  /** A saved record as the session the same-directory recoveries start from. */
  function restoreRowSession(saved: SavedWorkbenchSession): WorkbenchSession {
    return { id: saved.id, toolId: saved.toolId, projectId: saved.projectId, directory: saved.directory, mode: saved.mode, running: false, exitCode: null };
  }

  /** Place a newly cloned session directly after its source in the rail, optionally beside it in split view, and focus it once mounted. */
  function placeClonedSession(sourceId: string | undefined, openedId: string, projectId: string | null | undefined, beside: boolean, prefillDraft?: string) {
    if (sourceId && sourceId !== openedId) {
      const visibleSeed = sessionsRef.current.map((item) => item.id);
      setArrangement((current) => insertAfterInArrangement(current, sourceId, openedId, RAIL_ORDER_LIMIT, visibleSeed));
      if (beside && splitRoom) {
        setGridLayout((current) => (current.topology === '1' ? openSessionsInGrid([sourceId, openedId], '2h') : addPaneToGrid(current, openedId, sourceId)));
      }
    }
    selectPendingSession(openedId, projectId);
    if (prefillDraft?.trim()) {
      requestAnimationFrame(() => {
        const handle = acpHandles.current.get(openedId);
        handle?.fillDraft(prefillDraft);
        handle?.focus();
      });
    } else {
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (selectedIdRef.current === openedId) focusSession(openedId);
      }));
    }
  }

  /**
   * Launch a fresh session in the target session's working directory (or endpoint),
   * strictly preserving the requested interaction kind, mode, protocol, and ACP settings.
   * Never creates an implicit worktree: worktree creation belongs to explicit Worktree flows.
   */
  async function launchInDirectory(
    session: WorkbenchSession,
    interaction: 'acp' | 'terminal',
    login = false,
    prefillDraft?: string,
    options?: { notice?: string; rethrow?: boolean; sourceId?: string; beside?: boolean },
  ) {
    if (busy) return;
    setBusy(session.id);
    setActionError('');
    setNotice('');
    try {
      const sourceSnapshot = acpStore.get(session.id)?.snapshot ?? null;
      const inheritedEnv = acpEnvironmentsRef.current.get(session.id) ?? null;

      if (interaction === 'acp' && isEndpointSession(session, sourceSnapshot)) {
        let epId = resolveEndpointId(sourceSnapshot, endpointRows);
        if (!epId) {
          const fresh = await acp.endpoints().catch(() => endpointRows);
          if (fresh !== endpointRows) setEndpointRows(fresh);
          epId = resolveEndpointId(sourceSnapshot, fresh);
        }
        if (!epId) throw new Error(t('sessions.acpEndpointMissing'));
        const endpointOptions = buildCloneEndpointOptions({
          session,
          snapshot: sourceSnapshot,
          inheritedEnvironment: inheritedEnv,
        });
        const started = await acp.startEndpoint(epId, null, endpointOptions);
        if (inheritedEnv) acpEnvironmentsRef.current.set(started.id, inheritedEnv);
        if (prefillDraft?.trim()) writeAcpDraft(started.id, prefillDraft);
        registerConversation(started);
        onFailure(null);
        if (options?.notice) setNotice(options.notice);
        if (activeTargetId !== 'local') {
          selectionTarget.current = 'local';
          setActiveTargetId('local');
          onRemoteTargetChange?.('local');
        }
        placeClonedSession(options?.sourceId ?? session.id, started.id, null, !!options?.beside, prefillDraft);
        return;
      }

      const tool = tools.find((item) => item.id === session.toolId) ?? null;
      if (interaction === 'acp') {
        const target = libraryHostId(session.projectId, remoteProjects);
        if (!target) throw new Error(t('sessions.workspaceUnavailable', { path: session.directory }));
        if (!await ensureAcpDependency(tool ?? undefined, target,
          () => launchSelection.current.host === target)) return;
      } else if (!login && launchSettings && launchSettings.selected !== 'workbench') {
        const updated = await native.setPreferredTerminal('workbench').catch(() => null);
        if (updated) setLaunchSettings(updated);
      }

      const request = login
        // The confirmed preview and this launch send the same request.
        ? terminalLoginRequest(session)
        : interaction === 'acp'
          ? buildCloneAcpRequest({
            session,
            snapshot: sourceSnapshot,
            tool,
            binding: inheritedBinding(session),
            inheritedEnvironment: inheritedEnv,
          })
          : buildCloneTerminalRequest({
            session,
            tool,
            binding: inheritedBinding(session),
          });
      const result = await native.launchCli(request);
      const warnings = launchResultWarnings(result);
      const opened = workbenchSessionId(result);
      if (opened) {
        if (isAcpLaunch(result)) {
          const snapshot = await acp.session(opened);
          if (!snapshot) throw new Error(t('sessions.startedSessionMissing'));
          if (inheritedEnv) acpEnvironmentsRef.current.set(opened, inheritedEnv);
          if (prefillDraft?.trim()) writeAcpDraft(opened, prefillDraft);
          registerConversation(snapshot);
        } else {
          const listed = await native.listWorkbenchSessions();
          if (!listed.some(row => row.id === opened)) throw new Error(t('sessions.startedSessionMissing'));
          applyListedSessions(listed);
        }
        onFailure(null);
        const warningText = warnings.length ? warnings.join('\n') : '';
        if (options?.notice) {
          setNotice(warningText ? `${options.notice}\n${warningText}` : options.notice);
        } else if (warningText) {
          setNotice(warningText);
        }
        placeClonedSession(options?.sourceId, opened, result.projectId, !!options?.beside, prefillDraft);
        return;
      }
      if (warnings.length) setNotice(noticeLines(result.status === 'desktop_requested' ? t('sessions.desktopOpened') : t('sessions.externalOpened'), ...warnings));
      else setNotice(result.status === 'desktop_requested' ? t('sessions.desktopOpened') : t('sessions.externalOpened'));
    } catch (value) {
      if (options?.rethrow) throw value;
      setActionError(formatFailure(value, t('sessions.launchFailed'), t('sessions.failureHint')));
    } finally { setBusy(''); refreshLedger(); }
  }

  /**
   * One-click clone of any session (Terminal, local/remote ACP, or Endpoint):
   * preserves the source session's interaction kind, directory, mode, protocol,
   * and settings without creating an implicit worktree.
   */
  async function cloneSession(
    session: WorkbenchSession,
    options?: { beside?: boolean; directoryOverride?: string; projectIdOverride?: string | null },
  ) {
    const sourceSnapshot = acpStore.get(session.id)?.snapshot ?? null;
    const isAcp = !!conversationOf(session.id) || isEndpointSession(session, sourceSnapshot);
    const target: WorkbenchSession = {
      ...session,
      ...(options?.directoryOverride !== undefined ? { directory: options.directoryOverride } : {}),
      ...(options?.projectIdOverride !== undefined ? { projectId: options.projectIdOverride } : {}),
    };
    await launchInDirectory(target, isAcp ? 'acp' : 'terminal', false, undefined, {
      sourceId: session.id,
      beside: options?.beside,
    });
  }

  /** Restart an ended terminal session in-place in its own directory, replacing the ended tab. */
  async function restartEndedSession(session: WorkbenchSession) {
    if (busy) return;
    const remote = !!session.projectId?.startsWith('remote:');
    setBusy(`restart:${session.id}`);
    setActionError('');
    setNotice('');
    try {
      if (launchSettings && launchSettings.selected !== 'workbench') {
        const updated = await native.setPreferredTerminal('workbench').catch(() => null);
        if (updated) setLaunchSettings(updated);
      }
      const resumeRemoteId = remote && session.connectionState === 'remote_ended' ? session.remoteSessionId : null;
      const tool = tools.find((item) => item.id === session.toolId) ?? null;
      const baseRequest = buildCloneTerminalRequest({
        session,
        tool,
        binding: inheritedBinding(session),
      });
      const result = await native.launchCli({
        ...baseRequest,
        ...(resumeRemoteId ? { remoteIntent: { kind: 'resume' as const, remoteSessionId: resumeRemoteId } } : {}),
      });
      const warnings = launchResultWarnings(result);
      if (warnings.length) setNotice(warnings.join('\n'));
      const opened = await adoptLaunchResult(result);
      if (opened) {
        if (resumeRemoteId) remoteReplacements.current.set(opened, session.id);
        if (!session.running && !resumeRemoteId) {
          setArrangement((current) => remapArrangement(current, { [session.id]: opened }));
          remapSessionMetadata({ [session.id]: opened });
          await native.closeWorkbenchSession(session.id).catch(() => {});
          forgetSession(session.id, { preserveArrangement: true });
        }
        onFailure(null);
        selectPendingSession(opened, result.projectId);
        const listed = await native.listWorkbenchSessions().catch(() => sessions);
        if (Array.isArray(listed)) applyListedSessions(listed);
        requestAnimationFrame(() => requestAnimationFrame(() => {
          if (selectedIdRef.current === opened) focusSession(opened);
        }));
        return;
      }
      setNotice(noticeLines(result.status === 'desktop_requested' ? t('sessions.desktopOpened') : t('sessions.externalOpened'), ...warnings));
    } catch (value) {
      setActionError(formatFailure(value, t('sessions.launchFailed'), t('sessions.failureHint')));
    } finally { setBusy(''); refreshLedger(); }
  }

  async function writeTerminalInput(sessionId: string, rawText: string) {
    await native.writeWorkbenchSession(sessionId, encodeBase64(new TextEncoder().encode(rawText)));
    clearDismissedInboxReadIds([sessionId]);
  }

  async function sendToSession(session: WorkbenchSession, rawText: string): Promise<boolean> {
    if (!session.running || !rawText) return false;
    setActionError('');
    // A conversation receives a prompt message, never PTY bytes: the shared composer and the
    // interrupt control route by session kind instead of writing into a terminal that is absent.
    if (conversationOf(session.id)) {
      const text = rawText.replace(/[\r\n]+$/, '');
      // A control byte is not text: with no composer text there is nothing to send.
      if (!text.replace(/[\u0000-\u001f]/g, '').trim()) return false;
      try {
        // A mounted conversation sends its attachment tray along (files pasted into the
        // quick input land there), and queues the prompt while a turn runs; otherwise the
        // text goes alone.
        const handle = acpHandles.current.get(session.id);
        if (handle) await handle.submitText(text);
        else await promptConversation(session.id, text);
        return true;
      } catch (error) {
        setActionError(formatFailure(error, t('sessions.acpRetryFailed'), t('sessions.failureHint')));
        return false;
      }
    }
    try {
      await writeTerminalInput(session.id, rawText);
      if (selectedIdRef.current === session.id) handles.current.get(session.id)?.focus();
      return true;
    } catch (error) {
      bridge.current.writeError(error);
      return false;
    }
  }

  /**
   * Open the same CLI in another checkout. A running CLI cannot be moved: the session runs the
   * CLI itself, not a shell, so typing `cd` would only send the agent a prompt and its own
   * working directory would stay put. A new session in the chosen worktree is the honest move.
   */

  /**
   * One explicit review attempt. Every call (a first try, a retry after a failure or an
   * unanswered attempt) asks native for a new reviewId, so an old result can never be
   * mistaken for this one. Nothing here writes to the repository.
   */

  /**
   * 只有当前屏幕版本被适配器判定为可输入时才允许写入：通用/未知界面、问题或批准界面都
   * 只提供复制意见，不把「PTY 可写」当成「发送安全」。远程会话不在本机 PTY 里，只走复制。
   */
  function feedbackCanSend(preview: TwiglaneFeedbackPreview, session: WorkbenchSession): boolean {
    if (preview.state !== 'prepared' || !session.running) return false;
    if (session.projectId?.startsWith('remote:')) return false;
    const semantics = semanticsById.get(session.id) ?? null;
    return semantics?.inputReady === true && semantics.attention == null;
  }

  /**
   * 会话横幅里「恢复会话」按钮的真实条件：适配器同时发布了 resume 与 history 端口，并且这不是
   * 远程会话（远程会话的进程在另一台机器上，本机没有可恢复记录）。提示文案复用同一判断，
   * 这样界面不会把用户指向一个不存在的按钮。
   */
  function sessionResumable(session: WorkbenchSession): boolean {
    if (session.projectId?.startsWith('remote:')) return false;
    // A conversation restores through the ACP host, never through a terminal resume command.
    if (conversationOf(session.id)) return false;
    return tools.some((tool) => tool.id === session.toolId && tool.resume?.state === 'available' && tool.history?.state === 'available');
  }

  /** 已结束或已离开工作台的会话仍保留预览与复制；是否可写由 feedbackCanSend 单独判定。 */
  function feedbackHint(preview: TwiglaneFeedbackPreview, session: WorkbenchSession | null, onTarget: boolean): string {
    // 目标会话已经不在工作台里（可能已关闭或属于别的窗口）：此时连 CLI 都查不到，不指向任何
    // 按钮，只说这批意见能做什么。
    if (!session) return t('sessions.feedbackDetached');
    if (conversationOf(session.id)) return t('sessions.feedbackAcpCopy');
    // 远程会话不在本机 PTY 里，原因是远程而不是"界面不可输入"。
    if (session.projectId?.startsWith('remote:')) return t('sessions.feedbackRemoteCopy');
    if (!onTarget) return t('sessions.feedbackOtherWindow');
    // 已结束：只有真的能恢复时才提恢复入口；否则让用户回原任务手动继续。
    if (!session.running) {
      return sessionResumable(session)
        ? t('sessions.feedbackNeedsRestore')
        : t('sessions.feedbackEndedNoResume', { tool: toolName(session) });
    }
    return feedbackCanSend(preview, session) ? '' : t('sessions.feedbackNeedsReady');
  }

  function feedbackText(preview: TwiglaneFeedbackPreview): string {
    const head = t('sessions.feedbackCopyHeader', { count: preview.commentCount });
    const items = preview.comments.map((comment) => comment.path + ':' + (comment.newNo ?? comment.oldNo ?? '-') + ' (' + comment.kind + ')\n' + comment.body);
    return [head, ...items].join('\n\n');
  }

  function copyFeedback(preview: TwiglaneFeedbackPreview) {
    void writeClipboard(feedbackText(preview)).then((copied) => setNotice(copied ? t('sessions.feedbackCopied') : t('sessions.feedbackCopyFailed')));
  }

  /**
   * 一次性发送：原生在 store 锁里把批次切成发送中，所以同一批只会写一次。成功才显示「已写入
   * 终端」；失败或结果未知都记成不确定，面板此后只保留复制入口，不自动重试。
   */
  async function sendFeedback(preview: TwiglaneFeedbackPreview, session: WorkbenchSession) {
    if (feedbackBusy || preview.state !== 'prepared') return;
    setFeedbackError('');
    setFeedbackBusy(true);
    try {
      const outcome = await native.twiglaneFeedbackSend(preview.feedbackId, session.id);
      clearDismissedInboxReadIds([session.id, outcome.sessionId]);
      // 原生解析出的目标会话可能是恢复出来的新 id，面板跟着它走。
      onFeedbackChange?.({ ...preview, sessionId: outcome.sessionId, state: outcome.state });
      setNotice(t('sessions.feedbackSent'));
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      const state = code === 'feedback_already_sent'
        ? 'written'
        : code === 'feedback_write_failed' || code === 'feedback_send_uncertain' ? 'uncertain' : null;
      if (state) onFeedbackChange?.({ ...preview, state });
      setFeedbackError(formatFailure(error, t('sessions.feedbackSendFailed'), t('sessions.feedbackSendFailedAction')));
    } finally {
      setFeedbackBusy(false);
    }
  }

  /** 恢复把旧会话 id 换成新 id：同一批意见仍属于同一个工作树，面板跟着新会话，仍要用户再确认。 */
  function rebindFeedback(restored: Record<string, string>) {
    const batch = feedbackRef.current;
    if (!batch) return;
    const next = restored[batch.sessionId];
    if (!next || next === batch.sessionId) return;
    onFeedbackChange?.({ ...batch, sessionId: next });
  }

  /** 取消只清掉这次预览与运行期暂存；不写终端、不写 Git。 */
  async function dismissFeedback(preview: TwiglaneFeedbackPreview) {
    try {
      await native.twiglaneFeedbackDismiss(preview.feedbackId);
    } catch { /* 预览仍然可以本地关闭 */ }
    setFeedbackError('');
    onFeedbackChange?.(null);
  }

  async function startReview(session: WorkbenchSession, rethrow = false) {
    setReviewError('');
    setStageReviewFallback((cur) => (cur?.sessionId === session.id ? null : cur));
    setReviewBusy(session.id);
    try {
      const state = await native.twiglaneStartReview(session.id);
      setReviewStates((current) => { const map = new Map(current); map.set(state.sessionId, state); return map; });
      setReviewClock(Date.now());
    } catch (error) {
      const message = [t('sessions.reviewFailed'), reviewReasonText(t, (error as { code?: string } | null)?.code)].join(' · ');
      setReviewError(message);
      if (rethrow) throw new Error(message);
    } finally {
      setReviewBusy(null);
    }
  }

  /** Stage-level Twiglane launch wrapper: never rejects unhandled; surfaces visible Companion Terminal recovery action. */
  async function startStageReview(session: WorkbenchSession): Promise<boolean> {
    setStageReviewFallback(null);
    try {
      await startReview(session, true);
      return true;
    } catch (error) {
      const message = error instanceof Error && error.message ? errorMessage(error) : t('sessions.reviewFailed');
      setStageReviewFallback({ sessionId: session.id, message });
      return false;
    }
  }

  /** What the Git menu says about one review; a claim is never shown as a success. */
  function describeReview(review: TwiglaneReviewState | null, status: WorkbenchCodeStatus | null, unknownStatus: boolean) {
    if (!review) return { tone: 'idle', text: t('sessions.reviewIdle') };
    if (review.status === 'preparing') return { tone: 'pending', text: t('sessions.reviewRemotePreparing') };
    if (review.status === 'opening' && review.protocolVersion === 1 && reviewClock - review.createdAt >= REVIEW_UNKNOWN_MS) {
      return { tone: 'pending', text: t('sessions.reviewRemoteWaiting') };
    }
    if (review.status === 'opening') {
      return reviewClock - review.createdAt >= REVIEW_UNKNOWN_MS
        ? { tone: 'unknown', text: t('sessions.reviewUnknown') }
        : { tone: 'pending', text: t('sessions.reviewOpening') };
    }
    if (review.status === 'accepted') return { tone: 'accepted', text: t('sessions.reviewAccepted') };
    if (review.status === 'rejected') {
      return { tone: 'rejected', text: [t('sessions.reviewRejected'), reviewReasonText(t, review.reason)].join(' · ') };
    }
    return describeReturnedReview(t, review, status, unknownStatus);
  }

  /** 真实状态读不到时显示"未知"，绝不显示成 0 个文件。 */
  function codeStatusText(status: WorkbenchCodeStatus | null, unknown: boolean): string {
    if (!status || unknown) return t('sessions.reviewStatusUnknown');
    return [
      status.branch ?? t('sessions.reviewDetached'),
      status.headOid ? status.headOid.slice(0, 7) : t('sessions.reviewNoCommit'),
      status.sessionFiles != null
        ? (status.sessionFiles > 0 ? t('sessions.reviewSessionFiles', { count: status.sessionFiles }) : t('sessions.reviewSessionClean'))
        : t('sessions.reviewFiles', { count: status.uncommittedFiles ?? 0 }),
    ].join(' · ');
  }

  /** Where the session count starts, with the whole-checkout total one hover away. */
  function codeStatusHint(status: WorkbenchCodeStatus | null, unknown: boolean): string | undefined {
    if (!status || unknown || status.sessionFiles == null) return status?.worktreePath ?? undefined;
    return [status.worktreePath ?? '', t('sessions.reviewSessionHint', { base: status.sessionBase?.slice(0, 7) ?? t('sessions.reviewNoCommit'), total: status.uncommittedFiles ?? 0 })].filter(Boolean).join('\n');
  }

  /** Start a fresh worktree from this session's repository: the dialog opens with the same
   *  CLI and folder and "New worktree" chosen, so only the task is left to type. */
  function createWorktreeFrom(session: WorkbenchSession) {
    setWorktreeMenuOpen(false);
    const project = projectForSessionDirectory(session, availableProjects) ?? null;
    openNewSessionDialog(project
      ? { toolId: session.toolId, projectId: project.id, place: 'worktree' }
      : { toolId: session.toolId, ...(session.directory ? { directory: session.directory } : {}), place: 'worktree' }, 'local');
  }

  async function openInWorktree(session: WorkbenchSession, worktree: WorkbenchWorktree) {
    setWorktreeMenuOpen(false);
    if (worktree.current || !worktree.path) return;
    const targetProject = availableProjects.find((item) => !item.workspaceBacked && item.path && sameDirectory(item.path, worktree.path)) ?? null;
    await cloneSession(session, { directoryOverride: worktree.path, projectIdOverride: targetProject?.id ?? null });
  }

  async function submitComposer() {
    if (!selected || !selected.running || composerSending.current.has(selected.id)) return;
    const text = composerDrafts[selected.id] ?? '';
    if (!text.trim()) return;
    composerSending.current.add(selected.id);
    setComposerSendingIds((current) => toggleInSet(current, selected.id, true));
    try {
      // A conversation prepares its own secret references when it sends (promptConversation)
      // and has no bracketed paste to wrap.
      const conversation = !!conversationOf(selected.id);
      const local = !conversation && !selected.remoteSessionId && !selected.projectId?.startsWith('remote:');
      const outgoing = local ? await localSessionPrompt(text, selected.toolId) : text;
      if (selectedIdRef.current !== selected.id) return;
      const input = !conversation && outgoing.includes('\n') && handles.current.get(selected.id)?.bracketedPaste
        ? `\x1b[200~${outgoing.replace(/\x1b/g, '')}\x1b[201~` : outgoing;
      if (!await sendToSession(selected, input + '\r')) return;
      setComposerHistory((current) => {
        const list = current[selected.id] ?? [];
        if (list[list.length - 1] === text) return current;
        const next = [...list, text];
        if (next.length > 30) next.splice(0, next.length - 30);
        return { ...current, [selected.id]: next };
      });
      setComposerDrafts((current) => current[selected.id] === text ? { ...current, [selected.id]: '' } : current);
      if (selectedIdRef.current === selected.id) requestAnimationFrame(() => composerInputRef.current?.focus());
    } catch (error) {
      bridge.current.writeError(error);
    } finally {
      composerSending.current.delete(selected.id);
      setComposerSendingIds((current) => toggleInSet(current, selected.id, false));
    }
  }

  function updateComposerDraft(sessionId: string, text: string) {
    if (!sessionId) return;
    setComposerDrafts((current) => ({ ...current, [sessionId]: text }));
  }

  async function copySessionPath(session: WorkbenchSession) {
    const value = session.directory ? displayPath(session.directory) : '';
    if (value && await writeClipboard(value)) flashCopied('path');
  }

  async function copyTerminalOutput(session: WorkbenchSession) {
    const text = handles.current.get(session.id)?.readOutput() ?? '';
    if (!text.trim()) { flashCopied('empty'); return; }
    if (await writeClipboard(text)) flashCopied('output');
  }

  async function pasteIntoSession(session: WorkbenchSession) {
    const handle = handles.current.get(session.id);
    if (!handle || !session.running) return;
    try {
      // Some WebViews expose read() but only permit readText().
      const items = navigator.clipboard.read ? await navigator.clipboard.read().catch(() => null) : null;
      if (items) {
        const files: File[] = [];
        let text = '';
        for (const item of items) {
          if (item.types.includes('text/plain')) text += await (await item.getType('text/plain')).text();
          const type = item.types.find((value) => value.startsWith('image/'));
          if (type) files.push(new File([await item.getType(type)], 'clipboard', { type }));
        }
        if (text) handle.paste(text);
        else handle.pasteFiles(files);
      } else {
        const text = await navigator.clipboard.readText();
        if (text) handle.paste(text);
      }
      handle.focus();
    } catch {
      setNotice(t('sessions.pasteFailed', { shortcut: `${modLabel}+V` }));
      handle.focus();
    }
  }

  function stepFindMatch(delta: -1 | 0 | 1) {
    if (!findMatches.length || !selectedId) return;
    const next = (findIndexRef.current + delta + findMatches.length) % findMatches.length;
    findIndexRef.current = next;
    setFindIndex(next);
    const target = findMatches[next] ?? null;
    if (!target) {
      acpHandles.current.get(selectedId)?.revealMatch(null);
      handles.current.get(selectedId)?.revealMatch(null);
    } else if (target.kind === 'acp') {
      // A deliberate step reveals again even when it lands on the match already shown.
      acpHandles.current.get(selectedId)?.revealMatch(target.match, { repeat: true });
    } else {
      const terminalMatches = findMatches
        .filter((entry): entry is { kind: 'terminal'; match: TerminalMatch } => entry.kind === 'terminal')
        .map((entry) => entry.match);
      handles.current.get(selectedId)?.highlightMatches(terminalMatches, next);
      handles.current.get(selectedId)?.revealMatch(target.match);
    }
  }

  function closeFind() {
    setFindOpen(false);
    focusSession(selectedId);
  }

  // Keep message scans off the elapsed-time tick. Words can mix labels with the contents
  // of a single message or tool call. Never search reasoning or a tool's raw output.
  const matchingSessionIds = useMemo(() => {
    const words = searchWords(railSearch);
    if (!words.length) return null;
    const matching = new Set<string>();
    for (const session of scopedSessions) {
      const git = gitContexts.get(session.id);
      const project = remoteProjects.find((entry) => session.projectId === `remote:${entry.id}`);
      const root = project ? undefined : lookupGitRoot(session.directory, gitRoots);
      const labels = [
        taskTitle(session), toolName(session), placeOf(session), project?.name, session.directory,
        titles.get(session.id), conversationOf(session.id)?.title, git?.branch, git?.repository,
        git?.worktree, root?.branch, root?.mainCheckout,
      ].join(' ').toLowerCase();
      const remaining = words.filter(word => !labels.includes(word));
      if (!remaining.length || acpStore.get(session.id)?.snapshot?.timeline.some((item) => {
        let field: string;
        if (item.kind === 'message' && item.role !== 'thought') field = visibleMessageText(item);
        else if (item.kind === 'tool') {
          field = [item.title, ...item.locations.map((loc) => loc.path),
            ...item.content.flatMap((part) => part.type === 'diff' ? [part.path] : [])].join(' ');
        } else return false;
        const lower = field.toLowerCase();
        return remaining.every(word => lower.includes(word));
      })) matching.add(session.id);
    }
    return matching;
  }, [scopedSessions, railSearch, sessionNameById, projects, remoteProjects, gitContexts, gitRoots, tools, titles, conversations, acpStore]);

  // Every session of this host in list order; a search only narrows what is shown of it.
  const arrangedHostSessions = useMemo(() => {
    const present = new Set(scopedSessions.map((session) => session.id));
    const pinned = arrangement.pinned.filter((id) => present.has(id));
    const pinnedSet = new Set(pinned);
    const rest = scopedSessions.filter((session) => !pinnedSet.has(session.id));
    const rank = new Map(arrangement.order.map((id, index) => [id, index]));
    // Sessions the user never placed keep their natural order after the arranged ones,
    // so a newly started session joins the end of its group instead of jumping to the top.
    rest.sort((a, b) => {
      const ra = rank.get(a.id);
      const rb = rank.get(b.id);
      if (ra === rb) return 0;
      if (ra === undefined) return 1;
      if (rb === undefined) return -1;
      return ra - rb;
    });
    const byId = new Map(scopedSessions.map((session) => [session.id, session]));
    return [...pinned.map((id) => byId.get(id)!), ...rest];
  }, [scopedSessions, arrangement]);

  // Every session holds an explicit rank, not only the ones moved by hand. A restart restores
  // sessions under new ids and maps the ranks across, so the rail comes back in the same order;
  // a session that only restores on a later retry still returns to its old place.
  useEffect(() => {
    const allPresent = [...sessions, ...conversationRows];
    setArrangement((current) => {
      const ranked = new Set([...current.order, ...current.pinned]);
      const missing = allPresent.filter((session) => !ranked.has(session.id)).map((session) => session.id);
      if (!missing.length) return current;
      const live = new Set(allPresent.map((session) => session.id));
      // Ranks of sessions not on screen wait for a restore that may never come; keep the list
      // bounded by dropping those, never a rank that belongs to a session on screen.
      let order = [...current.order, ...missing];
      for (let index = order.length - 1; order.length > RAIL_ORDER_LIMIT && index >= 0; index -= 1) {
        if (!live.has(order[index])) order = [...order.slice(0, index), ...order.slice(index + 1)];
      }
      return { ...current, order };
    });
  }, [sessions, conversationRows]);

  useEffect(() => {
    try { localStorage.setItem(RAIL_ARRANGE_KEY, JSON.stringify(arrangement)); } catch { /* Storage is optional. */ }
  }, [arrangement]);

  const pinnedIds = useMemo(() => new Set(arrangement.pinned), [arrangement]);

  function sessionStarHostId(session: WorkbenchSession): string {
    return libraryHostId(session.projectId, remoteProjects) ?? session.targetId ?? 'local';
  }

  function sessionStarKey(session: WorkbenchSession): string {
    return JSON.stringify([sessionStarHostId(session), session.id]);
  }

  function isSessionStarred(session: WorkbenchSession): boolean {
    if (starredKeys.has(sessionStarKey(session))) return true;
    const rec = sessionMetaById.get(session.id);
    if (!rec?.starred) return false;
    const storedHost = typeof rec.meta?.starHostId === 'string' && rec.meta.starHostId ? rec.meta.starHostId : null;
    return !storedHost || storedHost === sessionStarHostId(session);
  }

  function toggleStarSession(session: WorkbenchSession) {
    const hostId = sessionStarHostId(session);
    const key = JSON.stringify([hostId, session.id]);
    const willStar = !isSessionStarred(session);
    setStarredKeys((current) => {
      const next = new Set(current);
      if (willStar) next.add(key);
      else {
        next.delete(key);
        next.delete(JSON.stringify(['local', session.id]));
      }
      writeTaskStars(next);
      return next;
    });
    const prevMeta = sessionMetaById.get(session.id)?.meta ?? {};
    persistSessionMeta({
      sessionId: session.id,
      starred: willStar,
      meta: { ...prevMeta, starHostId: hostId },
    });
  }

  function batchArchiveSessions(targets: WorkbenchSession[], archive: boolean) {
    if (!targets.length) return;
    const nextArchived = new Set(archivedIds);
    const patches: WorkbenchSessionMetaPatch[] = [];
    for (const session of targets) {
      for (const key of [session.id, archiveRemoteKey(session)]) {
        if (!key) continue;
        if (archive) nextArchived.add(key);
        else nextArchived.delete(key);
        patches.push({ sessionId: key, archived: archive });
      }
    }
    persistSessionMeta(...patches);
    setArchivedIds(nextArchived);
    writeStoredArchivedSessions(nextArchived);
    if (archive && selectedIdRef.current && targets.some((item) => item.id === selectedIdRef.current)) {
      const unarchived = scopedSessions.filter((item) => !isSessionArchived(item, nextArchived));
      if (unarchived.length > 0) {
        const order = switchableSessionIdsRef.current;
        const hidden = new Set(scopedSessions.filter((item) => isSessionArchived(item, nextArchived)).map((item) => item.id));
        const nextId = selectionAfterClose(selectedIdRef.current, hidden, order, unarchived);
        if (nextId) setSelectedId(nextId);
      }
    }
  }

  function togglePinSession(id: string) {
    const willPin = !arrangement.pinned.includes(id);
    setArrangement((current) => current.pinned.includes(id)
      ? { ...current, pinned: current.pinned.filter((item) => item !== id) }
      : { ...current, pinned: [...current.pinned, id], order: current.order.filter((item) => item !== id) });
    persistSessionMeta({ sessionId: id, pinned: willPin, sortOrder: willPin ? arrangement.pinned.length : null });
  }

  function toggleArchiveSession(session: WorkbenchSession) {
    const currentlyArchived = isSessionArchived(session, archivedIds);
    const remoteKey = archiveRemoteKey(session);
    const nextArchived = new Set(archivedIds);
    if (currentlyArchived) {
      nextArchived.delete(session.id);
      if (remoteKey) nextArchived.delete(remoteKey);
    } else {
      nextArchived.add(session.id);
      if (remoteKey) nextArchived.add(remoteKey);
    }
    setArchivedIds(nextArchived);
    writeStoredArchivedSessions(nextArchived);
    persistSessionMeta({ sessionId: session.id, archived: !currentlyArchived },
      ...(remoteKey ? [{ sessionId: remoteKey, archived: !currentlyArchived }] : []));
    if (!currentlyArchived && selectedIdRef.current === session.id) {
      const unarchived = scopedSessions.filter((item) => item.id !== session.id && !isSessionArchived(item, nextArchived));
      if (unarchived.length > 0) {
        const order = switchableSessionIdsRef.current;
        const hidden = new Set(scopedSessions.filter((item) => isSessionArchived(item, nextArchived)).map((item) => item.id));
        const nextId = selectionAfterClose(session.id, hidden, order, unarchived);
        if (nextId) setSelectedId(nextId);
      }
    }
  }

  /** A rail group was rearranged by dragging: `ids` is that group's new visible order.
   *  Backfill `ids` in place into the slots they already hold so dragging inside a lower
   *  project group keeps every other group's position intact. */
  function reorderSessions(_group: string, ids: string[]) {
    if (!ids.length) return;
    const pinnedSet = new Set(arrangement.pinned);
    const reorderedPinned = ids.filter((id) => pinnedSet.has(id));
    const reorderedNormal = ids.filter((id) => !pinnedSet.has(id));
    const ranked = new Set([...arrangement.order, ...arrangement.pinned]);
    const missing = sessions.filter((session) => !ranked.has(session.id)).map((session) => session.id);
    const baseOrder = missing.length ? [...arrangement.order, ...missing] : arrangement.order;
    const nextPinned = reorderedPinned.length > 0 ? reorderSubsetInPlace(arrangement.pinned, reorderedPinned) : arrangement.pinned;
    const nextOrder = reorderedNormal.length > 0 ? reorderSubsetInPlace(baseOrder, reorderedNormal) : arrangement.order;
    setArrangement((current) => ({
      ...current,
      pinned: nextPinned,
      order: nextOrder,
    }));
    const patches: WorkbenchSessionMetaPatch[] = [];
    if (reorderedPinned.length > 0) {
      nextPinned.forEach((sessionId, index) => {
        const row = sessionMetaById.get(sessionId);
        if (!row?.pinned || row.sortOrder !== index) patches.push({ sessionId, pinned: true, sortOrder: index });
      });
    }
    if (reorderedNormal.length > 0) {
      nextOrder.forEach((sessionId, index) => {
        const row = sessionMetaById.get(sessionId);
        if (row?.pinned || row?.sortOrder !== index) patches.push({ sessionId, pinned: false, sortOrder: index });
      });
    }
    persistSessionMeta(...patches);
  }

  function stepSession(step: 1 | -1) {
    const next = steppedSession(switchableSessionIdsRef.current, selectedIdRef.current, step, sessionsShownRef.current);
    if (!next) return;
    showSession(next);
    // The keyboard follows the selection: a terminal takes it back on its own, a conversation
    // has no terminal to do it, so the switch hands the keyboard over here.
    const origin = document.activeElement;
    requestAnimationFrame(() => {
      if (selectedIdRef.current === next && !popupOwnsFocus() && !keyboardMovedToField(origin)) focusSession(next);
    });
  }

  function openRowMenu(session: WorkbenchSession, x: number, y: number, trigger: HTMLElement | null = null) {
    const previous = selectedIdRef.current;
    // The row stays unselected. Selecting it would fit its PTY and drop its unread mark.
    setAppearanceOpen(false);
    setShortcutsOpen(false);
    setWorktreeMenuOpen(false);
    // Worktree setup opens in its own dialog; the ledger is read so its entry stays current.
    refreshLedger();
    setMenu({ kind: 'session', sessionId: session.id, x, y, trigger, besideId: previous && previous !== session.id ? previous : null });
  }

  /** The conversation still takes prompts (its composer can be quoted into). */
  function acpLive(sessionId: string): boolean {
    const conversation = conversationOf(sessionId);
    return !!conversation && acpIsLive(conversation);
  }

  /** The text selected inside one conversation pane, as the reader sees it; empty when the
   *  selection is collapsed or lies outside that pane (another pane, the composer). */
  function conversationSelection(sessionId: string): string {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount) return '';
    const pane = [...(canvasRef.current?.querySelectorAll<HTMLElement>('[data-pane-session]') ?? [])].find((node) => node.dataset.paneSession === sessionId);
    const anchor = selection.anchorNode;
    if (!pane || !anchor || !pane.contains(anchor) || isEditableTarget(anchor instanceof Element ? anchor : anchor.parentElement)) return '';
    return selection.toString().slice(0, 20000);
  }

  /** `surface` is a right-click or context key on the terminal/conversation itself; the title-bar button opens the unified stage menu. */
  function openTerminalMenu(session: WorkbenchSession, x: number, y: number, trigger: HTMLElement | null = null, surface = false, origin: Element | null = null) {
    setAppearanceOpen(false);
    setShortcutsOpen(false);
    setWorktreeMenuOpen(false);
    refreshLedger();
    if (!surface) {
      setMenu({ kind: 'stage', sessionId: session.id, x, y, trigger });
      return;
    }
    if (conversationOf(session.id)) {
      const pane = origin?.closest<HTMLElement>('[data-pane-session]');
      const target = pane?.dataset.paneSession === session.id ? readAcpContextTarget(origin) : null;
      setMenu({ kind: 'conversation', sessionId: session.id, x, y, trigger, selection: conversationSelection(session.id), target });
      return;
    }
    const handle = handles.current.get(session.id);
    const hasSelection = !!handle?.hasSelection();
    // Preserve full multi-line selection for quoting; keep a compact single-line seed for find.
    const rawSelection = hasSelection ? (handle?.getSelection() ?? '').slice(0, 20000) : '';
    const selection = rawSelection.trim() ? rawSelection : '';
    const findSelection = selection ? selection.split('\n').map((line) => line.trim()).find(Boolean)?.slice(0, 120) ?? '' : '';
    setMenu({ kind: 'terminal', sessionId: session.id, x, y, trigger, hasSelection: !!selection, selection, findSelection, surface: true });
  }

  /** Shift+F10 and the ContextMenu key reach the same menu a right-click opens. The terminal
   *  would otherwise swallow both as CLI input, so the pane handles them in the capture phase. */
  function menuKey(event: ReactKeyboardEvent<HTMLElement>): boolean {
    return event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10');
  }

  /** Items a menu can move focus between: the same set the other menus use. */
  function worktreeMenuItems(): HTMLButtonElement[] {
    return [...worktreeMenuRef.current?.querySelectorAll<HTMLButtonElement>(MENU_ITEM) ?? []];
  }

  function focusWorktreeItem(index: number) {
    const items = worktreeMenuItems();
    if (!items.length) return;
    const target = index < 0 ? items[items.length - 1] : items[Math.min(index, items.length - 1)];
    target.focus();
    // A long list must keep the focused row in view without scrolling the page.
    target.scrollIntoView({ block: 'nearest' });
  }

  const worktreeMenuVisible = worktreeMenuOpen && active && sessionsShown && !launcherOpen;

  useEffect(() => {
    if (!active || !sessionsShown || launcherOpen) setWorktreeMenuOpen(false);
  }, [active, sessionsShown, launcherOpen]);

  useEffect(() => {
    setWorktreeMenuOpen(false);
  }, [selectedId]);

  // Position the portaled Git/Worktree popover below the top-bar chip without clipping.
  useLayoutEffect(() => {
    if (!worktreeMenuVisible) { setWorktreeMenuBox(null); return; }
    const place = () => {
      const chip = gitChipRef.current;
      if (!chip) return;
      const rect = chip.getBoundingClientRect();
      const menuW = worktreeMenuRef.current?.offsetWidth || Math.min(400, window.innerWidth - 24);
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - menuW - 8));
      const top = Math.min(rect.bottom + 6, Math.max(8, window.innerHeight - 120));
      setWorktreeMenuBox({ top: Math.round(top), left: Math.round(left) });
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [worktreeMenuVisible]);

  // The portaled worktree menu stays open while the pointer travels across it and closes on a
  // press elsewhere, a lost window focus or Escape.
  useEffect(() => {
    if (!worktreeMenuVisible) return;
    const inside = (node: Node | null) => !!node && (worktreeSwitchRef.current?.contains(node) || worktreeMenuRef.current?.contains(node));
    const dismiss = (event: Event) => {
      if (event.target instanceof Node && inside(event.target)) return;
      setWorktreeMenuOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (inside(document.activeElement)) {
        event.preventDefault();
        event.stopPropagation();
        setWorktreeMenuOpen(false);
        gitChipRef.current?.focus();
        return;
      }
      setWorktreeMenuOpen(false);
    };
    const close = () => setWorktreeMenuOpen(false);
    document.addEventListener('mousedown', dismiss);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', close);
    return () => {
      document.removeEventListener('mousedown', dismiss);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', close);
    };
  }, [worktreeMenuVisible]);

  /** The worktree menu is keyboard reachable like the other menus: arrows, Home,
   *  End, Enter/Space on the focused item, Escape closes and returns to the chip.
   *  Tab is left alone so it keeps moving out of the menu. */
  function worktreeMenuKeys(event: ReactKeyboardEvent<HTMLElement>) {
    if (event.key === 'Escape' && worktreeMenuOpen) {
      event.preventDefault();
      event.stopPropagation();
      setWorktreeMenuOpen(false);
      gitChipRef.current?.focus();
      return;
    }
    // Modified arrows stay with the workbench shortcuts (Alt+Arrow switches sessions).
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (!worktreeMenuOpen) {
      // Closed: ArrowDown/ArrowUp opens the menu and lands on its first/last item.
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      event.preventDefault();
      setGitReadSeq((seq) => seq + 1);
      setWorktreeMenuOpen(true);
      const opening = event.key === 'ArrowUp';
      window.setTimeout(() => focusWorktreeItem(opening ? -1 : 0), 0);
      return;
    }
    if (event.key === 'Tab') return;
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const items = worktreeMenuItems();
    if (!items.length) return;
    event.preventDefault();
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === 'Home' ? 0
      : event.key === 'End' ? items.length - 1
        : index < 0 ? (event.key === 'ArrowDown' ? 0 : -1)
          : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    focusWorktreeItem(next);
  }

  /** Open the worktree management dialog. `directory` names the repository whose setup
   *  command is shown; without one only cleanup is offered. */
  function openWorktreeSetup(directory: string | null) {
    setMenu(null);
    setWorktreeMenuOpen(false);
    setLedgerQuery('');
    setLedgerScope(directory ? 'repo' : 'all');
    setLedgerLimit(LEDGER_PAGE);
    openLocalPrepare(directory);
    setWorktreeSetup({ directory });
  }

  function refreshLedger() {
    if (!nativeAvailable) return;
    const epoch = ++ledgerRead.current;
    void native.listWorktreeLedger().then((rows) => {
      if (ledgerRead.current !== epoch) return;
      setLedger(Array.isArray(rows) ? rows : []);
      setCleanupError('');
    }).catch(() => {
      if (ledgerRead.current === epoch) setCleanupError(t('settings.worktrees.ledgerReadFailed'));
    });
  }

  function openLocalPrepare(directory: string | null) {
    const request = ++prepareRequest.current;
    setPrepareError('');
    setCleanupError('');
    refreshLedger();
    setPrepareJustSaved(false);
    setPrepareSavedCommand(null);
    if (!directory) {
      setPrepareTarget(null);
      setPrepareCommand('');
      setWorktreeCopyFilesTarget(null);
      setWorktreeCopyFiles([]);
      setWorktreeCopyFilesSaved(null);
      setWorktreeCopyFilesError('');
      return;
    }
    setPrepareTarget(directory);
    setPrepareCommand('');
    setWorktreeCopyFilesTarget(directory);
    setWorktreeCopyFiles([]);
    setWorktreeCopyFilesSaved(null);
    setWorktreeCopyFilesError('');
    void native.worktreePrepare(directory).then((value) => {
      if (prepareRequest.current !== request) return;
      const command = typeof value === 'string' ? value : '';
      setPrepareTarget(directory);
      setPrepareCommand(command);
      setPrepareSavedCommand(command);
    }).catch((value) => {
      if (prepareRequest.current !== request) return;
      setPrepareError(formatFailure(value, t('sessions.worktreePrepareFailed'), t('sessions.failureHint')));
    });
    void native.worktreeCopyFiles(directory).then((paths) => {
      if (prepareRequest.current !== request) return;
      const list = Array.isArray(paths) ? paths : [];
      setWorktreeCopyFilesTarget(directory);
      setWorktreeCopyFiles(list);
      setWorktreeCopyFilesSaved(list);
    }).catch(() => {});
  }

  async function savePrepare(directory: string) {
    if (prepareSaving) return;
    setPrepareSaving(true);
    setPrepareError('');
    setPrepareJustSaved(false);
    try {
      const saved = await native.saveWorktreePrepare(directory, prepareCommand);
      setPrepareTarget(directory);
      setPrepareCommand(saved.command);
      setPrepareSavedCommand(saved.command);
      setPrepareJustSaved(true);
    } catch (value) {
      setPrepareError(formatFailure(value, t('sessions.worktreePrepareFailed'), t('sessions.failureHint')));
    } finally { setPrepareSaving(false); }
  }


  function dialogPrepareDirectory(): string | null {
    if (activeRemoteTarget) return null;
    if (workspaceValue.startsWith('project:')) return availableProjects.find((item) => 'project:' + item.id === workspaceValue)?.path ?? null;
    if (workspaceValue.startsWith('custom:')) return workspaceValue.slice('custom:'.length) || null;
    return null;
  }

  /** The repository a session's setup command belongs to: its project, else its folder. */
  function setupDirectoryOf(session: WorkbenchSession): string | null {
    if (session.projectId?.startsWith('remote:')) return null;
    const project = session.projectId ? availableProjects.find((item) => item.id === session.projectId) : null;
    return project?.path ?? (session.directory || null);
  }

  /** A running local session keeps a checkout in use; cleanup names it instead of failing. */
  function worktreeUser(row: WorktreeLedgerEntry): WorkbenchSession | undefined {
    return [...sessions, ...conversationRows].find((session) => session.running
      && !session.projectId?.startsWith('remote:')
      && !!session.directory
      && withinDirectory(row.worktreePath, session.directory));
  }

  /** One dialog to manage worktrees: remove the ones Cliora created, and edit the
   *  repository's setup command. The start preference lives in Settings and the
   *  new-session dialog chooses per launch, so it is not repeated here. */
  function worktreeSetupDialog() {
    const directory = worktreeSetup?.directory ?? null;
    const command = directory && prepareTarget && sameDirectory(prepareTarget, directory) ? prepareCommand : '';
    const prepareLoading = !!directory && prepareSavedCommand === null && !prepareError;
    const prepareDirty = prepareSavedCommand !== null && command.trim() !== prepareSavedCommand.trim();
    const repository = directory ? availableProjects.find((item) => item.path && sameDirectory(item.path, directory))?.name ?? null : null;
    const prepareStatus = prepareSaving ? t('sessions.worktreePrepareSaving') : prepareJustSaved && !prepareDirty ? t('sessions.worktreePrepareSaved') : '';
    // The dialog opens on the current project's worktrees: the repository is the main checkout of
    // the worktree the session runs in, else the session's own folder. "All projects" stays one
    // click away, grouped by repository.
    const repositoryRoot = directory ? ledger.find((row) => withinDirectory(row.worktreePath, directory))?.mainCheckout ?? directory : null;
    const inRepository = (row: WorktreeLedgerEntry) => !!repositoryRoot && (sameDirectory(row.mainCheckout, repositoryRoot) || withinDirectory(row.mainCheckout, repositoryRoot) || withinDirectory(repositoryRoot, row.mainCheckout));
    const repositoryRows = repositoryRoot ? ledger.filter(inRepository) : ledger;
    const scope = repositoryRoot ? ledgerScope : 'all';
    const scopedRows = scope === 'repo' ? repositoryRows : ledger;
    const query = ledgerQuery.trim();
    const matchedRows = query ? scopedRows.filter((row) => matchesQuery(query, row.branch, row.worktreePath, folderName(row.mainCheckout))) : scopedRows;
    const shownRows = matchedRows.slice(0, ledgerLimit);
    // "All projects" groups rows by repository, in first-seen order.
    const groups = new Map<string, WorktreeLedgerEntry[]>();
    for (const row of shownRows) {
      const key = scope === 'all' ? displayPath(row.mainCheckout) : '';
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    const showFilter = scopedRows.length >= LEDGER_FILTER_MIN || !!ledgerQuery;
    const missingRows = matchedRows.filter(row => row.missing && !worktreeUser(row));
    const projectName = repositoryRoot ? availableProjects.find((item) => item.path && sameDirectory(item.path, repositoryRoot))?.name ?? folderName(repositoryRoot) : '';
    return <GuideDialog open={!!worktreeSetup} title={t('sessions.worktreeSetupTitle')} hint={t('sessions.worktreeSetupHint')} closeDisabled={prepareSaving} onClose={() => setWorktreeSetup(null)}>
      <div className={styles.setupForm}>
        <section className={styles.setupSection} aria-labelledby="worktree-setup-cleanup">
          <header className={styles.setupHead}>
            <h3 id="worktree-setup-cleanup">{t('sessions.worktreeCleanup')}{scopedRows.length > 0 && <em>{scopedRows.length}</em>}</h3>
            {repositoryRoot && ledger.length > repositoryRows.length && <div className={styles.setupScope} role="radiogroup" aria-label={t('sessions.worktreeScopeLabel')}>
              {(['repo', 'all'] as const).map((value) => <button key={value} type="button" role="radio" aria-checked={scope === value} title={value === 'repo' ? displayPath(repositoryRoot) : undefined} onClick={() => { setLedgerScope(value); setLedgerLimit(LEDGER_PAGE); }}>
                <span>{value === 'repo' ? projectName || t('sessions.worktreeScopeRepo') : t('sessions.worktreeScopeAll')}</span><em>{value === 'repo' ? repositoryRows.length : ledger.length}</em>
              </button>)}
            </div>}
            <p>{t('sessions.worktreeCleanupDesc')}</p>
            {missingRows.length > 1 && <Button size="sm" variant="ghost" className={styles.setupForgetAll} disabled={!!cleanupError || cleanup.busy} icon={<Icon name="trash" size={13} />} onClick={() => cleanup.confirmMissing(missingRows)}>{t('sessions.worktreeForgetMissing', { count: missingRows.length })}</Button>}
          </header>
          {cleanupError && <div className={styles.setupError} role="alert"><Icon name="alert" size={14} /><span>{cleanupError}</span><Button size="sm" onClick={refreshLedger}>{t('settings.worktrees.retryRead')}</Button></div>}
          {showFilter && <div className={styles.setupFilter} data-field-frame="">
            <Icon name="search" size={14} />
            <input type="search" value={ledgerQuery} placeholder={t('sessions.worktreeFilterPlaceholder')} aria-label={t('sessions.worktreeFilterLabel')} spellCheck={false} autoComplete="off" onChange={(event) => { setLedgerQuery(event.target.value); setLedgerLimit(LEDGER_PAGE); }} onKeyDown={(event) => { if (event.key === 'Escape' && ledgerQuery) { event.preventDefault(); event.stopPropagation(); setLedgerQuery(''); } }} />
            {query && <span className={styles.setupFilterCount}>{matchedRows.length}</span>}
          </div>}
          {shownRows.length ? <ul className={styles.setupList}>
            {[...groups.entries()].map(([repository, rows]) => <Fragment key={repository || 'repo'}>
              {repository && <li className={styles.setupGroup} role="presentation" title={repository}><Icon name="folder" size={12} /><strong>{folderName(repository)}</strong><code>{shortPath(repository)}</code><em>{rows.length}</em></li>}
              {rows.map((row) => {
              const user = worktreeUser(row);
              const missing = !!row.missing;
              return <li key={row.worktreePath} className={styles.setupRow} data-in-use={user ? '' : undefined} data-missing={missing || undefined}>
                <span className={styles.setupRowGlyph} aria-hidden="true"><Icon name="gitWorktree" size={14} /></span>
                <span className={styles.cleanupCopy}>
                  <span className={styles.cleanupTitle} title={row.branch}>{row.branch}</span>
                  <small><span className={styles.cleanupPath} title={displayPath(row.worktreePath)}>{shortPath(displayPath(row.worktreePath))}</span>{missing && <span className={styles.cleanupMissing} title={t('sessions.worktreeMissingHint')}>{t('sessions.worktreeMissing')}</span>}{user && <span className={styles.cleanupInUse}>{t('sessions.worktreeInUse', { tool: toolName(user) })}</span>}</small>
                </span>
                {/* A running session blocks cleanup; the way out is that session, one click away. */}
                {user && scopedSessions.some((item) => item.id === user.id) && <Button size="sm" variant="ghost" className={styles.setupJump} title={t('sessions.worktreeGoToSessionHint', { tool: toolName(user) })} icon={<Icon name="arrowUpRight" size={13} />} onClick={() => { setWorktreeSetup(null); showSession(user.id); requestAnimationFrame(() => { if (selectedIdRef.current === user.id) focusSession(user.id); }); }}>{t('sessions.worktreeGoToSession')}</Button>}
                {!missing && user && (
                  <>
                    <Button size="sm" variant="ghost" icon={<Icon name="gitCompare" size={13} />} onClick={() => { setWorktreeSetup(null); selectSession(user.id, false); void startStageReview(user); }}>
                      {t('sessions.worktreeSetupOpenTwiglane')}
                    </Button>
                    <Button size="sm" variant="ghost" data-worktree-end-clean={row.worktreePath} disabled={!!cleanupError || cleanup.busy} icon={<Icon name="trash" size={13} />} onClick={() => { setWorktreeSetup(null); void openWorktreeCloseFlow({ session: user, worktreePath: row.worktreePath, branch: row.branch, cleanupOnly: false }); }}>
                      {t('sessions.worktreeSetupEndAndClean')}
                    </Button>
                  </>
                )}
                {!user && <Button size="sm" variant="ghost" className={styles.setupRemove} aria-label={t('sessions.worktreeCleanupAction', { branch: row.branch })} title={missing ? t('sessions.worktreeMissingHint') : undefined} disabled={!!cleanupError || cleanup.busy} icon={<Icon name={missing ? 'close' : 'trash'} size={13} />} onClick={() => void cleanup.inspect(row)}>{missing ? t('sessions.worktreeForgetButton') : t('sessions.worktreeCleanupButton')}</Button>}
              </li>;
            })}
            </Fragment>)}
            {matchedRows.length > shownRows.length && <li className={styles.setupMore} role="presentation"><Button size="sm" variant="ghost" onClick={() => setLedgerLimit((value) => value + LEDGER_PAGE)}>{t('sessions.worktreeShowMore', { count: Math.min(LEDGER_PAGE, matchedRows.length - shownRows.length) })}</Button><span>{shownRows.length} / {matchedRows.length}</span></li>}
          </ul> : !cleanupError && <p className={styles.setupEmpty}><Icon name={query ? 'search' : 'gitWorktree'} size={14} /><span>{query ? t('sessions.worktreeFilterEmpty', { query }) : scope === 'repo' && ledger.length ? t('sessions.worktreeCleanupEmptyRepo') : t('sessions.worktreeCleanupEmpty')}</span></p>}
        </section>
        <section className={styles.setupSection} aria-labelledby="worktree-setup-prepare">
          <header className={styles.setupHead}>
            <h3 id="worktree-setup-prepare">{t('sessions.worktreePrepare')}</h3>
            {directory && <span className={styles.setupRepo} title={displayPath(directory)}><Icon name="folder" size={12} />{repository ? <strong>{repository}</strong> : <code>{shortPath(displayPath(directory))}</code>}</span>}
            <p>{t('sessions.worktreePrepareHint')}</p>
          </header>
          {directory ? <>
            {prepareError && <div className={styles.setupError} role="alert"><Icon name="alert" size={14} /><span>{prepareError}</span>{prepareSavedCommand === null && <Button size="sm" onClick={() => openLocalPrepare(directory)}>{t('settings.worktrees.retryRead')}</Button>}</div>}
            <div className={styles.setupCommand}>
              <span className={styles.setupPrompt} aria-hidden="true">$</span>
              <textarea rows={2} value={command} placeholder={prepareLoading ? t('sessions.worktreePrepareLoading') : t('sessions.worktreePreparePlaceholder')} aria-label={t('sessions.worktreePrepare')} spellCheck={false} autoComplete="off" disabled={prepareSavedCommand === null || prepareSaving}
                onChange={(event) => { setPrepareTarget(directory); setPrepareCommand(event.target.value); setPrepareJustSaved(false); setPrepareError(''); }} />
              <Button size="sm" variant={prepareDirty ? 'primary' : 'secondary'} data-dialog-save disabled={prepareSaving || prepareLoading || !prepareDirty} onClick={() => void savePrepare(directory)}>{t('sessions.worktreePrepareSave')}</Button>
            </div>
            <p className={styles.setupStatus} role="status" data-tone={prepareJustSaved && !prepareDirty ? 'success' : undefined}>{prepareJustSaved && !prepareDirty && !prepareSaving && <Icon name="check" size={12} />}{prepareStatus}</p>
          </> : <p className={styles.setupEmpty}><Icon name="info" size={14} /><span>{t('sessions.worktreePrepareNeedsRepo')}</span></p>}
        </section>
      </div>
    </GuideDialog>;
  }

  const availableProjects = useMemo(() => projects.filter((item) => item.available && item.path), [projects]);
  const availableRemoteProjects = useMemo(() => !launcherOpen || activeTargetId === 'local' ? [] : remoteProjects.filter((item) => item.path && item.targetId === activeTargetId).sort((a, b) => b.updatedAt - a.updatedAt), [launcherOpen, activeTargetId, remoteProjects]);
  const activeRemoteTarget = remoteSshEnabled && activeTargetId !== 'local' ? remoteTargets.find((target) => target.id === activeTargetId) ?? null : null;
  const customLaunch = activeTargetId === 'local' && customAgentRows.some(agent => agent.toolId === effectiveLaunchToolId);
  const attachmentTarget: AttachmentTarget = endpointId ? 'endpoint' : customLaunch ? 'custom' : dialogInteraction === 'acp' ? 'chat' : 'terminal';
  const hostIdentity = useRemoteIdentity(activeTargetId);
  const quickProjectDirectories = useMemo<QuickProjectDirectory[]>(() => {
    if (activeRemoteTarget) {
      return availableRemoteProjects.map((project) => ({
        id: `remote:${project.id}`,
        name: project.name,
        path: project.path,
        group: activeRemoteTarget.name,
      }));
    }
    return availableProjects.flatMap((project) => (project.path ? [{
      id: `project:${project.id}`,
      name: project.name,
      path: project.path,
    }] : []));
  }, [activeRemoteTarget, availableRemoteProjects, availableProjects]);
  const remoteHomePath = activeRemoteTarget ? remoteStartPath(activeRemoteTarget) : '';
  const goneRemoteIds = activeRemoteTarget && goneRemote?.targetId === activeRemoteTarget.id ? goneRemote.ids : null;
  // A folder a session still names stays listed; only the rest are offered for removal.
  const goneRemovable = goneRemoteIds ? [...goneRemoteIds].filter((id) => !sessions.some((session) => session.projectId === `remote:${id}`)) : [];
  // Saved folders are history, not proof: a host can be re-pointed or a folder deleted. Ask the host once per opening.
  const savedRemoteKey = availableRemoteProjects.map((item) => `${item.id}=${item.path}`).join('|');
  useEffect(() => {
    if (!nativeAvailable || !launcherOpen || !activeRemoteTarget || !availableRemoteProjects.length) return;
    let alive = true;
    const targetId = activeRemoteTarget.id;
    void missingRemoteProjects(targetId, availableRemoteProjects).then((ids) => { if (alive) setGoneRemote({ targetId, ids }); }).catch(() => {});
    return () => { alive = false; };
  }, [launcherOpen, activeRemoteTarget?.id, savedRemoteKey]);
  // The dialog reads its base from the directory it will really use; the home
  // entry has none, so a worktree cannot be chosen there.
  const dialogDirectory = launcherOpen ? dialogPrepareDirectory() : null;
  const attachmentScope = JSON.stringify([hostIdentity, workspaceValue, dialogDirectory]);
  // The branch a creation would allocate follows the task text, so the first line
  // of the prompt is part of the preview request.
  const dialogTaskLine = useMemo(() => firstTaskLine(initialPrompt), [initialPrompt]);
  // The confirmed base, its short commit and the proposed branch are visible before
  // anything is written. Initial selection reads immediately; typing re-reads after
  // a short pause while keeping the previous preview on screen.
  useEffect(() => {
    if (!nativeAvailable || !launcherOpen || dialogPlace !== 'worktree' || !dialogDirectory) {
      basePreviewContext.current = '';
      skipPreviewContext.current = null;
      setBasePreview(null);
      setBaseDefaultRef(null);
      setBaseBusy(false);
      return;
    }
    const contextKey = `${dialogDirectory}\n${JSON.stringify(baseChoice ?? null)}`;
    if (skipPreviewContext.current === contextKey) {
      skipPreviewContext.current = null;
      basePreviewContext.current = contextKey;
      return;
    }
    const request = ++baseRequest.current;
    let cancelled = false;
    setBaseBusy(true);
    setBaseError('');
    const immediate = basePreviewContext.current !== contextKey;
    basePreviewContext.current = contextKey;
    const runPreview = () => {
      if (cancelled) return;
      void native.worktreeBasePreview(dialogDirectory, baseChoice, dialogTaskLine).then((value) => {
        if (cancelled || baseRequest.current !== request) return;
        const preview = value && typeof value === 'object' ? value : null;
        setBasePreview(preview);
        if (!baseChoice && preview?.kind === 'default') {
          setBaseDefaultRef(preview.available && preview.reference ? preview.reference : null);
        }
        setBaseBusy(false);
      }).catch((error) => {
        if (cancelled || baseRequest.current !== request) return;
        setBasePreview(null);
        setBaseBusy(false);
        setBaseError(formatFailure(error, t('sessions.worktreeBaseFailed'), t('sessions.failureHint')));
      });
    };
    if (immediate) {
      runPreview();
      return () => { cancelled = true; };
    }
    const timer = window.setTimeout(runPreview, 240);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [nativeAvailable, launcherOpen, dialogPlace, dialogDirectory, baseChoice, dialogTaskLine]);
  // The repository's setup command is shown and edited in the worktree panel itself,
  // so nothing has to be configured elsewhere before the first creation.
  useEffect(() => {
    if (!nativeAvailable || !launcherOpen || dialogPlace !== 'worktree' || !dialogDirectory) return;
    if (prepareTarget && sameDirectory(prepareTarget, dialogDirectory) && (prepareSavedCommand !== null || !!prepareError)) return;
    openLocalPrepare(dialogDirectory);
  }, [nativeAvailable, launcherOpen, dialogPlace, dialogDirectory]);

  function chooseDialogPlace(place: 'direct' | 'worktree') {
    dialogPlaceTouched.current = true;
    setDialogPlace(place);
    setBaseError('');
    setBaseStale(false);
    setDialogError('');
  }

  function resolveNextBaseChoice(reference: string): { changed: boolean; next: WorktreeBase | null } {
    const trimmed = reference.trim();
    const current = baseChoice?.kind === 'reference' ? baseChoice.reference : '';
    const defaultRef = baseDefaultRef ?? (basePreview?.kind === 'default' && basePreview.available ? basePreview.reference ?? '' : '');
    if (!trimmed) {
      return { changed: baseChoice !== null, next: null };
    }
    if (defaultRef && trimmed === defaultRef) {
      return { changed: baseChoice !== null, next: null };
    }
    if (trimmed === current) {
      return { changed: false, next: baseChoice };
    }
    return { changed: true, next: { kind: 'reference', reference: trimmed } };
  }

  /** Refresh only the selected remote base. A failure keeps the cached preview on
   *  screen so the user can retry or deliberately continue with it. */
  async function updateBase() {
    if (!dialogDirectory || baseBusy) return;
    const effectiveBase = baseChoice;
    const request = ++baseRequest.current;
    setBaseBusy(true);
    setBaseError('');
    try {
      const value = await native.worktreeBaseUpdate(dialogDirectory, effectiveBase);
      if (baseRequest.current !== request) return;
      // Only the base is refreshed: the branch proposal and candidates stay
      // intact so an update never blanks the dialog.
      setBasePreview((previous) => (value && typeof value === 'object'
        ? {
          ...value,
          proposedBranch: value.proposedBranch ?? previous?.proposedBranch ?? null,
          candidates: value.candidates?.length ? value.candidates : previous?.candidates ?? [],
          branches: value.branches?.length ? value.branches : previous?.branches ?? [],
        }
        : null));
      if (!effectiveBase && value?.kind === 'default') {
        setBaseDefaultRef(value.available && value.reference ? value.reference : null);
      }
      setBaseStale(false);
    } catch (error) {
      if (baseRequest.current !== request) return;
      setBaseError(formatFailure(error, t('sessions.worktreeBaseUpdateFailed'), t('sessions.failureHint')));
    } finally {
      if (baseRequest.current === request) setBaseBusy(false);
    }
  }

  function selectBaseCandidate(candidate: string) {
    const trimmed = candidate.trim();
    const resolved = resolveNextBaseChoice(trimmed);
    setBaseError('');
    setBaseStale(false);
    if (resolved.changed) setBaseChoice(resolved.next);
  }

  useEffect(() => {
    // An empty list means "not loaded yet" until either this screen or the shell has hosts.
    // Resetting earlier snaps a selected SSH host back to this computer while the sidebar stays put.
    if (activeTargetId === 'local') return;
    if (loadedRemoteTargets === null && syncedRemoteTargets.length === 0) return;
    if (remoteTargets.some((target) => target.enabled && target.id === activeTargetId)) return;
    setActiveTargetId('local');
    onRemoteTargetChange?.('local');
  }, [activeTargetId, loadedRemoteTargets, remoteTargets, syncedRemoteTargets]);

  useEffect(() => {
    if (!active) return;
    const onInboxKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat) return;
      const mod = MAC ? event.metaKey : event.ctrlKey;
      if (mod && event.shiftKey && !event.altKey && event.key.toLowerCase() === 'i') {
        event.preventDefault();
        setInboxOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onInboxKeyDown);
    return () => window.removeEventListener('keydown', onInboxKeyDown);
  }, [active]);

  // Keep latest external callback/theme refs so memoized palette registration never loops on
  // unstable caller function references.
  const onThemeChangeRef = useRef(onThemeChange);
  onThemeChangeRef.current = onThemeChange;
  const onRemoteTargetChangeRef = useRef(onRemoteTargetChange);
  onRemoteTargetChangeRef.current = onRemoteTargetChange;
  const onRegisterPaletteCommandsRef = useRef(onRegisterPaletteCommands);
  onRegisterPaletteCommandsRef.current = onRegisterPaletteCommands;
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const hasThemeChange = Boolean(onThemeChange);
  const hasRegisterPaletteCommands = Boolean(onRegisterPaletteCommands);

  // R2: Register workbench-specific sessions, actions, and projects into App.tsx's single
  // unified CommandPalette when the workbench is active and the palette opens.
  const workbenchCommandItems = useMemo<CommandItem[]>(() => {
    if (!active || !paletteOpen) return EMPTY_COMMAND_ITEMS;
    const items: CommandItem[] = [];
    const targetNameById = new Map<string, string>();
    for (const target of [...syncedRemoteTargets, ...remoteTargets]) {
      targetNameById.set(target.id, target.name || target.host);
    }

    // 1. All active & archived sessions across Local & SSH hosts
    const seenSessionIds = new Set<string>();
    const allSessionRows = [...sessions, ...conversationRows];
    for (const row of allSessionRows) {
      if (seenSessionIds.has(row.id)) continue;
      seenSessionIds.add(row.id);
      const isRemote = Boolean(row.projectId?.startsWith('remote:'));
      const rp = isRemote ? remoteProjects.find((p) => `remote:${p.id}` === row.projectId) : undefined;
      const hostTargetId = rp?.targetId ?? (isRemote ? row.projectId?.slice('remote:'.length).split(':')[0] : 'local');
      const hostLabel = isRemote
        ? (targetNameById.get(hostTargetId ?? '') ?? 'SSH')
        : t('sessions.wbPaletteHostLocal');
      const archived = isSessionArchived(row, archivedIds);
      const titleText = stableTitle(taskTitle(row));
      const tone = sessionTone(row);
      const state = tone === 'idle' ? undefined : taskLabelOf(row);
      const branch = gitContexts.get(row.id)?.branch;
      const project = rp?.name || projectForSessionDirectory(row, projects)?.name;
      const place = shortPath(displayPath(row.directory));
      const subtitle = [
        titleText === toolName(row) ? null : toolName(row),
        place || project,
        branch,
        archived && state ? t('sessions.archived') : null,
      ].filter(Boolean).join(' · ');
      items.push({
        id: `session:${row.id}`,
        group: t('sessions.wbPaletteGroupSessions'),
        category: 'sessions',
        label: titleText,
        subtitle,
        keywords: `${row.directory} ${row.toolId} ${project ?? ''} ${hostLabel} ${archived ? 'archived 归档' : 'active'}`,
        hostLabel,
        isRemote,
        badge: state ?? (archived ? t('sessions.archived') : undefined),
        badgeTone: tone === 'error' ? 'danger' : tone === 'bell' || tone === 'warning' ? 'warning' : tone === 'live' ? 'success' : 'neutral',
        toolId: row.toolId !== 'endpoint' ? row.toolId : undefined,
        icon: row.toolId === 'endpoint' ? 'globe' : undefined,
        contextBoost: row.id === selectedId ? 14 : archived ? 0 : 10,
        run: () => {
          if (archived) setArchivedCollapsed(false);
          if (isRemote && hostTargetId && hostTargetId !== activeTargetId) {
            onRemoteTargetChangeRef.current?.(hostTargetId);
          } else if (!isRemote && activeTargetId !== 'local') {
            onRemoteTargetChangeRef.current?.('local');
          }
          selectSession(row.id, false);
        },
      });
    }

    // 2. High-frequency workbench actions
    // Behind another view the selected session takes no commands, as it takes no shortcuts.
    const currentId = sessionsShown ? selectedIdRef.current : null;
    const currentIsAcp = Boolean(currentId && acpStore.has(currentId));
    const currentAcpSnap = currentId && currentIsAcp ? acpStore.get(currentId)?.snapshot ?? null : null;
    const currentAcpLive = Boolean(currentAcpSnap && acpIsLive(currentAcpSnap));
    const currentRow = allSessionRows.find((r) => r.id === currentId) ?? null;
    const actionGroup = t('sessions.wbPaletteGroupActions');

    items.push({
      id: 'action:new-thread',
      group: actionGroup,
      category: 'actions',
      label: t('sessions.wbPaletteActionNewThread'),
      keywords: 'new thread launcher 新建 对话 启动',
      icon: 'plus',
      shortcut: `${altLabel}+N`,
      contextBoost: 14,
      run: () => openNewSessionDialog(),
    });
    items.push({
      id: 'action:compare',
      group: actionGroup,
      category: 'actions',
      label: t('sessions.wbPaletteActionCompare'),
      keywords: 'compare multi agent worktree parallel 对比 多模型 并行',
      icon: 'migration',
      contextBoost: 12,
      run: () => {
        if (!launcherOpen) {
          openNewSessionDialog({ place: 'worktree', compare: true });
        } else {
          dialogPrefillDraftOnly.current = false;
          setEndpointId('');
          setCompareMode(true);
          if (dialogPlace !== 'worktree') chooseDialogPlace('worktree');
        }
      },
    });
    if (currentId && currentIsAcp) {
      items.push({
        id: 'action:compact',
        group: actionGroup,
        category: 'actions',
        label: t('sessions.wbPaletteActionCompact'),
        keywords: 'compact context 压缩 上下文',
        icon: 'archive',
        contextBoost: 10,
        run: () => { void acpHandles.current.get(currentId)?.compactContext(); },
      });
      items.push({
        id: 'action:toggle-inspector',
        group: actionGroup,
        category: 'actions',
        label: t('sessions.wbPaletteActionToggleInspector'),
        keywords: 'inspector diff files changes steps 检视 变更 文件 步骤',
        icon: 'columns',
        shortcut: `${modLabel}⇧E`,
        contextBoost: 10,
        run: () => toggleInspectorFor(currentId),
      });
      items.push({
        id: 'action:open-steps',
        group: actionGroup,
        category: 'actions',
        label: t('sessions.acpInspectorStepsTab'),
        keywords: 'steps tools subagent details 步骤 子代理 详情',
        icon: 'sliders',
        contextBoost: 9,
        run: () => acpHandles.current.get(currentId)?.openSteps(),
      });
      items.push({
        id: 'action:toggle-follow',
        group: actionGroup,
        category: 'actions',
        label: t('sessions.wbPaletteActionToggleFollow'),
        keywords: 'follow mode track 跟随 实时',
        icon: 'eye',
        contextBoost: 9,
        run: () => acpHandles.current.get(currentId)?.toggleFollowMode(),
      });
      if (currentAcpLive) {
        if (currentAcpSnap && !currentAcpSnap.permissionProfileLocked) {
          const activeProfile = currentAcpSnap.permissionProfile ?? (currentAcpSnap.autoApprove ? 'auto_yolo' : 'manual');
          items.push({
            id: 'action:permission-manual',
            group: actionGroup,
            category: 'actions',
            label: t('sessions.wbPaletteActionPermissionManual'),
            keywords: 'permission profile manual safe 权限 手动 审批',
            icon: 'shield',
            badge: activeProfile === 'manual' ? t('sessions.acpPermissionProfileActiveBadge') : undefined,
            badgeTone: activeProfile === 'manual' ? 'accent' : 'neutral',
            contextBoost: 6,
            run: () => { void acp.setPermissionProfile(currentId, 'manual').catch(() => {}); },
          });
          items.push({
            id: 'action:permission-workspace-safe',
            group: actionGroup,
            category: 'actions',
            label: t('sessions.wbPaletteActionPermissionWorkspaceSafe'),
            keywords: 'permission profile workspace safe 权限 工作区安全',
            icon: 'shield',
            badge: activeProfile === 'workspace_safe' ? t('sessions.acpPermissionProfileActiveBadge') : undefined,
            badgeTone: activeProfile === 'workspace_safe' ? 'accent' : 'neutral',
            contextBoost: 6,
            run: () => { void acp.setPermissionProfile(currentId, 'workspace_safe').catch(() => {}); },
          });
          if (currentAcpSnap.autoApproveToggle) {
            items.push({
              id: 'action:permission-auto-yolo',
              group: actionGroup,
              category: 'actions',
              label: t('sessions.wbPaletteActionPermissionAutoYolo'),
              keywords: 'permission profile auto yolo 权限 自动放行',
              icon: 'shieldOff',
              badge: activeProfile === 'auto_yolo' ? t('sessions.acpPermissionProfileActiveBadge') : undefined,
              badgeTone: activeProfile === 'auto_yolo' ? 'accent' : 'neutral',
              contextBoost: 5,
              run: () => { void acp.setPermissionProfile(currentId, 'auto_yolo').catch(() => {}); },
            });
          }
        }
        items.push({
          id: 'action:acp-btw',
          group: actionGroup,
          category: 'actions',
          label: t('sessions.btwMenuItem'),
          keywords: 'btw side question ask 旁路 提问 只读',
          icon: 'sparkle',
          contextBoost: 6,
          run: () => acpHandles.current.get(currentId)?.openSideQuestion?.(),
        });
      }
    }
    if (currentRow && !currentRow.projectId?.startsWith('remote:')) {
      items.push({
        id: 'action:companion-terminal',
        group: actionGroup,
        category: 'actions',
        label: t('sessions.wbPaletteActionCompanionTerminal'),
        keywords: 'terminal shell 伴随 终端',
        icon: 'terminal',
        shortcut: 'Ctrl+`',
        contextBoost: 8,
        run: () => setCompanionOpen((v) => !v),
      });
    }
    if (currentRow) {
      const currentPinned = pinnedIds.has(currentRow.id);
      const currentStarred = isSessionStarred(currentRow);
      const currentArchived = isSessionArchived(currentRow, archivedIds);
      const currentRemote = !!currentRow.projectId?.startsWith('remote:');
      items.push({
        id: 'action:pin-session',
        group: actionGroup,
        category: 'actions',
        label: currentPinned ? t('sessions.unpinSession') : t('sessions.pinSession'),
        keywords: 'pin unpin 置顶',
        icon: 'pin',
        contextBoost: 5,
        searchOnly: true,
        run: () => togglePinSession(currentRow.id),
      });
      items.push({
        id: 'action:star-session',
        group: actionGroup,
        category: 'actions',
        label: currentStarred ? t('sessions.unstarSession') : t('sessions.starSession'),
        keywords: 'star favorite 收藏 星标',
        icon: 'star',
        contextBoost: 5,
        searchOnly: true,
        run: () => toggleStarSession(currentRow),
      });
      items.push({
        id: 'action:rename-session',
        group: actionGroup,
        category: 'actions',
        label: t('sessions.renameSession'),
        keywords: 'rename 重命名',
        icon: 'pencil',
        contextBoost: 5,
        searchOnly: true,
        run: () => startRenameSession(currentRow.id),
      });
      items.push({
        id: 'action:archive-session',
        group: actionGroup,
        category: 'actions',
        label: currentArchived ? t('sessions.unarchiveSession') : t('sessions.archiveSession'),
        keywords: 'archive restore 归档 恢复',
        icon: 'archive',
        contextBoost: 5,
        searchOnly: true,
        run: () => toggleArchiveSession(currentRow),
      });
      if (!currentRemote) {
        items.push({
          id: 'action:worktree-setup',
          group: actionGroup,
          category: 'actions',
          label: t('sessions.worktreeSetupOpen'),
          keywords: 'worktree git 工作树 管理',
          icon: 'gitWorktree',
          contextBoost: 6,
          searchOnly: true,
          run: () => openWorktreeSetup(setupDirectoryOf(currentRow)),
        });
      }
      if (currentRow.directory) {
        items.push({
          id: 'action:twiglane-review',
          group: actionGroup,
          category: 'actions',
          label: t('sessions.taskChanges'),
          keywords: 'twiglane diff review changes 审阅 改动',
          icon: 'gitCompare',
          contextBoost: 6,
          searchOnly: true,
          run: () => { void startStageReview(currentRow); },
        });
      }
    }
    items.push({
      id: 'action:task-handoff',
      group: actionGroup,
      category: 'actions',
      label: t('sessions.handoffToNewSession'),
      keywords: 'handoff transfer context summary 交接 上下文 摘要',
      icon: 'arrowRight',
      contextBoost: 8,
      run: () => setHandoffSourceId(currentIsAcp && currentId ? currentId : null),
    });
    if (currentRow && terminalTools.length > 0) {
      items.push({
        id: 'action:quick-handoff',
        group: actionGroup,
        category: 'actions',
        label: t('sessions.quickHandoffAction'),
        keywords: 'review handoff cli another 审查 续做 接力',
        icon: 'migration',
        contextBoost: 7,
        run: () => { void openQuickHandoff(currentRow); },
      });
    }
    if (agentTeamsEnabled && terminalTools.length > 0) {
      items.push({
        id: 'action:team-create',
        group: actionGroup,
        category: 'actions',
        label: t('sessions.teamCreateTitle'),
        keywords: 'agent team orchestrate 团队 编排 协作',
        icon: 'user',
        contextBoost: 6,
        run: () => openTeamForm(),
      });
    }
    if (teams.length > 0) {
      items.push({
        id: 'action:team-workspace',
        group: actionGroup,
        category: 'actions',
        label: t('sessions.teamMissionTitle'),
        keywords: 'team workspace tasks 团队 总览 任务',
        icon: 'sliders',
        badge: String(teams.filter(isTeamActive).length || teams.length),
        contextBoost: 8,
        run: () => openTeam(),
      });
    }
    items.push({
      id: 'action:inbox',
      group: actionGroup,
      category: 'actions',
      label: t('sessions.wbPaletteActionOpenInbox'),
      keywords: 'inbox todo notifications 待办 收件箱',
      icon: 'bell',
      shortcut: `${modLabel}⇧I`,
      contextBoost: 8,
      run: () => setInboxOpen((v) => !v),
    });
    if (currentId) {
      items.push({
        id: 'action:split',
        group: actionGroup,
        category: 'actions',
        label: t('sessions.wbPaletteActionToggleSplit'),
        keywords: 'split pane layout 分屏 布局',
        icon: 'splitPlus',
        shortcut: `${modLabel}⇧D`,
        contextBoost: 7,
        run: () => toggleSplit(),
      });
      for (const topology of ALL_GRID_TOPOLOGIES) {
        items.push({
          id: `action:grid-${topology}`,
          group: actionGroup,
          category: 'actions',
          label: `${t('sessions.gridLayoutTitle')} · ${t(TOPOLOGY_LABEL_KEY[topology])}`,
          keywords: `grid layout split pane ${topology} 网格 分屏 布局 四列`,
          icon: 'grid',
          badge: gridLayout.topology === topology ? t('common.theme.current') : undefined,
          badgeTone: gridLayout.topology === topology ? 'accent' : 'neutral',
          contextBoost: 6,
          searchOnly: true,
          run: () => selectGridTopology(topology),
        });
      }
    }
    items.push({
      id: 'action:rail',
      group: actionGroup,
      category: 'actions',
      label: t('sessions.wbPaletteActionToggleRail'),
      keywords: 'sidebar rail 侧栏 折叠',
      icon: 'sidebarClose',
      shortcut: `${modLabel}⇧B`,
      contextBoost: 5,
      searchOnly: true,
      run: () => toggleRail(),
    });
    if (hasThemeChange) {
      items.push({
        id: 'action:theme',
        group: actionGroup,
        category: 'actions',
        label: t('sessions.wbPaletteActionToggleTheme'),
        keywords: 'theme dark light 主题 深色 浅色',
        icon: 'contrast',
        contextBoost: 6,
        searchOnly: true,
        run: () => {
          const currentTheme = themeRef.current;
          const resolvedDark = currentTheme === 'dark' || (currentTheme !== 'light' && document.documentElement.dataset.theme === 'dark');
          onThemeChangeRef.current?.(resolvedDark ? 'light' : 'dark');
        },
      });
    }

    // 3. Projects & Workspaces (Local + SSH) — launches directly in workbench
    const projectGroup = t('sessions.wbPaletteGroupProjects');
    for (const proj of projects) {
      items.push({
        id: `wb-project:${proj.id}`,
        group: projectGroup,
        category: 'pages',
        label: proj.name,
        subtitle: proj.path ? shortPath(displayPath(proj.path)) : undefined,
        keywords: `${proj.path ?? ''} local project workspace`,
        hostLabel: t('sessions.wbPaletteHostLocal'),
        icon: 'folder',
        contextBoost: 7,
        run: () => {
          if (activeTargetId !== 'local') onRemoteTargetChangeRef.current?.('local');
          openNewSessionDialog({ projectId: proj.id, ...(proj.path ? { directory: proj.path } : {}) });
        },
      });
    }
    for (const rproj of remoteProjects) {
      const hostLabel = targetNameById.get(rproj.targetId) ?? 'SSH';
      items.push({
        id: `wb-remote-project:${rproj.id}`,
        group: projectGroup,
        category: 'pages',
        label: rproj.name,
        subtitle: rproj.path,
        keywords: `${rproj.path} ${hostLabel} ssh remote project`,
        hostLabel,
        isRemote: true,
        icon: 'server',
        contextBoost: 7,
        run: () => {
          if (activeTargetId !== rproj.targetId) onRemoteTargetChangeRef.current?.(rproj.targetId);
          openNewSessionDialog({ remoteProjectId: rproj.id }, rproj.targetId);
        },
      });
    }

    return items;
  }, [
    active,
    paletteOpen,
    sessions,
    sessionNameById,
    semanticsById,
    commandById,
    activeOutputIds,
    attentionIds,
    unreadIds,
    reviewStates,
    conversationRows,
    projects,
    remoteProjects,
    remoteTargets,
    syncedRemoteTargets,
    archivedIds,
    pinnedIds,
    starredKeys,
    sessionMetaById,
    selectedId,
    launcherOpen,
    sessionsShown,
    agentTeamsEnabled,
    teams,
    lastTeamId,
    dialogPlace,
    gridLayout,
    enlargedId,
    activeTargetId,
    hasThemeChange,
    t,
  ]);

  useEffect(() => {
    if (!hasRegisterPaletteCommands) return;
    onRegisterPaletteCommandsRef.current?.(workbenchCommandItems);
  }, [hasRegisterPaletteCommands, workbenchCommandItems]);

  useEffect(() => () => {
    onRegisterPaletteCommandsRef.current?.(EMPTY_COMMAND_ITEMS);
  }, []);

  function switchWorkbenchSlot(slotIndex: number) {
    if (slotIndex < 0 || slotIndex > 8) return;
    const grid = effectiveGridRef.current;
    if (grid.multiPane && grid.visiblePanes.length > 1) {
      const targetId = grid.visiblePanes[slotIndex];
      if (targetId) selectSession(targetId, !acpStore.has(targetId));
      return;
    }
    const targetId = switchableSessionIdsRef.current[slotIndex];
    if (targetId) selectSession(targetId, !acpStore.has(targetId));
  }

  useEffect(() => {
    if (!active || launcherOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat) return;
      const mod = MAC ? event.metaKey : event.ctrlKey;
      // Shortcuts that act on the session in front have none behind a team or a comparison; the
      // ones that choose or start a session keep working and bring the sessions back.
      const currentId = sessionsShown ? selectedIdRef.current : null;
      // R3: Mod+1..9 focuses pane 1..9 in split mode or switches visible rail session 1..9 in single-pane mode.
      // On Win/Linux, never hijack Ctrl+1..9 while a terminal (xterm) holds focus.
      if (mod && !event.shiftKey && !event.altKey && (MAC ? !event.ctrlKey : !event.metaKey)) {
        const digit = /^[1-9]$/.test(event.key) ? event.key : /^Digit([1-9])$/.exec(event.code)?.[1];
        if (digit) {
          const targetEl = event.target instanceof HTMLElement ? event.target : null;
          const insideDialog = Boolean(targetEl?.closest('dialog[open]'));
          const insideWinLinuxTerm = !MAC && Boolean(targetEl?.closest('.xterm'));
          if (!insideDialog && !insideWinLinuxTerm && !isEditableTarget(targetEl)) {
            event.preventDefault();
            switchWorkbenchSlot(Number(digit) - 1);
            return;
          }
        }
      }
      if (mod && event.shiftKey && !event.altKey && event.key.toLowerCase() === 'f' && currentId) {
        event.preventDefault();
        openFind();
        return;
      }
      if (mod && event.shiftKey && !event.altKey && event.key.toLowerCase() === 'm' && currentId) {
        if (acpStore.has(currentId)) {
          event.preventDefault();
          setAppearanceOpen(false);
          setComposerOpen(false);
          acpHandles.current.get(currentId)?.focus();
          return;
        }
        if (selected?.running) {
          event.preventDefault();
          toggleComposer();
          return;
        }
      }
      if (mod && !event.shiftKey && !event.altKey && (event.key === '.' || event.code === 'Period') && currentId && acpStore.has(currentId)) {
        if (acpHandles.current.get(currentId)?.locatePendingOrAsk()) {
          event.preventDefault();
          return;
        }
      }
      if (mod && event.shiftKey && !event.altKey && (event.key.toLowerCase() === 'e' || event.code === 'KeyE') && currentId && acpStore.has(currentId)) {
        event.preventDefault();
        toggleInspectorFor(currentId);
        return;
      }
      if (mod && event.shiftKey && !event.altKey && event.key.toLowerCase() === 'd' && currentId) {
        event.preventDefault();
        toggleSplit();
        return;
      }
      if (mod && event.altKey && !event.shiftKey && sessionsShown && effectiveGridRef.current.multiPane) {
        const dirMap: Record<string, GridDirection> = {
          ArrowLeft: 'left',
          ArrowRight: 'right',
          ArrowUp: 'up',
          ArrowDown: 'down',
          '[': 'prev',
          ']': 'next',
        };
        const dir = dirMap[event.key];
        if (dir) {
          event.preventDefault();
          focusGridDirection(dir);
          return;
        }
      }
      // ADR-4: Ctrl+O (every platform) shows or hides the conversation's detailed process
      // while a conversation is on stage. A terminal keeps the key: a focused terminal
      // pane of a split, or any xterm, sends it to its CLI instead. An input method that
      // is composing keeps it too.
      if (isAcpDetailChord(event) && currentId && acpStore.has(currentId)) {
        const target = event.target instanceof Element ? event.target : null;
        const pane = target?.closest<HTMLElement>('[data-pane-session]');
        if (!target?.closest('.xterm') && (!pane || pane.dataset.acp === 'true')) {
          event.preventDefault();
          toggleAcpDetail(pane?.dataset.paneSession ?? currentId);
          return;
        }
      }
      if (mod && event.shiftKey && !event.altKey && event.key.toLowerCase() === 'b') {
        event.preventDefault();
        toggleRail();
        return;
      }
      if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && (event.key === '`' || event.code === 'Backquote')) {
        const cur = sessionsRef.current.find((item) => item.id === currentId);
        const snap = cur ? acpStore.get(cur.id)?.snapshot : null;
        const isLocal = !!cur && !cur.projectId?.startsWith('remote:') && snap?.transport?.target !== 'endpoint' && cur.toolId !== 'endpoint';
        if (isLocal && !launcherOpen) {
          event.preventDefault();
          setCompanionOpen((v) => !v);
          return;
        }
      }
      if (event.ctrlKey && !event.altKey && !event.metaKey && event.key === 'Tab' && switchableSessionIdsRef.current.length > 0) {
        event.preventDefault();
        stepSession(event.shiftKey ? -1 : 1);
        return;
      }
      // 字号 belongs to the conversation too, but a conversation has no xterm to read the
      // keys, so the same shortcuts run here (and only here) while one is on screen (R16).
      if (currentId && acpStore.has(currentId)) {
        const zoom = acpZoomAction(event, { mac: MAC });
        if (zoom) {
          event.preventDefault();
          const current = getTerminalPreferences().fontSize;
          updateFontSize(zoom === 'in' ? current + 1 : zoom === 'out' ? current - 1 : TERMINAL_FONT_SIZE_DEFAULT);
          return;
        }
      }
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
      // Option+N on macOS reports a dead key, so match the physical key as well.
      if ((event.key.toLowerCase() === 'n' || event.code === 'KeyN') && terminalTools.length > 0) {
        event.preventDefault();
        openNewSessionDialog();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [active, launcherOpen, sessionsShown, matchingSessionIds, terminalTools, selected?.running, focusMode, narrowFrame, gridLayout, enlargedId, splitRoom]);

  useEffect(() => {
    if (!active || !nativeAvailable) return;
    let alive = true;
    let stop: (() => void) | null = null;
    // The pane under the pointer receives the paths; in a split that need not be the focused one.
    const paneAt = (position: { x: number; y: number } | undefined): string | null => {
      if (!position || document.querySelector('dialog[open]')) return null;
      const scale = window.devicePixelRatio || 1;
      const x = position.x / scale;
      const y = position.y / scale;
      const panes = canvasRef.current?.querySelectorAll<HTMLElement>('[data-pane-session]:not([hidden])') ?? [];
      for (const pane of panes) {
        const rect = pane.getBoundingClientRect();
        if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) continue;
        const id = pane.dataset.paneSession ?? '';
        return sessionsRef.current.some((item) => item.id === id && item.running) ? id : null;
      }
      return null;
    };
    try {
      void getCurrentWebview().onDragDropEvent((event) => {
        if (!alive) return;
        const payload = event.payload;
        // A launcher overlays the canvas. A native drop must never reach a
        // conversation or terminal behind it, even if its pane is still mounted.
        if (launcherDrop.current) {
          setDropTarget(null);
          launcherDrop.current(payload);
          return;
        }
        if (payload.type === 'leave') { setDropTarget(null); return; }
        if (payload.type === 'enter' || payload.type === 'over') { setDropTarget(paneAt(payload.position)); return; }
        if (payload.type === 'drop') {
          setDropTarget(null);
          const id = paneAt(payload.position);
          if (!id) return;
          const handle = handles.current.get(id);
          const droppedPaths = (payload.paths ?? []).filter((path) => path.trim());
          // A conversation attaches dropped files to its next prompt instead of uploading them.
          const conversation = acpHandles.current.get(id);
          if (conversation && droppedPaths.length) { showSession(id); conversation.addPaths(droppedPaths); return; }
          if (!handle || !droppedPaths.length) return;
          showSession(id);
          const session = sessionsRef.current.find((item) => item.id === id);
          const projectId = session?.projectId?.startsWith('remote:') ? session.projectId : null;
          uploads.enqueueUpload(id, projectId, droppedPaths.map((path) => ({ name: uploadDisplayName(path), localPath: path })));
        }
      }).then((unlisten) => { if (alive) stop = unlisten; else unlisten(); }).catch(() => {});
    } catch { /* Browser previews have no native drag events. */ }
    return () => { alive = false; stop?.(); setDropTarget(null); };
  }, [active]);

  function restoreChoiceForWorkspace(value: string) {
    const choice = readProjectChoice(activeTargetId, value);
    if (!choice) return null;
    setLaunchToolId(choice.tool);
    if (!dialogPrefillDraftOnly.current) setInteractionChoice(choice.interaction);
    return choice.tool;
  }

  function pickLaunchTool(value: string) {
    if (value !== launchToolId) setDialogError('');
    setLaunchToolId(value);
    applyPreferredMode(launchSettings, dialogModeTarget(workspaceValue), value);
  }
  const businessRepositoryOptions = useMemo(() => buildBusinessRepositoryOptions(businessWorkspaces, {
    mainCheckout: t('workspaces.mainCheckout'),
    worktreeKind: t('workspaces.worktreeKind'),
  }), [businessWorkspaces, t]);
  const cliSelectOptions = useMemo<FilterSelectOption[]>(() => toolOptions(terminalTools), [terminalTools]);
  const renderWorkspaceOptionIcon = useCallback((kind: WorkspaceOptionIcon) => <Icon name={kind} size={14} />, []);
  const workspaceSelectOptions = useMemo<FilterSelectOption[]>(() => {
    if (!launcherOpen) return [];
    if (activeRemoteTarget) {
      return buildWorkspaceSelectOptions({
        remote: {
          targetName: activeRemoteTarget.name,
          remoteHomePath,
          availableRemoteProjects,
          goneRemoteIds,
          customRemotePath,
          homeLabel: t('sessions.workspaceHome'),
          goneNote: t('sessions.remoteFolderGone'),
          renderIcon: renderWorkspaceOptionIcon,
        },
      });
    }
    return buildWorkspaceSelectOptions({
      businessRepositoryOptions,
      availableProjects,
      workspaceValue,
      customFolderPath,
      includeHome: true,
      homeLabel: t('sessions.workspaceHome'),
      renderIcon: renderWorkspaceOptionIcon,
    });
  }, [launcherOpen, activeRemoteTarget, availableProjects, availableRemoteProjects, businessRepositoryOptions, customFolderPath, customRemotePath, goneRemoteIds, remoteHomePath, workspaceValue, renderWorkspaceOptionIcon, t]);
  /**
   * A stored workspace that is no longer offered keeps its value and says why: switching hosts
   * or removing a project must not silently launch somewhere else.
   */
  const workspaceUnavailable = launcherOpen && !workspaceSelectOptions.some((option) => option.value === workspaceValue && !option.disabled);
  useEffect(() => {
    const option = workspaceSelectOptions.find((item) => item.value === workspaceValue);
    if (option) workspaceLabels.current.set(workspaceValue, option.label);
  }, [workspaceSelectOptions, workspaceValue]);

  /** Readable name of a stored workspace value, including one that is no longer offered. */
  function workspaceValueLabel(value: string): string {
    const remembered = workspaceLabels.current.get(value);
    if (remembered) return remembered;
    if (value.startsWith('project:')) return availableProjects.find((item) => 'project:' + item.id === value)?.name ?? value.slice('project:'.length);
    if (value.startsWith('remote:')) return availableRemoteProjects.find((item) => 'remote:' + item.id === value)?.name ?? value.slice('remote:'.length);
    if (value.startsWith('custom:')) return displayPath(value.slice('custom:'.length));
    if (value.startsWith('rpath:')) return value.slice('rpath:'.length);
    return value === '__home' ? t('sessions.workspaceHome') : value;
  }

  /**
   * One shared task state per session; the rail, the title bar, the panes and the jump read it.
   * The list is memoised so the workbench can re-render for its own reasons without rebuilding
   * every row: the facts below are the ones a row shows.
   */
  const hostRailSessions: RailSession[] = useMemo(() => {
    // Disambiguate directory basenames once across the current scope while preserving distinct parent folders (R2).
    const localDirs: string[] = [];
    const remoteDirs: string[] = [];
    for (const session of arrangedHostSessions) {
      const snap = acpStore.get(session.id)?.snapshot;
      const isEndpoint = snap?.transport?.target === 'endpoint' || session.toolId === 'endpoint';
      if (isEndpoint) continue;
      if (session.projectId?.startsWith('remote:')) {
        if (session.directory) remoteDirs.push(session.directory);
      } else if (session.directory) {
        const resolved = resolveLocalRepoGroup(session, projects, gitRoots);
        localDirs.push(resolved.canonicalDir || session.directory);
      }
    }
    const localDirLabels = disambiguateDirectoryLabels(localDirs);
    const remoteDirLabels = disambiguateDirectoryLabels(remoteDirs, { caseInsensitive: false });
    return arrangedHostSessions.map((session) => {
      const evidence = taskEvidenceOf(session);
      const task = taskStateFor(evidence);
      const snap = acpStore.get(session.id)?.snapshot;
      const isEndpoint = snap?.transport?.target === 'endpoint' || session.toolId === 'endpoint';
      const isRemoteSession = !!session.projectId?.startsWith('remote:');
      const remoteDirKey = isRemoteSession
        ? normalizeRailDirectoryKey(session.directory, { caseInsensitive: false })
        : '';
      let remoteProj = isRemoteSession
        ? remoteProjects.find((p) => `remote:${p.id}` === session.projectId)
        : undefined;
      if (isRemoteSession && !remoteProj && remoteDirKey) {
        const hostId = libraryHostId(session.projectId, remoteProjects);
        const matchTarget = hostId !== 'local' ? hostId : activeTargetId;
        remoteProj = remoteProjects.find(
          (p) => p.targetId === matchTarget && p.path && normalizeRailDirectoryKey(p.path, { caseInsensitive: false }) === remoteDirKey,
        );
      }
      const localRepo = !isRemoteSession ? resolveLocalRepoGroup(session, projects, gitRoots) : null;
      const localProj = localRepo?.project;
      const sessionGit = gitContexts.get(session.id) ?? null;
      const rowBranch = localRepo?.branch ?? sessionGit?.branch ?? null;
      const rowIsWorktree = !isRemoteSession && !isEndpoint && Boolean(localRepo?.isWorktree || sessionGit?.worktree || managedLedgerForDirectory(session.directory));
      let groupKey: string;
      let groupLabel: string;
      let groupKind: 'project' | 'directory' | 'endpoint';
      let projectPrefill: RailProjectPrefill | undefined;
      if (isEndpoint) {
        groupKind = 'endpoint';
        groupKey = 'endpoint';
        groupLabel = t('sessions.railGroupEndpoint');
      } else if (isRemoteSession) {
        const effectiveRemoteDir = normalizeRailDirectoryKey(session.directory || remoteProj?.path, { caseInsensitive: false });
        const remoteHost = remoteProj?.targetId ?? (() => {
          const hostId = libraryHostId(session.projectId, remoteProjects);
          return hostId !== 'local' ? hostId : activeTargetId;
        })();
        if (effectiveRemoteDir) {
          groupKey = `remote-dir:${remoteHost}:${effectiveRemoteDir}`;
        } else if (remoteProj) {
          groupKey = `remote:${remoteProj.id}`;
        } else {
          groupKey = 'dir:__other';
        }
        if (remoteProj) {
          groupKind = 'project';
          groupLabel = remoteProj.name;
          projectPrefill = { remoteProjectId: remoteProj.id };
        } else {
          groupKind = 'directory';
          groupLabel = (effectiveRemoteDir ? remoteDirLabels.get(effectiveRemoteDir) : undefined) || railPlaceOf(session) || t('sessions.railGroupOther');
        }
      } else {
        const effectiveLocalDir = localRepo?.groupDirKey || normalizeRailDirectoryKey(session.directory || localProj?.path);
        if (effectiveLocalDir) {
          groupKey = `dir:${effectiveLocalDir}`;
        } else if (localProj) {
          groupKey = `project:${localProj.id}`;
        } else {
          groupKey = 'dir:__other';
        }
        if (localProj) {
          groupKind = 'project';
          groupLabel = localProj.name;
          projectPrefill = { projectId: localProj.id };
        } else {
          groupKind = 'directory';
          groupLabel = (effectiveLocalDir ? localDirLabels.get(effectiveLocalDir) : undefined) || railPlaceOf(session) || t('sessions.railGroupOther');
          if (localRepo?.canonicalDir || session.directory) projectPrefill = { directory: localRepo?.canonicalDir || session.directory };
        }
      }
      return {
        session,
        name: toolName(session),
        title: taskTitle(session),
        place: railPlaceOf(session),
        directory: session.directory ? displayPath(session.directory) : '',
        elapsed: elapsedOf(session),
        tone: sessionTone(session),
        pinned: pinnedIds.has(session.id),
        starred: isSessionStarred(session),
        archived: isSessionArchived(session, archivedIds),
        attention: attentionIds.has(session.id),
        requestKinds: acpInboxRequests(acpStore.get(session.id)?.snapshot).map(request => request.kind),
        unread: unreadIds.has(session.id),
        task,
        bucket: taskBucketFor(task, evidence),
        taskLabel: taskLabelOf(session),
        taskHint: taskHintOf(session),
        command: commandOf(session),
        pane: gridSlots?.includes(session.id) ? gridSlots.indexOf(session.id) : null,
        kind: conversationOf(session.id) ? 'acp' : 'terminal',
        customName: customSessionNames[session.id],
        groupKey,
        groupLabel,
        groupKind,
        projectPrefill,
        branch: rowBranch,
        isWorktree: rowIsWorktree,
      };
    });
  }, [activeTargetId, archivedIds, arrangedHostSessions, arrangement, attentionIds, activeOutputIds, clock, codeStatusReviews, commandById, conversations, customSessionNames, gitContexts, gitRoots, ledger, projects, remoteProjects, reviewStates, semanticsById, sessionMetaById, sessions, gridSlots, starredKeys, t, titles, tools, unreadIds]);
  const railSessions = useMemo(() => {
    if (!matchingSessionIds) return hostRailSessions;
    return hostRailSessions.filter((item) => matchingSessionIds.has(item.session.id));
  }, [hostRailSessions, matchingSessionIds]);

  // Cross-host Global Inbox items aggregated across ALL loaded local + SSH sessions (never clipped by activeTargetId or railSearch, R3).
  const inboxItems: GlobalInboxItem[] = useMemo(() => {
    const seen = new Set<string>();
    const allLoaded: WorkbenchSession[] = [];
    for (const s of [...sessions, ...conversationRows]) {
      if (seen.has(s.id)) continue;
      seen.add(s.id);
      allLoaded.push(s);
    }
    const items: GlobalInboxItem[] = [];
    const activeKeys = new Set<string>();
    const now = Math.max(clock, Date.now());
    for (const session of allLoaded) {
      const evidence = taskEvidenceOf(session);
      const task = taskStateFor(evidence);
      const host = libraryHostId(session.projectId, remoteProjects) ?? 'local';
      const targetId = host === 'local' ? 'local' : host;
      const hostLabel = targetId === 'local'
        ? t('sessions.inboxHostLocal')
        : remoteTargets.find((item) => item.id === targetId)?.name ?? targetId;
      const review = reviewStates.get(session.id) ?? null;
      const hasReviewFollowup = (review?.status === 'returned' && !dismissedDeliveryKeys.has(reviewResultKey(review)))
        || (feedback?.sessionId === session.id && feedback.state === 'prepared');
      const snapshot = acpStore.get(session.id)?.snapshot;
      const requests = acpInboxRequests(snapshot);
      const syncing = !!snapshot && snapshot.state === 'waiting_permission'
        && snapshot.pending.length > requests.length;
      const isBlocking = task === 'needsYou' || evidence.attention != null || evidence.bell || syncing;
      const isDismissedRead = dismissedInboxDoneIds.has(session.id);
      const isUnreadFailed = !isBlocking && task === 'error' && evidence.unread && !isDismissedRead;
      const isDoneUnread = !isBlocking && !isUnreadFailed && !hasReviewFollowup && task !== 'working' && unreadIds.has(session.id) && !isDismissedRead;

      let section: GlobalInboxItem['section'] | null = null;
      if (isBlocking) section = 'blocking';
      else if (isUnreadFailed) section = 'failed';
      else if (hasReviewFollowup) section = 'review';
      else if (isDoneUnread) section = 'done';
      if (!section) continue;

      const itemKey = `${section}:${session.id}`;
      activeKeys.add(itemKey);
      let since = inboxWaitSinceRef.current.get(itemKey);
      if (since == null) {
        since = attentionSince.current[session.id] ?? now;
        inboxWaitSinceRef.current.set(itemKey, since);
      }
      const waitingElapsed = formatDuration(since, Math.max(now, since)) || '0s';
      const git = gitContexts.get(session.id);
      const gitRoot = session.directory ? lookupGitRoot(session.directory, gitRoots) : null;
      const ledgerRow = session.directory ? managedLedgerForDirectory(session.directory) : null;
      const branch = git?.branch ?? ledgerRow?.branch ?? gitRoot?.branch ?? null;

      const labelTitle = taskTitle(session);
      const base: GlobalInboxItem = {
        id: itemKey,
        sessionId: session.id,
        toolId: session.toolId,
        toolName: toolName(session),
        title: stableTitle(labelTitle),
        place: railPlaceOf(session),
        branch,
        waitingElapsed,
        targetId,
        hostLabel,
        section,
        detail: section === 'review' ? t('sessions.inboxSectionReview') : taskLabelOf(session),
        isAcp: !!conversationOf(session.id),
        isCurrentHost: targetId === activeTargetId,
      };
      if (requests.length && isBlocking) {
        for (const request of requests) {
          const label = t(request.kind === 'approval' ? 'sessions.inboxApproval'
            : request.kind === 'question' ? 'sessions.inboxQuestion' : 'sessions.inboxLogin');
          items.push({ ...base, id: JSON.stringify([itemKey, request.kind, request.id, request.cardId, request.turnId]), request,
            detail: [label, request.label].filter(Boolean).join(' · ') });
        }
      } else if (!syncing) items.push(base);
      if (syncing) items.push({ ...base, detail: t('sessions.inboxSyncing') });
    }
    for (const key of [...inboxWaitSinceRef.current.keys()]) {
      if (!activeKeys.has(key)) inboxWaitSinceRef.current.delete(key);
    }
    return items;
  }, [sessions, conversationRows, remoteProjects, remoteTargets, activeTargetId, reviewStates, dismissedDeliveryKeys, dismissedInboxDoneIds, feedback, unreadIds, attentionIds, activeOutputIds, clock, codeStatusReviews, commandById, conversations, customSessionNames, gitContexts, gitRoots, ledger, projects, semanticsById, t, titles, tools]);

  const { visible: globalInboxItems, respond: respondInboxInline } = useInboxDecisions(inboxItems, acpStore);
  const attentionCount = useMemo(() => new Set(globalInboxItems.map((item) => item.sessionId)).size, [globalInboxItems]);
  const onAttentionCountChangeRef = useRef(onAttentionCountChange);
  onAttentionCountChangeRef.current = onAttentionCountChange;
  const reportedAttentionCount = useRef(0);
  useEffect(() => {
    if (reportedAttentionCount.current === attentionCount) return;
    reportedAttentionCount.current = attentionCount;
    onAttentionCountChangeRef.current?.(attentionCount);
  }, [attentionCount]);
  useEffect(() => () => {
    if (reportedAttentionCount.current === 0) return;
    reportedAttentionCount.current = 0;
    onAttentionCountChangeRef.current?.(0);
  }, []);

  const markInboxDoneRead = useCallback((sessionId: string) => {
    dismissInboxReadIds([sessionId]);
    setUnreadIds((current) => {
      if (!current.has(sessionId)) return current;
      const next = new Set(current);
      next.delete(sessionId);
      return next;
    });
  }, [dismissInboxReadIds]);

  const markAllInboxDoneRead = useCallback(() => {
    const clearableIds = new Set(
      globalInboxItems
        .filter((item) => item.section === 'done' || item.section === 'failed')
        .map((item) => item.sessionId),
    );
    if (!clearableIds.size) return;
    dismissInboxReadIds(clearableIds);
    setUnreadIds((current) => {
      let changed = false;
      const next = new Set(current);
      for (const id of clearableIds) {
        if (next.delete(id)) changed = true;
      }
      return changed ? next : current;
    });
  }, [dismissInboxReadIds, globalInboxItems]);

  const jumpToSessionAcrossHosts = useCallback((options: {
    sessionId: string;
    targetId: string;
    focusTerminal: boolean;
    afterMount?: { kind: 'locatePending'; request: AcpInboxRequest } | { kind: 'locateItem'; itemId: string } | { kind: 'revealMatch'; hit: CrossSessionAcpMatch };
  }) => {
    const { sessionId, targetId, focusTerminal, afterMount } = options;
    rememberSelection(targetId, sessionId);
    if (targetId !== activeTargetId) {
      selectionTarget.current = targetId;
      setActiveTargetId(targetId);
      onRemoteTargetChangeRef.current?.(targetId);
    }
    setNewDialogOpen(false);
    setNarrowRailOpen(false);
    setWorktreeMenuOpen(false);
    setGridLayout((current) => (current.topology !== '1' && !current.panes.includes(sessionId) ? { topology: '1', panes: [], ratio: 0.5 } : current));
    setRailSearch('');
    setRailStatusFilter('all');
    setArchivedCollapsed(false);
    setCollapsedProjects((current) => (current.size ? new Set() : current));
    pendingSelectionId.current = sessionId;
    pendingCrossActionRef.current = afterMount ? { ...afterMount, sessionId } : null;
    if (afterMount) setCrossActionTick((tick) => tick + 1);
    showSession(sessionId);
    if (focusTerminal) {
      const origin = document.activeElement;
      requestAnimationFrame(() => {
        if (selectedIdRef.current === sessionId && !popupOwnsFocus() && !keyboardMovedToField(origin)) focusSession(sessionId);
      });
    }
  }, [activeTargetId]);

  useEffect(() => {
    const pendingAction = pendingCrossActionRef.current;
    if (!pendingAction) return;
    if (selectedId !== pendingAction.sessionId) {
      if (pendingSelectionId.current !== pendingAction.sessionId) {
        pendingCrossActionRef.current = null;
      }
      return;
    }
    let cancelled = false;
    let attempts = 0;
    let frame = 0;
    const run = () => {
      if (cancelled) return;
      const handle = acpHandles.current.get(pendingAction.sessionId);
      if (handle) {
        if (pendingCrossActionRef.current === pendingAction) {
          pendingCrossActionRef.current = null;
        }
        if (pendingAction.kind === 'locatePending') {
          const { request } = pendingAction;
          acpStore.flush();
          const live = acpInboxRequests(acpStore.get(pendingAction.sessionId)?.snapshot);
          if (!live.some(entry => entry.id === request.id && entry.kind === request.kind) ||
            (request.id && !handle.locatePendingOrAsk(request.id))) setNotice(t('sessions.inboxExpired'));
        } else if (pendingAction.kind === 'locateItem') {
          handle.locateItem(pendingAction.itemId);
        } else {
          if (findOpen && findQuery.trim()) {
            const matches = handle.findMatches(findQuery, findCase);
            const hit = pendingAction.hit;
            const matchIdx = matches.findIndex(
              (m) => m.itemId === hit.itemId
                && m.occurrence === hit.occurrence
                && (m.groupId ?? undefined) === (hit.groupId ?? undefined),
            );
            if (matchIdx >= 0) {
              findKeyRef.current = `${pendingAction.sessionId}\n${findQuery}\n${findCase}`;
              findIndexRef.current = matchIdx;
              findMatchesCountRef.current = matches.length;
              setFindMatches(matches.map((match) => ({ kind: 'acp', match })));
              setFindIndex(matchIdx);
            }
          }
          handle.revealMatch(
            {
              itemId: pendingAction.hit.itemId,
              occurrence: pendingAction.hit.occurrence,
              ...(pendingAction.hit.groupId ? { groupId: pendingAction.hit.groupId } : {}),
            },
            { repeat: true },
          );
        }
        return;
      }
      if (++attempts < 10) {
        frame = requestAnimationFrame(run);
      } else if (pendingCrossActionRef.current === pendingAction) {
        pendingCrossActionRef.current = null;
        if (pendingAction.kind === 'locatePending') setNotice(t('sessions.inboxExpired'));
      }
    };
    frame = requestAnimationFrame(run);
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
    };
  }, [selectedId, activeTargetId, conversations, crossActionTick, findOpen, findQuery, findCase]);

  useEffect(() => {
    setStageReviewFallback((cur) => (cur && cur.sessionId !== selectedId ? null : cur));
  }, [selectedId]);

  const selectInboxItem = useCallback((item: GlobalInboxItem) => {
    jumpToSessionAcrossHosts({
      sessionId: item.sessionId,
      targetId: item.targetId,
      focusTerminal: !item.isAcp,
      afterMount: item.isAcp && item.request ? { kind: 'locatePending', request: item.request } : undefined,
    });
  }, [jumpToSessionAcrossHosts]);

  async function extractSessionExcerpt(session: WorkbenchSession, explicitText?: string, includeChangedFiles = true): Promise<string> {
    if (explicitText?.trim()) return contextExcerpt(redactContextText(explicitText.trim()), 3500);
    const snap = acpStore.get(session.id)?.snapshot;
    if (snap) {
      return buildAcpConversationSummary(snap, {
        locale: i18n.language || 'zh', maxChars: 3500, handoff: true, includeChangedFiles,
      });
    }
    try {
      const replay = await native.replayWorkbenchSession(session.id);
      const raw = typeof replay === 'string'
        ? replay
        : replay?.dataBase64
          ? new TextDecoder().decode(Uint8Array.from(atob(replay.dataBase64), (ch) => ch.charCodeAt(0)))
          : '';
      return terminalHandoffExcerpt(raw);
    } catch {
      return '';
    }
  }

  async function openSessionDistill(session: WorkbenchSession, kind: SessionDistillKind, explicitText?: string) {
    const generation = ++distillGeneration.current;
    const content = await extractSessionExcerpt(session, explicitText);
    if (generation !== distillGeneration.current || !activeRef.current || selectedIdRef.current !== session.id) return;
    setDistillRequest({
      kind,
      title: stableTitle(taskTitle(session)),
      content: content || stableTitle(taskTitle(session)),
      sourceToolId: session.toolId,
      projectPath: session.remoteSessionId || session.projectId?.startsWith('remote:') ? null : session.directory || null,
    });
  }

  async function openQuickHandoff(session: WorkbenchSession, explicitText?: string) {
    const generation = ++handoffGeneration.current;
    const conversation = acpStore.has(session.id);
    const remote = !!session.remoteSessionId || session.projectId?.startsWith('remote:');
    const [changes, terminal] = await Promise.all([
      conversation ? acp.worktreeChanges(session.id).catch(() => null)
        : session.directory && !remote ? native.workspaceGitChanges(session.directory).catch(() => null) : null,
      conversation ? null : extractSessionExcerpt(session, explicitText),
    ]);
    const files = changes?.available ? [...new Set(changes.files.map(file => file.path).filter(Boolean))] : [];
    const summary = terminal ?? await extractSessionExcerpt(session, explicitText, !files.length);
    if (generation !== handoffGeneration.current) return;
    setQuickHandoffSource({
      sessionId: session.id,
      title: safeTruncatePreservingSecrets(redactContextText(stableTitle(taskTitle(session))), 160),
      toolId: session.toolId,
      toolName: toolName(session),
      directory: session.directory,
      projectId: session.projectId ?? null,
      summary,
      changedFiles: files,
      changesUnavailable: !changes?.available,
      changesTruncated: !!changes?.truncated,
    });
  }

  async function launchQuickHandoff(payload: QuickHandoffLaunchPayload) {
    setQuickHandoffLaunching(true);
    try {
      const remote = payload.projectId?.startsWith('remote:');
      const result = await native.launchCli({
        toolId: payload.targetToolId,
        projectId: payload.projectId,
        sessionId: null,
        directory: remote ? null : payload.directory || null,
        ...(remote ? { remoteIntent: { kind: 'new' as const } } : { taskText: firstTaskLine(payload.prompt) }),
        mode: 'normal',
        interaction: payload.interaction,
        ...(payload.interaction === 'acp'
          ? { protocol: defaultAcpProtocol(tools.find((item) => item.id === payload.targetToolId)) }
          : {}),
        initialPrompt: payload.prompt,
      });
      const opened = await adoptLaunchResult(result);
      const warnings = launchResultWarnings(result);
      if (!opened) {
        setNotice(noticeLines(t('sessions.quickHandoffExternal'), ...warnings));
        return;
      }
      persistSessionMeta({ sessionId: opened, handoffSourceId: payload.sourceSessionId });
      setReload((value) => value + 1);
      selectPendingSession(opened, result.projectId);
      setNotice(noticeLines(t('sessions.quickHandoffLaunched'), ...warnings));
    } finally {
      setQuickHandoffLaunching(false);
    }
  }

  async function launchTeamMember(team: TeamRecord, member: TeamMemberRecord): Promise<string | null> {
    const trimmedModel = member.model?.trim() || '';
    const trimmedRolePrompt = member.rolePrompt?.trim() || '';
    const baseRef = typeof team.config?.baseRef === 'string' ? team.config.baseRef.trim() : '';
    const explicitWorktree = !member.sharedDirectory && !member.worktreePath;
    const launched = await agentTeam.launchMember(team.id, member.id, {
      toolId: member.toolId,
      projectId: team.projectId,
      sessionId: null,
      directory: member.worktreePath || team.workspaceDir || null,
      mode: member.permissionProfile === 'auto_yolo' ? 'yolo' : 'normal',
      interaction: member.launchMode,
      ...(member.launchMode === 'acp'
        ? { protocol: defaultAcpProtocol(tools.find((item) => item.id === member.toolId)) }
        : {}),
      worktreeIntent: explicitWorktree ? 'explicit' : 'given',
      ...(explicitWorktree && baseRef ? { worktree: { base: { kind: 'reference' as const, reference: baseRef } } } : {}),
      taskText: `${team.name} · ${member.name}`,
      ...(member.launchMode === 'acp' && trimmedModel
        ? { acpInitialSettings: [{ selector: 'model' as const, value: trimmedModel }] }
        : {}),
      ...(member.launchMode === 'acp' && trimmedRolePrompt
        ? { systemPrompt: { mode: 'append' as const, text: trimmedRolePrompt } }
        : {}),
    });
    const sessionId = launched.launch.sessionId ?? null;
    if (sessionId && member.launchMode === 'acp') {
      // The native launch applies the member profile before its first dispatch.
      const snap = await acp.session(sessionId).catch(() => null);
      if (snap) registerConversation(snap);
    }
    return sessionId;
  }

  /** Starts one member and keeps the reason of a failure with it. Resolves with that reason, or null. */
  async function startTeamMember(memberId: string, load: () => Promise<{ team: TeamRecord; member: TeamMemberRecord }>, reserved = false): Promise<string | null> {
    if (!reserved && startingMembers.current.has(memberId)) return null;
    startingMembers.current.add(memberId);
    const settle = (reason: string | null, starting: boolean) => setTeamStarts((current) => {
      const { [memberId]: _, ...errors } = current.errors;
      return { busy: toggleInSet(new Set(current.busy), memberId, starting), errors: reason === null ? errors : { ...errors, [memberId]: reason } };
    });
    if (!reserved) settle(null, true);
    let reason: string | null = null;
    try {
      const { team, member } = await load();
      // Someone else may have started it since the list was read.
      if (!member.sessionId) await launchTeamMember(team, member);
    } catch (error) {
      reason = formatFailure(error, t('sessions.teamStartFailedReason'), '');
    }
    startingMembers.current.delete(memberId);
    settle(reason, false);
    reloadTeams();
    setReload((value) => value + 1);
    return reason;
  }

  function startListedMember(teamId: string, memberId: string) {
    void startTeamMember(memberId, async () => {
      const { team, members } = await agentTeam.getOverview(teamId);
      const member = members.find((item) => item.id === memberId);
      if (!member) throw new Error(t('sessions.teamFormerMember'));
      return { team, member };
    });
  }

  async function handleTeamCreated(detail: TeamDetail, autoLaunchMembers: boolean) {
    setLastTeamId(detail.team.id);
    setTeams((prev) => [{ ...detail.team, members: detail.members }, ...prev.filter((item) => item.id !== detail.team.id)]);
    setTeamDraftOpen(false);
    if (teamLaunch.draft.touched) setNotice(t('sessions.teamNextGoalKept'));
    // The page of the team shows each start. Someone who went on to a session stays there.
    setStageView((current) => current.kind === 'team-new' ? { kind: 'team', teamId: detail.team.id } : current);
    if (autoLaunchMembers && nativeAvailable && agentTeamsRef.current) {
      // All of them are taken at once: one that waits for its turn must not be started by hand as well.
      for (const { id } of detail.members) startingMembers.current.add(id);
      setTeamStarts((current) => ({ ...current, busy: new Set([...current.busy, ...detail.members.map(({ id }) => id)]) }));
      // Workers should be ready to accept work when the Lead decomposes a
      // goal. Native worktree preparation still owns its repository lock.
      const members = [...detail.members].sort((a, b) => Number(a.isLead) - Number(b.isLead));
      const results = await mapSettled(members, Math.min(3, detail.team.maxConcurrency),
        (member) => startTeamMember(member.id, async () => ({ team: detail.team, member }), true));
      // The page of the team explains each of them and offers another try.
      const failed = members.filter((_, index) => { const result = results[index]; return result.status === 'rejected' || result.value !== null; });
      if (failed.length > 0) setNotice(t('sessions.teamLaunchPartialFailure', { names: new Intl.ListFormat(i18n.language).format(failed.map((member) => member.name)) }));
    }
    void reloadTeams();
  }

  async function hydrateRecoveredTeamReports(reports: readonly TeamRecoveryReport[]) {
    const sessionIds = new Set<string>();
    for (const report of reports) {
      for (const item of [...report.recovered, ...report.degradedToFresh]) {
        if (item.sessionId) sessionIds.add(item.sessionId);
      }
    }
    if (sessionIds.size > 0) {
      await Promise.all([...sessionIds].map(async (sessionId) => {
        const snap = await acp.session(sessionId).catch(() => null);
        if (snap) registerConversation(snap);
      }));
    }
    reloadTeams();
    setReload((value) => value + 1);
  }

  async function recoverTeamSessions(teamId: string, memberIds?: string[]): Promise<TeamRecoveryReport | null> {
    if (!nativeAvailable || !agentTeamsRef.current) return null;
    const report = await agentTeam.recover(teamId, memberIds ?? null);
    await hydrateRecoveredTeamReports([report]);
    return report;
  }

  async function reviewTeamDirectory(directory: string, title?: string) {
    if (!nativeAvailable || !directory) return;
    await native.twiglaneStartDirectoryReview(directory, title ?? null);
  }

  async function cloneTeamToLaunch(team: Pick<TeamRecord, 'id'>) {
    if (!nativeAvailable || !agentTeamsRef.current) return;
    try {
      const overview = await agentTeam.getOverview(team.id);
      const seed = buildCloneTeamSeed({ team: overview.team, members: overview.members });
      openTeamForm(seed);
    } catch (error) {
      setActionError(formatFailure(error, t('sessions.teamLoadFailed'), ''));
    }
  }

  async function deleteTeamHistory(teamId: string) {
    if (!nativeAvailable || !agentTeamsRef.current) return;
    await agentTeam.deleteTeam(teamId);
    teamViews.current.delete(teamId);
    const remaining = teams.filter((item) => item.id !== teamId);
    setTeams(remaining);
    if (stageView.kind === 'team' && (stageView.teamId === teamId || (!stageView.teamId && teams[0]?.id === teamId))) {
      if (remaining.length > 0) openTeam(remaining[0].id);
      else leaveStageView();
    }
    reloadTeams();
  }

  async function deleteTeamHistoryFromRail(team: TeamListItem) {
    if (!nativeAvailable || !agentTeamsRef.current) return;
    if (deletingTeamIdsRef.current.has(team.id)) return;
    deletingTeamIdsRef.current.add(team.id);
    try {
      let cleanupCount = 0;
      try {
        const overview = await agentTeam.getOverview(team.id);
        cleanupCount = buildTeamCleanupCandidates(overview.team, overview.members).length;
      } catch (error) {
        if (mountedRef.current) setActionError(formatFailure(error, t('sessions.teamLoadFailed'), ''));
        return;
      }
      const message = cleanupCount > 0
        ? t('sessions.teamConfirmDeleteWithWorktrees', { name: team.name, count: cleanupCount })
        : t('sessions.teamConfirmDelete', { name: team.name });
      if (!await confirmAction(
        message,
        () => mountedRef.current && agentTeamsRef.current,
        { title: t('sessions.teamDeleteHistory'), confirmLabel: t('sessions.teamDeleteHistory'), destructive: true },
      )) return;
      try {
        await deleteTeamHistory(team.id);
      } catch (error) {
        if (mountedRef.current) setActionError(formatFailure(error, t('sessions.teamActionFailed'), ''));
      }
    } finally {
      deletingTeamIdsRef.current.delete(team.id);
    }
  }

  async function expandSessionToTeam(session: WorkbenchSession) {
    if (!agentTeamsRef.current || !terminalTools.length || session.projectId?.startsWith('remote:')) return;
    const generation = ++expandTeamGeneration.current;
    const excerpt = await extractSessionExcerpt(session);
    if (generation !== expandTeamGeneration.current || !agentTeamsRef.current) return;
    const title = stableTitle(taskTitle(session));
    openTeamForm({
      goal: excerpt || title,
      directory: session.directory || null,
      projectId: session.projectId && !session.projectId.startsWith('remote:') ? session.projectId : null,
      toolId: session.toolId,
      sourceLabel: title,
    });
  }

  async function broadcastCompareFollowup(group: CompareGroup, candidateIds: string[], message: string) {
    acpStore.flush();
    return broadcastToCandidates(group.candidates, candidateIds, async (sessionId, candidate) => {
      const snap = acpStore.get(sessionId)?.snapshot;
      if (snap) {
        if (snap.state === 'failed' || snap.state === 'closed') throw new Error(t('sessions.compareBroadcastSessionEnded'));
        if (snap.state !== 'ready' && snap.state !== 'running' && snap.state !== 'waiting_permission') {
          throw new Error(t('sessions.compareBroadcastNotReady'));
        }
        // A broadcast never consumes the candidate's unrelated draft, files or image tray.
        const handle = acpHandles.current.get(sessionId);
        if (snap.state === 'ready' && !snap.pending.length && handle?.submitPlainText) {
          await handle.submitPlainText(message);
          return 'sent';
        }
        if (!beginAcpSend(sessionId)) throw new Error(t('sessions.acpSendBusy'));
        try {
          if (snap.state !== 'ready' || snap.pending.length) {
            const text = await prepareConversationText(sessionId, message);
            await acp.queue(sessionId, { op: 'add', text, attachments: [], labels: [], immediate: false });
            return 'queued';
          }
          await promptConversation(sessionId, message);
          return 'sent';
        } finally {
          endAcpSend(sessionId);
        }
      }
      const session = scopedSessions.find((item) => item.id === sessionId);
      if (candidate.interaction !== 'terminal' || !session?.running) {
        throw new Error(t('sessions.compareBroadcastSessionEnded'));
      }
      const state = taskStateOf(session);
      if (state === 'needsYou' || state === 'working' || state === 'error' || composerSending.current.has(sessionId)
        || (session.connectionState && session.connectionState !== 'connected')) {
        throw new Error(t('sessions.compareBroadcastNotReady'));
      }
      const local = !session.remoteSessionId && !session.projectId?.startsWith('remote:');
      composerSending.current.add(sessionId);
      try {
        const text = local ? await localSessionPrompt(message, session.toolId) : message;
        const input = terminalBroadcastInput(text, !!handles.current.get(sessionId)?.bracketedPaste);
        if (!input) throw new Error(t('sessions.compareBroadcastUnsafeInput'));
        await writeTerminalInput(sessionId, input);
        return 'sent';
      } finally {
        composerSending.current.delete(sessionId);
      }
    }, (error, uncertain) => uncertain ? t('sessions.compareBroadcastUnconfirmed')
      : formatFailure(error, t('sessions.compareBroadcastFailed'), ''));
  }

  // Cross-session in-memory ACP search across all open conversations (R2).
  const crossSessionSearch = useMemo(() => {
    if (!findOpen || findMode !== 'all' || !findQuery.trim()) return null;
    const entries = [...conversations.keys()].flatMap((id) => {
      const snap = acpStore.get(id)?.snapshot;
      if (!snap) return [];
      const row = acpSessionRow(id);
      const rawTitle = row ? taskTitle(row) : (snap.info?.title || id);
      return [{
        sessionId: id,
        title: stableTitle(rawTitle),
        toolId: snap.toolId,
        toolName: tools.find((item) => item.id === snap.toolId)?.name ?? snap.toolId,
        projectId: snap.projectId ?? null,
        directory: snap.directory ?? '',
        snapshot: snap,
        active: id === selectedId,
      }];
    });
    return searchOpenAcpSessions(entries, findQuery, findCase);
  }, [findOpen, findMode, findQuery, findCase, conversations, acpStore, selectedId, tools, titles, customSessionNames]);

  const jumpToCrossSessionMatch = useCallback((hit: CrossSessionAcpMatch) => {
    const row = acpSessionRow(hit.sessionId);
    const host = row ? (libraryHostId(row.projectId, remoteProjects) ?? 'local') : activeTargetId;
    jumpToSessionAcrossHosts({
      sessionId: hit.sessionId,
      targetId: host,
      focusTerminal: false,
      afterMount: { kind: 'revealMatch', hit },
    });
  }, [activeTargetId, jumpToSessionAcrossHosts, remoteProjects]);

  /**
   * The display-only projection the native attention hub consumes. It carries no
   * prompt, transcript or path body; the native side only uses it for tray rows,
   * badges, notifications and the next-attention jump. It covers the whole host: a search in the
   * list hides rows, not facts.
   */
  const attentionRows = useMemo(() => hostRailSessions.map((item) => {
    const conversation = conversationOf(item.session.id);
    const evidence = taskEvidenceOf(item.session);
    const host = libraryHostId(item.session.projectId, remoteProjects);
    return {
      id: item.session.id,
      targetId: host === 'local' ? null : host,
      toolId: item.session.toolId,
      toolName: item.name,
      title: stableTitle(item.title),
      place: item.place,
      running: conversation ? acpIsLive(conversation) : item.session.running,
      task: item.task,
      attentionKind: evidence.attention ?? null,
      unread: item.unread,
    };
  }), [hostRailSessions, remoteProjects, conversations, semanticsById]);
  const attentionProjection = useMemo(
    () => buildAttentionSnapshot(attentionRows, attentionSince.current, Date.now()),
    [attentionRows],
  );
  const attentionKey = useMemo(() => JSON.stringify(attentionProjection.snapshot), [attentionProjection]);
  useEffect(() => {
    attentionSince.current = attentionProjection.since;
    if (!nativeAvailable) return;
    void native.syncAttentionSnapshot(attentionProjection.snapshot).catch(() => {});
    // Re-sync whenever the snapshot changes or the window/workbench regains focus (R8).
  }, [attentionKey, attentionSyncSeq]);
  const notificationSettings = useMemo(() => notificationPreferences(notifications), [notifications]);
  const inputReadyById = useMemo(() => {
    const ready: Record<string, boolean> = {};
    for (const item of hostRailSessions) {
      const conversation = conversationOf(item.session.id);
      ready[item.session.id] = conversation
        ? conversation.state === 'ready'
        : semanticsById.get(item.session.id)?.inputReady === true;
    }
    return ready;
  }, [hostRailSessions, conversations, semanticsById]);
  useEffect(() => {
    const rows = hostRailSessions.map((item) => {
      const conversation = conversationOf(item.session.id);
      const host = libraryHostId(item.session.projectId, remoteProjects);
      return {
        id: item.session.id,
        targetId: host === 'local' ? null : host,
        toolName: item.name,
        place: item.place,
        task: item.task,
        running: conversation ? acpIsLive(conversation) : item.session.running,
      };
    });
    const { events, tasks } = completedTurns(rows, previousTaskStates.current, inputReadyById, Date.now());
    previousTaskStates.current = tasks;
    if (!nativeAvailable || !notificationSettings.completed) return;
    for (const event of events) {
      void native.notifyTurnCompleted({
        sessionId: event.id,
        targetId: event.targetId ?? null,
        toolName: event.toolName,
        place: event.place,
        completedAtMs: event.completedAtMs,
      }).catch(() => {});
    }
  }, [hostRailSessions, remoteProjects, conversations, inputReadyById, notificationSettings.completed]);
  const copiedMessage = copiedState === 'branch' ? t('sessions.branchCopied') : copiedState === 'path' ? t('sessions.pathCopied')
    : copiedState === 'output' ? t('sessions.outputCopied')
      : copiedState === 'selection' ? t('sessions.selectionCopied') : t('sessions.outputEmpty');

  /** The pane head shared by both session kinds, so a multi-pane grid reads the same way. */
  function paneHeader(session: WorkbenchSession, paneIndex = 0) {
    const focused = renderActive && session.id === selectedId;
    const row = hostRailSessions.find(item => item.session.id === session.id);
    const title = stableTitle(row?.title || taskTitle(session));
    const place = row?.groupLabel || railPlaceOf(session);
    const paneTask = row?.task ?? taskStateOf(session);
    const command = commandReplacesTask(paneTask) ? row?.command ?? commandOf(session) : null;
    const status = command?.label || row?.taskLabel || taskLabelOf(session);
    const tone = command?.activityTone ?? row?.tone ?? sessionTone(session);
    const paneIsAcp = conversations.has(session.id);
    const paneInspector = inspectorStates[session.id];
    const paneInspectorOpen = paneInspector?.open ?? false;
    const paneChangesCount = paneInspector?.changesCount ?? paneInspector?.badgeCount ?? 0;
    const description = [row?.directory || place, row?.branch, status, focused && t('sessions.paneFocused')].filter(Boolean).join(' · ');
    return <div
      className={styles.paneHead}
      data-pane-head=""
      role="group"
      aria-label={title}
      aria-description={description}
      onDoubleClick={(event) => {
        if (event.target instanceof Element && !event.target.closest('button')) enlargePane(session.id);
      }}
    >
      <span className={styles.paneIndex} data-pane-index={paneIndex + 1} aria-hidden="true">{paneIndex + 1}</span>
      <ToolIcon toolId={session.toolId} size={14} />
      <strong title={`${title}\n${description}`}><ActivityGlyph sessionId={session.id} /><SessionTitle title={title} /></strong>
      {place && place !== title && <span className={styles.panePlace} title={row?.directory || place}>{place}</span>}
      <span className={styles.paneMeta} title={status} data-tone={tone}>
        <SessionActivityIcon tone={tone} slot="pane" className={styles.paneDot} label={status} />
        {(command || paneTask === 'needsYou' || paneTask === 'error') && <span className={styles.paneStatus} data-command={command?.tone} aria-hidden="true">
          {paneTask === 'needsYou' && row && !command ? shortWaitLabel(row, t) : status}
        </span>}
        {session.mode === 'yolo' && <span className={styles.paneMode} data-mode="yolo" title={t('sessions.modeYoloDesc')}>{modeLabel(session.mode)}</span>}
      </span>
      <span className={styles.paneTools} data-open={paneInspectorOpen || undefined}>
        {paneIsAcp && (
          <button
            type="button"
            className={styles.paneAction}
            data-pane-inspector={session.id}
            data-active={paneInspectorOpen || undefined}
            aria-pressed={paneInspectorOpen}
            aria-label={t('sessions.acpInspectorViews')}
            title={paneChangesCount > 0 ? t('sessions.stageChangesTooltip', { count: paneChangesCount }) : t('sessions.acpInspectorViews')}
            onClick={(event) => {
              event.stopPropagation();
              toggleInspectorFor(session.id);
            }}
          >
            <Icon name="gitCompare" size={11} />
            {paneChangesCount > 0 && <span className={styles.paneChangesCount}>{paneChangesCount}</span>}
          </button>
        )}
        <button type="button" className={styles.paneAction} data-pane-enlarge={session.id} aria-label={t('sessions.enlargePane')} title={t('sessions.enlargePane')} onClick={() => enlargePane(session.id)}><Icon name="maximize" size={13} /></button>
        <button type="button" className={styles.paneAction} data-pane-swap="" aria-label={t('sessions.splitSwap')} title={t('sessions.splitSwap')} onClick={(event) => { event.stopPropagation(); swapSplitPanes(paneIndex); }}><Icon name="migration" size={11} /></button>
        <button type="button" className={styles.paneClose} aria-label={t('sessions.closePane', { name: toolName(session) })} title={t('sessions.closePane', { name: toolName(session) })} onClick={(event) => { event.stopPropagation(); closePane(session.id); }}><Icon name="close" size={11} /></button>
      </span>
    </div>;
  }

  async function launchCompareGroup() {
    if (compareLaunching || launchingNew || newLaunchPending.current || dialogPrefillDraftOnly.current) return;
    if (!validateCompareLaunch(initialPrompt, compareCandidates).valid) {
      setDialogError(t('sessions.compareNeedPrompt'));
      return;
    }
    const repoDir = dialogPrepareDirectory();
    if (activeTargetId !== 'local' || !repoDir || !basePreview?.available) {
      setDialogError(t('sessions.compareReasonNotGit'));
      return;
    }
    const blocked = launchAttachmentBlock(initialAttachments, attachmentScope, 'chat');
    if (blocked) {
      setDialogError(t(blocked.message));
      return;
    }
    const generation = compareGeneration.current;
    const isCurrent = () => generation === compareGeneration.current;
    const sharedPrompt = initialPrompt.trim();
    const payload = attachmentPayload(initialAttachments);
    const locale = { zh: !i18n.language?.startsWith('en') };
    const acpPrompt = composePromptWithContexts(submittedAttachmentText(sharedPrompt, initialAttachments), initialAttachments, locale);
    const textOnly = payload.length ? stripFileReferences(stripImageReferences(sharedPrompt).text).text.trim() : sharedPrompt;
    const terminalPrompt = composePromptWithContexts(textOnly, initialAttachments, locale);
    const projectId = workspaceValue.startsWith('project:') ? workspaceValue.slice('project:'.length) : null;
    const groupId = 'compare-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
    const environment = normalizeEnvironmentSelection(launchEnvRef.current);
    const titlePrompt = redactContextText(sharedPrompt);
    const taskLabel = safeTruncatePreservingSecrets(firstTaskLine(titlePrompt) ?? '', 60);
    newLaunchPending.current = true;
    setCompareLaunching(true);
    setDialogError('');
    try {
      // Resolve the base once at submission. All candidates use its exact
      // commit even when a ref moves during worktree creation or setup.
      const preview = await native.worktreeBasePreview(repoDir, baseChoice, taskLabel);
      if (!isCurrent() || !launchSelection.current.open) return;
      if (!preview?.available || !preview.commit) {
        setDialogError(preview?.reason || t('sessions.compareReasonNoBase'));
        return;
      }
      const base: WorktreeBase = { kind: 'reference', reference: preview.commit };
      const startedAt: number[] = [];
      const skipped = new Set<string>();
      // Git reserves branch names under its own creation lock. Bound heavy
      // prepare commands and CLI startups while overlapping their IPC waits.
      const results = await mapSettled(compareCandidates, 2, async (candidate, index) => {
        startedAt[index] = Date.now();
        const descriptor = compareTools.find((tool) => tool.id === candidate.toolId);
        const chat = candidate.interaction === 'acp';
        if (!descriptor || (chat && !hasAcpChat(descriptor))) throw new Error(t('sessions.launchUnavailable'));
        if (!chat && !terminalPrompt.trim()) throw new Error(t('sessions.compareTerminalNeedsText'));
        const request: LaunchRequest = {
          toolId: candidate.toolId, projectId, sessionId: null, directory: repoDir,
          mode: candidate.mode, interaction: candidate.interaction, worktreeIntent: 'explicit',
          taskText: taskLabel + ' ' + candidate.label, worktree: { base },
          initialPrompt: chat ? acpPrompt : terminalPrompt,
          ...(chat && payload.length ? { initialAttachments: payload } : {}),
          ...(chat ? { protocol: defaultAcpProtocol(descriptor) } : {}),
          ...(environment ? { environment } : {}),
          ...(chat && candidate.model?.trim()
            ? { acpInitialSettings: [{ selector: 'model', value: candidate.model.trim() }] } : {}),
        };
        const result = await native.launchCli(request);
        for (const key of extractSkippedProtectedKeys(result.envSummary)) skipped.add(key);
        const sessionId = result.sessionId;
        if (!sessionId) throw new Error(t('sessions.compareLaunchMissingSession'));
        trackedCandidates.current.add(sessionId);
        if (environment) sessionEnvsRef.current.set(sessionId, environment);
        const [snap, git] = await Promise.all([
          chat ? acp.session(sessionId).catch(() => null) : null,
          native.workbenchGitContext(sessionId).catch(() => null),
        ]);
        if (snap) registerConversation(snap);
        return { sessionId, worktreePath: snap?.directory || git?.worktree || null, branch: git?.branch || null };
      });
      // Keep the user's order for the group, first selection and grid. A
      // failed launch still has a card alongside any successful candidates.
      const candidates = results.map((result, index): CompareCandidateRecord => ({
        ...compareCandidates[index],
        startedAt: startedAt[index],
        ...(result.status === 'fulfilled'
          ? { ...result.value, launchError: null, finishedAt: null }
          : {
              sessionId: null, worktreePath: null, branch: null, finishedAt: Date.now(),
              launchError: redactContextText(formatFailure(result.reason, t('sessions.launchFailed'), '')),
            }),
      }));
      const sessions = candidates.flatMap((candidate) => candidate.sessionId ? [candidate.sessionId] : []);
      if (!sessions.length) {
        if (isCurrent()) setDialogError(candidates[0]?.launchError ?? t('sessions.launchFailed'));
        return;
      }
      const newGroup: CompareGroup = {
        id: groupId, title: buildCompareGroupTitle(titlePrompt, t('sessions.compareGroupPrefix')),
        prompt: titlePrompt, repositoryRoot: repoDir, baseRef: preview.reference || 'HEAD',
        baseCommit: preview.commit, createdAt: startedAt[0], adoptedCandidateId: null, candidates,
      };
      setCompareGroups((prev) => [newGroup, ...prev]);
      // Include new PTYs in the same render as the grid. Otherwise the
      // pruning effect can discard them before their session list arrives.
      const terminalList = candidates.some((item) => item.sessionId && item.interaction === 'terminal')
        ? await native.listWorkbenchSessions().catch(() => null) : null;
      if (terminalList) applyListedSessions(terminalList);
      if (!terminalList || candidates.some((item) => item.sessionId && item.interaction === 'acp' && !acpStore.has(item.sessionId))) {
        setReload((value) => value + 1);
      }
      if (!isCurrent()) return;
      setNewDialogOpen(false);
      setCompareMode(false);
      setInitialPrompt('');
      setInitialAttachments([]);
      pendingSelectionId.current = sessions[0];
      showSession(sessions[0]);
      if (sessions.length >= 2) setGridLayout(openSessionsInGrid(sessions, compareGridTopology(sessions.length)));
      setSkippedEnvKeys([...skipped]);
      const skippedNotice = formatSkippedProtectedKeysNotice(
        skipped.size ? { skippedProtectedKeys: [...skipped] } : null, t,
      );
      setNotice(noticeLines(t('sessions.compareLaunchedNotice', { count: sessions.length }), skippedNotice));
      if (candidates.some((candidate) => candidate.launchError)) openCompare(groupId);
    } catch (error) {
      if (isCurrent()) setDialogError(formatFailure(error, t('sessions.worktreeBaseFailed'), t('sessions.failureHint')));
    } finally {
      newLaunchPending.current = false;
      setCompareLaunching(false);
      refreshLedger();
    }
  }

  const toggleTeamCollapsed = useCallback((teamId: string) => {
    setCollapsedTeams((current) => toggleInSet(current, teamId, !current.has(teamId)));
  }, []);

  const toggleCompareGroupCollapsed = useCallback((groupId: string) => {
    setCollapsedCompareGroups((current) => {
      const next = new Set(current);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  }, []);

  function focusTeamInGrid(_teamId: string, sessionIds: string[]) {
    const known = new Set([...sessions, ...conversationRows].map((item) => item.id));
    const ids = sessionIds.filter((id) => known.has(id));
    if (!ids.length) return;
    setNarrowRailOpen(false);
    showTeamSession(ids[0]);
    if (ids.length >= 2) setGridLayout(openSessionsInGrid(ids, compareGridTopology(ids.length)));
  }

  function focusCompareGroupInGrid(groupId: string) {
    const group = compareGroups.find((item) => item.id === groupId);
    const ids = (group?.candidates ?? []).flatMap((item) => item.sessionId && scopedSessions.some((session) => session.id === item.sessionId) ? [item.sessionId] : []);
    if (!ids.length) return;
    showSession(ids[0]);
    if (ids.length >= 2) setGridLayout(openSessionsInGrid(ids, compareGridTopology(ids.length)));
  }

  /** The comparison stays in front for the steps that follow; behind it the adopted session is selected. */
  function adoptCompareCandidate(handoff: CompareAdoptHandoff) {
    setCompareGroups((prev) => markCompareCandidateAdopted(prev, handoff.groupId, handoff.candidate.id));
    if (scopedSessions.some((item) => item.id === handoff.sessionId)) {
      setSelectedId(handoff.sessionId);
      setGridLayout({ topology: '1', panes: [], ratio: 0.5 });
    }
    onAdoptCompareCandidate?.(handoff);
  }

  /** Forgets the comparison only: its sessions and worktrees stay. */
  function removeCompareGroup(groupId: string) {
    setCompareGroups((prev) => prev.filter((item) => item.id !== groupId));
    compareViews.current.delete(groupId);
    leaveStageView();
  }

  const handleCompareCandidatesCleaned = useCallback((groupId: string, candidateIds: ReadonlySet<string>) => {
    setCompareGroups((prev) => markCompareCandidatesCleaned(prev, groupId, candidateIds));
  }, []);

  // Every live terminal stays mounted across hosts so it never has to replay history.
  // Only the last hidden renderer stays warm, shared across hosts for a quick return.
  const mountedSessions = [...sessions, ...conversationRows].filter(
    (session) => session.running || visibleIds.includes(session.id) || recentSessionIds.includes(session.id) || session.id === menu?.sessionId,
  );
  const backgroundScrollback = backgroundScrollbackRows(mountedSessions.filter(session =>
    !conversations.has(session.id) && !(renderActive && visibleIds.includes(session.id)),
  ).length);
  // A pending selection has no input target until that identity has been listed.
  const stageSession = selected;
  const canPickGrid = gridLayoutAvailable(effectiveGrid, hostRailSessions.length);
  // The layout panel belongs to the title bar: it goes with it, and never comes back by itself.
  const gridPickerShown = gridPickerOpen && active && sessionsShown && !launcherOpen && !!stageSession && canPickGrid;
  useEffect(() => {
    if (gridPickerOpen && !gridPickerShown) setGridPickerOpen(false);
  }, [gridPickerOpen, gridPickerShown]);

  const railDocked = !!railHost;
  // Members that are not started or archived teams keep the rail open when Agent teams are enabled.
  const teamsListed = agentTeamsEnabled && teams.length > 0;
  const comparesListed = activeTargetId === 'local' && compareGroups.some(compareGroupListed);
  const showRail = !focusMode && (teamsListed || comparesListed || !(showEmpty && !listError));
  const liveScopedCount = useMemo(() => scopedSessions.filter((item) => item.running).length, [scopedSessions]);
  useEffect(() => {
    onLiveCountChange?.(liveScopedCount);
  }, [onLiveCountChange, liveScopedCount]);
  // The home page shows the same names and states. While this page is in front nobody reads them.
  useEffect(() => {
    if (active) return;
    publishLiveSessions(scopedSessions.filter((item) => item.running).map((item) => {
      const state = taskStateOf(item);
      return {
        id: item.id, targetId: activeTargetId, toolId: item.toolId, directory: item.directory, place: railPlaceOf(item),
        title: splitActivityGlyph(taskTitle(item)).text,
        state: state === 'needsYou' || state === 'readyReview' ? 'waiting' as const : state === 'error' ? 'failed' as const : state === 'working' ? 'working' as const : 'idle' as const,
        label: taskLabelOf(item),
        startedAt: item.startedAt ?? firstSeenAt.current.get(item.id) ?? 0,
      };
    }));
  });
  useEffect(() => () => publishLiveSessions([]), []);
  // One session that is connected proves the host answers, whatever happened to the others.
  const hostReached = activeTargetId !== 'local' && scopedSessions.some((item) => item.running && item.connectionState === 'connected');
  const lostSession = hostReached ? undefined : scopedSessions.find((item) => item.connectionState === 'disconnected' || item.connectionState === 'unknown');
  const hostIssueDetail = activeTargetId === 'local' || hostReached ? ''
    : lostSession ? t(lostSession.connectionState === 'unknown' ? 'sessions.sshUnknown' : 'sessions.sshConnectionLostHint')
      : hostFailure?.targetId === activeTargetId ? hostFailure.detail : '';
  useEffect(() => {
    if (hostReached) setHostFailure((current) => current?.targetId === activeTargetId ? null : current);
  }, [hostReached, activeTargetId]);
  useEffect(() => {
    onHostIssue?.(hostIssueDetail ? { targetId: activeTargetId, detail: hostIssueDetail } : null);
  }, [onHostIssue, activeTargetId, hostIssueDetail]);
  useEffect(() => {
    onRailLayout?.({ docked: showRail, focus: focusMode });
  }, [onRailLayout, showRail, focusMode]);
  if (sessionTitleRef) sessionTitleRef.current = (id) => {
    const row = sessions.find((item) => item.id === id) ?? conversationRows.find((item) => item.id === id);
    return row ? stableTitle(taskTitle(row)) : '';
  };
  // The shell lays the sidebar out as a column of the stored width, which stays when another page opens.
  useEffect(() => {
    railHost?.closest<HTMLElement>('.shell')?.style.setProperty('--rail-w', `${railWidth}px`);
  }, [railHost, railWidth]);
  // Narrow-viewport switcher button still reflects whether any background session needs attention.
  const narrowAttentionCount = hostRailSessions.filter((item) => item.bucket === 'attention' && !(sessionsShown && item.session.id === selectedId)).length;
  const narrowSwitcherLabel = narrowAttentionCount > 0
    ? t('sessions.narrowSwitcherAttention', { count: scopedSessions.length, attention: narrowAttentionCount })
    : t('sessions.narrowSwitcherLabel', { count: scopedSessions.length });
  function selectSession(id: string, focusTerminal = true) {
    pendingCrossActionRef.current = null;
    if (focusTerminal) setNarrowRailOpen(false);
    setWorktreeMenuOpen(false);
    setNewDialogOpen(false);
    showSession(id);
    if (!focusTerminal) return;
    const origin = document.activeElement;
    requestAnimationFrame(() => {
      // The frame can run after a menu or dialog has taken the keyboard, or after the user has
      // moved into a text field such as the quick input; it must not take either back.
      if (selectedIdRef.current === id && !popupOwnsFocus() && !keyboardMovedToField(origin)) focusSession(id);
    });
  }

  /** Members run on this computer, whichever host the list shows. */
  function showTeamSession(sessionId: string) {
    setNarrowRailOpen(false);
    if (activeTargetId === 'local') selectSession(sessionId, !acpStore.has(sessionId));
    else jumpToSessionAcrossHosts({ sessionId, targetId: 'local', focusTerminal: !acpStore.has(sessionId) });
  }

  useEffect(() => {
    if (railDocked || !showRail || !active || launcherOpen) setNarrowRailOpen(false);
  }, [railDocked, showRail, active, launcherOpen]);

  useEffect(() => {
    if (!narrowRailOpen) return;
    const frame = requestAnimationFrame(() => {
      const popover = narrowPopoverRef.current;
      if (!popover) return;
      // A rename or a click inside the drawer may already have taken focus.
      if (popover.contains(document.activeElement) || popover.querySelector('[data-session-rename-input]')) return;
      const target = popover.querySelector<HTMLElement>('[role="tab"][tabindex="0"]')
        ?? popover.querySelector<HTMLElement>('input, button:not(:disabled)');
      target?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [narrowRailOpen]);

  useLayoutEffect(() => {
    if (!narrowRailOpen) return;
    const positionPopover = () => {
      const trigger = narrowTriggerRef.current;
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      const pad = 8;
      const width = Math.min(320, Math.max(240, window.innerWidth - pad * 2));
      const left = Math.max(pad, Math.min(rect.left, window.innerWidth - width - pad));
      const top = Math.min(window.innerHeight - 120, rect.bottom + 6);
      const maxHeight = Math.max(180, Math.min(480, window.innerHeight - top - pad));
      setNarrowPopoverBox({ top, left, width, maxHeight });
    };
    positionPopover();
    window.addEventListener('resize', positionPopover);
    return () => window.removeEventListener('resize', positionPopover);
  }, [narrowRailOpen, scopedSessions.length]);

  useEffect(() => {
    if (!narrowRailOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (narrowTriggerRef.current?.contains(target) || narrowPopoverRef.current?.contains(target)) return;
      // Keep the drawer open while interacting with portaled row menus, popovers, or modal dialogs.
      if (target instanceof Element && target.closest('[data-workbench-menu], [data-workbench-popover="open"], [role="menu"], dialog[open]')) return;
      setNarrowRailOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      // Let inner menus, inline rename, search clear, or open dialogs consume Escape first.
      if (menu || renamingSessionId) return;
      if (document.querySelector('[data-workbench-menu], dialog[open]')) return;
      event.preventDefault();
      event.stopPropagation();
      setNarrowRailOpen(false);
      narrowTriggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [narrowRailOpen, menu, renamingSessionId]);

  const emptyLauncherVisible = launcherOpen && !(newDialogOpen && scopedSessions.length > 0);
  useEffect(() => {
    if (!emptyLauncherVisible) setQuickError(null);
  }, [emptyLauncherVisible]);
  const terminalToolKey = useMemo(() => terminalTools.map((item) => item.id).join('|'), [terminalTools]);
  useEffect(() => {
    if (!emptyLauncherVisible || !active || !nativeAvailable || activeRemoteTarget) {
      if (!emptyLauncherVisible || activeRemoteTarget) setLauncherRecentHistory([]);
      return;
    }
    let alive = true;
    const toolIds = new Set(terminalTools.map((item) => item.id));
    void native.listHistorySessions({ limit: 16 }).then((result) => {
      if (!alive || !Array.isArray(result)) return;
      const items = result
        .filter((item) => item.nativeId && toolIds.has(item.toolId))
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
        .slice(0, 4);
      setLauncherRecentHistory(items);
    }).catch(() => {});
    return () => { alive = false; };
  }, [emptyLauncherVisible, active, activeRemoteTarget, terminalToolKey]);

  function recentProjectChoice(project: LauncherQuickProject) {
    const host = project.isRemote ? activeTargetId : 'local';
    const workspace = (project.isRemote ? 'remote:' : 'project:') + project.id;
    const choice = readProjectChoice(host, workspace);
    const toolId = choice?.tool ?? project.preferredTool ?? effectiveLaunchToolId;
    const tool = terminalTools.find(item => item.id === toolId);
    const supportsAcp = !!tool?.acp && tool.acp.state !== 'unsupported';
    const interaction = choice?.interaction ?? (supportsAcp ? launchInteraction(tool, launchSettings, { remote: project.isRemote }) : 'terminal');
    return { ...project, toolId, toolName: tool?.name ?? toolId, interaction, workspace, remembered: !!choice,
      mode: preferredLaunchMode(launchSettings, 'project', launchYoloSupport(tool, interaction).available),
      unavailable: !tool || (interaction === 'acp' && !supportsAcp) };
  }

  const launcherRecentProjects = useMemo<LauncherQuickProject[]>(() => {
    if (activeRemoteTarget) {
      return availableRemoteProjects.slice(0, 4).map((project) => ({
        id: project.id,
        name: project.name,
        path: project.path,
        preferredTool: project.preferredTool ?? null,
        isRemote: true,
      })).map(recentProjectChoice);
    }
    return [...availableProjects]
      .filter((project) => !project.workspaceBacked && !!project.path)
      .sort((a, b) => (b.lastOpened ?? 0) - (a.lastOpened ?? 0))
      .slice(0, 4)
      .map((project) => ({
        id: project.id,
        name: project.name,
        path: project.path!,
        preferredTool: project.preferredTool ?? null,
        isRemote: false,
      })).map(recentProjectChoice);
  }, [activeRemoteTarget, activeTargetId, availableRemoteProjects, availableProjects, terminalTools, launchSettings, choiceVersion, effectiveLaunchToolId]);

  async function launchQuickProject(project: LauncherQuickProject, fallback?: 'terminal') {
    if (launchingNew || newLaunchPending.current || quickBusyId) return;
    const selected = recentProjectChoice(project);
    const { toolId, workspace } = selected;
    const tool = terminalTools.find((item) => item.id === toolId);
    if (!tool || selected.unavailable || selected.interaction !== project.interaction || toolId !== project.toolId) {
      setWorkspaceValue(workspace);
      setBusinessSelection(null);
      setLaunchToolId(toolId);
      setInteractionChoice(selected.interaction);
      setChoiceVersion(version => version + 1);
      setDialogError(t('sessions.launchUnavailable'));
      return;
    }
    const generation = launcherGeneration.current;
    const stillCurrent = () => generation === launcherGeneration.current && launchSelection.current.open;
    newLaunchPending.current = true;
    setQuickBusyId(`project:${project.id}`);
    setQuickError(null);
    setActionError('');
    setNotice('');
    let chosenInteraction: 'acp' | 'terminal' = 'terminal';
    try {
      let { settings, unread } = await launchSettingsReady();
      const unreadNote = unread ? t('home.launcher.settingsUnreadMode') : '';
      if (unreadNote) setNotice(unreadNote);
      if (settings && settings.selected !== 'workbench') {
        const updated = await native.setPreferredTerminal('workbench').catch(() => null);
        if (updated) { setLaunchSettings(updated); settings = updated; }
      }
      if (!stillCurrent()) return;
      const interaction = fallback ?? selected.interaction;
      chosenInteraction = interaction;
      const targetHost = project.isRemote ? activeTargetId : 'local';
      if (interaction === 'acp' && !await ensureAcpDependency(tool, targetHost, stillCurrent)) return;
      if (!stillCurrent()) return;
      const yoloOk = launchYoloSupport(tool, interaction).available;
      // The row names the mode; the newest settings can only make it stricter.
      const mode = cappedLaunchMode(project.mode ?? 'normal', preferredLaunchMode(settings, 'project', yoloOk));
      const storedAcp = settings ? (!settings.interactionError && settings.interaction === 'acp') : savedInteraction === 'acp';
      const quickEnv = normalizeEnvironmentSelection(launchEnvRef.current);
      const request: LaunchRequest = {
        toolId,
        projectId: project.isRemote ? `remote:${project.id}` : project.id,
        sessionId: null,
        ...(project.isRemote ? { remoteIntent: { kind: 'new' as const } } : {}),
        mode,
        directory: project.isRemote ? null : project.path,
        worktreeIntent: 'given',
        ...(selected.remembered || interaction === 'acp' || storedAcp || fallback === 'terminal' ? { interaction } : {}),
        ...(interaction === 'acp' ? { acpProtocol: defaultAcpProtocol(tool) } : {}),
        ...(quickEnv ? { environment: quickEnv } : {}),
      };
      const result = await native.launchCli(request);
      const warnings = launchResultWarnings(result);
      if (warnings.length) setNotice(noticeLines(unreadNote, ...warnings));
      const opened = await adoptLaunchResult(result);
      if (opened) {
        onFailure(null);
        setNewDialogOpen(false);
        selectPendingSession(opened, result.projectId);
        const listed = await native.listWorkbenchSessions().catch(() => sessionsRef.current);
        if (Array.isArray(listed)) applyListedSessions(listed);
        return;
      }
      setNotice(noticeLines(t(result.status === 'desktop_requested' ? 'sessions.desktopOpened' : 'sessions.externalOpened'), unreadNote, ...warnings));
    } catch (value) {
      const stage = extractLaunchStage(value);
      const canFallbackTerminal = chosenInteraction === 'acp'
        && stage !== 'configuration'
        && stage !== 'skills'
        && stage !== 'project_directory';
      setQuickError({
        message: formatFailure(value, t('sessions.launchFailed'), t('sessions.failureHint')),
        stage,
        toolId,
        fallbackProject: canFallbackTerminal ? project : undefined,
      });
    } finally {
      newLaunchPending.current = false;
      setQuickBusyId(null);
    }
  }

  function quickSessionMode(session: HistorySession) {
    const descriptor = terminalTools.find(item => item.id === session.toolId);
    return recentResumePlan(descriptor, launchSettings, session).mode;
  }

  async function resumeQuickHistorySession(session: HistorySession) {
    if (launchingNew || newLaunchPending.current || quickBusyId) return;
    const descriptor = terminalTools.find((item) => item.id === session.toolId);
    newLaunchPending.current = true;
    setQuickBusyId(`session:${session.id}`);
    setQuickError(null);
    setActionError('');
    setNotice('');
    try {
      let { settings, unread } = await launchSettingsReady();
      const unreadNote = unread ? t('home.launcher.settingsUnreadMode') : '';
      if (unreadNote) setNotice(unreadNote);
      if (settings && settings.selected !== 'workbench') {
        const updated = await native.setPreferredTerminal('workbench').catch(() => null);
        if (updated) { setLaunchSettings(updated); settings = updated; }
      }
      // The row names the mode; the newest settings can only make it stricter.
      const { request, mode } = recentResumePlan(descriptor, settings, session, quickSessionMode(session));
      if (request?.interaction === 'acp' && !await ensureAcpDependency(descriptor, 'local', () => launchSelection.current.open && launchSelection.current.host === activeTargetId)) return;
      const quickResumeEnv = normalizeEnvironmentSelection(launchEnvRef.current);
      const result = request
        ? await native.launchCli({ ...request, ...(quickResumeEnv ? { environment: quickResumeEnv } : {}) })
        : await native.resumeHistorySession(session.id, mode, undefined, undefined, quickResumeEnv);
      const warnings = launchResultWarnings(result);
      if (warnings.length) setNotice(noticeLines(unreadNote, ...warnings));
      const opened = await adoptLaunchResult(result);
      if (opened) {
        onFailure(null);
        setNewDialogOpen(false);
        selectPendingSession(opened, result.projectId);
        const listed = await native.listWorkbenchSessions().catch(() => sessionsRef.current);
        if (Array.isArray(listed)) applyListedSessions(listed);
        return;
      }
      setNotice(noticeLines(t(result.status === 'desktop_requested' ? 'sessions.desktopOpened' : 'sessions.externalOpened'), unreadNote, ...warnings));
    } catch (value) {
      setQuickError({ message: formatFailure(value, t('sessions.launchFailed'), t('sessions.failureHint')) });
    } finally {
      newLaunchPending.current = false;
      setQuickBusyId(null);
    }
  }
  /**
   * The rail is memoised, so its handlers must keep their identity: the latest ones live in a
   * ref and the props forward to them.
   */
  const railHandlers = useRef<RailHandlers>({
    onOpenCompare: () => {},
    onFocusCompare: () => {},
    onSelect: () => {},
    onOpenTeam: () => {},
    onCreateTeam: () => {},
    onFocusTeamGrid: () => {},
    onRecoverTeam: () => {},
    onCloneTeam: () => {},
    onDeleteTeam: () => {},
    onStartMember: () => {},
    onNewSession: () => {},
    onNewSessionForProject: () => {},
    onOpenMenu: () => {},
    onRemove: () => {},
    onClearEnded: () => {},
    onClearArchived: () => {},
    onBatchArchive: () => {},
    onToggleSlim: () => {},
    onToggleProjectGroup: () => {},
    onReorder: () => {},
    onCommitRename: () => {},
    onCancelRename: () => {},
  });
  railHandlers.current = {
    onOpenCompare: openCompare,
    onFocusCompare: focusCompareGroupInGrid,
    onSelect: selectSession,
    onOpenTeam: openTeam,
    onCreateTeam: () => openTeamForm(),
    onFocusTeamGrid: focusTeamInGrid,
    onRecoverTeam: (teamId, memberIds) => {
      void recoverTeamSessions(teamId, memberIds).catch((error) => {
        setActionError(formatFailure(error, t('sessions.teamActionFailed'), ''));
      });
    },
    onCloneTeam: (team) => { void cloneTeamToLaunch(team); },
    onDeleteTeam: (team) => { void deleteTeamHistoryFromRail(team); },
    onStartMember: startListedMember,
    onNewSession: () => { setNarrowRailOpen(false); openNewSessionDialog(); },
    onNewSessionForProject: (prefill) => { setNarrowRailOpen(false); openNewSessionDialog(prefill); },
    onOpenMenu: openRowMenu,
    onRemove: (session) => { void endSession(session); },
    onClearEnded: () => { void clearRailGroup('endedSessions'); },
    onClearArchived: () => { void clearRailGroup('archivedSessions'); },
    onBatchArchive: batchArchiveSessions,
    onToggleSlim: toggleRail,
    onToggleProjectGroup: toggleProjectGroup,
    onReorder: reorderSessions,
    onCommitRename: commitRenameSession,
    onCancelRename: () => setRenamingSessionId(null),
  };
  const railSelect = useCallback((id: string, focusTerminal?: boolean) => railHandlers.current.onSelect(id, focusTerminal), []);
  const railOpenCompare = useCallback((groupId: string) => railHandlers.current.onOpenCompare(groupId), []);
  const railFocusCompare = useCallback((groupId: string) => railHandlers.current.onFocusCompare(groupId), []);
  const railOpenTeam = useCallback((teamId: string, memberId?: string) => railHandlers.current.onOpenTeam(teamId, memberId), []);
  const railCreateTeam = useCallback(() => railHandlers.current.onCreateTeam(), []);
  const railFocusTeamGrid = useCallback((teamId: string, sessionIds: string[]) => railHandlers.current.onFocusTeamGrid(teamId, sessionIds), []);
  const railRecoverTeam = useCallback((teamId: string, memberIds?: string[]) => railHandlers.current.onRecoverTeam(teamId, memberIds), []);
  const railCloneTeam = useCallback((team: TeamListItem) => railHandlers.current.onCloneTeam(team), []);
  const railDeleteTeam = useCallback((team: TeamListItem) => railHandlers.current.onDeleteTeam(team), []);
  const railStartMember = useCallback((teamId: string, memberId: string) => railHandlers.current.onStartMember(teamId, memberId), []);
  const railReadSessions = useCallback(() => setReload((value) => value + 1), []);
  const toggleArchivedTeamsCollapsed = useCallback(() => setArchivedTeamsCollapsed((current) => !current), []);
  const railNewSession = useCallback(() => railHandlers.current.onNewSession(), []);
  const railNewSessionForProject = useCallback((prefill: RailProjectPrefill) => railHandlers.current.onNewSessionForProject(prefill), []);
  const railOpenMenu = useCallback((session: WorkbenchSession, x: number, y: number, trigger?: HTMLElement | null) => railHandlers.current.onOpenMenu(session, x, y, trigger ?? null), []);
  const railRemove = useCallback((session: WorkbenchSession) => railHandlers.current.onRemove(session), []);
  const railClearEnded = useCallback(() => railHandlers.current.onClearEnded(), []);
  const railClearArchived = useCallback(() => railHandlers.current.onClearArchived(), []);
  const railBatchArchive = useCallback((targets: WorkbenchSession[], archive: boolean) => railHandlers.current.onBatchArchive(targets, archive), []);
  const railToggleSlim = useCallback(() => railHandlers.current.onToggleSlim(), []);
  const railToggleProjectGroup = useCallback((groupKey: string) => railHandlers.current.onToggleProjectGroup(groupKey), []);
  const railReorder = useCallback((group: string, ids: string[]) => railHandlers.current.onReorder(group, ids), []);
  const railCommitRename = useCallback((id: string, name: string) => railHandlers.current.onCommitRename(id, name), []);
  const railCancelRename = useCallback(() => railHandlers.current.onCancelRename(), []);
  const openNativeIdsByKey = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const [id, summary] of conversations.entries()) {
      if (!acpIsLive(summary)) continue;
      const snap = acpStore.get(id)?.snapshot;
      const nativeId = snap?.nativeSessionId;
      if (!nativeId) continue;
      const key = `${acpHostScopeKey(summary, snap)}\0${summary.toolId}`;
      let set = map.get(key);
      if (!set) {
        set = new Set<string>();
        map.set(key, set);
      }
      set.add(nativeId);
    }
    return map;
  }, [conversations, remoteProjects, acpStore]);
  /** Teams run on this computer. Elsewhere only the way to them is listed. */
  const railTeams = useMemo<TeamListItem[]>(
    () => activeTargetId === 'local' ? teams : teams.map((team) => ({ ...team, members: [] })), [teams, activeTargetId]);
  // A session that is not listed is only gone when both lists answered and nothing is being restored.
  const sessionsRead: SessionsRead = !nativeAvailable ? 'known'
    : listError || (acpListFailed && !acpListReady) ? 'failed'
      : !sessionsListed || !acpListReady || !restoreListReady || restoreRows.some((row) => row.stage !== 'failed') ? 'loading' : 'known';

  const hydrateRecoveredTeamReportsRef = useRef(hydrateRecoveredTeamReports);
  hydrateRecoveredTeamReportsRef.current = hydrateRecoveredTeamReports;

  // Optional startup auto-resume for teams interrupted by the last app exit.
  // Strictly gated by BOTH agentTeamsEnabled and agentTeamsAutoResume, running at most once per app session.
  // Uses component-level mountedRef (not effect-local alive) so React StrictMode double-invoke or
  // transient dependency updates never drop hydration/feedback for an in-flight recovery request.
  useEffect(() => {
    if (!nativeAvailable || !agentTeamsEnabled || !agentTeamsAutoResume) return;
    if (!sessionsListed || !acpListReady || !restoreListReady || restoring) return;
    if (autoResumeTeamsAttempted.current) return;
    autoResumeTeamsAttempted.current = true;
    void agentTeam.autoResumePending().then(async (reports) => {
      if (!Array.isArray(reports) || reports.length === 0) return;
      if (!mountedRef.current) return;
      await hydrateRecoveredTeamReportsRef.current(reports);
      if (!mountedRef.current) return;
      const resumedReports = reports.filter(
        (report) => report.recovered.length > 0 || report.degradedToFresh.length > 0,
      );
      const failedReports = reports.filter((report) => report.failed.length > 0);
      const listFormatter = new Intl.ListFormat(i18n.language);
      if (resumedReports.length > 0) {
        const resumedNames = resumedReports.map((report) => report.teamName).filter(Boolean);
        const partialFailureCount = failedReports.reduce((sum, report) => sum + report.failed.length, 0);
        if (resumedNames.length > 0) {
          const summary = i18n.t('sessions.teamAutoResumeNotice', {
            count: resumedNames.length,
            names: listFormatter.format(resumedNames),
          });
          setNotice(
            partialFailureCount > 0
              ? noticeLines(summary, i18n.t('sessions.teamAutoResumePartialFailure', { count: partialFailureCount }))
              : summary,
          );
        }
      } else if (failedReports.length > 0) {
        const failedNames = failedReports.map((report) => report.teamName).filter(Boolean);
        setActionError(i18n.t('sessions.teamAutoResumeFailed', {
          count: failedReports.length,
          names: listFormatter.format(failedNames.length > 0 ? failedNames : failedReports.map((report) => report.teamId)),
        }));
      }
    }).catch((error) => {
      if (!mountedRef.current) return;
      setActionError(formatFailure(error, i18n.t('sessions.teamActionFailed'), ''));
    });
  }, [agentTeamsEnabled, agentTeamsAutoResume, sessionsListed, acpListReady, restoreListReady, restoring]);

  const localSessionsById = useMemo<ReadonlyMap<string, WorkbenchSession>>(() => {
    const map = new Map<string, WorkbenchSession>();
    for (const item of sessions) map.set(item.id, item);
    for (const item of conversationRows) map.set(item.id, item);
    return map;
  }, [sessions, conversationRows]);

  const teamCleanupPort = useMemo<WorktreeCleanupPort>(() => ({
    inspect: (path) => native.inspectWorktreeCleanup(path, null),
    remove: (path, confirm, expected) => native.cleanupWorktree(path, confirm, expected),
    closeSession: async (id) => {
      if (acpStore.has(id)) await acp.close(id);
      else await native.closeWorkbenchSession(id);
      setReload((value) => value + 1);
    },
  }), [acpStore]);

  const railGroups = useMemo(() => groupRailSessions(railSessions, {
    teams: agentTeamsEnabled ? railTeams : [],
    collapsedTeams,
    archivedTeamsCollapsed,
    sessionsRead,
    compareGroups,
    collapsedCompareGroups,
    // They run on this computer.
    closedComparisons: activeTargetId === 'local' ? { collapsed: closedComparesCollapsed, openId: comparedGroup?.id ?? null, read: sessionsRead } : undefined,
    sessionIds: scopedSessions.map((item) => item.id),
    endedCollapsed,
    archivedCollapsed,
    collapsedProjects,
    narrow: false,
    search: railSearch,
    filter: railStatusFilter,
    selectedId,
  }), [railSessions, agentTeamsEnabled, railTeams, collapsedTeams, archivedTeamsCollapsed, compareGroups, collapsedCompareGroups, closedComparesCollapsed, comparedGroup?.id, scopedSessions, activeTargetId, sessionsRead, endedCollapsed, archivedCollapsed, collapsedProjects, railSearch, railStatusFilter, selectedId]);
  const railGroupsRef = useRef(railGroups);
  railGroupsRef.current = railGroups;
  switchableSessionIdsRef.current = railGroups.renderedIds;
  const railInboxSlot = globalInboxItems.length > 0 ? <GlobalInboxTrigger
    open={inboxOpen}
    compact
    items={globalInboxItems}
    onToggle={toggleInbox}
  /> : null;
  // Keep cross-host projections off the streaming path until Handoff is opened.
  const taskEntries: TaskEntry[] = [];
  if (handoffSourceId !== undefined) {
    const seen = new Set<string>();
    for (const session of [...sessions, ...conversationRows]) {
      if (seen.has(session.id)) continue;
      seen.add(session.id);
      const remote = remoteProjects.find(row => 'remote:' + row.id === session.projectId);
      const hostId = libraryHostId(session.projectId, remoteProjects) ?? session.targetId ?? '';
      const target = remoteTargets.find(host => host.id === hostId);
      taskEntries.push({
        session,
        hostId,
        host: hostId === 'local' ? t('sessions.inboxHostLocal') : target?.name || session.hostLabel || hostId || 'SSH',
        available: hostId === 'local' || Boolean(remoteSshEnabled && target?.enabled && remote),
        title: stableTitle(taskTitle(session)),
        project: remote?.name ?? railPlaceOf(session),
        tool: toolName(session),
        branch: gitContexts.get(session.id)?.branch,
        task: taskStateFor(taskEvidenceOf(session)),
        state: taskLabelOf(session),
        archived: isSessionArchived(session, archivedIds),
        unread: unreadIds.has(session.id),
        snapshot: acpStore.get(session.id)?.snapshot,
      });
    }
  }
  const rail = <SessionRail sessions={railSessions} hostSessions={hostRailSessions} inboxCount={globalInboxItems.length} inboxOpen={inboxOpen} onToggleInbox={toggleInbox} total={scopedSessions.length} inboxSlot={railInboxSlot} statusFilter={railStatusFilter} onStatusFilterChange={setRailStatusFilter} onBatchArchive={railBatchArchive} grouped={railGroups} onToggleProjectGroup={railToggleProjectGroup} agentTeamsEnabled={agentTeamsEnabled} teams={agentTeamsEnabled ? railTeams : undefined} openTeamId={stageView.kind === 'team' ? stageView.teamId ?? teams[0]?.id ?? null : null} teamStarts={teamStarts} sessionsRead={sessionsRead} onReadSessions={railReadSessions} onOpenTeam={railOpenTeam} onCreateTeam={agentTeamsEnabled && terminalTools.length > 0 ? railCreateTeam : undefined} onToggleTeam={toggleTeamCollapsed} onToggleArchivedTeams={toggleArchivedTeamsCollapsed} onFocusTeamGrid={railFocusTeamGrid} onRecoverTeam={railRecoverTeam} onCloneTeam={railCloneTeam} onDeleteTeam={railDeleteTeam} onStartMember={railStartMember} compareGroups={compareGroups} onToggleCompareGroup={toggleCompareGroupCollapsed} onToggleClosedComparisons={toggleClosedCompares} openCompareId={stageView.kind === 'compare' ? stageView.groupId : null} onOpenCompareSummary={railOpenCompare} onFocusCompareGroup={railFocusCompare} onNewSessionForProject={railNewSessionForProject} renamingSessionId={renamingSessionId} onCommitRename={railCommitRename} onCancelRename={railCancelRename} running={runningCount} ended={endedCount} search={railSearch} selectedId={sessionsShown ? selectedId : null} narrow={false} slim={railDocked && railSlim} docked={railDocked} drawer={!railDocked} busy={!!busy} canLaunch={terminalTools.length > 0}
    onToggleEnded={toggleEndedCollapsed} onToggleArchived={toggleArchivedCollapsed} onSearch={setRailSearch} onSelect={railSelect} scrollMemory={railScroll} onNewSession={railNewSession} onOpenMenu={railOpenMenu} onRemove={railRemove} onClearEnded={railClearEnded} onClearArchived={railClearArchived} onToggleSlim={railToggleSlim} onReorder={railReorder} />;

  const narrowSwitcher = !railDocked && showRail && (
    <div className={styles.narrowSwitcherGroup} data-narrow-session-switcher="">
      <button
        ref={narrowTriggerRef}
        type="button"
        className={styles.narrowSwitcherBtn}
        data-narrow-session-trigger=""
        data-attention={narrowAttentionCount > 0 || undefined}
        aria-haspopup="dialog"
        aria-expanded={narrowRailOpen}
        aria-label={narrowSwitcherLabel}
        title={narrowSwitcherLabel}
        onClick={() => setNarrowRailOpen((value) => !value)}
      >
        {narrowAttentionCount > 0 && <SessionActivityIcon tone="bell" slot="stage" className={styles.narrowSwitcherDot} />}
        <span className={styles.narrowSwitcherCount}>{scopedSessions.length}</span>
        <Icon name="chevronDown" size={11} className={styles.narrowSwitcherCaret} />
      </button>
      {terminalTools.length > 0 && (
        <button
          type="button"
          className={styles.narrowNewBtn}
          data-narrow-new-session=""
          aria-label={t('sessions.newSession')}
          title={`${t('sessions.newSession')} (${altLabel}+N)`}
          aria-keyshortcuts="Alt+N"
          onClick={() => { setNarrowRailOpen(false); openNewSessionDialog(); }}
        >
          <Icon name="plus" size={13} />
        </button>
      )}
      {narrowRailOpen && active && !launcherOpen && createPortal(
        <div
          ref={narrowPopoverRef}
          className={styles.narrowRailPopover}
          data-narrow-session-popover=""
          data-workbench-popover="open"
          role="dialog"
          aria-label={t('sessions.narrowSwitcherTitle')}
          style={narrowPopoverBox ?? { top: 0, left: -10000 }}
        >
          {rail}
        </div>,
        document.body,
      )}
    </div>
  );
  const inboxTrigger = globalInboxItems.length > 0 && ((!railDocked && !narrowRailOpen) || (railDocked && railSlim) || focusMode) && (
    <GlobalInboxTrigger
      open={inboxOpen}
      compact={tightFrame || compactFrame}
      items={globalInboxItems}
      onToggle={toggleInbox}
    />
  );
  const stageFrame: StageFrame = {
    active, chrome: stageWindowChrome, switcher: narrowSwitcher, inbox: inboxTrigger,
    captionSlotRef: wideShell ? captionSlotRef : undefined,
  };
  // Behind another view the session title bar leaves the switcher and the caption buttons to the one in front.
  const sessionFrame: StageFrame = sessionsShown
    ? { ...stageFrame, captionSlotRef: launcherOpen ? undefined : stageFrame.captionSlotRef }
    : { active, chrome: stageWindowChrome };

  return <div ref={rootRef} className={styles.root} data-focus-mode={focusMode || undefined} data-empty={(showEmpty && !listError) || undefined} data-launcher-open={launcherOpen || undefined} data-stage-view={stageView.kind} data-narrow={narrowFrame || undefined} data-compact={compactFrame || undefined} data-tight={tightFrame || undefined} data-rail-docked={railDocked || undefined} data-rail-slim={(railDocked && railSlim) || undefined}>
    {(focusMode || (showEmpty && !listError)) && <h1 className={styles.srOnly} tabIndex={-1}>{t('common.pages.sessions.title')}</h1>}
    {listError && <div className={styles.banner} role="alert"><div className={styles.bannerCopy}><strong>{t('sessions.listFailed')}</strong><p>{listError}</p></div><Button size="sm" onClick={() => setReload((value) => value + 1)}>{t('sessions.retry')}</Button></div>}

    <div className={styles.layout}>

      {/* One display preference feeds both the terminal and the conversation: the stage
          publishes the size, the reading line height and the wheel speed as inherited
          custom properties, so a change reaches the ACP pane without a re-open (R16). */}
      <section ref={stageRef} className={styles.stage} style={{ '--term-font-size': `${fontSize}px`, ...acpDisplayVars(fontSize, density) } as CSSProperties} aria-label={t('sessions.stageLabel')}>
        {writeRecoveryNeeded && !stageSession && <div className={styles.banner} role="alert"><div className={styles.bannerCopy}><p>{t('common.remoteWrite.unknown')}</p></div><div className={styles.bannerActions}><Button size="sm" onClick={() => requestWriteRecovery(remoteTargetId)}>{t('common.remoteWrite.open')}</Button></div></div>}
        {failure && <div className={styles.banner} role="alert"><div className={styles.bannerCopy}><strong>{t('sessions.launchFailed')}</strong><p>{failure.detail}</p><p>{t('sessions.failureHint')}</p></div><div className={styles.bannerActions}><Button variant="primary" size="sm" icon={<Icon name="refresh" size={14} />} onClick={() => void retry()} disabled={retrying}>{retrying ? t('sessions.loading') : t('sessions.retry')}</Button><Button size="sm" onClick={() => onFailure(null)}>{t('sessions.dismissBanner')}</Button></div></div>}
        {actionError && <div className={styles.banner} role="alert"><div className={styles.bannerCopy}><p>{actionError}</p></div><IconButton size="sm" icon={<Icon name="close" size={14} />} onClick={() => setActionError('')} aria-label={t('common.dismissError')} /></div>}
        {restoreError && <div className={styles.banner} role="alert"><div className={styles.bannerCopy}><p>{restoreError}</p></div><Button size="sm" disabled={restoring} onClick={() => void restoreLocalSessions()}>{t('sessions.retryRestore')}</Button></div>}
        {restoreRows.length > 0 && <div className={styles.restoreQueue} role="group" tabIndex={0} aria-label={t('sessions.restoreQueueLabel')} data-restore-queue={restoreRows.length}>
          <div className={styles.restoreQueueHead}>
            <span>{t('sessions.restoreQueueLabel')}<span className={styles.restoreQueueCount}>{restoreRows.length}</span></span>
            <span className={styles.restoreQueueTools}>
              {restoreRows.filter((row) => row.stage === 'failed').length > 1 && <Button size="sm" variant="ghost" onClick={forgetFailedRestoreRows}>{t('sessions.dismissFailedRestores', { count: restoreRows.filter((row) => row.stage === 'failed').length })}</Button>}
              {!scopedSessions.length && terminalTools.length > 0 && <Button size="sm" icon={<Icon name="plus" size={13} />} onClick={() => openNewSessionDialog()}>{t('sessions.newSession')}</Button>}
            </span>
          </div>
          {restoreRows.map((row) => {
            const failed = row.stage === 'failed';
            const rowBusy = restoringIds.has(row.saved.id);
            return <div className={styles.restoreRow} key={row.saved.id} data-restore-row={row.saved.id} data-stage={row.stage}>
              <span className={styles.restoreRowIcon} aria-hidden="true"><ToolIcon toolId={row.saved.toolId} size={18} /></span>
              <div className={styles.restoreRowCopy}>
                <strong>{t('sessions.restorePending', { tool: tools.find(tool => tool.id === row.saved.toolId)?.name ?? row.saved.toolId })}</strong>
                <p className={styles.restoreRowPath} title={displayPath(row.saved.directory)}>{displayPath(row.saved.directory)}</p>
                <p className={styles.restoreRowStage} data-state={failed ? 'failed' : 'pending'} role={failed ? 'alert' : 'status'}>
                  {failed ? row.detail : row.stage === 'starting' ? t('sessions.restoreStarting') : row.stage === 'discovering' ? t('sessions.restoreDiscovering') : t('sessions.restoreQueued')}
                </p>
              </div>
              {failed
                ? <div className={styles.restoreRowActions}>
                  {row.candidates.length > 0 && <Button variant="primary" size="sm" disabled={rowBusy} onClick={() => { setRestoreChoice({ session: row.saved, detail: row.detail, candidates: row.candidates }); setRestoreChoiceError(''); }}>{t('sessions.chooseRestore')}</Button>}
                  <Button size="sm" disabled={rowBusy} icon={<Icon name="refresh" size={13} />} onClick={() => void retryRestoreRow(row)}>{t('sessions.retryRestore')}</Button>
                  {/* A conversation that did not come back (it may need a login first) can start
                      afresh in the same directory, or log in from a terminal there; the record
                      stays so the restore can be retried afterwards. */}
                  {row.saved.interaction === 'acp' && <>
                    <Button size="sm" disabled={rowBusy || !!busy} data-restore-reopen="" icon={<Icon name="plus" size={13} />} onClick={() => void launchInDirectory(restoreRowSession(row.saved), 'acp')}>{t('sessions.acpRestoreReopen')}</Button>
                    <Button size="sm" disabled={rowBusy || !!busy} data-restore-terminal="" icon={<Icon name="terminal" size={13} />} onClick={() => void launchInDirectory(restoreRowSession(row.saved), 'terminal')}>{t('sessions.acpRestoreTerminal')}</Button>
                  </>}
                  <Button size="sm" disabled={rowBusy} onClick={() => forgetRestoreRow(row.saved.id)}>{t('sessions.dismissRestore')}</Button>
                </div>
                // A row that is still waiting keeps a visible exit: a record native never answers
                // for must not become an operation the user cannot cancel.
                : <div className={styles.restoreRowActions}>
                  <span className={styles.restoreRowWait} aria-hidden="true" />
                  <IconButton size="sm" disabled={rowBusy} icon={<Icon name="close" size={13} />} onClick={() => forgetRestoreRow(row.saved.id)} aria-label={t('sessions.dismissRestore')} title={t('sessions.dismissRestore')} />
                </div>}
            </div>;
          })}
        </div>}
        {notice && <ToastPlacement anchor="bottom-center" local content={notice}><div className={styles.noticeToast} role="status" data-workbench-notice=""
          onMouseEnter={() => setNoticePaused(true)}
          onMouseLeave={() => setNoticePaused(false)}
          onFocus={() => setNoticePaused(true)}
          onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setNoticePaused(false); }}>
          <Icon name="info" size={14} />
          <p>{notice}</p>
          <IconButton size="sm" className={styles.noticeToastClose} icon={<Icon name="close" size={13} />} onClick={() => setNotice('')} aria-label={t('common.dismissError')} />
        </div></ToastPlacement>}
        {worktreeOps.map((operation) => {
          const failed = operation.stage === 'failed';
          const finished = failed || operation.stage === 'succeeded';
          const steps = worktreeSteps(operation);
          const stepLabel = (step: WorktreeStep) => t(step === 'creating' ? 'sessions.worktreeStepCreate' : step === 'preparing' ? 'sessions.worktreeStepPrepare' : 'sessions.worktreeStepStart');
          const setupFailed = failed && !!operation.worktreePath && worktreeCurrentStep(operation) === 'preparing';
          const repository = setupFailed ? operationRepository(operation) : null;
          const dismiss = () => setWorktreeOps((current) => current.filter((item) => item.operationId !== operation.operationId));
          return <div key={operation.operationId} className={styles.banner} data-tone={failed ? undefined : operation.stage === 'succeeded' ? 'success' : 'status'} data-worktree-op={operation.operationId} data-stage={operation.stage} role={failed ? 'alert' : 'status'}>
            <div className={styles.bannerCopy}>
              <div className={styles.worktreeOpHead}>
                <strong className={styles.worktreeOpTitle} title={operation.branch ?? undefined}><Icon name="gitWorktree" size={13} /><span>{operation.branch ?? t('sessions.worktreePlaceNew')}</span></strong>
                {/* The steps are a visual summary of the stage line below, which carries the words. */}
                <ol className={styles.worktreeSteps} aria-hidden="true">
                  {worktreeStepStates(operation).map((state, index) => <li key={steps[index]} data-state={state}>
                    <span className={styles.worktreeStepDot}>{state === 'done' ? <Icon name="check" size={8} /> : state === 'failed' ? <Icon name="close" size={8} /> : null}</span>
                    <span>{stepLabel(steps[index])}</span>
                  </li>)}
                </ol>
              </div>
              <div className={styles.worktreeOpLine}>
                <p>{failed && operation.error ? operation.error : worktreeStageText(operation)}</p>
                {operation.worktreePath && operation.stage !== 'succeeded' && <span className={styles.worktreeOpPath} title={displayPath(operation.worktreePath)}>{shortPath(displayPath(operation.worktreePath))}</span>}
              </div>
              {operation.copySummary && (operation.copySummary.copied.length > 0 || operation.copySummary.skipped.length > 0) && (() => {
                const copyStatusLabel = (status: string) => {
                  switch (status) {
                    case 'copied': return t('sessions.worktreeCopyStatusCopied');
                    case 'skipped_missing': return t('sessions.worktreeCopyStatusMissing');
                    case 'skipped_tracked': return t('sessions.worktreeCopyStatusTracked');
                    case 'skipped_unsafe': return t('sessions.worktreeCopyStatusUnsafe');
                    case 'failed': return t('sessions.worktreeCopyStatusFailed');
                    default: return status;
                  }
                };
                return (
                  <div className={styles.worktreeCopySummary} data-worktree-copy-summary="">
                    <div>
                      <span>{t('sessions.worktreeCopySummary', { copied: operation.copySummary.copied.length })}</span>
                      {operation.copySummary.skipped.length > 0 && (
                        <span> · {t('sessions.worktreeCopySkipped', { skipped: operation.copySummary.skipped.length })}</span>
                      )}
                    </div>
                    <ul className={styles.worktreeCopyDetails} data-worktree-copy-details="">
                      {operation.copySummary.copied.map((path) => (
                        <li key={`copied:${path}`} className={styles.worktreeCopyItem} data-copy-status="copied">
                          <code>{path}</code>
                          <span>{t('sessions.worktreeCopyStatusCopied')}</span>
                        </li>
                      ))}
                      {operation.copySummary.skipped.map((entry, idx) => (
                        <li key={`skipped:${entry.path}:${idx}`} className={styles.worktreeCopyItem} data-copy-status={entry.status}>
                          <code>{entry.path}</code>
                          <span>{copyStatusLabel(entry.status)}</span>
                          {entry.reason && <em className={styles.worktreeCopyReason}>{entry.reason}</em>}
                        </li>
                      ))}
                    </ul>
                  </div>
                );
              })()}
              {(operation.logs?.length ?? 0) > 0 && (
                <div className={styles.worktreeLogsBlock} data-worktree-logs="">
                  <button
                    type="button"
                    className={styles.worktreeLogsToggle}
                    aria-expanded={expandedWorktreeLogs.has(operation.operationId)}
                    onClick={() => setExpandedWorktreeLogs((cur) => toggleInSet(cur, operation.operationId, !cur.has(operation.operationId)))}
                  >
                    <Icon name={expandedWorktreeLogs.has(operation.operationId) ? 'chevronDown' : 'chevronRight'} size={11} />
                    <span>{t('sessions.worktreeLogsToggle', { count: operation.logs!.length })}</span>
                  </button>
                  {expandedWorktreeLogs.has(operation.operationId) && (
                    <pre className={styles.worktreeLogsPre}>{operation.logs!.join('\n')}</pre>
                  )}
                </div>
              )}
            </div>
            <div className={styles.bannerActions}>
              {operation.stage === 'succeeded' && operation.sessionId && operation.sessionId !== selectedId && sessions.some((item) => item.id === operation.sessionId) && <Button variant="primary" size="sm" icon={<Icon name="arrowRight" size={14} />} onClick={() => { const id = operation.sessionId!; dismiss(); selectPendingSession(id); }}>{t('sessions.worktreeOpOpenSession')}</Button>}
              {repository && <Button size="sm" variant="ghost" icon={<Icon name="pencil" size={13} />} onClick={() => openWorktreeSetup(repository)}>{t('sessions.worktreeEditPrepare')}</Button>}
              {failed && operation.worktreePath && <Button variant="primary" size="sm" icon={<Icon name="refresh" size={14} />} onClick={() => retryWorktreePrepare(operation)}>{setupFailed ? t('sessions.worktreeRetryPrepare') : t('sessions.worktreeRetryStart')}</Button>}
              {failed && operation.worktreePath && setupFailed && <Button size="sm" variant="secondary" data-worktree-skip-open="" icon={<Icon name="play" size={13} />} onClick={() => skipPrepareAndOpenWorktree(operation)}>{t('sessions.worktreeSkipPrepareOpen')}</Button>}
              {failed && operation.worktreePath && <Button size="sm" variant="ghost" data-worktree-clean-failed="" icon={<Icon name="trash" size={13} />} onClick={() => { dismiss(); void openWorktreeCloseFlow({ session: null, worktreePath: operation.worktreePath!, branch: operation.branch, cleanupOnly: true }); }}>{t('sessions.worktreeCleanFailed')}</Button>}
              {failed && !operation.worktreePath && <Button variant="primary" size="sm" icon={<Icon name="refresh" size={14} />} onClick={() => retryWorktreeCreate(operation)}>{t('sessions.worktreeRetryCreate')}</Button>}
              {finished && <IconButton size="sm" icon={<Icon name="close" size={14} />} aria-label={t('sessions.dismissBanner')} title={t('sessions.dismissBanner')} onClick={dismiss} />}
            </div>
          </div>;
        })}

        {mountedSessions.length > 0 && (() => {
          // Terminals stay mounted while the selection briefly points at a session the list has not
          // returned yet (a launch, a restore). Unmounting them would replay history into a fresh
          // xterm, and the replay's device queries would be answered into the running CLI.
          const current = stageSession;
          const currentIsAcp = !!current && !!conversationOf(current.id);
          const tone = current ? sessionTone(current) : 'ended';
          const title = current ? taskTitle(current) : '';
          const currentStateLabel = current ? taskLabelOf(current) : '';
          const currentCommand = current ? commandOf(current) : null;
          const currentTask = current ? taskStateOf(current) : 'unknown';
          const shownCommand = currentCommand && commandReplacesTask(currentTask) ? currentCommand : null;
          const badgeTone: SessionTone = shownCommand ? shownCommand.activityTone : tone;
          const git = current ? gitContexts.get(current.id) ?? null : null;
          // The repository lookup already knows the branch while the session's own reading is on its way.
          const gitLabel = git ? git.branch ?? git.commit ?? '' : (current && !current.projectId?.startsWith('remote:') ? lookupGitRoot(current.directory, gitRoots)?.branch ?? '' : '');
          const gitTitle = git ? [git.branch ? t('sessions.gitBranch', { name: git.branch }) : t('sessions.gitDetached', { commit: git.commit }), git.worktree ? t('sessions.gitWorktree', { name: git.worktree }) : '', git.repository ? t('sessions.gitRepository', { name: git.repository }) : ''].filter(Boolean).join(' · ') : '';
          const remote = !!current?.projectId?.startsWith('remote:');
          const remoteProject = remote ? remoteProjects.find((project) => `remote:${project.id}` === current?.projectId) : undefined;
          const remoteHost = remoteProject ? remoteTargets.find((target) => target.id === remoteProject.targetId) : undefined;
          const hostLabel = remote ? remoteHost?.name ?? 'SSH' : t('common.host.local');
          const stagePlace = current ? placeOf(current) : '';
          const worktrees = current?.id === gitTarget && worktreeAnchor === gitWorktrees?.anchor ? gitWorktrees?.trees ?? [] : [];
          const canSwitchWorktree = !!current && !remote && worktrees.length > 1;
          const { shown: shownTrees, matched: matchedTrees, hits: worktreeHits } = menuWorktrees(worktrees, worktreeQuery);
          const canOpenGitMenu = !!current && (remote || canSwitchWorktree || !!gitLabel);
          const review = current ? reviewStates.get(current.id) ?? null : null;
          const codeStatus = review?.remoteCheck ?? (current ? codeStatuses.get(current.id) ?? null : null);
          const codeStatusStale = !!current && (!!codeStatusUnknown.get(current.id) || !codeStatus || codeStatus.state !== 'ready');
          const reviewUnverified = !!current && review?.status === 'returned' && codeStatusReviews.get(current.id) !== reviewResultKey(review);
          const reviewView = remote && reviewBusy === current?.id ? { tone: 'pending', text: t('sessions.reviewRemoteChecking') } : remote && !review ? { tone: 'idle', text: t('sessions.reviewRemoteIdle') } : describeReview(review, codeStatus, codeStatusStale || reviewUnverified);
          const reviewWaiting = !!review && review.status === 'opening' && reviewClock - review.createdAt < REVIEW_UNKNOWN_MS;
          const reviewRetryable = !!review && !reviewWaiting && (review.status === 'rejected' || review.status === 'opening');
          const gitChipTitle = [current?.directory ? displayPath(current.directory) : stagePlace, gitTitle, t('sessions.gitScopeHint')].filter(Boolean).join('\n');
          const sshAbnormal = remote && !!current && (current.connectionState !== 'connected' || (!!current.remoteEndResult && current.remoteEndResult.outcome !== 'confirmed_absent'));
          const feedbackPanelTarget = feedback ? sessions.find(item => item.id === feedback.sessionId) ?? conversationRows.find(item => item.id === feedback.sessionId) ?? null : null;
          const feedbackPanelHere = !!feedback && (current?.id === feedback.sessionId
            || (activeTargetId === 'local' && !scopedSessions.some((item) => item.id === feedback.sessionId)));
          const currentCommandState = current && current.running && !currentIsAcp ? commandById.get(current.id) ?? null : null;
          const currentProgress = currentCommandState?.progress ?? null;
          const hasComposerDraft = !!current && !currentIsAcp && current.running && !composerOpen && !!(composerDrafts[current.id]?.trim());
          const currentInspector = current && currentIsAcp ? inspectorStates[current.id] : undefined;
          const currentInspectorOpen = currentInspector?.open ?? false;
          const currentChangesCount = currentInspector?.changesCount ?? currentInspector?.badgeCount ?? 0;
          const currentInspectorBadgeWarning = currentInspector?.badgeWarning ?? false;
          const currentInspectorDockedWidth = current && currentIsAcp
            ? Math.max(0, Math.round(currentInspector?.dockedWidth ?? 0))
            : 0;
          const currentSnap = current ? acpStore.get(current.id)?.snapshot : null;
          const currentIsEndpoint = Boolean(current && (currentSnap?.transport?.target === 'endpoint' || current.toolId === 'endpoint'));
          const currentIsLocal = Boolean(current && !remote && !currentIsEndpoint);
          const currentManagedLedger = currentIsLocal && current?.directory ? managedLedgerForDirectory(current.directory) : null;
          const showDeliveryBanner = Boolean(
            current
            && review?.status === 'returned'
            && !dismissedDeliveryKeys.has(reviewResultKey(review)),
          );
          const splitMeasuredWidth = canvasRef.current?.clientWidth || canvasWidth;
          const splitMeasuredHeight = canvasRef.current?.clientHeight || canvasHeight;
          const isVerticalSplit = effectiveGrid.effectiveTopology === '2v';
          const splitAxisSize = isVerticalSplit ? splitMeasuredHeight : splitMeasuredWidth;
          const splitMinPane = isVerticalSplit ? GRID_MIN_PANE_HEIGHT : GRID_MIN_PANE_WIDTH;
          const splitBounds = gridSplitRatioBounds(splitAxisSize, splitMinPane);
          const effectiveSplitRatio = clampGridRatio(gridLayout.ratio, splitAxisSize, splitMinPane);
          const splitStyle = split ? (isVerticalSplit ? {
            '--split-top': `${(effectiveSplitRatio * 100).toFixed(4)}fr`,
            '--split-bottom': `${((1 - effectiveSplitRatio) * 100).toFixed(4)}fr`,
            '--split-row-pct': `${(effectiveSplitRatio * 100).toFixed(4)}%`,
          } : {
            '--split-left': `${(effectiveSplitRatio * 100).toFixed(4)}fr`,
            '--split-right': `${((1 - effectiveSplitRatio) * 100).toFixed(4)}fr`,
            '--split-pct': `${(effectiveSplitRatio * 100).toFixed(4)}%`,
          }) as unknown as CSSProperties : undefined;
          return <div className={styles.window} hidden={!sessionsShown || launcherOpen || (!current && !feedbackPanelHere)} data-split={split ? 'true' : undefined} data-tone={tone}>
            {current && <StageHeader frame={sessionFrame} onDoubleClick={(event) => {
              // In a browser, double-clicking the bare title bar toggles focus mode. In the desktop
              // window this bar is the window's title bar, where a double-click maximizes instead.
              if (stageWindowChrome) return;
              if (!(event.target instanceof Element) || event.target.closest('button, a, input, [role="toolbar"], [data-stage-icon]')) return;
              setFocusMode((value) => !value);
            }}
              lead={<>
                <span className={styles.stageIcon} role="img" aria-label={toolName(current)} aria-description={currentStateLabel}
                  data-tone={badgeTone} data-stage-icon="" data-tauri-drag-region="false" data-window-drag-region="false"
                  title={[toolName(current), currentStateLabel, t('sessions.stageIconHint')].filter(Boolean).join(' · ')}
                  onDoubleClick={(event) => { event.stopPropagation(); toggleRail(); }}>
                  <ToolIcon toolId={current.toolId} size={18} />
                  {(!currentIsAcp || badgeTone !== 'live') && <SessionActivityIcon tone={badgeTone} slot="stage" className={styles.stageIconDot} />}
                </span>
                <div className={styles.identityText}>
                  <div className={styles.identityTitleRow}>
                    <h2 className={styles.stageTitle} title={title ? toolName(current) + ' · ' + stableTitle(title) : toolName(current)}>
                      {title ? <><ActivityGlyph sessionId={current.id} /><SessionTitle title={stableTitle(title)} /></> : toolName(current)}
                    </h2>
                  </div>
                  <div className={styles.identitySub}>
                    {/* The project opens Git and review actions, or copies the path when neither is available. */}
                    {canOpenGitMenu ? <span ref={worktreeSwitchRef} className={styles.worktreeSwitch} onKeyDown={worktreeMenuKeys}>
                      <button
                        ref={gitChipRef}
                        type="button"
                        className={styles.stageContextPill}
                        data-stage-git-chip=""
                        data-switch=""
                        aria-haspopup="menu"
                        aria-expanded={worktreeMenuVisible}
                        aria-label={[stagePlace, gitTitle, remote ? t('sessions.reviewGroup') : t('sessions.worktreeMenu')].filter(Boolean).join(' · ')}
                        title={remote ? [gitChipTitle, t('sessions.reviewGroup')].filter(Boolean).join('\n') : [gitChipTitle, t('sessions.worktreeMenu'), t('sessions.reviewGroup')].filter(Boolean).join('\n')}
                        disabled={!!busy}
                        onClick={() => { if (!worktreeMenuOpen) setGitReadSeq((seq) => seq + 1); setWorktreeMenuOpen(!worktreeMenuOpen); }}
                      >
                        {remote && <Icon name="server" size={12} className={styles.contextPillIcon} />}
                        <span className={styles.contextPillPath}><PathLabel text={stagePlace} /></span>
                        {gitLabel && <>
                          <span className={styles.contextPillSep} aria-hidden="true">·</span>
                          {git?.worktree && <Icon name="gitWorktree" size={11} className={styles.contextPillBranchIcon} />}
                          <span className={styles.contextPillBranch}>{gitLabel}</span>
                        </>}
                        <Icon name="chevronDown" size={11} className={styles.contextPillCaret} />
                      </button>
                      {worktreeMenuVisible && createPortal(<div ref={worktreeMenuRef} className={styles.worktreeMenu} data-workbench-popover="open" role="menu" aria-label={remote ? t('sessions.reviewGroupTitle') : t('sessions.worktreeMenu')} style={worktreeMenuBox ?? { top: 0, left: -10000 }}>
                        {(!remote || !!git) && <div className={styles.gitMenuHead} role="presentation">
                          <span className={styles.gitMenuGlyph}><Icon name={git?.worktree ? 'gitWorktree' : 'branch'} size={14} /></span>
                          <span className={styles.gitMenuIdentity}>
                            <strong title={gitLabel || undefined}>{git?.branch ?? (git?.commit ? t('sessions.reviewDetached') : gitLabel || t('sessions.reviewStatusUnknown'))}</strong>
                            <small>{[git?.repository ?? '', !git?.branch && git?.commit ? git.commit.slice(0, 7) : '', !codeStatusStale && codeStatus?.headOid ? codeStatus.headOid.slice(0, 7) : ''].filter(Boolean).filter((value, index, list) => list.indexOf(value) === index).join(' · ')}</small>
                          </span>
                          {current.directory && <button type="button" className={styles.gitMenuCopy} aria-label={t('sessions.copyPath')} title={displayPath(current.directory) + ' · ' + t('sessions.copyPath')} onClick={(event) => { event.stopPropagation(); void copySessionPath(current); }}><Icon name={copiedState === 'path' ? 'check' : 'folder'} size={13} /></button>}
                          {git?.branch && <button type="button" className={styles.gitMenuCopy} aria-label={t('sessions.copyBranch')} title={t('sessions.copyBranch')} onClick={(event) => { event.stopPropagation(); void writeClipboard(git.branch!).then((ok) => { if (ok) flashCopied('branch'); }); }}><Icon name={copiedState === 'branch' ? 'check' : 'copy'} size={13} /></button>}
                        </div>}
                        {remote && git && <span className={styles.reviewDivider} role="separator" />}
                        {!remote && <>
                          <div className={styles.worktreeMenuHead} role="presentation"><span>{t('sessions.worktreeSection')}</span>{worktreeListState === 'ready' && <em title={worktreeQuery.trim() ? t('sessions.worktreeMatchedTitle', { matched: worktreeHits, total: worktrees.length }) : undefined}>{worktreeQuery.trim() ? `${worktreeHits} / ${worktrees.length}` : worktrees.length}</em>}</div>
                          {worktreeListState === 'loading' && !gitWorktrees && <p className={styles.menuHint} role="status">{t('sessions.worktreeListLoading')}</p>}
                          {worktreeListState === 'error' && <p className={styles.menuError} role="alert">{worktreeListError}</p>}
                          {worktreeListState === 'ready' && !worktrees.length && <p className={styles.menuHint}>{t('sessions.worktreeListEmpty')}</p>}
                          {(worktrees.length >= WORKTREE_FILTER_MIN || !!worktreeQuery) && <div className={styles.worktreeFilter} role="presentation">
                            <Icon name="search" size={13} />
                            <input type="search" value={worktreeQuery} placeholder={t('sessions.worktreeFilterPlaceholder')} aria-label={t('sessions.worktreeFilterLabel')} spellCheck={false} autoComplete="off" onChange={(event) => setWorktreeQuery(event.target.value)} onKeyDown={(event) => {
                              if (event.key === 'Escape' && worktreeQuery) { event.preventDefault(); event.stopPropagation(); setWorktreeQuery(''); }
                              if (event.key === 'Home' || event.key === 'End') event.stopPropagation();
                              if (event.key === 'Enter') { event.preventDefault(); focusWorktreeItem(0); }
                            }} />
                          </div>}
                          <div className={styles.worktreeList} role="presentation">
                            {worktreeQuery.trim() && !shownTrees.some((tree) => !tree.current) && <p className={styles.menuHint}>{t('sessions.worktreeFilterEmpty', { query: worktreeQuery.trim() })}</p>}
                            {shownTrees.map((tree) => {
                              const read = worktreeStatuses.get(tree.path);
                              const status = read?.status ?? null;
                              const ready = status?.state === 'ready' && status.uncommittedFiles != null;
                              const sessionCount = tree.current && !codeStatusStale && codeStatus?.sessionFiles != null ? codeStatus.sessionFiles : null;
                              const changes = sessionCount != null
                                ? (sessionCount > 0 ? t('sessions.worktreeStatusSession', { count: sessionCount }) : t('sessions.worktreeStatusSessionClean'))
                                : ready
                                  ? (status.uncommittedFiles! > 0 ? t('sessions.worktreeStatusUncommitted', { count: status.uncommittedFiles }) : t('sessions.worktreeStatusClean'))
                                  : '';
                              const wtTone = sessionCount != null ? (sessionCount > 0 ? 'dirty' : 'clean') : !read ? 'loading' : ready ? (status.uncommittedFiles! > 0 ? 'dirty' : 'clean') : 'unknown';
                              return <button key={tree.path} type="button" role="menuitemradio" aria-checked={tree.current} className={styles.worktreeItem} data-current={tree.current || undefined} data-status={!read ? 'loading' : status ? status.state : 'unknown'} data-environment={status?.environment ?? undefined} disabled={tree.current || !!busy} title={tree.current ? displayPath(tree.path) + ' · ' + t('sessions.worktreeCurrent') : t('sessions.worktreeOpenHint', { tool: toolName(current) }) + '\n' + tree.path} onClick={() => void openInWorktree(current, tree)}>
                                <Icon name={tree.current ? 'check' : 'gitWorktree'} size={13} className={styles.worktreeGlyph} />
                                <span className={styles.worktreeName}>{tree.name}</span>
                                <span className={styles.worktreeChanges} data-tone={wtTone} title={wtTone === 'unknown' ? read?.error || status?.reason || undefined : sessionCount != null ? codeStatusHint(codeStatus, false) : wtTone === 'clean' ? changes : undefined}><span className={styles.worktreeChangesText}>{wtTone === 'loading' ? t('sessions.worktreeStatusLoading') : changes || t('sessions.worktreeStatusUnknown')}</span></span>
                                <span className={styles.worktreeSub}>
                                  {tree.branch && <span className={styles.worktreeBranch}><Icon name="branch" size={10} /><span>{tree.branch}</span></span>}
                                  <span className={styles.worktreePath}>{shortPath(displayPath(tree.path))}</span>
                                </span>
                                <span className={styles.worktreeOpen}>{tree.current ? t('sessions.worktreeCurrent') : <><Icon name="plus" size={11} />{t('sessions.worktreeOpenAction')}</>}</span>
                              </button>;
                            })}
                            {matchedTrees > shownTrees.length && <p className={styles.menuHint} role="status">{t('sessions.worktreeMoreHidden', { count: matchedTrees - shownTrees.length })}</p>}
                          </div>
                          <div className={styles.worktreeActions} role="presentation">
                            {(worktreeListState === 'error' || [...worktreeStatuses.values()].some((entry) => !entry.status)) && <button type="button" role="menuitem" className={styles.floatItem} onClick={() => { setGitReadSeq((seq) => seq + 1); setWorktreeStatusSeq((seq) => seq + 1); }}>
                              <Icon name="refresh" size={13} />
                              <span>{worktreeListState === 'error' ? t('sessions.worktreeListRetry') : t('sessions.worktreeStatusRetry')}</span>
                            </button>}
                            <button type="button" role="menuitem" className={styles.floatItem} data-accent="" disabled={!!busy} title={t('sessions.worktreeCreateNewHint', { tool: toolName(current) })} onClick={() => createWorktreeFrom(current)}>
                              <Icon name="plus" size={13} />
                              <span>{t('sessions.worktreeCreateNew')}</span>
                            </button>
                            <button type="button" role="menuitem" className={styles.floatItem} onClick={() => openWorktreeSetup(setupDirectoryOf(current))}>
                              <Icon name="sliders" size={13} />
                              <span>{t('sessions.worktreeSetupOpen')}</span>
                            </button>
                          </div>
                          <span className={styles.reviewDivider} role="separator" /></>}
                        <div className={styles.reviewGroup} role="group" aria-labelledby="workbench-review-group-title" onClick={(event) => event.stopPropagation()}>
                          <div className={styles.reviewHead}>
                            <span id="workbench-review-group-title" className={styles.reviewLabel}>{t('sessions.reviewGroupTitle')}</span>
                            <button type="button" role="menuitem" className={styles.reviewRefresh} aria-label={t('sessions.reviewStatusRetry')} title={t('sessions.reviewStatusRetry')} disabled={!!reviewBusy} onClick={() => setCodeReadSeq((seq) => seq + 1)}><Icon name="refresh" size={12} /></button>
                          </div>
                          {remote && <p className={styles.reviewStatusLine} title={`${hostLabel} · ${review?.worktreePath ?? current.directory}`}><span>{hostLabel} · {review?.worktreePath ?? current.directory}</span></p>}
                          {remote && review && !review.baseline && <p className={styles.reviewHint}>{t('sessions.reviewRemoteCurrent')}</p>}
                          {reviewError && <p className={styles.reviewError} role="alert">{reviewError}</p>}
                          <p className={styles.reviewState} data-tone={reviewView.tone} data-review-state="" role="status">{reviewView.text}</p>
                          <p className={styles.reviewStatusLine} title={codeStatusHint(codeStatus, codeStatusStale)}><Icon name="branch" size={12} /><span>{codeStatusText(codeStatus, codeStatusStale)}</span></p>
                          {reviewView.tone === 'unknown' && <p className={styles.reviewHint}>{t('sessions.reviewUnknownHint')}</p>}
                          {reviewView.tone === 'unconfirmed' && <p className={styles.reviewHint}>{t('sessions.reviewUnconfirmedHint')}</p>}
                          <button type="button" role="menuitem" className={styles.floatItem} data-accent="" disabled={!!reviewBusy || !!busy} title={t('sessions.reviewHint')} onClick={() => void startReview(current)}>
                            <Icon name={reviewRetryable ? 'refresh' : 'arrowUpRight'} size={13} />
                            <span>{reviewRetryable ? t('sessions.reviewRetry') : t('sessions.reviewStart')}</span>
                          </button>
                        </div>
                      </div>, document.body)}
                    </span> : <button type="button" className={styles.pathChip} title={current.directory ? displayPath(current.directory) + ' · ' + t('sessions.copyPath') : placeOf(current)} onClick={() => void copySessionPath(current)}><Icon name={copiedState === 'path' ? 'check' : 'folder'} size={12} /><span>{copiedState === 'path' ? t('sessions.pathCopied') : <PathLabel text={stagePlace} />}</span></button>}
                    {(() => {
                      // ADR-2: a conversation that can switch auto-approval while running states it only
                      // in its composer switch (and the More menu action); the title bar adds no badge.
                      const summary = conversationOf(current.id);
                      if (summary?.autoApproveToggle && acpIsLive(summary)) return null;
                      // A split shows YOLO on each pane head, so the title bar does not repeat it.
                      return !split && current.mode === 'yolo' && <span className={styles.modeChip} data-mode="yolo" title={t('sessions.modeYoloDesc')}>{modeLabel(current.mode)}</span>;
                    })()}
                    {!current.running && current.exitCode != null && current.exitCode !== 0 && !remoteSessionMayExist(current) && <span className={styles.exitCode} data-failed>{t('sessions.exitCode', { code: current.exitCode })}</span>}
                    {(() => {
                      const meta = sessionMetaById.get(current.id);
                      const handoffSrc = meta?.handoffSourceId
                        ? scopedSessions.find((s) => s.id === meta.handoffSourceId) ?? null
                        : null;
                      const rootId = meta?.parentSessionId ?? current.id;
                      const familyIds = new Set<string>([rootId]);
                      for (const rec of sessionMetaById.values()) {
                        if (rec.parentSessionId === rootId || rec.parentSessionId === current.id) {
                          familyIds.add(rec.sessionId);
                        }
                      }
                      const family = [...familyIds]
                        .map((id) => scopedSessions.find((s) => s.id === id))
                        .filter((item): item is WorkbenchSession => Boolean(item));
                      return (
                        <>
                          {handoffSrc && (
                            <button
                              type="button"
                              className={styles.lineageChip}
                              data-handoff-source-jump={handoffSrc.id}
                              title={t('sessions.quickHandoffBackTitle', { title: stableTitle(taskTitle(handoffSrc)) })}
                              onClick={() => selectSession(handoffSrc.id, !acpStore.has(handoffSrc.id))}
                            >
                              <Icon name="arrowLeft" size={11} />
                              <span>{t('sessions.quickHandoffBack')}</span>
                            </button>
                          )}
                          {family.length > 1 && (() => {
                            const lineageOpen = lineageMenuSessionId === current.id;
                            return (
                            <span className={styles.lineageWrap} data-branch-lineage-wrap={current.id}>
                              <button
                                type="button"
                                className={styles.lineageChip}
                                data-branch-lineage-trigger={current.id}
                                aria-haspopup="menu"
                                aria-expanded={lineageOpen}
                                onClick={() => setLineageMenuSessionId((openId) => (openId === current.id ? null : current.id))}
                              >
                                <Icon name="branch" size={11} />
                                <span>{t('sessions.branchLineageLabel', { count: family.length })}</span>
                              </button>
                              {lineageOpen && (
                                <div className={styles.lineageMenu} role="menu" data-branch-lineage-menu={current.id}>
                                  {family.map((item) => (
                                    <button
                                      key={item.id}
                                      type="button"
                                      role="menuitemradio"
                                      aria-checked={item.id === current.id}
                                      data-lineage-item={item.id}
                                      onClick={() => {
                                        setLineageMenuSessionId(null);
                                        if (item.id !== current.id) selectSession(item.id, !acpStore.has(item.id));
                                      }}
                                    >
                                      <Icon name={item.id === rootId ? 'home' : 'branch'} size={12} />
                                      <span>{stableTitle(taskTitle(item))}</span>
                                    </button>
                                  ))}
                                </div>
                              )}
                            </span>
                            );
                          })()}
                        </>
                      );
                    })()}
                    {sshAbnormal && <span className={styles.sshTag} data-tone={current.connectionState === 'disconnected' || current.connectionState === 'unknown' ? 'warning' : 'neutral'} title={[current.exitReason === 'connection_lost' ? t('sessions.sshConnectionLostHint') : t('sessions.sshRemoteSession'), current.connectionState === 'unknown' ? t('sessions.sshUnknown') : '', current.remoteSessionId ? t('sessions.sshRemoteSessionId', { id: current.remoteSessionId }) : ''].filter(Boolean).join('\n')}>SSH · {t(current.connectionState === 'connecting' ? 'sessions.sshConnecting' : current.connectionState === 'disconnected' ? 'sessions.sshDisconnectedReattachable' : current.connectionState === 'remote_ended' ? 'sessions.sshEnded' : 'sessions.sshUnknownShort')}</span>}
                  </div>
                </div>
              </>}
              tail={
                <div className={`${styles.terminalActions} ${styles.stageTools}`} role="toolbar" aria-label={t('sessions.terminalMenu')}>
                  {/* The bar keeps the quick input of a running terminal, changes and More, which also opens the pane layout. */}
                  {!currentIsAcp && current.running && <span className={styles.actionGroup}>
                    <Button variant="ghost" size="sm" className={`${styles.toolButton} ${styles.composerTrigger}`} data-stage-quick-input="" data-has-draft={hasComposerDraft || undefined} aria-label={t('sessions.composerShort')} aria-pressed={composerOpen} title={(hasComposerDraft ? `${t('sessions.composerShort')} · ${t('sessions.composerDraftReady')}` : t('sessions.composerShort')) + ` (${modLabel}+Shift+M)`} onClick={() => toggleComposer()} icon={<Icon name="pencil" size={14} />}><span className={styles.toolLabel}>{t('sessions.composerShort')}</span>{hasComposerDraft && <span className={styles.composerDraftDot} aria-hidden="true" />}</Button>
                  </span>}
                  {current.running && writeRecoveryNeeded && <span className={styles.actionGroup}><Button variant="ghost" size="sm" className={`${styles.toolButton} ${styles.reattachBtn}`} aria-label={t('common.remoteWrite.open')} title={t('common.remoteWrite.unknown')} disabled={!!busy} onClick={() => requestWriteRecovery(remoteTargetId)} icon={<Icon name="alert" size={14} />}><span className={styles.toolLabel}>{t('common.remoteWrite.open')}</span></Button></span>}
                  <span className={styles.actionGroup}>
                    {(() => {
                      const team = teams.find((item) => item.members?.some((member) => member.sessionId === current.id));
                      return team && <Button variant="ghost" size="sm" className={styles.stageTeam} data-stage-team={team.id}
                        aria-label={t('sessions.teamBackTo', { name: team.name })} title={t('sessions.teamBackTo', { name: team.name })}
                        icon={<Icon name="grid" size={14} />} onClick={() => openTeam(team.id)}>{!narrowFrame && !compactFrame && !tightFrame && <span>{team.name}</span>}</Button>;
                    })()}
                    {inboxTrigger}
                    {currentIsAcp && (
                      <IconButton
                        size="sm"
                        className={`${styles.toolButton} ${styles.stageChangesBtn}`}
                        data-tool="inspector"
                        data-stage-changes=""
                        data-stage-changes-count={currentChangesCount}
                        data-active={currentInspectorOpen || undefined}
                        data-has-changes={currentChangesCount > 0 ? 'true' : undefined}
                        data-inspector-warning={(!currentInspectorOpen && currentInspectorBadgeWarning) || undefined}
                        aria-label={currentChangesCount > 0 ? t('sessions.stageChangesTooltip', { count: currentChangesCount }) : t('sessions.acpInspectorViews')}
                        aria-pressed={currentInspectorOpen}
                        aria-expanded={currentInspectorOpen}
                        title={currentChangesCount > 0 ? t('sessions.stageChangesTooltip', { count: currentChangesCount }) : t('sessions.acpInspectorViews')}
                        onClick={() => {
                          if (currentInspectorOpen) {
                            toggleInspectorFor(current.id);
                          } else {
                            acpHandles.current.get(current.id)?.openChanges({ preferDiff: false });
                          }
                        }}
                        icon={<>
                          <Icon name="gitCompare" size={15} />
                          {currentChangesCount > 0 && <span className={styles.stageChangesCount} aria-hidden="true">{currentChangesCount > 99 ? '99+' : currentChangesCount}</span>}
                        </>}
                      />
                    )}
                    {enlargedId && (
                      <Button
                        variant="ghost" size="sm" className={`${styles.toolButton} ${styles.restorePanes}`}
                        data-restore-panes="" aria-label={t('sessions.restorePanes')}
                        title={`${t('sessions.restorePanes')} (${modLabel}+Shift+D)`}
                        onClick={() => restorePanes(enlargedId)}
                        icon={<Icon name="minimize" size={15} />}
                      >{!tightFrame && t('sessions.restorePanes')}</Button>
                    )}
                    <WorkbenchGridPicker
                      open={gridPickerShown}
                      onOpenChange={setGridPickerOpen}
                      anchorRef={stageMoreRef}
                      effective={effectiveGrid}
                      sessions={hostRailSessions}
                      canAddPane={splitRoom && scopedSessions.length > (effectiveGrid.multiPane ? effectiveGrid.visiblePanes.length : 1) && (effectiveGrid.multiPane ? effectiveGrid.visiblePanes.length : 1) < 4}
                      onSelectTopology={selectGridTopology}
                      onAssignPane={assignGridPane}
                      onFocusNextPane={() => focusGridDirection('next')}
                    />
                    {focusMode && <IconButton size="sm" className={`${styles.toolButton} ${styles.focusBtn}`} aria-pressed={focusMode} aria-label={t('sessions.exitFocusMode')} title={t('sessions.exitFocusMode')} onClick={() => setFocusMode((value) => !value)} icon={<Icon name="minimize" size={15} />} />}
                    <IconButton ref={stageMoreRef} size="sm" className={styles.toolButton} data-tool="more" aria-label={t('sessions.moreActions')} title={t('sessions.moreActions')} aria-haspopup="menu" onClick={(event) => { const rect = event.currentTarget.getBoundingClientRect(); openTerminalMenu(current, rect.right, rect.bottom + 6, event.currentTarget); }} onKeyDown={(event) => { if (!menuKey(event)) return; event.preventDefault(); const rect = event.currentTarget.getBoundingClientRect(); openTerminalMenu(current, rect.right, rect.bottom + 6, event.currentTarget); }} icon={<Icon name="more" size={16} />} />
                  </span>
                </div>
              }
            />}

            <div className={styles.screen} style={splitStyle}>
              {currentProgress && <div className={styles.termProgressBar} data-terminal-progress={currentProgress.kind} data-progress-percent={currentProgress.percent ?? undefined} aria-hidden="true" style={currentProgress.percent != null ? { '--term-progress': `${currentProgress.percent}%` } as CSSProperties : undefined}><span className={styles.termProgressFill} /></div>}
              {showDeliveryBanner && current && review && (
                <TwiglaneDeliveryBanner
                  review={review}
                  codeStatus={codeStatus}
                  codeStatusUnknown={codeStatusStale || reviewUnverified}
                  isManagedWorktree={Boolean(currentManagedLedger)}
                  hasFeedback={Boolean(feedback && feedback.sessionId === current.id && feedback.state === 'prepared')}
                  canFillFeedback={Boolean(currentIsAcp && conversationOf(current.id) && acpIsLive(conversationOf(current.id)!))}
                  busy={!!busy || !!reviewBusy}
                  onCloseAndCleanWorktree={currentManagedLedger ? () => void openWorktreeCloseFlow({
                    session: current,
                    worktreePath: currentManagedLedger.worktreePath,
                    branch: currentManagedLedger.branch,
                    cleanupOnly: false,
                  }) : undefined}
                  onFillFeedback={feedback && feedback.sessionId === current.id ? () => {
                    const handle = acpHandles.current.get(current.id);
                    handle?.fillDraft(feedbackText(feedback));
                    handle?.focus();
                    setNotice(t('sessions.acpTwiglaneFilledDraft'));
                  } : undefined}
                  onOpenTwiglane={() => void startStageReview(current)}
                  onDismiss={() => setDismissedDeliveryKeys((cur) => toggleInSet(cur, reviewResultKey(review), true))}
                />
              )}
              {stageReviewFallback && current && stageReviewFallback.sessionId === current.id && (
                <div className={styles.stageReviewFallback} role="alert" data-stage-twiglane-fallback="">
                  <div className={styles.stageReviewFallbackCopy}>
                    <Icon name="alert" size={14} />
                    <span>{stageReviewFallback.message}</span>
                  </div>
                  <div className={styles.stageReviewFallbackActions}>
                    {currentIsLocal && (
                      <Button
                        size="sm"
                        variant="secondary"
                        data-stage-twiglane-fallback-terminal=""
                        icon={<Icon name="terminal" size={13} />}
                        onClick={() => {
                          setCompanionOpen(true);
                          setStageReviewFallback(null);
                        }}
                      >
                        {t('sessions.acpDiffFallbackTerminal')}
                      </Button>
                    )}
                    <IconButton
                      size="sm"
                      aria-label={t('common.dismissError')}
                      icon={<Icon name="close" size={13} />}
                      onClick={() => setStageReviewFallback(null)}
                    />
                  </div>
                </div>
              )}
              {/* 收到的一批审阅意见先只读展示；写入终端必须由用户在目标会话里再次确认。
                  面板绑定批次所属的会话：恢复换了会话 id 后面板跟着新会话；原会话已经不在工作台时
                  仍然保留预览与复制，避免一次恢复就把意见正文弄丢。 */}
              {feedback && feedbackPanelHere && (() => {
                const target = feedbackPanelTarget;
                // 只有看着这个会话（并且它还在本窗口）时才允许原生写入；别的主机或已离开的
                // 会话只保留只读正文与复制入口。
                const onTarget = !!current && current.id === feedback.sessionId;
                const targetConversation = target ? conversationOf(target.id) : null;
                const canFillAcp = onTarget && !!target && !!targetConversation && acpIsLive(targetConversation) && feedback.state === 'prepared';
                const canSend = onTarget && !!target && !targetConversation && feedbackCanSend(feedback, target);
                const hint = feedback.state === 'prepared' ? feedbackHint(feedback, target, onTarget) : '';
                return <section className={styles.feedbackPanel} aria-label={t('sessions.feedbackTitle')} data-state={feedback.state}>
                  <header className={styles.feedbackHead}>
                    <div className={styles.feedbackIdentity}>
                      <strong className={styles.feedbackTitle}>{t('sessions.feedbackTitle')}</strong>
                      <span className={styles.feedbackMeta}>{t('sessions.feedbackSource', { review: feedback.reviewId.slice(0, 8), revision: feedback.resultRevision, count: feedback.commentCount })}</span>
                      <span className={styles.feedbackMeta} title={feedback.worktreePath}>{displayPath(feedback.worktreePath)}</span>
                    </div>
                    <div className={styles.feedbackActions}>
                      {feedback.state === 'prepared' && canSend && target
                        ? <Button size="sm" variant="primary" disabled={feedbackBusy} aria-label={t('sessions.feedbackSend')} onClick={() => void sendFeedback(feedback, target)}>{t('sessions.feedbackSend')}</Button>
                        : feedback.state === 'prepared' && canFillAcp && target
                          ? <>
                            <Button size="sm" variant="primary" data-feedback-fill-acp="" disabled={feedbackBusy} aria-label={t('sessions.acpTwiglaneFillDraft')} onClick={() => {
                              const handle = acpHandles.current.get(target.id);
                              handle?.fillDraft(feedbackText(feedback));
                              handle?.focus();
                              setNotice(t('sessions.acpTwiglaneFilledDraft'));
                            }}>{t('sessions.acpTwiglaneFillDraft')}</Button>
                            <Button size="sm" variant="ghost" disabled={feedbackBusy} aria-label={t('sessions.feedbackCopy')} onClick={() => copyFeedback(feedback)}>{t('sessions.feedbackCopy')}</Button>
                          </>
                          : feedback.state === 'prepared'
                            ? <Button size="sm" disabled={feedbackBusy} aria-label={t('sessions.feedbackCopy')} onClick={() => copyFeedback(feedback)}>{t('sessions.feedbackCopy')}</Button>
                            : null}
                      {/* 界面本身不产生 sending（原生在锁内占用批次），所以进行中的提示跟随本地 busy：
                          它只说明这次请求还没回来，不声称停在哪一步。 */}
                      {feedbackBusy && <span className={styles.feedbackHint} role="status">{t('sessions.feedbackSending')}</span>}
                      {feedback.state === 'written' && <span className={styles.feedbackHint} role="status">{t('sessions.feedbackSentHint')}</span>}
                      {feedback.state === 'uncertain' && <span className={styles.feedbackHint} role="status">{t('sessions.feedbackSendUncertain')}</span>}
                      {(feedback.state === 'written' || feedback.state === 'uncertain') && <Button size="sm" variant="ghost" aria-label={t('sessions.feedbackCopy')} onClick={() => copyFeedback(feedback)}>{t('sessions.feedbackCopy')}</Button>}
                      {/* 请求在飞时不能取消暂存：条目已经被原生占用，删除会让结果无法落地。 */}
                      <Button size="sm" variant="ghost" disabled={feedbackBusy} aria-label={t('sessions.feedbackClose')} onClick={() => void dismissFeedback(feedback)}>{t('sessions.feedbackClose')}</Button>
                    </div>
                  </header>
                  {feedback.state === 'prepared' && hint && <p className={styles.feedbackHint}>{hint}</p>}
                  {feedbackError && <p className={styles.feedbackError} role="alert">{feedbackError}</p>}
                  <ol className={styles.feedbackList}>
                    {feedback.comments.map((comment, index) => <li key={comment.path + ':' + index} className={styles.feedbackItem}>
                      <span className={styles.feedbackPath}>{comment.path}:{comment.newNo ?? comment.oldNo ?? '-'} <em>{comment.kind}</em></span>
                      <pre className={styles.feedbackBody}>{comment.body}</pre>
                    </li>)}
                  </ol>
                </section>;
              })()}
              <div
                ref={canvasRef}
                className={styles.canvas}
                data-split={split ? 'true' : undefined}
                data-grid-topology={enlargedId ? '1' : effectiveGrid.effectiveTopology}
                data-grid-enlarged={enlargedId ?? undefined}
                data-grid-collapsed={effectiveGrid.collapsedByWidth ? 'true' : undefined}
                onKeyDownCapture={(event) => {
                  if (!menuKey(event)) return;
                  if (event.target instanceof Element && event.target.closest('[data-find-mode]')) return;
                  const host = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-pane-session]') : null;
                  const target = scopedSessions.find((item) => item.id === (host?.dataset.paneSession ?? selectedId)) ?? current;
                  event.preventDefault();
                  event.stopPropagation();
                  if (!target) return;
                  const rect = (host ?? canvasRef.current)?.getBoundingClientRect();
                  openTerminalMenu(target, rect ? rect.left + 24 : 0, rect ? rect.top + 24 : 0, null, true, event.target instanceof Element ? event.target : null);
                }}
                onPointerDownCapture={(event) => {
                  const id = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-pane-session]')?.dataset.paneSession : undefined;
                  if (id && id !== selectedIdRef.current && visibleIdsRef.current.includes(id)) setSelectedId(id);
                }}
                onContextMenu={(event) => {
                  if (event.target instanceof Element && event.target.closest('[data-find-mode]')) return;
                  const id = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-pane-session]')?.dataset.paneSession : undefined;
                  const target = scopedSessions.find((item) => item.id === id) ?? current;
                  if (target && conversationOf(target.id) && isEditableTarget(event.target)) return;
                  event.preventDefault();
                  if (target) openTerminalMenu(target, event.clientX, event.clientY, null, true, event.target instanceof Element ? event.target : null);
                }}>
                {current && findOpen && <SessionFind
                  inputRef={findInputRef}
                  placement={split ? paneGridPlacement(effectiveGrid.effectiveTopology, split.indexOf(current.id)) : undefined}
                  inspectorWidth={currentInspectorDockedWidth}
                  conversation={currentIsAcp}
                  canCrossSearch={conversations.size > 0}
                  mode={findMode}
                  query={findQuery}
                  matchCase={findCase}
                  index={findIndex}
                  total={findMatches.length}
                  results={crossSessionSearch}
                  onMode={setFindMode}
                  onQuery={setFindQuery}
                  onMatchCase={setFindCase}
                  onStep={stepFindMatch}
                  onJump={jumpToCrossSessionMatch}
                  onOpenRecords={onOpenRecords}
                  onClose={closeFind}
                />}
                {mountedSessions.map((session) => {
                  const pane = visibleIds.indexOf(session.id);
                  const visible = renderActive && sessionsShown && pane >= 0;
                  const focused = renderActive && sessionsShown && session.id === selectedId;
                  const failed = !session.running && session.exitCode != null && session.exitCode !== 0;
                  const remotePane = session.projectId?.startsWith('remote:') ? session.projectId : undefined;
                  const canResume = sessionResumable(session);
                  if (conversations.has(session.id)) {
                    const scopeKey = `${acpHostScopeKey(session, acpStore.get(session.id)?.snapshot)}\0${session.toolId}`;
                    const placement = split && pane >= 0 ? paneGridPlacement(effectiveGrid.effectiveTopology, pane) : undefined;
                    const repositoryRoot = remotePane ? null : repositoryRootOf(session.directory, lookupGitRoot(session.directory, gitRoots));
                    return <AcpRepositoryRootContext.Provider key={session.id} value={repositoryRoot}><AcpConversation
                      store={acpStore} sessionId={session.id} toolName={toolName(session)} active={visible} inStage={pane >= 0} focused={focused} pane={split ? pane : undefined} panePlacement={placement} header={split && visible ? paneHeader(session, pane) : null}
                      inspectorOpen={inspectorPrefs[session.id] ?? null}
                      promptContext={promptContextBySessionId.get(session.id) ?? null} workspaces={businessWorkspaces} dropActive={visible && dropTarget === session.id} findOpen={findOpen && focused}
                      reattaching={restoringIds.has(session.id)}
                      canOpenPath={nativeAvailable && !remotePane}
                      canOpenTwiglane={nativeAvailable && !!session.directory}
                      canReattachRemote={!!remotePane}
                      openNativeIds={openNativeIdsByKey.get(scopeKey) ?? EMPTY_OPEN_NATIVE_IDS}
                      bridge={acpBridge} handles={acpHandles} /></AcpRepositoryRootContext.Provider>;
                  }
                  const upload = uploads.tasks[session.id];
                  const uploadIncomplete = remotePane && upload && upload.uploaded < upload.total;
                  const ptyGrid = ptyGrids[session.id] ?? null;
                  const mobileOwnsWidth = ptyGrid?.owner.mode === 'mobile';
                  const reclaimDesktopWidth = async () => {
                    if (reclaimingWidthId === session.id) return;
                    setReclaimingWidthId(session.id);
                    try {
                      const proposed = handles.current.get(session.id)?.proposeSize?.() ?? null;
                      const updated = await mobileRemote.reclaimPtyWidth(
                        session.id,
                        proposed?.cols ?? null,
                        proposed?.rows ?? null,
                      );
                      const normalized = normalizeSessionGridEvent(updated);
                      setPtyGrids((current) => ({ ...current, [session.id]: normalized }));
                    } catch (error) {
                      setActionError(formatFailure(error, t('settings.mobileRemote.saveFailed'), t('sessions.failureHint')));
                    } finally {
                      setReclaimingWidthId((current) => (current === session.id ? null : current));
                    }
                  };
                  const ptyPlacement = split && pane >= 0 ? paneGridPlacement(effectiveGrid.effectiveTopology, pane) : undefined;
                  return <SessionTerminal key={session.id} sessionId={session.id} toolId={session.toolId} label={t('sessions.terminalLabel', { tool: toolName(session) })} active={visible} backgroundScrollback={backgroundScrollback} keepRendererWarm={renderActive} keepHistory={renderActive && pane >= 0} focused={focused} pane={split ? pane : undefined} panePlacement={ptyPlacement} gridState={ptyGrid} running={session.running} remote={!!remotePane} onFilesPaste={(inputs) => uploads.enqueueUpload(session.id, remotePane || null, inputs)} startedAt={session.startedAt ?? firstSeenAt.current.get(session.id)} fontSize={fontSize} lineHeight={TERMINAL_LINE_HEIGHT[density]} scrollSpeed={scrollSpeed} theme={terminalMode} cursorBlink={cursorBlink} writers={writers} pending={pending} handles={handles} bridge={bridge}
                    header={split && visible ? paneHeader(session, pane) : null}
                    overlay={<>
                      {visible && scrolledIds.has(session.id) && <button type="button" className={styles.jumpLatest} aria-label={t('sessions.jumpToBottom')} title={t('sessions.jumpToBottom')} onClick={() => { const handle = handles.current.get(session.id); handle?.scrollToBottom(); handle?.focus(); }}><Icon name="arrowDown" size={14} /><span>{t('sessions.jumpToBottom')}</span></button>}
                      {visible && dropTarget === session.id && <div className={styles.dropOverlay} aria-hidden="true"><div className={styles.dropCard}><span className={styles.dropGlyph}><Icon name="upload" size={22} /></span><strong>{t('sessions.dropHint')}</strong><span>{t('sessions.dropHintDetail', { tool: toolName(session) })}</span></div></div>}
                      {upload && <SessionUploadNotice task={upload} progressLabel={t(remotePane ? 'sessions.uploadRunningLabel' : 'sessions.pasteFilesRunningLabel')} progressText={t(remotePane ? 'sessions.uploadProgress' : 'sessions.pasteFilesProgress', { done: upload.uploaded, total: upload.total })} failedTitle={t(uploadIncomplete ? 'sessions.uploadFailedTitle' : 'sessions.pasteFilesFailedTitle')} retryLabel={t(uploadIncomplete ? 'sessions.uploadRetry' : 'sessions.pasteFilesRetry')} dismissLabel={t('common.dismissError')} onRetry={() => uploads.retryUpload(session.id)} onDismiss={() => uploads.dismissUploadFailure(session.id)} />}
                    </>}
                    footer={visible && !session.running ? <div className={styles.endedBar} data-failed={(failed && !session.reattachable) || undefined} data-connection={session.reattachable || undefined}>
                      {/* A lost SSH link is a connection state to resume, not a CLI failure. */}
                      <span className={styles.endedGlyph}><Icon name={session.reattachable ? 'server' : failed ? 'alert' : 'info'} size={15} /></span>
                      <span className={styles.endedText}><strong>{session.reattachable ? t(session.connectionState === 'unknown' ? 'sessions.sshUnknown' : 'sessions.sshDisconnectedReattachable') : t('sessions.sessionEndedBanner')}</strong>{session.exitCode != null && !session.reattachable && <span className={styles.endedCode}>{t('sessions.exitCode', { code: session.exitCode })}</span>}<span className={styles.endedDetail} title={session.reattachable && session.exitCode != null ? t('sessions.sshExitCodeHint', { code: session.exitCode }) : undefined}>{session.reattachable ? t('sessions.reattachNext') : t('sessions.endedHintShort')}</span></span>
                      {/* Two different recoveries: one reconnects the old session, the other starts a
                          new run. They carry different marks and their own names, so a narrow bar
                          that hides the labels still tells them apart. */}
                      {canResume && <Button variant="primary" size="sm" className={styles.endedRestart} disabled={!!busy || restoring} aria-label={t('sessions.resumeSession')} title={t('sessions.resumeSessionHint')} onClick={() => void reconnectLocalSession(session)} icon={<Icon name="refresh" size={13} />}><span className={styles.endedRestartLabel}>{busy === 'restore:' + session.id ? t('sessions.resumingSession') : t('sessions.resumeSession')}</span><span className={styles.endedRestartShort} aria-hidden="true">{t('sessions.resumeShort')}</span></Button>}
                      <Button variant={canResume ? 'secondary' : 'primary'} size="sm" className={styles.endedRestart} disabled={!!busy || restoring} aria-label={session.reattachable ? t('sessions.reattachShort') : t('sessions.restartSession')} title={session.reattachable ? t('sessions.reattachRemote') : t('sessions.restartHint')} onClick={() => void (session.reattachable ? reattachSession(session) : restartEndedSession(session))} icon={<Icon name={session.reattachable ? 'server' : 'play'} size={13} />}><span className={styles.endedRestartLabel}>{session.reattachable ? t(busy === 'reattach:' + session.id ? 'sessions.reattaching' : 'sessions.reattachShort') : busy === 'restart:' + session.id ? t('sessions.restarting') : t('sessions.restartSession')}</span><span className={styles.endedRestartShort} aria-hidden="true">{session.reattachable ? t('sessions.reattachShort') : t('sessions.restartShort')}</span></Button>
                      {writeRecoveryNeeded && <Button variant="primary" size="sm" className={styles.endedRestart} disabled={!!busy} title={t('common.remoteWrite.unknown')} onClick={() => requestWriteRecovery(remoteTargetId)} icon={<Icon name="alert" size={13} />}><span className={styles.endedRestartLabel}>{t('common.remoteWrite.open')}</span></Button>}
                    </div> : visible && session.running && mobileOwnsWidth && ptyGrid ? <div className={styles.endedBar} data-mobile-width-owner={session.id}>
                      <span className={styles.endedGlyph}><Icon name="connections" size={15} /></span>
                      <span className={styles.endedText}>
                        <strong>{t('settings.mobileRemote.ptyWidthOwnedTitle')}</strong>
                        <span className={styles.endedDetail}>{t('settings.mobileRemote.ptyWidthOwnedDetail', { cols: ptyGrid.cols, rows: ptyGrid.rows })}</span>
                      </span>
                      <Button
                        variant="secondary"
                        size="sm"
                        className={styles.endedRestart}
                        disabled={reclaimingWidthId === session.id}
                        aria-label={t('settings.mobileRemote.ptyWidthReclaim')}
                        title={t('settings.mobileRemote.ptyWidthReclaim')}
                        onClick={() => void reclaimDesktopWidth()}
                        icon={<Icon name="monitor" size={13} />}
                      >
                        <span className={styles.endedRestartLabel}>{reclaimingWidthId === session.id ? t('settings.mobileRemote.ptyWidthReclaiming') : t('settings.mobileRemote.ptyWidthReclaim')}</span>
                        <span className={styles.endedRestartShort} aria-hidden="true">{t('settings.mobileRemote.ptyWidthReclaimShort')}</span>
                      </Button>
                    </div> : null} />;
                })}
                {split && (effectiveGrid.effectiveTopology === '2h' || effectiveGrid.effectiveTopology === '2v') && <div
                  className={isVerticalSplit ? gridStyles.rowResizer : styles.splitResizer}
                  role="separator"
                  data-split-resizer=""
                  aria-orientation={isVerticalSplit ? 'horizontal' : 'vertical'}
                  aria-label={t('sessions.splitResize')}
                  aria-valuemin={Math.round(splitBounds.min * 100)}
                  aria-valuemax={Math.round(splitBounds.max * 100)}
                  aria-valuenow={Math.round(effectiveSplitRatio * 100)}
                  title={t('sessions.splitResize')}
                  tabIndex={0}
                  onPointerDown={startSplitResize}
                  onDoubleClick={() => setGridLayout((prev) => ({ ...prev, ratio: 0.5 }))}
                  onKeyDown={(event: ReactKeyboardEvent<HTMLDivElement>) => {
                    const axis = isVerticalSplit
                      ? (canvasRef.current?.clientHeight || canvasHeight)
                      : (canvasRef.current?.clientWidth || canvasWidth);
                    const minPane = isVerticalSplit ? GRID_MIN_PANE_HEIGHT : GRID_MIN_PANE_WIDTH;
                    const bounds = gridSplitRatioBounds(axis, minPane);
                    if ((!isVerticalSplit && event.key === 'ArrowLeft') || (isVerticalSplit && event.key === 'ArrowUp')) {
                      event.preventDefault();
                      setGridLayout((prev) => ({ ...prev, ratio: clampGridRatio(effectiveSplitRatio - 0.02, axis, minPane) }));
                    } else if ((!isVerticalSplit && event.key === 'ArrowRight') || (isVerticalSplit && event.key === 'ArrowDown')) {
                      event.preventDefault();
                      setGridLayout((prev) => ({ ...prev, ratio: clampGridRatio(effectiveSplitRatio + 0.02, axis, minPane) }));
                    } else if (event.key === 'Home') {
                      event.preventDefault();
                      setGridLayout((prev) => ({ ...prev, ratio: bounds.min }));
                    } else if (event.key === 'End') {
                      event.preventDefault();
                      setGridLayout((prev) => ({ ...prev, ratio: bounds.max }));
                    }
                  }}
                />}
                {copiedState && <ToastPlacement anchor="bottom-center" local content={copiedMessage}><div className={styles.toastPill} role="status"><Icon name={copiedState === 'empty' ? 'info' : 'check'} size={14} /><span>{copiedMessage}</span></div></ToastPlacement>}
              </div>
              {current?.running && !currentIsAcp && composerOpen && <div className={styles.terminalThemeScope} data-term-theme={terminalMode}><WorkbenchComposer active={active && sessionsShown} toolId={current.toolId} toolName={toolName(current)} draft={composerDrafts[current.id] ?? ''} sending={composerSendingIds.has(current.id)} history={composerHistory[current.id] ?? []} promptContext={sessionPromptContext(current)} promptSourceKey={current.id} workspaces={businessWorkspaces} inputRef={composerInputRef} onChange={(text) => updateComposerDraft(current.id, text)} onFilesPaste={(files) => { const conversation = acpHandles.current.get(current.id); if (conversation) conversation.addFiles(files); else handles.current.get(current.id)?.pasteFiles(files); }} onSubmit={() => void submitComposer()} onClose={() => toggleComposer(false)} /></div>}
            </div>
            {current && currentIsLocal && (
              <CompanionTerminalDrawer
                ownerSessionId={current.id}
                open={companionOpen}
                isAcpOwner={currentIsAcp}
                fontSize={fontSize}
                lineHeight={TERMINAL_LINE_HEIGHT[density]}
                scrollSpeed={scrollSpeed}
                theme={terminalMode}
                cursorBlink={cursorBlink}
                onClose={() => setCompanionOpen(false)}
                onShortcut={(action) => bridge.current.shortcut(action)}
                onRegisterCompanionId={registerCompanionId}
                onFillAcpDraft={currentIsAcp ? (text) => {
                  const handle = acpHandles.current.get(current.id);
                  if (!handle) return;
                  handle.fillDraft(text);
                  handle.focus();
                } : undefined}
              />
            )}
          </div>;
        })()}

        {sessionsShown && !launcherOpen && ((loading && !scopedSessions.length) || (selectedId && !selected)) && <div className={styles.loading} role="status"><span className={styles.loadingMark} aria-hidden="true" /><p>{t('sessions.loading')}</p></div>}
        {launcherOpen && <WorkbenchLauncher
          key={`launcher-${acpDependencySeq}`}
          open={launcherOpen}
          active={active}
          canClose={newDialogOpen && scopedSessions.length > 0}
          onClose={() => {
            compareGeneration.current++;
            launcherGeneration.current++;
            setNewDialogOpen(false);
            setInitialPrompt('');
            setInitialAttachments([]);
            setDialogError('');
          }}
          windowChrome={stageWindowChrome}
          captionSlotRef={launcherOpen && wideShell ? captionSlotRef : undefined}
          inboxSlot={globalInboxItems.length > 0 && (!showRail || !railDocked || (railDocked && railSlim) || focusMode) ? (
            <GlobalInboxTrigger
              open={inboxOpen}
              compact={tightFrame || compactFrame}
              items={globalInboxItems}
              onToggle={toggleInbox}
            />
          ) : undefined}
          remoteEnabled={remoteSshEnabled}
          showHostSwitcher={!wideShell || focusMode}
          remoteTargets={remoteTargets.filter((target) => target.enabled)}
          activeRemoteTarget={activeRemoteTarget}
          connecting={connectingHost === activeTargetId}
          activeTargetId={activeTargetId}
          onTargetChange={(targetId) => { switchHost(targetId); onRemoteTargetChange?.(targetId); }}
          onManageHosts={() => setHostManagerOpen(true)}
          onOpenHome={onOpenHome}
          onManageTools={onManageTools}
          toolSetup={toolSetup}
          onOpenRecords={onOpenRecords}
          recentProjects={launcherRecentProjects}
          recentSessions={launcherRecentHistory}
          quickSessionMode={quickSessionMode}
          quickBusyId={quickBusyId}
          quickError={quickError?.message ?? ''}
          quickErrorStage={quickError?.stage ?? null}
          onQuickErrorFallback={quickError?.fallbackProject ? () => void launchQuickProject(quickError.fallbackProject!, 'terminal') : undefined}
          onQuickErrorOpenTool={onOpenTool && quickError?.toolId && !quickError.toolId.startsWith('custom:')
            ? (resource) => {
              setQuickError(null);
              onOpenTool(quickError.toolId!, resource);
            }
            : undefined}
          onClearQuickError={() => setQuickError(null)}
          onQuickLaunchProject={(project) => void launchQuickProject(project)}
          onQuickResumeSession={(session) => void resumeQuickHistorySession(session)}
          launching={launchingNew}
          dialogError={dialogError}
          dialogErrorStage={dialogErrorStage}
          dialogFallbackFailed={dialogFallbackFailed}
          onOpenToolForError={onOpenTool && effectiveLaunchToolId && !effectiveLaunchToolId.startsWith('custom:') && !endpointId
            ? (resource) => {
              setDialogError('');
              onOpenTool(effectiveLaunchToolId, resource);
            }
            : undefined}
          onClearDialogError={() => setDialogError('')}
          onLaunch={(fallback) => void launchFromDialog(fallback)}
          terminalTools={terminalTools}
          compareTools={compareTools}
          cliSelectOptions={cliSelectOptions}
          selectedToolId={effectiveLaunchToolId}
          selectedTool={selectedLaunchTool}
          onPickTool={pickLaunchTool}
          workspaceValue={workspaceValue}
          draftOnly={dialogPrefillDraftOnly.current}
          choiceUnavailable={choiceUnavailable}
          onSaveChoice={(save) => {
            if (!writeProjectChoice(activeTargetId, workspaceValue, save
              ? { tool: effectiveLaunchToolId, interaction: dialogInteraction } : null)) {
              setDialogError(t('sessions.launchChoiceError'));
              return;
            }
            setChoiceVersion(version => version + 1);
            if (!save) {
              if (choiceUnavailable) setLaunchToolId(readLastLaunchTool());
              if (!dialogPrefillDraftOnly.current) setInteractionChoice(null);
            }
            setDialogError('');
          }}
          workspaceSelectOptions={workspaceSelectOptions}
          workspaceUnavailable={workspaceUnavailable}
          workspaceValueLabel={workspaceValueLabel}
          onChangeWorkspace={(value) => {
            if (value !== workspaceValue) {
              setBaseChoice(null);
              setBaseDefaultRef(null);
              skipPreviewContext.current = null;
              setBaseError('');
              setBaseStale(false);
            }
            setWorkspaceValue(value);
            const repository = activeRemoteTarget ? undefined : businessRepositoryOptions.find(option => option.value === value);
            setBusinessSelection(repository?.selection ?? null);
            if (repository) { setDialogPlace('direct'); dialogPlaceTouched.current = true; setDialogError(''); }
            let nextToolId = effectiveLaunchToolId;
            if (value.startsWith('project:')) {
              const project = availableProjects.find((item) => 'project:' + item.id === value);
              if (project?.preferredTool && terminalTools.some((item) => item.id === project.preferredTool)) { setLaunchToolId(project.preferredTool); nextToolId = project.preferredTool; }
            } else if (value.startsWith('remote:')) {
              const project = availableRemoteProjects.find((item) => 'remote:' + item.id === value);
              if (project?.preferredTool && terminalTools.some((item) => item.id === project.preferredTool)) { setLaunchToolId(project.preferredTool); nextToolId = project.preferredTool; }
            }
            nextToolId = restoreChoiceForWorkspace(value) ?? nextToolId;
            if (!launchModeTouched.current) applyPreferredMode(launchSettings, dialogModeTarget(value), nextToolId);
          }}
          onUseHomeWorkspace={() => {
            setWorkspaceValue('__home');
            setBusinessSelection(null);
            setBaseChoice(null);
            setBaseDefaultRef(null);
            skipPreviewContext.current = null;
            setBaseError('');
            setBaseStale(false);
            setDialogError('');
          }}
          onPickWorkspaceFolder={() => void pickCustomWorkspaceFolder()}
          goneRemovable={goneRemovable}
          pruningRemote={pruningRemote}
          onPruneGoneRemote={(ids) => void pruneGoneRemoteFolders(ids)}
          quickProjectDirectories={quickProjectDirectories}
          initialPrompt={initialPrompt}
          onChangeInitialPrompt={setInitialPrompt}
          initialAttachments={initialAttachments}
          attachmentTarget={attachmentTarget}
          attachmentScope={attachmentScope}
          dropHandler={launcherDrop}
          onChangeInitialAttachments={dialogPrefillDraftOnly.current ? undefined : setInitialAttachments}
          promptContext={dialogPromptContext}
          businessWorkspaces={businessWorkspaces}
          dialogInteraction={dialogInteraction}
          savedInteraction={savedInteraction}
          onSelectInteraction={(interaction) => { setInteractionChoice(interaction); setDialogError(''); }}
          launchAcp={launchAcp}
          dialogPlace={dialogPlace}
          onChoosePlace={chooseDialogPlace}
          launchMode={launchMode}
          onChooseMode={(mode) => { launchModeTouched.current = true; setLaunchMode(mode); }}
          dialogYolo={dialogYolo}
          resumeLatest={resumeLatest}
          onChangeResumeLatest={setResumeLatest}
          prepareDirectory={dialogDirectory}
          dialogTaskLine={dialogTaskLine ?? ''}
          basePreview={basePreview}
          baseDefaultRef={baseDefaultRef}
          baseBusy={baseBusy}
          baseError={baseError}
          baseStale={baseStale}
          baseChoice={baseChoice}
          onSelectBaseCandidate={selectBaseCandidate}
          onUpdateBase={() => void updateBase()}
          onUseCachedBase={() => { setBaseError(''); setBaseStale(true); }}
          branchDraft={branchDraft}
          onChangeBranchDraft={setBranchDraft}
          onResetBranch={() => setBranchDraft('')}
          prepareCommand={(() => { const repoDir = dialogPrepareDirectory(); return repoDir && prepareTarget && sameDirectory(prepareTarget, repoDir) ? prepareCommand : ''; })()}
          prepareLoading={prepareSavedCommand === null && !prepareError}
          prepareError={prepareError}
          onChangePrepareCommand={(directory, value) => { setPrepareTarget(directory); setPrepareCommand(value); setPrepareJustSaved(false); }}
          worktreeCopyFiles={(() => { const repoDir = dialogPrepareDirectory(); return repoDir && worktreeCopyFilesTarget && sameDirectory(worktreeCopyFilesTarget, repoDir) ? worktreeCopyFiles : []; })()}
          onChangeWorktreeCopyFiles={(directory, paths) => { setWorktreeCopyFilesTarget(directory); setWorktreeCopyFiles(paths); setWorktreeCopyFilesError(''); }}
          worktreeCopyFilesError={worktreeCopyFilesError}
          advancedOpen={advancedOpen}
          onToggleAdvanced={() => setAdvancedOpen((value) => !value)}
          acpProtocol={acpProtocol}
          onChangeAcpProtocol={(protocol) => { acpProtocolTouched.current = true; setAcpProtocol(protocol); }}
          acpDirectories={acpDirectories}
          acpDirectoryDraft={acpDirectoryDraft}
          onChangeAcpDirectoryDraft={setAcpDirectoryDraft}
          onAddAcpDirectory={addAcpDirectory}
          onRemoveAcpDirectory={(directory) => setAcpDirectories((current) => current.filter((item) => item !== directory))}
          onSetAcpDirectories={setAcpDirectories}
          acpPrompt={acpPrompt}
          onChangeAcpPrompt={setAcpPrompt}
          acpPromptMode={acpPromptMode}
          onChangeAcpPromptMode={setAcpPromptMode}
          acpServers={acpServers}
          onAddAcpServer={(server) => setAcpServers((current) => [...current, server ?? { name: '', transport: 'stdio', command: '', args: '', url: '' }])}
          onUpdateAcpServer={updateAcpServer}
          onRemoveAcpServer={(index) => setAcpServers((current) => current.filter((_, at) => at !== index))}
          onSetAcpServers={setAcpServers}
          endpointRows={endpointRows}
          endpointId={endpointId}
          onChangeEndpointId={(next) => { setEndpointId(next); setDialogError(''); }}
          acpInitialSettings={acpInitialSettings}
          onSetAcpInitialSettings={setAcpInitialSettings}
          onReplaceAcpState={(state) => {
            acpProtocolTouched.current = true;
            setAcpProtocol(state.protocol);
            setAcpDirectories(state.additionalDirectories);
            setAcpPrompt(state.systemPromptText);
            setAcpPromptMode(state.systemPromptMode);
            setAcpServers(state.mcpServers);
            setEndpointId(state.endpointId);
            setAcpInitialSettings(state.initialSettings ?? []);
            setDialogError('');
          }}
          onPickAdditionalFolder={pickAdditionalAcpFolder}
          presetStore={acpPresetStore}
          loadMcpDefinitions={loadMcpDefinitions}
          compareMode={compareMode}
          onToggleCompareMode={(enabled) => {
            setCompareMode(enabled);
            if (enabled && dialogPlace !== 'worktree') chooseDialogPlace('worktree');
          }}
          compareCandidates={compareCandidates}
          onChangeCompareCandidates={setCompareCandidates}
          onLaunchCompare={() => void launchCompareGroup()}
          compareLaunching={compareLaunching}
          onCreateTeam={agentTeamsEnabled && activeTargetId === 'local' && terminalTools.length > 0 ? () => openTeamForm({
            goal: initialPrompt, directory: dialogDirectory, toolId: effectiveLaunchToolId,
            projectId: workspaceValue.startsWith('project:') ? workspaceValue.slice('project:'.length) : null,
          }) : undefined}
          launchEnv={launchEnv}
          onChangeLaunchEnv={(next) => { launchEnvRef.current = next; setLaunchEnv(next); setSkippedEnvKeys([]); }}
          skippedProtectedKeys={skippedEnvKeys}
        />}
        {comparedGroup && <CompareWorkspace
          key={comparedGroup.id}
          frame={stageFrame}
          group={comparedGroup}
          memory={compareViewOf(comparedGroup.id)}
          sessionsById={new Map(scopedSessions.map((item) => [item.id, item]))}
          sessionsRead={sessionsRead}
          onReadSessions={() => setReload((value) => value + 1)}
          readSnapshot={readAcpSnapshot}
          subscribeSnapshot={acpStore.subscribe}
          onFetchChanges={async ({ sessionId, worktreePath }) => {
            const own = sessionId && acpStore.has(sessionId) ? await acp.worktreeChanges(sessionId).catch(() => null) : null;
            // A terminal and a closed conversation are read by their directory.
            return own?.available || !worktreePath ? own : native.workspaceGitChanges(worktreePath).catch(() => own);
          }}
          onCompareFileDiff={(leftDir, rightDir, path) => native.workspaceCompareFileDiff(leftDir, rightDir, path)}
          cleanup={{
            inspect: (path) => native.inspectWorktreeCleanup(path, null),
            remove: (path, confirm, expected) => native.cleanupWorktree(path, confirm, expected),
            closeSession: async (id) => {
              if (acpStore.has(id)) await acp.close(id);
              else await native.closeWorkbenchSession(id);
              setReload((value) => value + 1);
            },
            onCleaned: handleCompareCandidatesCleaned,
          }}
          onOpenSession={(sessionId) => selectSession(sessionId, !acpStore.has(sessionId))}
          onInspectDiff={(sessionId) => {
            showSession(sessionId);
            requestAnimationFrame(() => acpHandles.current.get(sessionId)?.openChanges({ preferDiff: true }));
          }}
          onFocusGrid={focusCompareGroupInGrid}
          onAdopt={adoptCompareCandidate}
          onFollowup={broadcastCompareFollowup}
          onReview={(session) => {
            // A refused review explains itself beside the session.
            showSession(session.id);
            return startStageReview(session);
          }}
          onRemove={removeCompareGroup}
          onClose={leaveStageView}
        />}
        {agentTeamsEnabled && <>
          {teamDraftOpen && <TeamLaunchDialog
            memory={teamLaunch}
            shown={stageView.kind === 'team-new'}
            frame={stageFrame}
            tools={tools}
            projects={availableProjects}
            businessWorkspaces={businessWorkspaces}
            businessRepositoryOptions={businessRepositoryOptions}
            onCreated={(detail, start) => void handleTeamCreated(detail, start)}
            onBack={leaveStageView}
          />}
          {stageView.kind === 'team' && <TeamWorkspace
            key={teamViewSeq}
            frame={stageFrame}
            teams={teams}
            selectedTeamId={stageView.teamId}
            tools={tools}
            inboxItems={globalInboxItems}
            starts={teamStarts}
            memoryOf={teamViewOf}
            sessionsById={localSessionsById}
            sessionsRead={sessionsRead}
            onReadSessions={() => setReload((value) => value + 1)}
            readSnapshot={readAcpSnapshot}
            subscribeSnapshot={acpStore.subscribe}
            onFocusGrid={focusTeamInGrid}
            onRecoverTeam={recoverTeamSessions}
            onReviewDirectory={reviewTeamDirectory}
            onCloneTeam={(team) => void cloneTeamToLaunch(team)}
            onDeleteTeam={deleteTeamHistory}
            cleanupPort={teamCleanupPort}
            onSelectTeam={openTeam}
            onOpenCreateTeam={() => openTeamForm()}
            onTeamsChanged={reloadTeams}
            onLaunchMember={(team, member) => startTeamMember(member.id, async () => ({ team, member }))}
            onFocusSession={showTeamSession}
            onInspectDiff={(sessionId) => {
              showTeamSession(sessionId);
              requestAnimationFrame(() => acpHandles.current.get(sessionId)?.openChanges({ preferDiff: true }));
            }}
            onReviewTwiglane={(sessionId) => {
              const session = sessions.find((item) => item.id === sessionId) ?? conversationRows.find((item) => item.id === sessionId);
              if (!session) return;
              // A refused review explains itself beside the session.
              showTeamSession(sessionId);
              void startStageReview(session);
            }}
            onRespondInboxInline={respondInboxInline}
            onSelectInboxItem={selectInboxItem}
            onClose={leaveStageView}
          />}
        </>}
      </section>
    </div>

    {/* Wide windows show the session list in the app sidebar, above the navigation. */}
    {railHost && showRail && createPortal(<>
      {rail}
      {/* A focusable separator is a window splitter: it exposes its size range and current value, and
          the arrow keys move it in steps while Home/End jump to the bounds. */}
      {!railSlim && <div className={styles.resizer} role="separator" aria-orientation="vertical" aria-label={t('sessions.resizeRail')} title={t('sessions.resizeRail')} aria-valuemin={MIN_SIDEBAR_WIDTH} aria-valuemax={MAX_SIDEBAR_WIDTH} aria-valuenow={railWidth} tabIndex={0} onPointerDown={startRailResize} onDoubleClick={() => updateRailWidth(DEFAULT_SIDEBAR_WIDTH)} onKeyDown={(event: ReactKeyboardEvent<HTMLDivElement>) => {
        if (event.key === 'ArrowLeft') { event.preventDefault(); updateRailWidth(railWidth - 16); }
        if (event.key === 'ArrowRight') { event.preventDefault(); updateRailWidth(railWidth + 16); }
        if (event.key === 'Home') { event.preventDefault(); updateRailWidth(MIN_SIDEBAR_WIDTH); }
        if (event.key === 'End') { event.preventDefault(); updateRailWidth(MAX_SIDEBAR_WIDTH); }
      }} />}
    </>, railHost)}

    {menu && (() => {
      const session = scopedSessions.find((item) => item.id === menu.sessionId);
      if (!session) return null;
      const name = toolName(session);
      const handle = handles.current.get(session.id);
      // A conversation has no terminal text and no CLI restart command: its own entries
      // replace the terminal-only ones, and the terminal fallback stays explicit.
      const conversation = conversationOf(session.id);
      // Read when the menu opens: diagnostics are not part of the frame's summaries.
      const diagnosticsCount = conversation ? acpStore.get(session.id)?.snapshot.diagnostics.length ?? 0 : 0;
      /** Opens one of the conversation's dialogs. The dialog hands the keyboard back to
       *  whatever held it when it opened, so the menu's own button takes it first. */
      const openConversationDialog = (open: (handle: AcpConversationHandle) => void) => {
        if (menu.trigger?.isConnected) menu.trigger.focus({ preventScroll: true });
        selectSession(session.id, false);
        const acpHandle = acpHandles.current.get(session.id);
        if (acpHandle) open(acpHandle);
      };
      // Reading the history and deleting from it are two actions (R23): the host refuses to
      // delete the session in use, so deletion is listed for the agent's other sessions and
      // the entry says so before it opens anything.
      const conversationSnapshot = conversation ? acpStore.get(session.id)?.snapshot ?? null : null;
      const declared = conversationSnapshot?.agent?.sessionCapabilities;
      const isRemote = !!session.projectId?.startsWith('remote:');
      const pinned = pinnedIds.has(session.id);
      const starred = isSessionStarred(session);
      const archived = isSessionArchived(session, archivedIds);
      const grantsCount = conversationSnapshot?.grants?.length ?? 0;
      const diagnosticsLabel = diagnosticsCount > 0 ? t('sessions.acpDiagnostics', { count: diagnosticsCount }) : t('sessions.acpDiagnosticsMenuTitle');
      const diagnosticsBadge = diagnosticsCount > 0 ? t('sessions.menuDiagnosticsBadge', { count: diagnosticsCount }) : undefined;
      const canHandoffSession = !!conversationSnapshot && !launcherOpen && !busy && terminalTools.length > 0;

      let nodes: WorkbenchMenuNode[];
      if (menu.kind === 'conversation') {
        const selectionItems: WorkbenchMenuNode[] = [];
        const generalItems: WorkbenchMenuNode[] = [];
        if (menu.selection) {
          selectionItems.push({
            kind: 'action',
            id: 'conv-copy',
            label: t('sessions.copySelection'),
            icon: 'copy',
            shortcut: `${modLabel}+C`,
            dataAttrs: { 'data-acp-menu-copy': '' },
            onSelect: () => {
              void writeClipboard(menu.selection).then((ok) => {
                if (!ok) setActionError(t('sessions.acpCopyFailed'));
              });
            },
          });
          if (acpLive(session.id)) {
            selectionItems.push({
              kind: 'action',
              id: 'conv-quote',
              label: t('sessions.acpQuoteSelection'),
              icon: 'quote',
              dataAttrs: { 'data-acp-menu-quote': '' },
              onSelect: () => {
                selectSession(session.id, false);
                acpHandles.current.get(session.id)?.quoteIntoDraft(menu.selection);
              },
            });
          }
          selectionItems.push({
            kind: 'action',
            id: 'conv-find-selection',
            label: t('sessions.findSelection', { text: findSelectionPreview(menu.selection) }),
            icon: 'search',
            ellipsis: true,
            onSelect: () => {
              setFindQuery(menu.selection.replace(/\s+/g, ' ').trim().slice(0, 120));
              openFind();
            },
          });
        } else {
          generalItems.push({
            kind: 'action',
            id: 'conv-find',
            label: t('sessions.acpFindConversation'),
            icon: 'search',
            shortcut: `${modLabel}+Shift+F`,
            onSelect: openFind,
          });
          if (acpLive(session.id)) {
            generalItems.push({
              kind: 'action',
              id: 'conv-prompts',
              label: t('sessions.acpQuickPrompts'),
              icon: 'library',
              onSelect: () => {
                selectSession(session.id, false);
                acpHandles.current.get(session.id)?.openPromptPicker();
              },
            });
          }
        }
        if (session.directory) {
          generalItems.push({
            kind: 'action',
            id: 'conv-copy-path',
            label: t('sessions.copyPath'),
            icon: 'folder',
            onSelect: () => { void copySessionPath(session); },
          });
        }
        generalItems.push({ kind: 'divider', id: 'conv-more-divider' });
        generalItems.push({
          kind: 'action',
          id: 'conv-more-actions',
          label: t('sessions.moreSessionActions'),
          icon: 'more',
          keepOpen: true,
          onSelect: () => {
            refreshLedger();
            setMenu({ kind: 'stage', sessionId: session.id, x: menu.x, y: menu.y, trigger: null });
          },
        });
        // The part right-clicked (ADR-6): its actions were read when the menu opened, and
        // the session decides what reaches its composer.
        const part = menu.target;
        const copy = (text: string) => () => {
          void writeClipboard(text).then((ok) => {
            if (!ok) setActionError(t('sessions.acpCopyFailed'));
          });
        };
        const quotable = acpLive(session.id);
        const intoComposer = (apply: (handle: AcpConversationHandle) => void) => () => {
          selectSession(session.id, false);
          const acpHandle = acpHandles.current.get(session.id);
          if (acpHandle) apply(acpHandle);
        };
        const partCallbacks: ConversationTargetCallbacks = {};
        if (part) {
          if (part.text) {
            const text = part.text;
            partCallbacks.onCopyText = copy(text);
            if (quotable && part.kind !== 'agent') {
              const quoted = part.kind === 'code' ? `\`\`\`\n${text.replace(/\n+$/, '')}\n\`\`\`` : text;
              partCallbacks.onQuoteText = intoComposer((acpHandle) => acpHandle.quoteIntoDraft(quoted));
            }
          }
          if (part.command) partCallbacks.onCopyCommand = copy(part.command);
          if (part.output) partCallbacks.onCopyOutput = copy(part.output);
          if (part.wrap) partCallbacks.onToggleWrap = part.wrap.toggle;
          if (part.open) partCallbacks.onToggleOpen = part.open.toggle;
          if (part.stop) partCallbacks.onStop = part.stop;
          if (part.path) {
            const path = part.path;
            partCallbacks.onCopyPath = copy(path);
            if (quotable) partCallbacks.onMentionPath = intoComposer((acpHandle) => acpHandle.addPaths([path]));
            if (part.openPath) partCallbacks.onOpenPath = part.openPath;
          }
          if (part.id) partCallbacks.onCopyId = copy(part.id);
        }
        nodes = buildConversationTargetMenu({
          target: part ? { kind: part.kind, wrap: part.wrap?.on, open: part.open?.on } : null,
          selectionItems,
          generalItems,
          labels: {
            copyCode: t('sessions.acpCopyCode'),
            quoteCode: t('sessions.acpCtxQuoteCode'),
            wrapOn: t('sessions.acpCodeWrap'),
            wrapOff: t('sessions.acpCodeNoWrap'),
            copyCommand: t('sessions.acpStepCommandCopy'),
            copyOutput: t('sessions.acpCopyOutput'),
            expand: t('sessions.acpCtxExpand'),
            collapse: t('sessions.acpCtxCollapse'),
            stop: t('sessions.acpCtxStop'),
            copyPath: t('sessions.acpCtxCopyPath'),
            mentionPath: t('sessions.acpCtxMentionPath'),
            openPath: t('sessions.acpCtxOpenPath'),
            copyId: t('sessions.acpCtxCopyId'),
            copyContent: t('sessions.acpCtxCopyContent'),
            copyMessage: t('sessions.acpCtxCopyMessage'),
            quoteMessage: t('sessions.acpCtxQuoteMessage'),
          },
          callbacks: partCallbacks,
        });
      } else if (menu.kind === 'terminal' && menu.surface) {
        nodes = [];
        if (menu.selection) {
          nodes.push({
            kind: 'action',
            id: 'term-copy',
            label: t('sessions.copySelection'),
            icon: 'copy',
            shortcut: `${modLabel}+C`,
            onSelect: () => { handle?.copySelection(); handle?.focus(); },
          });
          nodes.push({
            kind: 'action',
            id: 'term-find-selection',
            label: t('sessions.findSelection', { text: findSelectionPreview(menu.findSelection || menu.selection) }),
            icon: 'search',
            ellipsis: true,
            onSelect: () => {
              setFindQuery(menu.findSelection || menu.selection);
              openFind();
            },
          });
          if (session.running) {
            nodes.push({
              kind: 'action',
              id: 'term-quote',
              label: t('sessions.quoteSelection'),
              icon: 'pencil',
              onSelect: () => {
                const text = menu.selection;
                handle?.clearSelection();
                setComposerDrafts((current) => ({ ...current, [session.id]: current[session.id] ? `${current[session.id]}\n${text}` : text }));
                toggleComposer(true);
              },
            });
          }
        } else {
          nodes.push({
            kind: 'action',
            id: 'term-select-all',
            label: t('sessions.selectAll'),
            icon: 'check',
            onSelect: () => handle?.selectAll(),
          });
        }
        if (session.running) {
          nodes.push({
            kind: 'action',
            id: 'term-paste',
            label: t('sessions.pasteClipboard'),
            icon: 'clipboard',
            shortcut: `${modLabel}+V`,
            onSelect: () => { void pasteIntoSession(session); },
          });
        }
        nodes.push({ kind: 'divider', id: 'term-ops-divider' });
        if (!menu.selection) {
          nodes.push({
            kind: 'action',
            id: 'term-find',
            label: t('sessions.findOutput'),
            icon: 'search',
            shortcut: `${modLabel}+Shift+F`,
            onSelect: openFind,
          });
        }
        nodes.push({
          kind: 'action',
          id: 'term-copy-output',
          label: t('sessions.copyOutput'),
          icon: 'clipboard',
          onSelect: () => { void copyTerminalOutput(session); },
        });
        nodes.push({
          kind: 'action',
          id: 'term-clear-view',
          label: t('sessions.clearView'),
          icon: 'trash',
          ariaDescription: t('sessions.clearViewHint'),
          onSelect: () => { handle?.clear(); handle?.focus(); },
        });
        nodes.push({ kind: 'divider', id: 'term-more-divider' });
        nodes.push({
          kind: 'action',
          id: 'term-more-actions',
          label: t('sessions.moreSessionActions'),
          icon: 'more',
          keepOpen: true,
          onSelect: () => {
            refreshLedger();
            setMenu({ kind: 'stage', sessionId: session.id, x: menu.x, y: menu.y, trigger: null });
          },
        });
      } else if (menu.kind === 'stage' || menu.kind === 'terminal') {
        const isEndpointSession = conversationSnapshot?.transport?.target === 'endpoint' || session.toolId === 'endpoint';
        const isLocalSession = !isRemote && !isEndpointSession;
        const sessionTitle = taskTitle(session);
        nodes = buildStageMoreMenu({
          isAcp: !!conversation,
          acpIsLive: !!conversation && acpIsLive(conversation),
          declaredList: !!declared?.list,
          declaredFork: !!declared?.fork,
          diagnosticsCount,
          grantsCount,
          running: session.running,
          busy: !!busy,
          isRemote,
          canHandoff: canHandoffSession,
          detailView: conversation ? readAcpDetail(session.id) : undefined,
          finishedPlan: conversationSnapshot ? finishedPlanLabel(conversationSnapshot) : undefined,
          findOpen: findOpen && selectedId === session.id,
          canCompanionTerminal: isLocalSession,
          companionOpen,
          canContinueOnMobile: nativeAvailable && !!onOpenMobileHandoff,
          canInterrupt: !conversation && session.running,
          gridLayout: canPickGrid
            ? { ...describeGridLayout(effectiveGrid, hostRailSessions.length, t), collapsed: effectiveGrid.collapsedByWidth }
            : undefined,
          focusMode,
          labels: {
            interrupt: t('sessions.sendInterrupt'),
            gridLayout: t('sessions.gridLayoutTitle'),
            focusMode: focusMode ? t('sessions.exitFocusMode') : t('sessions.focusMode'),
            focusHint: stageWindowChrome ? undefined : t('sessions.focusHint'),
            acpPlan: t('sessions.acpPlanView'),
            acpDetailView: t('sessions.acpDetailView'),
            acpDetailViewHint: t('sessions.acpDetailViewHint'),
            acpHistoryOpen: t('sessions.acpHistoryOpen'),
            createSubmenuLabel: t('sessions.menuCreateSubmenu'),
            acpForkConversation: t('sessions.menuForkCurrent'),
            acpForkConversationHint: t('sessions.acpForkConversationHint'),
            acpNewWithSummary: t('sessions.menuSummaryNew'),
            acpNewWithSummaryHint: t('sessions.acpNewWithSummaryHint'),
            acpNewConversation: t('sessions.menuNewChat'),
            handoffSession: t('sessions.handoffToNewSession'),
            cloneSession: t('sessions.cloneSession'),
            restartSession: t('sessions.restartSession'),
            restartHint: t('sessions.restartHint'),
            acpFallbackTerminal: t('sessions.menuSwitchTerminal'),
            acpExportMarkdown: t('sessions.acpExportMarkdown'),
            acpDiagnosticsLabel: diagnosticsLabel,
            acpDiagnosticsBadge: diagnosticsBadge,
            acpRevokeGrants: t('sessions.acpGrantsRevoke'),
            moreSubmenuLabel: t('sessions.menuViewSettingsSubmenu'),
            menuAppearance: t('sessions.menuAppearance'),
            menuShortcuts: t('sessions.menuShortcuts'),
            findLabel: t(conversation ? 'sessions.acpFindConversation' : 'sessions.findOutput'),
            findShortcut: `${modLabel}+Shift+F`,
            companionTerminal: t('sessions.companionToggleLabel'),
            companionTerminalShortcut: 'Ctrl+`',
            continueOnMobile: t('sessions.continueOnMobile'),
            continueOnMobileHint: t('sessions.continueOnMobileHint'),
            closeLabel: conversation ? t('sessions.acpCloseConversation') : session.running ? t('sessions.end') : t('sessions.closeTab'),
            closeHint: conversation ? t('sessions.acpCloseHint') : undefined,
          },
          callbacks: {
            onInterrupt: () => { void sendToSession(session, '\x03'); },
            onGridLayout: () => setGridPickerOpen(true),
            onToggleFocusMode: () => setFocusMode((value) => !value),
            onHistory: () => openConversationDialog((acpHandle) => acpHandle.openHistory()),
            onFork: () => openConversationDialog((acpHandle) => {
              void acpHandle.forkCurrent().catch((value) => setActionError(formatFailure(value, t('sessions.acpForkFailed'), t('sessions.failureHint'))));
            }),
            onSummary: () => openConversationDialog((acpHandle) => acpHandle.openNewWithSummary()),
            onNewConversation: () => { void cloneSession(session); },
            onCloneSession: () => { void cloneSession(session); },
            onRestartSession: () => { void restartEndedSession(session); },
            onHandoff: () => setHandoffSourceId(session.id),
            onFallbackTerminal: () => { void launchInDirectory(session, 'terminal', false, undefined, { sourceId: session.id }); },
            onExportMarkdown: () => openConversationDialog((acpHandle) => acpHandle.openExport()),
            onDiagnostics: () => openConversationDialog((acpHandle) => acpHandle.openDiagnostics()),
            onRevokeGrants: () => { void acpHandles.current.get(session.id)?.revokeAllGrants(); },
            onAppearance: () => {
              if (menu.trigger?.isConnected) menu.trigger.focus({ preventScroll: true });
              setShortcutsOpen(false);
              setAppearanceOpen(true);
            },
            onShortcuts: () => {
              if (menu.trigger?.isConnected) menu.trigger.focus({ preventScroll: true });
              setAppearanceOpen(false);
              setShortcutsOpen(true);
            },
            onShowPlan: () => openConversationDialog((acpHandle) => acpHandle.showPlan()),
            onToggleDetailView: () => { toggleAcpDetail(session.id); },
            onFind: () => {
              if (findOpen && selectedIdRef.current === session.id) {
                closeFind();
                return;
              }
              selectSession(session.id, false);
              openFind();
            },
            onToggleCompanionTerminal: () => { selectSession(session.id, false); setCompanionOpen((v) => !v); },
            onContinueOnMobile: () => {
              onOpenMobileHandoff?.({
                sessionId: session.id,
                directory: session.directory,
                kind: conversation ? 'acp' : 'pty',
                title: sessionTitle ? stableTitle(sessionTitle) : name,
              });
            },
            onClose: () => { void endSession(session); },
          },
        });
        // Integrate R1/R2/R3/R9 workflow actions inside the existing 2 submenus so the top-level
        // stage More menu stays strictly within the paper-white <= 9 item / 2 submenu budget.
        const createExtra: WorkbenchMenuNode[] = [];
        if (terminalTools.length > 0) {
          createExtra.push({
            kind: 'action',
            id: 'stage-quick-handoff',
            label: t('sessions.quickHandoffAction'),
            icon: 'migration',
            dataAttrs: { 'data-stage-quick-handoff': '' },
            onSelect: () => { void openQuickHandoff(session); },
          });
        }
        if (agentTeamsEnabled && terminalTools.length > 0) {
          if (!isRemote) {
            createExtra.push({
              kind: 'action',
              id: 'stage-expand-to-team',
              label: t('sessions.teamExpandFromSession'),
              icon: 'grid',
              dataAttrs: { 'data-stage-expand-team': '' },
              onSelect: () => { void expandSessionToTeam(session); },
            });
          }
          createExtra.push({
            kind: 'action',
            id: 'stage-agent-team',
            label: teams.length > 0 ? t('sessions.teamMissionTitle') : t('sessions.teamCreateTitle'),
            icon: 'user',
            dataAttrs: { 'data-stage-agent-team': '' },
            onSelect: () => {
              if (teams.length > 0) openTeam();
              else openTeamForm();
            },
          });
        }
        const moreExtra: WorkbenchMenuNode[] = [];
        if (conversation && acpIsLive(conversation)) {
          moreExtra.push({
            kind: 'action',
            id: 'stage-btw-side-question',
            label: t('sessions.btwMenuItem'),
            icon: 'chat',
            shortcut: '/btw',
            dataAttrs: { 'data-stage-btw': '' },
            onSelect: () => {
              selectSession(session.id, false);
              acpHandles.current.get(session.id)?.openSideQuestion?.();
            },
          });
        }
        moreExtra.push(
          { kind: 'divider', id: 'stage-distill-divider' },
          {
            kind: 'action',
            id: 'stage-distill-prompt',
            label: t('records.reader.distillPrompt'),
            icon: 'file',
            dataAttrs: { 'data-stage-distill': 'prompt' },
            onSelect: () => { void openSessionDistill(session, 'prompt'); },
          },
          {
            kind: 'action',
            id: 'stage-distill-memory',
            label: t('records.reader.distillMemory'),
            icon: 'archive',
            dataAttrs: { 'data-stage-distill': 'memory' },
            onSelect: () => { void openSessionDistill(session, 'memory'); },
          },
          {
            kind: 'action',
            id: 'stage-distill-skill',
            label: t('records.reader.distillSkill'),
            icon: 'package',
            dataAttrs: { 'data-stage-distill': 'skill' },
            onSelect: () => { void openSessionDistill(session, 'skill'); },
          },
        );
        nodes = nodes.map((node) => {
          if (node.kind === 'submenu' && node.id === 'stage-create-submenu' && createExtra.length > 0) {
            return { ...node, items: [...node.items, { kind: 'divider', id: 'stage-create-extra-divider' }, ...createExtra] };
          }
          if (node.kind === 'submenu' && node.id === 'stage-more-submenu' && moreExtra.length > 0) {
            return { ...node, items: [...moreExtra, { kind: 'divider', id: 'stage-more-extra-divider' }, ...node.items] };
          }
          return node;
        });
      } else {
        const besideTarget = splitRoom && menu.besideId
          ? scopedSessions.find((item) => item.id === menu.besideId) ?? null
          : null;
        nodes = buildSessionRowMenu({
          isAcp: !!conversation,
          busy: !!busy,
          hasDirectory: !!session.directory,
          pinned,
          starred,
          archived,
          canOpenBeside: !!besideTarget,
          canHandoff: canHandoffSession,
          labels: {
            pinLabel: pinned ? t('sessions.unpinSession') : t('sessions.pinSession'),
            starLabel: starred ? t('sessions.unstarSession') : t('sessions.starSession'),
            renameSession: t('sessions.renameSession'),
            archiveLabel: archived ? t('sessions.unarchiveSession') : t('sessions.archiveSession'),
            openBeside: besideTarget ? t('sessions.openBeside', { name: toolName(besideTarget) }) : undefined,
            handoffSession: t('sessions.handoffToNewSession'),
            moreSubmenuLabel: t('sessions.menuMore'),
            continueOnMobile: nativeAvailable && onOpenMobileHandoff ? t('sessions.continueOnMobile') : undefined,
            copyPath: t('sessions.copyPath'),
            acpExportMarkdown: t('sessions.acpExportMarkdown'),
            closeLabel: conversation ? t('sessions.acpCloseConversation') : session.running ? t('sessions.end') : t('sessions.removeSession'),
            closeHint: conversation ? t('sessions.acpCloseHint') : undefined,
          },
          callbacks: {
            onTogglePin: () => togglePinSession(session.id),
            onToggleStar: () => toggleStarSession(session),
            onRename: () => startRenameSession(session.id),
            onToggleArchive: () => toggleArchiveSession(session),
            onOpenBeside: () => {
              if (!besideTarget) return;
              showSession(session.id);
              setGridLayout((current) => (current.topology === '1'
                ? openSessionsInGrid([besideTarget.id, session.id], '2h')
                : addPaneToGrid(current, session.id, besideTarget.id)));
            },
            onHandoff: () => setHandoffSourceId(session.id),
            onContinueOnMobile: () => {
              onOpenMobileHandoff?.({
                sessionId: session.id,
                directory: session.directory,
                kind: conversation ? 'acp' : 'pty',
                title: stableTitle(taskTitle(session)),
              });
            },
            onCopyPath: () => { void copySessionPath(session); },
            onExportMarkdown: () => openConversationDialog((acpHandle) => acpHandle.openExport()),
            onClose: () => { void endSession(session); },
          },
        });
      }

      const menuAriaLabel = menu.kind === 'session'
        ? t('sessions.sessionMenu', { name })
        : menu.kind === 'conversation'
          ? t('sessions.acpTextMenu')
          : t('sessions.terminalMenu');

      const menuKey = `${menu.kind}:${menu.sessionId}:${Math.round(menu.x)}:${Math.round(menu.y)}`;
      return <WorkbenchMenu
        key={menuKey}
        menuKey={menuKey}
        nodes={nodes}
        anchor={{ x: menu.x, y: menu.y }}
        ariaLabel={menuAriaLabel}
        trigger={menu.trigger}
        fallbackFocusSelector={menu.kind === 'session' ? `[data-session-id="${CSS.escape(menu.sessionId)}"]` : undefined}
        onFallbackFocus={menu.kind === 'session' ? undefined : () => focusSession(menu.sessionId)}
        onClose={() => setMenu(null)}
      />;
    })()}

    <GuideDialog open={!!restoreChoice} title={t('sessions.restoreChoiceTitle')} hint={t('sessions.restoreChoiceHint')} closeDisabled={restoring} onClose={() => { setRestoreChoice(null); setRestoreChoiceError(''); }}>
      <div className={styles.restoreCandidates}>
        {restoreChoiceError && <div className={styles.banner} role="alert"><div className={styles.bannerCopy}><p>{restoreChoiceError}</p></div></div>}
        {restoreChoice?.candidates.map(candidate => {
          const timestamp = candidate.updatedAt ?? candidate.startedAt;
          return <button type="button" className={styles.restoreCandidate} key={candidate.nativeId} disabled={restoring} onClick={() => void restoreChosenCandidate(candidate.nativeId)}>
            <span className={styles.restoreCandidateCopy}><strong>{candidate.title || t('records.page.untitled')}</strong><time dateTime={timestamp === null ? undefined : new Date(timestamp).toISOString()}>{timestamp === null ? t('records.format.timeUnknown') : new Date(timestamp).toLocaleString()}</time></span>
            <code title={candidate.nativeId}>{candidate.nativeId}</code><Icon name="arrowRight" size={16} />
          </button>;
        })}
      </div>
    </GuideDialog>
    <TerminalAppearance
      hideTrigger
      kind={stageSession && conversationOf(stageSession.id) ? 'acp' : 'terminal'}
      open={appearanceOpen}
      theme={themePreference}
      fontSize={fontSize}
      defaultFontSize={TERMINAL_FONT_SIZE_DEFAULT}
      minFontSize={TERMINAL_FONT_SIZE_MIN}
      maxFontSize={TERMINAL_FONT_SIZE_MAX}
      density={density}
      scrollSpeed={scrollSpeed}
      cursorBlink={cursorBlink}
      soundEnabled={soundEnabled}
      onClose={closeAppearance}
      onTheme={setTerminalTheme}
      onFontSize={updateFontSize}
      onDensity={updateDensity}
      onScrollSpeed={updateScrollSpeed}
      onCursorBlink={toggleCursorBlink}
      onSound={toggleSound}
    />
    <WorkbenchShortcuts
      hideTrigger
      open={shortcutsOpen}
      sessionKind={stageSession ? (conversationOf(stageSession.id) ? 'acp' : 'terminal') : null}
      splitAvailable={splitRoom}
      railFoldable={!!railHost}
      windowChrome={windowChrome}
      onClose={closeShortcuts}
    />
    {worktreeSetupDialog()}
    {cleanup.dialog}
    <WorktreeCloseDialog
      open={!!worktreeCloseState}
      worktreePath={worktreeCloseState?.worktreePath ?? ''}
      branch={worktreeCloseState?.branch ?? null}
      inspection={worktreeCloseState?.inspection ?? null}
      loading={worktreeCloseState?.loading ?? false}
      busy={worktreeCloseState?.busy ?? false}
      error={worktreeCloseState?.error ?? ''}
      cleanupOnly={worktreeCloseState?.cleanupOnly ?? false}
      occupants={(worktreeCloseState?.inspection?.otherRunningSessions ?? []).map((id) => {
        const match = [...sessions, ...conversationRows].find((item) => item.id === id);
        return { id, label: match ? `${toolName(match)} · ${stableTitle(taskTitle(match))}` : id };
      })}
      onClose={() => setWorktreeCloseState(null)}
      onCloseOnly={worktreeCloseState?.session ? () => {
        const targetSession = worktreeCloseState.session!;
        setWorktreeCloseState(null);
        void performCloseSessionNow(targetSession);
      } : undefined}
      onCloseAndClean={(force) => {
        const current = worktreeCloseState;
        if (!current?.inspection?.managed || current.busy || current.loading) return;
        const reviewed = current.inspection;
        const path = reviewed.worktreePath;
        setWorktreeCloseState({ ...current, busy: true, error: '' });
        void (async () => {
          let session = current.session;
          const update = (inspection: WorktreeCleanupInspection | null, error: string) => {
            setWorktreeCloseState(prev => prev?.inspection === reviewed ? {
              ...prev, session, busy: false, cleanupOnly: !session, inspection, error,
            } : prev);
          };
          try {
            // Do not close a live session against stale details. In particular, a
            // discard approved for an earlier set of files needs a new review.
            const fresh = await native.inspectWorktreeCleanup(path, session?.id ?? null);
            if (!fresh?.managed || !sameInspection(reviewed, fresh)) {
              update(fresh, t('sessions.worktreeInspectionChanged'));
              return;
            }
            if (session) {
              if (!await performCloseSessionNow(session)) {
                update(reviewed, t('sessions.closeFailed'));
                return;
              }
              session = null;
            }
            const report = await native.cleanupWorktree(path, force, {
              branch: reviewed.branch ?? '', mainCheckout: reviewed.mainCheckout ?? '', missing: reviewed.missing,
            });
            if (!report.removed || report.needsConfirmation) {
              update(await native.inspectWorktreeCleanup(path, null), t('sessions.worktreeInspectionChanged'));
              return;
            }
            refreshLedger();
            setWorktreeCloseState(null);
          } catch (err) {
            update(null, formatFailure(err, t('sessions.worktreeCleanupFailed'), t('sessions.failureHint')));
          }
        })();
      }}
      onOpenTwiglane={worktreeCloseState?.session ? () => {
        const targetSession = worktreeCloseState.session!;
        selectSession(targetSession.id, false);
        void startStageReview(targetSession);
      } : undefined}
      onOpenTerminal={worktreeCloseState?.session ? () => {
        selectSession(worktreeCloseState.session!.id, false);
        setCompanionOpen(true);
      } : undefined}
      onJumpSession={(sessionId) => {
        selectSession(sessionId, false);
      }}
      onRefreshInspection={worktreeCloseState ? () => {
        const { session, worktreePath, branch, cleanupOnly } = worktreeCloseState;
        void openWorktreeCloseFlow({ session, worktreePath, branch, cleanupOnly });
      } : undefined}
      onAskAgentPrompt={worktreeCloseState?.session && acpStore.has(worktreeCloseState.session.id) ? async (prompt) => {
        const sid = worktreeCloseState.session!.id;
        setWorktreeCloseState(null);
        selectSession(sid, false);
        const handle = acpHandles.current.get(sid);
        if (handle) {
          handle.fillDraft(prompt, { allowHidden: true });
          handle.focus();
        }
      } : undefined}
    />
    {handoffSourceId !== undefined && <TaskHandoffDialog
      entries={taskEntries}
      initialSource={handoffSourceId ? taskEntries.find((entry) => entry.session.id === handoffSourceId) ?? null : null}
      canHandoff={!launcherOpen && !busy && terminalTools.length > 0}
      onClose={() => setHandoffSourceId(undefined)}
      onHandoff={(source, text) => {
        const entry = taskEntries.find((row) => row.hostId === source.hostId && row.session.id === source.session.id);
        setHandoffSourceId(undefined);
        if (!entry?.available || launcherOpen || busy) {
          setActionError(t('sessions.centerUnavailable'));
          return;
        }
        if (entry.hostId !== activeTargetId) onRemoteTargetChange?.(entry.hostId);
        const project = entry.session.projectId;
        openNewSessionDialog({
          ...(project?.startsWith('remote:') ? { remoteProjectId: project.slice(7) }
            : entry.session.directory ? { directory: entry.session.directory } : {}),
          initialPrompt: text, interaction: 'acp', prefillDraftOnly: true,
        }, entry.hostId);
        launchModeTouched.current = true;
        setLaunchMode('normal');
      }}
    />}
    <GlobalInboxPanel
      open={inboxOpen}
      anchorEl={inboxAnchorRef.current}
      items={globalInboxItems}
      onClose={() => setInboxOpen(false)}
      onSelectItem={selectInboxItem}
      onRespondInline={respondInboxInline}
      onMarkDoneRead={markInboxDoneRead}
      onMarkAllDoneRead={markAllInboxDoneRead}
    />
    {distillRequest && <SessionDistillDialog
      request={distillRequest}
      tools={tools}
      onOpenSaved={onOpenSaved}
      fallbackFocus={stageMoreRef}
      onClose={() => setDistillRequest(null)}
    />}
    <QuickHandoffDialog
      source={quickHandoffSource}
      tools={tools}
      launching={quickHandoffLaunching}
      onLaunch={launchQuickHandoff}
      onClose={() => setQuickHandoffSource(null)}
    />
    {remotePicker.element}
    <GuideDialog open={hostManagerOpen} title={t('sessions.manageHosts')} hint={t('settings.remoteSsh.description')} onClose={() => { setHostManagerOpen(false); setReload((value) => value + 1); }}>{hostManagerOpen && <Suspense fallback={null}><RemoteSshSettings enabled={remoteSshEnabled} busy={false} onChange={() => {}} showHosts showToggle={false} /></Suspense>}</GuideDialog>
  </div>;
}
