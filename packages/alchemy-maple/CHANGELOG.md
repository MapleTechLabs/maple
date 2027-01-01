# @maple-dev/alchemy

## 0.11.0

### Minor Changes

- 2ec4b61: `Maple.StatusPage` takes `auto_incident_template`: the title, first update, impact and delay of the incidents a page opens when a monitor goes down.

### Patch Changes

- f7106a6: Removing `signing_secret` from a webhook alert destination clears it, so its requests stop being signed with the old secret.
- 7ef3ba3: `Maple.IngestKeys` picks up a key rolled in Maple on the next deploy and updates the resources that use it. Before, the deploy reported no changes and Workers kept sending with the old key.
- f7106a6: A create or update that hits the API's rate limit is retried instead of failing the deploy.
- dbf986c: A source map upload is sent again after a temporary server error or a lost connection instead of failing the deploy.
- 4a74d34: `Telemetry` accepts the `Maple.IngestKeys` and `Local` declarations together, so one stack type-checks for `alchemy dev` and hosted deploys.
- Updated dependencies [80c8a7d]
- Updated dependencies [4a74d34]
- Updated dependencies [4d5234b]
- Updated dependencies [4a74d34]
- Updated dependencies [f7106a6]
- Updated dependencies [f7106a6]
- Updated dependencies [f3b3848]
- Updated dependencies [dbcb4b2]
- Updated dependencies [16b8cb7]
- Updated dependencies [4d5234b]
- Updated dependencies [96df052]
    - @maple-dev/effect-sdk@0.20.0

## 0.10.1

### Patch Changes

- Updated dependencies [7bb9d8a]
    - @maple-dev/effect-sdk@0.19.1

## 0.10.0

### Minor Changes

- d5e8b48: `recordDeploys` now accepts an optional `region` and per-resource `releases` so Maple can verify traffic in a specific region and compare separately built services against their own revisions.

### Patch Changes

- 9151251: `AlertRule` accepts `alert_on_no_data: true` together with `group_by`. The API now takes the combination: the rule fires for a group it has seen that stops reporting.
- Updated dependencies [4f5589f]
- Updated dependencies [a51d6ec]
- Updated dependencies [2326ab7]
- Updated dependencies [282f7ba]
- Updated dependencies [7c967c4]
- Updated dependencies [bab6a63]
- Updated dependencies [1b02280]
- Updated dependencies [55821ce]
- Updated dependencies [c5f0085]
    - @maple-dev/effect-sdk@0.19.0

## 0.9.0

### Minor Changes

- 56e5835: `Maple.recordDeploys(store)` wraps a stack's state store so each deploy shows on Maple's Deployments page, with its release, outcome and resource graph, and no CI step. Writes go to your store untouched. Maple receives resource identity and wiring (never props, outputs or secrets) and the CI run's commit, actor and URL. Runs that change nothing (dev, plan, destroy, a no-change deploy) are not recorded. A missing `MAPLE_API_KEY` or an unreachable API is a warning, never a failed deploy.

    `Maple.recordDeploysWith(api, options)(store)` does the same with a Maple client you build yourself, for a key read from your own secrets setup rather than `MAPLE_API_KEY`.

## 0.8.4

### Patch Changes

- Updated dependencies [6d3cab7]
- Updated dependencies [de6ecda]
- Updated dependencies [4d8088d]
    - @maple-dev/effect-sdk@0.18.0

## 0.8.3

### Patch Changes

- Updated dependencies [6794ee4]
- Updated dependencies [0f0d253]
    - @maple-dev/effect-sdk@0.17.2

## 0.8.2

### Patch Changes

- Updated dependencies [edb4a4c]
- Updated dependencies [c50dd39]
- Updated dependencies [c50dd39]
    - @maple-dev/effect-sdk@0.17.1

## 0.8.1

### Patch Changes

- 262e616: New package `@maple-dev/vite`: `mapleSourceMaps()` source maps for any Vite build, no Alchemy needed. It turns on hidden source maps, gives each built JS file a debug id, moves the maps out of the deployed output and uploads them to Maple at the end of `vite build`, with `MAPLE_API_KEY` (or `apiKey`). Without a key it warns and keeps the maps on disk; `failOnError` fails the build on a failed upload. `@maple-dev/alchemy` shares the same plugin core and upload planning, with no behaviour change.
- Updated dependencies [01a97f2]
    - @maple-dev/effect-sdk@0.17.0

## 0.8.0

### Minor Changes

- 6cfae23: Automatic source map uploads. `@maple-dev/alchemy/vite` exports `mapleSourceMaps()`, a Vite plugin that turns on hidden source maps, gives each built JS file a debug id and moves the maps out of the deployed output into `.maple/sourcemaps/<outDir>` with a manifest. The new `Maple.SourceMaps` resource uploads them through `POST /v2/source_maps` after the build, again only when the maps changed; deleting it keeps the uploaded maps, which earlier releases still need. `matchBy: "release"` uploads without debug ids, for telemetry that reports none. `MapleApiContract` gains `upload` for raw request bodies.

## 0.7.1

### Patch Changes

- Updated dependencies [a49f40c]
- Updated dependencies [0aec646]
- Updated dependencies [7601363]
    - @maple-dev/effect-sdk@0.16.0

## 0.7.0

### Minor Changes

- 264f67a: `Maple.StatusPage` declares a status page: its settings, theme, components, visibility, password and custom domain, applied through the page's config document. Components keep their IDs by name, an unset `manual_status` leaves a responder's override alone, and the `customDomain` output lists the DNS records to create.

    `Maple.UptimeMonitor` declares an HTTP, TCP, DNS, multi-step or heartbeat monitor, so a status page component's `monitor_id` can come from the same stack.

    `MapleApiContract` gains `put`; a custom `MapleApi` implementation needs to add it.

### Patch Changes

- Updated dependencies [817980c]
- Updated dependencies [e604502]
- Updated dependencies [b7842dd]
- Updated dependencies [dcb4277]
    - @maple-dev/effect-sdk@0.15.0

## 0.6.1

### Patch Changes

- Updated dependencies [c022d7f]
- Updated dependencies [613df48]
- Updated dependencies [58c2b10]
- Updated dependencies [04fd697]
    - @maple-dev/effect-sdk@0.14.1

## 0.6.0

### Minor Changes

- b999d45: `Maple.AlertDestination` accepts `type: "microsoft-teams"` with a `webhook_url` (a Teams Workflows webhook) and `type: "incident-io"` with an `alert_source_config_id` and `token` (an incident.io HTTP alert source).

    `Maple.AlertDestination` attributes gain `channelLabel` (the Telegram chat ID or incident.io alert source ID, otherwise null), so a channel changed outside IaC shows up as drift.

### Patch Changes

- 4fbdc08: `Telemetry` is generic over the requirements of the resource declarations it is given (`ResourceInput<T, Req>`, `TelemetryProps<Req>`), so they are no longer typed as `unknown`. Calls are unchanged: `Req` is inferred.
- Updated dependencies [82843de]
- Updated dependencies [83e69e9]
- Updated dependencies [a9720c2]
- Updated dependencies [a8506ba]
    - @maple-dev/effect-sdk@0.14.0

## 0.5.1

### Patch Changes

- 0bfd6bd: Maple Local now closes its store when the host process exits before scope teardown (another handler calling `process.exit()`, or a write to a closed stdout), so the next start no longer fails with a dirty-store error. A session sharing another session's server that finds a dirty store during takeover now logs the refusal and recovery steps once instead of retrying forever.

## 0.5.0

### Minor Changes

- f31efa0: `Maple.AlertDestination` no longer accepts `type: "hazel-oauth"`. Hazel channels are now chat destinations through the Hazel connector linked in Maple, the same as other chat-connector destinations.

## 0.4.0

### Minor Changes

- 22960ae: `alchemy dev` can run Maple Local for the stack. Declare `Local("observability")` from `@maple-dev/alchemy/local`, register `localProviders()`, and pass it as `Telemetry({ local })`: under `alchemy dev` every Worker exports to one shared loopback server, with no ingest key and no Maple account, and the dashboard opens at `local.maple.dev`. Deploys ignore `local` and use `ingestKey` and `endpoint` as before.

    The server runs in an Alchemy sidecar process, survives stack reloads, and stores data per stack, stage and resource under `.alchemy/maple-local/`. The first run downloads the pinned chDB library, verifies its sha256 and caches it in `~/.maple/cache/libchdb`; `MAPLE_LIBCHDB` points at a copy you already have. Another project on `4318` moves the listener to a free port, and a second `alchemy dev` of the same stack shares the running server. `LocalProps` takes `dataDir`, `port` (binds exactly that port) and `onDirtyStore`: a store left unclean by a killed sidecar is refused unless it is `"wipe"`.

    Requires Bun, and `@effect/platform-bun` as an optional peer dependency (Alchemy already needs it under Bun).

### Patch Changes

- Updated dependencies [1c7c733]
    - @maple-dev/effect-sdk@0.13.1

## 0.3.0

### Minor Changes

- f9ee36c: `AlertRuleProps` is discriminated, so a rule that combines fields the API rejects fails to type-check instead of failing the deploy. By scope: `group_by` and `exclude_service_names` only without `service_names`, and `exclude_service_names` only with `group_by: ["service.name"]`. By `signal_type`: `builder_query` requires `query_builder_draft` and takes no `service_names` or `exclude_service_names`; `raw_query` requires `raw_query_sql`, takes `raw_query_reducer`, and takes no `service_names`, `group_by` or `exclude_service_names`; every other signal takes none of those query fields. By `comparator`: `between` and `not_between` require `threshold_upper`, which no other comparator takes. A grouped rule takes no `alert_on_no_data: true`. A grouped `builder_query` rule takes none either.

    Updates now send `service_names`, `exclude_service_names`, `group_by` and `alert_on_no_data` on every deploy, an undeclared one as its default (`[]`, `[]`, `null`, `false`). Removing one from props clears it instead of keeping the old value next to its replacement.

    Breaking: `AlertRuleProps` is a union, so an `interface` can no longer extend it, and `signal_type` and `comparator` must be literals.

- fc5a796: `Maple.AlertDestination` accepts `type: "google-chat"` with a `webhook_url`, a Google Chat space's incoming webhook.
- b9504b5: `Maple.AlertDestination` accepts `type: "linear"` with a `team_id`, for a team in the Linear workspace connected in Maple.
- d2bbba8: `Maple.Dashboard` props are typed by the API's dashboard schemas, and the package exports them (`DashboardData`, `DashboardWidget`, `DashboardSection`, `DashboardVariable`, `DashboardTimeRange`) so panels and dashboards can be shared as values. `refresh_interval_seconds` is now managed. `dashboardId` adopts an existing dashboard by its ID: a missing ID fails the deploy instead of creating a new dashboard.

### Patch Changes

- Updated dependencies [534647e]
- Updated dependencies [ef33c0d]
- Updated dependencies [41da0c2]
- Updated dependencies [13abd6c]
    - @maple-dev/effect-sdk@0.13.0

## 0.2.5

### Patch Changes

- Updated dependencies [bf01691]
    - @maple-dev/effect-sdk@0.12.1

## 0.2.4

### Patch Changes

- Updated dependencies [af2b366]
- Updated dependencies [75a59ca]
- Updated dependencies [f34141f]
- Updated dependencies [c463f5c]
- Updated dependencies [7216bb9]
    - @maple-dev/effect-sdk@0.12.0

## 0.2.3

### Patch Changes

- Updated dependencies [832b7db]
    - @maple-dev/effect-sdk@0.11.0

## 0.2.2

### Patch Changes

- Updated dependencies [737e082]
    - @maple-dev/effect-sdk@0.10.2

## 0.2.1

### Patch Changes

- Updated dependencies [ed8a412]
    - @maple-dev/effect-sdk@0.10.1

## 0.2.0

### Minor Changes

- Initial release.
