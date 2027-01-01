# Warehouse rollups and materialized views

We have 59 materialized views across 52 datasources. They accreted one product feature at a
time, and for a long time nobody could answer "should this be an MV?" without re-deriving it
from scratch. This is that answer.

Definitions live in `packages/domain/src/tinybird/materializations.ts` (MVs) and
`datasources.ts` (targets). Everything else is generated from those two files: the ClickHouse
DDL snapshot, `local-schema.sql` for the embedded chDB engine, and the Rust insert mappings.

---

## The tier ladder

| Tier         | Grain                      | TTL  | Answers                                                                                            |
| ------------ | -------------------------- | ---- | -------------------------------------------------------------------------------------------------- |
| **raw**      | one row per span/log/point | 30d  | "show me this exact trace / these log lines", or anything needing attributes, span names, or an id |
| **minutely** | pre-aggregated per minute  | 90d  | sub-hour timeseries and alert evaluation, where a per-span scan is the only alternative            |
| **hourly**   | pre-aggregated per hour    | 365d | dashboards and trends over days-to-a-year                                                          |

**A query must read the coarsest tier that can answer it.** The routing guards
(`canUseAnnualServiceOverview`, `canUseTracesAggregatesMv`, `canUseServiceOverviewMv`,
`canUseLogsAggregatesHourly`, `canUseTraceFacetsRollup`) exist to enforce that, and each one names the tier it unlocks.

Rollup routes union a **raw edge** with a **rollup interior**: the rollup answers whole
buckets, and the raw table covers the partial buckets at each end of the window. Getting the
edge grain wrong double-counts every span in the first and last partial bucket, and the SQL
still looks reasonable. See the comment on `edgeGrain` in
`packages/query-engine/src/ch/queries/traces.ts`.

The raw tables (`RETENTION_SIGNAL_DATASOURCES` in `packages/domain/src/retention.ts`) carry a
`RetentionDays` column: the days the row is stored for. The ingest gateway stamps it from the
source's retention policy; a row written without it takes the signal's default. On the managed
warehouse each raw table is partitioned `(RetentionDays, toDate(<time column>))` with
`TTL toDate(<time column>) + toIntervalDay(RetentionDays)` and `ttl_only_drop_parts = 1`, so every
partition holds one period and expires whole. The 30d in the table above is the default.

The row-level projections of `traces` (`trace_index`, `trace_list_mv`, `service_map_spans`,
`service_map_children`, `service_overview_spans`, `span_links`, `ai_trace_index`,
`ai_crawler_requests`, `scanner_requests`) copy the span's `RetentionDays` and share its TTL rule,
so a trace and its index are due to expire on the same day. ClickHouse removes expired parts in the background, table
by table, so one can still be readable for a while after the other is gone. Rollups keep their
fixed periods, except `trace_facets_hourly`: it keeps one row per `RetentionDays` (in its sorting
key) and expires each at `least(RetentionDays, 30)` days, the same day as the `trace_list_mv` row it
counts. Removal is asynchronous here too, so until a merge drops the facet row the traces sidebar
can still count a span the list no longer shows; hours past 30 days read `trace_list_mv`. `product_events`
expires at the source's `events` period: direct rows carry the gateway's stamp, and the two views
copy `EventsRetentionDays` from the `session_events` or `traces` row, which the gateway stamps
with the source's events period (`events_retention_days`), never that row's own `RetentionDays`.

### Follow-up: end the RetentionDays rollout

The deploy that partitions the raw tables by `RetentionDays` carries one-shot config, all keyed off
`RETENTION_ROLLOUT_PENDING` in `packages/domain/src/tinybird/retention-rollout.ts`:

- `SELECT *` forward queries on every datasource fed from a raw table,
- `SELECT *, toUInt16(30) AS RetentionDays` on the span projections and `trace_facets_hourly`, and
  `SELECT *, toUInt16(365) AS RetentionDays` on `product_events`,
- no `deploymentMethod: "alter"` on `service_overview_spans_mv`, `ai_trace_index_mv` and
  `scanner_requests_mv`.

Once that deploy is live in every workspace, set the flag to `false` in the next PR and run
`bun run tinybird:manifest`. Left on, the next deploy that copies one of these tables resets
every stamped row to the default period. `retention-rollout.test.ts` holds the config to the flag.

Self-managed ClickHouse and Maple Local keep one period per table: their inserts never write the
column (`SELF_MANAGED_INSERT_OMITTED_COLUMNS`), so the DDL emitter turns the row-level layout back
into a daily partition and a fixed TTL at the column default.

---

## When a materialized view is justified

Three shapes, all already in the codebase. If a proposed MV is not one of these, it is a copy
of a table we already have.

1. **Locator index for point lookup.** `trace_index` holds one row per (trace, service,
   5-minute bucket), the `traces` sort-key prefixes a trace occupies. A trace-id read matches
   that prefix against the index and seeks a few granules of `traces` itself. It replaced
   `trace_detail_spans`, a full TraceId-sorted copy of `traces` (see "Trace storage layout").
   Never re-sort a whole table into a second copy: index the key you need instead.
2. **Pre-aggregation for scans.** `*_aggregates_hourly`, `service_overview_*`,
   `service_operations_*`. Trades write amplification for orders-of-magnitude less read.
3. **Filtered projection.** `error_events` keeps only `StatusCode = 'Error'` and unwraps the
   exception event. When both the event and the status message are absent, it falls back to the
   `exception.*` / `error.*` span attributes. Error queries never touch the Map columns of the
   full traces table.

Storage is not free: every MV on `traces` is paid for on every span. Until 2026-10 the
TraceId-sorted copy alone (159 GiB) was larger than `traces` (156 GiB).

---

## Trace storage layout

`traces` is sorted `(OrgId, ServiceName, toStartOfFiveMinutes(Timestamp), TraceId)` and
`trace_index` locates traces in it. Read a trace's spans with `inTraces(...)`
(`packages/query-engine/src/ch/tables.ts`), which compiles to
`(ServiceName, toStartOfFiveMinutes(Timestamp), TraceId) IN (SELECT ... FROM trace_index ...)`.
The bucket expression is `TRACE_BUCKET_EXPR` in `datasources.ts`; the key and the index must
change together.

Chosen 2026-10-19 by benchmarking 6 hours of real spans (4.34M, internal org) on ClickHouse
25.8 against the prod query mix from `system.query_log` (alert raw SQL is most of the
`traces` reads, then the service-map join, UI reads, and trace-id reads):

| layout                             | B/span (traces + locator) |
| :--------------------------------- | ------------------------: |
| old key + `trace_detail_spans`     |                      98.0 |
| `(svc, 5m, trace)` + `trace_index` |                      43.8 |

- 5-minute alert windows read +18% (15-minute buckets: +84%, 1-minute buckets doubled
  single-trace reads); 60-minute alerts -27%, org-wide alerts -14%, the service-map join -34%.
- `SpanName` left the key; `idx_span_name` (bloom, 0.02 B/span) halves rare-name reads.
  Span-name search still reads more than before (two-stage search 16 -> 24 MiB on the sample).
- The real query builders, old vs new SQL on the same data, return identical rows. Trace list
  54 -> 15 MiB, a 700-span hierarchy 8.0 -> 3.0 MiB, small traces 1.6 -> 2.6 MiB.
- A tuple `IN` beats per-column `IN`s (2.7x less read for 100 traces; the column sets
  cross-multiply) and plain `TraceId IN` without the index (2.4x). ClickHouse also turns the
  index set into a `Timestamp` MinMax condition, so a lookup skips the other daily partitions.

BYO ClickHouse clusters created before migration 0043 keep the old sort key: a key cannot be
altered in place, and results are identical either way, only slower. Local stores re-sort at
local schema v34.

### Span count and the root marker

Each `trace_index` row also carries `SpanCount` (spans of that trace, service and bucket),
`HasRoot` (1 when one of them is the root span) and `AllSpansCounted` (1 when every span of the
row was counted). They ride the existing grain, so they cost three small columns and no extra view. Summed and maxed per trace they answer two things the roots-only
`trace_list_mv` cannot: how many spans a trace has before its spans are read, and whether its root
was ever stored.

`traceListQuery` reads them only when asked (`traceListReadsIndex`): `root: "missing"` or `"any"`,
a span count bound, or the `spanCount` sort. The default list still pages root spans in time order.

- **The index-paged list costs more.** The index is sorted by trace id, not time, so the page groups
  every index row of the padded window, pruned only by day partition. It is opt-in for that reason,
  and it and the `root` facet refuse a window longer than 24 hours with a validation error
  (`MAX_TRACE_INDEX_RANGE_SECONDS`), before anything is sent: a longer one would spend the whole
  list budget and then fail. If it becomes a default view, give it a time-sorted source first.
- **A rootless trace has no root span to filter on.** With `root: "missing"` or `"any"` only service
  filters apply, to any span of the trace; `traceListRootOnlyFilters` names the rest and the
  runtime refuses them. With `root: "stored"` every filter applies, through the root spans.
- **`AllSpansCounted = 0` on any row of a trace means unknown.** A row written before the columns
  existed reads 0 in all three. The index is an aggregating table, so such a row and a newer row
  with the same key (the bucket being written at the deploy) merge into one: its `SpanCount` is an
  undercount and its `HasRoot` can be 0 for a rooted trace. `AllSpansCounted` is a `min`, so the
  merged row still reads 0. Readers therefore test `min(AllSpansCounted)` over the trace's rows,
  never `SpanCount > 0`: such a trace is skipped whenever the page depends on its count or its
  root, and the `root` facet (`traceRootFacetQuery`) counts it as `unknown`. Managed and BYO stores
  do not backfill (it would mean truncating the locator every trace-id read seeks through), so the
  gap closes as old spans age out. Local stores rebuild the index at schema v74.
- **A namespace-limited role cannot run it.** The index carries no namespace and is read
  unfiltered, so a read that answers from it is refused for such a role (`docs/custom-roles.md`).
  The default list is not affected.
- **A read sees the index rows of its padded window only** (the window, one hour each side), and
  places a trace by the first span it sees. Two windows that both see all of a trace agree, and
  count it in one of them. A trace whose spans are further apart than the pad is seen in parts:
  with a root six hours ago and the next span three hours later (a delayed queue consumer, a
  sleeping workflow), the early window counts it as `stored`, and the late window sees only the
  later spans, counts it again as `missing`, and `root: "missing"` lists it there.
- **A trace still arriving reads `missing` until its root is stored.** A root span is exported when
  it ends, after its children, so any window that reaches the present shows a nonzero `missing`
  count that drops as roots land. `missing` means "no root stored yet", not "the root was lost".

### GenAI on the trace list

The trace list shows a trace's model, tokens and cost without a column on `trace_index` or
`trace_list_mv`. After a grouped page is read, `traceGenAiMeasuresQuery` reads `ai_trace_index`
for that page's trace ids, bounded by the page's own extent padded an hour each side. The index
holds GenAI spans only and is sorted `(OrgId, Timestamp, TraceId)`, so an org with no GenAI spans
reads no granule and one with them reads the page's window of a narrow table. Usage is netted the
way the session list nets it (`ai-span-columns.ts`), so a trace costs the same in both lists. The
read is best effort: a role that may not read the index, or a failed read, lists the traces as
before.

`ai_trace_index` also carries `Provider` and `Operation` since migration 0086, added in place:
`ai_trace_index_mv` deploys with `deploymentMethod: "alter"`, so the managed warehouse adds the
columns at promotion and does not replay `traces` (as 0026, 0031 and 0032 did). Rows from before
read `''` and match no provider or operation filter.

### The linked-from locator

`span_links` holds one row per span link, sorted `(OrgId, LinkedTraceId, LinkedSpanId, Timestamp)`.
Its consumer is `spanLinkedFromQuery` (`linkedFrom` in the observability reads): which spans link
**to** a trace, the reverse of the `Links*` arrays a span detail read returns. Without it that
question scans every span's link arrays.

It is the locator shape, not a copy: only spans that carry links fan out (about one span in a
thousand on the internal org, 2026-12), and only into the columns a result row shows. The fan-out
is bounded by `SPAN_LINKS_MAX_PER_SPAN` (128, the SDKs' default link limit), and a link with an
empty trace id writes no row. It deploys with `BACKFILL skip` and no replay is planned: links
recorded before the deploy are missing from the lookup until their spans age out.

### The service-map span tables

`service_map_spans` and `service_map_children` (the two sides of the service-to-service
join) are sorted `(OrgId, toStartOfFiveMinutes(Timestamp), TraceId, SpanId|ParentSpanId)`,
the same bucket as `traces`. They used to lead with `TraceId`, so a time filter pruned
only whole days: the rollup's one-hour join read the org's entire day, and the live
branch of `serviceDependencies` read 9.4 GB for about an hour of spans on the heaviest
org (a 504 on the map, 2026-10-25). The trace list's services lookup, which needed the
TraceId-first key, now seeks through `trace_index` (`inServiceMapSpans`).

Measured 2026-10-25 on a 1/8 TraceId sample of 42 hours of prod (73M spans, every org)
on ClickHouse 25.8, heaviest org, same rows on both keys:

| query                                | read before |   after |
| :----------------------------------- | ----------: | ------: |
| rollup, one hour of a closed day     |    2905 MiB | 152 MiB |
| `serviceDependencies`, 12h           |    1985 MiB | 149 MiB |
| `serviceDependencies`, 24h over days |    4426 MiB | 160 MiB |
| setup-audit orphan join, 1h          |    1920 MiB | 292 MiB |
| trace-list services, 50 traces       |      38 MiB |  12 MiB |

Storage is unchanged (31.6 vs 31.5 B/row). A 1-hour bucket instead of 5 minutes read more
on every query. The services lookup now covers the page ±1h (it was ±1 day), the same
padding as every other trace-id read.

The Tinybird re-key copies only the last 2 days. For 28 days after that deploy,
trace-list rows older than that show only their own service, and a window starting
earlier misses its leading partial hour of live-joined edges. Existing BYO clusters keep
the old key, as with `traces`; local stores re-sort at v40. Suite:
`apps/api/scripts/bench-suites/service-map-spans-key.ts`.

---

### Fidelity columns on `traces` and `logs`

Migration 0085 adds seven columns to the two raw tables. None is in a sorting key, an index or a
materialized view, and none is backfilled.

| Column                                                              | Table    | Meaning                                                                                    |
| ------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------ |
| `Flags`                                                             | `traces` | OTLP span flags: W3C trace flags in the low byte, bits 8 and 9 say if the parent is remote |
| `DroppedAttributesCount`, `DroppedEventsCount`, `DroppedLinksCount` | `traces` | What the SDK left off the span at its limits                                               |
| `DroppedAttributesCount`                                            | `logs`   | What the SDK left off the record                                                           |
| `ObservedTimestamp`                                                 | `logs`   | When the collection pipeline first saw the record                                          |
| `EventName`                                                         | `logs`   | The record's OTel event name, '' on an ordinary log                                        |

- **NULL means unknown, 0 means none.** The numbers and the observed time are `Nullable`. A part
  written before the column holds no file for it and reads NULL, at no storage cost; a default of
  0 would say "nothing was dropped" about a span nobody counted. The gateway writes 0 for a span
  or record that dropped nothing. Aggregates skip NULL, so `countIf(DroppedEventsCount > 0)` is
  right over a window that spans the deploy.
- **`Timestamp` is when the event happened; `ObservedTimestamp` is when it was first seen.** The
  gateway stores the sender's observed time, or its own receive time where the sender gave none
  (the gateway is then the first to observe the record). A record with no time of its own is stored
  at `ObservedTimestamp`, so it no longer lands in 1970 and falls to the TTL. `Timestamp =
  ObservedTimestamp` therefore means either "no event time was sent" or "the source stamped both
  alike": the row does not say which.
- **`EventName` is computed, not sent.** It is `DEFAULT LogAttributes['event.name']`, and the
  gateway already writes the OTLP `EventName` field to that attribute (an `event.name` attribute the
  emitter set itself wins). ClickHouse evaluates the default on every insert that leaves the column
  out, which is every writer, and at read time for parts from before the column. The column and
  the attribute can never disagree, so a reader may use either: `logEventNameSource` picks the
  column where the capability probe saw it and the attribute elsewhere.
- **The hosted gateway does not write the six stored columns to a self-managed ClickHouse.** Its
  insert names its columns, so a cluster below migration 85 would fail every batch. The migration
  is therefore outside the ingest gate (`requiredForIngest: false`) and the columns are listed in
  `GATEWAY_SELF_MANAGED_OMITTED_COLUMNS`: on such a cluster they read NULL after the migration too,
  and `EventName` still works. Writing them needs the ingest gate moved to 85, which un-readies
  every cluster that has not applied it. Maple Local migrates its store before it ingests, so it
  writes them all.
- **A warehouse without the columns still answers.** `spanDetailQuery` and `getLogByKeyQuery`
  select them only with `fidelity: true`. The callers that opt in (`Observability.spanDetail`, the
  API's `spanDetail` and `getLog`) catch the schema drift that names one
  (`isMissingSpanFidelityColumns`, `isMissingLogFidelityColumns`), log a warning, annotate
  `query.rollup.fallback` and read again without them.

## Rules

Each rule is here because its absence cost something measurable, found during the 2026-08
sweep.

### Every MV names its consuming query

No consumer, no MV. `error_spans` was materialized from every error span for the lifetime of
the product and **never read once**. No query in the DSL ever called `from(ErrorSpans)`.
It was also described to LLM agents in
`packages/backend-core/src/services/warehouse/warehouse-catalog.ts` as "use this instead of
`traces WHERE StatusCode = 'Error'`", so `run_sql` agents were actively steered onto it.

### Any MV that fans out over unbounded values must carry a cardinality bound

`ARRAY JOIN` over an attribute map turns every distinct value into its own row. With
`AttributeValue != ''` as its only filter, `attribute_values_hourly` reached **1.59 billion
rows / 12.3 GB** to serve an autocomplete dropdown read a couple hundred times a week.

Bound it by measuring what is actually in the table. The intuitive rules (a length cap and a
denylist of id-ish key names) would have missed the top two keys, `idle_ns` and `busy_ns`:
short _numeric measurements_ that together were ~70% of the rows. See
`attributeValueCardinalityBound` in `materializations.ts` for the resulting rules and why.

### Keep the write filter and the read guard in sync, and test that they agree

`span_metrics_calls_hourly` sat at **0 rows for its entire existence**. The MV filtered
`MetricName IN ('span.metrics.calls', 'calls')`; the collector emits the counter namespaced
by its pipeline, as `traces.span.metrics.calls`. Both the write filter and the read fast-path
missed it, so they agreed with each other and disagreed with reality. Every read fell back
to a raw scan measured at ~7s p95.

A rollup whose target is empty is indistinguishable from a rollup nobody queries. Neither the
schema lint nor the SQL catalog can catch this; only looking at row counts can.

### A two-tier read takes its boundary from `rollup-splice`, never by hand

The raw edge and the rollup interior have to tile the window exactly once. Written by hand
that is two inequalities which must stay each other's exact complement, and when they drift
nothing errors. The counts come out wrong on a chart that looks fine.

`packages/query-engine/src/ch/queries/rollup-splice.ts` owns that boundary:
`utcInteriorConditions(bucketColumn, grain)` for the rollup branch, `edgeCondition(tsColumn,
grain)` for the raw branch, defined as its complement. Traces, logs, services,
service-operations, the service map, the AWS infra metrics and the infra pages use them.

The service-map family used to hand-roll it, and drifted. `serviceDependencies`
hand-rolled the boundary correctly. `serviceDbEdges`, `serviceExternalEdges` and the
db-query-shape drill-down hand-rolled the same boundary with the interior floored to
`toStartOfHour(startTime)` while their raw branch covered only the trailing hour. Every
window whose start was not hour-aligned counted the whole leading hour, including spans
outside the window. The web app snaps a 12h range to a 5-minute grid, so the start was
essentially never aligned. The DB nodes on the service map read high against the service
edges drawn beside them, permanently, and the boundary-exact e2e reproduces it as a _phantom
database node_ built entirely from rows before the window began.

Two things made it survive: nothing forced the shared helper, and those queries had no
fixture in the SQL catalog at all, so neither the DESCRIBE sweep nor any structural gate ever
looked at them.

Both are closed now. `unsplicedTwoTierQueries` in `packages/query-engine/src/benchmark/catalog.ts` fails any query naming both
a rollup table and a raw table whose boundary is not a computed `firstFullBucket`, and
`packages/backend-core/src/services/warehouse/service-map-parity.clickhouse.e2e.test.ts` compares the spliced result against a flat scan
with spans seeded exactly on each seam. **There is no allowlist on that gate.** A single-tier
query never trips it, and a deliberately-approximate one (`serviceHealthSnapshot` floors to
the hour on purpose) reads only its rollup and never trips it either. If a new query seems to
need an exemption, the gate has found a bug.

### A routing guard must be tested on the tier it selects, not on a table name

`canUseAnnualServiceOverview` required `allMetrics === true`. Alert evaluation
(`computeAlertBuckets`) never sets it, so every alert fell through to a flat scan of the
325M-row per-span `service_overview_spans` (**165k scans per 3 days**) while the 2.2M-row
minutely rollup built for exactly that shape sat unreachable.

`benchmark/catalog.test.ts` already asserts every routing predicate is exercised both ways, and it
passed throughout. The gap was that the test guarding this route asserted
`sql.toContain("FROM service_overview_spans")`, and the tiered union reads that table too,
as its raw edge. The assertion could not tell the two routes apart. **Assert the tier that
distinguishes the branch** (`FROM service_overview_minutely`), and include a fixture shaped
like a real alert rule as well as a dashboard query.

---

## Before adding or changing an MV

1. Name the query that will read it, and the tier it belongs to.
2. If it fans out over values, decide the cardinality bound first.
3. Add a routing fixture that pins the **tier**, both ways.
4. `bun run clickhouse:schema` and `bun run tinybird:manifest` to regenerate.
5. Write the numbered migration in `packages/domain/src/clickhouse/migrations/`.
   **`DROP VIEW` before `DROP TABLE`, always**. The inverse leaves an MV pointing at a
   missing target and wedges ingest with `Code: 60 UNKNOWN_TABLE`.
   A view whose columns stay the same needs no drop: `ALTER TABLE <view> MODIFY QUERY` swaps it in
   place, so rows inserted meanwhile are not missed. Migration 0087 is the example.
6. Set `requiredForIngest: false` unless the Rust gateway writes the table directly.
   Bumping `clickHouseSchemaVersion` un-readies ingest routing for every BYO-ClickHouse org.
7. `bun run local-schema:bump <slug>` to bump `LOCAL_SCHEMA_VERSION`, retain the snapshot,
   append the history identity, and scaffold the local-store migration edge from the previous
   one. It writes every mechanical edit, including the pinned literals in the bun test and the
   native probe, and leaves the edge's `apply` for you. Write the DDL there, including explicit
   drops, because `assertPhysicalSchema` fails on leftover objects too.
8. A one-shot `forwardQuery` (a re-key copy, a defaulted new column) is removed in the
   PR right after its deploy goes live. Left in, the next rebuild of that table runs it
   again.

A view's query is analysed on every insert into its source, whether or not a row matches, and most
inserts are small. Aliases that build on each other in one `WITH` block are expanded wherever they
are used, so the cost grows with the depth: the three error views took 1,605 ms of CPU for a
one-row insert, and 568 ms with the same expressions in nested subqueries. Use `steppedSelectSql`
(`packages/domain/src/tinybird/stepped-select.ts`) for a view like that. Then plan it once: a second
view that needs the same derived values reads the first one's target, as the error views read
`error_events`, not the raw table.

Moving a deployed view to another source needs a new view name (Tinybird refuses a new trigger on an
existing pipe) and `forwardQuery: "SELECT *"` on its target, or the deploy replays the source over
the stored history. A column the new source needs goes in an earlier deploy: Tinybird refuses
`alter` in a deploy that also copies tables fed by the same chain. Migrations 0091 and 0092 are
the example.

Steps 5 and 6 are expensive, so **batch removals into one migration** instead of shipping
them one at a time. Migration `0019_mv_sweep` is the worked example.

### The infra pages' rollup

`infra_metrics_hourly` keeps the host, Kubernetes and container metrics in `INFRA_ROLLUP_METRICS`
(`packages/domain/src/infra-rollup.ts`), with `ResourceAttributes` and `Attributes` cut to the keys the
pages read. The list and detail queries read it through `infraPartials`
(`packages/query-engine/src/ch/queries/infra-partials.ts`): each query names the keys it reads, and
reading any other key is a type error, not an empty hour. Raw points sort by series and then time, so
each raw edge costs its whole day partition: a 7-day hosts list reads about 16M rows (1.7s) instead
of 133M (19s). The chDB suite `apps/cli/test/infra-metrics-hourly.test.ts`
compares every routed read with its raw twin.

### The Google Cloud rollup

`gcp_metrics_hourly` keeps the poller's `gcp.*` points per series and hour, with `ResourceAttributes`
cut to the keys that identify a workload. The /infra/gcp lists, charts and sparklines take whole hours
from it and the partial hours at either end from raw points; a cluster without it (migration 0090)
reads raw points only. A chart can use it only with whole-hour buckets, so the web app rounds buckets
of an hour or more (`gcpRollupBucketSeconds`). PostgreSQL's connections have one point per database
and minute, and their mean counts a minute once: `DatabaseMinutes` keeps the distinct minutes.
Query Insights per statement stays raw. `apps/cli/test/gcp-metrics-hourly.test.ts` compares the tiers.

### The span-metrics calls rollup

`span_calls_hourly` keeps the span-metrics connector's calls counter per series, counter start and hour:
first, last and highest value, or the total for delta points. `metricsTimeseriesRateQuery` reads it for
whole-hour buckets by service and span kind; any other label, resource attribute or environment reads raw
points, as does a cluster without it (migration 0093). An hour's increase is the last value minus the
first, plus the step from the previous hour's last; a later counter start means a restart, so it counts
from zero. The hours the window cuts are folded from raw points into the same columns, so one window
function runs over both. The view and that fold share `SPAN_CALLS_KEY_SQL`
(`packages/domain/src/span-calls.ts`). One case is approximate: a counter that drops without a new start
time and climbs past its old peak within the same hour. `apps/cli/test/span-calls-hourly.test.ts` compares the tiers.

The migration fills a staging table and renames it, so a read never meets a half-filled rollup: until then the
table is missing and charts read raw points. Delta points that arrive while the last chunk is read are missed on a
self-hosted cluster; a running total makes up for it at its next point.

It replaces `span_metrics_calls_hourly`, which kept the last value only and so lost restarts, a new
series' first hour and delta points. Nothing reads that table now; drop it in a later migration.

### The Users analytics table

`user_active_days` holds the UTC days each end user was active on: one row per user, month, service
and origin, where bit `n` of `Days` is day `n + 1` of `Month`. Its two views fold
`user_activity_daily` (spans and logs, origin `telemetry`) and `product_events` (origin `events`) into
it with `groupBitOr`, so a day written twice is the same day and a backfill chunk can split a month.
Every read of the Users page's Overview tab (`ch/queries/user-analytics.ts`) goes through it.

Lifecycle and retention look a year back to tell a user's first day. Read from the sources that is
every `user_activity_daily` row and every product event of the year, grouped by user and day.
Measured 2026-12-05 on ClickHouse 26.2, two threads, a seeded org of 300k users, 100M product events
and 35M daily rows, same results from both:

| read             | before: rows, memory, time | after: rows, memory, time |
| :--------------- | -------------------------: | ------------------------: |
| lifecycle, weeks |       137M, 5.5 GiB, 7.5 s |      18M, 0.14 GiB, 1.3 s |
| retention, weeks |       137M, 5.5 GiB, 7.1 s |      18M, 0.14 GiB, 1.3 s |
| active users     |        58M, 3.2 GiB, 9.1 s |     8.5M, 0.21 GiB, 1.1 s |

An org of 25k users reads in about 0.1 s. What is left scales with rows, and one production org
sends 42 million users in five weeks, which no read can fold whole. So `Bucket`
(`cityHash64(UserId) % 1024`) sits in the sorting key before the user: `usersActiveRowsQuery` counts
the rows of bucket 0 (13 ms), and past 2 million rows a read takes `Bucket < k`, a share of the users
with all of their days, and scales its counts by `1024 / k`. Every panel sizes the same year, so they
count the same users. Measured on that org in production (60M stored rows): a 32nd of its users reads
in 0.4 to 0.9 s per panel and a 16th in 0.7 to 1.6 s, with daily actives 0.05% apart between the two.
The response's `sampleRate` says a share was read, and the page shows it.
Suite: `apps/api/scripts/bench-suites/users-analytics.ts`; the chDB suite
`apps/cli/test/user-analytics.test.ts` checks every read against a plain reading of the same rows.

### The metric catalog, the key rollups and `metric_resources`

Migration 0084 feeds three metric reads from rollups. All of them are pre-aggregations (shape 2),
and each read falls back for the hours a rollup does not hold.

- **`metric_catalog.Temporalities`** is a `groupBitOr` mask of the aggregation temporalities a
  metric reported with in an hour: 1 delta, 2 cumulative, 3 for a metric that switched. It is a
  column and not a key, so the catalog keeps its row count. Hours written before the column hold 0.
  `listMetricsWithTemporalityQuery` returns the mask and whether a row in range names none;
  `Observability.metricTemporality` reads the metric's raw points when one does, from the first to
  the last hour that names none and not over the whole window. Consumer: the metric page and
  `list_metrics`.
- **`attribute_keys_hourly` and `attribute_values_hourly`** gain views from the gauge, histogram and
  exponential histogram tables in scope `metric` (they were fed from `metrics_sum` only), and two
  resource scopes beside the trace-fed `resource`: `log_resource` from `logs`, and `metric_resource`.
  The scope is the signal, so the tables keep their shape and the trace rows stay valid. The values
  views carry `attributeValueCardinalityBound` like the others, and the two new resource scopes
  also leave out `PER_INSTANCE_RESOURCE_KEYS` (`attribute-scopes.ts`): an infra agent reports a
  resource per pod and container, so the values of `k8s.pod.name`, `k8s.pod.uid`, `k8s.pod.ip`,
  `process.pid` and the like would add a row per pod and hour. Those keys stay in the keys rollup;
  they only suggest no values. The trace-fed `resource` scope predates the rule and is unchanged.
  `resourceAttributeKeysQuery` and `resourceAttributeValuesQuery` take the signal; a window with
  no row in the signal's own scope reads the trace-fed one, as every signal did before. Consumer:
  label and resource autocomplete, `explore_attributes`, the PromQL label endpoints.

    The fallback switches on "no row of its own in the window", which has two visible edges. A sparse
    log sender sees trace resource keys in a window with no logs, and its own log resource keys once
    one log arrives in the window. And for 90 days after the deploy, a window that straddles it lists
    own-scope keys from the hours after the deploy only: the hours before hold trace resources, and
    they are not read once the own scope has a row.

- **`metric_resources`** holds one row per resource that reported metrics and 5-minute bucket: its
  service, the `job` and `instance` datapoint attributes, the resource map, and the first and last
  report. The synthesized PromQL `target_info` reads it where it scanned every metric table
  (`targetInfoScanQuery` in `ch/queries/promql.ts`). Five minutes is Prometheus' lookback, so a
  sample at the first and last report of each bucket keeps the series present at exactly the
  instants a sample per datapoint did. That holds for the instant selector only: a range selector
  shorter than five minutes (`last_over_time(target_info[1m])`) can fall between a bucket's first
  and last report and find no sample, where a sample per datapoint gave it one. The sorting key
  leads with `toStartOfHour(Bucket)` so a resource's twelve buckets of an hour sit together and its
  map compresses; the primary key stops at `ServiceName`, so the resource map stays out of the
  index. `metric_resource` keys and values are folded from this table, not from the raw tables, so
  they cost nothing per datapoint. A role limited to namespaces reads it filtered on
  `ResourceAttributes['service.namespace']`, like the raw metric tables (`SCOPED_DATASOURCES`).

`metric_resources` is created empty (`SKIP_BACKFILL`): a deploy that replayed 90 days of every metric
table would be the scan the rollup exists to avoid. Its views stamp `FirstInsertedAt` with the insert
time, and the read takes the rollup from the bucket after the org's first row and the raw points
before it (`resourceCoverageStart`). Insert time and not the bucket, because a late point with an
old timestamp would otherwise claim buckets the table only partly holds. The raw branch runs the
views' own aggregation, so both tiers return the same samples; `withoutRollup` on the selector plan
is the raw read alone, for a cluster that has not applied the migration. Once coverage starts before
the range the raw branch has nothing to read, and a constant condition says so: its two `TimeUnix`
bounds contradict then, which a part's min and max cannot show, so without it a range near the end
of a UTC day read that day's part of all four tables to return nothing.

The four `metric_resources_*_mv` views deploy with `deploymentMethod: "alter"`, so an edit changes
them in place. Without it a changed view is rebuilt, which replays every raw metric table;
`metric-resources-views.test.ts` fails if one of them loses the setting. Their first deploy
(2026-12-17) went without it, since the managed warehouse refuses it on a view that does not exist
yet. `span_links_mv` is set the same way, for the same reason over `traces`. The chDB suites
`apps/cli/test/promql-source.test.ts` and `apps/cli/test/metric-catalog-rollups.test.ts` pin each
tier with rows only it holds, and compare the two reads.

### Backfilling a rollup deployed with `BACKFILL skip`

Managed Tinybird deploys some rollups without replaying raw history (`SKIP_BACKFILL` in
`packages/domain/src/tinybird/project-manifest.ts`), so their history stays empty until a
staged backfill. `scripts/backfill-hourly-rollup.ts --rollup <table>` runs it for
`user_activity_hourly` (migration 0056).

**The prod workspaces refuse it.** Forward workspaces answer the population endpoint with
"Forward workspaces do not support populating materialized views on-demand" (seen
2026-11-15), so the script only works on a classic workspace. On prod, let the deploy
backfill instead: leave the datasource out of `SKIP_BACKFILL`. `aws_metrics_hourly` shipped
that way, its 90 days of `aws.*` points replayed by its first deploy.

```bash
# Dry run: the day chunks, and which already hold rows
infisical run --env=prod -- bun scripts/backfill-hourly-rollup.ts --rollup user_activity_hourly --until 2026-11-06T10:00:00Z
# Populate, a day at a time, oldest first
infisical run --env=prod -- bun scripts/backfill-hourly-rollup.ts --rollup user_activity_hourly --until 2026-11-06T10:00:00Z --execute
```

- `--until` is when the views went live (the deploy). The views wrote everything after it, so a
  later `--until` double counts.
- `--from` defaults to the source's retention before `--until` (30 days for traces and logs, 90
  for metrics); `--pause-seconds` (default 60) spaces the days out. Run it off-peak and watch
  workspace CPU between days.
- The hour `--until` falls in and the one before it are deleted and repopulated whole, last:
  points stamped there but ingested after the deploy already reached the views, so a populate
  cut at `--until` would count them twice. `--execute` waits until those hours have been over
  for 30 minutes, and refuses once they are older than the source's retention.
- A day whose whole hours already hold rows is skipped, so a stopped run resumes. A day that
  failed between its two views is skipped too: delete that day's rows and re-run.
- Run once per workspace (Infisical `prod` for US, `prod-eu` for EU) after `bun run tinybird:deploy`
  has promoted the views there; `--until` is when that deploy went live.
- Try it on a Tinybird branch first: it calls the materialized node population endpoint
  (`/v0/pipes/<pipe>/nodes/<node>/population`) with a `populate_condition` per day, and the
  datasource delete endpoint for the boundary hour.

---

## Known-unresolved

Recorded so the next sweep does not re-derive them.

- **`alertRawQuery`: 173,000 s/week**, the single largest consumer of warehouse time. It is
  user-authored SQL against raw tables, so no MV can see it and no routing guard applies.
  Needs its own design: a rollup users can target, or per-rule result caching.
- **`service_map_spans` + `service_map_children`**: 58 GiB of intermediate producing a
  small hourly rollup. Needed while the live branch joins raw spans; a per-org rollup
  watermark (`service-map-architecture.md`) would shrink that branch to the unsealed tail.
- **`metrics_exponential_histogram` is empty.** Not dead: ingest writes it
  (`apps/ingest/src/clickhouse_insert_mappings.rs`, table names in `telemetry.rs`). It is empty only because no SDK currently exports
  exponential histograms. Leave it and its two MVs alone.
- **Naming drift**: `trace_list_mv_mv`, and `serviceMapDbQuerySignaturesHourlyMv` producing
  `service_map_db_query_shapes_hourly_mv`. Cosmetic; renaming costs a full migration plus a
  local schema version, which is not worth it.
