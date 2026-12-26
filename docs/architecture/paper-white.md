# How to use the shared styles

(The file keeps the name of an earlier palette.) The frame is cool slate, each page is one white panel on it, and cobalt carries actions, selection and focus. The dark theme is the same page on deep slate. Tokens live in `src/styles/tokens.css`; stylesheets use tokens only.

| Use | Rule |
| --- | --- |
| Primary button | Cobalt (`variant="primary"`, `--accent`). At most one per screen. Everything else is a secondary or `ghost` button. |
| Green | Work that runs or succeeded. Marks and progress use `--live`, words use `--success`, a tint is `--live-soft`. Never an action, a selection or a link. |
| Amber | Something waits for a person. The dot is `--wait`, words use `--warning`. |
| Red | Failed, or deletes. `--danger`. |
| State | One dot plus a short word at the end of the row. An idle item says nothing. Color never stands alone: the word or the tooltip names the state. |
| Selection, hover | `--selected` with a heavier title, `--row-hover`. No bar, outline or tint. Focus is `--focus-ring`; a text input darkens its border instead of adding a ring. |
| Rows | One line is `--row-h` (44px), two lines `--row-h-detail` (60px, a record) or `--row-h-config` (64px, a configuration). No rules between rows. Names stay on one line with an ellipsis. |
| Session list | `--rail-row-h` (36px) without a gap between rows, `--space-2` between the icon and the name, `--rail-group-h` (28px) headings, `--rail-group-gap` between groups. |
| Cards | Radius 14 (`--radius-lg`), one hairline or one fill, never both. A card inside a card has no frame. A panel is as high as its content. |
| Shadow | Overlays (`--shadow-md`, `--shadow-lg`) and the home prompt only. |
| Secondary actions | Hidden until the row is hovered or focused, always visible on touch (`@media (hover: none)`). Hide them with `opacity`, so Tab reaches them, and list them in the row's More menu too. They lie over the time or reserve no space. |
| Type | Page title `--fs-page` 22, home greeting `--fs-hero` 26, object title `--fs-title` 15, body `--fs-body` 14, notes `--fs-caption` 12. `--font-mono` is for terminals, code and commands; paths, branches and numbers use the normal face. |
| Space | Room before density: a page shows less and reads easily. Rows, groups and page edges take the standard tokens; do not tighten them for one more row. Empty space holds the next useful action or fact from existing data; otherwise the container shrinks. No decoration as filler. |

Sizes above are the standard density. Compact and relaxed restate the same tokens, and heights JavaScript lays out with (`DENSITY_METRICS`) must match them.

## Session names

`sessionNames` in `src/features/sessions/railTitle.ts` is the only source: the list, title bar, inbox, palettes, search and notifications all show its result. The order is the user's own name, a title from the CLI or its saved record, the first question, then "CLI · branch". A title that is only a mark, one character or the CLI's name counts as none, whatever the CLI. Rows of one group with the same name get their start time. Do not build another fallback chain at the place of use.

## The frame

The session list belongs to the workbench. Every other page has the wide sidebar with a name beside each icon (`--nav-rail-w`, 240px), not a narrow bar of icons; only the user folds it. A page draws no sidebar of its own.

The title bar of a session shows, in this order: icon, name, project and branch, YOLO; at the end the inbox when something waits, changes with their count, split, More. Everything else is in More. A new conversation has its input at the bottom from the start, with its words in the middle of the free room; the first message does not move the input.

## The tools page

From top to bottom: the title with the version and the one update entry, the managed CLIs, one line with the tabs, the scope and the actions, then the open tab. The CLIs are always one line that slides sideways (trackpad, wheel, the arrows at its ends, arrow keys) and never wrap, without a tray around them. More than ten become smaller, and their search and filter stand in the title line; a narrow page with more than four has the switcher in the title. Below the configurations stand facts already known about the other tabs; signing in is only looked up on the accounts tab.

The bar of a quota shows what is left. On a row a quota is one line that ends with one note: a warning, that the reading is old, or when it resets; the tooltip has the rest. MCP, Skills, Agents, Plugins and memory share `DocumentWorkspace`: without an open document the list has the whole width and is as high as its rows.

`node scripts/capture-tools-page.mjs` draws every tab and state with synthetic data and records row heights and visible rows.
