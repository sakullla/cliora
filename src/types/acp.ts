// ACP conversation contract. Every type here mirrors a serialized Rust type in
// src-tauri/src/acp (same name, camelCase fields); tests/native/acp-contract.test.mjs
// fails when the two drift apart.

import type { GitDeliveryStatus } from './gitDelivery';
import type { LaunchEnvironmentSelection } from './envVars';

/** Who a message comes from. 'session' is a message another session sent, as a
 *  subagent's transcript reports it. */
export type AcpRole = 'user' | 'agent' | 'thought' | 'session';

/** One retained message. A chunk event carries only the text just appended; the
 *  snapshot holds the accumulated message. */
export type AcpMessage = {
  id: string;
  role: AcpRole;
  text: string;
  /** Output past the retained budget was dropped, not silently shortened. */
  truncated: boolean;
  turnId: string;
  /** The child session this message belongs to; null for the conversation's own. */
  subagent: string | null;
  /** What the user attached to a prompt, as labels only; absent when nothing was attached. */
  attachments?: AcpAttachmentLabel[];
  /** The session that sent a session-to-session message, as the protocol named it.
   *  Never inferred from a shared message id. */
  sender?: string | null;
  /** The session a session-to-session message was addressed to. */
  recipient?: string | null;
  /** A root user message whose id the agent itself named (sent or confirmed), so it can
   *  be handed back as a `session/fork` point; absent for a host-made id (ADR-4). */
  protocolBound?: boolean;
  /** A session/steer request acknowledged by the agent. */
  steerConfirmed?: boolean;
  /** Optional protocol cursor anchored to this message via `cursor_update` for precise `session/fork`. */
  cursor?: string | null;
};

/** One attachment of a user prompt as the timeline shows it. Image and audio data
 *  and file contents never enter the snapshot. */
export type AcpAttachmentLabel = {
  type: 'image' | 'audio' | 'file';
  /** A file's path relative to the session directory (or as given), or an image's
   *  or recording's media type. */
  name: string;
  /** How a file reached the agent: its text embedded, or a link; null for an image
   *  or a recording. */
  delivery: 'embedded' | 'link' | null;
};

/** One attachment sent with acp_prompt. An image is accepted only when the agent
 *  declared promptCapabilities.image (at most 8, 5 MiB each, PNG/JPEG/GIF/WebP), a
 *  recording only when it declared promptCapabilities.audio (at most 4, 10 MiB each);
 *  a file is absolute or relative to the session directory, and one outside it waits
 *  for an approval card. */
export type AcpAttachment =
  | { type: 'image'; mimeType: string; dataBase64: string }
  | { type: 'audio'; mimeType: string; dataBase64: string }
  /** `upload` marks a file a paired phone uploaded: the host resolves it by that id, not by `path`. */
  | { type: 'file'; path: string; upload?: AcpUploadRef | null };

/** A file a paired phone uploaded: the host's id for it and the file's own name. */
export type AcpUploadRef = { id: string; name: string };

/** The prompt a fork sends first once the forked session has been resumed: an edited
 *  message, or the original one again (ADR-4). Refused before anything is forked when it
 *  could not be sent (empty, too long, attachments the agent does not accept). */
export type AcpForkPrompt = { text: string; attachments: AcpAttachment[] };

/** A picture or file waiting in a conversation's draft, kept locally across a restart
 *  (ADR-6; never exported or synced). `missing` comes back from the host when an
 *  absolute file path no longer exists; it is never stored. */
export type AcpDraftAttachment =
  | { type: 'image'; name: string; mimeType: string; dataBase64: string; size: number; index?: number; source?: string }
  | { type: 'file'; name: string; path: string; index?: number; fromMention?: boolean; missing?: boolean };

/** One field of an elicitation form: the restricted JSON Schema primitives. */
export type AcpElicitationField = {
  type: 'string' | 'number' | 'integer' | 'boolean' | 'array';
  title?: string;
  description?: string;
  default?: unknown;
  /** string: plain choices; titled choices use oneOf/anyOf with const. */
  enum?: string[];
  oneOf?: Array<{ const: string; title?: string; description?: string }>;
  anyOf?: Array<{ const: string; title?: string; description?: string }>;
  format?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  /** array (multi-select): the allowed items. */
  items?: {
    type?: 'string';
    enum?: string[];
    oneOf?: Array<{ const: string; title?: string; description?: string }>;
    anyOf?: Array<{ const: string; title?: string; description?: string }>;
  };
  minItems?: number;
  maxItems?: number;
};

/** The flat object schema an elicitation form asks for. */
export type AcpElicitationSchema = {
  type?: 'object';
  properties: Record<string, AcpElicitationField>;
  required?: string[];
};

/** How an elicitation was decided. 'withdrawn': a stop, the end of the turn that
 *  asked, or the end of the session took it away and the agent got a cancel.
 *  'accepted' (url): the page is open and the agent has not reported completion.
 *  'open_failed' (url): the user accepted but the browser did not open the page.
 *  'completed' (url): the agent reported `elicitation/complete` for this id. */
export type AcpElicitationDecision =
  | 'pending'
  | 'accepted'
  | 'completed'
  | 'declined'
  | 'cancelled'
  | 'open_failed'
  | 'withdrawn';

/** form asks for structured fields; url asks the user to open an external page
 *  and the agent reports `elicitation/complete` afterwards. */
export type AcpElicitationMode = 'form' | 'url';

/** A structured question the agent asked. The answer is never retained. */
export type AcpElicitation = {
  id: string;
  mode: AcpElicitationMode;
  message: string;
  requestedSchema: AcpElicitationSchema;
  /** The tool call this question belongs to, when the agent named one. */
  toolCallId: string | null;
  /** url mode: the id an `elicitation/complete` names. Never a credential. */
  elicitationId: string | null;
  /** url mode: the address without its query or fragment. */
  url: string | null;
  /** url mode: the host the page belongs to. */
  site: string | null;
  /** url mode: why an accepted page could not be opened. */
  detail: string | null;
  decision: AcpElicitationDecision;
  /** The id to answer with acp_respond_elicitation while pending; null once decided. */
  requestId: string | null;
  turnId: string;
  subagent: string | null;
};

/** One piece of tool output, as the protocol typed it. Bytes of an image or audio
 *  block live in the conversation's media records, named by `mediaId`. */
export type AcpToolContent =
  | { type: 'text'; text: string; truncated: boolean }
  | { type: 'diff'; path: string; oldText: string | null; newText: string; truncated: boolean; change: AcpDiffChange; oldPath: string | null; isBinary: boolean; partial: boolean }
  | { type: 'terminal'; terminalId: string }
  | { type: 'image'; mimeType: string; mediaId: string | null }
  | { type: 'audio'; mimeType: string; mediaId: string | null }
  | { type: 'session'; sessionId: string };

/** What a diff did: an added empty file is 'add' with an empty newText, which a
 *  deletion ('delete', no text to show) never looks like. */
export type AcpDiffChange = 'add' | 'modify' | 'delete' | 'rename' | 'copy' | 'binary' | 'patch';

export type AcpToolLocation = {
  path: string;
  line: number | null;
};

export type AcpPermissionOption = {
  optionId: string;
  name: string;
  /** The protocol's own option kind, kept as the agent sent it; 'unknown' when the agent sent none. */
  kind: string;
};

/** An open authorization request on the tool call it asks about. It is valid only
 *  while its request id is in the snapshot's pending list. */
export type AcpPermissionRequest = {
  userQuestion?: boolean;
  requestId: string;
  turnId: string;
  options: AcpPermissionOption[];
  /** v2's own description of the request, shown with the options. */
  description?: string;
  /** v2's `subject`: the object the request names. */
  subject?: string;
  /** The "always allow" rule this request could be covered by from now on (ADR-9).
   *  Present only when its scope reads reliably and it has exactly one allow-once option. */
  ruleCandidate?: AcpRuleCandidate;
};

/** A rule a waiting request offers: an `execute` request names a command prefix of at
 *  most two tokens; read/edit/delete/move/search/fetch name only the kind. */
export type AcpRuleCandidate = {
  toolKind: string;
  commandPrefix?: string;
  /** The prefix or the kind, as stored. */
  label: string;
};

/** One saved "always allow" rule. Local to this machine: never exported or synced. */
export type AcpPermissionRule = {
  id: string;
  /** The project id, or the normalized directory of a conversation outside a project. */
  projectKey: string;
  toolId: string;
  toolKind: string;
  commandPrefix: string | null;
  label: string;
  /** Seconds since the epoch. */
  createdAt: number;
};

/** Shared-service tiered permission profile (R14). */
export type AcpPermissionProfile = 'manual' | 'workspace_safe' | 'auto_yolo';

/** Transparent audit basis for a request auto-allowed by Cliora's tiered permission profile (R14). */
export type AcpProfileBasis = {
  profile: AcpPermissionProfile;
  reasonCode: string;
  toolKind: string;
  target?: string;
  summary: string;
};

/** The rule a `rule_allowed` notice was allowed by. */
export type AcpRuleBasis = {
  ruleId: string;
  toolKind: string;
  commandPrefix?: string;
  label: string;
};

export type AcpToolKind = 'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'think' | 'fetch' | 'switch_mode' | 'other';

/** One tool call, merged in place by its call id within its session. A paused or
 *  cancelled call is settled: only its own status ends it, never the turn's. */
export type AcpToolOutput = {
  text: string;
  error: boolean;
  truncated: boolean;
};

export type AcpToolCall = {
  id: string;
  callId: string;
  title: string;
  /** Named apart from the timeline item's own `kind` tag. */
  toolKind: AcpToolKind;
  status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'paused' | 'cancelled';
  content: AcpToolContent[];
  locations: AcpToolLocation[];
  /** A bounded JSON summary of the tool input. */
  rawInput: string | null;
  /** The result the agent reported only in `rawOutput` (an MCP call's result), as
   *  readable text; `error` when the tool itself reported a failure. */
  output?: AcpToolOutput | null;
  /** Operations the object itself published; 'cancel' means this one call can be
   *  stopped on its own. A withdrawal removes it from the list. */
  capabilities: string[];
  turnId: string;
  subagent: string | null;
  permission: AcpPermissionRequest | null;
  /** Set when Cliora's tiered permission profile auto-approved this call (R14). */
  autoAllowed?: AcpProfileBasis | null;
};

/** A notice in the conversation. `code` is stable ('trimmed' marks dropped
 *  history); empty for free text. `source` keeps the agent's own announcements
 *  apart from what this host reports. */
export type AcpNotice = {
  id: string;
  level: 'info' | 'warning' | 'error';
  code: string;
  text: string;
  turnId: string;
  source: 'agent' | 'host';
  subagent: string | null;
  /** On a `rule_allowed` notice: the saved rule that allowed the request. */
  rule?: AcpRuleBasis;
  /** On a `profile_allowed` or `yolo_allowed` notice: the tiered profile basis (R14). */
  profile?: AcpProfileBasis;
};

export type AcpTurnReason = 'end_turn' | 'limit' | 'refusal' | 'cancelled' | 'disconnected' | 'failed' | 'unknown';

/** Why a conversation is no longer live. 'closed' is deliberate (the user closed
 *  it or the app shut down); only 'exited' and 'failed' are unexpected. */
export type AcpSessionEndReason = 'closed' | 'exited' | 'failed';

/** The end of one turn and why it ended. */
export type AcpTurnEnd = {
  id: string;
  turnId: string;
  reason: AcpTurnReason;
};

/** A child session the agent announced. The first announcement fixes its owner;
 *  a later update patches the fields it names and can never move it. */
export type AcpSubagent = {
  id: string;
  sessionId: string;
  parent: string | null;
  title: string | null;
  description: string | null;
  state: string | null;
  stopReason: string | null;
  summary: string;
  /** The directory the child works in, as the agent reported it. */
  cwd: string | null;
  /** Extra directories; an empty array is an explicit empty list, null was never reported. */
  additionalDirectories: string[] | null;
  /** Capability names the child published (cancel and the like). */
  capabilities: string[];
  /** The child's own plan, as far as it reported one. */
  plan: AcpPlanEntry[];
  /** The child's own configuration, which never replaces the parent's. */
  config: AcpConfigOption[];
  /** The child's own usage, as far as it reported one. */
  usage: AcpUsage | null;
  turnId: string;
  /** Role label reported by a reference-backed subagent tool. */
  role?: string | null;
  /** Agent type / category (e.g. `TypeName` or `subagent_type`). */
  agentType?: string | null;
  /** Model selected for this child agent, when reported. */
  model?: string | null;
  /** Workspace directory reported for this child agent. */
  workspace?: string | null;
  /** Child session/conversation identifier usable with lazy `session/load`. */
  referenceSessionId?: string | null;
  /** Lazy history load state: `idle`, `loading`, `loaded`, `error`. */
  loadState?: string | null;
};

/** Bounded read-only history loaded on demand for a reference-backed subagent. */
export type AcpSubagentHistory = {
  sessionId: string;
  items: AcpTimelineItem[];
  truncated: boolean;
  totalItems: number;
  nextOffset: number | null;
  error: string | null;
};

/** One plan, keyed by its planId inside its session. Its place is fixed when it
 *  first appears; an update replaces its entries there, a removal takes it away. */
export type AcpPlanItem = {
  id: string;
  /** The protocol's plan id; empty for a v1 plan, which has none. */
  planId: string;
  entries: AcpPlanEntry[];
  /** A Markdown rendering, when the agent sent one. */
  markdown: string | null;
  turnId: string;
  subagent: string | null;
};

/** One context compaction. Progress and summary chunks merge in place by
 *  compactionId, so a chunked summary keeps one timeline place. */
export type AcpCompaction = {
  id: string;
  compactionId: string;
  /** running, completed, failed, cancelled or unknown. */
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown';
  /** The summary text as far as it has arrived. */
  summary: string;
  truncated: boolean;
  /** What the agent said it compacted, when it said. */
  progress: number | null;
  turnId: string;
  subagent: string | null;
};

/** What an out-of-directory access does. */
export type AcpAccessKind = 'read' | 'write' | 'execute';

/** How an access was decided. 'pending' is a card waiting for the user;
 *  'granted' came from an earlier "allow for this session", 'yolo' from the
 *  session's YOLO mode, 'inside' from the session directory itself. */
export type AcpAccessDecision = 'pending' | 'allowed_once' | 'allowed_session' | 'granted' | 'yolo' | 'inside' | 'denied' | 'withdrawn';

/** A file change the host made for the agent. */
export type AcpFileDiff = {
  path: string;
  /** Null for a new file or when the previous content could not be kept. */
  oldText: string | null;
  newText: string;
  truncated: boolean;
  /** The file existed but its previous content was too large or not text. */
  previousOmitted: boolean;
};

export type AcpEnvVariable = { name: string; value: string };

/** One file or command access the host served for the agent: an approval card
 *  while pending, then the record of its decision. */
export type AcpAccess = {
  id: string;
  /** Named apart from the timeline item's own `kind` tag. */
  accessKind: AcpAccessKind;
  /** The file, or a command's working directory. */
  path: string;
  /** The command line of an execute access. */
  detail: string | null;
  /** What the agent adds to the environment of that command, while the card waits. Never sent to a phone. */
  environment?: AcpEnvVariable[];
  decision: AcpAccessDecision;
  /** The id to answer with acp_respond_access while pending; null once decided. */
  requestId: string | null;
  diff: AcpFileDiff | null;
  turnId: string;
  subagent: string | null;
  /** Set only for a card the user's own action raised (a dropped image): the path
   *  as the user gave it. It belongs to no turn, never holds the session in
   *  waiting_permission, and is answered only once or denied. */
  userPath: string | null;
};

/** One ordered timeline entry. Its place is fixed when it first appears. */
export type AcpTimelineItem =
  | ({ kind: 'message' } & AcpMessage)
  | ({ kind: 'tool' } & AcpToolCall)
  | ({ kind: 'notice' } & AcpNotice)
  | ({ kind: 'turn' } & AcpTurnEnd)
  | ({ kind: 'subagent' } & AcpSubagent)
  | ({ kind: 'access' } & AcpAccess)
  | ({ kind: 'elicitation' } & AcpElicitation)
  | ({ kind: 'plan' } & AcpPlanItem)
  | ({ kind: 'compaction' } & AcpCompaction);

/** One piece of media the conversation holds. The bytes are read by id (acp_media),
 *  never carried in a snapshot or an event. */
export type AcpMediaRecord = {
  id: string;
  kind: 'image' | 'audio' | 'file';
  mimeType: string;
  size: number;
  /** The message it arrived with, once the host knows which one it is. */
  messageId: string | null;
  /** The tool call that returned it, when a tool did. */
  toolCallId: string | null;
  /** user (attached here), inbound (sent by the agent) or tool. */
  source: 'user' | 'inbound' | 'tool';
  /** The bytes are held and can be read by id. */
  available: boolean;
  /** Why they are not: oversize, unsupported, undecodable, empty or not-reported. */
  reason: 'oversize' | 'unsupported' | 'undecodable' | 'empty' | 'not-reported' | null;
};

/** The bytes of one media record, for a preview. */
export type AcpMediaBlob = {
  mimeType: string;
  size: number;
  dataBase64: string;
};

/** How a terminal's command ended. */
export type AcpTerminalExit = {
  exitCode: number | null;
  signal: string | null;
};

/** One terminal the agent created, with its bounded output tail. */
export type AcpTerminal = {
  terminalId: string;
  command: string;
  cwd: string;
  output: string;
  /** Older output was dropped to stay within the byte limit. */
  truncated: boolean;
  /** Null while the command runs. */
  exitStatus: AcpTerminalExit | null;
  /** Released by the agent or ended with the session; output stays visible. */
  released: boolean;
  subagent: string | null;
  /** The agent ran the command itself and reported it on its tool call; read-only, cannot be stopped. */
  agentOwned: boolean;
  /** The agent published `cancel` for this terminal object: only then may the
   *  user ask the agent to stop it. */
  cancel: boolean;
};

export type AcpPlanEntry = {
  content: string;
  priority: 'high' | 'medium' | 'low';
  status: 'pending' | 'in_progress' | 'completed' | 'skipped' | 'failed';
};

export type AcpAvailableCommand = {
  name: string;
  description: string;
  hint: string | null;
};

export type AcpMode = {
  id: string;
  name: string;
  description: string | null;
};

export type AcpModes = {
  currentModeId: string;
  availableModes: AcpMode[];
};

export type AcpConfigChoice = {
  value: string;
  name: string;
  description: string | null;
  group: string | null;
};

/** One configuration selector: a select holds a string, a boolean holds true or false. */
export type AcpConfigOption = {
  id: string;
  name: string;
  description: string | null;
  category: string | null;
  type: 'select' | 'boolean';
  currentValue: string | boolean;
  options: AcpConfigChoice[];
};

export type AcpModel = {
  modelId: string;
  name: string;
  description: string | null;
};

export type AcpModels = {
  currentModelId: string;
  availableModels: AcpModel[];
};

/** Session settings as the agent declared them. */
export type AcpSessionConfig = {
  modes: AcpModes | null;
  options: AcpConfigOption[];
  models: AcpModels | null;
};

/** The configuration id that addresses the legacy model selector. */
export const ACP_LEGACY_MODEL_CONFIG = '_model';

export type AcpCost = {
  amount: number;
  currency: string;
};

/** Per-model token/cost attribution reported inside `usage_update._meta`. */
export type AcpModelUsage = {
  model: string;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cachedTokens?: number | null;
  totalTokens?: number | null;
  cost?: AcpCost | null;
};

/** Optional extended quota / turn / subagent usage metadata attached to `AcpUsage`. */
export type AcpUsageMeta = {
  tier?: string | null;
  modelUsage?: AcpModelUsage[];
  turnInputTokens?: number | null;
  turnOutputTokens?: number | null;
  subagentTokens?: number | null;
};

export type AcpUsage = {
  used: number;
  size: number;
  cost: AcpCost | null;
  meta?: AcpUsageMeta | null;
};

export type AcpSessionInfo = {
  title: string | null;
  updatedAt: string | null;
  /** Null until the agent actually reports usage. */
  usage: AcpUsage | null;
};

export type AcpImplementation = {
  name: string;
  title: string | null;
  version: string | null;
};

export type AcpPromptCapabilities = {
  image: boolean;
  audio: boolean;
  embeddedContext: boolean;
};

export type AcpSessionCapabilities = {
  list: boolean;
  resume: boolean;
  delete: boolean;
  close: boolean;
  fork: boolean;
  compact?: boolean;
  steer?: boolean;
};

/** One follow-up prompt suggestion published by `prompt_suggestions_update`. */
export type AcpPromptSuggestion = {
  label: string;
  prompt: string;
};

/** The system prompt modes the agent declared. Both false means none. */
export type AcpSystemPromptSupport = {
  append: boolean;
  override: boolean;
};

export type AcpAuthMethod = {
  id: string;
  name: string;
  description: string | null;
  type: string;
};

/** What the agent declared during initialize. */
export type AcpAgentDescriptor = {
  protocolVersion: number | null;
  agentInfo: AcpImplementation | null;
  promptCapabilities: AcpPromptCapabilities;
  sessionCapabilities: AcpSessionCapabilities;
  loadSession: boolean;
  authMethods: AcpAuthMethod[];
  /** v1 declares this under agentCapabilities.systemPrompt; v2 under capabilities.systemPrompt. */
  systemPrompt: AcpSystemPromptSupport;
  /** The agent published a sign-out method (v1 `logout`, v2 `auth/logout`). */
  logout: boolean;
  /** Optional adapter-parsed vendor extension flags from `initialize._meta`. */
  extensions?: Record<string, unknown> | null;
};

/** Which versions a launch may negotiate: v1 only, or the v2 Preview first. */
export type AcpProtocolPreference = 'v1' | 'auto';

/** Why a connection fell back to v1. */
export type AcpDowngradeReason = {
  code: number | null;
  requested: number;
  supported: number[];
  message: string;
};

/** Stable identifiers of what a negotiated version cannot do here; the view translates them. */
export type AcpConnectionLimit =
  | 'v1ClientServices'
  | 'v2NoClientServices'
  | 'v2NoModes'
  | 'v2ReplayNeedsResume'
  | 'remoteNoClientServices'
  | 'endpointNoClientServices';

/**
 * What one connection negotiated: the preference, the version actually in use,
 * the connection generation and what this version cannot do here.
 */
export type AcpConnectionDescriptor = {
  preference: AcpProtocolPreference;
  requested: number;
  version: number;
  generation: number;
  transport: 'stdio' | 'sshStdio' | 'http' | 'websocket';
  target: 'local' | 'remote' | 'endpoint';
  downgrade: AcpDowngradeReason | null;
  limits: AcpConnectionLimit[];
};

/** How a conversation is carried, and the one error that broke it. */
export type AcpTransportStatus = {
  kind: 'stdio' | 'sshStdio' | 'http' | 'websocket';
  target: 'local' | 'remote' | 'endpoint';
  /** The stored endpoint id, when `target === 'endpoint'`. */
  endpointId?: string | null;
  /** The endpoint's display name, for an endpoint connection. */
  name: string | null;
  host: string | null;
  scheme: 'ws' | 'wss' | null;
  secure: boolean | null;
  auth: 'none' | 'bearer';
  generation: number;
  phase: 'connecting' | 'ready' | 'reconnecting' | 'closed' | 'failed';
  error: AcpTransportError | null;
};

/** A connection-level failure. A certificate or host-identity problem is named
 *  and is never retried with verification off. */
export type AcpTransportError = {
  code: 'endpointUnreachable' | 'endpointCertificate' | 'endpointHostname' | 'endpointTls' | 'endpointTimeout'
    | 'endpointUnauthorized' | 'endpointStatus' | 'endpointProtocol' | 'endpointNoCredential' | 'streamClosed' | 'frameRejected';
  message: string;
  certificate: 'untrusted' | 'hostname' | 'handshake' | null;
};

/** What this host may do for the agent on this conversation's target. A remote
 *  target and an endpoint publish nothing and say why. */
export type AcpClientServices = {
  kind: 'local' | 'remote' | 'endpoint';
  /** `fs/read_text_file` and `fs/write_text_file` (v1 only). */
  fs: boolean;
  /** `terminal/*` (v1 only). */
  terminal: boolean;
  /** The composer's `@` file list. */
  files: boolean;
  /** Stable identifier of the reason nothing is published. */
  reason: 'sshTargetChannelUnverified' | 'endpointTransportNoTargetAccess' | null;
};

/** An HTTP or WebSocket endpoint, as the settings screen stores it. The row
 *  keeps a credential reference; the value lives in the shared credential
 *  store and is read for one connection only. */
export type AcpEndpointSettings = {
  id: string;
  name: string;
  kind: 'http' | 'websocket';
  url: string;
  auth: 'none' | 'bearer';
  credentialReference: string | null;
  /** A loopback development peer may speak HTTP/2 without TLS; a real endpoint
   *  always negotiates HTTP/2 over TLS. */
  http2PriorKnowledge: boolean;
};

/** One endpoint row as the settings screen shows it without connecting. */
export type AcpEndpointSummary = {
  id: string;
  name: string;
  kind: 'http' | 'websocket';
  url: string;
  host: string;
  scheme: 'ws' | 'wss';
  secure: boolean;
  loopback: boolean;
  auth: 'none' | 'bearer';
  credentialReference: string | null;
  http2PriorKnowledge: boolean;
};

/** The outcome of one connection test: a real handshake, closed again. */
export type EndpointTest = {
  ok: boolean;
  transport: AcpTransportStatus | null;
  agent: string | null;
  protocolVersion: number | null;
  services: AcpClientServices | null;
  error: string | null;
  certificate: 'untrusted' | 'hostname' | 'handshake' | null;
};

/** 'auth_required' waits for the user to log in with one of agent.authMethods. */
export type AcpSessionState = 'starting' | 'auth_required' | 'ready' | 'running' | 'stopping' | 'waiting_permission' | 'closed' | 'failed';

/** One request this client sent that the agent has not answered yet. Its `id` is
 *  the one the agent received; `acp_cancel_request` withdraws exactly that one. */
export type AcpOutgoingRequest = {
  id: number;
  method: string;
};

/** How far a submitted prompt got, and what the agent confirmed about it.
 *  'sent' was written but never confirmed; 'unknown' means the connection was
 *  lost first — never a success. */
export type AcpInsertion = {
  state: 'none' | 'sent' | 'confirmed' | 'failed' | 'unknown';
  /** The timeline message id the prompt was confirmed as. */
  messageId: string | null;
  /** The key this submission carried, when the user explicitly retried one. */
  idempotencyKey: string | null;
};

/** The v2 foreground lifecycle, as the agent reported it. In v1 it stays
 *  'unknown': v1 has no separate signal. 'cancelled' and 'failed' are the
 *  agent's own terminal states; every state this host does not define is
 *  reported as 'unknown' and settles nothing. */
export type AcpForeground = {
  /** Host-issued target for checked guidance. Missing on legacy or remote owners. */
  actionTurnId?: string;
  state: 'unknown' | 'running' | 'requires_action' | 'idle' | 'cancelled' | 'failed';
  stopReason: string | null;
  insertion: AcpInsertion;
};

/** One unit of background work the agent listed. */
export type AcpBackgroundItem = {
  kind: 'tool' | 'terminal' | 'session' | 'other';
  id: string;
  title: string;
  state: string;
  session: string | null;
};

/** The agent's background work. `known: false` means it never reported a list —
 *  which is not the same as an empty list. */
export type AcpBackground = {
  known: boolean;
  items: AcpBackgroundItem[];
};

/** Full state of one conversation, for a view that mounts later. */
export type AcpSessionSnapshot = {
  id: string;
  /** The saved SSH process can be reattached without agent history support. */
  hasSshOwner?: boolean;
  toolId: string;
  projectId: string | null;
  directory: string;
  mode: 'normal' | 'yolo';
  interaction: 'acp';
  /** 'stopping' is a turn the user stopped that has not reported its own result yet. */
  state: AcpSessionState;
  nativeSessionId: string | null;
  /** 'loaded' replayed history through session/load; 'resumed' continued it through
   *  session/resume without a replay. */
  resume: 'none' | 'unsupported' | 'loaded' | 'resumed' | 'failed';
  /** Why the session still needs a login: the agent's answer or the last failed
   *  login. Null once logged in. */
  authError: string | null;
  /** Everything the conversation produced, in arrival order. */
  timeline: AcpTimelineItem[];
  /** Request ids still waiting for the user's answer: authorization cards,
   *  out-of-directory approval cards and elicitation forms. */
  pending: string[];
  /** Categories the user allowed for the rest of this session. YOLO is the
   *  session's mode, not a grant. */
  grants: AcpAccessKind[];
  /** Terminals the agent created. */
  terminals: AcpTerminal[];
  /** Ids of terminal records the host dropped past its retention bound while a
   *  tool call still names them: their output was omitted, not empty. */
  omittedTerminalIds: string[];
  /** Every plan, in the order each first appeared. */
  plans: AcpPlanItem[];
  /** The entries of the newest plan; empty when the agent has none. */
  plan: AcpPlanEntry[];
  commands: AcpAvailableCommand[];
  config: AcpSessionConfig;
  info: AcpSessionInfo;
  agent: AcpAgentDescriptor;
  /** Which protocol version this connection negotiated, why, and its limits. */
  connection: AcpConnectionDescriptor;
  /** What the agent said about its own foreground turn, and whether the last
   *  prompt was confirmed as inserted. Independent of the local state. */
  foreground: AcpForeground;
  /** The agent's background work, keeping "not reported" apart from "none". */
  background: AcpBackground;
  /** Media this conversation holds, by id. Bounded; carries no bytes. */
  media: AcpMediaRecord[];
  /** Bounded, redacted standard-error lines; never a protocol body. */
  diagnostics: string[];
  /** The reason the last turn ended. Empty means no turn has ended yet; 'unknown'
   *  means the agent ended the turn without a reason this host recognizes. */
  lastTurnReason: '' | AcpTurnReason;
  /** Why the conversation is no longer live: empty while it is; otherwise 'closed'
   *  (the user closed it or the app shut down), 'exited' (the agent process or
   *  connection ended on its own) or 'failed' (the host could not finish or rebuild
   *  a connection). Only the last two are unexpected. */
  endReason: '' | AcpSessionEndReason;
  seq: number;
  /** What this host publishes and offers for this conversation's target. */
  services: AcpClientServices;
  /** How the connection is carried: stdio, sshStdio, http or websocket. */
  transport: AcpTransportStatus;
  /** Prompts waiting for the running turn to end. The host (or, over SSH, the
   *  remote session kernel) owns and sends them; the view only shows and edits. */
  queue: AcpQueue;
  /** Follow-up prompt suggestions from `prompt_suggestions_update`. */
  suggestions: AcpPromptSuggestion[];
  /** Whether the host approves the agent's requests without asking right now. */
  autoApprove?: boolean;
  /** Whether `autoApprove` may be switched while running (the entry's YOLO is the host's own). */
  autoApproveToggle?: boolean;
  /** Active shared-service tiered permission profile (R14). */
  permissionProfile?: AcpPermissionProfile;
  /** True when launched in YOLO with a runtime-locked adapter (`AcpYolo::Args`/`Mode`) (R14). */
  permissionProfileLocked?: boolean;
  /** Unix timestamp (ms) when the session entered `stopping`; null/absent otherwise (ADR-12). */
  stoppingSince?: number | null;
};

/** Whether a queued prompt waits for the current turn to end or steers mid-turn (R11). */
export type AcpQueueIntent = 'queue' | 'steer';

/** How mid-turn steering is delivered for this session's negotiated capabilities (R11). */
export type AcpSteerMode = 'native' | 'interruptFallback';

/** One waiting prompt's attachment, as the queue shows it. */
export type AcpQueuedAttachment = { kind: 'image' | 'audio' | 'file' | string; name: string };
export type AcpQueuedPrompt = { id: string; text: string; attachments: AcpQueuedAttachment[]; immediate?: boolean; intent?: AcpQueueIntent; steerMode?: AcpSteerMode; blockedByPending?: boolean; editing?: boolean };
export type AcpQueue = { items: AcpQueuedPrompt[]; paused: boolean; error: string };
/** One change to the queue. */
export type AcpQueueOp =
  | { op: 'guide'; turnId: string; interrupt: boolean; prompt:
      | { kind: 'queued'; id: string }
      | { kind: 'draft'; text: string; attachments: AcpAttachment[]; labels: AcpQueuedAttachment[] } }
  | { op: 'add'; text: string; attachments: AcpAttachment[]; labels: AcpQueuedAttachment[]; immediate: boolean }
  | { op: 'addSteer'; text: string; attachments: AcpAttachment[]; labels: AcpQueuedAttachment[] }
  | { op: 'update'; id: string; text: string }
  | { op: 'edit'; id: string | null }
  | { op: 'move'; id: string; delta: -1 | 1 }
  | { op: 'remove'; id: string }
  | { op: 'sendNow'; id: string }
  | { op: 'steer'; id: string }
  | { op: 'pause' }
  | { op: 'resume' };
export type AcpQueueChange = { queue: AcpQueue; taken: { id: string; text: string; attachments: AcpAttachment[]; labels: AcpQueuedAttachment[] } | null };

/** What a `status` event replaces: the run state a foreground or background report
 *  changes, without the timeline. */
export type AcpStatus = {
  state: AcpSessionSnapshot['state'];
  foreground: AcpForeground;
  background: AcpBackground;
  pending: string[];
  lastTurnReason: AcpSessionSnapshot['lastTurnReason'];
  endReason: AcpSessionSnapshot['endReason'];
  /** Unix timestamp (ms) when the session entered `stopping`; null/absent otherwise (ADR-12). */
  stoppingSince?: number | null;
};

/** One ordered event. The session id scopes it, so two panels never mix. */
export type AcpUpdate =
  | { kind: 'snapshot'; snapshot: AcpSessionSnapshot }
  | { kind: 'status'; status: AcpStatus }
  | { kind: 'chunk'; messageId: string; role: AcpRole; text: string; truncated: boolean; turnId: string; subagent: string | null }
  | { kind: 'tool'; call: AcpToolCall }
  | { kind: 'item'; item: AcpTimelineItem }
  | { kind: 'plan'; entries: AcpPlanEntry[] }
  | { kind: 'commands'; commands: AcpAvailableCommand[] }
  | { kind: 'config'; config: AcpSessionConfig }
  | { kind: 'info'; info: AcpSessionInfo }
  | { kind: 'pending'; pending: string[] }
  | { kind: 'terminal'; terminal: AcpTerminal }
  | { kind: 'media'; records: AcpMediaRecord[] }
  | { kind: 'queue'; queue: AcpQueue }
  | { kind: 'rekey'; from: string; to: string }
  | { kind: 'suggestions'; suggestions: AcpPromptSuggestion[] }
  | { kind: 'terminalOutput'; terminalId: string; text: string; dropped: number; truncated: boolean; exitStatus: AcpTerminalExit | null; released: boolean };

export type AcpEvent = { sessionId: string; seq: number } & AcpUpdate;

/** Files inside the session directory for `@` references. */
export type AcpFileList = {
  /** Relative paths with `/` separators, best matches first. */
  files: string[];
  /** The directory holds more files than were indexed. */
  truncated: boolean;
  source: 'git' | 'walk';
};

/** An image file dropped on the composer, read by the host for its preview and
 *  sent like a pasted image. */
export type AcpImageFile = {
  name: string;
  mimeType: string;
  dataBase64: string;
  size: number;
};

/** One session in the agent's own history. */
export type AcpNativeSession = {
  /** What LaunchRequest.resumeNativeId continues. */
  nativeId: string;
  title: string | null;
  updatedAt: string | null;
  cwd: string | null;
  /** The conversation the list was asked from. */
  current: boolean;
};

/** One page of the agent's session history; nextCursor is null on the last page. */
export type AcpNativeSessionPage = {
  sessions: AcpNativeSession[];
  nextCursor: string | null;
};

/** How a session's system prompt reaches the agent. Only a declared mode is sent. */
export type AcpSystemPromptMode = 'append' | 'override';

export type AcpSystemPrompt = {
  text: string;
  mode: AcpSystemPromptMode;
};

/** v1 encodes stdio, http and sse; v2 only stdio and http, stated explicitly. */
export type AcpMcpTransport = 'stdio' | 'http' | 'sse';

/**
 * One MCP server a conversation offers. The whole current set is resent on
 * every new or resumed session, so a removed entry disappears. `environment`
 * and `headers` travel to the agent for this attempt only: a restore record
 * keeps the server's identity and transport, never these values, so they must
 * be entered again after a restore.
 */
export type AcpMcpServer = {
  name: string;
  transport: AcpMcpTransport;
  /** stdio: the program to run. */
  command?: string;
  args?: string[];
  /** stdio: this attempt's values only; they are never stored or returned. */
  environment?: Record<string, string>;
  /** http/sse: the endpoint. */
  url?: string;
  /** http/sse: this attempt's headers only; they are never stored or returned. */
  headers?: Record<string, string>;
};

/** The primary selectors a launch may preselect: the protocol's `mode`, `model` and `thought_level` categories. */
export type AcpInitialSettingSelector = 'mode' | 'model' | 'thought_level';

/**
 * One value chosen before a conversation starts. The host applies it once the session is
 * ready and before the first prompt, only when the agent declares it; otherwise the agent's
 * default stays and one merged notice says so. `configId` names the option the agent declared
 * last time (or the legacy model selector); absent for a v1 session mode.
 * Mirrors `crate::acp::AcpInitialSetting`.
 */
export type AcpInitialSetting = {
  selector: AcpInitialSettingSelector;
  configId?: string | null;
  value: string;
};

const INITIAL_SETTING_SELECTORS: readonly AcpInitialSettingSelector[] = ['mode', 'model', 'thought_level'];
const MAX_INITIAL_SETTING_CHARS = 512;

function initialSettingText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text && [...text].length <= MAX_INITIAL_SETTING_CHARS && !/[\u0000-\u001f\u007f-\u009f]/.test(text) ? text : null;
}

/**
 * Read initial settings from any stored or received shape: an unknown selector, an empty or
 * multi-line value and a repeated selector are dropped (the first one wins), so an older preset
 * or a damaged entry reads as fewer choices rather than failing. Order follows the input.
 */
export function normalizeAcpInitialSettings(value: unknown): AcpInitialSetting[] {
  if (!Array.isArray(value)) return [];
  const out: AcpInitialSetting[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as Record<string, unknown>;
    const selector = INITIAL_SETTING_SELECTORS.find((entry) => entry === raw.selector);
    const settingValue = initialSettingText(raw.value);
    if (!selector || !settingValue || out.some((entry) => entry.selector === selector)) continue;
    const configId = initialSettingText(raw.configId);
    out.push(configId ? { selector, configId, value: settingValue } : { selector, value: settingValue });
  }
  return out;
}

/** Session environment forwarded on launch or endpoint start. */
export type AcpSessionEnvironment = {
  additionalDirectories?: string[];
  systemPrompt?: AcpSystemPrompt | null;
  mcpServers?: AcpMcpServer[];
  /** Mode, model and thought level chosen before start; applied once ready. */
  initialSettings?: AcpInitialSetting[];
};

/** Optional parameters forwarded to `acp_start_endpoint`. */
export type EndpointLaunchOptions = {
  protocol?: AcpProtocolPreference | null;
  mode?: 'normal' | 'yolo' | null;
  resumeNativeId?: string | null;
  sessionEnvironment?: AcpSessionEnvironment | null;
  initialPrompt?: string | null;
};

/** One changed file in a Git worktree (R3). */
export type AcpWorktreeChange = {
  path: string;
  oldPath: string | null;
  status: 'add' | 'modify' | 'delete' | 'rename' | 'copy' | 'untracked';
  staged: boolean;
  unstaged: boolean;
  additions: number | null;
  deletions: number | null;
};

/** Read-only summary of real Git worktree changes for one ACP session. */
export type AcpWorktreeChanges = {
  available: boolean;
  reason: 'not_git_repo' | 'ssh_unverified' | 'endpoint_unsupported' | 'git_missing' | 'read_failed' | null;
  branch: string | null;
  files: AcpWorktreeChange[];
  truncated: boolean;
};

/** Old/new content for one changed worktree file, compatible with `AcpDiff`. */
export type AcpWorktreeFileDiff = {
  path: string;
  oldPath: string | null;
  change: 'add' | 'modify' | 'delete' | 'rename' | 'copy' | 'binary';
  oldText: string | null;
  newText: string;
  isBinary: boolean;
  truncated: boolean;
};

/** Summary of one local Git pre-turn checkpoint (R5). */
export type AcpCheckpointSummary = {
  turnId: string;
  promptPreview: string;
  createdAtMs: number;
  changedFiles: number;
  paths: string[];
};

/** Availability and list of local Git checkpoints for one ACP session. */
export type AcpCheckpointList = {
  available: boolean;
  reason: 'not_git_repo' | 'ssh_unsupported' | 'endpoint_unsupported' | 'git_missing' | null;
  items: AcpCheckpointSummary[];
};

/** One file action planned by reverting to a checkpoint. */
export type AcpRevertFilePlan = {
  path: string;
  action: 'restore' | 'delete';
  externalModified: boolean;
};

/** Dry-run preview before reverting a single file or whole turn checkpoint. */
export type AcpRevertPreview = {
  turnId: string;
  path: string | null;
  files: AcpRevertFilePlan[];
  hasExternalConflicts: boolean;
};

/** Outcome of executing a checkpoint revert. */
export type AcpRevertResult = {
  turnId: string;
  restored: string[];
  deleted: string[];
  /** Undo record this revert left; null when nothing changed or the content exceeded the undo budget. */
  undoId: string | null;
};

/** Diff review scopes: turn/all use persisted checkpoints, worktree compares HEAD vs disk (R3). */
export type AcpReviewScope = 'turn' | 'all' | 'worktree';

/** Why a net file diff is unavailable. */
export type AcpReviewUnavailableReason =
  | 'ssh_unsupported' | 'endpoint_unsupported' | 'not_git_repo' | 'git_missing' | 'no_checkpoint'
  | 'checkpoint_gc' | 'unsupported_scope' | 'outside' | 'symlink' | 'unsupported_path'
  | 'too_large' | 'binary' | 'not_utf8' | 'not_found' | 'read_failed';

/** Checkpoint-net diff of one file: the scope's pre-turn content against the file on disk (ADR-1). */
export type AcpReviewFileDiff = {
  available: boolean;
  reason: AcpReviewUnavailableReason | null;
  /** Repository-relative path a hunk revert addresses. */
  path: string;
  /** Content before the turn; null when the file did not exist then. */
  baseText: string | null;
  /** Content on disk; null when the file does not exist now. */
  currentText: string | null;
  /** Blob id of the base, or `absent`. */
  baseRef: string;
  /** SHA-256 of the bytes on disk, or `absent`. */
  currentHash: string;
};

/** One net-diff hunk in `splitLines` numbering; a zero count marks a pure insertion or deletion. */
export type AcpHunkRange = {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
};

/** Outcome of reverting one hunk. */
export type AcpHunkRevertResult = {
  status: 'reverted' | 'conflict' | 'turn_busy' | 'unavailable';
  /** conflict: base_changed | file_changed | hunk_mismatch; unavailable: the review reason. */
  reason: string | null;
  path: string;
  undoId: string | null;
};

/** Outcome of staging or unstaging one reviewed worktree hunk (R3). */
export type GitHunkActionResult = {
  status: 'applied' | 'conflict' | 'unavailable';
  reason: string | null;
  path: string;
  deliveryStatus: GitDeliveryStatus | null;
};

/** Outcome of undoing the latest revert. */
export type AcpUndoResult = {
  status: 'restored' | 'changed_since_revert' | 'expired' | 'turn_busy' | 'unavailable';
  reason: string | null;
  /** Paths written back; for changed_since_revert the paths edited since the revert. */
  paths: string[];
};

/** One environment variable on a custom local stdio ACP agent (R16). */
export type AcpCustomAgentEnvVar = {
  key: string;
  value?: string | null;
  credentialReference?: string | null;
};

/** Full local desktop configuration for a custom stdio ACP agent (R16). */
export type AcpCustomAgent = {
  id: string;
  name: string;
  command: string;
  args: string[];
  cwd?: string | null;
  env: AcpCustomAgentEnvVar[];
  probeCapabilities: boolean;
  enabled: boolean;
  confirmed: boolean;
  sourceUrl?: string | null;
  packageSpec?: string | null;
  version?: string | null;
  description?: string | null;
  updatedAt: number;
};

/** Read-only sanitized summary for launcher & mobile `LaunchCatalog` (R16). */
export type AcpCustomAgentSummary = {
  id: string;
  toolId: string;
  name: string;
  command: string;
  args: string[];
  enabled: boolean;
  confirmed: boolean;
  sourceUrl?: string | null;
  packageSpec?: string | null;
  version?: string | null;
  description?: string | null;
};

/** Outcome of a real stdio JSON-RPC `initialize` handshake test (R16). */
export type CustomAgentHandshakeResult = {
  ok: boolean;
  agentName: string | null;
  agentVersion: string | null;
  protocolVersion: number | null;
  capabilities: AcpAgentDescriptor | null;
  error: string | null;
  diagnostics: string[];
};

/** Optional launch overrides when starting a custom local stdio ACP session (R16). */
export type CustomAgentLaunchOptions = {
  protocol?: AcpProtocolPreference | null;
  mode?: 'normal' | 'yolo' | null;
  projectId?: string | null;
  resumeNativeId?: string | null;
  sessionEnvironment?: AcpSessionEnvironment | null;
  initialPrompt?: string | null;
  environment?: LaunchEnvironmentSelection | null;
};

/** One configured official or private ACP Registry JSON source (R16). */
export type AcpRegistrySource = {
  id: string;
  name: string;
  url: string;
  official: boolean;
  enabled: boolean;
};

/** One parsed agent entry from an ACP Registry JSON document (R16). */
export type AcpRegistryEntry = {
  id: string;
  name: string;
  version: string;
  description: string;
  repository?: string | null;
  homepage?: string | null;
  command: string;
  args: string[];
  packageSpec?: string | null;
  archiveSha256?: string | null;
  env?: Record<string, string> | null;
  sourceId: string;
  sourceName: string;
  sourceUrl: string;
};

/** Result of fetching official + private ACP Registry sources (with offline cache fallback) (R16). */
export type AcpRegistryFetchResult = {
  entries: AcpRegistryEntry[];
  sources: AcpRegistrySource[];
  fromCache: boolean;
  cachedAt: number | null;
  warnings: string[];
};

/** Result of a read-only `/btw` side question against an active ACP session (R3). */
export type AcpSideQuestionResult = {
  supported: boolean;
  question: string;
  answer: string;
  thought?: string | null;
  truncated: boolean;
  latencyMs: number;
  notice?: string | null;
};
