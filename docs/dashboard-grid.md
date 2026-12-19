# Dashboard grid

The dashboard canvas is our own grid: `@maple/grid-engine` (`lib/grid-engine`) for the layout
rules, native CSS Grid for placement, and the dashboard view's gesture and keyboard steps for drag,
resize and keyboard rearranging. It replaced react-grid-layout 2.3.0 (and its `react-draggable`, `react-resizable`,
`prop-types`, `resize-observer-polyfill` and `fast-equals`) in October 2026.

## Pieces

| Where                                                                  | What                                                                                                           |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `lib/grid-engine/src/layout.ts`                                        | Pure layout ops: `normalizeLayout`, `compact`, `moveItem`, `resizeItem`, `nudgeItem`, clamping, `changedItems` |
| `lib/grid-engine/src/geometry.ts`                                      | Cells <-> px: `itemRect`, `cellAt`, `sizeAt`                                                                   |
| `apps/web/src/native/pages/dashboards/view/grid.ts`, `view-grid.ts`    | The canvas grid per container: normalizes the stored layout, places cells with `grid-column`/`grid-row`        |
| `apps/web/src/native/pages/dashboards/view/gestures.ts`, `grid-dom.ts` | Pointer drag and resize, keyboard rearranging                                                                  |
| `apps/web/src/native/pages/dashboards/view/update-grid.ts`             | The single commit on drop (`UpdateBoardLayouts`)                                                               |
| `apps/web/src/native/pages/dashboards/kit/grid-breakpoints.ts`         | Tiers and `projectLayout` (Maple's responsive policy, not grid mechanics)                                      |

## Rules worth knowing

- **Parity with the old grid.** Stored boards can overlap or float (MCP writes, imports). The
  engine is a port of react-grid-layout's vertical compaction and push-down, so every stored
  board draws in exactly the cells it drew in before. `test/golden.test.ts` compares one edit
  sequence per original template against the old library's output. Generated boards also cover
  overlaps, clamping and tile displacement across the grid tiers.
- **Moves settle.** The library's drag step is not idempotent: re-applying it for the same cell
  can carry a tile one more slot down a column, so how far a tile went depended on mouse jitter.
  `moveItem` runs the step to its settled point (where enough jitter would have taken it), so the
  result depends only on the cell.
- **No per-pixel render work.** The lifted tile follows the pointer through a `transform` written
  to its element once per frame. The view renders only when the pointer enters a cell that changes
  the layout, and only cells whose item changed (the engine keeps unchanged items' identity).
  Widget content never re-renders during a drag.
- **One drop, one commit,** carrying only the widgets whose box changed against what is stored
  (so a board that needed packing is saved packed). Nothing is reported for tier changes or
  window resizes. The store update is a transition: the dropped layout draws at once and the
  moved tiles re-render in time slices.
- **Only the canonical (12-column) tier is editable.** Narrower tiers are projected at render
  time and drawn uncompacted. Losing edit rights mid-drag cancels it.
- **Keyboard:** the grip is a button. Space/Enter picks up, arrows move (reaching past no-op
  cells), Shift+arrows resize, Space/Enter drops, Escape cancels, moving focus away drops. An
  `aria-live` region announces each step.

## Tests

| Layer                                                                                                     | Where                                                 | Run                                                                |
| --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------ |
| Engine invariants (Effect Arbitrary) · no overlaps, in bounds, packed, idempotent, identity kept, settles | `lib/grid-engine/test/properties.test.ts`             | `bun run --cwd lib/grid-engine test`                               |
| Frozen react-grid-layout answers                                                                          | `lib/grid-engine/test/golden.test.ts`                 | same                                                               |
| Geometry by hand and round-trip                                                                           | `lib/grid-engine/test/geometry.test.ts`               | same                                                               |
| Dashboard view: grid, narrow tiers, sections, share, history (Story tests)                                | `apps/web/src/native/pages/dashboards/view/*.test.ts` | `bunx vitest run src/native/pages/dashboards/view` (in `apps/web`) |

## Benchmark

`/lab/bench/dashboard-grid?n=50` draws the native dashboard view in edit mode, in the real shell, over a
generated `n`-widget board (rows of stats, pairs of charts, wide tables; static markdown tiles with a
heading and a 12-item list, so nothing is fetched). Drops land in the bench's own board, so a moved
tile stays where it fell. `window.__dashboardGridBench` (`apps/web/src/lab/bench/dashboard-grid-harness.ts`):

- `ready`: every tile's grip is on the page. `mount()`: lab start to `ready`, layout shift, DOM commits.
- `beginInteraction()` / `endInteraction()`: frames (p95, dropped over 1.5 frames), long tasks,
  blocking time, `commits` (DOM mutation batches that are more than the lifted tile following the
  pointer) and `contentRenders` (batches that reached a tile's card panel; a drag should make none).
- `layoutWrites()`: how many drops committed and how many widgets the last one carried.

Drive it with playwright-core (headless Chromium, 1440 wide): a 60-step pointer drag of the first
stat across the board, a 40-step resize of the first chart's corner, and a keyboard move (Space, six
ArrowDown, two ArrowRight, Space).

`docs/benchmarks/dashboard-grid-native-2026-12-02.json` (Vite dev build, so absolute times run high):

| Board     | Mount                           | Drag                                                                    | Resize                                                | Keyboard                  |
| --------- | ------------------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------- | ------------------------- |
| 50 tiles  | 141-175 ms, no shift, 4 commits | 14 commits, 0 dropped frames, no long tasks, 1 write of 25              | 11 commits, 0 dropped, 1 write of 15                  | 10 commits, 1 write of 14 |
| 200 tiles | 268-303 ms, no shift, 4 commits | 14 commits, 4 dropped, 1-2 long tasks (4-7 ms blocking), 1 write of 175 | 15 commits, 10-11 dropped (p95 33 ms), 1 write of 165 | 10 commits, 1 write of 14 |

No interaction re-rendered a tile's content. At 200 tiles a resize is the one gesture that drops frames.

The Foldkit view's run against react-grid-layout (`docs/benchmarks/dashboard-grid-2026-10-08.json`,
same board shape, 50 widgets) counted React commits: one drag took 12 commits instead of 182 and
~86 ms of React work instead of ~495 ms, no dropped frames or long tasks (the old grid had 2 and 1);
a resize 9 commits instead of 122; mount 1 commit instead of 2. Commits there and here are counted
differently (React commits, then DOM mutation batches), so compare each run with its own era.
