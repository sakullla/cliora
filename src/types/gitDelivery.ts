export type GitInProgressOp = 'merge' | 'rebase' | 'cherryPick' | 'revert' | 'bisect';

export type GitPrCliKind = 'gh' | 'glab';

export type GitMergeMode = 'merge' | 'squash' | 'rebase';

export type GitMergeOutcome = 'merged' | 'rebased' | 'conflictAborted' | 'conflictKept';

export type GitStatusFile = {
  path: string;
  code: string;
  origPath?: string | null;
};

export type GitCommitSummary = {
  oid: string;
  shortOid: string;
  subject: string;
  author: string;
  relativeTime: string;
};

export type GitCommitDraft = {
  title: string;
  body: string;
  promptForAgent: string;
};

export type GitDeliveryStatus = {
  indexRevision?: string | null;
  worktreeRevision?: string | null;
  available: boolean;
  reason?: string | null;
  repoRoot?: string | null;
  branch?: string | null;
  detachedHead: boolean;
  headOid?: string | null;
  upstream?: string | null;
  remoteName?: string | null;
  remoteUrl?: string | null;
  ahead: number;
  behind: number;
  inProgressOp?: GitInProgressOp | null;
  isLinkedWorktree: boolean;
  mainCheckout?: string | null;
  defaultBaseBranch?: string | null;
  stagedFiles: GitStatusFile[];
  unstagedFiles: GitStatusFile[];
  untrackedFiles: GitStatusFile[];
  conflictedFiles: string[];
  recentCommits: GitCommitSummary[];
  prCli?: GitPrCliKind | null;
  webPrUrl?: string | null;
};

export type GitCommitRequest = {
  title: string;
  body?: string | null;
  stageAll?: boolean;
  expectedRevision?: string | null;
};

export type GitCommitResult = {
  oid: string;
  shortOid: string;
  title: string;
  status: GitDeliveryStatus;
};

export type GitMergeWorktreeRequest = {
  mode: GitMergeMode;
  targetBranch?: string | null;
  keepConflicts?: boolean;
  squashMessage?: string | null;
};

export type GitMergeWorktreeResult = {
  outcome: GitMergeOutcome;
  mode: GitMergeMode;
  sourceBranch: string;
  targetBranch: string;
  conflictedFiles: string[];
  conflictDirectory?: string | null;
  aborted: boolean;
  agentHandoffPrompt?: string | null;
  message: string;
  status: GitDeliveryStatus;
};

export type GitPushRequest = {
  remote?: string | null;
  setUpstream?: boolean;
};

export type GitPushResult = {
  remote: string;
  branch: string;
  upstream?: string | null;
  remoteUrl?: string | null;
  webPrUrl?: string | null;
  output: string;
  status: GitDeliveryStatus;
};

export type GitCreatePrRequest = {
  title: string;
  body?: string | null;
  baseBranch?: string | null;
  draft?: boolean;
};

export type GitCreatePrResult = {
  created: boolean;
  cliUsed?: GitPrCliKind | null;
  prUrl?: string | null;
  fallbackWebUrl?: string | null;
  branch: string;
  message: string;
};
