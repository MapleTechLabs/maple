# Effect UI migration lanes

How one lane moved one area of the dashboard from Foldkit to Effect UI. Read with
`docs/effect-ui-migration.md` (plan, island contract, data in native pages, rails below `lg`).

The migration is done (Z3g, 2026-12-02): Foldkit is out of the repo. The recipe below is kept as the
record of how lanes ran; the repo rules and the verify list still apply to Effect UI work.

All lanes branch from and merge back into `eui/phase4`. Never push to main, never open a PR to main.

## Repo rules

- Never use em dashes, in prose or comments.
- No try/catch, no for/while loops in Effect code, no inline type casts.
- Commit by explicit paths only. Never `git commit -a`, never `git stash`, no Co-Authored-By lines.
- `bunx oxfmt` only with an explicit, non-empty file list (an empty list formats the whole repo).
- Do not run the full test suite. Run the tests of the areas you touch.
- CI lint is `bunx oxlint -c .oxlintrc.effect.json --quiet <files>` and must print nothing. In zsh, pass file
  lists through `xargs` (no word splitting).
- macOS has no `timeout`. Keep each shell command under about 5 minutes.
- Write files in pieces of at most about 300 lines and commit often: long single generations stall.
- Never `pkill` broadly. Stop only processes you started, by PID.
- Web tests run in UTC (`apps/web/vitest.config.ts`). Write fixture times with an explicit zone.
- DOM events: `Stream.fromEventListener` queues each event, so every stage after it runs once the
  browser has finished the dispatch. A `preventDefault()`, `stopPropagation()` or `returnValue` there does
  nothing, and `defaultPrevented` reads the final state. Decide inside the dispatch with `eventsFilterMap` /
  `eventsFilterMapPreventDefault` (`@maple/views/lib/dom-events`) or a listener in `Stream.callback`.
  `maple/no-late-event-cancel` flags the late form.
- A fresh worktree may need `mise trust && bun install --frozen-lockfile` (bun from `mise which bun`) and a
  build of `packages/effect-sdk`.

## A page lane, in order

1. **Baselines first, while the Foldkit page still exists.** For each meaningful state of each route
   (loading, error, empty, loaded, every tab, mode and permission variant the view branches on), render the
   Foldkit view to HTML through the page's own `init`/`update` with fixture data and store it as
   `__parity__/<state>.html` with `toMatchFileSnapshot`. Commit the baselines on their own.
2. **Convert.** `bun scripts/effect-ui-codemod/cli.ts <files> --out <dir>` (see its README), then finish by hand:
   every `EUI-TODO`, the component (`Html.component` + `make`), queries instead of `AsyncData` in the Model,
   `Command.Service`s for writes (with `invalidates`), app requests instead of `PageOutMessage`, child
   components with `events` instead of submodels (a parent never messages a child: props, keys, controlled
   `open`).
3. **Hold it to the baselines** with `componentHtml` from `@maple/views/parity/render`. An intended difference
   (a real bug fix, a framework limit) is allowed only with a one-line reason in the report and a comment
   next to the baseline update. Never loosen `packages/views/src/parity/render.ts`.
4. **Port the tests.** Every Foldkit scene or update test becomes a Story or HtmlScene test with the same
   assertions (requests issued, toasts, permissions, keyboard). Keep every permission check with a grants test.
5. **Register and delete.** Add the page's `.native` entry to `apps/web/src/native/root/registry.ts` (your lines
   only), move the area's lab entries onto `nativeShellLab`, then delete the Foldkit files. Move shared helpers other
   areas still import to where the native code needs them.
6. **See it.** Run the web dev server alone (`cd apps/web && PORT=<free> bun run dev -- --port <free>
   --strictPort`), open the lab entries in headless Chromium (playwright-core under
   `node_modules/.bun/playwright-core@*/`, browser in `~/Library/Caches/ms-playwright/chromium_headless_shell-*`)
   at 1440 and 390 wide, check the console, stop the server.

## Where things are

- Examples: `apps/web/src/native/pages/*` (recommendations is the smallest; users, logs, services, overview,
  anomalies, errors are complete).
- Island contract: `apps/web/src/native/island.ts` (`defineNativePage`), `native/context.ts`, `native/outbox.ts`,
  `native/app-requests.ts`, `native/chrome.ts` (`reportBreadcrumbs`, `reportRails`).
- Data: `native/queries/define.ts` (`readQuery` and `preloadQuery` over the root's one query cache), `live.ts`
  (`orgLiveQuery`, Electric), `warehouse.ts`, `chart-env.ts` (chart runtime and theme colours as queries).
- Kit: `packages/views/src/kit` (controls, overlays, charts, traces, logs, filters, attributes) and
  `apps/web/src/native/kit` (page-level pieces). Look there before porting anything.
- Charts: a chart is a view function `X(h, { model, onMessage, ...inputs })`; the page keeps the plain
  chart Model (`@maple/views/charts/chart`) and folds its messages with `update`.

## Verify before reporting

`bunx tsrs --noEmit` in `apps/web` and `packages/views`; the tests of your area plus `src/lab` and
`src/page/*.test.ts`; CI lint on every touched file; `bun run ui:patterns:check`, `bun run ui:index`,
`bun run lint:ui-baseline` from the repo root.

Report: files, states held, intended differences with reasons, test counts, screenshot paths, what is left.
Last line: branch, head SHA.
