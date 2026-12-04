# Foldkit to Effect UI migration plan

Status: **done 2026-12-02** (Z3g, branch `eui/z3g-remove`): no file imports `foldkit` or `@foldkit/*`,
and neither is a dependency. The rest of this document is the plan as it ran (first written
2026-12-01, measured on `origin/main` `edcfec22d2`).

**Since `effect` 4.2.0 (2026-12-04):** Effect UI ships inside `effect` as `effect/ui` (`effect/ui/html`,
`effect/ui/testing`, `effect/ui/html/testing`, `effect/ui/kit`); the `@effect/ui` pkg.pr.new pin is
gone and every import moved. 4.2.0 has no `h.keepAlive`: a child that must outlive the view is
bound with `children` on the definition (`Component.child` / `childMany`) and placed with
`h.children.<name>()`. The root binds revivable pages that way (`root/view.ts` `boundPagesOf`),
Settings binds each opened tab, and the quick start binds its connect flow. The sections below
predate this and still say `@effect/ui` and `h.keepAlive`.

Foldkit is frozen ("Foldkit Joins Effect", 2026-11-19). Its successor is Effect UI (`Effect-TS/ui`,
`@effect/ui`), which is active upstream (devtools with time travel, `ui-kit`, `ui-native`) but
not on npm: it installs from `https://pkg.pr.new/Effect-TS/ui/@effect/ui@<sha>`. Every export is
`@stability experimental`. It peers `effect ^4.1.4`; we pin 4.1.7.

Hazel already did this move (PRs #670, #695, #696, #711, #715, 2026-11-26 to 11-30; plan in
`hazel/docs/hazel-ui-phase4.md`). This plan reuses what Hazel learned and drops what only Hazel
needed.

## Status (2026-12-01, branch `eui/phase0`)

- **G0 done:** Effect UI pinned in the `effect` catalog (`pkg.pr.new` build `9a74c82`); typecheck,
  CI lint and the ui pattern/baseline checks pass with both frameworks installed.
- **G1 done (islands):** `apps/web/src/native/` holds the adapter (`island.ts`, `outbox.ts`,
  `app-requests.ts`, `chrome.ts`), the lab helper (`lab.ts`), queries and the first page,
  `pages/recommendations`. The Foldkit recommendation page is deleted. In a local browser run the
  page mounted inside the Foldkit shell, reported its breadcrumbs and drew its error state with no
  console errors; its loaded states are covered by tests, and the live data path is still to be
  seen on a `preview:web` deploy.
- **G3 done:** HTML parity harness (`packages/views/src/parity/render.ts`). A page lane writes its
  Foldkit page's HTML per state as baselines (`__parity__/<state>.html`) while both pages exist,
  then deletes the Foldkit page; the native page stays held to the baselines.
- **Kit:** 25 Effect UI kit modules (`packages/views/src/kit`, `apps/web/src/native/kit`), each
  with parity tests against its Foldkit original.
- **Phase 1 done** (branch `eui/phase1`):
    - F1 + F5 (media flags): every `PageOutMessage` case is an app request, every page hook has a
      native form, and pages get the whole context and the media flags as props ("Island contract").
      The shell's page rails (rest of F5) are done too: see "Rails below `lg`" in the Island contract.
    - F3: data helpers in `apps/web/src/native/queries/` ("Data in native pages").
    - F4: `@maple-dev/effect-sdk/effect-ui` telemetry adapter, provided to every island.
    - G2: native page state survives Vite reloads (`native/hot.ts`); Effect UI devtools need
      `@effect/ui-devtools` and `@effect/ui-kit` (not yet added).
    - L1: the design lint rules read Effect UI views. C1: the codemod in `scripts/effect-ui-codemod`.
- **Kit merged:** form controls (K3), feedback and skeletons (K5), tables, lists, cards and tabs (K6),
  overlays (K1), menus (K2), select and combobox (K4). Overlays do not portal to `<body>` (Effect UI
  keeps events and removal on the node it drew): every overlay, menu and listbox lifts its portal
  into the browser top layer in place (`ui/overlay/top-layer.ts`, `liftToTopLayer`), and every popup
  moves through one phase (`kit/presence.ts`). Server markup is unchanged.
    - The toast region is pinned above overlays (`pinAboveOverlays`): a manual popover itself, shown
      again each time an overlay rises, so a toast stays over an open dialog as it did with Foldkit.
    - Portals record the order they opened in (`trackOpen`); a stray Escape closes the one opened last.
- **Open:**
    - Effect UI's SVG tags have no `<title>`: a labelled `MiniBars` loses its native hover tooltip
      (3 call sites; still named by `aria-label`). Ask upstream for `title` in the SVG vocabulary, or
      draw the label as a kit tooltip trigger.
    - Kit: the attributes, filters and logs stream family (K9) is in progress.
    - F2 (session as root-shared state). F6 (lab shell in the app frame) is merged.

## Maple Local lane (branch `eui/p-local`, plan 2026-12-02)

Survey: `apps/local-ui` is a Foldkit root (`main.ts`, `update.ts`, `view.ts`) with a page registry
(`src/page/registry.ts`, 12 routes, each a Foldkit submodel), its own frame (`src/shell`) and kit
(`src/page/kit`: page shell, toolbar, empty state, connect guide). `src/native/` holds only the logs
baselines. Its data is `/local/query` behind `LogSourceLocal` and `TraceSourceLocal` (`src/data`);
everything else reads `/local/*` through `LocalQueryCache`. It does not depend on `@effect/ui` yet.

Infrastructure first: a Local island (`src/native/island.ts`), the web island cut down to what
Local needs (no org, preloads, revive, top bar, rails, toasts): an Effect UI root on a Foldkit
Mount, props as JSON on the element, `PageOutMessage`s back to the root through an Outbox, and the
root's `Resources` (log and trace sources, HTTP client, query cache) provided to the page.

Per page, shared in `packages/views` or Local's own port:

| Local page                                               | Dashboard page                                           | Decision                                                                                                                                                                                                                                                                                          |
| -------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| logs                                                     | `native/pages/logs` (composes `@maple/views/logs`)       | Shared already: the rail, volume, chips, stream and sheet components read `LogSource`. Local composes them in its frame.                                                                                                                                                                          |
| trace-detail                                             | `native/pages/traces/TracePage`                          | Local port on the shared trace kit (`kit/traces`: waterfall, timeline, span panel) over `TraceSource`. The dashboard frame (alerts, AI, infra tabs) stays in web.                                                                                                                                 |
| traces                                                   | `native/pages/traces/TracesListPage`                     | Local port: the dashboard list reads web-only warehouse reads and saved views; a shared `TraceListSource` is a follow-up.                                                                                                                                                                         |
| service-map                                              | `native/pages/service-map`                               | Local port on `kit/service-map` (the Foldkit map in `src/service-map` goes when this lands).                                                                                                                                                                                                      |
| services, service-detail, metrics, metric-detail, errors | same names under `native/pages`                          | Local port. The dashboard pages carry deploys, uptime, alerts, dashboards, issues and saved views that Local cannot back; moving them behind sources means a source service per area with most methods optional, larger than the Local pages themselves. Revisit once the dashboard lanes settle. |
| sessions, session-detail, query                          | none in the dashboard (agent sessions is another lane's) | Local port.                                                                                                                                                                                                                                                                                       |

Status (2026-12-02): the island (`src/native/island.ts`, `outbox.ts`, `context.ts`, `pages.ts`), the
native kit (`src/native/kit`: page shell with its own Filters drawer, toolbar with stats and search,
placeholders, signal empty state with the connect guide, `LinkRow`, `SeriesChart`) and the shared
window query (`src/native/data/window.ts`) are done. **Every Local page is native**, each held to
its Foldkit baselines with its scene tests ported and its Foldkit page deleted: `/logs` (7/8 exact,
`empty` gains the shared `gap-4`), `/query` (7/7), `/sessions` (7/7), `/sessions/<id>` (7/7),
`/errors` (11/11), `/metrics` (9/9), `/metrics/<name>` (10/10), `/services` (8/8),
`/services/<name>` (9/9), `/traces` (10/10; the next page loading is a scene test, a server render
cannot start a load), `/traces/<id>` (7/7), `/service-map` (9/9). The island element is keyed by
its island key, so moving between two native pages mounts the new one; the stale-data notice's Try
again reaches a native page through its `Inbox` (`onRefreshRequested`). Native pages read through
Effect UI queries, not `LocalQueryCache`, so returning to a page refetches instead of opening on the
cached answer, and Refresh spins for `RELOAD_SPIN` rather than until the reads settle. Moved to the
views kit on the way: the chart runtime and theme colour queries (`kit/charts/ChartQueries`, the
dashboard re-exports them) and the trace anatomy's `ServiceSpectrumBar`. The Foldkit service panel
(`service-map/panel/service-panel`) is deleted, its HTML frozen as the kit panel's baselines. The
Foldkit map view (`service-map/map/view`, `loading`, `legend`) and the Foldkit trace views
(`traces/timeline`, `waterfall`, `span-panel`) stay: the dashboard lab (`lab/entries/bench`,
`timeline-lab`, `worst-case-lab`) and the kit parity tests still draw them.

Known gaps against the Foldkit pages: the timeline's hover tooltip that followed the pointer is gone
(the kit Timeline keeps hover inside; the dashboard has none either); a page's draft search box no
longer follows a hash change made elsewhere (props do not reach `update`), as on `/sessions`.

### Local root swap (done 2026-12-02, `eui/z1-local`)

`apps/local-ui` has no Foldkit left: `src/entry.ts` mounts `root/LocalRoot.ts` with `BrowserHost.mount`
and nothing in the app imports `foldkit` (the views kit still does, transitively).

- **Frame** (`root/frame/*`): sidebar and mobile sheet, lockup, nav, ingest pill, Connect popover
  (the native `ConnectGuide`), connection screens, stale notice, built on the shared kit. Held to 12
  Foldkit frame baselines (`root/__parity__`); one intended difference: no toast regions (nothing in
  Local toasts).
- **App tooltip**: `packages/views/src/kit/AppTooltip.ts`, the delegated `data-tooltip` host as an
  Effect UI component (the Foldkit `ui/tooltip-host` reading is shared; it only gained exports). The
  dashboard root can mount the same one.
- **Routing**: the root owns the hash (`hashchange`, `location.hash` push, `location.replace`
  replace) and the `visited` list for Back. Not `BrowserRouter`: Local's pages write free-form search
  params, and the Router treats an href to the same route with only undeclared params changed as no
  navigation.
- **Requests**: `native/requests.ts` replaces the island's Outbox and Inbox. Pages run the same
  `Navigate`, `RememberRange`, `GoBack`, `RequestPresence`, `RefetchedInPlace` Commands; their layers
  offer to `RootRequests` (a queue the root subscribes to). Try again publishes to every page's
  `onRefreshRequested` (`root-refresh`).
- **Reads**: signal presence is a root query (`ReadSignalPresence`, reused for its stale time, its
  `version` bumped by a refresh in place) handed to pages in `NativeContext.presence`. The server probe
  stays a Command loop in the root (its retry, backoff and 401 redirect need the previous state).
- **Stale notice**: the root cannot see into page queries, so it says only "Can't reach Maple Local."
  over the kept views once the server had answered in this document; a server never reached shows
  the disconnected screen.
- **Deleted**: the island, registry, `PageOutMessage`, the Foldkit root, shell and page kit,
  `LocalQueryCache` and the saved-results cache (a reload no longer opens on saved answers; a trace's
  Logs-tab row reads its log again), and `foldkit` / `@foldkit/vite-plugin` from the package.

Left: `NativeContext.presence` could become the query read directly by each page; a shared
`TraceListSource` for `/traces`.

Order, smallest first: island, logs, query, sessions, session-detail, errors, metrics,
metric-detail, services, service-detail, traces, trace-detail, service-map. Each page: Foldkit
baselines, port, parity, tests, register, delete the Foldkit page.

## Data in native pages

Every helper lives in `apps/web/src/native/queries/`; each pattern has a real query beside it.

- **Reads through the one query cache** (`define.ts`): every page is a component of the native root, so
  all of them read the root runtime's one Effect UI query cache; a `Query.Service` fetches directly in
  its `toLayer`. A read outside a watch (another query's fetcher, a Command, the shell's work) is
  `readQuery(Query, args, refresh)`: it joins or reuses the entry the pages read, and `refresh`
  invalidates it first. Example: `ListRecommendations` (`recommendations.ts`).
- **Preload on hover** works for native routes: `defineNativePage` takes `preload`, a list of
  `preloadQuery(Query, args)`. The root runs each on link intent (the query's `get` under its layer),
  so the entry lands in the same cache and the page's first read reuses it. The recommendation route
  preloads its list.
- **Live collections** (`live.ts`): a `Query.StreamService` whose `toLayer` is
  `orgLiveQuery((set) => liveRows((q) => q.from(...)))`. One open live query per entry, shared by
  every watcher; each change replaces the rows and re-renders the instances that read them, and it
  follows `OrgCollections.recreate` (Reconnect) like `orgLive`. Filter and sort per view from one
  entry. There is no load watchdog yet: a page that needs
  the HTTP fallback still pairs it with `collectionLoadFailed` as a Subscription.
- **Warehouse queries** (`warehouse.ts`): a `@maple/web-data/warehouse/*` query function already
  compiles its request and joins the app's one execute-batch window (`WarehouseExecutor` in
  `Resources`). Wrap it in `warehouseRead` (failure becomes `LoadFailure`) and use it as a
  `cachedRead` load; rows are typed by the spec's schema. Never call `fetch`.
- **Tests and lab fixtures** replace a query with `X.toLayer(() => Effect.succeed(rows))`, or drive
  it with `Story`'s `loaded(name, value)`; the helpers' own tests use a real `Query.layer()` cache, a
  local TanStack collection and the real batcher over a fake endpoint.

## What we have

| Area                        | Foldkit source (lines, no tests)         | Notes                                                                                        |
| --------------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------- |
| `apps/web/src/page`         | 397k                                     | 30 areas. Biggest: infra-integrations 54k, alerts 40k, settings 39k, kit 27k, dashboards 26k |
| `apps/web/src/lab`          | 67k                                      | 146 lab pages and fixtures (PR screenshots, feature threads)                                 |
| `apps/web/src` root + shell | 18k                                      | `update.ts` root, `page/contract.ts` + `registry.ts`, shell, route, data, platform, og       |
| `packages/views`            | 95k                                      | kit `ui/` 57k, charts 13k, service map 10k, traces 7k, logs 4k                               |
| `apps/local-ui`             | 21k                                      | Maple Local, shares `packages/views`                                                         |
| `apps/landing`              | 25 files                                 | `foldkit-island` SSR + hydrated islands (nav, pricing, live demos, docs search)              |
| `packages/email`            | 3 files                                  | build-time `renderToString` for templates                                                    |
| `packages/effect-sdk`       | `src/foldkit/*`                          | customer-facing Foldkit tracer adapter (`@maple/effect-sdk/foldkit`) + docs page             |
| Tests                       | 122k lines in web, 328 scene/story files | `foldkit/scene` in 280 files                                                                 |

Foldkit API use (files): `Command` 659, `OutMessage` 411, `h.submodel` 373, `Route/Router` 357,
`Mount` 279, `Subscription` 88, `@foldkit/ui` 42 (mostly `animation`), `createLazy` 37,
`ReadCache` 20. Also `patches/foldkit@0.171.0.patch` (message references) and `@foldkit/vite-plugin`.

## How Effect UI differs (what makes this a rewrite, not a rename)

Effect UI is still Elm-style (Schema Model, pure `update`, `view`, Commands, Subscriptions, Mounts),
so the code inside a page's update and view carries over. Composition does not:

- **Every child is a component** with its own Model, `props` and `events`. No `h.submodel`, no
  `Got*` wrapping, no `Update.foldChild`: a parent maps child events in `onEmit`.
- **A parent cannot message a child.** `informOf*` becomes props; `request*`, `Modal.open`,
  `reset`, focus/scroll requests need a redesign (Hazel's table of ~150 sites and their fixes
  applies almost as is: controlled `open` in the parent Model, key changes to restart, shared
  requests read with `onChange`).
- **Data comes from `Query`** declared on the component, cached and invalidated by tags on
  `Command.Service`s. This replaces `ReadCache`, `AsyncData` in Models and `revalidateOrLoad`.
  The Model never holds fetched data. There is no live-query primitive: Electric/live sync needs
  one helper (`Subscription.make` over the stream), as Hazel built.
- **Commands are services** (`Command.Service` + `toLayer`) provided per component with
  `Component.provide`, instead of plain Effects returning messages.
- **Rendering is per component**: a message re-renders only its instance. The `createLazy` /
  `stableSlice` caching work and the Foldkit message-copy patch both go away.
- **Testing** is `Scene` / `Story` from `@effect/ui/testing`; `expectOutMessage` becomes
  `emitted`. Every scene test is rewritten with its page.

## Decisions (user, 2026-12-01)

1. **Plain Html.** Pages port straight to `@effect/ui/html` with today's Tailwind classes. No
   Hazel-style semantic vocabulary, contract waves or native renderers.
2. **The lab stays.** It is where pages are previewed (PR screenshots, feature threads, worst-case
   data), so it is ported, not deleted. A page's lab entries move in the same lane as the page, so
   every route keeps a working preview through the whole move. Lab fixtures become Layers that
   provide the page's `Query`s and `Command.Service`s with fixture data (`TestQuery`-style), so a lab
   page mounts the real page component instead of a copy.

## Key decision: port to Html, not to a vocabulary

Hazel rebuilt every page from a platform-neutral semantic vocabulary (`hazel.*` tags, styles as
data, Swift renderers, contract waves) because its iOS app renders the same screens. Maple has no
such need. **Recommendation: port pages straight to `@effect/ui/html` (`Html.component`, `h.div`...)
keeping today's Tailwind classes and the kit's look.** That removes Hazel's whole contract wave,
primitive renderer lanes and Swift work, and makes pixel parity nearly free because the DOM stays
the same. The kit (`packages/views/src/ui`, `page/kit`) is ported first as components and
stateless view helpers with the same names and classes.

`@effect/ui-kit` (upstream headless primitives) is optional. Adopt only where it replaces our own
keyboard/focus code without changing the DOM; decide per primitive during the kit wave.

## Order: pages as islands in the Foldkit root, root swap last (changed at G1)

The first plan was root first (Hazel's final shape). Maple's root (`update.ts`, 1.3k lines: Clerk,
session, onboarding, plan gate, preload, parked pages) would serialise every lane behind the
hardest port, so pages move first as **islands**: `defineNativePage` (`apps/web/src/native/island.ts`)
registers an Effect UI page with the Foldkit page registry. The Foldkit wrapper draws one element
with a Mount that runs `BrowserHost.mountEffect` on it, keeps the page's props current
(`Root.setProps`), and turns what the page reports into the root's messages:

- Requests are `Command.Service`s (`native/app-requests.ts`) written to the island's `Outbox`,
  which the wrapper returns as `PageOutMessage`s.
- Chrome (breadcrumbs, the navigation guard, the source link, top bar props) are Subscriptions keyed
  on their value (`native/chrome.ts`); what the root tells the page arrives through its `Inbox`.
- The app's one `Resources` context (read cache, warehouse batcher, org collections) is captured
  once by a Foldkit Command, and every island runs on it.
- Each island has its own Effect UI query cache (one per mount). Data that must survive a page
  change keeps going through `ReadCache` until the root swap gives the app one cache.

The root swap (Z1) is the last serial step, once every page is a component.

### Island contract

Everything a Foldkit page can do through `PageSpec` and `PageOutMessage`, a native page does
through `defineNativePage`, two channels and its props, so porting a page never touches the
adapter. The `Outbox` carries the page's reports up (`IslandReport`); the `Inbox` carries the
root's events down (`IslandEvent`), which a page turns into its messages with
`onIslandEvents<Message>({ ... })` in its `subscriptions`.

**Props.** A page builds its props Schema with `nativePageProps({ ...routeFields })`: its route
fields plus `context` (the whole `PageContext` with its defaults applied: org, pinned namespace,
time zone, infra surfaces or `null`, audience, the `profiling` and `llmEvals` rollouts, the AI card
gate or `null`) and `media` (`isMobile`, `isBelowSm`, `isBelowLg`). `spec.props(route, envelope)`
returns them. The island's Foldkit view encodes them into its element's `data-native-props`
attribute on every render, and the mount watches that attribute (`MutationObserver`) and calls
`setProps` when it changes; no remount. Why this channel: a Foldkit mount's args are fixed when its
element is inserted, and the root calls `contextChanged` only for the namespace pin and time zone,
not for infra, audience, rollouts, the AI gate or the media flags. The root's view already
re-renders the page for each of those (`lazyPageView`'s inputs), so the view is the one place that
sees every change in the same frame as Foldkit pages do. A second reader of the media queries
(Effect UI's `HtmlSubscription.onMediaQuery` per page) was rejected: it covers only the media flags
and can disagree with the shell for a frame.

**App requests**, one silent `Command.Service` per `PageOutMessage` case, all in
`appRequestsLayer`:

| Command                   | Root message                                                                    |
| ------------------------- | ------------------------------------------------------------------------------- |
| `ShowToast`               | `RequestedToast` (with `rootAction`, or an `action` whose button calls back)    |
| `Navigate`                | `RequestedNavigation` (with `toast`, `followUpToast`, `refreshesCustomer`)      |
| `LeavePage`               | `RequestedNavigation` past the page's guard (the answer to `BlockedNavigation`) |
| `PinNamespace`            | `RequestedNamespacePin`                                                         |
| `ReadInfraSurfaces`       | `RequestedInfraSurfaces`                                                        |
| `ReconnectOrgCollections` | `RequestedReconnectOrgCollections`                                              |
| `RefreshCustomer`         | `RequestedCustomerRefresh` (with `toast`)                                       |
| `CloseRailSheet`          | `RequestedRailSheetClose` (the shell stops holding the rail sheet open)         |

**Toast actions.** A Foldkit toast's `action` carries a page Message, which the root stores per
toast and sends back to the open instance on click. A native page names its action instead:
`ShowToast({ action: { label, actionId } })`. The island turns it into the root's request with its
own `ClickedToastAction({ actionId })` as the message, so the root's existing path (stored per
toast, dropped for another instance) brings the click back to the island, which publishes it to
the page's inbox. The page handles `toastAction: (actionId) => Message`. Work that must outlive the
page keeps using `rootAction`.

**Navigation guard** (`isBlockingNavigation`, `blockedNavigation`). The page reports
`reportBlocking(isDirty)`; the island's Foldkit Model holds it, so the root's synchronous checks
(link, Back, `beforeunload`) read it. A held navigation reaches the page as
`blockedNavigation: (url) => Message`; the page asks, then sends `LeavePage({ url })` or stays.
`LeavePage` drops the guard before the navigation, because the page's own "not dirty" report can
land after its request. The report trails a Model change by one Subscription restart, which is not
something a user can click inside.

**Revive.** `isRevivable: true` keeps the page's Effect UI root alive while the root parks it, in
`native/live-islands.ts`: the root renders into its own `display: contents` container, which leaves
the document on park and moves into the new element on revive, so the Model, queries (their data
included), Commands in flight and DOM come back as they were, like a Foldkit revive shows its last
data. The page hears `revived: () => Message` to re-resolve a relative window. Parked roots follow
`parkPages`: at most 4, newest first, closed when another org's island opens or the root builds a
new instance under the same key. The alternative, saving the Model and seeding a new root with it,
was rejected: each island has its own query cache, so the page would come back loading, and Effect
UI's own state restore is internal to its Router.

**`infraSurfacesSettled`** arrives as `infraSurfacesSettled: () => Message`; the statuses are
already in `context.infra` by then.

**`source`.** `hasSource: true` tells the root to read the sources on entry; the page reports
`reportSource(ref)` once it knows.

**`topbarActions`** is a second island mount in the top bar slot: `topbar: nativeTopbar(Component,
PropsSchema)`. The page reports the top bar's props with `reportTopbar(PropsSchema, props)`; the
component's events come back as `topbar: { events, handle }`. This keeps the markup identical,
because the controls are drawn by the same Effect UI kit code the page uses (one `display:
contents` wrapper, as for the page itself). A description the shell draws was rejected: the shell
would need a Foldkit renderer per control, a second copy of each kit piece that could drift.

**Rails below `lg`.** A Foldkit page's filter rail and right panel are lifted out of its VNode by
the shell (`splitPageRails`) into sheets the top bar opens. A native page's rails live in its own
DOM, so the shell cannot lift them; instead the work is split along the same line:

- The page reports its rails with `reportRails(FILTER_RAIL | CONTEXT_RAIL | NO_RAILS)` (a report
  only while it draws them: the anomaly, user and recommendation pages report theirs once loaded).
- Below `lg` the island marks its element (`data-native-filter-rail`, `data-native-right-rail`), and
  `splitPageRails` turns a marker into a `LiftedRail` with `isNative`: the shell shows the same
  Open filters / Open context trigger and draws no sheet of its own.
- The shell keeps which sheet is open (`filterSheet`, `rightSheet`, reset on page and media
  changes as before) and hands it down as `PageViewInputs.openRail`, which reaches the page as its
  `openRail` prop.
- The page's `DashboardPage` takes `rails: railSheetsOf(props, Msg.ClosedRailSheet())`: below `lg`
  it draws the rails in `RailSheet` (the kit Dialog, held to the shell's `pageRailSheet` markup and
  sharing its sheet ids, so focus goes back to the trigger), and its close (button, Escape,
  backdrop) runs `CloseRailSheet`. At `lg` and up the markup is unchanged.

The DOM-move alternative (the shell's sheet adopting the page's rail nodes) was rejected: the Effect
UI renderer patches through parent references the move would break. A separate rail component per
page, as `topbar` is, was rejected too: a rail's state (section search, open sections) is the page's.

Maple rules that change the Hazel recipe:

- **No lazy pages.** Effect UI pushes `Component.lazy` per page; we keep every page in the main
  bundle (`feedback_no_lazy_page_loading`, #1946). Use plain component imports.
- **Telemetry**: the app's own spans (`maple.foldkit.*`, crash spans) move to an Effect UI adapter
  in `@maple/effect-sdk` built on `MessageLog`. The Foldkit adapter stays for customers.
- **Self-hosted scope**: Maple Local (`apps/local-ui`) moves with `packages/views`; views stay the
  shared telemetry pages behind `LogSource` / `TraceSource`.

## Phases

Each lane is one PR-sized unit for an agent (about 1 to 2k lines), on its own worktree, merged by an
integrator. Lanes never touch `bun.lock`, `package.json`, CI or generated files.

### Phase 0: gates (serial, about 1 day)

| Lane | Work                                                                                                                                                                                                                                                                                                                                                                            | Done when                                                                                      |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| G0   | Install `@effect/ui` at a pinned pkg.pr.new sha (catalog), alongside Foldkit. Lint/tsgo plugin quirks (`experimentalApiUsage`), Vite config, the vendor chunk rule                                                                                                                                                                                                              | typecheck, CI lint and the web build pass with both installed                                  |
| G1   | Root spike: `AppRoute` as an Effect UI `Route`, root on `BrowserHost.mount` + `BrowserRouter`, the Foldkit app mounted in a hole for every route, one real page native (pick `share` or `anomalies`)                                                                                                                                                                            | routes switch both ways, Back restores the native page's Model, head titles, no extra requests |
| G2   | Dev loop: Effect UI devtools + hot state keep on the root (upstream has devtools now; Hazel had to patch `Renderer.mount`)                                                                                                                                                                                                                                                      | edit a native page in `bun dev`: state survives, devtools shows the root                       |
| G3   | Parity check, DONE as HTML parity: both frameworks render a view to HTML on the server (`packages/views/src/parity/render.ts`), normalised (markers, attribute order, bare booleans); equal markup under one stylesheet is an equal page. Runs in Node in under a second, so every kit piece and every page state gets a test. Screenshots only where a page differs on purpose | Stack, Icon, Button at 0 diff                                                                  |

Findings from phase 0:

- **Every view is rewritten**, not renamed: Foldkit's `h.div([h.Class(..), h.OnClick(m)], [kids])`
  is Effect UI's `h.div.class(..).on("click", m).children(kids)`. A codemod (ts-morph) for the
  common shapes is worth its own lane (C1, phase 1) before the page waves.
- **Kit helpers return builders**: `Button(h, opts, kids).on("click", Clicked())` replaces the
  `attributes` option. `className` options stay and merge with `cn()` (Effect UI's `.class()`
  appends, tailwind-merge does not run), so class order and pixels match.
- **The design lint rules match Foldkit's syntax** (`h.button(`, `h.Class(`...). They are ported to
  the chained syntax in lane L1 (phase 1), or ported pages lose design enforcement. The new kit
  folders are exempt like the old kit.

### Phase 1: foundations (parallel)

| Lane | Work                                                                                                                                                                               |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F1   | App requests: one `Command.Service` per `PageOutMessage` (navigation, toasts, namespace pin, customer refresh, reconnect...), bridged to the Foldkit root until the swap           |
| F2   | Session and `PageContext` as root-shared state (org, pinned namespace, time zone, infra surfaces, rollout flags, AI card gate)                                                     |
| F3   | Data: `Query` definitions over `@maple/web-data` and the warehouse client, invalidation tags, the live-query helper for Electric collections. Replaces `ReadCache`                 |
| F4   | Telemetry adapter in `@maple/effect-sdk` (`/effect-ui` export) on `MessageLog`, same span names and attributes as today                                                            |
| F5   | Media flags (`isMobile`, `isBelowLg`...) and the shell's page rails as root state                                                                                                  |
| C1   | Codemod: Foldkit view syntax to Effect UI builders for literal attribute lists, `h.Class`/`h.On*`/`h.DataAttribute`, kit calls with `attributes`; flags what it cannot rewrite     |
| L1   | The `maple/*` design lint rules on Effect UI's chained syntax, with tests on both syntaxes until the swap                                                                          |
| F6   | Lab shell on the new root: lab routing, real-shell wrapper, worst-case toggle, fixture Layers that provide a page's queries and commands; hosts Foldkit lab pages until each moves |

### Phase 2: kit and shared views (parallel, before pages)

`packages/views/src/ui` (57k) and `apps/web/src/page/kit` (27k), split into about 25 lanes by
primitive family: overlays (dialog, popover, menu, tooltip, sheet, toast), inputs (select,
combobox, date/time pickers, query builder fields), tables, tabs and navigation, charts and their
Mounts, service map, trace waterfall, logs explorer, markdown/highlighting. Stateless helpers stay
functions over `h`; stateful ones become components with controlled `open`. Each lane ships the
kit piece with its scene tests and updates `INDEX.md` generation.

### Phase 3: pages (parallel waves)

About 120 lanes over the 30 page areas, sized by lines. Suggested waves:

1. Small and self-contained, to settle the recipe: share, anomalies, recommendations, logs,
   sign-in, overview, metrics, product analytics, users, mcp.
2. Telemetry core: traces, errors, services, analytics, replays, sources, cost, onboarding.
3. Large areas, split into sub-lanes: alerts (40k), settings (39k), dashboards (26k, grid engine
   and widget builders), service map (20k), security (20k), agent sessions, status pages, infra,
   integrations, infra-integrations (54k), investigations, code review.
4. `apps/local-ui` frame and pages (after the shared views it uses).

Each lane: port the page and its lab entries, rewrite its scene tests, pass the parity check, flip
its route to native, delete the Foldkit page in the same PR. No page ships twice past its lane.

The lab shell (`apps/web/src/lab` routing, worst-case toggles, the real-shell wrapper) is ported in
phase 1 (lane F6) so it can host both Foldkit and native lab pages during the move. Lab pages with no
matching app page (kit galleries, chart prototypes, benches) go in the kit lanes of phase 2.

### Phase 4: swap and removal (serial)

| Lane | Work                                                                                                                                                                           |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Z1   | Drop the Foldkit hole: the root owns everything `update.ts` did. `PageOutMessage`, `page/contract.ts`, `page/registry.ts` go                                                   |
| Z2   | Landing islands on Effect UI SSR + hydrate (`HtmlServer`, `HtmlHydrate`); email templates on Effect UI's server render                                                         |
| Z3   | Done. Remove `foldkit`, `@foldkit/*`, the patch, the Vite plugin, the Foldkit lint rules, devtools MCP relay. Update CLAUDE.md, `apps/web/CLAUDE.md`, `docs/foldkit-decisions` |

### Z2: landing islands and emails (branch `eui/z2-landing-email`, plan 2026-12-02)

Survey: outside `apps/web`, `apps/local-ui` and `packages/views`, Foldkit runs in two places.

- `apps/landing`: an Astro renderer (`src/foldkit-island`: `island.ts`, `server.ts` with
  `renderToString`, `client.ts` with `Runtime.embed`, `integration.ts` with the Vite plugin in dev)
  and 18 islands on it. Static (no `client:*`): `LiveCostBudgets`, `LiveCostSources`,
  `LiveCostStatement`. Hydrated: `NavBar` (every page), `Lightbox` (every page), `DocsSearch` (docs),
  `PricingCalculator`, `PricingComparisonCalculator`, `TraceVisualization` (+ `trace-explorer/`),
  `LiveCostExplorer`, `LiveErrors`, `LiveLogsStream`, `LiveLogsVolumeChart`, `LiveMetrics`,
  `LiveProductFunnel`, `LiveProductPaths`, `LiveTraceWaterfall`, `LiveWebAnalytics`
  (+ `live/live-script.ts`). Most compose Foldkit views from `@maple/views` (`ui/*`, `charts/*`,
  `traces/*`, `service-map/trace-flow`); each moves to its Effect UI kit twin (`@maple/views/kit/*`).
  Docs and blog prose about Foldkit (`content/docs/sdks/effect-foldkit.md`, `blog/react-to-foldkit.mdx`,
  `blog/foldkit/*` figures) is copy and stays.
- `packages/email`: build-time only. `templates/render.ts` renders each unit with Foldkit's
  `renderToString`; `templates/components.ts` and `index.ts` are Foldkit views. The output is the
  checked-in `src/generated/*.ts`, which the Worker splices at runtime.

Plan:

1. A second Astro renderer, `src/effect-island` (`HtmlServer.renderToHtml` on the server with the state
   in a `<script type="application/json">` beside the markup; `HtmlHydrate.hydrateEffect` on the client,
   so a hydrated island adopts the server's nodes instead of replacing them as Foldkit did). Both
   renderers run side by side while islands move; each `check()`s only its own kind.
2. Per island, smallest first: the Foldkit server markup of every page that shows it is the baseline
   (`dist` before the port, extracted per `astro-island`); port; compare the markup (normalised as in
   `@maple/views/parity/render`), intended differences commented; a browser test that the island
   hydrates without a rebuild and still reacts; delete the Foldkit version. NavBar last: it carries the
   kit-island bundle trap (a kit `icon()` pulls the icon registry into the nav chunk), so its chunk is
   checked after each build.
3. Emails: baseline every sample (`src/samples.ts`) rendered to `__parity__/*.html`, port `render.ts`
   to `HtmlServer.renderToHtml` (static, render markers stripped) and the components through the codemod;
   `build:check` and the sample baselines must hold byte for byte.
4. Then `foldkit-island/` and the `foldkit` / `@foldkit/vite-plugin` deps of both packages go. Z3 removes
   Foldkit from the repo.

Sizes are measured per page (transitive JS from island and script entries, raw and gzip) on
`index`, `pricing`, `docs`, four feature pages, a blog page, a compare page and `customers`.

Status (2026-12-02):

- Emails: done. `templates/render.ts` renders with `HtmlServer.renderToHtml` (static, markers stripped,
  empty attributes quoted as react-email wrote them); `src/generated/*` and the 8 sample baselines
  (`src/__parity__`) are byte for byte what Foldkit produced. `packages/email` no longer depends on Foldkit.
- Landing renderer: `src/effect-island` (server, client, `makeIsland`/`makeStaticIsland`, parity and
  browser-test helpers) runs beside `src/foldkit-island`. Every island's Foldkit markup is a baseline in
  `src/effect-island/__parity__` (21 cases).
- Ported (held to their baselines, hydrate checked in the browser): `LiveCostSources`,
  `LiveCostStatement`, `LiveCostBudgets` (static), `LiveLogsStream`, `LiveTraceWaterfall`,
  `LiveProductPaths`, `LiveProductFunnel`, `PricingCalculator`, `PricingComparisonCalculator`,
  `LiveMetrics`, `LiveErrors`, `LiveWebAnalytics`, `LiveLogsVolumeChart`, `LiveCostExplorer`. Kit additions:
  `LogsStream` `initialRowHeight` and `isOpenExpanding`, `Waterfall` `initialRowHeight`.
- Intended difference: the pricing volume sliders step by 10 (was 50 from a minimum of 10), so their
  defaults sit on the step grid. The browser snapped 100 to 110, and hydration reprices what the field holds.
- Then (branch `eui/z2b-landing`): `NavBar` (kit `NavigationMenu`, `Dialog` sheet, `ContextMenu`),
  `Lightbox` (open and close in a View Transition through `$.viewTransition`), `DocsSearch` (kit `Dialog`,
  `Combobox`, `Command` list; the index's SVG icons through a Mount, since Effect UI has no raw HTML) and
  `TraceVisualization` (kit `TraceFlow` with a new `isFitAll` prop, and the new kit `traces/Flamegraph`
  and `traces/SpanTooltip`, held to the Foldkit flamegraph view in 5 states). Every island holds its
  baseline unchanged. `src/foldkit-island`, the `foldkit` and `@foldkit/vite-plugin` deps are gone.
- Bundle fixes on the way: the kit's `IconTree` moved to `kit/IconTree.ts`, apart from the by-name `Icon`
  and its registry (the NavBar pulled the 86 KB gz registry chunk through it); the Foldkit layer's
  top-level definitions are `/* @__PURE__ */`, so an Effect UI module importing one helper from a
  Foldkit module drops Foldkit's renderer. What still loads from Foldkit is about 11 KB raw of helpers
  the kit calls through `ui/overlay/*`, `ui/menu`, `ui/dialog` (animation update, `waitForAnimation`,
  command and mount definitions); Z3 replaces them.
- Size (transitive JS from island and script entries, gzip KB; Before is the commit before Z2,
  `f54ae06530^`):

    | Page                         | Before | After | Change |
    | ---------------------------- | -----: | ----: | -----: |
    | index                        |  491.2 | 486.1 |   -5.1 |
    | pricing                      |  310.2 | 305.0 |   -5.2 |
    | docs                         |  343.5 | 334.6 |   -8.9 |
    | features/distributed-tracing |  489.5 | 485.2 |   -4.3 |
    | features/cost-explorer       |  439.2 | 433.1 |   -6.1 |
    | features/metrics-dashboards  |  312.1 | 307.9 |   -4.2 |
    | features/product-events      |  404.7 | 399.6 |   -5.1 |
    | blog/react-to-foldkit        |  302.4 | 297.4 |   -5.0 |
    | blog/fix-your-posthog-bill   |  424.5 | 417.2 |   -7.3 |
    | compare/dash0                |  311.4 | 306.9 |   -4.5 |
    | customers                    |  430.6 | 426.5 |   -4.1 |

### Sign-in: ported, mounted at the root swap

`/sign-in` is not a registry page: the root draws it outside the shell (`view.ts` `routeView`), keeps
its Model (`model.signIn`, reset on entering the route in `changedUrlStep`) and folds its one
OutMessage, `SucceededSignIn`, into `session = Resolving` + `SaveSessionToken` + `NavigateInternal` to
the `redirect_url`. It stays a Foldkit submodel until Z1, because an island does not fit it:

- An island's props carry `NativePageContext`, whose `orgId` is required; a signed-out visitor has
  no org, and `LiveIslands` keys each island by org.
- No `IslandReport` hands the root a session token. `Navigate` alone would leave without saving it,
  and adding a report would change the island contract only to delete it at Z1.
- Clerk mode draws no form here: `/sign-in` is an onboarding screen (`page/onboarding`), its own lane.

The form is ported (`native/pages/sign-in`: `SignInPage`, its `SignInWithRootPassword` Command over
`MapleAuthApi`, `AccountLayout` in `native/kit`), held to the Foldkit view's HTML for every state and
shown at `/lab/sign-in`. At Z1 the root, in self-hosted mode, mounts `SignInPage` on `/sign-in`
(remounting it on entry, which replaces the `init` reset), provides `MapleAuthApi`, and handles the
`SignedIn({ token })` event exactly as `foldSignInOutMessage` does; then `page/sign-in` goes.

### Onboarding screens: ported in part, mounted at the root swap

Every `page/onboarding` route is drawn by the root outside the shell (`view.ts` `onboardingView`), keyed
by `Onboarding.keyOf` and fed the session (`Onboarding.Inputs`), so none is a registry page and none
can be an island: several are signed-out or org-less, and the root folds their outcomes into the
session (plan refreshes, the customer read). The ports live in `native/pages/onboarding`, each held to
its Foldkit view's HTML per state and shown at `/lab/onboarding-screens`; the Foldkit screens stay until
Z1, which mounts the component for the screen key and drops `page/onboarding`'s container.

| Screen (key)                                 | Component          | The root gives it                                                            |
| -------------------------------------------- | ------------------ | ---------------------------------------------------------------------------- |
| `/unsubscribe` (`Unsubscribe:<token>`)       | `UnsubscribePage`  | `token` (remount on a new key)                                               |
| `/mcp-authorize`                             | `McpAuthorizePage` | `requestId`, `workspace`                                                     |
| `/cli-login`                                 | `CliLoginPage`     | `userCode`, `region`, `workspace`                                            |
| `/sign-in` signed out (`ClerkSignIn`)        | `ClerkSignInPage`  | `target` (`validateInternalRedirect(redirect_url)`)                          |
| `/sign-up`, `/sign-in` with a pending task   | `ClerkCardPage`    | `component`, `target`                                                        |
| any org route, wrong region (`WrongRegion:`) | `WrongRegionPage`  | `region`, `href`, `leaveTarget` (`leaveTargetOf`), org name, orgs            |
| `/org-required` (`OrgRequired`)              | `CreateOrgPage`    | the user's `email`, `fullName`, `memberships` (Clerk orgs)                   |
| `/select-plan` (`SelectPlan`)                | `SelectPlanPage`   | `orgId`, `isReactivating`, `isCheckoutReturn`, `isPlanActive`, `redirectUrl` |
| `/quick-start` (`QuickStart`)                | `QuickStartPage`   | see below: props (with `connectContext`), the `account` slot                 |

- `workspace` is `Workspace.SelfHosted({ orgId })` or `Workspace.Clerk({ memberships, activeOrgId, name })`;
  Clerk mode draws `native/kit/OrgSwitcher` (the card, its Switch menu and the create dialog), which
  switches and creates on its own (`SwitchOrganization`, `CreateOrganization`). Its `RegionActions`
  layout is the wrong-region row. The sidebar's namespace submenu is not in it: the shell's port adds it.
- Leaving the app (an MCP client's redirect, a sign-in ticket, another region) is `LeaveForUrl`.
- Clerk's cards mount through `MountClerkCard` (`mountClerkComponent`, shared with the Foldkit card).
- `/org-required` leaves on its own (`OpenFirstOrganization` reloads onto the org or its region's app,
  `SignOutOfClerk`); the root folds nothing back. `showRegions` defaults to the deployment's
  `hasMultipleRegions`.
- `/select-plan`: the root keeps its splash until the customer is known, then mounts the page with
  `isReactivating` (`hasLapsedPlan`) and `isPlanActive` (`hasSelectedPlan`, the old `SettledPlan`: a
  prop change ends the Stripe-return wait). Its pricing cards (`pricing/PricingCards`, a child quick
  start's plan step can mount too) ask for `RefreshCustomer` (with "Plan updated successfully" after
  a no-card trial), `ShowToast` and `Navigate` (dropping `checkout=complete`): the root answers
  those app requests, since no Outbox exists outside an island.
- `/quick-start` (`QuickStart`): `QuickStartPage` (`native/pages/onboarding/quick-start`), held to all
  25 baselines (`connect-drawer-open` with one intended difference, see below) and shown at
  `/lab/onboarding`. The root
  keeps its splash until the progress and (past the region gate) the customer are known; the page draws
  `BootSplash` itself while `hasPlan` is `null`. It takes:
    - props: `orgId`, `needsRegion`, `hasPlan` (`hasPlanOf`, `null` while the customer read is out),
      `isPlanActive` (`hasSelectedPlan`), `offer` (`Subscribe` for `hasLapsedPlan`, else `Trial`),
      `isCheckoutReturn`, `orgName` (else "Your team"), `timeZone`, `redirectUrl`, and `connectContext`
      (`toNativeContext(context)` for the active org, `null` without one: the drawer stays shut). A `hasPlan` that
      arrives after the save settles it (the old `SettledPlan`); an `isPlanActive` change ends the plan
      cards' Stripe wait.
    - slot: `account` (the org switcher and the user menu beside the trail, today's `accountCluster`).
    - no events: the page mounts the drawer's flow itself (below), owns its open state, reopens it on a
      pending OAuth return (`PeekOAuthReturn`) and re-reads the providers when it closes.
    - its requests as services (`Component.provide` at the root, since a component with slots takes none
      of its own): the progress store, region and Clerk requests, connect reads (`LoadConnectPresence`,
      `LoadConnected`, `SendTestTrace`, `ReadSetupKeys`), `LoadLiveFindings`, the team's (`LoadTeam`,
      `InviteTeammate`), the agent hand-off's (`ResolveArm`, `MintHandoff`, `LoadAgentRun`,
      `TrackAgentEvent`), the pricing cards' and the app requests (`Navigate` finishes, replacing the
      URL; `RefreshCustomer`, `ShowToast`), plus the drawer flow's: `connectLayers` from
      `sources/connect/ConnectPage` (its reads, the create, the provider cards' writes). `fixtures.ts`
      lists every one.
- The drawer: `ConnectDrawer` is the native sheet frame, mounted for the visit so every open animates
  in. Its flow is the native `/sources/new` page with `host: "drawer"` (`ConnectDrawerFlow`), which
  draws the sheet's header (mark, title, trail) and panel (the step) itself, in one `display: contents`
  div: the one intended difference in `connect-drawer-open`. The flow is kept alive (`h.keepAlive`)
  while the sheet is dismissed, so a create or an OAuth popup still lands; it ends on its `Exited`
  (Back on the first step, Done) or when another platform's Set up replaces it. A push source dismissed
  mid-way resumes on Set up or Show token. Its `Created` and `Connected` events tick the row. The flow's
  drawer tests are `sources/connect/drawer.scene.test.ts`, the page's `quick-start-drawer.scene.test.ts`.
- What the root swap (Z1) changes for `/quick-start`: mount `QuickStartPage` for the `QuickStart` key
  with the props above and `Component.provide` of its services, then delete the Foldkit screen
  (`page/onboarding/quick-start.ts`, `-view`, `-drawer`, `-drawer-view` and their scene tests; move
  `pendingOAuthPlatform` from `-drawer` first, the native page reads it, and keep the helpers the native
  page imports: `-state`, `-connect`, `-live`, `-team`, `-region-view`, `-team-view`). That removes the
  last importer of the Foldkit `/sources/new` flow (`page/sources/new/embed`), plus its
  root plumbing (`onboardingConnectFlow` in `subscription.ts`, `fromConnectFlow` in `page/onboarding`).
  That leaves with no importer, to delete in the same change: all of `page/sources/new/*` (13 files) and
  `page/integrations/{embed,view,view-hub,view-flow}.ts`. The Foldkit tests that import
  `page/integrations/view` go with it, each checked as ported first (`page/integrations/*.scene.test.ts`,
  `provider-modules.test.ts`, `subscription.test.ts`, `page/infra-integrations/*/integration/*.scene.test.ts`).
  No `page/infra-integrations/*/integration` module loses its last importer; `page/integrations/view-header`
  stays for the Vercel lab.
- The Foldkit screens stay until Z1. Their scene tests are ported (`quick-start*.scene.test.ts`, 39 tests);
  `account-cluster.scene.test.ts` stays with the root's account cluster, which the shell port owns.

## Z1 plan: the native root (branch `eui/z1-root`, 2026-12-02)

Survey at the `eui/phase4` tip `045c20d5d7`: the Foldkit root is `main.ts`, `model.ts`, `update.ts` (1.3k),
`view.ts`, `subscription.ts`, `command.ts`; the shell is `src/shell` (about 8k lines without tests); 8
infra-integration routes are still Foldkit (GCP list and workload, PlanetScale list and database, Vercel list
and project, Supabase project, Cloudflare zone), owned by two running lanes.

**Root component** (`native/root/`): one `Html.component` mounted by `BrowserHost.mount` on `#root`.

- **Session**: the root Model holds `Session` (Resolving, SignedOut, SignedIn) and `ClerkPhase` as
  `model.ts` does; `CheckSession`, `LoadClerk`, the customer read and the plan gate become root
  `Command.Service`s with the same outcomes as today's `update.ts` steps.
- **Context**: the root builds `NativePageContext` (org, pinned namespace, time zone, infra surfaces,
  audience, rollouts, AI gate) and the media flags in its Model and passes them as props, exactly the shape
  an island receives today, so no page changes. Media flags come from one `HtmlSubscription.onMediaQuery`
  set on the root (the shell's reader); there is no second reader per page.
- **Router**: `AppRoute` keeps its parser (`urlToAppRoute`, `hrefOf`); the root follows `BrowserRouter`'s
  location and maps it to `AppRoute`, so links, `hrefOf` and lab URLs are unchanged. Navigation guards are the
  router's `blocked` hook fed by the page's `reportBlocking`.
- **Pages**: the root reads `defineNativePage` specs (`spec.component`, `spec.props`) from a native
  registry and mounts the page as a keyed child (`instanceKey` as today), with no Mount, no
  `data-native-props` attribute and no MutationObserver. Revive keeps `h.keepAlive` for up to 4 parked pages.
- **App requests answered natively**: `appRequestsLayer` gets a root implementation whose services publish
  to the root's own request stream (a `Subscription` on the root), so `Navigate`, `ShowToast`,
  `PinNamespace`, `RefreshCustomer`, `ReconnectOrgCollections`, `ReadInfraSurfaces`, `CloseRailSheet` and
  `LeavePage` become root messages directly, with no Outbox, no `PageOutMessage` and no Foldkit Command.
  Chrome reports (breadcrumbs, rails, source, top bar) become events of the page component.
- **One query cache**: every page is a child of one root, so Effect UI's cache is shared app-wide.
  `cachedRead` keeps its `ReadCache` path until the swap lands, then reads straight through `Query`
  (preload on hover becomes `Router.prefetch`); `ReadCache` goes with Z3.
- **Telemetry**: `nativeTelemetry` (`@maple-dev/effect-sdk/effect-ui`) is provided once at the root mount;
  the `MapleFoldkit` adapter in `platform/telemetry.ts` goes at the swap. Span names stay as F4 defined them.

**Shell port order** (each a component or view in `native/shell/`, held to HTML baselines rendered from the
current Foldkit shell first, its scene tests ported to Story tests), smallest and leaf first:

1. billing banners, 2. iOS app prompt, 3. support channel, 4. on-call pill and detail, 5. top bar
   (breadcrumbs, source link, connect), 6. page rail sheets, 7. nav groups, pinned dashboards and favorites,
2. account cluster (reusing `native/kit/OrgSwitcher`), 9. alerts inbox, 10. connect panel, 11. onboarding
   checklist, 12. palette and shortcuts dialog, 13. the frame (desktop rail, mobile sheet, layout, menus).

**Both roots**: the native root sits behind `VITE_MAPLE_NATIVE_ROOT=1` (build time; dev reads it from
`.env.local`). `main.ts` picks the root at startup; with the flag off nothing changes. Sign-in and the
onboarding screens mount per the tables in "Sign-in" and "Onboarding screens" above, keyed by
`Onboarding.keyOf`.

**Labs**: `nativeShellLab` keeps its signature; its body moves from `shellLabProgram` (a Foldkit program
around an island) to mounting the native shell frame with the page's fixture Layers, once the frame (step 13)
is ported. Until then labs keep running in the Foldkit shell.

**Last Foldkit pages**: the swap waits for them. Step 4 of Z1 (switching `main.ts`, deleting the Foldkit root,
`page/contract.ts`, `page/registry.ts`, `PageOutMessage`, the island bridge, `page/onboarding` and the
sources/integrations modules) runs only when `page/registry.ts` on `eui/phase4` lists no Foldkit page. No
hosting of Foldkit pages inside the native root is built: it would be a reverse island used for days.

**Z1 status (2026-12-02, `eui/z1b-root`):** shell pieces in `apps/web/src/native/shell`, each held to HTML
baselines from the Foldkit shell (`__parity__/`) with its scene tests ported. Nothing is wired to the app yet.

| Piece                                 | Native                                    | Baselines |
| ------------------------------------- | ----------------------------------------- | --------- |
| billing banners                       | `BillingBanners` (view)                   | 14        |
| iPhone app prompt                     | `IosAppPrompt` (view)                     | 4         |
| support channel dialog                | `SupportChannelDialog` (component, query) | 9         |
| on-call pill                          | `OnCallPill` (view)                       | 6         |
| top bar (trail, trial, source, slots) | `Topbar` (view)                           | 8         |
| rail triggers below `lg`              | `RailTriggers` (views)                    | 3         |
| nav groups                            | `NavGroups` (view)                        | 7         |
| pinned dashboards                     | `PinnedDashboards` (view)                 | 4         |
| Connect panel                         | `ConnectPanel` (popover + body component) | 9         |
| onboarding checklist (reward pill)    | `OnboardingChecklist` (component)         | 11        |
| shell menus (user, support, ns, rail) | `MenuContent` (view)                      | 12        |
| sidebar account (header, footer)      | `ShellAccount` (views)                    | 9         |
| Clerk sidebar header                  | `OrgSwitcher` `Sidebar` layout            | 3         |
| command palette                       | `CommandPalette` (component, query)       | 7         |
| keyboard shortcuts dialog             | `ShortcutsDialog` (view)                  | 2         |

- Views take the root's state as inputs and name the messages they send; the root (step 3) owns the state
  the Foldkit shell's `update` holds today (fold set, open menu, dismissals) and the Commands that save it.
- The rail's shared tooltip (`RailTip`) is stubbed with a plain tooltip trigger in the baselines; the real
  rail tooltip ports with the frame. The on-call reads schedule (`shell/oncall`) is reused as is.
- The Connect panel's body is mounted per opening and keyed by org, so the Foldkit model's request counters
  (late keys, a mint or overview answer from an earlier opening, another org's answer) are structural.
- The reward pill re-reads on navigation through a Subscription keyed by its `path` prop (restarted per page).
- The sidebar org switcher (`native/kit/OrgSwitcher`, `Sidebar` layout) reads the namespaces when its menu
  opens (`OpenedMenu`) and empties the search then; the Foldkit one did both when the Namespace submenu opened.
  Its namespace pick is the `PickedNamespace` event; switching orgs runs in the switcher (`SwitchOrganization`).
- The palette's ranking is shared with the Foldkit palette (`shell/palette/update` `shownFor`); its services
  read goes through `ReadCache` under the Foldkit key. The list's `Combobox` wraps the dialog, so its parts reach
  the body with no wrapper element.
- Repeated looks moved into `native/kit`: `KeysNote`, `MenuLoadingRow`, `MenuAccountRow`.
- Not held to baselines yet: the open sidebar org menu with its namespace submenu (the closed row is), the
  analyst footer (no Sources or Settings; same code path as `isOperator: false`).
- Left, in order: the frame (desktop rail with the shared `RailTip` tooltip, mobile sheet, layout, the open-menu
  popup layer around `MenuContent`, page rail sheets, version pill), then `nativeShellLab` on the native frame;
  then step 3 (the root behind `VITE_MAPLE_NATIVE_ROOT`) and step 4. The shell's own scene tests
  (`shell/shell.scene.test.ts`, `page-sheets.scene.test.ts`) port with the frame and the root. On `eui/phase4`
  at 2026-12-02 (`1ff36dbc1c`) three Foldkit routes remain in `page/registry.ts`: Cloudflare zone, GCP list
  and GCP workload, so step 4 waits.

**Z1 status (2026-12-02, `eui/z1c-root`):** the frame and the native root are built; step 4 is not.

- Frame: `native/shell/Frame.ts` (`ShellFrame`, `MobileNavSheet`, `OpenMenuLayer`, `AppUpdatePill`), held to 11
  frame baselines (`__parity__/frame-*`). The collapsed rail hangs the real kit `Tooltip` on its rows: `RailTip` now
  decorates a row's builder (`tip(builder, title)`), so the rail's trigger parts carry their events.
- Root (`native/root/`, behind `VITE_MAPLE_NATIVE_ROOT=1`, loaded by `entry.ts` only with the flag): one component
  holding the session, route, shell, toasts and the open page. Pages are keyed children through a per-page host whose
  `Component.provide` gives each instance its `Outbox`/`Inbox` over the root's `PageChannels`, so every page shares
  one query cache; `defineNativePage` attaches this `native` entry beside the Foldkit page. Routing is the root's own
  history router over `urlToAppRoute` (popstate, link clicks), not `BrowserRouter`, so undeclared search params parse
  as before. The app tooltip is the shared kit `AppTooltip`.
- Reused through a command bridge (`native/root/bridge.ts`, parked Effects run by one `RunBridged` Command): the
  Foldkit shell's `update` (its Model is the root's `shell` field) and the toast stack. Porting those two is Z3 work.
- Onboarding and auth screens mount by key per the table above; their app requests report under the `onboarding` key.
  `/quick-start`'s `account` slot is empty (no native account cluster yet).
- `nativeShellLab` runs the native root in lab mode (signed in to the lab's org on its route, no gates or link routing).
- Not done: the signed-in browser comparison against a running stack, link-intent preloads, page revive
  (`h.keepAlive`), the Effect UI telemetry adapter has no replay or web vitals, and step 4 (switch and deletions).

**Z1 status (2026-12-02, `eui/z1d-root`):** the native root is the app; `entry.ts` mounts it with no flag.

- Shell and toasts: the shell's state, messages, reads, writes and streams are native (`native/root/shell/*`, a pure
  `updateShell` whose work is plain Effects); the toast stack is `kit/ToastStack` (pure, its waits as Effects). The root
  runs both through its one `RunRootWork` Command; the Foldkit command bridge is gone. The shell's menus are
  `native/shell/menu.ts`. `shell/shell.scene.test.ts` and `page-sheets.scene.test.ts` are ported to
  `native/root/shell.scene.test.ts` (root `update` + native `ShellView`) and `native/root/shell/update.test.ts`.
- Gaps closed: `/quick-start`'s `account` slot (`native/root/AccountCluster.ts`, a `Header` layout on `OrgSwitcher`);
  link-intent preloads (`native/root/preload.ts`, each entry's `preload`, released after 30 s); page revive (up to four
  revivable pages parked with their chrome, kept with `h.keepAlive`, `Revived` on return); the Effect UI adapter opens
  `pageload <Route>` / `navigate <Route>` spans (same names and `url.path` / `maple.pageload.*` attributes as the
  Foldkit adapter; web vitals link to the pageload) and the root sends replay and web vitals with the Foldkit settings.
- Browser check (signed in, 1440 and 390, against a local stack whose API could not read Tinybird, so pages showed
  their unavailable states on both roots): Overview, Logs, Traces, Services, Dashboards, Alerts, Settings, Infra,
  Security, Agent sessions pixel-identical to the Foldkit root (left: skeleton shimmer frames); palette, back/forward,
  org switcher, user menu, shortcuts dialog, mobile sheet, `/quick-start` and `/select-plan` behave the same. Fixed on
  the way: `index.html`'s boot splash stayed over the app's edges; a palette pick left the palette's backdrop up. Not
  exercised in the browser for want of data: a page toast and the unsaved-changes guard (covered by the root's tests).
- Deleted: the Foldkit root, `page/contract.ts` (types and `PageRequest`, ex-`PageOutMessage`, in
  `native/page-context.ts`), `page/registry.ts` (pages in `native/root/registry.ts`), `page/preload.ts`, the island
  bridge (`live-islands`, the Foldkit half of `defineNativePage`), `page/sign-in`, the Foldkit onboarding screens and
  container, the Foldkit quick start and drawer, `page/sources/new/*`, `page/integrations/{embed,view,view-hub,view-flow}`.
  Parity tests whose Foldkit half went now hold the native screens to the stored baselines; quick start's states are
  frozen in `__parity__/states.json`.
- Left for Z3: the Foldkit shell (`src/shell`) stays because about 20 lab entries draw Foldkit content in Foldkit lab
  frames (`lab/shell-lab`, `static-shell-lab`, `app-shell`, `shell-frame`, `shell-states-lab`) and the native shell's
  parity tests render the Foldkit views as baselines; `ReadCache`; `page/integrations` modules the native connect page
  still imports through `derive.ts`; `foldkit` itself.

### Z3: removing Foldkit (survey 2026-12-02, branch `eui/z3-a` from `eui/phase4` at `0144afa167`)

**Survey.** 927 files import `foldkit` or `@foldkit/*` (packages/effect-sdk's customer adapter `@maple/effect-sdk/foldkit`
is not counted and stays, see Risks). Reachability is a module graph over every tracked source file, roots: the app
(`apps/web` `entry.ts`, `boot.ts`, the Workers, `vite.config.ts`; `apps/local-ui`; every `apps/landing` page and
component; `packages/email`), the 189 lab entries (`lab/boot.ts` loads them by glob), and the 1,241 tests of those
packages. A file's group is the most live root that reaches it at runtime; a test goes with the module it tests (the
least live Foldkit module it imports), and a native test that renders a Foldkit half goes in (c).

| Group                                                                    | Files | of them tests |   Lines |
| ------------------------------------------------------------------------ | ----: | ------------: | ------: |
| (a) dead: no root reaches it, or only its own Foldkit test               |    17 |             6 |   1,791 |
| (b) Foldkit-only labs: reached by lab entries, not by the app            |   199 |            20 |  32,876 |
| (c) parity baseline sources: a native test renders the Foldkit half live |    88 |            54 |  17,575 |
| (d) live: the app, local-ui, landing or email reaches it at runtime      |   623 |            38 | 129,877 |

- (a): `page/kit/{time-frame,page-time}`, `page/infra/kit/{fleet-band,meta-line}`,
  `page/infra-integrations/kit/{filter-chip-rail,scope-chip,slot}`, `page/alerts/shared/{chain-delete-confirm,silence-view}`,
  `page/dashboards/kit/markdown` (+ scene test), `lab/local-commands`, `views/lib/lazy-move.browser.test`. Three tests
  of live modules (`route.test`, `audit-entry-link.test`, `service-runtimes.test`) only borrow `foldkit/url`
  `fromString`; they move to `new URL` in (d). `foldkit-message-references.test` goes with the patch.
- (b): 42 lab entries are Foldkit programs (`defineLab`, or a Foldkit frame: `shell-lab`, `static-shell-lab`,
  `app-shell`, `shell-frame`, `shell-states-lab`). Below them: `src/shell` (23 files, 6.0k lines), lab programs
  (`lab/kit`, `query-builder-lab`, `worst-case-lab`, `gcp-connect-lab`, `logs-lab`, `timeline-lab`, ..., 9.5k),
  `views/traces` Foldkit waterfall, timeline, span panel (4.6k), `views/service-map` 3D and tiles (2.7k),
  17 `views/ui` pieces (2.3k), `page/kit` (1.3k).
- (c): the Foldkit halves of native parity tests (`it("...: the Foldkit baseline")` beside the Effect UI case, both
  matching the same committed `__parity__/*.html`), and Foldkit views only those tests reach: `page/alerts/destination/*`
  and `silence-dialog/*` (3.8k), `views/traces/{flamegraph,flamegraph-view,span-tooltip}`, `views/ui/filters/*`,
  `detail-rail`, `logs-stream-toolbar`, `sql-editor`, `message-scroller`, and smaller pieces.
- (d): the native app still runs Foldkit modules: 389 of them are imported directly by Effect UI code. What it takes
  from Foldkit: `AsyncData` (179 files), Foldkit `Html`/`HtmlBuilder` views and their pure helpers in the same files
  (325 files; 249 files, 36k lines, use Foldkit only as types), `Command` (91), `defineMessageUnion` (83), `Mount` (33),
  `Submodel` (32), `Dom` (19), `@foldkit/ui/animation` (11), `foldkit/route` (route parser), `foldkit/navigation`,
  `foldkit/calendar`, `@foldkit/markdown`. The most imported: `views/ui/typography` (229 native importers),
  `ui/stack` (104), `charts/chart` (76), `ui/rule` (49), `data/timing` (43), `charts/chart-spec` (42),
  `page/kit/session-grants` (41). By area: `native/pages` 101 files (32.9k), `views/ui` 150 (23.2k),
  `page/infra-integrations` 74 (17.5k), `page/kit` 94 (14.9k), `page/integrations` 39 (8.5k), `views/charts` 25 (5.5k).
- Type-only imports keep 20 more files reachable for the compiler than at runtime (`lab/define`, `page/kit/nav-shell`,
  `shell/{connect-panel-view,onboarding-checklist-view,view-topbar}`, `views/charts/{fixed-metric-chart,plot-box-chart}`,
  `views/ui/{breadcrumb,bubble,detail-rail,http-span-label,marker,tone-bars,trace,trace-badges}`, three filters,
  `logs-stream-toolbar`, `traces/waterfall/row`): a cut moves those types before deleting.

**Plan.** Each cut keeps every build and test green; lanes after Z3a run in parallel where their paths do not meet.

| Lane | Cut                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Z3a  | Survey; delete (a); drop the Foldkit halves of native parity tests (their baselines are already committed), then the Foldkit views and Foldkit scene tests only they reached; drop Foldkit lab entries a native entry already covers                                                                                                                                                                  |
| Z3b  | The remaining Foldkit lab entries onto `nativeShellLab` or dropped; then the lab frames (`shell-lab`, `static-shell-lab`, `app-shell`, `shell-frame`, `shell-states-lab`, `define.ts`'s Foldkit runtime) and `src/shell` (keep the pure readers native code imports: `shell/oncall`, `palette/update` `shownFor`, `model`/`message` types the root reuses, moved to `native/root/shell`)              |
| Z3c  | Data: `AsyncData` becomes a Maple module (`@maple/views/data/async-data`, same shape and helpers) by import swap; `defineMessageUnion`/`defineTaggedUnion` to `Schema.TaggedUnion`; `foldkit/struct` `modifyFields` to a local helper; `foldkit/url` to `URL`                                                                                                                                         |
| Z3d  | Charts and maps: native pages keep the Foldkit chart Model and fold it with `update` (`views/charts/*`, `service-map/*`, `logs/*`, `traces/*`): move those models to plain state + Effects with the kit chart components, then delete the Foldkit chart views                                                                                                                                         |
| Z3e  | `views/ui`: split each frontier file (`typography`, `stack`, `rule`, `empty`, `column`, `table`, `copy-button`, `overlay/popup-state`, ...) into its class/token helpers (framework free) and the Foldkit view; native imports the helpers; the Foldkit views and the `@foldkit/ui` overlay helpers (animation, `waitForAnimation`, command/mount definitions, the ~11 KB the landing still loads) go |
| Z3f  | `page/*` modules native code imports (`page/kit` 60 frontier files, `page/integrations` 29 via `derive.ts`, `page/infra-integrations` 38, `page/alerts`, `page/sources/kit/shared`, `page/onboarding`): move the pure parts under `native/` (or `data/`), delete the rest; `ReadCache` reads straight through `Query`; `route/*` on its own parser (no `foldkit/route`)                               |
| Z3g  | Removal: `foldkit`, `@foldkit/ui`, `@foldkit/markdown`, `@foldkit/vite-plugin` deps, `patches/foldkit@0.171.0.patch` (+ its guard test), `lint:foldkit`, the Foldkit forms in `scripts/oxlint-plugins` and the codemod, the devtools MCP relay, `views/parity/render` `foldkitHtml`; CLAUDE.md, `apps/web/CLAUDE.md`, `docs/foldkit-decisions`                                                        |

Z3c to Z3f are sized by (d): 623 files, 130k lines. Re-run the survey after each lane to find what became dead.

**Z3a status (2026-12-02, `eui/z3-a`):** 927 Foldkit-importing files are down to 849; 62 files deleted, 14.8k lines out
(1.9k in), every build and test green.

- (a) deleted: the 12 unreached modules (931 lines).
- Parity tests no longer render Foldkit. The shell tests' "Foldkit baseline" cases are gone (their `__parity__/*.html`
  already held the markup). Every live `parityDifference(foldkit, effectUi)` and `foldkitHtml(...)` in a test (466 calls
  in 80 files) now reads the Foldkit markup it rendered, frozen once into `__parity__/<test>.foldkit.json` beside the test
  (1,958 renders, keyed by test name and call order): `baselineDifference(effectUi)` and `baselineHtml()` in
  `@maple/views/parity/baseline`. A changed port still fails against them; a baseline is never re-recorded (the Foldkit
  view is gone). The three `*.baseline.test.ts` files that only copied Foldkit output into the html snapshots went.
  `parity/probe.test.ts` still renders both frameworks and goes with `foldkitHtml` in Z3g.
- Then dead and deleted: the Foldkit destination and silence dialogs and their scene tests, `views/traces/{flamegraph,
  flamegraph-view,span-tooltip}` (+ test), and `views/ui/{drag-grip,file-input,lane-link,message-scroller,removable-chip,
  sql-editor}`, `ui/filters/{excluded-empty-hint,pinned-namespace-notice}` (4.7k lines). Nine more only lent types to
  native code; the types moved into their native twins (`NavShell`, `DetailRail`, `ToneBars`, `PlotBoxChart`,
  `ActiveFilterChips`, `LogsStreamToolbar`; `RangePreset` and `RangeBucket` into the framework-free
  `ui/filters/range-distribution`) and the views went (1.5k lines).
- Labs dropped as covered: `/lab/fleet`, `/lab/search-console`, `/lab/vercel`, `/lab/gcp-connections`,
  `/lab/integration-features` drew the Foldkit `page/integrations` cards the app no longer shows; `/lab/integrations`
  draws each of those providers natively (connected and failing), and each card's states are held by
  `native/pages/integrations/providers/*.parity.test.ts` (1.3k lines).
- Groups now: (a) 6 files (tests of live code that borrow `foldkit/url`, the patch guard, `lazy-move.browser.test`:
  all go in Z3c/Z3g), (b) 193 files 31.6k lines, (c) 28 files 5.9k lines (native tests that still import a Foldkit
  module for data, e.g. `AsyncData`, or the native Calendar's `foldkit/calendar`: Z3c), (d) 622 files 129.7k lines.
- Left for Z3b: 38 Foldkit lab entries. Ten draw Effect UI content inside a Foldkit `defineLab` program (`sign-in`,
  `onboarding`, `onboarding-screens`, `empty-states`, `loaders`, `promql-hints`, `nodes`, `verdict`, `service-map-3d`,
  `service-map-tiles`): they need a plain native mount (`BrowserHost`) in place of `define.ts`. The rest draw Foldkit
  views with no native lab yet: the shell pieces (`shell`, `ios-app-prompt`, `trial-banners`, `onboarding-checklist`,
  `index`), `time-range`, `condition-builder`, `query-builder`, `flow`, `timeline`, `anomaly-alerts`, `gcp`,
  `gcp-connect`, `charts`, `widgets`, `worst-case`, `logs`, `crash`, `data-probe`, the kit galleries (`kit/*`) and the
  three Foldkit benches. Native entries also import constants from Foldkit lab files (`ANALYST_CLERK` in `shell-frame`).

**Z3d status (2026-12-02, `eui/z3d-charts`):** charts, the service map, logs and traces hold no Foldkit state for native
code. Repo files importing Foldkit: 686 on `eui/phase4` to 647; the lane is +3.0k / -9.7k lines.

- Chart state is plain: `charts/chart.ts` `Message` is a native TaggedEnum and `update(model, message)` returns the next
  Model (no `{ model }`, no Commands); every caller in web, local-ui and landing folds it directly. `chart-runtime`,
  `theme-colors`, `chart-spec` (`ChartSpec`, `ChartTooltip`) and `linked-cursor` (`LinkedCursorMessage`) are native
  TaggedEnums too. Each chart file keeps its framework-free part (tokens, inputs, view models, layout, streams) at its
  old path; native callers' imports did not change.
- The service map model returns `{ model, effects }`: `MapEffect` is data (`RunElkLayout`, `WaitLayoutGrace`,
  `WaitBridgePaint`, `WaitCameraWrite`) that `kit/service-map/MapCommands` turns into Effect UI Commands, by tag instead
  of by Foldkit Command name. The Foldkit toolbar submodels (combobox, selects, tooltip) and the legend Popover left the
  Model (`isLegendOpen` replaces the popover); `reducedMotionChanges` reads `matchMedia` itself. The flow canvas and trace
  flow models use `data/tagged-union` and `data/struct`. Its Foldkit scene test became plain update tests
  (`service-map.test.ts`); the two cases that only clicked the Foldkit view went with it.
- `/lab/bench/service-map` runs on Effect UI (kit `ServiceMapView`, harness `benchHarnessStream`, same
  `window.__smBench` API); checked in Chromium (ready, pan run, group switch). `/lab/bench/dashboard-grid` still runs.
- Deleted as dead: the Foldkit map view, toolbar, legend, loading skeleton and node/edge/minimap layers (3.1k), the
  Foldkit log sheet and explorer Model (1.9k), the funnel, drop-off, hbar, paths and exemplar views (1.1k), and the
  Foldkit alert rule and anomaly evidence charts in `page/*` (their tokens moved into `native/kit`).
- Kept for the Foldkit labs, in `foldkit/` folders: `charts/foldkit` (area, bar, pie, heatmap, histogram, fixed and
  infra metric views, sparkline, plot frame, legends, tooltip, the Foldkit chart Mounts, `LoadChartRuntime`,
  `ResolveThemeColors`), `service-map/foldkit` (trace flow and flow canvas views, `AttachFlowCanvas`), `traces/foldkit`
  (the span panel, timeline and waterfall submodels and their scene tests). Their importers are the charts lab, the
  benches (chart, infra, service detail, tanstack), widget lab, flow, timeline and worst-case labs, and `page/*` modules
  (infra correlation, k8s chart, service metrics grid, infra metric charts, the Foldkit Cloudflare board): Z3b and Z3f.
  Whoever drops the last importer deletes the folder. `kit/traces/timeline.parity.test.ts` still builds its states with
  the Foldkit timeline `update` (it renders native); give it native fixture states before `traces/foldkit` goes.
- Parity: no test in these areas renders Foldkit live; the stored baselines guard (an edited `charts.parity.foldkit.json`
  fails its case).
- Landing, gzip KB per page (same script on both builds), `eui/phase4` to this branch: index 484.6 to 483.9, pricing
  304.6 to 304.1, docs 333.3 to 332.7, features/distributed-tracing 483.6 to 483.0, features/cost-explorer 431.7 to
  431.1, features/metrics-dashboards 307.5 to 306.9, features/product-events 398.4 to 397.8, blog/react-to-foldkit 297.0
  to 296.5, blog/fix-your-posthog-bill 415.9 to 415.3, compare/dash0 306.5 to 306.0, customers 425.2 to 424.5. All under
  the Z2 table.

**Z3b status (2026-12-02, `eui/z3b-labs`):** no lab entry runs a Foldkit program except the five chart benches;
`src/shell` and the Foldkit lab frames are gone. `bun scripts/foldkit-survey.ts [--list] [--group dead|labs|parity|live]
[--json]` is the survey (the Z3a groups, roots and test rule); after this lane and the Z3c and Z3d merges: 496
Foldkit files, dead 61 (9.3k lines), labs 11 (1.8k, the chart benches), parity 12 (1.7k), live 412 (74.5k).

- Mounts: `lab/native-lab.ts` (`nativeLab`: one component on the page, the boot splash removed, a failed mount
  logged; `labShellPage`: a component as a page of `nativeShellLab` on the lab's `NotFound` route).
  `nativeShellLab` takes `stateBar: false` for a lab with one state.
- On native mounts: the ten Effect UI labs (`sign-in`, `onboarding`, `onboarding-screens`, `empty-states`, `loaders`,
  `promql-hints`, `nodes`, `verdict`, `service-map-3d`, `service-map-tiles`), `anomaly-alerts`,
  `bench/agent-transcript` and `/lab` itself.
- Ported to native components: `shell` (native shell around the on-call pill states), `ios-app-prompt` (native shell
  with a signed-in user), `trial-banners` (`BillingBanners`), `onboarding-checklist` (pill and panel per
  `checklist-fixtures` state), `time-range` (native `TimeRangePicker`), `gcp-connect` (the seeded native card in every
  `gcp-states` state, dialog and wizard included), `kit/buttons`, `kit/forms`, `kit/display`, `kit/content` (Effect UI
  kit galleries; forms leaves out the Combobox, whose first render never commits in a bare or lab mount, and the OTP
  field, still on a Foldkit model; content leaves out message, scroll area, calendar and code).
- Dropped as covered: `timeline`, `flow` (`/lab/trace` timeline, waterfall, flow, span-selected), `logs` and
  `bench/logs` (`/lab/logs-list`), `widgets` and `charts` (`/lab/dashboard-widget` draws every widget and chart kind,
  `/lab/dashboard-view`), `gcp` (`/lab/gcp-connect?item=configure-choose-filter|configure-choose-filter-set`),
  `query-builder`, `condition-builder` (the widget editor's query panel in `/lab/dashboard-widget`), `worst-case`
  (`?data=worst` on every native lab), `kit/navigation` (the sidebar in every native shell lab, resizable panels in
  `/lab/trace`, the navigation menu in the landing nav), `kit/overlays` (dialogs, sheets, menus, palette and toasts in
  the page labs). Dropped with no native twin: `data-probe` (the S6 spike), `crash` (the Foldkit runtime's crash
  page), and a native overlay gallery. `bench/service-map` stays as Z3d's Effect UI port.
- Frames gone: `shell-lab`, `static-shell-lab`, `app-shell`, `shell-frame`, `shell-states-lab` (+ scene test),
  `native/lab.ts`; `define.ts` is the `LabEntry` type. The chart benches (`bench/infra`, `overview`, `service-detail`,
  `service-detail-markers`, `tanstack`) keep their Foldkit runtime in `lab/bench/chart-bench.ts` and go with the
  Foldkit chart Model (Z3d).
- `src/shell` deleted (56 files, 11.1k lines). Moved to `native/root/shell`: `nav` (+ `GROUP_LABEL`), `oncall`,
  `palette-entries`, `palette` (`PALETTE_ID`, `shownFor`), `shortcuts`, `source-link`, `namespace-search`,
  `org-switcher` (values, switch and create writes), `dashboards-shape`, `favorites`, `alerts-inbox`, the sheet ids in
  `state`; the nav, source-link and stale-build tests moved with them. The native shell parity tests already read
  frozen baselines; their fixtures now come from the native `ShellState` and its readers.
- After merging Z3d: `views/service-map/foldkit` (8 files) lost its last importers with the flow labs and is deleted.
  `views/traces/foldkit` waits on `kit/traces/timeline.parity.test.ts` (Foldkit timeline `update` for fixtures);
  `views/charts/foldkit` on the chart benches and the live infra correlation and Cloudflare boards.

**Z3f status (2026-12-02, `eui/z3f-page`):** Foldkit-importing files 503 on `eui/phase4` to 250 (691 at the lane's
start, before Z3b and Z3d merged).

- `page/*` split by a name-level tree shake (statement closure per export, from every importer outside `page/`):
  what native code or a pure test reads moved to `native/model/<same path>` (536 files, 132 tests with them); what
  only the lab still drew stays in `page/` as a remainder that re-exports its native half (55 files, 8 importing
  Foldkit: the four chart benches' pieces). Tests of Foldkit code nothing reaches went with it (13). No native file
  takes Foldkit from `page/` any more; the cuts that made that so: integrations' badge and catalog row read
  `ProviderSummary`s (`provider-summaries.ts`) instead of the Foldkit provider registry, `@maple/views/lib/dom-events`
  replaces `Dom` streams, and option types with a Foldkit `Html` field split off their data half.
- `ReadCache` is gone: queries fetch directly, preloads are `preloadQuery`, reads outside a watch are `readQuery`
  (above); the commit lookups' "no repository connected" memo is its own service. Not yet run in a browser: a
  hovered link's preload landing in the page's entry (unit tests cover `readQuery`/`preloadQuery` on a real cache).
- `route/*` parses on `route/parser.ts` (no `foldkit/route`); `AppRoute` is a Maple tagged union. A property test
  round-trips generated values of all 147 routes; a one-off differential run against the Foldkit parser agreed.
- Left: `@foldkit/markdown` (native markdown, Z3g), the lab benches' `page/kit` pieces and `charts/foldkit` (with the
  benches), `views/ui` (Z3e).

**Z3e status (2026-12-02, `eui/z3e-ui`):** native runtime code (web outside `page/*` and `route/*`, local-ui,
landing, email) imports no Foldkit module of `packages/views` except `parity/render` (Z3g). Survey: 496 Foldkit
files to 383; dead 61 (9.3k lines) to 1 (the patch guard), labs 11 to 2, parity 12 to 11, live 412 to 369.

- Dead deleted, re-surveyed until stable: the Foldkit span panel, timeline and waterfall views, chart views, ui
  pieces and their scene tests, the crash page, and dead `page/*` modules (later rounds: 32 ui views the split left
  dead, the findable and profile flamegraph views, the Foldkit service metrics grid, markers view and widget shell).
- `views/ui` split: what Effect UI code takes from a Foldkit file (classes, tokens, ids, readers, plain Models and
  their `init`/`update`, types) is `<name>.helpers.ts`, framework free; the Foldkit file imports and re-exports it,
  so its Foldkit importers did not change. 117 files split, native imports repointed (about 470 statements). An
  `XOptions<M>` with Foldkit members became `XBaseOptions` (framework free) plus those members; the kit takes
  `XBaseOptions`. Helpers that emitted a Foldkit Message now emit plain data the caller wraps (`focusLeaves` void,
  select `scrollArrowsOf` `{ up, down }`); resizable `update` returns `{ model }`. Also `data/timing`,
  `lib/virtualizer`, `lib/findable`, the profile flamegraph helpers.
- `page/*` files that import a split ui file kept their imports (Z3f's paths); they read the Foldkit file's
  re-exports. The Foldkit ui views and the `@foldkit/ui` overlay helpers stay until `page/*` and a few native
  tests stop using them: `combobox`/`command` and `popover` parity tests and the `feedback` toast tests build
  fixtures with the Foldkit `init`/`add`/`update`; `ui/*` Foldkit tests (tooltip, menu, combobox exit).
- Landing: it reached `ui/combobox.ts` and `overlay/popup-state.ts` through the kit Combobox (DocsSearch); now no
  Foldkit module. Gzip KB per page (transitive JS from script and island entries, one script on both builds; it
  counts a little more than the Z2 table's), `eui/phase4` to this branch: index 488.3 to 480.7, pricing 306.9 to
  300.5, docs 335.8 to 328.1, features/distributed-tracing 487.6 to 480.7, features/cost-explorer 435.1 to 427.6,
  features/metrics-dashboards 309.7 to 303.2, features/product-events 401.6 to 395.2, blog/react-to-foldkit 299.2
  to 292.8, blog/fix-your-posthog-bill 419.2 to 411.7, compare/dash0 308.8 to 302.3, customers 428.5 to 421.0.
- Chart benches on Effect UI: `lab/bench/chart-bench.ts` is one component (chart runtime, theme, chart state per
  id, linked-cursor zoom); infra draws the kit `MetricChart` and native `K8sChart`, overview and
  service-detail(-markers) the native `ServiceMetricsGrid`, tanstack the kit `PlotFrame`. Checked in Chromium.
  `charts/foldkit` stays: `page/*` modules native code reaches still import it (`infra-correlation/update`,
  `cloudflare/integration/update-cloudflare`, `infra-integrations/kit/metric-charts`, `k8s-chart`): Z3f.
- `kit/traces/timeline.parity.test.ts` builds native fixture states (the same pure helpers) and holds every
  baseline; the shared timeline Model dropped the Foldkit colour-by Select; `views/traces/foldkit` is deleted.
- The Combobox "never finishes its first render": it is headless, its view is the caller's `view` callback, so a
  bare mount (the Combobox as the mounted root) has no view and fails with `Combobox failed in view`. Mount it
  inside a component. `/lab/kit/forms` now draws a Combobox and the (already Effect UI) OTP field.

**Z3g status (2026-12-02, `eui/z3g-remove`): done.** Survey on `eui/phase4` `c952d52b09`: 167 Foldkit files,
dead 107 (11.7k lines), labs 0, parity 13 (1.7k), live 47 (7.3k); now 0. 448 files changed, +1.9k / -23.5k
lines, 197 files deleted.

- Dead: the 107 deleted in one round (stable on re-survey), then `page/kit/{series,marker-layout}`
  they alone imported. `gatedEntries`' test moved onto the native `GatedMenuEntries`.
- Live, ui models: native models still held Foldkit popup state (`Dialog.Model`, `Menu.Model`,
  `Select.Model`, `Popover.Model`, `Combobox.Model`, `CopyButton.Model`, toggle group, radio group,
  tab messages). Their `Model`/`init` (same shape) moved into the `ui/*.helpers.ts` files, with
  `PopupState`, `initPopup` and the transition state (`AnimationState`, `initAnimation`, mirroring
  `@foldkit/ui/animation`'s Model) in `overlay/popup-state.helpers`. The toggle group's `update`
  there is pure (the scene's fold already ignored its focus Command). The Foldkit ui views and their
  scene tests this left unreached went in two more dead rounds (about 50 files).
- Parity: the attributes parity cases read their Foldkit markup from a stored baseline
  (`kit/attributes/__parity__/attributes.parity.foldkit.json`, recorded once; an edited baseline
  fails its case). Combobox, command and popover fixtures come from the helpers; the toast tests
  run the native `ToastStack`; the overlay-stack browser test pins its region as the kit
  `PortalToasts` does. `parity/render` lost `foldkitHtml` and `parityDifference`; `probe.test`
  checks the normaliser. Foldkit-only tests went (menu item tooltip, tooltip focus, tooltip escape
  and combobox exit browser tests).
- Markdown: `@foldkit/markdown` is replaced by `native/model/kit/markdown-document` (the same
  document Schema and encoding) and `markdown-parse` (the same unified pipeline: remark-parse,
  frontmatter, gfm, directive; mdast mapped into the document, `Option.none()` where the old parser
  threw: raw HTML, references, footnotes, task items, frontmatter, inline directives, unsafe URL
  schemes). A differential run over 182 inputs (fixtures, edge cases, docs and blog markdown, raw and
  escaped) matched the old parser on every one. The parser stays a lazily imported chunk.
- Removed: `foldkit`, `@foldkit/ui`, `@foldkit/markdown`, `@foldkit/vite-plugin` (apps/web, views),
  `patches/foldkit@0.171.0.patch` and its `patchedDependencies` entry (its guard test was dead),
  the Vite plugin (and with it the DevTools MCP relay), the Scene matcher setup files and the
  vitest `deps.inline` entries, `scripts/effect-ui-codemod` (it only read Foldkit input),
  `scripts/foldkit-survey.ts` (nothing left to survey). `lint:foldkit` is `lint:ui`. The kit lint
  rules (`scripts/oxlint-plugins`) read Effect UI only and name kit components that exist.
- Telemetry: the root already ran on `MapleEffectUi.make`; lab mounts took exceptions through an
  unused `MapleFoldkit` client and now use an Effect UI one (built on first use). The
  `foldkit:urlchange` event the sheet param dispatched had no listener and is gone.
- `INDEX.md` now indexes the Effect UI kit (`packages/views/src/kit`, both apps' `native/kit`).
- Kept: `@maple-dev/effect-sdk/foldkit` (the customer adapter, see Risks; it has no `foldkit`
  dependency), the landing's Foldkit blog post and its figures, the `.foldkit.json` baseline files
  (the stored markup of the Foldkit originals) and comments that record what an original drew.

### Foldkit decision records (archived)

`docs/foldkit-decisions/` (S1 to S8, 2026-10-17, the React to Foldkit spikes) is deleted with
Foldkit; git history keeps it. What carried over: one program with no route splitting (S2), charts
on `@tanstack/charts` without React (S3), virtualized tables on a framework-free virtualizer (S4),
the xyflow canvases on `@xyflow/system` (S5), data through typed Commands with no change on the wire
(S6), overlays on the shared positioning and portal code (S7), and a page as a component the root
mounts once per route (S8, now `native/root/registry.ts`).

## Risks

| Risk                                                             | Mitigation                                                                                                 |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Experimental API on a pkg.pr.new pin                             | Pin one sha in the catalog; bumps are their own PR between waves, never inside one                         |
| Scale: ~600k lines incl. tests, ~3x Hazel                        | Kit first, small pages first to fix the recipe, then wide waves; integrator merges, lanes own paths only   |
| Parent-to-child patterns (~150 sites at Hazel's size, more here) | Recipe table in the agent brief (from Hazel's gaps table), reviewed after wave 1                           |
| Perf regressions (big tables, live sync, dashboards)             | Per-component render should help; bench the traces list, alerts hub and a large dashboard before and after |
| No lazy pages vs Effect UI's guidance                            | Measure startup JS at G1 and after each wave; the root mounts pages eagerly                                |
| Customers on `@maple/effect-sdk/foldkit`                         | Keep it, add the Effect UI adapter beside it, deprecate later                                              |
| Lab screenshots and PR evidence flows depend on the lab          | Lab shell ported early (F6); each page's lab entries move with the page                                    |

## Acceptance and pace (user, 2026-12-01)

- **Pixel-identical is the default bar** for every page and lab page. The user reviews screenshots
  only where a page differs, with the reason listed.
- **One sweep**: every phase and wave runs back to back without stopping for review. Phase 0 stays
  serial because every later lane copies its recipe; after that, waves run as wide as the machine and
  usage limits allow, with the integrator merging between waves.
