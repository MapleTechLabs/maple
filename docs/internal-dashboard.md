# Internal dashboard (internal.maple.dev)

A staff-only page of which features each org uses: per feature, how many orgs used it in the last
7, 30 or 90 days, how many came back, how many pay, and a verdict (core, build, watch, cut). It is
`apps/internal`, one Cloudflare Worker deployed on US prd only.

## How data flows

1. An hourly cron (`0 * * * *`) runs the collector (`src/collector/`), only where
   `MAPLE_ENVIRONMENT=production`.
2. The collector reads Tinybird with a read-only JWT and Postgres through its own Hyperdrive
   config (`MAPLE_INTERNAL_DB`), and writes per org, per feature, per day rows into D1
   (`INTERNAL_DB`, migrations in `src/store/migrations`). The Postgres login (`db-internal-role`)
   inherits no built-in role. The deploy grants it the `maple_internal_stats` group role
   (`db-internal-membership`), which may `SELECT` only `org_id` and `created_at` on the tables in
   `INTERNAL_STATS_TABLES` (`packages/db/src/roles.ts`, migration `internal_stats_role`). Every
   other column and table is refused, and `information_schema.columns` lists only those two.
3. `GET /` and `GET /feature/<key>` read D1 (`src/store/`) and render HTML (`src/ui/`).
   `?window=7|30|90` picks the window; 30 is the default.

## Adding a feature

1. Add one entry to `FEATURES` in `apps/internal/src/model.ts`.
2. Add its query to the collector's table, which is typed `Record<FeatureKey, ...>`, so a missing
   query is a type error.
3. If it counts a customer warehouse datasource, add a feature value to
   `ORG_FEATURE_USAGE_FEATURES` and a `org_feature_usage_<feature>_mv` view (see the Tinybird token
   section), then bind it with `featureUsage(...)`. Never grant the token a raw customer
   datasource.
4. If it counts a Postgres table, add the table to `INTERNAL_STATS_TABLES` and grant
   `SELECT (org_id, created_at)` on it to `maple_internal_stats` in a new migration. The roles test
   in `packages/db` fails until both match. Without the grant, the table is skipped.

Never rename a collector source (`tb:*`, `pg:*`): the old cursor is pruned and the new name
backfills again, adding its history to `usage_daily` a second time.

## Backfill

The hourly cron does the backfill: each source keeps its own cursor and walks it forward in
bounded steps (80 Tinybird queries and four minutes a fire), so a fresh deploy fills 180 days in
about nine fires. A fire that runs over its phase timeout keeps every step it finished and still
rebuilds the page tables.

While a source is far behind the others (more than two days: new, still backfilling, or failing
every fire), it does not hold back "collected through" for every feature. Its features show a
"Backfilling, data through <day>" line instead, and the run's error says why it is stuck. A source
that is renamed or removed loses its cursor on the next fire. The page shows a stale banner when
the newest collected hour is more than three hours old.

To nudge a fire without waiting for the hour, POST from a browser session on the page (devtools
console):

```js
fetch("/admin/collect", { method: "POST" })
```

It answers 202 and runs a short fire (a few queries, about 20 seconds) in the background, because
`waitUntil` gives it about 30 seconds; it is for checking the pipeline, not for backfilling. The
request must come from the page itself (`Sec-Fetch-Site: same-origin`); curl and other sites get
a 404.

## Tinybird token

There is no stored Tinybird secret for this app. Every prd deploy signs a JWT
(`TINYBIRD_INTERNAL_READ_JWT`) with `TINYBIRD_SIGNING_KEY` and `TINYBIRD_WORKSPACE_ID`, scoped to
`DATASOURCES:READ` on the datasources in `INTERNAL_READ_DATASOURCES`
(`src/resources/tinybird-scopes.ts`). The Worker never sees the signing key. **The JWT expires 90
days after the last prd deploy**; prd deploys several times a week, so it renews itself. If the
page stops updating after a long deploy freeze, deploy prd.

The token reads counts for every org, and rows with content only for Maple's own org:

| Datasource                | Rows                 | Holds                                                    |
| ------------------------- | -------------------- | -------------------------------------------------------- |
| `org_feature_usage_daily` | every org            | rows written per org, feature and UTC day, nothing else  |
| `service_usage`           | every org            | hourly span, log, metric and profile counts per service  |
| `alert_checks`            | every org            | alert evaluations (smart alerts, rules, uptime, SLOs)    |
| `product_events`          | Maple's own org only | app.maple.dev navigations, for the page features         |
| `traces`                  | Maple's own org only | maple-api, maple-ai and maple-chat spans, for API and AI |

It cannot read any customer's raw rows: no end-user emails or names, event attributes or AI trace
text. The collector's table names are typed by the map's keys, so a query against a datasource the
token does not list is a compile error.

`org_feature_usage_daily` is a Tinybird-only SummingMergeTree (400 days) filled by one
materialized view per feature (`org_feature_usage_<feature>_mv` in
`packages/domain/src/tinybird/materializations.ts`), each counting the rows its source receives
with the condition the feature needs (for example `ai_trace_index` where `IsLlmCall`, cost and
Search Console imports by `IngestedAt`). `product_analytics` counts every org, Maple's included;
the collector leaves the internal org out when it reads. Self-managed ClickHouse and Maple Local do
not get it (`TINYBIRD_ONLY_DATASOURCES`).

A view counts rows as its source receives them. For merging sources (session replays, person
properties, AWS and infra rollups, cost and Search Console imports) a row rewritten N times counts N
times, so `events` for those features measures writes. Org counts, the numbers that decide the tier,
are exact.

To measure a new feature from warehouse rows, add a view into `org_feature_usage_daily` with a new
`Feature` value (`ORG_FEATURE_USAGE_FEATURES`) and bind it with `featureUsage(...)` in
`src/collector/catalog.ts`. Never grant the token a raw customer datasource for it.

History: the first deploy of a view replays its source's retained rows into the datasource (it is
not in `SKIP_BACKFILL`), so a feature's history reaches back as far as its source keeps rows
(30 days for `session_replays` and `ai_trace_index`, a year for `product_events`), not the
collector's full 180 days. Forward workspaces cannot populate a view on demand, so a view added
with `BACKFILL skip` would start empty at its deploy.

## Access

- `Cloudflare.Access.Application` "Maple internal dashboard" (self-hosted, `internal.maple.dev`,
  all paths, 24h sessions), declared in `src/resources/access.ts`. The Worker also enrolls itself,
  so its preview URLs are gated, and it has no workers.dev URL.
- One inline policy: allow emails ending in `@maple.dev`.
- Login is the one-time PIN identity provider, declared by the deploy and set as the only allowed
  IdP. Cloudflare allows one per account; alchemy adopts an existing one by type. It is retained on
  removal: it is the account's shared OTP login, so removing this app never deletes it.
- The Worker verifies `Cf-Access-Jwt-Assertion` on every request (`src/access/`): RS256 against
  the team's certs, the application's AUD tag, the team issuer, expiry with 60s skew, and a
  `@maple.dev` email. Anything else gets a plain 403. There is no bypass on any stage, and
  `bun dev` does not run this app. Missing Access settings in the env refuse every request.
- The certs are cached for 10 minutes; concurrent misses share one fetch (5 s timeout), a key
  that fails to import is skipped, and if a refetch fails the cached keys keep working for up to
  an hour before requests fail closed.
- The Worker's env carries the AUD (`MAPLE_ACCESS_AUD`, from the Application resource) and the
  team domain (`MAPLE_ACCESS_TEAM_DOMAIN`, deploy config, e.g. `<team>.cloudflareaccess.com`).
  The Zero Trust organization itself is not declared: alchemy would push its full settings.
