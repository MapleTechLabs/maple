# Effect UI codemod

Rewrites Foldkit view code to Effect UI view code, so a page port starts from a mechanical
translation and a person handles only what is marked `// EUI-TODO: <reason>`.

It rewrites views, not pages: a page's Model, update, Commands and composition (submodels,
`Submodel.defineView`) are a redesign (see `docs/effect-ui-migration.md`), and the codemod flags
them instead of guessing.

## Usage

```bash
# print the rewrite and the TODO summary
bun scripts/effect-ui-codemod/cli.ts apps/web/src/page/share/view.ts

# write into a folder
bun scripts/effect-ui-codemod/cli.ts apps/web/src/page/share/*.ts --out /tmp/share-eui

# rewrite in place (inside a page lane)
bun scripts/effect-ui-codemod/cli.ts apps/web/src/native/pages/share/view.ts --write

# a builder that is not called `h`
bun scripts/effect-ui-codemod/cli.ts file.ts --builder html
```

The output keeps the input's layout where nothing changed and prints rewritten calls on one
line: run `bunx oxfmt <files>` on it. The TODO summary goes to stderr, one line per TODO.

## What it rewrites

| Foldkit | Effect UI |
| --- | --- |
| `h.div([attrs...], [kids...])` | `h.div.class(..).attrs({..}).on(..).children(kids...)` |
| `h.span([], [kids])`, `h.ul([], items)` | `h.span(kids)`, `h.ul(items)` (shorthand) |
| `h.br()`, `h.p([h.Class(x)], [])` | `h.br`, `h.p.class(x)` |
| `h.keyed("li")(key, attrs, kids)` | `h.li.key(key)...` |
| `h.empty` | `null` |
| `h.Class(x)` | `.class(x)`, the expression kept whole (a `cn(...)` stays one argument) |
| `h.Id`, `h.Style`, `h.Disabled`, `h.Value`, `h.Checked`, `h.Selected`, `h.Open`, `h.Key` | `.id`, `.style`, `.disabled`, `.value`, `.checked`, `.selected`, `.open`, `.key` |
| `h.Style({ "min-width": w })` | `.style({ minWidth: w })` (Effect UI style keys are camelCase; `--vars` kept) |
| `h.Href`, `h.Title`, `h.Role`, `h.Type`, ... | one `.attr(name, v)`, or several as one `.attrs({...})` |
| `h.Aria*(bool)`, `h.Spellcheck`, `h.Draggable` | `"true"` / `"false"` text (`b ? "true" : "false"`) |
| `h.Tabindex(0)`, numeric aria | `"0"` / `String(n)` |
| `h.Hidden(b)`, `h.Required(b)`... (boolean properties) | `"hidden": b ? "" : undefined` |
| `h.DataAttribute("slot", v)`, `h.DataAttribute(k, v)` | `"data-slot": v`, ``.attr(`data-${k}`, v)`` |
| `h.Attribute(k, v)`, `h.Prop(k, v)` | `.attr(k, v)`, `.prop(k, v)` |
| `h.OnClick(m)` and the other message events | `.on("click", m)` |
| `h.OnInput((v) => M)`, `h.OnChange` | `.on("input", ({ value: v }) => M)` |
| `h.OnKeyDown((key, mods) => ..mods.metaKey..)` | `.on("keydown", ({ key, meta }) => ..meta..)` |
| `h.OnKeyDownPreventDefault(f)` (returns `Option`) | `.on("keydown", ... Option.getOrUndefined(..), { preventDefault: true })` |
| `h.OnScroll((top) => ..)`, `h.OnToggle((open) => ..)` | `.on("scroll", ({ top }) => ..)`, `.on("toggle", ({ open }) => ..)` |
| `h.OnPointerDown/Up/Move/Leave(...)` | payload fields by position (`clientX` is `x`); `Option` unwrapped |
| `h.OnFocusEnter(m)` / `h.OnFocusLeave(m)` | `.on("focusin" / "focusout", ({ within }) => (within ? undefined : m))` |
| `...(c ? [h.Class(a), h.OnClick(m)] : [])` | `.class(c ? a : undefined).on("click", () => (c ? m : undefined))` |
| `...tooltipTrigger(h, text)` (and `timestampTrigger`, `personTrigger`) | `.attrs(tooltipTrigger(text))` from `@maple/views/kit/TooltipTrigger` |
| `HtmlBuilder<M>` / `Html` types | `Html.H<M>` / `View.Content<M>`; a function's `: Html` return type is dropped |
| imports | unused Foldkit kit and `foldkit/html` names dropped, ports, `Html`, `View`, `Option` added |

Every file gets the two Effect UI header lines.

### Kit helpers

The table is in `kit-map.ts`, read from the ports in `packages/views/src/kit` and
`apps/web/src/native/kit`. Each entry says how the arguments move (`Lowering`):

- `button`, `linkButton`, `eyebrow`, `dashboardPage`: children stay the last argument.
- `hstack`, `vstack`, `typography`, `inlineCode`, `panel`, `pageTitle`, `detailRailRow`,
  `emptyMedia`: `X(h, opts).children(...kids)`.
- `pageDescription`, `pageHeaderActions`, `panelTitle`, `panelBody`, `panelChartBody`, the `empty*`
  parts: `X(h, className?).children(...kids)`; `kbd`, `kbdGroup`, `detailRailGroup` likewise.
- `badge`: `Badge`, `BadgeButton` with `.on("click", m)` for `onClick`, `BadgeLink` for `href`.
- `skeleton(h, cls, style, el)`: `Skeleton(h, { className, style, as })`.
- Same arguments: `icon`, `errorState`, `lockedControl`, `separator`, `avatarFallback`,
  `timestamp`, `pageHeader`, `panelHeader`, `skeleton*`, `copyIndicator`, `detailTitle`,
  `detailTitleSkeleton`, `gatedControl`, `relativeTime`, `listRelativeTime`, `resourceNotFound`,
  `sectionHeading`.

- `dialogHeader`, `dialogFooter`, `popoverTitle`, `formDialogForm`: `X(h, first, className?).children(...kids)`;
  `dialogTitle`, `dialogDescription` keep their first two arguments the same way.
- Overlays, menus, select and combobox, and the form controls whose Foldkit original is a submodel
  (`Dialog.view`, `MenuView.view`, `Checkbox.view`, `radioCard`, `commandList`...) or whose options
  changed shape (`menuPopup`, `navigationMenuLink`, `hiddenInput`...) stay as they are, with a
  TODO naming the port and how to call it (`COMPONENT_PORTS`).

An `attributes: [h.OnClick(m), ...]` option moves to the port's chain (`Button(...).on("click", m)`).
Ports in `apps/web/src/native/kit` are imported as `@/native/kit/<X>`.

## What it leaves as `EUI-TODO`

- `Submodel.defineView` and `h.submodel(...)`: the page and its children become components.
- Stateful kit views (`CopyButton.view(h, { model, toParentMessage })`): mount the component.
- Kit helpers with no Effect UI port yet (`heading`, `textLink`, `scrollRegion`, page-kit pieces...):
  the call is left as it was; port the helper to the kit first, then rerun.
- `h.OnMount(...)`: rewritten to `.onMount(...)` but flagged; Foldkit mounts are not Effect UI mounts.
- Events Effect UI does not have (`OnWheel`, `OnTouch*`, `OnMouseOver/Out`, animation, media,
  `OnCopy`/`OnCut`, `OnBeforeInput`, `OnKeyDownSelf`...), `h.InnerHTML`, `h.AllowDrop`, drag events
  (they need `.draggable` / `.dropTarget` options).
- `OnMouseEnter/Leave/Move`: mapped to the pointer events, flagged because those also fire for touch.
- Click options (`{ propagation: "Stop" }`): Effect UI takes only `{ preventDefault }`.
- A handler argument the payload does not carry (`screenX`, `timeStamp`, `target`), a block-bodied
  handler, keyboard modifiers used other than as `m.shiftKey`...
- Spread or non-literal attribute lists (`...options.attributes`, `h.div(attrs, kids)`), and an
  `h.Attr(...)` outside an element's list.

## Measured on real pages (2026-12-01)

- Recommendation page (deleted Foldkit `view.ts` + `view-body.ts`, fixtures in
  `fixtures/recommendation`): 2 TODOs (`defineView`, `CopyButton.view`). The element and kit
  rewrites match the hand port in `apps/web/src/native/pages/recommendations/view.ts`; what
  differs is the component redesign (a `Loaded` record instead of the Model, the CopyButton
  component, CapitalCase local helpers).
- `anomalies/detail/view.ts` 5 TODOs, `share/view.ts` 10, `logs/list/view.ts` 12 (submodels,
  mounts and unported page-kit helpers).

## Tests

```bash
bunx vitest run --config scripts/effect-ui-codemod/vitest.config.mts
bunx tsrs --noEmit -p scripts/effect-ui-codemod/tsconfig.json
```

Each rule has an input/output pair in `fixtures/rules` (`.ts.txt`, so lint and tsc skip them).
Change a rule, rerun the codemod over the inputs, review the diff, and update the outputs.

## Parser

It parses with `oxc-parser` (spans in UTF-16, an ESTree AST with TypeScript nodes). The repo's
TypeScript is 7 (the native compiler), which has no in-process parser, and ts-morph is not
installed. `oxc-parser` is a root devDependency, pinned to the version knip already uses.
