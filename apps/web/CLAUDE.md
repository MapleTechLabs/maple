# apps/web: the dashboard

Pages are built from the kit: `@maple/views/ui` (`packages/views/src/ui`, controls and surfaces,
shared with `apps/local-ui`) and `src/page/kit` (page-level pieces). Charts and the service map
live in `packages/views` too. The design rules are in `docs/design-rules.md`; the `maple/*` lint rules enforce them.

## Build from the kit

1. **Look first.** Read `packages/views/src/ui/INDEX.md` (generated, one line per kit module), then the module.
   Check the lab (`src/lab`) for how a component looks, if it has an entry.
2. **Use it.** Call the kit component, even when a raw element looks quicker. A missing variant or
   option goes into the kit component, not a class string at the call site.
3. **Nothing fits? Build it in the kit.** If you are about to write the same markup or class
   string a second time, or something another page already draws, extract it to `packages/views/src/ui`
   (a control or surface) or `src/page/kit` (a page-level piece). Give it a doc comment: its first
   sentence is its line in the index.
4. **Move the old copies onto it, in the same change.** Search for the pattern you extracted
   (`rg` the class string or the markup) and switch every existing site to the new component.
   Show before and after screenshots of the pages you touched.
5. Run `bun run ui:index` after adding or renaming a kit export (CI checks it is current).

## Integration providers

A provider's data and models live in `src/native/model/infra-integrations/<provider>/` (or
`src/native/model/integrations/`), its `/infra` pages in `src/native/pages/infra-integrations/`, and its part of
`/integrations` and `/sources/new` in `src/native/pages/integrations/providers/`. Names, marks, accents, catalog copy
and routes come from `src/native/model/kit/providers.ts`.

To add a provider:

1. Add its id to `ProviderId` and its entry to `PROVIDERS` (name, icon, accent, description, category).
2. Export a `<PROVIDER>_SUMMARY` (`ProviderSummary`, `src/native/model/integrations/provider.ts`): its status read,
   header badge and catalog row.
3. Give it a slot in `Statuses` and map its id to it in `SUMMARY_OF` (`provider-summaries.ts`).
4. Run `bunx tsrs --noEmit`: it names whatever is still missing.

## Text and layout

Type and flex layout go through the kit too: `typography` (ui/typography: `size`, `tone`,
`weight`, `mono`, `numeric`, `truncate`) for a run of text, and `hstack` / `vstack` (ui/stack:
`gap`, `align`, `justify`, `wrap`, `shrink`, `grow`) for a flex row or column. Write
`typography(h, { size: "xs", tone: "muted" }, [...])`, not `h.span([h.Class("text-xs
text-muted-foreground")], [...])`. `className` on them is layout only (margins, `min-w-0`,
`shrink-0`); a missing size or tone becomes an option.

`bun run ui:patterns:check` (CI) fails when a class string spreads to more page files: every
string in 3+ files is counted in `scripts/ui-class-patterns.json`, which only shrinks. The message
names the kit piece to use. A repeated look that is more than type or flex (a row, a chip, a card)
becomes its own kit component. After removing copies, run `bun run ui:patterns`.

## What lint enforces

The same rules cover `apps/local-ui` (its kit is `apps/local-ui/src/page/kit`) and `packages/views`.
Outside `packages/views/src/ui`, each app's `src/page/kit`, `src/lab` and tests:

- `maple/no-raw-control`: no `h.button`, `h.input`, `h.textarea`, `h.select`, `h.table`,
  `h.dialog` or `h.label`; the message names the kit component to use. `pressable` is the click
  target for something that draws its own look; reach for it only when no styled control fits.
- `maple/no-raw-heading`: no `h.h1` to `h.h4`; use `heading` (its variants are the heading ramp),
  `sectionHeading`, `pageTitle` or `detailTitle`.
- `maple/no-kit-styles-in-pages`: no `*.styles` imports (the kit's `packages/views/src/ui/*.styles.ts`); call the wrapper.
- `maple/no-raw-control` also covers `h.tr`/`h.td`/`h.th`/`h.thead`/`h.tbody`, `h.hr`, a `ul`/`ol`
  with `divide-*` (`dividedList`), a chip-styled `h.code` (`inlineCode`) and a `h-px bg-border` box
  (`separator`).
- `maple/no-raw-link`: an `h.a` with a link look (underline, hover tone) is `textLink`; with a
  row look (hover fill) it is `selectableRow`, `laneLink` or a `listRow` with `href`.
- `maple/no-clickable-div`: no `h.OnClick` on a `div`/`span`/`li`; use `pressable` or a kit control.
- `maple/prefer-typography`: an `h.span`/`h.p`/`h.div` whose class is only type is `typography`.
- `maple/prefer-stack`: an element whose class has a bare `flex`/`inline-flex` is `hstack`/`vstack`.

These rules read Effect UI views too (`apps/web/src/native/**` outside `native/kit`): `h.button.on("click", m)`,
`h.div.class("flex")`, `.attrs({ class })`, `.attr("class", x)`, a bare `h.input`, and `.on("click", …)` for
`no-clickable-div`. In a file that imports `@effect/ui` the message names the Effect UI kit (`Button`,
`Typography`, `HStack` in `packages/views/src/kit` and `native/kit`), or says which Foldkit piece still needs a port.

Everywhere in `src`, `apps/local-ui/src`, `packages/views/src` and `packages/ui/src`: `maple/no-raw-color` (no hex, `rgb()`, `oklch()` in
class values, no palette utilities like `bg-neutral-900` or `text-white`, no colour literals in
style objects), `maple/no-arbitrary-text-size` (no `text-[13px]`, `leading-[18px]`,
`tracking-[0.08em]`), `maple/no-arbitrary-spacing` (no `pl-[50px]`), `maple/no-faded-text` (no
`text-muted-foreground/70`), plus the token rules in `docs/design-rules.md`.

Files that broke a rule when it landed are listed with their count in
`scripts/oxlint-plugins/ui-kit-baseline.json`. A listed file may not gain violations, and lint
fails when it loses some until you run `bun run lint:ui-baseline`, so the list only shrinks. When
you touch a listed file, fix its violations while you are there. Never pass `--allow-increase` to
make new code pass, and never add an `oxlint-disable` for these rules: build the kit piece instead.

Lint like CI: `bunx oxlint -c .oxlintrc.effect.json --quiet <files>`.
