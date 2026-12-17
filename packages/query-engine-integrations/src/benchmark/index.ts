// SQL catalog for the integration query builders.
//
// The core package's catalog cannot cover these: `@maple/query-engine` must not
// import this package (the dependency runs one way), so the fixtures live with
// the builders instead. Same contract as the core catalog — compile the REAL
// exported builder with production-shaped params, so every SQL shape the
// product can emit is enumerated and snapshotted. The ClickHouse e2e sweep in
// apps/api (`query-benchmark.clickhouse.e2e.test.ts`) analyzes these fixtures
// against the real migrations alongside the core catalog.

import { Effect, Array as Arr, Record as Rec, String as Str } from "effect"
import { compileUnionUnsafe, compileUnsafe } from "@maple/query-engine/ch"
import { AWS_INFRA_KIND_IDS, AWS_INFRA_KINDS } from "@maple/domain/aws-infra"
import { GCP_INFRA_SERVICE_IDS, GCP_INFRA_SOURCE_IDS, GCP_INFRA_SOURCES } from "@maple/domain/gcp-infra"
import { MAPLE_AI_TRACE_SESSION_PREFIX } from "@maple/domain/gen-ai"
import * as CH from "../index"
import {
	BenchmarkError,
	builderCatalogEntries,
	type BuilderCatalogEntry,
	type BuilderFixture,
	FIXTURE_END_TIME as END_TIME,
	FIXTURE_ORG_ID as ORG_ID,
	FIXTURE_START_TIME as START_TIME,
	FIXTURE_WINDOW as window,
} from "@maple/query-engine/benchmark"

/** The window plus the bucket every timeseries builder resolves a param from. */
const bucketed = { ...window, bucketSeconds: 300 }

/** A `trace:` session's trace id, in the 32-hex shape the route validates. */
const AI_TRACE_ID = "7f3a4b5c6d7e8f901234567890abcdef"

/** One zone's spans, as the /infra/cloudflare pages scope them. */
const cfZone = { ...window, serviceName: "cloudflare-zone-example-com" }
const cfZoneBucketed = { ...cfZone, bucketSeconds: 300 }

/** The current-vs-previous split the usage stats card compares over. */
const cfUsageCompare = { ...window, currentStartTime: "2026-01-02 10:30:00", prevStartTime: START_TIME }

/** One PlanetScale branch, as the /infra/planetscale pages scope them. */
const psBranch = { ...window, database: "maple-prd", branch: "main" }
const psBranchBucketed = { ...psBranch, bucketSeconds: 300 }

const railwayWindow = { orgId: ORG_ID, startTime: START_TIME, endTime: END_TIME }
const railwayServiceBucketed = {
	...railwayWindow,
	environmentId: "env_1",
	serviceId: "svc_1",
	bucketSeconds: 300,
}

/** One Vercel project, as /infra/vercel/$projectId scopes its reads. */
const VERCEL_PROJECT_ID = "prj_sql_catalog"
const vercelProject = { ...window, projectId: VERCEL_PROJECT_ID }

/** One Supabase project, as /infra/supabase/$ref scopes it. */
const supabaseProject = { ...window, projectRef: "abcdefghijklmnopqrst" }
const supabaseProjectBucketed = { ...supabaseProject, bucketSeconds: 300 }

/** The zone-slice filters the /infra/cloudflare page sends, as one bag. */
const CF_FILTERS = { hosts: ["example.com"], statusClasses: ["5xx"], methods: ["GET"] }

/** The half-open child window plus the earlier parent scan the audit joins take. */
const traceWindow = {
	orgId: ORG_ID,
	childStart: START_TIME,
	childEnd: END_TIME,
	parentStart: "2026-01-01 08:30:00",
}

/** One page of sessions, as `aiSessionPageQuery` hands them to the fan-out: the
 *  ids, and the extent of their agent spans. The bounds sit inside `window`
 *  because the page was ranked inside it. */
const AI_PAGE_SESSION_IDS = ["wrun_sql_catalog", `${MAPLE_AI_TRACE_SESSION_PREFIX}${AI_TRACE_ID}`]

/** The tools page's selection, as its reads take it. Tool AND model, so
 *  the baseline pins the shape where both filters land — the tool on the index
 *  scan, the model on the join expression above it. The needle carries a `_`
 *  so the baseline also pins the LIKE-wildcard escaping. */
const AI_TOOLS_SELECTION = {
	tool: "search_traces",
	model: "claude-sonnet-5",
	search: "search_",
	failingOnly: true,
}

/** The tool detail page's selection: one tool, plus the toolbar's. The model is
 *  what keeps the parent-model join in these baselines — every one of these
 *  reads drops it when nothing filters or splits by a model. */
const AI_TOOLS_ERROR_SELECTION = {
	tool: "search_traces",
	model: "claude-sonnet-5",
	service: "agent",
	failingOnly: true,
}

/** One error group, as the page names it: `ErrorFingerprint` in decimal, past
 *  2^53 like most of them. */
const AI_TOOL_ERROR_FINGERPRINT = "12345678901234567890"

/** Two failing calls of one tool, as the occurrences read hands them to the
 *  payload read: its whole prefilter, and its bounds. */
const AI_TOOL_ERROR_CALLS = [
	{ timestamp: "2026-01-02 11:15:00.000000000", traceId: AI_TRACE_ID, spanId: "00000000000007d0" },
	{ timestamp: "2026-01-02 11:45:30.000000000", traceId: AI_TRACE_ID, spanId: "00000000000007d1" },
] as const

/** The window plus the tool `aiToolDescriptionQuery` resolves from a param —
 *  the one read here that takes no opts, because a description is the tool's
 *  and not the selection's. Every other tool read takes the tool in its opts. */
const toolWindow = { ...window, toolName: "search_traces" }

/** The tiles' second window: equal length, ending where the caller's begins. */
const aiToolsCompare = { ...bucketed, prevStartTime: "2025-12-30 06:45:00", prevEndTime: START_TIME }

/** Stage two's whole param set — it never sees the caller's window: the
 *  page's bounds for the index levels, and one slice of the padded extent
 *  (`aiSessionDetailsSlices`) for the fan-out. */
const aiPageBounds = {
	orgId: ORG_ID,
	fanOutStart: "2026-01-02 10:30:00",
	fanOutEnd: "2026-01-02 12:30:00",
	spansStart: "2026-01-02 09:30:00",
	spansEnd: "2026-01-02 13:30:00",
}

export const integrationFixtures: ReadonlyArray<BuilderFixture> = [
	{
		// The AI sessions list is two reads. This one ranks the page on
		// `ai_trace_index` alone and is the only one that sees the caller's window.
		module: "ai-sessions",
		name: "aiSessionPageQuery",
		label: "default",
		compile: () => compileUnsafe(CH.aiSessionPageQuery(), window),
	},
	{
		// What the list runs first where the index can rank the page: the page's
		// session ids and bounds over the caller's window, nothing netted.
		module: "ai-sessions",
		name: "aiSessionRankQuery",
		label: "filtered",
		compile: () =>
			compileUnsafe(
				CH.aiSessionRankQuery({
					limit: 25,
					offset: 25,
					vendorIds: ["eve"],
					hasErrors: true,
					sortBy: "durationMs",
				}),
				window,
			),
	},
	{
		// The evaluation score filter: sessions by an evaluator's latest verdict, off `ai_evaluations`.
		module: "ai-sessions",
		name: "aiSessionRankQuery",
		label: "evaluation",
		compile: () =>
			compileUnsafe(
				CH.aiSessionRankQuery({ limit: 50, evaluation: { name: "context_window", verdict: "fail" } }),
				window,
			),
	},
	{
		// And then: the ranked sessions' rows, over the page's bounds alone.
		module: "ai-sessions",
		name: "aiSessionPageQuery",
		label: "ranked",
		compile: () =>
			compileUnsafe(
				CH.aiSessionPageQuery({
					sessionIds: AI_PAGE_SESSION_IDS,
					vendorIds: ["eve"],
					sortBy: "durationMs",
				}),
				{ ...aiPageBounds, endTime: window.endTime },
			),
	},
	{
		// The vendor/service filters the AI sessions list page sends, on its
		// second page. They land here and are repeated verbatim on the fan-out, or
		// the two stages resolve traces differently.
		module: "ai-sessions",
		name: "aiSessionPageQuery",
		label: "filtered",
		compile: () =>
			compileUnsafe(
				CH.aiSessionPageQuery({
					limit: 25,
					offset: 25,
					vendorIds: ["eve"],
					serviceNames: ["maple-slack-agent"],
				}),
				window,
			),
	},
	{
		module: "ai-sessions",
		name: "aiSessionDetailsQuery",
		label: "default",
		// The ClickHouse e2e sweep runs its quoted/unquoted 64-bit decode assertion
		// for every fixture whose compiled query carries a row schema — which the
		// builder derives from the SELECT, so nothing is declared here.
		compile: () =>
			compileUnsafe(CH.aiSessionDetailsQuery({ sessionIds: AI_PAGE_SESSION_IDS }), aiPageBounds),
	},
	{
		// The same page under the list's filters — the aggregation runs with the
		// filters the page ranked under, never without them.
		module: "ai-sessions",
		name: "aiSessionDetailsQuery",
		label: "filtered",
		compile: () =>
			compileUnsafe(
				CH.aiSessionDetailsQuery({
					sessionIds: AI_PAGE_SESSION_IDS,
					vendorIds: ["eve"],
					serviceNames: ["maple-slack-agent"],
				}),
				aiPageBounds,
			),
	},
	{
		// Every filter the sidebar can send at once, plus a measure sort: the
		// per-trace existence tests, the HAVING level and the raw lambda usage
		// sum only compile in this shape.
		module: "ai-sessions",
		name: "aiSessionPageQuery",
		label: "every-filter",
		compile: () =>
			compileUnsafe(
				CH.aiSessionPageQuery({
					vendorIds: ["eve"],
					serviceNames: ["maple-slack-agent"],
					deploymentEnvs: ["production"],
					models: ["gpt-5.5"],
					agentNames: ["billing-agent"],
					toolNames: ["send_email"],
					search: "wrun_01",
					hasErrors: true,
					excludeTraceSessions: true,
					durationMinMs: 1_000,
					durationMaxMs: 600_000,
					costMin: 0.01,
					costMax: 5,
					tokensMin: 100,
					tokensMax: 1_000_000,
					llmCallsMin: 1,
					llmCallsMax: 50,
					toolCallsMin: 1,
					toolCallsMax: 50,
					sortBy: "cost",
					sortDir: "asc",
					limit: 25,
					offset: 25,
				}),
				window,
			),
	},
	{
		// The same page under every counted filter — the aggregation runs with
		// the filters the page ranked under, never without them.
		module: "ai-sessions",
		name: "aiSessionDetailsQuery",
		label: "every-counted-filter",
		compile: () =>
			compileUnsafe(
				CH.aiSessionDetailsQuery({
					sessionIds: AI_PAGE_SESSION_IDS,
					deploymentEnvs: ["production"],
					models: ["gpt-5.5"],
					agentNames: ["billing-agent"],
					toolNames: ["send_email"],
					search: "wrun_01",
				}),
				aiPageBounds,
			),
	},
	{
		module: "ai-sessions",
		name: "aiSessionFacetsQuery",
		label: "default",
		compile: () => compileUnsafe(CH.aiSessionFacetsQuery(), window),
	},
	{
		// The netting over every session in the window, unnested per measure:
		// the tuple array only type-checks when every element agrees.
		module: "ai-sessions",
		name: "aiSessionDistributionsQuery",
		label: "default",
		compile: () => compileUnsafe(CH.aiSessionDistributionsQuery(), window),
	},
	{
		// Agent Sessions › Tools. The chart's series key is derived from the
		// selection, so the unfiltered shape (per-tool series, with the long tail
		// folded into `other`) and the tool-selected one (per-model series) are
		// two different SQL shapes off one builder.
		module: "ai-tools",
		name: "aiToolsSeriesQuery",
		label: "default",
		compile: () => compileUnsafe(CH.aiToolsSeriesQuery(), bucketed),
	},
	{
		module: "ai-tools",
		name: "aiToolsSeriesQuery",
		label: "tool-selected",
		compile: () => compileUnsafe(CH.aiToolsSeriesQuery({ tool: AI_TOOLS_SELECTION.tool }), bucketed),
	},
	{
		// The tool detail page: one series over the whole selection, so the
		// quantiles and the session count are the real ones rather than a
		// client-side merge of per-model series.
		module: "ai-tools",
		name: "aiToolsSeriesQuery",
		label: "split-none",
		compile: () =>
			compileUnsafe(CH.aiToolsSeriesQuery({ tool: AI_TOOLS_SELECTION.tool, split: "none" }), bucketed),
	},
	{
		// The toolbar's two predicates, which scope the chart as well as the
		// tables — including the top-N subquery, so the legend ranks the searched
		// population and not the whole window.
		module: "ai-tools",
		name: "aiToolsSeriesQuery",
		label: "searched",
		compile: () =>
			compileUnsafe(
				CH.aiToolsSeriesQuery({ search: AI_TOOLS_SELECTION.search, failingOnly: true }),
				bucketed,
			),
	},
	{
		// Two windows in one read, because quantiles do not merge — the previous
		// branch is bounded by its own pair of params.
		module: "ai-tools",
		name: "aiToolsTotalsQuery",
		label: "default",
		compile: () => compileUnionUnsafe(CH.aiToolsTotalsQuery(AI_TOOLS_SELECTION), aiToolsCompare),
	},
	{
		// The detail page's own totals: one period, and no parent-model join —
		// what that page's header actually waits on.
		module: "ai-tools",
		name: "aiToolsTotalsQuery",
		label: "current-only",
		compile: () =>
			compileUnionUnsafe(CH.aiToolsTotalsQuery({ tool: AI_TOOLS_SELECTION.tool }, ["current"]), window),
	},
	{
		// The table drops the selection's OWN tool and keeps the rest — pinned
		// here so a refactor that stops dropping it shows as a baseline diff.
		module: "ai-tools",
		name: "aiToolsBreakdownsQuery",
		label: "default",
		compile: () => compileUnsafe(CH.aiToolsBreakdownsQuery(AI_TOOLS_SELECTION), window),
	},
	{
		// The tool detail header's description: a span read inside the tool's
		// most recent calls, which the baseline pins as a bounded subquery.
		module: "ai-tools",
		name: "aiToolDescriptionQuery",
		label: "default",
		compile: () =>
			compileUnsafe(CH.aiToolDescriptionQuery(), toolWindow, {
				rowSchema: CH.aiToolDescriptionRowSchema,
			}),
	},
	{
		// The tool detail page's failures, grouped by fingerprint. Every call of
		// the selection is numbered from the newest before the failures are kept,
		// which is what a group's "calls since" reads — the baseline pins that
		// order, since the other one type-checks and counts failures instead.
		module: "ai-tools",
		name: "aiToolErrorsQuery",
		label: "default",
		compile: () =>
			compileUnsafe(CH.aiToolErrorsQuery(AI_TOOLS_ERROR_SELECTION), bucketed, {
				rowSchema: CH.aiToolErrorsRowSchema,
			}),
	},
	{
		module: "ai-tools",
		name: "aiToolErrorSessionsQuery",
		label: "default",
		compile: () =>
			compileUnsafe(
				CH.aiToolErrorSessionsQuery({
					...AI_TOOLS_ERROR_SELECTION,
					fingerprint: AI_TOOL_ERROR_FINGERPRINT,
				}),
				window,
				{ rowSchema: CH.aiToolErrorSessionsRowSchema },
			),
	},
	{
		module: "ai-tools",
		name: "aiToolErrorVariantsQuery",
		label: "default",
		compile: () =>
			compileUnsafe(
				CH.aiToolErrorVariantsQuery({
					...AI_TOOLS_ERROR_SELECTION,
					fingerprint: AI_TOOL_ERROR_FINGERPRINT,
				}),
				window,
				{ rowSchema: CH.aiToolErrorVariantsRowSchema },
			),
	},
	{
		// Pairs rather than two groupings: one scan, and the page folds the counts.
		module: "ai-tools",
		name: "aiToolErrorBreakdownQuery",
		label: "default",
		compile: () =>
			compileUnsafe(
				CH.aiToolErrorBreakdownQuery({
					...AI_TOOLS_ERROR_SELECTION,
					fingerprint: AI_TOOL_ERROR_FINGERPRINT,
				}),
				window,
				{ rowSchema: CH.aiToolErrorBreakdownRowSchema },
			),
	},
	{
		// A second page of one session's samples of one variant: every narrowing
		// the modal can send at once, including the keyset position.
		module: "ai-tools",
		name: "aiToolErrorOccurrencesQuery",
		label: "default",
		compile: () =>
			compileUnsafe(
				CH.aiToolErrorOccurrencesQuery({
					...AI_TOOLS_ERROR_SELECTION,
					fingerprint: AI_TOOL_ERROR_FINGERPRINT,
					session: "wrun_sql_catalog",
					variant: '{"result":"Invalid tool input: Missing key\\n  at [\\"claim\\"]"}',
					before: {
						timestamp: AI_TOOL_ERROR_CALLS[1].timestamp,
						spanId: AI_TOOL_ERROR_CALLS[1].spanId,
					},
				}),
				window,
				{ rowSchema: CH.aiToolErrorOccurrencesRowSchema },
			),
	},
	{
		// The one read on the tool detail page that is not the index: the
		// payloads of the occurrences the modal already has. The baseline is what
		// proves it is a tuple seek over their own extent and never the window.
		module: "ai-tools",
		name: "aiToolErrorPayloadsQuery",
		label: "default",
		compile: () =>
			compileUnsafe(
				CH.aiToolErrorPayloadsQuery(AI_TOOL_ERROR_CALLS),
				{ orgId: ORG_ID, ...CH.aiToolErrorPayloadSlice(AI_TOOL_ERROR_CALLS) },
				{ rowSchema: CH.aiToolErrorPayloadsRowSchema },
			),
	},
	{
		module: "ai-sessions",
		name: "aiSessionSpansQuery",
		label: "default",
		compile: () =>
			compileUnsafe(
				CH.aiSessionSpansQuery(),
				{ ...window, sessionId: "wrun_sql_catalog" },
				{ rowSchema: CH.aiSessionSpansRowSchema },
			),
	},
	{
		// A session detail page opened from a link that carries no time hints
		// resolves its bounds with this first. The baseline is what proves the
		// only read in the file with no `Timestamp` predicate is this one — the
		// bloom-indexed detection scan, never the fan-out.
		module: "ai-sessions",
		name: "aiSessionWindowQuery",
		label: "default",
		compile: () =>
			compileUnsafe(CH.aiSessionWindowQuery(), { orgId: ORG_ID, sessionId: "wrun_sql_catalog" }),
	},
	{
		// The same two reads for a `trace:` session — one whose vendor exposes no
		// session key, so the id names the trace and the detection half is gone.
		module: "ai-sessions",
		name: "aiTraceWindowQuery",
		label: "default",
		compile: () => compileUnsafe(CH.aiTraceWindowQuery(), { orgId: ORG_ID, traceId: AI_TRACE_ID }),
	},
	{
		module: "ai-sessions",
		name: "aiSessionsOfTracesQuery",
		label: "default",
		compile: () => compileUnsafe(CH.aiSessionsOfTracesQuery([AI_TRACE_ID]), window),
	},
	{
		module: "ai-sessions",
		name: "aiResponseSpansQuery",
		label: "byTraces",
		compile: () => compileUnsafe(CH.aiResponseSpansQuery({ traceIds: [AI_TRACE_ID] }), window),
	},
	{
		module: "ai-sessions",
		name: "aiResponseSpansQuery",
		label: "byResponses",
		compile: () => compileUnsafe(CH.aiResponseSpansQuery({ responseIds: ["resp_1"] }), window),
	},
	{
		module: "ai-sessions",
		name: "aiTraceSpansQuery",
		label: "default",
		compile: () =>
			compileUnsafe(
				CH.aiTraceSpansQuery(),
				{ ...window, traceId: AI_TRACE_ID },
				{ rowSchema: CH.aiSessionSpansRowSchema },
			),
	},
	{
		// The second page of a large session's agent spans: the keyset cursor
		// and the scope predicate, on the session-keyed form.
		module: "ai-sessions",
		name: "aiSessionSpansQuery",
		label: "ai-scope-after-cursor",
		compile: () =>
			compileUnsafe(
				CH.aiSessionSpansQuery({
					scope: "ai",
					after: { timestamp: "2026-01-01 10:30:00.123456789", spanId: "00000000000007d0" },
				}),
				{ ...window, sessionId: "wrun_sql_catalog" },
				{ rowSchema: CH.aiSessionSpansRowSchema },
			),
	},
	{
		// One turn's app spans: the detail page names the turn's traces and asks
		// for the complement of the agent spans it already holds.
		module: "ai-sessions",
		name: "aiTraceSpansQuery",
		label: "traces-app-scope",
		compile: () =>
			compileUnsafe(
				CH.aiTraceSpansQuery({
					scope: "app",
					traceIds: [AI_TRACE_ID, "0123456789abcdef0123456789abcdef"],
				}),
				window,
				{ rowSchema: CH.aiSessionSpansRowSchema },
			),
	},
	{
		// The facets a store below migration 0086 falls back to: no provider, no operation.
		module: "ai-sessions",
		name: "aiSessionFacetsQuery",
		label: "without-provider-operation",
		compile: () => compileUnsafe(CH.aiSessionFacetsQuery({ providerOperation: false }), window),
	},
	{
		module: "ai-sessions",
		name: "aiSessionPageQuery",
		label: "provider-operation",
		compile: () =>
			compileUnsafe(CH.aiSessionPageQuery({ providers: ["anthropic"], operations: ["chat"] }), window),
	},
	{
		// A transcript whose content was captured as span events on the model calls.
		module: "ai-content-events",
		name: "aiSpanContentEventsQuery",
		label: "default",
		compile: () =>
			compileUnsafe(
				CH.aiSpanContentEventsQuery({
					spans: [{ traceId: AI_TRACE_ID, spanId: "00000000000007d0" }],
				}),
				window,
				{ rowSchema: CH.aiSpanContentEventsRowSchema },
			),
	},
	{
		// The same, captured as log records correlated to the calls.
		module: "ai-content-events",
		name: "aiLogContentEventsQuery",
		label: "default",
		compile: () =>
			compileUnsafe(
				CH.aiLogContentEventsQuery({ spans: [{ traceId: AI_TRACE_ID, spanId: "00000000000007d0" }] }),
				window,
				{ rowSchema: CH.aiLogContentEventsRowSchema },
			),
	},
	{
		module: "ai-sessions",
		name: "aiSessionSummaryQuery",
		label: "default",
		compile: () =>
			compileUnsafe(
				CH.aiSessionSummaryQuery(),
				{ ...window, sessionId: "wrun_sql_catalog" },
				{ rowSchema: CH.aiSessionSummaryRowSchema },
			),
	},
	{
		module: "ai-sessions",
		name: "aiTraceSummaryQuery",
		label: "default",
		compile: () =>
			compileUnsafe(
				CH.aiTraceSummaryQuery(),
				{ ...window, traceId: AI_TRACE_ID },
				{ rowSchema: CH.aiSessionSummaryRowSchema },
			),
	},
	{
		module: "ai-sessions",
		name: "aiSessionTotalsQuery",
		label: "default",
		compile: () =>
			compileUnsafe(
				CH.aiSessionTotalsQuery(),
				{ ...window, sessionId: "wrun_sql_catalog" },
				{ rowSchema: CH.aiSessionTotalsRowSchema },
			),
	},
	{
		module: "ai-sessions",
		name: "aiTraceTotalsQuery",
		label: "default",
		compile: () =>
			compileUnsafe(
				CH.aiTraceTotalsQuery(),
				{ ...window, traceId: AI_TRACE_ID },
				{ rowSchema: CH.aiSessionTotalsRowSchema },
			),
	},
	{
		module: "cloudflare-infra",
		name: "cloudflareZoneLatencySQL",
		label: "default",
		compile: () => compileUnsafe(CH.cloudflareZoneLatencySQL(), window),
	},
	{
		module: "cloudflare-infra",
		name: "cloudflareZoneTimeseriesSQL",
		label: "default",
		compile: () => compileUnsafe(CH.cloudflareZoneTimeseriesSQL(), { ...window, bucketSeconds: 300 }),
	},
	{
		// Filters exercise the zone-slice predicates the /infra/cloudflare page sends.
		module: "cloudflare-infra",
		name: "cloudflareZoneTimeseriesSQL",
		label: "filtered",
		compile: () =>
			compileUnsafe(
				CH.cloudflareZoneTimeseriesSQL({
					hosts: ["example.com"],
					statusClasses: ["5xx"],
					methods: ["GET"],
				}),
				{ ...window, bucketSeconds: 300 },
			),
	},
	{
		module: "cloudflare-infra-extended",
		name: "cloudflareQueueGaugesSQL",
		label: "default",
		compile: () => compileUnsafe(CH.cloudflareQueueGaugesSQL(), window),
	},
	{
		module: "cloudflare-infra-breakdowns",
		name: "cloudflareZoneBreakdownTimeseriesSQL",
		label: "default",
		compile: () =>
			compileUnsafe(CH.cloudflareZoneBreakdownTimeseriesSQL("path", {}, ["/api/v2/traces"]), {
				...window,
				serviceName: "cloudflare-zone-example-com",
				bucketSeconds: 300,
			}),
	},
	{
		module: "cloudflare-usage",
		name: "cloudflareUsageQuery",
		label: "default",
		compile: () => compileUnsafe(CH.cloudflareUsageQuery(), { ...window, bucketSeconds: 3600 }),
	},
	{
		module: "cloudflare-map",
		name: "cloudflareServiceLatencySQL",
		label: "default",
		compile: () => compileUnsafe(CH.cloudflareServiceLatencySQL(), window),
	},
	{
		module: "planetscale-map",
		name: "planetscaleGaugesSQL",
		label: "default",
		compile: () => compileUnsafe(CH.planetscaleGaugesSQL(), window),
	},
	{
		module: "cloudflare-infra",
		name: "cloudflareZoneCountersSQL",
		label: "default",
		compile: () => compileUnsafe(CH.cloudflareZoneCountersSQL(), cfZone),
	},
	{
		module: "cloudflare-infra",
		name: "cloudflareZoneCountersSQL",
		label: "filtered",
		compile: () => compileUnsafe(CH.cloudflareZoneCountersSQL(CF_FILTERS), cfZone),
	},
	{
		module: "cloudflare-infra",
		name: "cloudflareZoneStatusTimeseriesSQL",
		label: "default",
		compile: () => compileUnsafe(CH.cloudflareZoneStatusTimeseriesSQL(), cfZoneBucketed),
	},
	{
		module: "cloudflare-infra",
		name: "cloudflareZoneStatusTimeseriesSQL",
		label: "filtered",
		compile: () => compileUnsafe(CH.cloudflareZoneStatusTimeseriesSQL(CF_FILTERS), cfZoneBucketed),
	},
	{
		module: "cloudflare-infra",
		name: "cloudflareZoneCacheTimeseriesSQL",
		label: "default",
		compile: () => compileUnsafe(CH.cloudflareZoneCacheTimeseriesSQL(), cfZoneBucketed),
	},
	{
		module: "cloudflare-infra",
		name: "cloudflareZoneLatencyTimeseriesSQL",
		label: "default",
		compile: () => compileUnsafe(CH.cloudflareZoneLatencyTimeseriesSQL(), cfZoneBucketed),
	},
	{
		module: "cloudflare-infra",
		name: "cloudflareWorkerCountersSQL",
		label: "default",
		compile: () => compileUnsafe(CH.cloudflareWorkerCountersSQL(), cfZone),
	},
	{
		module: "cloudflare-infra",
		name: "cloudflareWorkerLatencySQL",
		label: "default",
		compile: () => compileUnsafe(CH.cloudflareWorkerLatencySQL(), cfZone),
	},
	{
		module: "cloudflare-infra",
		name: "cloudflareWorkerOutcomeTimeseriesSQL",
		label: "default",
		compile: () =>
			compileUnsafe(CH.cloudflareWorkerOutcomeTimeseriesSQL(), { ...cfZoneBucketed, accountId: "" }),
	},
	{
		module: "cloudflare-infra",
		name: "cloudflareWorkerLatencyTimeseriesSQL",
		label: "default",
		compile: () =>
			compileUnsafe(CH.cloudflareWorkerLatencyTimeseriesSQL(), { ...cfZoneBucketed, accountId: "" }),
	},
	{
		module: "cloudflare-infra",
		name: "cloudflareWorkerDurableObjectTimeseriesSQL",
		label: "default",
		compile: () =>
			compileUnsafe(CH.cloudflareWorkerDurableObjectTimeseriesSQL(), {
				...cfZoneBucketed,
				accountId: "",
			}),
	},
	{
		module: "cloudflare-infra-extended",
		name: "cloudflareZoneFirewallTimeseriesSQL",
		label: "default",
		compile: () => compileUnsafe(CH.cloudflareZoneFirewallTimeseriesSQL(), cfZoneBucketed),
	},
	{
		module: "cloudflare-infra-extended",
		name: "cloudflareZoneFirewallTopSQL",
		label: "default",
		compile: () => compileUnsafe(CH.cloudflareZoneFirewallTopSQL(), cfZone),
	},
	{
		module: "cloudflare-infra-extended",
		name: "cloudflareZoneDnsTimeseriesSQL",
		label: "default",
		compile: () => compileUnsafe(CH.cloudflareZoneDnsTimeseriesSQL(), cfZoneBucketed),
	},
	{
		module: "cloudflare-infra-extended",
		name: "cloudflareZoneDnsBreakdownSQL",
		label: "default",
		compile: () => compileUnsafe(CH.cloudflareZoneDnsBreakdownSQL(), cfZone),
	},
	{
		module: "cloudflare-infra-extended",
		name: "cloudflareDurableObjectCountersSQL",
		label: "default",
		compile: () => compileUnsafe(CH.cloudflareDurableObjectCountersSQL(), cfZone),
	},
	{
		module: "cloudflare-infra-breakdowns",
		name: "cloudflareZoneBreakdownTotalsSQL",
		label: "default",
		compile: () => compileUnsafe(CH.cloudflareZoneBreakdownTotalsSQL("path"), cfZone),
	},
	{
		module: "cloudflare-infra-breakdowns",
		name: "cloudflareZoneBreakdownCoverageSQL",
		label: "default",
		compile: () => compileUnsafe(CH.cloudflareZoneBreakdownCoverageSQL("path"), cfZone),
	},
	{
		module: "cloudflare-infra-breakdowns",
		name: "cloudflareZoneFacetsQuery",
		label: "default",
		compile: () => compileUnionUnsafe(CH.cloudflareZoneFacetsQuery(), cfZone),
	},
	{
		module: "cloudflare-map",
		name: "cloudflareServiceCountersSQL",
		label: "default",
		compile: () => compileUnsafe(CH.cloudflareServiceCountersSQL(), cfZone),
	},
	{
		module: "cloudflare-usage",
		name: "cloudflareUsageStatsQuery",
		label: "default",
		compile: () => compileUnsafe(CH.cloudflareUsageStatsQuery(), cfUsageCompare),
	},
	{
		module: "planetscale-infra",
		name: "planetscaleInfraTimeseriesSQL",
		label: "default",
		compile: () => compileUnsafe(CH.planetscaleInfraTimeseriesSQL(), psBranchBucketed),
	},
	{
		module: "planetscale-infra",
		name: "planetscaleBranchInfraTimeseriesSQL",
		label: "default",
		compile: () => compileUnsafe(CH.planetscaleBranchInfraTimeseriesSQL(), psBranchBucketed),
	},
	{
		module: "railway-infra",
		name: "railwayServicesSQL",
		label: "default",
		compile: () => compileUnsafe(CH.railwayServicesSQL(), railwayWindow),
	},
	{
		module: "railway-infra",
		name: "railwayServiceTimeseriesSQL",
		label: "default",
		compile: () => compileUnsafe(CH.railwayServiceTimeseriesSQL(), railwayServiceBucketed),
	},
	{
		module: "vercel-infra",
		name: "vercelProjectRequestsSQL",
		label: "default",
		compile: () => compileUnsafe(CH.vercelProjectRequestsSQL(), window),
	},
	{
		module: "vercel-infra",
		name: "vercelRequestTimeseriesSQL",
		label: "default",
		compile: () => compileUnsafe(CH.vercelRequestTimeseriesSQL(), bucketed),
	},
	{
		module: "vercel-infra",
		name: "vercelRequestTimeseriesSQL",
		label: "project",
		compile: () =>
			compileUnsafe(CH.vercelRequestTimeseriesSQL({ projectId: VERCEL_PROJECT_ID }), bucketed),
	},
	{
		module: "vercel-infra",
		name: "vercelEdgeLatencyTimeseriesSQL",
		label: "default",
		compile: () => compileUnsafe(CH.vercelEdgeLatencyTimeseriesSQL(), bucketed),
	},
	{
		module: "vercel-infra",
		name: "vercelEdgeLatencyTimeseriesSQL",
		label: "project",
		compile: () =>
			compileUnsafe(CH.vercelEdgeLatencyTimeseriesSQL({ projectId: VERCEL_PROJECT_ID }), bucketed),
	},
	{
		module: "vercel-infra",
		name: "vercelProjectBreakdownSQL",
		label: "path",
		compile: () => compileUnsafe(CH.vercelProjectBreakdownSQL("path"), vercelProject),
	},
	{
		module: "vercel-infra",
		name: "vercelProjectBreakdownSQL",
		label: "region-5xx",
		compile: () => compileUnsafe(CH.vercelProjectBreakdownSQL("region", "5xx"), vercelProject),
	},
	{
		module: "vercel-functions",
		name: "vercelFunctionTimeseriesSQL",
		label: "default",
		compile: () => compileUnsafe(CH.vercelFunctionTimeseriesSQL(), bucketed),
	},
	{
		module: "vercel-functions",
		name: "vercelFunctionTimeseriesSQL",
		label: "project",
		compile: () =>
			compileUnsafe(CH.vercelFunctionTimeseriesSQL({ projectId: VERCEL_PROJECT_ID }), bucketed),
	},
	{
		module: "vercel-infra",
		name: "vercelProjectTopPathsSQL",
		label: "default",
		compile: () => compileUnsafe(CH.vercelProjectTopPathsSQL(), vercelProject),
	},
	{
		module: "vercel-infra",
		name: "vercelProjectErrorLogsSQL",
		label: "default",
		compile: () => compileUnsafe(CH.vercelProjectErrorLogsSQL(), vercelProject),
	},
	{
		module: "vercel-infra",
		name: "vercelProjectLatencySQL",
		label: "default",
		compile: () => compileUnsafe(CH.vercelProjectLatencySQL(), window),
	},
	{
		module: "vercel-functions",
		name: "vercelProjectFunctionsSQL",
		label: "default",
		compile: () => compileUnsafe(CH.vercelProjectFunctionsSQL(), window),
	},
	{
		module: "vercel-functions",
		name: "vercelFunctionRoutesSQL",
		label: "default",
		compile: () => compileUnsafe(CH.vercelFunctionRoutesSQL(), vercelProject),
	},
	{
		module: "vercel-functions",
		name: "vercelFunctionRouteTimeseriesSQL",
		label: "default",
		compile: () =>
			compileUnsafe(CH.vercelFunctionRouteTimeseriesSQL(), { ...vercelProject, bucketSeconds: 300 }),
	},
	{
		module: "vercel-functions",
		name: "vercelFunctionRouteTimeseriesSQL",
		label: "route and host",
		compile: () =>
			compileUnsafe(
				CH.vercelFunctionRouteTimeseriesSQL({ route: "/api/checkout", host: "api.stripe.com" }),
				{
					...vercelProject,
					bucketSeconds: 300,
				},
			),
	},
	{
		module: "vercel-functions",
		name: "vercelProjectDependenciesSQL",
		label: "default",
		compile: () => compileUnsafe(CH.vercelProjectDependenciesSQL(), vercelProject),
	},
	{
		module: "vercel-event-drains",
		name: "vercelSpeedInsightsSQL",
		label: "metric",
		compile: () => compileUnsafe(CH.vercelSpeedInsightsSQL("metric"), window),
	},
	{
		module: "vercel-event-drains",
		name: "vercelSpeedInsightsSQL",
		label: "route",
		compile: () =>
			compileUnsafe(CH.vercelSpeedInsightsSQL("route", { projectId: VERCEL_PROJECT_ID }), window),
	},
	{
		module: "vercel-event-drains",
		name: "vercelSpeedInsightsSQL",
		label: "device",
		compile: () =>
			compileUnsafe(CH.vercelSpeedInsightsSQL("device", { projectId: VERCEL_PROJECT_ID }), window),
	},
	{
		module: "vercel-event-drains",
		name: "vercelWebAnalyticsSummarySQL",
		label: "default",
		compile: () => compileUnsafe(CH.vercelWebAnalyticsSummarySQL(), window),
	},
	{
		module: "vercel-event-drains",
		name: "vercelWebAnalyticsSummarySQL",
		label: "project",
		compile: () =>
			compileUnsafe(CH.vercelWebAnalyticsSummarySQL({ projectId: VERCEL_PROJECT_ID }), window),
	},
	{
		module: "vercel-event-drains",
		name: "vercelWebAnalyticsTopSQL",
		label: "page",
		compile: () => compileUnsafe(CH.vercelWebAnalyticsTopSQL("page"), window),
	},
	{
		module: "vercel-event-drains",
		name: "vercelWebAnalyticsTopSQL",
		label: "referrer",
		compile: () => compileUnsafe(CH.vercelWebAnalyticsTopSQL("referrer"), window),
	},
	{
		module: "vercel-event-drains",
		name: "vercelWebAnalyticsTopSQL",
		label: "country",
		compile: () => compileUnsafe(CH.vercelWebAnalyticsTopSQL("country"), window),
	},
	{
		module: "vercel-event-drains",
		name: "vercelWebAnalyticsTopSQL",
		label: "event",
		compile: () =>
			compileUnsafe(CH.vercelWebAnalyticsTopSQL("event", { projectId: VERCEL_PROJECT_ID }), window),
	},
	{
		module: "vercel-ai-gateway",
		name: "vercelAiGatewaySummarySQL",
		label: "default",
		compile: () => compileUnsafe(CH.vercelAiGatewaySummarySQL(), window),
	},
	{
		module: "vercel-ai-gateway",
		name: "vercelAiGatewaySummarySQL",
		label: "project",
		compile: () => compileUnsafe(CH.vercelAiGatewaySummarySQL({ projectId: VERCEL_PROJECT_ID }), window),
	},
	{
		module: "vercel-ai-gateway",
		name: "vercelAiGatewayByModelSQL",
		label: "default",
		compile: () => compileUnsafe(CH.vercelAiGatewayByModelSQL(), window),
	},
	{
		module: "vercel-ai-gateway",
		name: "vercelAiGatewayByProjectSQL",
		label: "default",
		compile: () => compileUnsafe(CH.vercelAiGatewayByProjectSQL(), window),
	},
	{
		module: "vercel-ai-gateway",
		name: "vercelAiGatewayTimeseriesSQL",
		label: "default",
		compile: () => compileUnsafe(CH.vercelAiGatewayTimeseriesSQL(), bucketed),
	},
	{
		module: "supabase-infra",
		name: "supabaseProjectGaugesSQL",
		label: "default",
		compile: () => compileUnsafe(CH.supabaseProjectGaugesSQL(), window),
	},
	{
		module: "supabase-infra",
		name: "supabaseProjectCpuSQL",
		label: "default",
		compile: () => compileUnsafe(CH.supabaseProjectCpuSQL(), window),
	},
	{
		module: "supabase-infra",
		name: "supabaseProjectGaugeSeriesSQL",
		label: "default",
		compile: () => compileUnsafe(CH.supabaseProjectGaugeSeriesSQL(), supabaseProjectBucketed),
	},
	{
		module: "supabase-infra",
		name: "supabaseProjectRateSeriesSQL",
		label: "default",
		compile: () => compileUnsafe(CH.supabaseProjectRateSeriesSQL(), supabaseProjectBucketed),
	},
	{
		module: "supabase-insights",
		name: "supabaseApiTrafficSeriesSQL",
		label: "default",
		compile: () => compileUnsafe(CH.supabaseApiTrafficSeriesSQL(), supabaseProjectBucketed),
	},
	{
		module: "supabase-insights",
		name: "supabaseApiTrafficTotalsSQL",
		label: "default",
		compile: () => compileUnsafe(CH.supabaseApiTrafficTotalsSQL(), supabaseProject),
	},
	{
		module: "supabase-insights",
		name: "supabaseApiTopPathsSQL",
		label: "default",
		compile: () => compileUnsafe(CH.supabaseApiTopPathsSQL(), supabaseProject),
	},
	{
		module: "supabase-insights",
		name: "supabaseLogIssuesSQL",
		label: "project",
		compile: () => compileUnsafe(CH.supabaseLogIssuesSQL({ byProject: true }), supabaseProject),
	},
	{
		module: "supabase-insights",
		name: "supabaseLogIssuesSQL",
		label: "org",
		compile: () => compileUnsafe(CH.supabaseLogIssuesSQL({ byProject: false }), window),
	},
	{
		module: "supabase-insights",
		name: "supabaseLogsProjectsSummarySQL",
		label: "default",
		compile: () => compileUnsafe(CH.supabaseLogsProjectsSummarySQL(), window),
	},
	{
		module: "supabase-insights",
		name: "supabaseProjectCallersSQL",
		label: "default",
		compile: () => compileUnsafe(CH.supabaseProjectCallersSQL(), supabaseProject),
	},
	{
		module: "supabase-insights",
		name: "supabaseProjectCallerSeriesSQL",
		label: "default",
		compile: () => compileUnsafe(CH.supabaseProjectCallerSeriesSQL(), supabaseProjectBucketed),
	},
	{
		module: "gcp-infra",
		name: "gcpInfraPresenceSQL",
		label: "default",
		compile: () => compileUnsafe(CH.gcpInfraPresenceSQL(), window),
	},
	...Arr.map(GCP_INFRA_SERVICE_IDS, (service): BuilderFixture => ({
		module: "gcp-infra",
		name: "gcpInfraMetricsSQL",
		label: service,
		compile: () => compileUnsafe(CH.gcpInfraMetricsSQL(service), window),
	})),
	...Arr.map(GCP_INFRA_SOURCE_IDS, (source): BuilderFixture => ({
		module: "gcp-infra",
		name: "gcpInfraTimeseriesSQL",
		label: source,
		compile: () =>
			compileUnsafe(
				CH.gcpInfraTimeseriesSQL(
					source,
					Arr.map(GCP_INFRA_SOURCES[source].identity, ([label]) => Str.toLowerCase(label)),
				),
				bucketed,
			),
	})),
	...Arr.map(
		Arr.filter(GCP_INFRA_SERVICE_IDS, (service) => CH.GCP_INFRA_SPARKLINE_METRICS[service] !== undefined),
		(service): BuilderFixture => ({
			module: "gcp-infra",
			name: "gcpInfraSparklinesSQL",
			label: service,
			compile: () => compileUnsafe(CH.gcpInfraSparklinesSQL(service), bucketed),
		}),
	),
	{
		module: "gcp-infra",
		name: "gcpCloudSqlTopQueriesSQL",
		label: "default",
		compile: () =>
			compileUnsafe(
				CH.gcpCloudSqlTopQueriesSQL(["acme-prod:orders-db", "acme-prod", "us-central1"]),
				window,
			),
	},
	{
		module: "gcp-infra",
		name: "gcpCloudSqlDatabasesSQL",
		label: "default",
		compile: () =>
			compileUnsafe(
				CH.gcpCloudSqlDatabasesSQL(["acme-prod:orders-db", "acme-prod", "us-central1"]),
				window,
			),
	},
	{
		module: "aws-infra",
		name: "awsInfraPresenceSQL",
		label: "default",
		compile: () => compileUnsafe(CH.awsInfraPresenceSQL(), window),
	},
	...Arr.flatMap(AWS_INFRA_KIND_IDS, (kind) =>
		Arr.map(["hourly", "raw"] as const, (tier): BuilderFixture => ({
			module: "aws-infra",
			name: "awsInfraMetricsSQL",
			label: tier === "hourly" ? kind : `${kind}-raw`,
			compile: () => compileUnsafe(CH.awsInfraMetricsSQL(kind, tier), window),
		})),
	),
	...Arr.map(AWS_INFRA_KIND_IDS, (kind): BuilderFixture => ({
		module: "aws-infra",
		name: "awsInfraSparklinesSQL",
		label: kind,
		compile: () =>
			compileUnsafe(
				CH.awsInfraSparklinesSQL(
					kind,
					CH.awsInfraBucketCount(START_TIME, END_TIME, bucketed.bucketSeconds),
				),
				bucketed,
			),
	})),
	...Arr.map(AWS_INFRA_KIND_IDS, (kind): BuilderFixture => ({
		module: "aws-infra",
		name: "awsInfraTimeseriesSQL",
		label: kind,
		compile: () =>
			compileUnsafe(
				CH.awsInfraTimeseriesSQL(kind, [
					...Arr.map(AWS_INFRA_KINDS[kind].identity, ([, dimension]) => `acme-${dimension}`),
					"us-east-1",
					"123456789012",
				]),
				bucketed,
			),
	})),
	{
		module: "planetscale-map",
		name: "planetscaleBranchGaugesSQL",
		label: "default",
		compile: () => compileUnsafe(CH.planetscaleBranchGaugesSQL(), psBranch),
	},
	{
		module: "planetscale-map",
		name: "planetscaleStorageSQL",
		label: "default",
		compile: () => compileUnsafe(CH.planetscaleStorageSQL(), psBranch),
	},
	{
		module: "planetscale-map",
		name: "planetscaleBranchStorageSQL",
		label: "default",
		compile: () => compileUnsafe(CH.planetscaleBranchStorageSQL(), psBranch),
	},
	{
		module: "planetscale-map",
		name: "planetscaleConnectionsSQL",
		label: "default",
		compile: () => compileUnsafe(CH.planetscaleConnectionsSQL(), psBranch),
	},
	{
		module: "planetscale-map",
		name: "planetscaleBranchConnectionsSQL",
		label: "default",
		compile: () => compileUnsafe(CH.planetscaleBranchConnectionsSQL(), psBranch),
	},
	{
		module: "billing-usage",
		name: "dailySignalVolumeQuery",
		label: "default",
		compile: () => compileUnsafe(CH.dailySignalVolumeQuery(), window),
	},
	{
		module: "billing-usage",
		name: "dailySessionCountQuery",
		label: "default",
		compile: () => compileUnsafe(CH.dailySessionCountQuery(), window),
	},
	{
		module: "billing-usage",
		name: "dailyProductEventCountQuery",
		label: "default",
		compile: () => compileUnsafe(CH.dailyProductEventCountQuery(), window),
	},
	{
		module: "internal",
		name: "dbStatementSamplesQuery",
		label: "default",
		compile: () => compileUnsafe(CH.dbStatementSamplesQuery({ limit: 25 }), window),
	},
	{
		module: "setup-audit",
		name: "auditAttributeKeyInventoryQuery",
		label: "default",
		compile: () => compileUnsafe(CH.auditAttributeKeyInventoryQuery({ limit: 25 }), window),
	},
	{
		module: "setup-audit",
		name: "auditSpanProfileByServiceQuery",
		label: "default",
		compile: () => compileUnsafe(CH.auditSpanProfileByServiceQuery({ limit: 25 }), window),
	},
	{
		module: "setup-audit",
		name: "auditSamplingByServiceQuery",
		label: "default",
		compile: () => compileUnsafe(CH.auditSamplingByServiceQuery({ limit: 25 }), window),
	},
	{
		module: "setup-audit",
		name: "auditLogSeverityByServiceQuery",
		label: "default",
		compile: () => compileUnsafe(CH.auditLogSeverityByServiceQuery({ limit: 25 }), window),
	},
	{
		module: "setup-audit",
		name: "auditMetricLabelCardinalityQuery",
		label: "default",
		compile: () => compileUnsafe(CH.auditMetricLabelCardinalityQuery({ limit: 25 }), window),
	},
	{
		module: "setup-audit",
		name: "auditPeerValueInventoryQuery",
		label: "default",
		compile: () => compileUnsafe(CH.auditPeerValueInventoryQuery({ limit: 25 }), window),
	},
	{
		module: "setup-audit",
		name: "auditDbEdgeIdentityQuery",
		label: "default",
		compile: () => compileUnsafe(CH.auditDbEdgeIdentityQuery({ limit: 25 }), window),
	},
	{
		module: "setup-audit",
		name: "auditLogCorrelationQuery",
		label: "default",
		compile: () =>
			compileUnsafe(
				CH.auditLogCorrelationQuery({ excludeServiceNames: ["maple-uptime", "github-actions"] }),
				window,
			),
	},
	{
		module: "setup-audit",
		name: "auditServiceIdentityQuery",
		label: "default",
		compile: () => compileUnsafe(CH.auditServiceIdentityQuery({ limit: 25 }), window),
	},
	{
		module: "setup-audit",
		name: "auditServiceSdkQuery",
		label: "default",
		compile: () => compileUnsafe(CH.auditServiceSdkQuery({ limit: 25 }), window),
	},
	{
		module: "setup-audit",
		name: "auditResourceValueSamplesQuery",
		label: "default",
		compile: () =>
			compileUnsafe(CH.auditResourceValueSamplesQuery(["deployment.commit_sha", "env"]), window),
	},
	{
		module: "setup-audit",
		name: "auditResourceKeyServicesQuery",
		label: "default",
		compile: () =>
			compileUnsafe(
				CH.auditResourceKeyServicesQuery(["deployment.commit_sha", "env"], {
					duplicatePairs: [["deployment.commit_sha", "service.version"]],
				}),
				window,
			),
	},
	{
		module: "setup-audit",
		name: "auditSensitiveKeyEmittersQuery",
		label: "default",
		compile: () =>
			compileUnsafe(CH.auditSensitiveKeyEmittersQuery(["http.request.header.authorization"]), window),
	},
	{
		module: "setup-audit",
		name: "auditMetricLabelByMetricQuery",
		label: "default",
		compile: () =>
			compileUnsafe(
				CH.auditMetricLabelByMetricQuery(["url.path"], { collapseServicePrefixes: ["cloudflare/"] }),
				window,
			),
	},
	{
		module: "setup-audit",
		name: "auditServiceResourceKeysQuery",
		label: "default",
		compile: () =>
			compileUnsafe(
				CH.auditServiceResourceKeysQuery(["service.version", "vcs.repository.url.full"]),
				window,
			),
	},
	{
		module: "setup-audit",
		name: "auditSpanNameTemplatesQuery",
		label: "default",
		compile: () => compileUnsafe(CH.auditSpanNameTemplatesQuery(), window),
	},
	{
		module: "setup-audit",
		name: "auditUncorrelatedLogMessagesQuery",
		label: "default",
		compile: () => compileUnsafe(CH.auditUncorrelatedLogMessagesQuery(["maple-api"]), window),
	},
	{
		module: "setup-audit",
		name: "auditInboundRoutesQuery",
		label: "default",
		compile: () =>
			compileUnsafe(
				CH.auditInboundRoutesQuery(["maple-api"], ["0af7651916cd43dd8448eb211c80319c"]),
				traceWindow,
			),
	},
	{
		module: "setup-audit",
		name: "auditOrphanSpansSQL",
		label: "default",
		compile: () => Effect.runSync(CH.auditOrphanSpansSQL(traceWindow)),
	},
	{
		module: "setup-audit",
		name: "auditRootlessTracesSQL",
		label: "default",
		compile: () =>
			Effect.runSync(
				CH.auditRootlessTracesSQL(traceWindow, { keepErrorSpans: true, slowSpanNs: 2_000_000_000 }),
			),
	},
]

/** Compile every fixture. A fixture that throws fails here, not in production. */
export const collectIntegrationQueryCatalog = Effect.try({
	try: () => builderCatalogEntries("Integration catalog", integrationFixtures),
	catch: (cause) =>
		new BenchmarkError({ message: `Integration catalog compilation failed: ${String(cause)}` }),
})

// Anti-rot assertion — the integration half of `UNDECODED_QUERIES`

/**
 * Catalog entries whose rows nothing validates.
 *
 * `rowSchemaSource: "none"` means at least one selected expression had no type
 * to read — a `rawExpr`, a `dynamicColumn` without one, a function declared
 * with `defineUntypedFn`/`compileFnCall` — so `decodeRows` degrades to an
 * identity cast and a warehouse that changes a column's wire format is
 * invisible until the value reaches a consumer several layers away.
 *
 * Asserted *exactly*, in both directions: a query that stops deriving fails,
 * and so does one still listed here after it starts. It is empty, and that is
 * the invariant worth keeping — `aiSessionFacetsQuery` selected an untyped
 * local `uniqExact` and validated nothing for as long as this package had no
 * gate of its own, while the core catalog's identical assertion could not see
 * it (that catalog must not import this package).
 *
 * Adding an entry is how you say a query cannot derive, and it needs a sentence
 * here saying why.
 */
export const UNDECODED_INTEGRATION_QUERIES: ReadonlySet<string> = new Set([])

/** The id of every catalog entry that decodes nothing. */
export function undecodedIntegrationQueries(
	entries: ReadonlyArray<BuilderCatalogEntry>,
): ReadonlyArray<string> {
	return Arr.map(
		Arr.filter(entries, (entry) => entry.compiled.rowSchemaSource === "none"),
		(entry) => entry.id,
	).sort()
}

/**
 * The same list with the columns responsible, for the assertion's failure
 * message. Derivation is all-or-nothing, so "this query decodes nothing" is
 * useless on its own — these are the aliases to give a type.
 */
export function undecodedIntegrationColumns(
	entries: ReadonlyArray<BuilderCatalogEntry>,
): ReadonlyMap<string, ReadonlyArray<string>> {
	const columns = new Map<string, ReadonlyArray<string>>()
	for (const entry of entries) {
		if (entry.compiled.rowSchemaSource !== "none") continue
		columns.set(entry.id, entry.compiled.untypedColumns)
	}
	return columns
}

/**
 * Builders deliberately left without a fixture.
 *
 * Empty, and worth keeping that way: a builder no fixture compiles is outside
 * every gate this package has — the undecoded-row-schema assertion below, the
 * SQL baseline, and the ClickHouse e2e sweep in apps/api that analyzes these
 * fixtures against the real migrations. Thirty-seven of forty-eight builders
 * sat outside all three until 2026-08-27, which is how `aiSessionFacetsQuery`
 * came to validate nothing without anyone noticing.
 *
 * An entry needs a sentence here saying why the builder cannot be compiled with
 * production-shaped params.
 */
export const EXEMPT_INTEGRATION_BUILDERS: ReadonlySet<string> = new Set([])

/** Every exported builder — the `*Query` / `*SQL` naming convention is the
 *  contract, the same one the core catalog's coverage assertion reads. */
export function exportedIntegrationBuilders(): ReadonlyArray<string> {
	return Arr.map(
		Arr.filter(
			Rec.toEntries(CH),
			([name, value]) => typeof value === "function" && /(Query|SQL)$/.test(name),
		),
		([name]) => name,
	).sort()
}

/** Exported builders that no fixture compiles and no exemption covers. */
export function unfixturedIntegrationBuilders(): ReadonlyArray<string> {
	const fixtured = new Set(Arr.map(integrationFixtures, (fixture) => fixture.name))
	return Arr.filter(
		exportedIntegrationBuilders(),
		(name) => !fixtured.has(name) && !EXEMPT_INTEGRATION_BUILDERS.has(name),
	)
}
