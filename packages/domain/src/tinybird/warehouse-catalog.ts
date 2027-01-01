import {
	getColumnJsonPath,
	getColumnType,
	getTinybirdType,
	isDatasourceDefinition,
} from "@maple-dev/effect-orm/tinybird"
import * as Datasources from "./index"
import { PERSON_PROPERTY_VALUE_SQL } from "./product-event-attributes"
import { Array as Arr, Option, Order, Record as Rec, String as Str } from "effect"

// Live introspection of the `defineDatasource` exports in
// packages/domain/src/tinybird/datasources.ts. This neutral catalog powers
// both raw-SQL datasource scoping and the MCP discovery tool, keeping the
// security allowlist and agent-visible schema derived from the same source.
//
// Type strings (`String`, `DateTime64(9)`, `LowCardinality(String)`,
// `Map(LowCardinality(String), String)`) come straight from the SDK's
// `getTinybirdType()`. Curated notes — enum casing, unit warnings, sort-key
// hints — live in the TABLE_NOTES record below; the type system can't infer
// them but they cause the most expensive agent mistakes.

/** The exemplar arrays every raw metric table carries; the example names the table it is shown on. */
const exemplarNote = (table: string): string =>
	"Exemplars are index-aligned arrays, one element per sampled measurement: `ExemplarsTraceId`, `ExemplarsSpanId`, `ExemplarsTimestamp`, `ExemplarsValue`, `ExemplarsFilteredAttributes`. Empty unless the SDK attaches exemplars. " +
	`Trace ids behind a metric: \`SELECT ExemplarTraceId, ExemplarValue FROM ${table} ARRAY JOIN ExemplarsTraceId AS ExemplarTraceId, ExemplarsValue AS ExemplarValue WHERE $__orgFilter AND $__timeFilter(TimeUnix) AND MetricName = '…' AND ExemplarTraceId != ''\`. get_metric_exemplars ranks them without SQL.`

const TABLE_NOTES: Record<string, ReadonlyArray<string>> = {
	logs: [
		"`SeverityText` casing varies by SDK ('Error' from Effect services, 'ERROR' from OTel SDKs), so filter on the OTel level number instead: `SeverityNumber BETWEEN 17 AND 20` is ERROR, 13-16 WARN, 9-12 INFO, 5-8 DEBUG, 1-4 TRACE, 21-24 FATAL. Where you must use text, use `upper(SeverityText) = 'ERROR'`.",
		"`SeverityNumber` follows OTel: 1-4 Trace, 5-8 Debug, 9-12 Info, 13-16 Warn, 17-20 Error, 21-24 Fatal.",
		"`ResourceAttributes` and `LogAttributes` are `Map(LowCardinality(String), String)` — access with `LogAttributes['key']`; missing keys return '' (empty string), not NULL.",
		"`Timestamp` is when the event happened, as its source said. A record that carries no time of its own is stored at `ObservedTimestamp`, so `Timestamp = ObservedTimestamp` is either that or a source that stamped both alike. `ObservedTimestamp` (Nullable DateTime64) is when the collection pipeline first saw the record: the sender's observed time, or the time Maple received it where the sender gave none. NULL on rows stored before the column. Pipeline delay in nanoseconds: `dateDiff('nanosecond', Timestamp, ObservedTimestamp)`, NULL where `ObservedTimestamp` is.",
		"`EventName` (LowCardinality String) is the OTel event name of a log record that is an event (`browser.click`, `gen_ai.choice`), '' on an ordinary log. It is computed from `LogAttributes['event.name']`, where the ingest gateway also writes the OTLP `EventName` field, so it reads right on every row: `EventName != ''` finds events, `GROUP BY EventName` counts them by name.",
		"`DroppedAttributesCount` (Nullable UInt32) is how many attributes the SDK left off the record at its limits. 0 is none dropped, NULL is unknown: a row stored before the column, or a self-managed cluster the gateway does not write it to. Count truncated records with `DroppedAttributesCount > 0`, which skips NULL.",
		"`DeploymentEnv` (LowCardinality String) is the deployment environment, '' where the resource names none. It is computed from `ResourceAttributes['deployment.environment.name']`, then `ResourceAttributes['deployment.environment']`, so it reads right on every row. Filter with `DeploymentEnv = 'production'`: records stored since the column was added do not read the attribute map for it, older ones still do. It exists from migration 0089 (Maple Local schema v81); a self-managed cluster below it has no such column, so read the two attributes there.",
		"`ObservedTimestamp`, `EventName` and `DroppedAttributesCount` exist from migration 0085 (Maple Local schema v77). A self-managed cluster below it has no such columns: a query that names one fails, it does not read NULL. Read the event name as `LogAttributes['event.name']` there.",
		"Sorting key: `(OrgId, toStartOfFiveMinutes(Timestamp), ServiceName, Timestamp)`: use `$__timeFilter(Timestamp)` and `ServiceName = '…'`. Partitions are daily on `TimestampTime` (DateTime), so a hand-written bound on `Timestamp` alone reads every retained day. Keep that bound and add `TimestampTime >= toDateTime(<start>) AND TimestampTime <= toDateTime(<end>)`, always with `>=` and `<=`: `TimestampTime` drops the fraction of a second that `Timestamp` (DateTime64, nanoseconds) keeps, so a copied `>` loses rows.",
	],
	traces: [
		"`StatusCode` values are Title Case: 'Ok', 'Error', 'Unset'. Filter with `StatusCode = 'Error'` (NOT `'ERROR'`).",
		"`SpanKind` values are Title Case: 'Internal', 'Server', 'Client', 'Producer', 'Consumer'.",
		"`Duration` is in NANOSECONDS (UInt64). Divide by 1e6 for milliseconds, 1e9 for seconds.",
		"`SpanAttributes` and `ResourceAttributes` are `Map(LowCardinality(String), String)` — access with `SpanAttributes['http.route']`; missing keys return '' not NULL.",
		"`SampleRate` defaults to 1.0; multiply counts by `SampleRate` for unbiased throughput estimates.",
		"Span events are index-aligned arrays: element i of `EventsTimestamp`, `EventsName` and `EventsAttributes` (one Map per event) is one event. One row per event: `SELECT TraceId, SpanId, EventTime, EventName, EventAttrs['exception.type'] FROM traces ARRAY JOIN EventsTimestamp AS EventTime, EventsName AS EventName, EventsAttributes AS EventAttrs WHERE $__orgFilter AND $__timeFilter(Timestamp) AND EventName = 'exception'`. Exceptions are already unwrapped in `error_events`.",
		"Span links are index-aligned arrays too: `LinksTraceId`, `LinksSpanId`, `LinksTraceState` and `LinksAttributes`, one element per span this one points at (a batch consumer linking each producer). One row per link: `SELECT TraceId, SpanId, LinkedTraceId, LinkedSpanId, LinkAttrs FROM traces ARRAY JOIN LinksTraceId AS LinkedTraceId, LinksSpanId AS LinkedSpanId, LinksAttributes AS LinkAttrs WHERE $__orgFilter AND $__timeFilter(Timestamp)`.",
		"ARRAY JOIN returns no row for a span whose arrays are empty (most spans); LEFT ARRAY JOIN keeps it.",
		"`ScopeName` / `ScopeVersion` are the instrumentation library that made the span (`@opentelemetry/instrumentation-http`, `effect`), '' where the SDK names none.",
		"`TraceState` is the span's W3C `tracestate` header as one string, '' on most spans. `SampleRate` already reads its `th:` sampling threshold.",
		"`ResourceSchemaUrl` / `ScopeSchemaUrl` are the semantic-convention schema URL the SDK declared for the resource and the scope (`https://opentelemetry.io/schemas/1.27.0`), often ''.",
		"`DroppedAttributesCount`, `DroppedEventsCount` and `DroppedLinksCount` (Nullable UInt32) are how many attributes, events and links the SDK left off the span at its limits: the stored span is incomplete where one is above 0. 0 is none dropped, NULL is unknown (a row stored before the columns, or a self-managed cluster the gateway does not write them to), and `> 0` skips NULL.",
		"`Flags` (Nullable UInt32) is the span's OTLP flags: the W3C trace flags in the low byte (`bitAnd(Flags, 1) = 1` is sampled), `bitAnd(Flags, 256) != 0` says the next bit is meaningful and `bitAnd(Flags, 512) != 0` then says the parent span is in another process. NULL as for the dropped counts.",
		"`DeploymentEnv` (LowCardinality String) is the deployment environment, '' where the resource names none. It is computed from `ResourceAttributes['deployment.environment.name']`, then `ResourceAttributes['deployment.environment']`, so it reads right on every row. Filter with `DeploymentEnv = 'production'`: spans stored since the column was added do not read the attribute map for it, older ones still do. It exists from migration 0088 (Maple Local schema v80); a self-managed cluster below it has no such column, so read the two attributes there.",
		"`Flags` and the three dropped counts exist from migration 0085 (Maple Local schema v77). A self-managed cluster below it has no such columns: a query that names one fails, it does not read NULL.",
		"Sorting key: `(OrgId, ServiceName, toStartOfFiveMinutes(Timestamp), TraceId)` — filter on `ServiceName` and a `Timestamp` window first.",
		"To read whole traces by id, seek them through `trace_index`: `(ServiceName, toStartOfFiveMinutes(Timestamp), TraceId) IN (SELECT ServiceName, Bucket, TraceId FROM trace_index WHERE OrgId = … AND TraceId IN (…))`. A bare `TraceId = …` probes every daily partition.",
		"Before scanning raw spans, check the rollups: per-service requests, errors and latency are in `service_overview_minutely` / `service_overview_hourly`, per span name in `service_operations_minutely` / `service_operations_hourly`, per HTTP route and status in `service_endpoint_details_hourly`, agent spans in `ai_trace_index`. Raw `traces` reads of the attribute maps run out of time past about a day without a `ServiceName` filter.",
	],
	ai_trace_index: [
		"GenAI agent spans ONLY (every row carries a non-empty `VendorId`), with the `maple_ai.*` identity pre-extracted to plain columns. ALWAYS prefer this over `traces` + `mapContains(SpanAttributes, 'maple_ai.…')` for finding agent traces/sessions — the raw-traces scan reads the full attribute Map per span and times out on day-plus windows.",
		"`SessionId` is '' on most rows: vendors stamp the session key only on turn-owning spans. Resolve a trace's session as `max(SessionId) GROUP BY TraceId`, and treat a trace whose max is '' as a sessionless single-trace session.",
		"`DeploymentEnv`, `Model`, `AgentName` and `ToolName` are the span's environment and GenAI identity; `Model`, `AgentName` and `ToolName` are stamped by the ingest gateway (`maple_ai.model`, `maple_ai.agent.name`, `maple_ai.tool.name`), which reads every dialect (`gen_ai.*`, Vercel AI SDK `ai.*`, OpenInference `llm.*`/`tool.*`). '' where the span carries no such fact — a chat span has no tool. Filter and facet on these here rather than on `traces` attributes.",
		"`IsLlmCall`, `IsToolCall`, `IsError` (UInt8 flags), `Tokens`, `Cost` (Float64) are the span's kind, failure and usage as the ingest gateway stamped them (`maple_ai.llm_call`, `maple_ai.tool_call`, `maple_ai.error`, `maple_ai.usage.*`); a tool call paused for a human's approval is no call until it runs, so its paused copy has `IsToolCall` 0; `SpanId`/`ParentSpanId`/`Duration` are its own. `Tokens` is the sum of the five disjoint buckets the gateway normalised into `maple_ai.usage.*` — a prompt figure that already contains its cached tokens (OpenAI, OpenRouter, Gemini) or a completion figure that contains its reasoning is NOT double counted, so it can read below `input + cache_read + output + reasoning` summed off the raw `gen_ai.usage.*` attributes. Only the model-call span carries usage, so sum per session here for calls, failures, tokens and cost.",
		"`VendorVersion` (LowCardinality String) is the framework's version beside `VendorId`, and `InputTokens`, `CacheReadTokens`, `CacheWriteTokens`, `OutputTokens`, `ReasoningTokens` (Float64) are the disjoint split of `Tokens`, read from the gateway's normalised `maple_ai.usage.*`.",
		"`ErrorType` (LowCardinality String, `error.type`), `StatusMessage` and `ToolDescription` (`gen_ai.tool.description`, tool spans only) are the span's own failure reason and tool documentation, truncated at insert. Group failures by `ErrorType` here rather than reading `traces` for it. `FailedToolCallResult` (String) is a failed tool call's result, where many frameworks put the error — '' on every other row — and `ErrorFingerprint` (UInt64, select it as `toString(ErrorFingerprint)`) groups failures by that result, else the status message, with volatile values redacted; 0 on rows that did not fail.",
		"Holds only the agent spans, and only their identity — for every span of a detected trace, or for anything it does not carry (`StatusCode`, the tool call's arguments and result, `gen_ai.usage.*` per key), collect `TraceId`s here first, then read their spans from `traces` through `trace_index` (see the `traces` notes) AND a `Timestamp` window.",
		"Sorting key: `(OrgId, Timestamp, TraceId)`; filled forward by its MV, so windows predating the cluster's schema apply under-report.",
	],
	trace_index: [
		"Where each trace's spans live in `traces`: one row per (TraceId, ServiceName, 5-minute `Bucket`), with `MinTimestamp`/`MaxTimestamp` of the spans in that bucket. No span data; use it to locate traces, then read `traces`.",
		"A trace's time range: `SELECT min(MinTimestamp), max(MaxTimestamp) FROM trace_index WHERE OrgId = … AND TraceId = … GROUP BY TraceId`.",
		"`SpanCount` is the row's spans and `HasRoot` is 1 when one of them is the trace's root (`ParentSpanId = ''`). Per trace: `sum(SpanCount)` spans, and `max(HasRoot) = 0` means no root span is stored. `AllSpansCounted` is 1 on a row whose spans were all counted and 0 on one written before these columns existed, also after it merged with a newer row: the trace is then unknown, so keep only traces with `min(AllSpansCounted) = 1`.",
	],
	span_links: [
		"One row per span link, keyed by the span the link points AT: `LinkedTraceId` / `LinkedSpanId` are the link's target, `TraceId` / `SpanId` the span that carries the link, with its `ServiceName`, `SpanName`, `SpanKind` and start `Timestamp`. At most 128 links a span.",
		"Which spans link to a trace: `SELECT TraceId, SpanId, ServiceName, SpanName FROM span_links WHERE OrgId = … AND LinkedTraceId = …` (add `AND LinkedSpanId = …` for one span). A span's own links, with their attributes, are the `Links*` arrays on its `traces` row.",
		"Sorting key: `(OrgId, LinkedTraceId, LinkedSpanId, Timestamp)`. Filled forward by its view, so links recorded before the cluster's schema apply are missing.",
	],
	ai_evaluations: [
		"LLM evaluation scores, one row per score: the OTel `gen_ai.evaluation.result` event from log records and span events. `TraceId`/`SpanId` are the span the score GRADES; join to `ai_trace_index` on them for the model and agent. For the session, use the score's `SessionId` when `Scope` is 'session'; otherwise resolve `max(SessionId) GROUP BY TraceId` over `ai_trace_index`, because the graded span's row can have an empty `SessionId`.",
		"`Name` is the evaluator (`gen_ai.evaluation.name`). `ScoreValue` is only meaningful where `HasScore = 1`; `Verdict` is 'pass'/'fail' read from `ScoreLabel`, '' when the label says neither. Pass rate = `countIf(Verdict = 'pass') / countIf(Verdict != '')`.",
		"`Scope` is 'span', 'trace' or 'session' (session scores carry `SessionId`); `Source` is who wrote it ('otel' unless the emitter set `maple_ai.evaluation.source`); `ErrorType` non-empty means the evaluation itself failed, not the graded call.",
		"Sorting key: `(OrgId, Name, Timestamp)` with a bloom index on `TraceId`; 90-day TTL, longer than `traces`, so an old score's trace may be gone.",
	],
	ai_crawler_requests: [
		"Server spans whose user agent names an AI crawler (GPTBot, OAI-SearchBot, ChatGPT-User, ClaudeBot, Claude-SearchBot, Claude-User, PerplexityBot, Meta-ExternalAgent, Bytespider, CCBot, Amazonbot, ...), with `Crawler` (display name), `Host`, `Path` (no query string) and `HttpStatus` pre-extracted. ALWAYS prefer this over `traces` + `SpanAttributes['user_agent.original']`, which times out past about two days.",
		"One row per SPAN: a proxied request has several Server spans in one trace, so count requests as `uniq(TraceId)`, never `count()`.",
		"Scanners borrow crawler user agents and mostly get 404s: count pages actually read with `HttpStatus < 400` (0 means the span carried no status).",
		"Sorting key: `(OrgId, Timestamp, TraceId)`; filled forward by its MV from migration 0033, never backfilled.",
	],
	scanner_requests: [
		"Server spans that probe for something an application should not serve (`.env`, `.git/`, `/actuator/env`, `phpinfo`, path traversal, `/phpmyadmin`, WordPress paths, known exploit paths) or whose user agent names a scanning tool (ZGrab, Nuclei, Masscan, sqlmap, Censys, ...). ALWAYS prefer this over `traces` + `SpanAttributes['url.path']` for scanner activity.",
		"`Signature` is the matched path token ('' when only the user agent matched), `Scanner` the tool's name ('' when only the path matched); `Host`, `Path` (no query string), `HttpStatus` (0 = no status), `ClientAddress` and `UserAgent` (cut to 256 characters) are pre-extracted.",
		"One row per SPAN: count requests as `uniq(TraceId)`. A probe that answered 2xx on a secrets, source-control or debug signature is the one to look at.",
		"Sorting key: `(OrgId, Timestamp, TraceId)`; filled forward by its MV from migration 0050, never backfilled.",
	],
	service_runtimes_hourly: [
		"Span counts per (hour, service, environment, `RuntimeName`, `RuntimeVersion`, `ExecutableName`, `SdkLanguage`, `SdkName`, `SdkVersion`), from the resource attributes `process.runtime.*`, `process.executable.name` and `telemetry.sdk.*`. Bun and Deno under the stock OTel JS SDK report `RuntimeName = 'nodejs'` and differ only by `ExecutableName`. '' where the service sets none. Values cut to 64 characters.",
		"SummingMergeTree: always `sum(SpanCount)`. Sorting key: `(OrgId, Hour, ServiceName, DeploymentEnv, RuntimeName, RuntimeVersion, ExecutableName, SdkLanguage, SdkName, SdkVersion)`; filled forward from migration 0050.",
	],
	ci_runs: [
		"One row per CI workflow run attempt: the root span of a `github-actions` trace, with `Owner`, `Repository`, `Pipeline` (workflow name), `Result` (success, failure, timeout, error, cancellation, skip), `Branch`, `Revision`, `PullRequest` (0 = none) and `Attempt` pre-extracted. ALWAYS prefer this over `traces` + `SpanAttributes['cicd.pipeline.*']`.",
		"`Duration` is NANOSECONDS. Leave out `Result = 'skip'` for durations and success rates: a skipped run did nothing.",
		"Keeps 365 days, past the 30-day raw trace its `TraceId` links to. Sorting key: `(OrgId, Timestamp, TraceId)`.",
	],
	ci_jobs: [
		"One row per CI job (a child of a run span; steps and runner waits are not included), with `Job`, `Result`, `QueueMs` (wait for a runner), `RunnerName`, `RunnerLabels` and `FailureReason` pre-extracted. Join to `ci_runs` on `TraceId`.",
		"`Duration` is NANOSECONDS and includes the queue wait. A skipped job, or one cancelled before a runner took it (`Duration = 0`), never ran.",
		"Keeps 365 days. Sorting key: `(OrgId, Timestamp, TraceId)`.",
	],
	service_endpoint_details_hourly: [
		"`HttpStatusCode` is a String: compare it as text (`HttpStatusCode = '500'`) or convert it (`toUInt16OrZero(HttpStatusCode) >= 500`).",
		"HTTP Server spans with a response status, one row per (service, hour, env, normalized `SpanName` = `METHOD /route`, `HttpStatusCode`, `ErrorType` = `error.type`). ALWAYS prefer this over `traces` + `SpanAttributes['http.response.status_code']` for per-endpoint status, error-type, latency, body-size and user-agent breakdowns.",
		"Aggregate state columns: merge `DurationQuantiles` with `quantilesTDigestMerge(0.5, 0.95, 0.99)` (NANOSECONDS), `BodySizeQuantiles` with `quantilesTDigestIfMerge(0.5, 0.95, 0.99)` (bytes), `UserAgents` with `approx_top_kMerge(10)`, and `SlowestTraceId`/`SlowestTimestamp`/`SlowestBodySize` with `argMaxMerge` (`SlowestBodySize` -1 = no body size). Sum `SpanCount`/`EstimatedSpanCount`/`BodyCount`.",
		"Keeps 90 days at hour grain. Sorting key: `(OrgId, ServiceName, Hour, DeploymentEnv, SpanName, HttpStatusCode, ErrorType)`.",
	],
	infra_metrics_hourly: [
		"One row per infra series (`MetricType` 'sum' or 'gauge', `MetricName`, `Resource`, `Point`) and `Hour` of the host (`system.*`), Kubernetes (`k8s.*`) and docker (`container.*`) metrics the infra pages read. `Resource` and `Point` are `ResourceAttributes` and `Attributes` cut to the keys those pages use (`host.name`, `k8s.pod.name`, `state`, `mountpoint`...); the per-core `cpu` attribute is dropped. ALWAYS prefer this over `metrics_sum` / `metrics_gauge` for these metrics over more than a few hours.",
		"Sum `Total` and `Samples` (a mean is `sum(Total) / sum(Samples)`), `max(Peak)`, `min(Floor)`, `min(FirstSeen)`, `max(LastSeen)`; `argMaxMerge(Latest)` / `argMinMerge(Earliest)` give a series' last and first value.",
		"Keeps 90 days at hour grain: snap range bounds with `toStartOfHour`. Sorting key: `(OrgId, MetricName, Hour, MetricType, Resource, Point)`.",
	],
	gcp_metrics_hourly: [
		"One row per Google Cloud series (`MetricType` 'sum' or 'gauge', `MetricName`, `ServiceName`, `Resource`, `Attributes`) and `Hour` of the poller's `gcp.*` metrics. `Resource` is `ResourceAttributes` cut to what names a workload (`cloud.account.id`, `cloud.region`, `k8s.container.name`...). ALWAYS prefer this over `metrics_sum` / `metrics_gauge` for `gcp.*` metrics over more than a few hours. The per-statement metrics (`gcp.cloud_sql.query.statement.*`) are not in it: read those from the raw tables.",
		"Sum `Total` and `Samples`: a counter reads as `sum(Total)`, a gauge as the mean `sum(Total) / sum(Samples)`. `gcp.cloud_sql.postgresql.connection.count` is one series per database (`Attributes['gcp.metric.labels.database']`): over all of them its mean is `sum(Total) / uniqIfMerge(DatabaseMinutes)`.",
		"Keeps 90 days at hour grain: snap range bounds with `toStartOfHour`. Sorting key: `(OrgId, MetricType, MetricName, Hour, ServiceName, Resource, Attributes)`.",
	],
	span_calls_hourly: [
		"One row per series and `Hour` of the span-metrics calls counter (`traces.span.metrics.calls`, `span.metrics.calls`, `calls`). `IsDelta = 1`: `sum(Total)` is the hour's calls. `IsDelta = 0` is a running total: never add its values, take `argMaxMerge(LastValue) - argMinMerge(FirstValue)` per series (the hash columns and `CounterStart`).",
		"That difference leaves out what arrived between two hours; for exact calls over a few hours read `metrics_sum`. Keeps 90 days at hour grain: snap range bounds with `toStartOfHour`. Sorting key: `(OrgId, MetricName, Hour, ServiceName, ServiceNamespace, SpanKind, ScopeHash, AttributesHash, ResourceHash, IsDelta, CounterStart, RetentionDays)`.",
	],
	aws_metrics_hourly: [
		"One row per AWS series (`MetricType` 'sum' or 'gauge', `MetricName`, `ServiceName`, `Attributes`, `CloudRegion`, `CloudAccountId`) and `Hour` of the CloudWatch stream's `aws.*` metrics. ALWAYS prefer this over `metrics_sum` / `metrics_gauge` for `aws.*` metrics over more than a few hours.",
		"Sum `Total` and `Samples` (a gauge's mean is `sum(Total) / sum(Samples)`), `max(Peak)`, `max(LastSeen)`.",
		"Keeps 90 days at hour grain: snap range bounds with `toStartOfHour`. Sorting key: `(OrgId, MetricType, MetricName, Hour, ServiceName, Attributes, CloudRegion, CloudAccountId)`.",
	],
	user_activity_hourly: [
		"One row per (`ServiceNamespace`, `UserId`, `Hour`, `ServiceName`) of spans and logs carrying `user.id` (else `enduser.id`). ALWAYS prefer this over `traces` + `SpanAttributes['user.id']` for per-user request, error and log counts.",
		"Sum `SpanCount`, `ErrorSpanCount`, `RequestCount` (entry-point spans), `FailedRequestCount`, `LogCount`, `WarnLogCount`, `ErrorLogCount`; `min(FirstSeen)` / `max(LastSeen)`. Merge `TraceIds` / `SessionIds` with `uniqIfMerge`, `RequestDurationQuantiles` with `quantilesTDigestIfMerge(0.5, 0.95)` (NANOSECONDS), `TopRoutes` with `approx_top_kMerge(10)` (drop the '' entry).",
		"Keeps 90 days at hour grain: snap range bounds with `toStartOfHour`. Sorting key: `(OrgId, ServiceNamespace, UserId, Hour, ServiceName)`.",
	],
	user_activity_daily: [
		"`user_activity_hourly` at UTC-day grain, kept 365 days: one row per (`ServiceNamespace`, `UserId`, `Day`, `ServiceName`). Use it for per-user trends older than 90 days.",
		"Sum `RequestCount`, `FailedRequestCount`, `ErrorSpanCount`, `LogCount`, `ErrorLogCount`; merge `SessionIds` with `uniqIfMerge`. No names, emails, routes or latency: read those from `user_activity_hourly`.",
		"Snap range bounds with `toStartOfDay`. Sorting key: `(OrgId, ServiceNamespace, UserId, Day, ServiceName)`.",
	],
	user_active_days: [
		"The UTC days each end user was active on: one row per (`Month`, `Origin`, `ServiceNamespace`, `ServiceName`, `UserId`), where bit n of `Days` is day n + 1 of `Month`. `Origin` is 'telemetry' (spans and logs carrying `user.id`) or 'events' (product events, which name a service and no namespace). ALWAYS prefer this for active users, retention and churn over more than a few days.",
		"Merge `Days` with `groupBitOr`. A user's days are `arrayMap(i -> toDate(Month, 'UTC') + toUInt16(i), bitPositionsToArray(Days))`, a count of them `bitCount(Days)`. Holds no counts, names or emails.",
		"Keeps 400 days at month grain: snap range bounds with `toStartOfMonth`. Sorting key: `(OrgId, Month, Origin, ServiceNamespace, ServiceName, Bucket, UserId)`. `Bucket` is `cityHash64(UserId) % 1024`: on an org with millions of users read `Bucket < k` (a k/1024 share of its users, each with all of its days) and scale the counts by 1024 / k.",
	],
	service_operations_hourly: [
		"One row per (service, env, hour, `SpanName`). Sum `SpanCount` / `ErrorCount`; p50 / p95 in NANOSECONDS are `quantilesTDigestMerge(0.5, 0.95)(DurationQuantiles)[1]` / `[2]`.",
		"No `CommitSha`, `ServiceNamespace`, `SpanKind` or attributes here: per-commit numbers are in `service_overview_hourly`.",
		"The count column is `SpanCount` (no `Count`) and the time column is `Hour` (no `Timestamp`). `DurationQuantiles` is an aggregate state: never `SELECT *`.",
	],
	service_operations_minutely: [
		"`service_operations_hourly` at minute grain (`Minute`), 90-day TTL. Same columns and the same `quantilesTDigestMerge(0.5, 0.95)(DurationQuantiles)` merge; no `CommitSha`.",
	],
	service_overview_hourly: [
		"One row per (service, hour, env, namespace, `CommitSha`) of entry-point spans. Sum `SpanCount` / `ErrorCount`; p50 / p95 / p99 in NANOSECONDS are `quantilesTDigestMerge(0.5, 0.95, 0.99)(DurationQuantiles)[1]` / `[2]` / `[3]`.",
		"No `SpanName`: per-operation numbers are in `service_operations_hourly`. `CommitSha` is `vcs.ref.head.revision`.",
	],
	service_overview_minutely: [
		"`service_overview_hourly` at minute grain (`Minute`), 90-day TTL, with the same columns and `quantilesTDigestMerge(0.5, 0.95, 0.99)(DurationQuantiles)` merge.",
	],
	service_overview_spans: [
		"Pre-materialized projection of entry-point spans only (Server/Consumer kinds + root spans). Use for per-service request count, error rate, p50/p95/p99 latency.",
		"`Duration` is NANOSECONDS — divide by 1e6 for ms.",
		"`StatusCode` is Title Case: 'Ok', 'Error', 'Unset'.",
		"Does NOT include `SpanAttributes`/`ResourceAttributes` — query `traces` if you need attribute access.",
		"`SpanKind` ('Server', 'Consumer', or another kind for a root span) and `IsRoot` (UInt8) say why a row is an entry point; filter on them to split request traffic from consumers or background roots. Both are ''/0 on rows materialized before migration 0037 (the table keeps 30 days).",
	],
	trace_list_mv: [
		"One row per trace: its ROOT span only, so there is no `ParentSpanId` (every row would be '') and no child spans.",
		"No attribute maps: the HTTP attributes are extracted to `HttpRoute`, `HttpMethod` and `HttpStatusCode`. Read `HttpRoute`, never `SpanAttributes['http.route']`.",
		"`HttpStatusCode` is a String ('' when the root span had none): compare `HttpStatusCode >= '500'` or `toUInt16OrZero(HttpStatusCode) >= 500`, not `HttpStatusCode >= 500`.",
	],
	error_events: [
		"No `SpanName`, `SpanAttributes` or `ResourceAttributes`: the stack is `ExceptionStacktrace`, the environment `DeploymentEnv`, the version `ServiceVersion`. Join `traces` on `TraceId`/`SpanId` for anything else.",
		"Per-error-occurrence rows with the OTel `exception` event unwrapped — surfaces `ExceptionType`, `ExceptionMessage`, `ExceptionStacktrace`, and a stable `FingerprintHash` for grouping.",
		"Use `FingerprintHash` to group occurrences into issues; `(OrgId, FingerprintHash, Timestamp)` is the sort key.",
	],
	metrics_sum: [
		"Cumulative or delta counter metrics. Use `rate(Value) OVER (PARTITION BY MetricName ORDER BY TimeUnix)` for rate-of-change when `IsMonotonic=1`.",
		"Cumulative rows (temporality 2) carry a running total in every point, so never `sum(Value)` across points: take `max(Value) - min(Value)` per series, or the window function above.",
		"`Attributes` is a Map — filter with `Attributes['service.name']`.",
		"Check `AggregationTemporality` before choosing an aggregation: delta rows (temporality 1) already carry the per-interval increment, so `sum(Value)` per bucket is exact and a rate/lag reconstruction would double-difference them. Only cumulative rows (temporality 2) need the window function above.",
		"`maple_ingest_org_bytes_total` / `maple_ingest_org_items_total` are delta counters written under Maple's internal org, carrying `Attributes['org_id']` (the *tenant* org whose data was ingested) and `Attributes['signal']` ('logs' | 'traces' | 'metrics'). Bytes are the real decoded payload size metered to billing — divide by 1e9 for GB. Sum them; never rate them.",
		"An `Attributes['otel.metric.overflow'] = 'true'` datapoint means the SDK exceeded its per-interval series limit and collapsed the excess — per-org attribution is incomplete for that interval, so surface it rather than silently including it in a total.",
		exemplarNote("metrics_sum"),
	],
	metrics_gauge: [
		"Point-in-time numeric values. Aggregate with avg/min/max/last over time buckets.",
		exemplarNote("metrics_gauge"),
	],
	metric_catalog: [
		"Where to discover metrics: one row per (`Hour`, `MetricType`, `ServiceName`, `MetricName`). `MetricType` is 'sum', 'gauge', 'histogram' or 'exponential_histogram', and names the table holding the points: `metrics_<MetricType>`.",
		"One line per metric: `SELECT MetricName, MetricType, anyLast(MetricUnit), anyLast(MetricDescription), max(IsMonotonic), sum(DataPointCount), max(LastSeen) FROM metric_catalog WHERE $__orgFilter AND Hour >= toStartOfHour($__startTime) AND Hour <= $__endTime GROUP BY MetricName, MetricType`. `IsMonotonic` is 1 for a counter (sum metrics only).",
		"`Temporalities` is a bit mask of the aggregation temporalities the metric reported with that hour: 1 delta, 2 cumulative, 3 both (it switched). Merge with `groupBitOr(Temporalities)`. 0 is a gauge, or an hour written before the column existed: the metric's own table names the temporality of each of its points for those.",
		"Keeps 90 days at hour grain: `Hour` is the top of the hour, so snap the window start with `toStartOfHour` as above or a window inside one hour reads empty. list_metrics reads it without SQL.",
	],
	metric_resources: [
		"One row per resource that reported metrics and 5-minute `Bucket`: `ServiceName`, the whole `ResourceAttributes` map, and the datapoint attributes `Job` and `Instance` (set on scraped targets). Prefer it over the `metrics_*` tables to list which services, hosts or pods report metrics, or when one last did.",
		"Aggregate: `sum(Samples)` (points reported), `min(FirstSeen)`, `max(LastSeen)`. No metric names: `metric_catalog` has those. Holds rows only from the day the rollup went live; `min(FirstInsertedAt)` is when.",
		"Keeps a bucket as long as the metric points it came from (`RetentionDays`, 90 days by default). Sorting key: `(OrgId, toStartOfHour(Bucket), ServiceName, Job, Instance, ResourceAttributes, Bucket)`: filter on a `Bucket` window whose start is snapped, `Bucket >= toStartOfFiveMinutes($__startTime) AND Bucket <= $__endTime`, or a window inside one bucket reads empty. The first and last bucket can hold reports from just outside the window.",
	],
	product_events: [
		"Event properties live in `Attributes` (Map(String, String)), read with `Attributes['plan']`. There is no `Properties` column.",
		"Keys starting `$set.`, `$set_once.`, `$unset.` (and `$group_` of each) are person and group property writes, not event properties: read the result from `person_properties`.",
	],
	person_properties: [
		"User (`Kind = 'user'`, `Id` = UserId) and group (`Kind = 'group'`, `Id` = GroupId) properties, from `identify()` traits and property writes on events and spans. One logical row per (`Kind`, `Id`, `Key`) spread over unmerged parts: always GROUP BY `Kind, Id, Key`.",
		`A key's current value: \`${Str.replace(/\s+/g, " ")(PERSON_PROPERTY_VALUE_SQL)}\`; NULL means unset. \`SetValue\` / \`OnceValue\` are aggregate states: never \`SELECT *\`.`,
		"Join it to `product_events` on `UserId = Id` (or `GroupId = Id` for groups), pinning `Kind` and `Key` first: sorting key `(OrgId, Kind, Key, Id)`. Values are current, not as of the event.",
	],
	metrics_histogram: [
		"One row per datapoint of an explicit-bucket histogram: `Count`, `Sum`, `Min` / `Max` (Nullable) and the buckets. `ExplicitBounds` holds N upper edges and `BucketCounts` N + 1 counts (arrays are 1-based): `BucketCounts[1]` counts the values up to and including `ExplicitBounds[1]`, `BucketCounts[i]` those above `ExplicitBounds[i - 1]` up to and including `ExplicitBounds[i]`, and the last element everything above the top edge.",
		"`AggregationTemporality` is 1 (delta: each point holds its own interval, so points add up) or 2 (cumulative: each point is a running total since `StartTimeUnix`, so never sum across points).",
		"Percentiles: the values are already bucketed, so `quantile*()` over these rows is wrong. Without SQL, query_data (source=metrics, metric_type=histogram, metric=p95) or query_promql (`histogram_quantile(0.95, sum by (le) (rate(<name>_bucket[5m])))`, with the PromQL name list_metrics shows) handle both temporalities and interpolate inside the bucket.",
		"By hand, for delta points only, a percentile is the upper edge of the first bucket whose running total reaches it: `SELECT arrayFirstIndex(c -> c >= 0.95 * arraySum(counts), arrayCumSum(counts)) AS bucket, if(bucket > length(ExplicitBounds), NULL, ExplicitBounds[bucket]) AS p95 FROM (SELECT ExplicitBounds, sumForEach(BucketCounts) AS counts FROM metrics_histogram WHERE $__orgFilter AND $__timeFilter(TimeUnix) AND MetricName = '…' AND AggregationTemporality = 1 GROUP BY ExplicitBounds HAVING arraySum(counts) > 0)`. A NULL p95 means the top, unbounded bucket (a 0 is a real edge at zero), and the HAVING drops groups with no observations. Cumulative points need each series' increase over the window first (and restarts reset it): use the tools above.",
		exemplarNote("metrics_histogram"),
	],
	metrics_exponential_histogram: [
		"One row per datapoint of a base-2 exponential histogram: `Count`, `Sum`, `Min` / `Max` (Nullable) and buckets with no stored edges. `Scale` sets the resolution: edges are powers of `base = 2^(2^-Scale)` (Scale 3 gives base 1.09). `PositiveBucketCounts[i]` (1-based) counts the values above `base^(PositiveOffset + i - 1)` up to and including `base^(PositiveOffset + i)`; `NegativeOffset` / `NegativeBucketCounts` do the same for negative values by magnitude, and `ZeroCount` counts the values the producer rounded to zero: those within its zero threshold, which is not stored, so the count can include small nonzero values.",
		"Upper edges of the positive buckets: `arrayMap(i -> pow(2, pow(2, -Scale) * (PositiveOffset + i)), arrayEnumerate(PositiveBucketCounts))`. `Scale` and the offsets change between datapoints, so never add bucket arrays across rows as they are.",
		"`AggregationTemporality` is 1 (delta) or 2 (cumulative, a running total: never sum across points). For percentiles use query_data (source=metrics, metric_type=exponential_histogram, metric=p95), which merges the buckets across scales.",
		exemplarNote("metrics_exponential_histogram"),
	],
	profiles: [
		"Continuous profiling: one row per distinct call stack, linked span and sample attribute set per exported profile, with the producer's samples of that group summed into `Value` (`Samples` says how many). One stack can span several rows, so count stacks with `uniqExact(StackHash)`, not rows. `SampleType` is what was measured ('cpu', 'wall', 'alloc_space', 'alloc_objects', or the producer's own name) and `SampleUnit` its unit ('nanoseconds', 'bytes', 'count'): pin one `SampleType` before summing `Value`.",
		"`Frames` is the stack, root first, so the function that was running is `Frames[-1]`; `FrameFiles` ('' if unknown) and `FrameLines` (0 if unknown) are index-aligned with it. Top functions by their own time: `SELECT Frames[-1] AS Function, sum(Value) AS Total FROM profiles WHERE $__orgFilter AND $__timeFilter(Timestamp) AND ServiceName = '…' AND SampleType = 'cpu' GROUP BY Function ORDER BY Total DESC LIMIT 20`. profile_hotspots does this without SQL.",
		"`TraceId` / `SpanId` are the span the stack ran under, '' on most rows (only when the producer linked one): filter `SpanId != ''`, then join `traces` on both. `DurationNano` is the length of the profile's window.",
		"`ServiceVersion` and `Environment` are plain columns, so no attribute Map read is needed for them. `StackHash` is a UInt64: select it as `toString(StackHash)`.",
	],
	attribute_keys_hourly: [
		"The time column is `Hour` (a top-of-hour DateTime), NOT `Timestamp`. Use `$__timeFilter(Hour)` and snap range bounds with `toStartOfHour`.",
		"The count column is `UsageCount` (SimpleAggregateFunction(sum, UInt64)) — aggregate with `sum(UsageCount)`. There is no `Count` column.",
		"There is NO `ServiceName` column: this rollup is per (org, scope, hour, key) only, so attribute keys cannot be split by service here. Query `traces` / `logs` directly for a per-service breakdown.",
		"`AttributeScope` values are lowercase: 'span' and 'resource' (a trace's span and resource attributes), 'log' and 'log_resource', 'metric' (datapoint attributes of every metric type) and 'metric_resource'. Filter with `AttributeScope = 'span'` (NOT 'Span'). Hours from before 'log_resource' and 'metric_resource' existed hold trace resources only.",
		"Sorting key: `(OrgId, AttributeScope, Hour, AttributeKey)` — filtering on `AttributeScope` first is what makes this table fast.",
	],
	attribute_values_hourly: [
		"Same shape as `attribute_keys_hourly` one level deeper, adding `AttributeValue`. Time column is `Hour`, count column is `UsageCount`, and there is no `ServiceName`.",
		"`AttributeScope` values are lowercase: 'span', 'resource' (trace resources), 'log', 'log_resource', 'metric', 'metric_resource'. 'log_resource' and 'metric_resource' hold no values for per-instance keys (`k8s.pod.name`, `k8s.pod.hostname`, `k8s.job.name`, `k8s.replicaset.name`, `container.name`, `process.creation.time`, `faas.instance`, and any key ending in `.uid`, `.ip`, `.mac`, `.pid`, `.parent_pid` or `.start_time`): read those from the signal's own table.",
		"Sorting key: `(OrgId, AttributeScope, AttributeKey, Hour, AttributeValue)` — pin `AttributeKey` to look up one key's values cheaply.",
	],
	service_usage: [
		"Hourly per-service rollup of STORED rows, 365-day TTL — far longer than the 30-day `logs`/`traces` retention, so it is the right table for long-range volume trends.",
		"`Hour` is a top-of-hour DateTime. Snap both range bounds to their hour floor (`toStartOfHour`) or sub-hour windows return no rows at all; this necessarily over-reports at the window edges.",
		"The `*SizeBytes` columns are STORAGE ESTIMATES, not measured bytes: the materialized views compute them as `length(Body) + 200` (logs), `length(SpanName) + 300` (spans), flat per-point constants (metrics) and `length(Frames) * 16 + 200` per stack row (profiles, `ProfileRowCount` / `ProfileSizeBytes`, 0 before migration 0068). They will NOT reconcile with an Autumn invoice and must never be presented as billed usage.",
		"For real billed bytes use `metrics_sum` / `maple_ingest_org_bytes_total`, which records the decoded payload size the gateway actually metered. Counts here are also post-sampling and post-drop, i.e. what was stored, not what was accepted.",
		"`TraceCount` counts stored SPANS (not distinct traces) and `LogCount` log records; there is no `SpanCount` column.",
		"Metric counts are split across four columns by point type (`SumMetricCount`, `GaugeMetricCount`, `HistogramMetricCount`, `ExpHistogramMetricCount`) — add all four for a total metric-point count.",
		"Has no `DeploymentEnv` dimension, so prod-vs-staging splits are impossible here; use `logs_aggregates_hourly` / `traces_aggregates_hourly` for that.",
	],
	source_usage_hourly: [
		"Hourly per-source rollup of STORED rows, keyed by `SourceId`, the public `src_…` id the ingest gateway stamps as `ResourceAttributes['maple_source_id']`. Rows without a source id are not counted here.",
		"`SpanCount`, `LogCount` and `MetricCount` (data points across every metric type) with `*SizeBytes` STORAGE ESTIMATES computed like `service_usage`'s; never present them as billed usage.",
		"Filled forward by its views from migration 0046, never backfilled, 90-day TTL.",
	],
	cost_daily: [
		"Time column: `Date`, midnight UTC of the usage day. Filter whole days: `Date >= toStartOfDay($__startTime) AND Date <= $__endTime`. The newest days are restated by the provider for days to weeks and carry `Estimated = 1` until final.",
		"Versions: each pull writes a source's whole day with one `IngestedAt`, and a restated day can drop keys an older pull still holds. Keep only each day's newest pull: `AND (SourceId, Date, IngestedAt) IN (SELECT SourceId, Date, max(IngestedAt) FROM cost_daily WHERE <the OrgId, SourceId and Date filters only> GROUP BY SourceId, Date)`, never argMax per key. Keep every other filter (region, service, ...) out of that subquery, or an older pull that still has the value comes back.",
		"Money: `BilledCost` is what the provider invoices; `EffectiveCost` spreads upfront commitments over their term; both in `Currency`, never converted. A sum is only meaningful within one `Currency`: group by it or filter on it, never add across. `Basis` is 'billed' (provider-reported money) or 'estimated' (usage times list price). Float64: round sums to cents for display.",
		"`CloudService` is the provider's own service name; `ServiceName` is the telemetry service the resource resolves to and is '' when none does. `Region` is '' or 'global' for charges with no region. `ResourceId` is '' unless the source supplies resource-level cost.",
		"`ChargeCategory` is 'none' on the zero row that only versions an empty day (exclude it from counts), 'tax' for tax, and 'unknown' where the provider does not split charge types: AWS rows net credits, refunds and commitment fees into their service. `AccountId` is the connected account: for an AWS management account, the charges of its member accounts are included and not split out.",
		"A disconnected source keeps its rows: the cost tools read only an org's active sources, so filter `SourceId` when a total must match them.",
		"Pulled into Maple's managed warehouse only: an org on its own ClickHouse reads it empty here.",
	],
	search_console_daily: [
		"Time column: `Date`, midnight UTC holding Google's Pacific day. Filter whole days: `Date >= toStartOfDay($__startTime) AND Date <= $__endTime`. Imports run through today, so the newest days are partial (Google reports with a 2 to 3 day lag): end windows at yesterday (Pacific) or earlier for complete days.",
		"`Grain` is 'site' (totals per Country/Device, Page and Query ''), 'page' (per Page; Country, Device and Query '') or 'query' (per Query, Page, Country and Device). Per-page Country/Device splits are not available: Google drops anonymized traffic when page is split by them. Each grain counts the same clicks again, so always filter one `Grain` and never sum across grains. The 'query' grain omits Google's anonymized queries, so it sums below 'site'.",
		"Versions: each import of a day writes the whole day of a grain with one `IngestedAt`, then one zero row per grain with `SearchType` 'web:complete' marking it complete. A re-import can drop keys an older one still holds, and one that failed part-way has no marker. Each day's newest complete import is `SELECT Date, argMax(IngestedAt, (SearchType = 'web:complete', IngestedAt)) AS newest FROM search_console_daily WHERE OrgId, SiteUrl, Grain and Date filters only, SearchType IN ('web', 'web:complete') GROUP BY Date` (markers hold '' in Page, Query, Country and Device, so never filter those there). Join it on Date, keep `SearchType = 'web' AND IngestedAt >= newest`, and take each key's `argMax(<metric>, IngestedAt)`: a merge can replace a complete import's row with a newer unfinished one.",
		"Average position is impression-weighted: `sum(PositionSum) / sum(Impressions)`, never `avg()`. CTR is `sum(Clicks) / sum(Impressions)`. Lower position is better.",
		"`SiteUrl` is the Search Console property (`sc-domain:example.com` or `https://example.com/`); `Page` is a full URL; `Country` is lowercase ISO 3166 alpha-3; `SearchType` is 'web' (or 'web:complete' on a marker row).",
		"Imported into Maple's managed warehouse only: an org on its own ClickHouse reads it empty here. search_console_queries and search_console_pages read it on any setup.",
	],
} satisfies Record<string, ReadonlyArray<string>>

interface ColumnInfo {
	readonly name: string
	readonly type: string
	readonly jsonPath?: string
}

export interface TableSummary {
	readonly name: string
	readonly description?: string
	readonly columnCount: number
	/** The column `$__timeFilter` belongs on; agents guess it wrong more than any other name. */
	readonly timeColumn?: string
}

const TIME_COLUMN_PREFERENCE = ["Timestamp", "Hour", "Minute", "TimeUnix", "StartTime"] as const

const timeColumnOf = (columnNames: ReadonlyArray<string>): string | undefined =>
	Option.getOrUndefined(Arr.findFirst(TIME_COLUMN_PREFERENCE, (name) => columnNames.includes(name)))

/** How to read each rollup engine; a plain read of one double counts or under-counts. */
const ENGINE_NOTES: ReadonlyMap<string, string> = new Map([
	[
		"SummingMergeTree",
		"SummingMergeTree: rows for one key may not be merged yet, so always `sum()` the count columns with GROUP BY rather than reading single rows.",
	],
	[
		"AggregatingMergeTree",
		"AggregatingMergeTree rollup: aggregate on read with GROUP BY, `sum()` for SimpleAggregateFunction(sum) columns and `-Merge` combinators (e.g. `quantilesMerge`) for AggregateFunction columns.",
	],
	[
		"ReplacingMergeTree",
		"ReplacingMergeTree: superseded versions of a row may still be present; take `argMax(col, Version)` per key. `FINAL` is refused on the managed warehouse, which reads every table through a per-org subquery.",
	],
])

const METRIC_TABLES = ["metrics_sum", "metrics_gauge", "metrics_histogram", "metrics_exponential_histogram"]

// Names agents reach for from other OTel schemas, mapped to Maple's table.
const TABLE_NAME_ALIASES: ReadonlyMap<string, ReadonlyArray<string>> = new Map([
	["otel_traces", ["traces"]],
	["otel_spans", ["traces"]],
	["spans", ["traces"]],
	["span", ["traces"]],
	["trace", ["traces"]],
	["span_events", ["traces"]],
	["exemplars", METRIC_TABLES],
	["otel_logs", ["logs"]],
	["log", ["logs"]],
	["metrics", METRIC_TABLES],
	["otel_metrics", METRIC_TABLES],
	["profile", ["profiles"]],
	["profiling", ["profiles"]],
	["pprof", ["profiles"]],
	["errors", ["error_events"]],
	["exceptions", ["error_events"]],
	["sessions", ["session_replays"]],
	["events", ["product_events"]],
	["persons", ["person_properties"]],
	["person", ["person_properties"]],
	["people", ["person_properties"]],
	["groups", ["person_properties"]],
])

/** Real tables an unknown table name most likely meant, best first; empty when nothing fits. */
export function suggestWarehouseTables(name: string): ReadonlyArray<string> {
	const known = new Set(Arr.map(listWarehouseTables(), (t) => t.name))
	const bare = Str.toLowerCase(Arr.lastNonEmpty(Str.split(".")(Str.replace(/[`"]/g, "")(name))))
	for (const candidate of [bare, Str.replace(/^otel_/, "")(bare)]) {
		if (known.has(candidate)) return [candidate]
		const aliases = TABLE_NAME_ALIASES.get(candidate)
		const aliased = aliases === undefined ? [] : Arr.filter(aliases, (t) => known.has(t))
		if (aliased.length > 0) return aliased
	}
	return []
}

export interface TableInfo extends TableSummary {
	readonly columns: ReadonlyArray<ColumnInfo>
	readonly notes?: ReadonlyArray<string>
	readonly sortingKey?: ReadonlyArray<string> | string
	readonly partitionKey?: string
}

/**
 * Datasources that raw SQL must never reach, even inside the caller's own org.
 * The audit log records every member's activity and origin IP and is served
 * only through the admin-gated `GET /v2/audit_log`; letting `run_sql` or a
 * dashboard widget read it would bypass that gate (and let the log observe
 * itself being read). The unified audit trail carries the same kind of data
 * for every connected platform and sits behind the same permission.
 */
const RAW_SQL_HIDDEN_DATASOURCES: ReadonlySet<string> = new Set(["audit_log", "audit_trail_events"])

// `Datasources` exports a mix of datasource definitions, type aliases, helper
// functions, and constant lookup tables. `isDatasourceDefinition` is the
// runtime filter; we cast to `unknown` first because the static union of all
// exports is too wide for TS to narrow with the predicate.
const collectEveryDatasource = () =>
	Arr.filter(Rec.values(Datasources) as ReadonlyArray<unknown>, isDatasourceDefinition)

/** What a caller's SQL, the table list and `describe` may see. */
function collectDatasources() {
	return Arr.filter(collectEveryDatasource(), (ds) => !RAW_SQL_HIDDEN_DATASOURCES.has(ds._name))
}

export function listWarehouseTables(): ReadonlyArray<TableSummary> {
	return Arr.map(collectDatasources(), (ds) => {
		const timeColumn = timeColumnOf(Rec.keys(ds._schema))
		const description = ds.options.description
		return {
			name: ds._name,
			...Option.match(Option.fromUndefinedOr(description), {
				onNone: () => undefined,
				onSome: (description) => ({ description }),
			}),
			columnCount: Rec.keys(ds._schema).length,
			...Option.match(Option.fromUndefinedOr(timeColumn), {
				onNone: () => undefined,
				onSome: (timeColumn) => ({ timeColumn }),
			}),
		}
	}).sort((a, b) => Str.localeCompare(b.name)(a.name))
}

/**
 * Datasource names that carry an `OrgId` column — the allowlist used to scope a
 * per-org raw-SQL read JWT. Derived live from the `defineDatasource` exports, so
 * a new telemetry datasource is covered automatically; any datasource WITHOUT an
 * `OrgId` column is excluded, making it unqueryable in raw SQL (fail-closed)
 * rather than leaking cross-tenant rows.
 */
export function listOrgScopedDatasourceNames(): ReadonlyArray<string> {
	// Code-unit order: `localeCompare` builds an ICU collator on first use, a cold-start cost.
	return Arr.sort(
		Arr.map(
			Arr.filter(collectDatasources(), (ds) => "OrgId" in ds._schema),
			(ds) => ds._name,
		),
		Order.String,
	)
}

/**
 * Every datasource with an `OrgId` column, the ones raw SQL must not reach included: what a
 * query Maple compiled may read under an org-scoped token. Never the allowlist for caller SQL.
 */
export function listTrustedReadDatasourceNames(): ReadonlyArray<string> {
	return Arr.sort(
		Arr.map(
			Arr.filter(collectEveryDatasource(), (ds) => "OrgId" in ds._schema),
			(ds) => ds._name,
		),
		Order.String,
	)
}

// A whole identifier, so `traces` is not found inside `traces_aggregates_hourly`. Built on first
// use: the regexes are only needed where a read token is minted.
const datasourceMentions = (() => {
	const built = new Map<string, RegExp>()
	return (name: string): RegExp => {
		const known = built.get(name)
		if (known !== undefined) return known
		const pattern = new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`)
		built.set(name, pattern)
		return pattern
	}
})()

/** Which of `names` a statement mentions. A name inside a string literal counts too: it over-reports, never under. */
export const datasourcesMentionedIn = (
	statement: string,
	names: ReadonlyArray<string>,
): ReadonlyArray<string> => Arr.filter(names, (name) => datasourceMentions(name).test(statement))

/** A statement with its string literals emptied, so a value that reads like a datasource name is not taken for one. */
export const withoutStringLiterals = (statement: string): string =>
	Str.replace(/'(?:[^'\\]|\\.|'')*'/g, "''")(statement)

export function describeWarehouseTable(name: string): TableInfo | null {
	const found = Arr.findFirst(collectDatasources(), (d) => d._name === name)
	if (Option.isNone(found)) return null
	const ds = found.value

	const columns: ColumnInfo[] = Arr.map(Rec.toEntries(ds._schema), ([colName, colDef]) => {
		const validator = getColumnType(colDef)
		const type = getTinybirdType(validator)
		const jsonPath = getColumnJsonPath(colDef)
		return jsonPath ? { name: colName, type, jsonPath } : { name: colName, type }
	})

	const engine = ds.options.engine
	const keys = engine === undefined || engine.type === "Null" ? undefined : engine
	const timeColumn = timeColumnOf(Arr.map(columns, (c) => c.name))
	const engineNote = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(engine?.type), (type) => ENGINE_NOTES.get(type)),
	)
	const notes = [
		...(timeColumn === undefined
			? []
			: [`Time column: \`${timeColumn}\`. Filter with \`$__timeFilter(${timeColumn})\`.`]),
		...(engineNote === undefined ? [] : [engineNote]),
		...(TABLE_NOTES[ds._name] ?? []),
	]

	const description = ds.options.description
	const sortingKey = keys?.sortingKey
	const partitionKey = keys?.partitionKey
	return {
		name: ds._name,
		...Option.match(Option.fromUndefinedOr(description), {
			onNone: () => undefined,
			onSome: (description) => ({ description }),
		}),
		columnCount: columns.length,
		...Option.match(Option.fromUndefinedOr(timeColumn), {
			onNone: () => undefined,
			onSome: (timeColumn) => ({ timeColumn }),
		}),
		columns,
		...(notes.length > 0 ? { notes } : undefined),
		...Option.match(Option.fromUndefinedOr(sortingKey), {
			onNone: () => undefined,
			onSome: (sortingKey) => ({ sortingKey }),
		}),
		...Option.match(Option.fromUndefinedOr(partitionKey), {
			onNone: () => undefined,
			onSome: (partitionKey) => ({ partitionKey }),
		}),
	}
}
