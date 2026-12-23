# Design rules

The rules the dashboard (`apps/web`), Maple Local (`apps/local-ui`) and their kit (`packages/views`,
`packages/ui`) follow. Tokens live in
`packages/ui/src/styles/tokens.css`; the `maple/*` lint rules named below enforce them in CI
(`scripts/oxlint-plugins/design-rules.mjs`, `systomic-rules.mjs`, `ui-kit-rules.mjs` and
`consistency-rules.mjs`, registered in `maple.mjs`). A rule you need to break gets a new token, not
an exception at the call site.

Run `bun run lint:ui` to check all four workspaces. The element rules follow local constants,
relative imports, `@/`, `@maple/views/` and `@maple/ui/`, including aliases and re-exports. They
read literal records and maps indexed by state, simple helpers (including early returns and
switch arms), conditional classes, templates, concatenation, `cn` and arrays joined with a space.
Each possible layout is checked separately. A row that switches to a grid can stay a raw element.

Keep Tailwind utilities whole. For example, choose `active ? "bg-primary" : "bg-muted"` instead
of interpolating a colour into a utility name. `maple/no-dynamic-utility` flags common utility
names built from fragments, even when the suffix is unknown.

`maple/style-states` checks assembled classes and inline declarations at builder calls, kit
overrides, `styleText` calls and DOM writes. It can catch a slow fade in an error state or a
hover style combined with a transition even when no scene renders that branch. The source
analysis never executes the view. It bounds evaluation to 64 alternatives per expression,
24 levels of nesting and 512 node visits. Unknown values can leave a state unresolved.

`bun run lint:ui` also runs `bun run ui:variants:check`. It loads the kit's `*.styles.ts` modules
and calls the exported `variants()` builders with defaults, each named choice and explicit
`null` selections. It combines choices that affect interaction, motion or compound selectors.
Keep new variant builders exported from a kit styles module so the check can discover them.

For values known only when a view runs, the Vite plugin in `scripts/ui-runtime-plugin.mjs`
checks classes and inline styles in development and Vitest. It checks Effect UI builder arguments,
kit overrides and direct DOM writes against the shared token, motion and appearance rules. A
violation fails the test after the view finishes rendering. Development logs the source location and
rule once without printing runtime data. Production builds omit the plugin.

In development the app root is also observed for inserted elements and changes to `class` and
`style`. The Chromium project in `packages/views` observes the test document and drains pending
changes at teardown. This catches writes from live updates and resize callbacks, including
intermediate values replaced in one frame. It checks authored attributes, since computed
styles resolve tokens to literal colours. The chart library's hidden canvas paint probe and
its tooltip shell defaults have separate handling. The tooltip content is checked normally.

Add a browser test for each new data or layout path. The log stream and donut chart tests
exercise empty batches, refreshed data and fractional widths. Source instrumentation also
checks for invalid numbers such as `NaNpx` before the browser drops the declaration.
Runtime checks see only paths that run and do not inspect canvas pixels, iframe contents or
shadow trees. Source rules still decide whether every branch can use a stack or typography component.
Keep colours that represent data in the dedicated chart, picker, model-brand or public-page
preview properties. Ordinary UI colours, including fixed vendor marks, use the theme tokens.
`bun run check:tokens` also compares all 48 service identity colours to their canvas fallbacks.

For stylesheets, `bun run ui:css:check` checks colours, shadows, radii, tracking, weights and explicit
motion durations. The 300 ms limit applies to UI motion. Delays and looping loaders are separate.

## Build from the kit

Pages compose the kit (`packages/views/src/kit`, each app's `src/kit`; index in
`packages/views/src/kit/INDEX.md`). A control, heading or pattern a page needs and the kit lacks is built
in the kit, and the pages that already hand-roll it move onto it. Outside the kit, lint bans raw
controls, table parts, divided lists, chip-styled `code` and hand-drawn hairlines
(`maple/no-raw-control`), links drawn as a link or a row (`maple/no-raw-link`), a `div` with a
click handler (`maple/no-clickable-div`), raw headings (`maple/no-raw-heading`) and building a
component from its kit styles (`maple/no-kit-styles-in-pages`). A run of text on the type scale is
`typography` (`maple/prefer-typography`) and a flex row or column is `hstack`/`vstack`
(`maple/prefer-stack`). Colours, type sizes, line heights, tracking and spacing come from tokens
(`maple/no-raw-color`, which also reads palette utilities and colour values in style objects;
`maple/no-arbitrary-text-size`; `maple/no-arbitrary-spacing`), and a colour utility must name a token
tokens.css defines (`maple/no-unknown-color-token`: a typo like `text-severity-ok` draws nothing). Write
Tailwind 4 spellings: `bg-linear-to-t`, `rounded-sm`, `grow` (`maple/no-legacy-utility`). Existing violations are counted per
file in `scripts/oxlint-plugins/ui-kit-baseline.json`, which only shrinks (`bun run lint:ui-baseline`).
A kit component that owns its look (`button`, `badge`, `textLink`, `panel`, `eyebrow`, `tableHead`,
headings, …) is placed by its `className`, never restyled by it: type, colour, radius and shadow
come from its options, and a look the options lack becomes a new variant in the kit
(`maple/kit-class-layout-only`). A status dot, chip or divided list rebuilt from raw classes is
the kit call (`maple/no-handrolled-kit-look`). These rules read Effect UI views
(`h.div.class(…)`, `.attrs({ class })`, `.on("click", …)`) through
`scripts/oxlint-plugins/markup.mjs` and name the kit component (`Button`, `Typography`, `HStack`). A class string repeated across 3+ page files is counted in `scripts/ui-class-patterns.json` and may
only shrink (`bun run ui:patterns:check` in CI).

## Page layout

- A hub or list page names itself through `dashboardPage`: a `title` and a one-line `description`, a
  plain sentence saying what the page shows. Counts can join it; no custom subtitle under the title.
- The body's spacing is the `gap` option: `lg` on hubs and lists, `md` on detail pages. No
  `space-y-*` or gap wrapper around the top-level blocks in its place. The one exception is cost's
  `grid gap-6`: its panels shrink in the flex column.
- The description is its own full-width row under the title. Header actions wrap under the title when
  they run out of room; they never shorten it. A chip or status that describes the title sits beside it
  (`titleAdornment`, or `meta` in `pageHeroParts`), not in a row of its own.
- Width: `settings` for settings pages and their sub-pages, `full` for a canvas, the default for the rest.
- Search, filters and view switches above a list are `listToolbar`: view switches lead, search and
  filters trail. With no view switch, search leads.
- Filter rails and right panels dock at `xl` (1280px); below it they open as a sheet. A filter rail stays
  while its page fails, so the page keeps its shape; it steps aside only when there is nothing to filter.
- The sidebar starts as icons below `lg` (1024px) until its toggle is used; that choice is kept.
- Inside the page column, layout answers to the column (`@…/page`), never to the window (`md:`, `lg:`):
  the sidebar and a rail take up to half of it. `StatRail` and `FleetBand` are containers of their own
  (`@…/rail`, `@…/band`), and a caller that overrides their columns uses those steps.
- The primary "New X" button sits in the header actions once rows exist, and in the empty state
  before; never both, and never as a row inside the list.

## Lists and sections

- Entities with columns (name, status, counts, last seen) are a table: `dataTable` where it fits, else
  the kit `table` with `rowLink`. A short list of one-line items with no columns is `listRow` in
  `dividedList`. A hub inbox of rich rows is `gridListRow` in `borderedBox` + `dividedList`; a hub tab
  that is columnar (SLOs) keeps a table, framed in the same `borderedBox`.
- A titled section on a detail page is `panel` + `panelHeader` (its `description` is the quiet line
  under the title). Its title is 13px medium in `foreground`, a step above the rows it names; only
  eyebrows and column heads are 11px and muted. A chart section is `chartCard`. A settings form section is `settingsSection`; a
  create or edit form section is `formSection`. A free-standing section title is `sectionHeading`; a
  group label inside one is `eyebrow`.

## Bars and sheets

- A form, editor or step flow pins its actions in the kit `actionBar`: a floating card at the bottom
  of the scroll area, status or Back on the left, buttons on the right, primary last. The settings
  `saveBar` is the `pill` shape of `actionBar`: a compact, centred float that shows while edits
  are unsaved, with Mod+S to save. Every unsaved-edits bar is `saveBar` (`changeCount`, `context`
  and `saveLabel` cover the variations); an `actionBar` labelled "Unsaved changes" is flagged
  (`maple/one-save-bar`). A hand-built sticky bottom bar is
  flagged (`maple/no-handrolled-kit-look`).
- A side sheet's width is its `size`, picked by what it holds: `default` a filter list or a few
  fields, `detail` a peek at one item, `form` a create or edit form, `wide` a log, review or guide,
  `full` a trace waterfall. Never a `max-w-*` in its className (`maple/sheet-size`).

## Type and spacing

- Weights are `font-normal`, `font-medium` and `font-semibold` (`maple/font-weight-scale`).
- The interface reads in Geist. Chrome (nav rows, buttons, inputs, selects, tabs, breadcrumbs) is
  13px (`text-ui`). Numbers stay in Geist and line up with `tabular-nums` (`numeric` on
  `typography`); `font-mono` (`mono`) is for machine text: log lines, ids, code, queries, versions,
  hostnames. Both on one string or options object is flagged, and so is mono around a formatted number
  or a list's size (`maple/no-mono-numbers`).
- Units follow the number with no space (`156ms`, `2.5s`), counts take an uppercase suffix (`4.6K`), and
  byte sizes keep their space (`9.9 GB`).
- A group, column or stat label is the `eyebrow` kit: sentence case, no tracking. Uppercase is for a
  machine tag (a badge `tag`, a log level, the `mono` eyebrow) and takes `tracking-caption` (0.08em)
  or `tracking-overline` (0.12em).
- Display type may use `tracking-tight`. The account wordmark and headline use
  `tracking-headline` (−0.03em). The italic Maple Air heading uses `tracking-italic-display` (−0.05em).
  Tailwind's `tracking-wide`, `-wider`, `-widest` are banned (`maple/tracking-tokens`).
- Spacing moves in half steps (2px). A quarter step (`gap-0.75`, `pl-3.75`) is an odd pixel; when a
  pixel offset is the point (centring a dot on a text line, meeting a rail), write it from a scale
  value: `mt-[calc(--spacing(1)+1px)]` (`maple/no-off-grid-spacing`).

## State is instant, only movement eases

Hover, press, selection and colour changes land in the frame they happen. Transitions are for
things that move: a popup or sheet entering, a chevron turning, a height opening.

- A colour never eases: no `transition-colors` and no colour property inside `transition-[…]`,
  even when the change comes from a parent (`group-hover:`), selection or focus. Bare `transition`
  and `transition-shadow` are banned on a string with `hover:` or `active:` (`maple/instant-state`).
- A reveal on hover or press is instant too: no `transition-opacity` beside `hover:opacity-*` or
  `group-hover:opacity-*` (`maple/instant-state`).
- Never `transition-all`; name what moves (`maple/no-transition-all`).
- Anything that folds open uses the kit's `DisclosureChevron`: one glyph that turns, never a right and
  a down chevron that swap. Where only a parent attribute knows the state, use its exported
  `disclosureChevronStyles`.
- A mark that draws itself in (a check, a radio dot) does so only under the user's own press
  (`in-focus:starting:`), so a page or a scrolled list that mounts checked boxes stays still.
- Every `hover:` has an `active:` twin in the same string, so a press on touch shows what a hover
  shows (`maple/hover-needs-active`).
- UI entrances, exits and state transitions stay at or under 300ms (`maple/max-animation-duration`).
- `animate-enter` fades an element in once, from `[--enter-y:…]` away and at `[--enter-scale:…]`. It
  carries `motion-reduce:animate-none`, or sits behind `motion-safe:`, in the same string
  (`maple/reduced-motion`).
- Anchored popups and menus that scale in set an `origin-*` utility (`origin-(--transform-origin)` or
  an explicit corner) so they grow from their trigger rather than their center (`maple/origin-aware-scale`).
- Blur and backdrop-blur radii stay at or under 20px (`blur-lg`, 16px); larger glows use a radial
  gradient instead of a heavy blur pass (`maple/max-blur`).

## Shadows and corners

Depth comes from surfaces and the hairline. The only shadows are tokens, colour included
(`maple/no-raw-shadow` bans sizes, arbitrary values and `shadow-black/10`-style colours):

| Utility                                                   | Use                                                                   |
| --------------------------------------------------------- | --------------------------------------------------------------------- |
| `shadow-raised`                                           | A control or card lifted off its surface                              |
| `shadow-popup`                                            | Menus, popovers, selects, dialogs, sheets, toasts                     |
| `shadow-float`                                            | A bar floating over its page (the `actionBar` pill), deep in dark     |
| `shadow-control`                                          | A control's 1px highlight (a shade in light, a line of light in dark) |
| `shadow-accent-start`                                     | The current row's leading accent bar                                  |
| `shadow-overflow-up`                                      | A sticky footer over scrolled content                                 |
| `shadow-rule-bottom`                                      | A sticky table header's bottom rule                                   |
| `shadow-backdrop-below`                                   | The surface continued under a floating action bar                     |
| `shadow-boot-scan`                                        | Glow on the loading indicator                                         |
| `shadow-air-control`, `shadow-air-hud`, `shadow-air-card` | Maple Air controls, instruments and end card                          |
| `shadow-key`                                              | A keycap (`kbd`): ring, lit top edge, bottom lip, 1px drop            |
| `shadow-thumb`                                            | The switch thumb standing on its track                                |
| `inset-shadow-highlight` / `inset-shadow-pressed`         | A filled button at rest / pressed                                     |

A filled button (`default`, `destructive`) carries `before:bg-sheen`: the `--fill-sheen` gradient,
a faint light falling from the top edge. It drops when the button is pressed or disabled. Nothing
else takes a gradient fill.

A menu, popover, select or listbox is drawn by `popupSurfaceStyles`: `border-popup-edge`, the popover
fill, `shadow-popup` and the lit top edge; the caller adds the radius. The popup edge is `border` in
light and a line of light in dark, where `border` on a popup is 1.13:1. Dividers inside keep `border`.
A flush popover sets `PopoverPortal`'s `padding`, never a `p-*` class.

Corners come from the radius scale (`maple/no-arbitrary-radius`). A fill inset 1px inside a
bordered box takes its parent's radius minus 1px: `before:rounded-lg-inset` inside `rounded-lg`.
`rounded-2xs` (1px) is for hairline bars, `rounded-dot` for service and severity dots.

## Colour

- Text greys are solid steps: `foreground`, `foreground-soft`, `muted-foreground`,
  `foreground-subtle`, `foreground-faint`. They read the same on a tinted row. Text never takes a
  `/NN` opacity, grey or tone (`maple/no-faded-text`). `foreground-subtle` is the last step that
  carries information (4.5:1 on the page, a card and a wash); `foreground-faint` is near 2:1, so it is
  for separators and empty cells, never a value, a label or a placeholder (`maple/no-faint-text`).
- A tone as text is its ink. `text-primary`, `text-severity-*`, `text-success`, `text-warning` and
  `text-info` resolve to the tone's `--*-ink` (the `--text-color-*` block in tokens.css): a deeper
  step of the hue in light, where the fill itself is near 3:1 as type, and the fill in dark. Fills,
  borders and strokes keep the tone. Write the utility; never a fill token as `color` in a style
  object.
- A service's name as text is `getServiceInk(name)`; its dot, bar or line is `getServiceColor(name)`.
  The fill is near 3:1 as type on white.
- One status, one colour: a status class (`4xx`) and its tone wear the same token on every page. A change
  with no good direction (log volume, traffic) is a `neutral` `Delta`, never green or red.
- Selected text is `primary-foreground` on `primary`, set once in tokens.css: an opaque pair, so it
  reads the same over muted text or a tone. A chip keeps its own look when selected (a kit `badge`,
  or a label on a solid fill: `text-on-fill`, `text-primary-foreground`): a band inside a fill
  only fights it, so a thin underline in the chip's own ink marks the selected letters. No `selection:` utility at a call site.
- Washes are translucent and read the same on any surface: `surface-faint`, `surface-sunken`,
  `surface-strong`.
- A see-through surface is a token, never `bg-background/NN` or `bg-card/NN`
  (`maple/surface-translucency`): `surface-well` is an inset well on a card, `surface-float` (with
  `backdrop-blur-sm`) a label over a chart, map or media, `scrim` the layer behind a dialog,
  `scrim-panel` the lighter, unblurred one beside a side panel (the page stays readable).
- Layers come from the z scale, never `z-[…]` (`maple/no-arbitrary-z`): `z-1`..`z-10` inside a
  surface, `z-50` dialogs and sheets, `z-55` popovers and tooltips, `z-60` toasts and nested lists.
  A popup takes a popup radius (`maple/popup-radius`).
- Every step flow (connect page, setup dialog, onboarding) shows its progress with `answerTrail`:
  done steps as answer chips, the current one underlined in primary, sans, no numbers. Marking
  `aria-current="step"` anywhere else is a second trail (`maple/one-step-trail`).
- Neutral washes never take a `/NN`: `bg-muted/50` is `bg-surface-sunken` (`maple/surface-washes`).
- Hover fills: a row, list item or chip hovers `bg-surface-sunken`, and a chip already on
  `surface-sunken` hovers `surface-strong`. A control (ghost button, toggle, tab, menu trigger)
  hovers `bg-accent`, and only the kit in `packages/ui` draws one. `hover:bg-muted` is never right
  (`maple/surface-washes`). The highlighted row of a menu, select or listbox is `bg-surface-highlight`:
  `accent` on a dark popup is 1.08:1. A sidebar row hovers `bg-sidebar-accent/50`, half its selected tint:
  the sidebar is already grey in the light theme, where a neutral wash does not show.
- Hover outlines: a pickable card or chip hovers `border-border-strong`, a toned one its tone's
  `-a4` edge. `ring` is focus only, and `foreground` or a `/NN` tone is never a hover edge
  (`maple/hover-edge`).
- A checked, mixed or on control is filled with `primary`; a mixed checkbox never looks unchecked. An
  unchecked box or radio is drawn by its edge alone, so it takes `control-edge` (3:1) and hovers
  `control-edge-hover`; an input keeps `border-input`. A switch draws `switch-track` and
  `switch-thumb`, which dims to `switch-thumb-off` in dark.
- A sticky table header paints the surface it sits on: `TableHeader`'s `surface` (`card` in a tile).
- A photo carries a 1px `border-image` edge inside its bounds, pure black or white, never a tinted
  hairline. A logo on its own surface goes without.
- Disabled dims to `opacity-64`, the same on every control and menu item
  (`maple/disabled-opacity`).
- Focus draws one ring: solid `ring-ring` (`ring-1` inset on a row, `ring-2` on a control), or an
  input's soft halo `ring-[3px] ring-ring/24`, which needs `border-ring` to carry it (a
  borderless control takes the solid ring). No other ring alpha (`maple/focus-ring`). Use
  `focus-visible:` rather than `focus:` so mouse clicks do not draw keyboard focus styles
  (`maple/focus-visible`).
- Full-viewport heights use `dvh` (`h-dvh`, `min-h-dvh`, `100dvh`) rather than `h-screen` / `100vh`
  so mobile browser toolbars do not clip the bottom (`maple/prefer-dvh`).
- Text inputs stay at `text-base` (16px) on phones and step down at `sm:` (`text-base sm:text-ui` /
  `text-base sm:text-xs`) so iOS Safari does not auto-zoom on focus (`maple/input-font-size`).
- Interactive controls smaller than 24px (`size-4`–`size-5`) expand their hit target with a
  pseudo-element (`relative after:absolute after:-inset-1` or `pointer-coarse:after:min-h-11
  pointer-coarse:after:min-w-11`, `maple/hit-slop`).
- Scrolling dropdowns, menus and listboxes with vertical padding set matching `scroll-py-*` so
  keyboard navigation keeps the gap instead of scrolling items flush against the edge
  (`maple/dropdown-scroll-padding`).
- A tone's washes and edges use its alpha steps, never a `/NN` under 50
  (`maple/tone-alpha-steps`): `-a1` a faint wash, `-a2` a toned box's fill, `-a3` its edge, `-a4`
  a strong edge. The steps run lighter in dark (`--tone-a1`..`--tone-a3`), where a saturated
  tone mixed into a dark card turns muddy at the light theme's strength. A toned box takes its tone's edge, not the grey hairline:
  `bg-severity-error-a2 border-severity-error-a3`. Tones: `primary`, `destructive`,
  `severity-*`. `success` and `info` have no steps of their own: write `severity-info` and
  `severity-debug`. tokens.css defines only the steps in use, so add one there when a view first needs it.

## Icons

An icon straight inside neutral text draws one solid step under it (the icon ink in tokens.css),
and follows the text on hover. A parent that turns to a tone on hover keeps its icon at full
tone. Never fade an icon with `opacity-*`; give it a quieter text colour
instead. Only a reveal (`opacity-0` → `opacity-100`) sets opacity (`maple/no-dimmed-icon`).

## Waiting

A skeleton, bar or chart ghost, shows at once, with no delay or fade-in; every sweep runs on one
clock (`syncSkeletonSweeps`). Data lands the same way: no fade, slide, stagger, chart wipe or rolling
number when a page, panel or chart fills in. A navigation draws the page entered at once, never holding the page
left while it loads. Every tooltip waits the one open delay, `Tooltip.OPEN_DELAY`
(`maple/single-tooltip-delay`).

## Copy

`maple/ui-copy` and `maple/empty-copy` hold the rules below that can be read from a string.

- Failures read "Couldn't {verb} {object}", never "Failed to …", "Could not …", "Unable to …" or
  "… failed to load" (`maple/couldnt-copy`).
- A button is a verb and its object: "Create dashboard", not "Submit".
- No em dashes and no exclamation marks in UI strings. A lone "—" is the empty value.
- The word is "organization", never "org".
- A one-line empty message has no trailing period: "No spans in this window". Multi-sentence
  descriptions keep their periods.
- A time-window empty says "in this window", never "in the selected range" or "in window".
- A failed load offers "Try again" (the kit error-state's label), never "Retry" or a "Retry …" label. It is an
  `errorState`, never a "Couldn't …" line in an `emptyMessage` (`maple/failure-not-empty`). A read that
  crashed draws the same failure: `onDefect` never returns a skeleton (`maple/defect-not-loading`). A chart's
  failure names its metric ("Couldn't load memory"). An editor holding unsaved work never says only "reload
  the page": it offers "Try again" where the read can run again, else "Save first, then reload the page".
- A time preset names its window: "Last hour", "Last 24 hours", "Last 7 days", never "Last 1 week".
- A missing permission reads "This needs the {label} permission", then who has it and to ask an admin
  (`denialFor`).
- A picker with no hits says "No {noun} match" ("No matches" without a noun).
- Apostrophes are straight (`'`).
- A filtered empty says "No {noun} match these filters" (`filteredEmpty` in `packages/views/src/kit/signal-empty-state.helpers.ts`).
- Search placeholders end in "…": "Search services…". The placeholder is also the field's accessible
  name unless the caller gives one.
- A loading line ends in an ellipsis character: "Loading…", not "Loading...".
