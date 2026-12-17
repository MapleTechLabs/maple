# OTel Coverage Roadmap

Audit of 2026-12-09 against `main`. It replaces the 2026-11-11 list, which had gone stale: profiles
are ingested now, exemplars and both histogram distributions render on the metric page, and span
links do exist in live data.

Method: ten read-only agents each followed one slice (OTLP receiver, traces, metrics, logs, resource
and infra conventions, application conventions, profiles and correlation, Prometheus / Collector /
SDKs, agent access, dashboards / alerts / SLOs / ingest controls) through ingest, storage, query
engine, dashboard and MCP tools. The P0 rows were then re-read by hand and a few counts were taken
from live data. Every other row carries the auditing agent's reading of the code: the lane that
picks a row up confirms it first.

## How to read the tables

Class says what kind of gap it is:

- **Bug**: wrong numbers, silent data loss, or a spec MUST the gateway breaks.
- **Lossy**: the gateway accepts the field and then drops or flattens it.
- **Missing**: not implemented in any layer.
- **UX**: stored and queryable, the dashboard does not expose it well.
- **Agent**: the dashboard has it, the MCP tools do not.
- **Both**: stored, and neither the dashboard nor the tools expose it.

Priority: **P0** wrong or lost data, **P1** high value and mostly small, **P2** worth doing,
**P3** park until someone asks. Size: **S** under a day, **M** days, **L** a project.

Path shorthands: `ING` = `apps/ingest/src`, `ENC` = `ING/telemetry/encode.rs`, `TB` =
`packages/domain/src/tinybird`, `QE` = `packages/query-engine/src`, `CHQ` = `QE/ch/queries`, `WEB` =
`apps/web/src/pages`, `VIEWS` = `packages/views/src`, `MCP` = `apps/ai/src/mcp/tools`.

## Live data check (2026-12-09, one org, last 6 hours)

| Question                           | Result                                | Consequence                                      |
| ---------------------------------- | ------------------------------------- | ------------------------------------------------ |
| Spans with links                   | 6,102 of 6.88M                        | T1 is no longer blocked on data                  |
| Spans with events                  | 12,003                                | T2 matters                                       |
| Spans with `tracestate`            | 0                                     | T6 stays low                                     |
| Logs with `event.name`             | 722 of 768K                           | L6 has data                                      |
| Logs with no severity number       | 0                                     | L2 is about other senders                        |
| Logs with `exception.*` attributes | 0                                     | L7 is not felt here yet                          |
| Exponential histogram points       | 0                                     | exponential heatmap stays low                    |
| Delta, non-monotonic sums          | 70K points, all CloudWatch statistics | M4 is not triggered by them (sum is right there) |
| Points flagged NO_RECORDED_VALUE   | 0                                     | M2 is latent here                                |
| Profile rows (24 h)                | 0                                     | profiles work is unproven on real data           |

One org is not the customer base. Use these to order work, not to drop it.

## Decisions that still stand

- A span-kind filter and a three-way status filter in the traces **sidebar** were built and
  rejected. Kind and status as where-clause keys and tool parameters are a different thing (T13).

---

## P: OTLP receiver (`apps/ingest`)

| ID  | Gap                                                                                                                                                                                  | Class   | Pri | Size     | Where                                          |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------- | --- | -------- | ---------------------------------------------- |
| P1  | Partial success is never returned for traces, logs, metrics. Dropped summaries, sampled spans and rule drops answer 200 with no count. One bad item in a JSON batch fails the batch. | Bug     | P0  | M        | `ING/main.rs` success paths, `ING/grpc.rs:598` |
| P2  | Every 4xx/5xx body is Maple's JSON envelope, never a `google.rpc.Status` in the request's encoding. Exporters show only the HTTP code.                                               | Bug     | P1  | M        | `ING/admission.rs:659`                         |
| P3  | gRPC: the gateway's own 429s map to `RESOURCE_EXHAUSTED` with no `RetryInfo`, which exporters treat as permanent. Upstream throttling already maps to `UNAVAILABLE`.                 | Bug     | P0  | S        | `ING/grpc.rs:231,795`                          |
| P4  | A permanent encode failure answers a retryable 503, so a poison batch is resent and its written part is stored again.                                                                | Bug     | P0  | S        | `ING/main.rs:711`                              |
| P5  | Success replies have no body and no content type. JSON clients expect `{}`. Profiles already do it right.                                                                            | Bug     | P1  | S        | generalise `profiles_export_response`          |
| P6  | Exact paths only: `/v1/traces/` or a proxy prefix is a 404, which is not retried.                                                                                                    | UX      | P1  | S        | `build_http_app`                               |
| P7  | OTLP/JSON with snake_case root keys answers 200 and stores nothing.                                                                                                                  | UX      | P1  | S        | `ING/otlp_json.rs`                             |
| P8  | zstd is refused with a non-retryable 415. A Collector on `compression: zstd` loses everything.                                                                                       | Missing | P1  | M        | `ING/decompress.rs`                            |
| P9  | No OTLP/gRPC profiles service.                                                                                                                                                       | Missing | P2  | M        | `ING/grpc.rs`                                  |
| P10 | CORS does not expose `Retry-After`; multi-member gzip is rejected; a sender's own `org_id` resource attribute is stripped silently.                                                  | UX      | P2  | S        | `cors_layer`, `decompress.rs`, `main.rs:7580`  |
| P11 | Prometheus remote write 2.0 is refused. 1.0 drops native histograms, exemplars and stale markers with a 200.                                                                         | Missing | P2  | L        | `ING/prometheus_remote_write.rs`               |
| P12 | No Zipkin, Jaeger, Loki push, StatsD, syslog, Fluent, Datadog or OTel Arrow intake. Cheapest answer is published Collector recipes.                                                  | Missing | P3  | S (docs) | landing docs                                   |

## T: Traces

| ID  | Gap                                                                                                                                                                                     | Class   | Pri | Size                             | Where                                                                               |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | --- | -------------------------------- | ----------------------------------------------------------------------------------- |
| T1  | Span links are stored and shown nowhere. No "linked from" lookup. Only MCP Hub analytics reads them.                                                                                    | Both    | P1  | M, reverse lookup L              | `CHQ/errors.ts` span detail, `VIEWS/kit/traces/SpanPanel.ts`, `MCP/inspect-span.ts` |
| T2  | Span events are invisible to agents: `inspect_span` and `inspect_trace` return none.                                                                                                    | Agent   | P1  | S                                | `QE/observability/span-detail.ts`                                                   |
| T3  | Only the first exception event of a span feeds errors, and events on non-Error spans are ignored.                                                                                       | Lossy   | P2  | M                                | `TB/materializations.ts:1117`                                                       |
| T4  | Span flags and `dropped_*_count` are never stored, so SDK truncation is invisible.                                                                                                      | Missing | P2  | M                                | `ENC` `TraceRow`, `TB/datasources.ts`, migration                                    |
| T5  | Scope name, version and attributes: stored, no filter, no display, no group-by.                                                                                                         | Both    | P1  | S                                | span detail, where clause, `inspect_span`                                           |
| T6  | `tracestate` is stored and only feeds the sampling weight; the `th:` match is not anchored to `ot=`.                                                                                    | Both    | P3  | S                                | `TB/datasources.ts:180`                                                             |
| T7  | No "sampled 1 in N" on a trace or in `inspect_trace`. Counts are weighted, percentiles and averages are not.                                                                            | Both    | P2  | S, weighted quantiles M          | `CHQ/traces.ts:132`                                                                 |
| T8  | The gateway sampler stamps the 1/ratio weight on spans it kept because they were errors or slow, which inflates error rate. Latent: `org_ingest_sampling_policies` has no writer today. | Bug     | P1  | S                                | `ENC:566-583`                                                                       |
| T9  | An ingest rule with `keepPercent` drops spans and stamps no weight, so throughput, error rate and SLO counts undercount.                                                                | Bug     | P0  | S-M                              | `ING/ingest_rules.rs:1501`                                                          |
| T10 | A trace with no stored root never appears in the default list or facets. For agents, orphans are promoted to roots unmarked.                                                            | Both    | P1  | M                                | `trace_list_mv`, `QE/observability/inspect-trace.ts`                                |
| T11 | Traces over 5,000 spans: the backend computes `truncated` and the handler drops it. No banner; agents read the cap as the span count.                                                   | Both    | P0  | S                                | `apps/api/src/routes/internal/query-engine.http.ts:444`                             |
| T12 | Long traces: a hinted read looks at t plus or minus 1 h, so later spans are silently absent.                                                                                            | Both    | P1  | S                                | `packages/web-data/src/lib/trace-time-window.ts`                                    |
| T13 | `span.kind`, `status.code`, `status.message` are not where-clause keys. `span.kind = Client` silently becomes an attribute filter and matches nothing. No tool parameter either.        | Both    | P1  | S                                | `WEB/traces/model/advanced-filter-sync.ts`, `MCP/search-traces.ts`                  |
| T14 | "Traces where any span has attribute X" does not exist. Agents get one equals-or-exists predicate.                                                                                      | Both    | P1  | M                                | `QE/observability/search-traces.ts`                                                 |
| T15 | No sort or filter by span count.                                                                                                                                                        | Both    | P3  | M                                | `trace_index` MV                                                                    |
| T16 | Span search inside a trace exists on the timeline only, on name, service and id. Not in the waterfall, not on attributes.                                                               | UX      | P2  | S                                | `VIEWS/kit/traces/Waterfall.ts`                                                     |
| T17 | No critical path, no trace comparison.                                                                                                                                                  | Missing | P2  | M / L                            | `VIEWS/traces`, `inspect_trace`                                                     |
| T18 | Every attribute value is a string; arrays and maps become JSON text. No array-membership operator.                                                                                      | Lossy   | P2  | S for `has`, L for typed storage | `ENC:1264`, `QE/traces-shared.ts`                                                   |
| T19 | `schema_url` is stored and never read.                                                                                                                                                  | Both    | P3  | S                                | span detail                                                                         |

## M: Metrics

| ID  | Gap                                                                                                                                                        | Class           | Pri | Size    | Where                                                                      |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- | --- | ------- | -------------------------------------------------------------------------- |
| M1  | Summary metrics are dropped at encode (and in the collector exporter). Only the AWS stream expands them.                                                   | Missing         | P1  | M       | `ENC:354-368`                                                              |
| M2  | NO_RECORDED_VALUE is honoured by histograms and PromQL, not by gauge and sum value or rate paths. A stale point reads as 0 and the next sample as a spike. | Bug             | P0  | S       | `CHQ/metrics.ts` `metricsWhere` and the rate CTE                           |
| M3  | Temporality is stored and shown nowhere. `sum` is offered on cumulative counters, where it means nothing. Not in `metric_catalog` or `list_metrics`.       | Both            | P1  | M       | `TB/materializations.ts` catalog MVs                                       |
| M4  | A delta UpDownCounter is read as a level; there is no delta-to-cumulative.                                                                                 | Bug             | P3  | M       | `CHQ/metrics.ts:161`                                                       |
| M5  | Exemplars: metric page only. Filtered attributes are stored and never selected. No overlay on dashboard widgets.                                           | UX              | P1  | S / M   | `VIEWS/charts/exemplar-overlay.ts`                                         |
| M6  | Histogram distribution and heatmap: metric page only. No dashboard data source, no agent mode.                                                             | Both            | P2  | M       | `QE/registry/queries.ts:330`                                               |
| M7  | Units: a seven-token UCUM table. Agents get a unit guessed from the metric name, so `http.server.request.duration` (seconds) is labelled ms.               | Bug (agent), UX | P0  | S / M   | `apps/ai/src/mcp/lib/format-query-result.ts:68`, `VIEWS/lib/otel-units.ts` |
| M8  | Label key and value suggestions are fed from `metrics_sum` only, so gauge and histogram labels are missing.                                                | Both            | P1  | M       | `TB/materializations.ts:2079`                                              |
| M9  | The metric page offers no resource group-by, and a metric's resource keys cannot be discovered by an agent.                                                | Both            | P2  | S-M     | `WEB/metrics/DetailView.ts`                                                |
| M10 | Scope on metrics: stored, not shown, not groupable.                                                                                                        | Both            | P3  | S       | metadata panel                                                             |
| M11 | No cardinality view (series per metric and label) and no series protection at ingest.                                                                      | Both            | P2  | M       | `CHQ/metrics.ts:94`                                                        |
| M12 | Exponential histogram `zero_threshold` is not stored; a histogram without `sum` is stored as 0 and skews averages.                                         | Lossy           | P2  | S       | `ENC:922-948`                                                              |
| M13 | Remote-write classic histograms land as three counters; the scrape path builds real histograms.                                                            | UX              | P2  | M       | `ING/prometheus_remote_write.rs`                                           |
| M14 | Metric page has no formulas or previous-period compare; top values on a counter fall back to datapoint count.                                              | UX              | P2  | M / S   | `WEB/metrics/detail-derive.ts`                                             |
| M15 | PromQL: no native histogram type, no `target_info` / `info()`, no scope labels.                                                                            | Missing         | P2  | L / S-M | `lib/promql`, `QE/promql/labels.ts`                                        |
| M16 | `list_metrics` drops the description; `query_data` has no space aggregation, one group key, and does not document percentiles.                             | Agent           | P1  | S       | `MCP/list-metrics.ts`, `MCP/query-data.ts`                                 |

## L: Logs

| ID  | Gap                                                                                                                                                                           | Class       | Pri | Size  | Where                                                |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- | --- | ----- | ---------------------------------------------------- |
| L1  | Severity range (`>= ERROR`) works in the engine only. No rail control, no where-clause operator, no tool parameter; the `logs_count` pipe drops it.                           | Both        | P1  | S     | `VIEWS/logs/explorer/query.ts`, `MCP/search-logs.ts` |
| L2  | Level filters match three casings of one word: WARN misses WARNING, FATAL misses CRITICAL. The number is never derived from the text; logs with no severity cannot be picked. | Lossy, Both | P1  | M     | `CHQ/query-helpers.ts:267`, `ENC:687`                |
| L3  | Scope on logs: stored, no filter or display.                                                                                                                                  | Both        | P2  | S-M   | `LogsFilters`                                        |
| L4  | `search_logs` has no attribute, resource or environment filter and cannot return a full record. `explore_attributes` has no logs source although the rollup exists.           | Agent       | P0  | S-M   | `MCP/search-logs.ts`, `MCP/explore-attributes.ts`    |
| L5  | A structured body is flattened to a JSON string with string leaves. No `body.<path>` filter.                                                                                  | Lossy, Both | P2  | M-L   | `ENC:1302`                                           |
| L6  | `EventName` is copied to the `event.name` attribute. No column, facet, events view or tool parameter.                                                                         | Both        | P1  | M     | `ENC:635`                                            |
| L7  | `exception.*` on logs does not feed error issues, and the log sheet has no stack-trace renderer. The spec is moving exceptions from span events to logs.                      | Missing     | P1  | L     | `TB/materializations.ts` error MVs                   |
| L8  | `ObservedTimestamp` is not stored. A record with both times zero lands in 1970 and is dropped by TTL.                                                                         | Lossy       | P0  | S / M | `ENC:693`, `format_timestamp_nano`                   |
| L9  | `dropped_attributes_count` is not stored.                                                                                                                                     | Missing     | P3  | S-M   | `LogRow`                                             |
| L10 | Full text is one case-insensitive substring. No regex, OR or negation; the volume histogram ignores the search.                                                               | Both        | P1  | M     | `CHQ/logs.ts:86`                                     |
| L11 | Log count over time groups by service or severity only; no numeric aggregation over a log attribute.                                                                          | Both        | P1  | M     | `CHQ/logs.ts:349`                                    |
| L12 | No logfmt parse step, no multi-line join.                                                                                                                                     | Missing     | P2  | S / M | `packages/ingest-rules`                              |
| L13 | No export of the current result.                                                                                                                                              | UX          | P2  | S-M   | logs explorer                                        |
| L14 | The log to trace link opens the trace without selecting the span (deliberate today, the route accepts `spanId`). No logs link on the error issue page.                        | UX          | P2  | S     | `WEB/logs/log-links.ts`                              |

## R: Resource and infrastructure conventions

| ID  | Gap                                                                                                                                                                                                                             | Class   | Pri | Size   | Where                                                  |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | --- | ------ | ------------------------------------------------------ |
| R1  | Entities (`entity_refs` on Resource) are dropped.                                                                                                                                                                               | Missing | P3  | M      | `ENC:282`                                              |
| R2  | A missing `service.name` is stored as empty, with no `unknown_service:<process>` fallback; rollups drop it.                                                                                                                     | UX      | P1  | S      | `ENC:267`                                              |
| R3  | Releases key on `vcs.ref.head.revision` only. A service that sends only `service.version` has no deploys, and there are no per-version slices.                                                                                  | Both    | P1  | M      | `TB/materializations.ts:565`, `CHQ/releases.ts`        |
| R4  | No instance view (`service.instance.id`, else pod, else host).                                                                                                                                                                  | UX      | P2  | M      | `WEB/service-detail/Footprint.ts`                      |
| R5  | `list_services` returns no namespace and cannot filter by it.                                                                                                                                                                   | Agent   | P1  | S      | `MCP/list-services.ts`                                 |
| R6  | Resource key and value discovery is built from traces only; logs autocomplete offers trace keys.                                                                                                                                | Both    | P1  | M      | `TB/materializations.ts:2037`                          |
| R7  | Host CPU reads 0% on a stock hostmetrics config (utilization is opt-in). No disk IO, swap or process counts.                                                                                                                    | Both    | P0  | M      | `packages/domain/src/infra-rollup.ts`, `CHQ/infra.ts`  |
| R8  | Hosts are keyed on `host.name` alone; `host.id`, availability zone and account are not in the rollup.                                                                                                                           | Both    | P2  | S-M    | `infra-rollup.ts:63`                                   |
| R9  | No per-process view.                                                                                                                                                                                                            | Both    | P3  | L      | host detail                                            |
| R10 | Containers: only docker_stats names are read. Kubelet per-container metrics are collected and unused; ECS shows empty charts.                                                                                                   | Both    | P1  | M      | `CHQ/containers.ts:38`                                 |
| R11 | `k8s.pod.phase`, status reason and node conditions are collected and unused, so Pending pods and NotReady nodes are invisible.                                                                                                  | Both    | P0  | M      | `infra-rollup.ts`, `MCP/list-infra.ts`                 |
| R12 | No HPA, CronJob, ReplicaSet or volume views.                                                                                                                                                                                    | Both    | P3  | M each | `CHQ/infra.ts:1685`                                    |
| R13 | Kubernetes events arrive as logs; no events panel on pod, workload or node pages.                                                                                                                                               | Both    | P1  | M      | infra detail pages, `inspect_infra`                    |
| R14 | Cloud and FaaS: no region or zone facets, no cold-start rate, no ECS task view.                                                                                                                                                 | Both    | P2  | M      | `service_platforms_hourly`                             |
| R15 | AWS, GCP and Supabase resources have pages and are absent from `list_infra` / `inspect_infra`.                                                                                                                                  | Agent   | P1  | M      | `packages/domain/src/mcp-outputs/infra.ts`             |
| R16 | Runtime metrics: JVM and Node templates only, and the Node one expects `process.runtime.nodejs.*` (current instrumentation emits `nodejs.*` / `v8js.*`, unverified). No Go, .NET or Python; no runtime panel on service detail. | Both    | P1  | M      | `packages/backend/src/dashboard-templates/application` |
| R17 | Service to host or container, and host / pod / container to the services running there.                                                                                                                                         | Both    | P2  | M      | `CHQ/service-infra.ts`                                 |
| R18 | `telemetry.sdk.*` comes from traces only; `telemetry.distro.*` is not captured.                                                                                                                                                 | UX      | P3  | S      | `service_runtimes_hourly`                              |

## S: Application conventions

| ID  | Gap                                                                                                                                                                    | Class          | Pri | Size | Where                                                                     |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- | --- | ---- | ------------------------------------------------------------------------- |
| S1  | `peer.service` is read by no edge layer, while the Dependencies empty state, the chat prompt and the recommendations tool tell users to set it.                        | Bug            | P0  | S    | `TB/materializations.ts:947`, `WEB/service-detail/DependenciesTab.ts:163` |
| S2  | A span with only `rpc.system.name` + `rpc.method` is typed "http" or dropped from Dependencies.                                                                        | Bug            | P1  | S    | `TB/materializations.ts:917`                                              |
| S3  | Filter aliases cover 6 of about 30 semconv renames and none for logs, so a filter on `url.full` or `db.query.text` misses the other spelling.                          | Bug            | P1  | S    | `QE/traces-shared.ts:32`, derive from `SEMCONV_RENAMES`                   |
| S4  | `db.system` values are not aliased, so one database shows as two nodes during an SDK migration.                                                                        | Bug            | P2  | S    | `TB/db-query-shape-sql.ts`                                                |
| S5  | HTTP client targets ignore `net.peer.name` and the host in `url.full`. No agent tool for external dependencies; `service_map` returns service-to-service edges only.   | Both           | P1  | M    | `CHQ/service-map.ts`                                                      |
| S6  | No HTTP response body size. `route_usage` lacks the status breakdown and distribution the API tab has.                                                                 | Missing, Agent | P2  | S-M  | `TB/http-endpoint-sql.ts`, `MCP/route-usage.ts`                           |
| S7  | Database: no N+1 detection, no failure classes (`db.response.status_code`), raw query text stored unscrubbed as the sample statement.                                  | Missing        | P1  | M    | `MCP/db-query-volume.ts`, shapes rollup                                   |
| S8  | Messaging: producer side only. No consumer rollup, queue or topic view, or lag. Batch consumers that link instead of parent draw no service-map edge.                  | Both           | P1  | L    | `CHQ/service-map-rollup.ts`                                               |
| S9  | No gRPC status breakdown.                                                                                                                                              | Both           | P2  | M    | endpoint rollup                                                           |
| S10 | GraphQL conventions are unread.                                                                                                                                        | Missing        | P3  | M    | span display name, API tab                                                |
| S11 | FaaS cold starts are per span only, no rate.                                                                                                                           | UX, Agent      | P3  | S-M  | service operations                                                        |
| S12 | Symbolication is JavaScript source maps only. No dSYM, ProGuard / R8 or native.                                                                                        | Missing        | P2  | L    | `packages/backend/src/services/sourcemaps`                                |
| S13 | `code.*` attributes render as a text label, not a link to the repository; `code.function.name` is unused.                                                              | Both           | P2  | S-M  | `VIEWS/kit/traces/WaterfallRow.ts`                                        |
| S14 | GenAI: no model, tokens or cost on the trace list; no provider or operation dimension; content captured as events or logs is not read, so those transcripts are empty. | UX, Missing    | P1  | M    | `ai_trace_index`, `packages/query-engine-integrations/src/ai`             |
| S15 | Feature flag conventions are unread.                                                                                                                                   | Missing        | P3  | M    | traces and errors facets                                                  |
| S16 | OTel browser, device, app and geo conventions are unread; RUM exists only through Maple's SDK.                                                                         | Missing        | P3  | L    | session tables                                                            |

## F: Profiles

| ID  | Gap                                                                                                                                               | Class   | Pri | Size   | Where                                                       |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | --- | ------ | ----------------------------------------------------------- |
| F1  | No sample type picker: wall, alloc, heap and lock profiles are unreachable when cpu exists.                                                       | UX      | P1  | S      | `WEB/service-detail/ProfilesTab.ts`                         |
| F2  | Without the plan feature ingest answers 402, and the empty state only says to turn profiling on.                                                  | UX      | P1  | S      | `ProfilesTab.ts:69`                                         |
| F3  | No filter by attribute, pod, thread or instance (all stored).                                                                                     | Both    | P2  | S-M    | `CHQ/profiles.ts`                                           |
| F4  | No diff between ranges or versions; the `serviceVersion` scope exists in the query and is never bound.                                            | Both    | P2  | M      | `QE/registry/queries.ts:719`                                |
| F5  | No timeline: only the first timestamp per stack is kept.                                                                                          | Both    | P2  | M      | `ING/profiles.rs:1060`                                      |
| F6  | Span to profile works only through a span link (no time-window fallback for eBPF producers); profile to trace does not exist.                     | Both    | P2  | M      | `VIEWS/kit/traces/SpanPanel.ts:709`                         |
| F7  | `profile_hotspots` gives top functions only: no `span_id`, callers, stacks or diff.                                                               | Agent   | P1  | S-M    | `MCP/profile-hotspots.ts`                                   |
| F8  | No symbolization: native frames are stored as `file+0xaddr`, with no build id.                                                                    | Missing | P2  | L      | `ING/profiles.rs:799`                                       |
| F9  | No pprof / JFR intake, one pinned proto version, no profiles on an org's own ClickHouse or in the collector exporter, cpu only in the Effect SDK. | Missing | P3  | M each | `ING/profiles.rs`, `packages/otel-collector-maple-exporter` |
| F10 | No fleet view, dashboard widget, alert or v2 API for profiles.                                                                                    | Both    | P3  | M      |                                                             |

## X: Cross-signal and context

| ID  | Gap                                                                                                             | Class   | Pri | Size | Where                                         |
| --- | --------------------------------------------------------------------------------------------------------------- | ------- | --- | ---- | --------------------------------------------- |
| X1  | Deploy markers exist on the service Overview and API tab charts only.                                           | UX      | P1  | M    | shared marker layer in the chart spec         |
| X2  | W3C Baggage is propagated by the browser SDK and never stored.                                                  | Missing | P3  | S-M  | SDK processor                                 |
| X3  | Agents get no next step from a span to its host or pod, or from a host or pod to its traces and logs.           | Agent   | P1  | S    | `MCP/inspect-span.ts`, `MCP/inspect-infra.ts` |
| X4  | No pivot from a trace to the service's metrics at that time.                                                    | UX      | P2  | S    | `WEB/traces/trace-parts.ts`                   |
| X5  | Browser SDK: no B3, Jaeger or X-Ray propagation; no server helper that emits `Server-Timing` / `traceresponse`. | Missing | P3  | S-M  | `packages/browser/src/sdk/propagation.ts`     |

## E: Prometheus, Collector, SDKs

| ID  | Gap                                                                                                                                                | Class   | Pri | Size                            | Where                                                                            |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | --- | ------------------------------- | -------------------------------------------------------------------------------- |
| E1  | No PromQL alert rules, recording rules or rules import.                                                                                            | Missing | P1  | L                               | `packages/alerting-core`                                                         |
| E2  | Scraper: static public targets only. No discovery, relabeling or mTLS, and no `up` series.                                                         | Missing | P2  | L, `up` is S                    | `apps/scraper`                                                                   |
| E3  | Exemplars are dropped on scrape and remote write; `query_exemplars` always answers empty although OTLP exemplars are stored.                       | Lossy   | P2  | M                               | `lib/prometheus-otlp/src/parser.ts`, `apps/api/src/routes/v2/prometheus.http.ts` |
| E4  | The Maple collector build has no journald, Windows event log, database, queue or nginx receivers.                                                  | Missing | P2  | M                               | `deploy/k8s-infra/builder-config.yaml`                                           |
| E5  | The host agent is metrics only: no logs, no OTLP receiver for local apps, no process scraper.                                                      | Lossy   | P1  | S-M                             | `deploy/host-agent/collector-config.yaml`                                        |
| E6  | Kubernetes chart defaults: pod logs, events and collector self-telemetry are off.                                                                  | UX      | P1  | S                               | `deploy/k8s-infra/values.yaml`                                                   |
| E7  | Auto-instrumentation: the Instrumentation CR injects env vars only; no eBPF preset.                                                                | Missing | P2  | M                               | `deploy/k8s-infra/templates/instrumentation.yaml`                                |
| E8  | No view of connected collectors, their versions or queue pressure; no OpAMP.                                                                       | Both    | P2  | M / L                           | sources detail, new tool                                                         |
| E9  | Onboarding env blocks have no `OTEL_RESOURCE_ATTRIBUTES`, so services arrive without an environment; the Collector tab is an exporter stanza only. | UX      | P1  | S                               | `apps/web/src/kit/sdk-snippets.ts`                                               |
| E10 | Tail-sampled data carries no weight, so counts are understated with no badge.                                                                      | UX      | P2  | S                               | setup audit, services list                                                       |
| E11 | Effect SDK: no head sampling option, reads three `OTEL_*` vars, JSON only, no exemplars.                                                           | Missing | P1  | M                               | `packages/effect-sdk/src/server`                                                 |
| E12 | Browser SDK: no metrics; interaction spans off by default.                                                                                         | Missing | P3  | M                               | `packages/browser`                                                               |
| E13 | No setup path for Elixir, Swift / iOS, Android, Flutter or C++.                                                                                    | UX      | P2  | S per guide, L for a mobile SDK | onboarding stack                                                                 |

## A: Agent access (beyond the per-signal rows)

| ID  | Gap                                                                                                                                                                                                                                                                                       | Class | Pri | Size   | Where                                                          |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- | --- | ------ | -------------------------------------------------------------- |
| A1  | The `run_sql` table notes cover maps, casing and sort keys for traces and logs, and nothing for the parallel arrays (`Events*`, `Links*`, `Exemplars*`), `profiles`, exponential histograms or `metric_catalog`; the histogram note suggests exact quantiles over pre-aggregated buckets. | Agent | P1  | S      | `packages/backend/src/services/warehouse/warehouse-catalog.ts` |
| A2  | `untrustedOutput` is missing on eleven read tools that render names or SQL text written by monitored systems (`db_query_volume`, `profile_hotspots`, `query_promql`, `service_map`, infra tools and others).                                                                              | Agent | P0  | S      | `MCP/*.ts`                                                     |
| A3  | Read tools return no dashboard deep links.                                                                                                                                                                                                                                                | Agent | P1  | S-M    | `apps/ai/src/mcp/lib/tool-doc.ts`                              |
| A4  | Absolute UTC times only, offset paging capped at 10,000, no cursors.                                                                                                                                                                                                                      | Agent | P2  | S      | `apps/ai/src/mcp/lib/params.ts`                                |
| A5  | No tools for trace comparison, critical path, attribute correlation (slow vs fast, error vs ok), log context around a line, metric anomaly scan or cardinality report.                                                                                                                    | Agent | P1  | M each | new tools, `QE/observability/significance.ts`                  |
| A6  | v2 API: spans carry no events, links or scope; no exemplars, attribute discovery, profiles or infra.                                                                                                                                                                                      | Agent | P2  | M      | `packages/domain/src/http/v2/telemetry.ts`                     |
| A7  | CLI: no `inspect_span`, table catalog, profiles, infra or freshness.                                                                                                                                                                                                                      | Agent | P2  | S each | `apps/cli/src/commands`                                        |
| A8  | Alert tools lack between, recovery value, N-of-M, tags; no retention tools; scrape targets cannot reference a stored secret; no metrics ingest rules.                                                                                                                                     | Agent | P2  | S      | `MCP/create-alert-rule.ts` and others                          |

## B: Dashboards, alerts, SLOs, ingest controls

| ID  | Gap                                                                                                                                                                                                                                                                          | Class   | Pri | Size     | Where                                                     |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | --- | -------- | --------------------------------------------------------- |
| B1  | Builder: logs offer `count` only, group by service or severity only.                                                                                                                                                                                                         | Missing | P1  | M        | `packages/query-client/src/query-builder/model.ts`        |
| B2  | Builder rejects things the engine supports: traces `resource.*` group-by, `seriesLimit` on metrics, `apdex`.                                                                                                                                                                 | Both    | P1  | S        | same file                                                 |
| B3  | Builder: no regex or prefix operator, five filters per map, no p75 / p90 / min / max / distinct on traces, variables cannot bind log attributes.                                                                                                                             | Both    | P2  | S-M      | same file, `packages/widgets`                             |
| B4  | A widget's unit is guessed from the metric name, not read from the metric.                                                                                                                                                                                                   | Both    | P1  | M        | `WEB/dashboards/widget/drafts.ts`                         |
| B5  | Grafana import turns Loki and Tempo panels into placeholders.                                                                                                                                                                                                                | Missing | P3  | L        | `grafana-import-panels.ts`                                |
| B6  | Alerts: no ratio of two queries, no absent-series detection on grouped rules, no change-over-time condition, 24 h window cap, anomaly detection on five fixed signals only.                                                                                                  | Missing | P1  | M each   | `packages/domain/src/http/alerts.ts`, `AlertRuleModel.ts` |
| B7  | Not a gap (checked 2026-12-10). The built-in signals already read entry spans: Server, Consumer, or any span with no parent. The editor, two templates and two docs pages said "root spans"; #3394 fixes the wording and pins the population with a test on the real engine. | Both    | P1  | S        | `AlertRuleModel.ts:499`                                   |
| B8  | SLOs: no histogram-metric SLI, custom ratio, or per-route scope.                                                                                                                                                                                                             | Missing | P2  | L        | `packages/domain/src/slo.ts`                              |
| B9  | Ingest controls: attribute mappings apply to traces only; the org sampling policy has no UI, API or tool; no whole-trace tail sampling; no log-to-metric or span-to-metric derivation; no label drop or series limit; usage is per service only.                             | Missing | P2  | M-L each | `ING/ingest_rules.rs`, settings                           |

---

## Fix plan

140 rows. Roughly 60 are small and file-disjoint, 30 need a warehouse migration, and the rest are
projects. The plan is built so that many agents can work at once without touching the same
files or racing on migration order.

### Rules every lane agent gets in its brief

- One lane, one worktree from `origin/main`, one PR or stack, run through `/david-workflow`.
- The brief lists the gap IDs, the files in the Where column, and the check that proves the fix
  (a failing test first for every Bug row).
- Verify without the full suite: scoped vitest, the chDB harness for SQL, targeted `cargo test` for
  ingest (never `cargo fmt` the crate), lab screenshots for UI. PR previews are blocked, so state
  what was verified locally.
- A lane never adds a migration. Schema changes go through the schema train (wave 2).
- A separate reviewer agent reads each PR cold. Small findings are fixed by the lane owner.
- No more than eight lanes in flight at once on one machine.

### Wave 0: decisions (answered 2026-12-09)

1. P2: error bodies become `Status` in the request's encoding. For JSON the current envelope fields
   stay alongside, so nothing that parses them today breaks.
2. L7: yes, exceptions on logs create error issues (wave 3, project 1).
3. T18 / L5: funded (wave 3, project 2).
4. The other wave 3 projects are not decided yet.

### Wave 1a: one contract lane, lands first

**Span detail contract** (T1, T2, T5, T6, T7, T11, T12): add links, events, scope, tracestate,
sample rate and `truncated` to the span detail and hierarchy reads. For T12, after a hinted read it
compares the window with the trace's bounds in `trace_index` and widens the read when the trace runs
past it. One agent. The span panel lane and the trace tools lane both build on it.

### Wave 1b: twenty parallel lanes, no migrations

| Lane                            | Gaps                                      | Main files                                                     |
| ------------------------------- | ----------------------------------------- | -------------------------------------------------------------- |
| 1 Ingest protocol               | P1, P2, P3, P4, P5, P6, P7, P10           | `ING/main.rs`, `grpc.rs`, `admission.rs`, `otlp_json.rs`       |
| 2 Ingest encoder                | M1, L8, L2 (number from text), R2, T8, T9 | `ENC`, `ING/ingest_rules.rs`                                   |
| 3 Metrics query                 | M2, M4, M7 (agent unit)                   | `CHQ/metrics.ts`, `format-query-result.ts`                     |
| 4 Span panel                    | T1, T5, T6, T7, T11 banner, T16           | `VIEWS/kit/traces`                                             |
| 5 Trace filters                 | T13, S3, T18 `has`                        | where clause, `QE/traces-shared.ts`                            |
| 6 Trace tools                   | T2, T13, T14, T10 marking, X3             | `MCP/search-traces.ts`, `inspect-span.ts`, `inspect-trace.ts`  |
| 7 Logs explorer                 | L1, L3, L10, L13, L14                     | `VIEWS/logs`, `WEB/logs`                                       |
| 8 Logs tools                    | L4, L1, L6 parameter                      | `MCP/search-logs.ts`, `explore-attributes.ts`                  |
| 9 Metrics tools                 | M16, M5 fields, M6 mode                   | `MCP/list-metrics.ts`, `query-data.ts`                         |
| 10 SQL catalog and tool hygiene | A1, A2, A3, A4                            | `warehouse-catalog.ts`, `apps/ai/src/mcp/lib`                  |
| 11 Metric page                  | M7 table, M9, M10, M14                    | `WEB/metrics`, `VIEWS/lib/otel-units.ts`                       |
| 12 Dashboards                   | M5 overlay, M6 source, B4, X1             | `WEB/dashboards`, `packages/widgets`                           |
| 13 Query builder                | B1, B2, B3, L11                           | `packages/query-client/src/query-builder`                      |
| 14 Profiles                     | F1, F2, F3, F7                            | `ProfilesTab.ts`, `CHQ/profiles.ts`, `MCP/profile-hotspots.ts` |
| 15 Infra tools                  | R5, R15, X3                               | `MCP/list-infra.ts`, `inspect-infra.ts`, `list-services.ts`    |
| 16 Alerts                       | B7, A8, B6 absent series                  | `AlertRuleModel.ts`, alert tools                               |
| 17 Collector and onboarding     | E5, E6, E9, E4, P12 recipes               | `deploy/`, `sdk-snippets.ts`                                   |
| 18 Effect SDK                   | E11, X2                                   | `packages/effect-sdk`                                          |
| 19 PromQL                       | M15 `target_info` and scope labels, E3    | `QE/promql`, `lib/prometheus-otlp`                             |
| 20 CLI and v2 parity            | A6, A7                                    | `apps/cli`, v2 telemetry routes                                |

Lanes 4 and 6 start when 1a merges. Lanes 1 and 2 are the two Rust lanes and share no file. Each
lane is one implementer and one reviewer, so about forty agent runs for the wave.

#### Wave 1 status (2026-12-13)

Every lane's PRs are merged. The last column is what each lane left open.

| Lane                         | PRs                 | State  | Still open after these PRs                                                                                                                                   |
| ---------------------------- | ------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1a Span detail contract      | #3373               | merged |                                                                                                                                                              |
| 1 Ingest protocol            | #3376, #3378        | merged | rejected items of a partial success are still metered as raw spans                                                                                           |
| 2 Ingest encoder             | #3377               | merged | the same changes in the Maple Local encoder                                                                                                                  |
| 3 and 9 Metrics query, tools | #3369, #3416        | merged | M4; `query_data` still takes one group key; a histogram's unit is not known per environment or label                                                         |
| 4 Span panel                 | #3403               | merged | waterfall search reads the key attributes, not every attribute; a linked span the trace did not load gets a notice and is not loaded                         |
| 5 Trace filters              | #3397               | merged |                                                                                                                                                              |
| 6 Trace tools                | #3402, #3404        | merged | an any-span condition reads only spans that start within an hour of the window (the tool says so)                                                            |
| 7 Logs explorer              | #3381, #3388        | merged |                                                                                                                                                              |
| 8 Logs tools                 | #3371               | merged |                                                                                                                                                              |
| 10 SQL catalog               | #3370               | merged |                                                                                                                                                              |
| 11 Metric page               | #3383               | merged |                                                                                                                                                              |
| 12 Dashboards                | #3407, #3398        | merged | M6 dashboard source; a tile with two non-adjacent buckets draws a wide deploy marker                                                                         |
| 13 Query builder             | #3372               | merged | B3; `attr.` and `resource.` keys in the web group-by pickers                                                                                                 |
| 14 Profiles                  | #3384               | merged |                                                                                                                                                              |
| 15 Infra tools               | #3405               | merged | no deep links from an entity to the dashboard; an entity selector filters after the fleet read, not in its SQL                                               |
| 16 Alerts                    | #3394, #3396, #3399 | merged | B7 was not a gap (see its row); the rest of A8 and B6                                                                                                        |
| 17 Collector and onboarding  | #3382, #3386, #3379 | merged | publish the Helm chart; `install.ps1` is untested on Windows                                                                                                 |
| 18 Effect SDK                | #3380               | merged |                                                                                                                                                              |
| 19 PromQL                    | #3374               | merged | `target_info` reads with a full scan until its resource attributes have a rollup (a migration, wave 2); an OTLP summary's count and sum have no PromQL names |
| 20 CLI and v2 parity         | #3417               | merged | A6 span events, links and scope in v2 and the `maple span` table; CLI profiles and infra                                                                     |

One schema change came out of the wave and waits for the train: #3399 wants a
`last_reported_at` column on `alert_rule_states`.

Decisions taken on 2026-12-13, for the waves that follow:

- `target_info` ships with the full-scan read (#3374). The rollup that replaces it is a wave 2
  migration: `metric_resources`, in migration b below. Hours from before it went live still read
  the raw points.
- L7, errors from logs: a log with a known severity below ERROR is skipped, and the error-rate
  numerator stays spans only.
- T18 and L5, typed attributes: the composite text changes in place for new rows behind a gateway
  flag. A numeric filter that stops matching non-numeric text is a bug fix and gets a changelog
  line.
- #3418 made `sample_traces` ids nullable. Released iOS builds reject a null id, so an iOS release
  goes out before the PR that writes log-derived rows.

### Wave 2: schema train

One owner agent holds migration order (names sorted after the newest on `main`, one migration in
flight at a time, generated checks rerun after each). Six migration PRs, then consumer lanes that
wire each one into the dashboard and the tools.

| Migration                        | Gaps                                | Consumers                                                             |
| -------------------------------- | ----------------------------------- | --------------------------------------------------------------------- |
| a Span and log fidelity          | T4, L6 column, L8 observed time, L9 | span panel chip, logs facet, tools                                    |
| b Metric catalog and key rollups | M3, M8, M12, R6                     | metric page badge, `list_metrics`, autocomplete, `explore_attributes` |
| c Trace index                    | T10, T15, T1 reverse lookup         | trace list, "linked from", `find_slow_traces`                         |
| d Edges and endpoints            | S1, S2, S4, S5, S6, S9, R3, T3      | Dependencies tab, new dependencies tool, deploys                      |
| e Infra rollup                   | R7, R8, R10, R11, R13, R17, R18     | host, pod and node pages, `list_infra`                                |
| f Runtime and GenAI              | R16, S14                            | runtime panel, trace list model and cost columns                      |

About six migration PRs and ten consumer lanes, run four at a time because each waits on its
migration.

Lane c, built 2026-12-14: `trace_index` gained a span count and a root marker, and `span_links`
answers the linked-from lookup. The query engine lists rootless traces and marks them (T10), sorts
and filters the grouped trace list by span count (T15), counts traces by root state as a facet, and
has `linkedFrom` (T1 reverse lookup). Rows written before the deploy carry no count or marker; see
"Span count and the root marker" in `docs/warehouse-rollups.md`.

Lane c consumers, built 2026-12-17: the trace list sorts and filters by span count, lists the
traces with no stored root and marks them, and shows a notice in place of the table when such a
search covers more than a day. The span panel lists the spans that link to a span. `search_traces`
and `find_slow_traces` rows carry the span count from the index, `search_traces` marks rootless
traces and searches by span count and root state, and `inspect_span` lists linking spans. Still
open: a span count bound on `find_slow_traces` (the index page cannot sort by duration), span
filters beside a span count search in `search_traces`, the linked-from read in Maple Local, and
rail service counts that follow the missing-root filter.

Migration b (ClickHouse migration 0084) covers M3, M8, R6 and the `target_info` rollup; M12 is the
gateway's and has its own lane. Nothing is backfilled: hours from before the deploy hold no
temporality, sum labels only and trace resources only, and each read falls back for them
(`docs/warehouse-rollups.md`).

Its consumer lane, built 2026-12-17: the metric list, the metric page and the metric pickers show a
temporality badge beside the type, read from the catalog mask (`listMetricsWithTemporalityQuery`,
with a logged fallback to the plain list on a catalog without the column). On a counter that
reports only running totals `sum` is marked "not meaningful" and a newly picked metric defaults to
rate; a saved query keeps its `sum` and shows why it says nothing. `list_metrics` returns
`temporalities`. `explore_attributes` answers a log's resource scope with the read. Logs filters
and the query builder suggest log record keys and log resource keys, and a logs query reads a
key's values from log records. The PromQL label endpoints
read resource keys from the `metric_resource` scope, per-instance values (`k8s_pod_name`) from
`metric_resources`, and fall back to the trace-fed scope with a warning where the scope is empty.
Still open: the metric page does not ask `Observability.metricTemporality` for a metric whose
window predates the column, so that metric shows no badge; a metrics read narrowed to a service
alone still lists org-wide label keys.

Migration a (ClickHouse migration 0085, local schema v77) covers T4, L8, L9 and the L6 column.
`traces` stores the span's `Flags` and its three dropped counts, `logs` stores `ObservedTimestamp`,
`DroppedAttributesCount` and a computed `EventName`. The span detail read and the log detail read
return them, and `LogsFilters.eventNames` filters on the name. The span panel, the logs page and the
tools are the consumer lane's, in the next paragraph. Nothing is
backfilled: a row from before the deploy reads NULL for the numbers and the observed time, which
means unknown, and computes its event name from the attribute it already holds. The hosted gateway
does not write the new columns to a self-managed ClickHouse yet; see "Fidelity columns on `traces`
and `logs`" in `docs/warehouse-rollups.md`.

Migration a consumers, built 2026-12-17. The span panel marks a span whose SDK dropped anything
(`truncated` in the summary, and a `Dropped by SDK` row saying which and how many) and shows a
`Flags` row: `sampled` or `not sampled` from the W3C bit, and `remote parent` when the SDK
recorded one. Flags of 0 (an SDK that reports none), the random trace id bit and a local parent
draw nothing, and so does a NULL count. The logs rail has an Event facet that filters with
`LogsFilters.eventNames` (the list request now takes `eventNames`), and its `Events only` box is
the events view: it adds the `event.name exists` attribute filter and lives in the URL as
`eventsOnly`. A row shows the name as an `event` chip, and the log detail shows the name, the
observed delay where the observed time differs from the event time, and the dropped attribute
count when above 0. `inspect_span` returns `flags`, `sampledFlag`, `parentIsRemote` and the three
dropped counts, each absent when unknown, and `search_logs` returns `eventName` on a record that
has one (its `event_name` filter already existed). Still open: the facet reads its names from the
hourly attribute value rollup, so its counts cover whole hours, ignore the other filters and are
hidden once a pin or attribute filter narrows the page, until an hourly log rollup carries the
event name; an event name cannot be excluded (`LogsFilters` has no excluded names); the sheet
opened from the stream shows the name only, because the list read returns neither the observed
time nor the dropped count; Maple Local's span detail read does not ask for the columns, so its
panel shows neither row; no agent tool reads one log record, so the observed time and the
dropped attribute count do not reach an agent.

Lane d consumers, built 2026-12-17: the Dependencies tab already existed on the service page (a
bundle of the three service-scoped edge reads), so the lane extended it instead of adding one. A
service row links to that service, a service edge shows no p95 (its rollup stores an average and a
max), and the empty state names all five naming attributes. `Observability.serviceDependencies`
folds the same three reads into one list per direction (what a service calls, who calls it) and the
`service_dependencies` tool returns it; `service_map` now says it holds traced service-to-service
edges only. The tab and the tool read the same edges but do not group them alike: the tab folds an
HTTP host that names a traced service into that service's row and sums their calls, the tool lists
the host and the service as two edges. No warehouse change. Still open: callers on the tab (the tool and `maple service-map -s`
have them), a p95 for service edges (needs the edge rollup off its JSON bridge), and an internal
gRPC call with a traced callee is still listed twice, as a service and as an RPC target.

#### Wave 2 status (2026-12-17)

Four of the six migrations are merged and live in both production regions (local schema v77,
ClickHouse migration 0085), and each has its consumer lane merged. The runtime half of lane f
needed no migration and is merged too. The GenAI half of lane f (S14) is in review on local schema
v78 and ClickHouse migration 0086. Not started: migration e, the rest of migration d (S6, S9, R3,
T3) and M12. The next migration takes local schema v79 and ClickHouse migration 0087.

| Migration                        | Migration PR               | Consumer PR | State                     | Still open                                                                                                                                         |
| -------------------------------- | -------------------------- | ----------- | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| a Span and log fidelity          | #3519                      | #3524       | merged                    | the hosted gateway does not write the six stored columns to a self-managed ClickHouse; event name search in the rail beyond the 50 most used names |
| b Metric catalog and key rollups | #3478                      | #3521       | merged                    | M12; `timestamp(target_info)` is exact to the 5-minute bucket; a metric whose window predates the temporality column shows no badge                |
| c Trace index                    | #3479                      | #3520       | merged                    | a span count bound on `find_slow_traces`; the linked-from read in Maple Local; rail service counts under the missing-root filter                   |
| d Edges and endpoints            | #3469                      | #3517       | merged                    | S6, S9, R3 and T3 (a second migration); callers on the Dependencies tab; a p95 for service edges                                                   |
| e Infra rollup                   |                            |             | not started               | #3492 and #3493 fixed host CPU and memory state and the Kubernetes semconv names; cut the lane's scope against them                                |
| f Runtime and GenAI              | S14: this lane's PR (0086) | #3522       | R16 merged, S14 in review | S14 is in review on migration 0086 and local schema v78: see the lane f GenAI paragraph below for what it leaves open                              |

What each lane left open in full is in its paragraph above and in its pull request under "Found,
not fixed".

Lane f, runtime half (R16), built 2026-12-17 with no migration: the metric names every runtime
template and the service page read are one sourced list (`packages/domain/src/runtime-metrics.ts`,
current semconv names and the older ones still emitted). Go, .NET and Python templates exist, the
Node and JVM ones read current and older names, and the service page has a Runtime card. Still
open: an older name in another unit (Node event loop lag in ms or ns, .NET GC time in ns) is read
on the card but not charted in a template; the card covers every environment (its header says so
under an environment filter) and is not shown to a namespace-limited role; a runtime that reports
running totals shows its longest GC pause since the process started, not per window; no real
runtime's metrics were ingested end to end. A template parameter that no filter can spell (a value
holding both quote kinds) is refused by the dashboard API and the dashboard tool, for every
template.

Lane f, GenAI half (S14), built 2026-12-17 on local schema v78 and ClickHouse migration 0086. A
trace that holds GenAI spans shows its model (or "n models") with its input and output tokens, and
its cost, in the trace list, and `search_traces` returns the same as `genAi` on the row. No column
went onto `trace_index`: the list reads `ai_trace_index` for the page's trace ids after the page is
read, inside the page's own time extent, so a page with no GenAI trace reads no granule, and usage
is netted as Agent Sessions nets it, so the two lists agree. Cost is what the instrumentation
reported (`maple_ai.usage.cost`); Maple holds no price table and a call nobody priced shows no
cost. The migration adds `Provider` (`gen_ai.provider.name`, else `gen_ai.system` under its current
name) and `Operation` (`gen_ai.operation.name`) to `ai_trace_index` in place, with no backfill:
both are facets and filters on the Agent Sessions list and parameters of `list_agent_sessions`, and
a store below 0086 reads its facets without them. A model call whose span attributes hold no
prompt or reply now gets them from its span events, then from the log records correlated to it
(GenAI conventions v0.1.0: `gen_ai.client.inference.operation.details`; and the older one event
per message and `gen_ai.content.*` forms still in use), each read bounded by the page's trace
ids, span ids and time window. Still open: rows from before the migration have no provider or
operation; the dialect provider keys (`ai.model.provider`, `llm.provider`) are not read because
the gateway does not stamp a provider; Model and Cost are not sortable or filterable on the trace
list; tool call arguments and results captured only as events are not read; and no real SDK that
captures content as events was ingested end to end.

The `last_reported_at` column that wave 1 left for the train merged as #3467: a split rule forgets
a group after 24 hours without data and resolves its incident.

### Wave 3: projects, each with its own plan

Each gets a planner agent first, then two to four implementers and a reviewer.

1. Errors from logs (L7), with native symbolication (S12, F8) as its sibling. Planned as four PRs;
   the first (readers accept an occurrence with no span) started 2026-12-12.
2. Typed attributes and structured log bodies (T18, L5). Planned as five PRs, not started: the first
   adds a warehouse migration.
3. PromQL alert rules, rules import and the alert expressiveness gaps (E1, B6).
4. Prometheus fidelity: remote write 2.0, native histograms, classic histogram assembly (P11, M13, M15).
5. Profiles depth: gRPC, diff, timeline, span fallback, pprof intake (P9, F4, F5, F6, F9).
6. Messaging: consumer rollup, queue view, link-based edges (S8).
7. Investigation tools for agents: trace compare, critical path, attribute correlation, log context, cardinality (A5, T17, M11).
8. Collector fleet view and auto-instrumentation presets (E7, E8).
9. Ingest controls: sampling policy, tail sampling, derived metrics, label drop (B9).

Parked until asked for: R1, R9, R12, S10, S15, S16, B5, B8, E12, mobile SDK (E13), OTel Arrow.
