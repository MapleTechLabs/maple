// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Overview's reads: the entry clock and stored facets hint, the facets (through the shell's
 * shared probe key), the open anomaly counts (the services list's cache key), the health snapshot,
 * usage, the chart series and the live alert rows. Reload invalidates `OverviewTag`.
 */
import { V2AnomalyServiceCount } from "@maple/domain/http/v2"
import { Query } from "@effect/ui"
import { readLocalStorage, writeLocalStorage } from "@maple/ui/lib/local-storage"
import { FixedMetricRow } from "@maple/views/charts/chart-spec"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import {
	AlertIncidentRowSchema,
	AlertRuleRowSchema,
	AlertRuleStateRowSchema,
} from "@maple/web-data/collections/alerts"
import {
	getCustomChartTimeSeries,
	getOverviewThroughputRefinement,
	getOverviewTimeSeries,
} from "@maple/web-data/warehouse/custom-charts"
import { getServiceUsage } from "@maple/web-data/warehouse/service-usage"
import {
	getServiceHealthSnapshot,
	getServiceOverview,
	getServicesFacets,
} from "@maple/web-data/warehouse/services"
import { outsideSharedBatch } from "@maple/web-data/warehouse/warehouse-services"
import { Array as Arr, Clock, Effect, Option, Record as Rec, Schema, Stream } from "effect"
import { IdleTtl } from "../../data/idle-ttl"
import { retrieveSetupKeys } from "../../data/ingest-keys"
import { QuickStartState, readQuickStartState } from "../../page/onboarding/quick-start-state"
import { liveQueryStream } from "../../data/live-query"
import { collectionLoadFailed } from "../../page/kit/collection-load"
import { SERVICES_FACETS, ServicesFacetsResponse } from "../../data/services-facets-probe"
import { MapleApiV2Client } from "../../platform/api-clients"
import { loadSignalPresences } from "../../page/kit/signal-presence"
import { SignalPresences } from "@maple/views/data/signal-presence"
import {
	SetupServiceRow,
	DEFAULT_HINT,
	FacetsHint,
	HealthSnapshot,
	OverviewPoint,
	RefinementPoint,
	Usage,
} from "../pages/overview/data"
import { cachedRead } from "./define"
import { orgLiveQuery } from "./live"
import { warehouseRead } from "./warehouse"

/** Every overview read Reload asks again; the facets probe is not refreshable and stays out. */
export const OverviewTag = Query.Tag("overview")
/** The facets read, which the page strip's Try again asks again. */
export const OverviewFacetsTag = Query.Tag("overview-facets")

/** One tag per read, so Try again asks again only what failed (`OverviewRead`). */
export const OverviewReadTags = {
	Anomalies: Query.Tag("overview-anomalies"),
	Snapshot: Query.Tag("overview-snapshot"),
	Usage: Query.Tag("overview-usage"),
	Overview: Query.Tag("overview-series"),
	LogVolume: Query.Tag("overview-log-volume"),
	Refinement: Query.Tag("overview-refinement"),
	Presence: Query.Tag("overview-presence"),
}
export const OverviewRead = Schema.Literals([
	"Anomalies",
	"Snapshot",
	"Usage",
	"Overview",
	"LogVolume",
	"Refinement",
	"Presence",
])
export type OverviewRead = typeof OverviewRead.Type

// --- the clock and the facets hint --------------------------------------------------------------

const hintKey = (orgId: string) => `maple.dashboard.facets-hint.${orgId}`
const HintJson = Schema.fromJsonString(FacetsHint)
const decodeHint = Schema.decodeUnknownOption(HintJson)
const encodeHint = Schema.encodeSync(HintJson)

/** The facets hint stored for the org, or the cold default. */
export const readFacetsHint = (orgId: string): FacetsHint =>
	Option.getOrElse(Option.flatMap(readLocalStorage(hintKey(orgId)), decodeHint), () => DEFAULT_HINT)

/** Stores the derived facets hint, so the next visit starts its reads before the facets answer. */
export const writeFacetsHint = (orgId: string, hint: FacetsHint): Effect.Effect<void> =>
	Effect.sync(() => writeLocalStorage(hintKey(orgId), encodeHint(hint)))

export const OverviewEntry = Schema.Struct({ nowMs: Schema.Number, hint: FacetsHint })
export type OverviewEntry = typeof OverviewEntry.Type

/**
 * Entry: the clock and the stored hint, read once per visit (`visit` grows on a return to a parked
 * page). The window it resolves is snapped, so the cached reads serve.
 */
export class ReadOverviewEntry extends Query.Service<ReadOverviewEntry>()("maple/ReadOverviewEntry", {
	args: { orgId: Schema.String, visit: Schema.Number },
	success: OverviewEntry,
	staleTime: "Infinity",
}) {
	static readonly layer = this.toLayer(({ orgId }) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => ({ nowMs, hint: readFacetsHint(orgId) })),
	)
}

/** Reload's clock: the real time, so the window re-resolves unsnapped. One read per Reload. */
export class ResolveOverviewClock extends Query.Service<ResolveOverviewClock>()(
	"maple/ResolveOverviewClock",
	{
		args: { refreshVersion: Schema.Number },
		success: Schema.Number,
		staleTime: "Infinity",
	},
) {
	static readonly layer = this.toLayer(() => Clock.currentTimeMillis)
}

// --- facets and anomalies, shared with other pages through the read cache -----------------------

export const FacetsArgs = Schema.Struct({
	orgId: Schema.String,
	startTime: Schema.String,
	endTime: Schema.String,
})
export type FacetsArgs = typeof FacetsArgs.Type

/** The facets probe the shell's namespace list reads, under the key the services pages use. */
export const overviewFacetsRead = cachedRead({
	operation: SERVICES_FACETS,
	idleTtlMs: IdleTtl.servicesFacets,
	schema: ServicesFacetsResponse,
	orgId: (args: FacetsArgs) => args.orgId,
	input: (args: FacetsArgs) => ({ data: { startTime: args.startTime, endTime: args.endTime } }),
	load: (args: FacetsArgs) =>
		Effect.mapError(
			getServicesFacets({ data: { startTime: args.startTime, endTime: args.endTime } }),
			toLoadFailure,
		),
})

export class GetOverviewFacets extends Query.Service<GetOverviewFacets>()("maple/GetOverviewFacets", {
	args: FacetsArgs,
	success: ServicesFacetsResponse,
	error: LoadFailure,
	staleTime: "5 minutes",
	tags: [OverviewFacetsTag],
}) {
	static readonly layer = this.toLayer(overviewFacetsRead.fetcher)
}

/** The open anomaly counts per service, under the services list's cache key (`anomaliesKey`). */
export const openAnomaliesRead = cachedRead({
	operation: "anomalies.serviceCounts",
	idleTtlMs: IdleTtl.retainedQuery,
	schema: Schema.Array(V2AnomalyServiceCount),
	orgId: (args: { readonly orgId: string }) => args.orgId,
	input: () => ({ status: "open" }),
	load: () =>
		Effect.flatMap(Effect.service(MapleApiV2Client), (client) =>
			client.anomalies.serviceCounts({ query: { status: "open" } }),
		).pipe(Effect.mapBoth({ onSuccess: (response) => response.data, onFailure: toLoadFailure })),
})

/** A Reload reads the counts again for every page that shares them. */
export class ListOpenAnomalies extends Query.Service<ListOpenAnomalies>()("maple/ListOpenAnomalies", {
	args: { orgId: Schema.String },
	success: Schema.Array(V2AnomalyServiceCount),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [OverviewTag, OverviewReadTags.Anomalies],
}) {
	static readonly layer = this.toLayer(openAnomaliesRead.fetcher)
}

// --- the warehouse reads ------------------------------------------------------------------------

const Names = Schema.optional(Schema.Array(Schema.String))

/** The window plus the environment filter. */
export const ScopedArgs = Schema.Struct({
	orgId: Schema.String,
	startTime: Schema.String,
	endTime: Schema.String,
	environments: Names,
})
export type ScopedArgs = typeof ScopedArgs.Type

export class GetHealthSnapshot extends Query.Service<GetHealthSnapshot>()("maple/GetOverviewHealthSnapshot", {
	args: ScopedArgs,
	success: Schema.Array(HealthSnapshot),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [OverviewTag, OverviewReadTags.Snapshot],
}) {
	static readonly layer = this.toLayer(({ startTime, endTime, environments }) =>
		warehouseRead(
			Effect.map(
				getServiceHealthSnapshot({ data: { startTime, endTime, environments } }),
				(response) => response.data,
			),
		),
	)
}

export const UsageArgs = Schema.Struct({
	orgId: Schema.String,
	startTime: Schema.String,
	endTime: Schema.String,
	previousStartTime: Schema.optional(Schema.String),
	previousEndTime: Schema.optional(Schema.String),
})
export type UsageArgs = typeof UsageArgs.Type

/** The usage cards: current and previous totals in one request, summed per signal. */
export class GetOverviewUsage extends Query.Service<GetOverviewUsage>()("maple/GetOverviewUsage", {
	args: UsageArgs,
	success: Usage,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [OverviewTag, OverviewReadTags.Usage],
}) {
	static readonly layer = this.toLayer(({ orgId: _orgId, ...data }) =>
		warehouseRead(
			Effect.map(getServiceUsage({ data }), (response) => ({
				totals: Arr.reduce(response.data, { logs: 0, traces: 0, metrics: 0 }, (acc, service) => ({
					logs: acc.logs + service.totalLogs,
					traces: acc.traces + service.totalTraces,
					metrics: acc.metrics + service.totalMetrics,
				})),
				previous: response.previousTotals ?? null,
			})),
		),
	)
}

/** The request volume, error rate and latency buckets. */
export const loadOverviewSeries = ({ startTime, endTime, environments }: ScopedArgs) =>
	warehouseRead(
		Effect.map(
			getOverviewTimeSeries({ data: { startTime, endTime, environments } }),
			(response) => response.data,
		),
	)

export class GetOverviewSeries extends Query.Service<GetOverviewSeries>()("maple/GetOverviewSeries", {
	args: ScopedArgs,
	success: Schema.Array(OverviewPoint),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [OverviewTag, OverviewReadTags.Overview],
}) {
	static readonly layer = this.toLayer(loadOverviewSeries)
}

export const LogArgs = Schema.Struct({ ...ScopedArgs.fields, namespaces: Names })
export type LogArgs = typeof LogArgs.Type

/**
 * The log volume card: one `count` series over logs, summed per bucket. It scans raw logs at
 * sub-hour buckets (seconds on a large org), so it goes alone and never holds the other cards.
 */
/** Reads the log volume outside the shared batch window. */
export const loadLogVolume = ({ startTime, endTime, environments, namespaces }: LogArgs) =>
	warehouseRead(
		getCustomChartTimeSeries({
			data: {
				source: "logs",
				metric: "count",
				groupBy: "none",
				startTime,
				endTime,
				filters: { serviceName: undefined, environments, namespaces },
			},
		}).pipe(
			outsideSharedBatch,
			Effect.map((response) =>
				Arr.map(response.data, (point) => ({
					bucket: point.bucket,
					throughput: Arr.reduce(Rec.values(point.series), 0, (sum, value) =>
						typeof value === "number" ? sum + value : sum,
					),
				})),
			),
		),
	)

export class GetLogVolume extends Query.Service<GetLogVolume>()("maple/GetOverviewLogVolume", {
	args: LogArgs,
	success: Schema.Array(FixedMetricRow),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [OverviewTag, OverviewReadTags.LogVolume],
}) {
	static readonly layer = this.toLayer(loadLogVolume)
}

/** Exact pre-sampling volume, only while sampling is on over every environment. */
export class GetThroughputRefinement extends Query.Service<GetThroughputRefinement>()(
	"maple/GetOverviewThroughputRefinement",
	{
		args: ScopedArgs,
		success: Schema.Array(RefinementPoint),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [OverviewTag, OverviewReadTags.Refinement],
	},
) {
	static readonly layer = this.toLayer(({ startTime, endTime, environments }) =>
		warehouseRead(
			Effect.map(
				getOverviewThroughputRefinement({
					data: { startTime, endTime, environments, samplingActive: true },
				}),
				(response) => response.data,
			),
		),
	)
}

/** Whether the org ever sent each signal: the empty states' copy and the setup card's first trace. */
export class ReadOverviewPresence extends Query.Service<ReadOverviewPresence>()(
	"maple/ReadOverviewPresence",
	{
		args: { orgId: Schema.String },
		success: SignalPresences,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [OverviewReadTags.Presence],
	},
) {
	static readonly layer = this.toLayer(({ orgId }) =>
		Effect.flatMap(loadSignalPresences(orgId), Effect.fromResult),
	)
}

// --- the live alert rows ------------------------------------------------------------------------

/** Live rows, or `Unavailable` when the sync failed or stalled before it delivered any. */
const liveRowsSchema = <S extends Schema.Top>(row: S) =>
	Schema.Union([
		Schema.TaggedStruct("Rows", { rows: Schema.Array(row) }),
		Schema.TaggedStruct("Unavailable", {}),
	])

type LiveRows<A> = Readonly<{ _tag: "Rows"; rows: ReadonlyArray<A> }> | Readonly<{ _tag: "Unavailable" }>

/**
 * The rows, with an end state for a sync that failed (`collection:sync-failed`) or stalled past
 * `loadTimeoutMs`: `Unavailable` until the first rows, which win from then on.
 */
const watchedRows = <A>(
	collectionId: string,
	loadTimeoutMs: number,
	rows: Stream.Stream<ReadonlyArray<A>>,
): Stream.Stream<LiveRows<A>> =>
	Stream.merge(
		Stream.map(rows, (value): LiveRows<A> => ({ _tag: "Rows", rows: value })),
		collectionLoadFailed(collectionId, (): LiveRows<A> => ({ _tag: "Unavailable" }), loadTimeoutMs),
	).pipe(
		Stream.mapAccum(
			() => false,
			(hasRows, item): readonly [boolean, ReadonlyArray<LiveRows<A>>] =>
				item._tag === "Rows" ? [true, [item]] : hasRows ? [true, []] : [false, [item]],
		),
	)

const LiveArgs = { orgId: Schema.String, loadTimeoutMs: Schema.Number }

/** `alert_incidents`, latest trigger first. */
export class AlertIncidentRows extends Query.StreamService<AlertIncidentRows>()("maple/AlertIncidentRows", {
	args: LiveArgs,
	success: liveRowsSchema(AlertIncidentRowSchema),
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			orgLiveQuery((set) =>
				liveQueryStream(
					(q) => q.from({ i: set.alertIncidents }).orderBy(({ i }) => i.last_triggered_at, "desc"),
					(rows) => rows,
				),
			),
			(live) =>
				({ orgId, loadTimeoutMs }: { readonly orgId: string; readonly loadTimeoutMs: number }) =>
					watchedRows(`alert_incidents:${orgId}`, loadTimeoutMs, live({ orgId })),
		),
	)
}

/** `alert_rules`, newest edit first. */
export class AlertRuleRows extends Query.StreamService<AlertRuleRows>()("maple/AlertRuleRows", {
	args: LiveArgs,
	success: liveRowsSchema(AlertRuleRowSchema),
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			orgLiveQuery((set) =>
				liveQueryStream(
					(q) => q.from({ r: set.alertRules }).orderBy(({ r }) => r.updated_at, "desc"),
					(rows) => rows,
				),
			),
			(live) =>
				({ orgId, loadTimeoutMs }: { readonly orgId: string; readonly loadTimeoutMs: number }) =>
					watchedRows(`alert_rules:${orgId}`, loadTimeoutMs, live({ orgId })),
		),
	)
}

/** `alert_rule_states`: synced beside the rules for the alerts pages, unread by the Overview. */
export class AlertRuleStateRows extends Query.StreamService<AlertRuleStateRows>()(
	"maple/AlertRuleStateRows",
	{
		args: { orgId: Schema.String },
		success: Schema.Array(AlertRuleStateRowSchema),
	},
) {
	static readonly layer = this.toLayer(
		orgLiveQuery((set) =>
			liveQueryStream(
				(q) => q.from({ s: set.alertRuleStates }),
				(rows) => rows,
			),
		),
	)
}

// --- the setup card -----------------------------------------------------------------------------

/** Both ingest keys for an engineer and up, the public one alone for a member. */
export const SetupKeys = Schema.Union([
	Schema.TaggedStruct("Ready", { publicKey: Schema.String, privateKey: Schema.NullOr(Schema.String) }),
	Schema.TaggedStruct("Failed", {}),
])
export type SetupKeys = typeof SetupKeys.Type

export class ReadSetupKeys extends Query.Service<ReadSetupKeys>()("maple/ReadSetupKeys", {
	args: { orgId: Schema.String },
	success: SetupKeys,
	staleTime: "Infinity",
}) {
	static readonly layer = this.toLayer(() =>
		retrieveSetupKeys.pipe(
			Effect.map((keys): SetupKeys => ({ _tag: "Ready", ...keys })),
			Effect.orElseSucceed((): SetupKeys => ({ _tag: "Failed" })),
		),
	)
}

/** The setup card's last hour of services, the pin applied; a poll asks again with a later window. */
export class GetSetupServices extends Query.Service<GetSetupServices>()("maple/GetSetupServices", {
	args: {
		orgId: Schema.String,
		startTime: Schema.String,
		endTime: Schema.String,
		pinnedNamespace: Schema.NullOr(Schema.String),
	},
	success: Schema.Array(SetupServiceRow),
	error: LoadFailure,
	staleTime: "Infinity",
}) {
	static readonly layer = this.toLayer(({ startTime, endTime, pinnedNamespace }) =>
		warehouseRead(
			Effect.map(
				getServiceOverview({
					data:
						pinnedNamespace === null
							? { startTime, endTime }
							: { startTime, endTime, namespaces: [pinnedNamespace] },
				}),
				(response) =>
					Arr.map(response.data, (row) => ({
						serviceName: String(row.serviceName),
						spanCount: row.spanCount ?? 0,
					})),
			),
		),
	)
}

/** The stored quick-start progress, read once per mount; the page keeps its own edits on top. */
export class ReadQuickStart extends Query.Service<ReadQuickStart>()("maple/ReadQuickStart", {
	args: { storageKey: Schema.String },
	success: QuickStartState,
	staleTime: "Infinity",
}) {
	static readonly layer = this.toLayer(({ storageKey }) => readQuickStartState(storageKey))
}
