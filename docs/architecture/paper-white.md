# Paper white: how to use the shared styles

The frame is warm off-white, each page is one white panel on it, and ink carries text, actions and selection. The dark theme is the same page on charcoal. Tokens live in `src/styles/tokens.css`; stylesheets use tokens only.

| Use | Rule |
| --- | --- |
| Primary button | Ink (`variant="primary"`, `--accent`), inverted in the dark theme. At most one per screen. Everything else is a secondary or `ghost` button. |
| Green | Work that runs or succeeded. Marks and progress use `--live`, words use `--success`, a tint is `--live-soft`. Never an action, a selection or a link. |
| Amber | Something waits for a person. The dot is `--wait`, words use `--warning`. |
| Red | Failed, or deletes. `--danger`. |
| State | One dot plus a short word at the end of the row. An idle item says nothing. Color never stands alone: the word or the tooltip names the state. |
| Selection, hover | `--selected` with a heavier title, `--row-hover`. No bar, outline or tint. Focus is `--focus-ring`; a text input darkens its border instead of adding a ring. |
| Rows | One line is `--row-h` (34px), two lines `--row-h-detail` (44px, a record) or `--row-h-config` (48px, a configuration). No rules between rows. Names stay on one line with an ellipsis. |
| Session list | `--rail-row-h` (32px) without a gap, `--rail-group-h` (24px) headings, `--rail-group-gap` between groups. |
| Cards | Radius 14 (`--radius-lg`), one hairline or one fill, never both. A card inside a card has no frame. A panel is as high as its content. |
| Shadow | Overlays (`--shadow-md`, `--shadow-lg`) and the home prompt only. |
| Secondary actions | Hidden until the row is hovered or focused, always visible on touch (`@media (hover: none)`). Hide them with `opacity`, so Tab reaches them, and list them in the row's More menu too. They lie over the time or reserve no space. |
| Type | Page title `--fs-page` 22, home greeting `--fs-hero` 26, object title `--fs-title` 15, body `--fs-body` 14, notes `--fs-caption` 12. `--font-mono` is for terminals, code and commands; paths, branches and numbers use the normal face. |
| Space | Vertical padding only as needed to hit and read a row. Empty space holds the next useful action or fact from existing data; otherwise the container shrinks. No decoration as filler. |

Sizes above are the standard density. Compact and relaxed restate the same tokens, and heights JavaScript lays out with (`DENSITY_METRICS`) must match them.

## Session names

`sessionNames` in `src/features/sessions/railTitle.ts` is the only source: the list, title bar, inbox, palettes, search and notifications all show its result. The order is the user's own name, a title from the CLI or its saved record, the first question, then "CLI · branch". A title that is only a mark, one character or the CLI's name counts as none, whatever the CLI. Rows of one group with the same name get their start time. Do not build another fallback chain at the place of use.

## The frame

The session list belongs to the workbench. Other pages have the narrow bar of icons and names and use all the width beside it. A page draws no sidebar of its own.

The title bar of a session shows, in this order: icon, name, project and branch, YOLO; at the end the inbox when something waits, changes with their count, split, More. Everything else is in More. A new conversation keeps its words and the input together above the middle until the first message.

## The tools page

From top to bottom: the title with the version and the one update entry, the managed CLIs as cards, one line with the tabs, the scope and the actions, then the open tab. More than ten CLIs become one-line cards with a search; a narrow page with more than four has the switcher in the title. Below the configurations stand facts already known about the other tabs; signing in is only looked up on the accounts tab.

The bar of a quota shows what is left. On a row a quota is one line that ends with one note: a warning, that the reading is old, or when it resets; the tooltip has the rest. MCP, Skills, Agents, Plugins and memory share `DocumentWorkspace`: without an open document the list has the whole width and is as high as its rows.

`node scripts/capture-tools-page.mjs` draws every tab and state with synthetic data and records row heights and visible rows.
