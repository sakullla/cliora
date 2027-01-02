# How to use the shared styles

(The file keeps the name of an earlier palette.) The desktop palette is Slate & Cobalt: a cool-slate frame (`#eef2f8` / `#0e1118`), pure white or deep obsidian-slate reading surfaces, cobalt primary actions (`--accent`) and soft cool-slate selection (`--selected`). Focus (`--focus`) and links (`--link`) share the cobalt blue family; green, amber and red name states. Tokens live in `src/styles/tokens.css`; stylesheets use tokens only.

| Use | Rule |
| --- | --- |
| Primary button | Cobalt accent (`variant="primary"`, `--accent`). At most one per screen. Everything else is a secondary or `ghost` button. |
| Blue | Primary actions (`--accent`), focus (`--focus`), text links (`--link`) and paths in a graph. |
| Green | Work that runs or succeeded. Marks and progress use `--live`, words use `--success`, a tint is `--live-soft`. Never an action, a selection or a link. |
| Amber | Something waits for a person. The dot is `--wait`, words use `--warning`. |
| Red | Failed, or deletes. `--danger`. |
| State | One dot plus a short word at the end of the row. An idle or normal item says nothing and carries no badge. Color never stands alone: the word or the tooltip names the state. |
| Selection, hover | `--selected` (and `--selected-hover`) with a heavier title, `--row-hover`. No bar, outline or tint. Focus is `--focus-ring`; a text input turns its border to `--focus` instead of adding a ring. A test rejects `--accent` in the outline or border of a focus rule. |
| Rows | One line is `--row-h` (44px), two lines `--row-h-detail` (60px, a record) or `--row-h-config` (64px, a configuration). No surrounding borders or rules between rows. Names stay on one line with an ellipsis. |
| Session list | `--rail-row-h` (36px) without a gap between rows, `--space-2` between the icon and the name, `--rail-group-h` (28px) headings (no heavy filled pills), `--rail-group-gap` between groups. |
| Cards | Radius 14 (`--radius-lg`), at most one hairline or one fill, never both. A card inside a card has no frame (no nested grey-in-white-in-grey boxes). A panel is as high as its content. |
| Copy | Plain user-facing language without engineering disclaimers, internal validation notes, or long read-only explanations. Show one concise warning only before a real risk or irreversible action; keep technical detail on demand. |
| Shadow | Overlays (`--shadow-md`, `--shadow-lg`) and the home prompt only. |
| Secondary actions | Hidden until the row is hovered or focused, always visible on touch (`@media (hover: none)`). Hide them with `opacity`, so Tab reaches them, and list them in the row's More menu too. They lie over the time or reserve no space. |
| Type | Page title `--fs-page` 22, home greeting `--fs-hero` 26, object title `--fs-title` 15, body `--fs-body` 14, notes `--fs-caption` 12. `--font-mono` is for terminals, code and commands; paths, branches and numbers use the normal face. |
| Space | Room before density: a page shows less and reads easily. Rows, groups and page edges take the standard tokens; do not tighten them for one more row. Empty space holds the next useful action or fact from existing data; otherwise the container shrinks. No decoration as filler. |

Sizes above are the standard density. Compact and relaxed restate the same tokens, and heights JavaScript lays out with (`DENSITY_METRICS`) must match them.

`--info` is a neutral note, not a color. Charts have their own `--chart-*` hues. A terminal can have the other theme than the app, so its chrome takes `--term-focus` and `--term-link`.

## Side panel & settings sub-views

`src/components/SidePanel.tsx` is a modal panel at the right edge for a flow beside its page: title, hint, back, footer, in three width presets (`size="narrow" | "medium" | "wide"`, 440 / 540 / 720px; forms and lists default to `medium`, side-by-side diffs use `wide`). Up to 760px of window width it takes the whole window. `closeDisabled` holds it open during a write, against Escape too. The focus returns to the control that opened it; pass `fallbackFocus` when that control can be removed or disabled meanwhile. `GuideDialog` shares this behavior through `useModalSurface`. Do not open one modal over another.

The flows that write or probe something (distilling a record, copying a memory, importing or updating Skills, probing MCP servers) use `FlowPanel` inside `SidePanel` without a fixed 4-step progress bar. Conflict-free saves and batch probes go directly to the result in one step; only overwriting an existing entry, deleting bundled files, or reviewing remote changes expands to a `wide` diff confirmation view. A change a person made is asked about inline in the footer (`[data-flow-leave]`) before it is lost; a value chosen for them is not. A panel steps aside while its page is hidden and comes back as it was.

Inside Settings, secondary editors and importers (remote hosts, SSH config import, ACP endpoints, custom agents) render in-place via `SettingsSubView` (`src/features/settings/SettingsLayout.tsx`) with a back button and Escape handling, never as a second `GuideDialog` stacked on top of Settings.

## Teams and comparisons

A team, a new team and a comparison are views of the main area (`src/features/sessions/stageView.ts`), not dialogs. The panes stay mounted below them, and choosing any session, from wherever, returns to the sessions. Each view has at most one primary button.

A team workspace is a command-center split workbench built on a full-width canvas without a permanent 1/3-width right pane. A single-row top bar carries the team name, status dot and thin progress bar, orchestration mode (`auto` / `semi_auto` / `manual`), the four-view switcher (Overview / Board / Graph / Changes), a multi-pane grid shortcut (when 2+ member sessions are live), at most one primary action (one-click recovery when restart-interrupted, accept-and-complete when all tasks finish, or pause/resume), and a More menu (goal details, activity stream, usage and limits, orchestration mode, add member, worktree cleanup, clone, switch/new/disband/delete history). Pending restart recovery, approvals (strictly blocking inline blind approval for secrets, forms, or logins), semi-auto dispatch confirmations, failures with single-line diagnostic previews, path conflicts, stalled reminders, and limit notices condense into a compact top action strip (`TeamAttention`, folding beyond three items; zero height when empty). Overview combines live member situational awareness (`TeamLiveRoster`, subscribing to 200ms-throttled ACP snapshots and on-demand directory changes), delivery summary (`TeamDeliverySummary`), and scannable task progress; Board provides a four-column Kanban view with legal drag/keyboard transitions; Graph fills the canvas with a non-overlapping status filter bar, upstream/downstream route highlights, downstream task creation, and floating corner controls; Changes aggregates read-only multi-worktree diffs (`<AcpDiff>`) offline by persisted directory, highlights cross-worktree same-file edits, and hands off read-only directory review to Twiglane (`twiglane_start_directory_review`, never inline Git commit/merge/PR). A permanent bottom `TeamCommandBar` (CSS Grid mirror zero-reflow sizing, `@member`/`@everyone`/`@file`, attachments, `Cmd/Ctrl+Enter`) stays available across non-terminal views. Member live inspector (stream/approvals/direct messaging or terminal task nudge), task detail/edit (with `bypass` vs `cascade_cancel` skip modes), runtime member add/edit/remove, denoised activity stream, usage/limits, goal details, and safe worktree cleanup (`TeamCleanupPanel`, sharing Compare's `useWorktreeCleanup` re-inspection and dirty/unmerged confirmation) open on demand in a right-hand `SidePanel` and restore focus on close. A new team (`TeamLaunchDialog`) is a centered single-focus page reusing project/workspace search, Git base ref & worktree prepare preview, rich `@` file/attachment/prompt goal input, starter presets (including 2-person `pair`), borderless member rows with model selection, orchestration mode, history cloning, and active-session expand-to-team seeding, with a single-line pre-launch summary.

A comparison (`CompareWorkspace`) integrates metrics into compact column headers without duplicate labels, uses toggle chips for follow-up targets, and after adopting a candidate shows only a compact single-row bar (primary Twiglane review + secondary worktree cleanup button) while keeping destructive cleanup details and confirmation in an on-demand `SidePanel`.

Agent teams are off by default (`agent_teams_enabled`), and optional post-restart auto-recovery (`agent_teams_auto_resume`) is also off by default: every entry point reads `agent_teams_enabled` and keeps zero background team calls while off. After an app restart, previously active teams enter safe standby (`preRestartActive: true`) without creating orphaned workbench tabs (`workbench_restore` skips team-owned sessions), allowing explicit one-click recovery (native session resume with cost watermark restoration, gracefully degrading to a fresh same-worktree session with bounded zero-secret handoff summary when unsupported) or opt-in auto-resume when both switches are enabled. While the sessions are still being read (`sessionsRead !== 'known'`), no member and no candidate is shown as ended.

## Words

Chinese says 工作树. Names of the code such as DAG, mailbox, Mission Control, 门禁, `ownedPaths` and "CLI env" do not appear in the interface: say task relations, messages, team, verification, paths and environment variables. `tests/native/ui-words.test.mjs` checks every entry of both dictionaries and finds entries that nothing uses; an exception is one key with its reason.

## Errors

Show a failure through `errorMessage`, `failureReason` or `formatFailure` of `src/lib/feedback.ts`, never `error.message`: a `TypeError` then becomes a general explanation with the next step, and its text goes to the console. A test looks for the raw form.

## Session names

`sessionNames` in `src/features/sessions/railTitle.ts` is the only source: the list, title bar, inbox, palettes, search and notifications all show its result. The order is the user's own name, a title from the CLI or its saved record, the first question, then "CLI · branch". A title that is only a mark, one character or the CLI's name counts as none, whatever the CLI. Rows of one group with the same name get their start time. Do not build another fallback chain at the place of use.

## The frame

The session list belongs to the workbench. Every other page has the wide sidebar with a name beside each icon (`--nav-rail-w`, 240px), not a narrow bar of icons; only the user folds it. A page draws no sidebar of its own.

The title bar of a session shows, in this order: icon, name, project and branch, YOLO; at the end the inbox when something waits, changes with their count, quick input, More. Quick input is there for a running terminal only: an icon with its name, the icon alone in a narrow window, and a dot while it is closed over an unsent draft. Everything else is in More, also the pane layout, which stands there from two sessions on with the number of panes or why they are folded. Its panel opens at the More button and gives the focus back to it. Only "restore" of an enlarged pane comes into the title bar by itself. A new conversation has its input at the bottom from the start, with its words in the middle of the free room; the first message does not move the input.

## The tools page

From top to bottom: the title with the version and the one update entry, the managed CLIs, one line with the tabs, the scope and the actions, then the open tab. The CLIs are always one line that slides sideways (trackpad, wheel, the arrows at its ends, arrow keys) and never wrap, without a tray around them. More than ten become smaller, and their search and filter stand in the title line; a narrow page with more than four has the switcher in the title. Below the configurations stand facts already known about the other tabs; signing in is only looked up on the accounts tab.

The bar of a quota shows what is left. On a row a quota is one line that ends with one note: a warning, that the reading is old, or when it resets; the tooltip has the rest. MCP, Skills, Agents, Plugins and memory share `DocumentWorkspace`: without an open document the list has the whole width and is as high as its rows.

`node scripts/capture-tools-page.mjs` draws every tab and state with synthetic data and records row heights and visible rows.

## The phone

`mobile-app/` has its own `mobile-app/src/styles/tokens.css`: it shares the corners and plain sizes of the desktop and keeps its slate and cobalt colors; type, spacing, layers and motion are its own. The rules above hold, with these differences:

- A page is a `Page` with a `PageHeader` from `components/ui`: back, one title, at most one text action and the More menu. Lists are `ListGroup` and `ListRow`, choices are `Select`, secondary actions are `MoreMenu`. A row is a name, one quiet line and one value at the end. Rows, groups and sheets have no frames, rules or badges, and a menu has no icons.
- At most one filled button is on the screen. In the wide layout the list keeps a filled "New session" only while nothing is open beside it.
- What waits for the person comes first: on the home page as a group with the request in its row, in a conversation in the place of the message box. A command that may be outdated is not shown: when the computer speaks and nothing in the list looks different, the command is hidden until the next summary. Only while the computer keeps speaking, after three summaries in a row, it stays and the list is read again and again instead, at least 350 ms apart; a session that moved has its command read again, and the text stays meanwhile only if three reads in a row found the same one.
- Unread is a heavier name and one dot at the end of the row, and a screen reader hears the word. It never changes the order or the number on the app icon. A muted session says so in its note, wherever it is listed.
- With several computers the list can show all of them; each row then begins its note with the computer. One computer that is away is one line above the list and does not hide the others.
- What fills the message box never sends and never replaces a draft: short replies, recently sent messages, prompts, dictation and quotes go behind what is there.
- A file shows its name, its progress and its own reason when it fails, with the retry beside it. Only the file that failed is asked for again.
- The bar for selected text lies above the message box, not at the selection, where the menu of the system is.
- The input of a terminal grows to a quarter of the screen. Lines that would run one by one are confirmed first.
- Every touch target is 44px. A field is at least 16px, so that iOS does not zoom.
- An error says what happened and what to do, on the page it belongs to. A message for something that is no longer on the screen is a toast. A long toast stays longer and can be closed, one with an action is a way there. An operation without an answer is "result unknown" and is checked, never called failed.
- A toast lies inside the part of the page that scrolls, above a request, the message box and the button at the bottom, and follows their height and the keyboard. Such a part is marked `data-toast-room`; every new page that does not use `Page` needs the mark. A sheet or menu that lifts the toast is marked `data-toast-floor`. An open sheet dims it.
- The paired machine is always "电脑" / "computer". "Host" is only an SSH host.
