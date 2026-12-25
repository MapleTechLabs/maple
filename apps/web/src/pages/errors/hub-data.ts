/** The errors hub's data: its wire shapes, the URL's list query and the join of issues with volume. */
import type { ErrorIssueDocument, IssueKind, WorkflowState } from "@maple/domain/http"
import {
	ERROR_ISSUE_SEARCH_MAX_LENGTH,
	V2ErrorIssue,
	type V2ErrorIssueListQuery,
} from "@maple/domain/http/v2"
import { encodeJson } from "@maple/views/data/request-key"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { Number as Num, Array as Arr, Effect, Option, Order, Schema, String as Str } from "effect"
import { errorIssueFromV2 } from "../../data/error-issues"
import type { TimeWindow } from "../../data/time-range"
import { severityRank } from "../../kit/issue-severity"
import type { ErrorsSearch } from "../../route/search"
import { buildErrorSignals, type ErrorSignal, indexInvestigationsByIssue } from "./model/kit/error-signal"
import {
	DEFAULT_HUB_SORT,
	DEFAULT_SEVERITY_FILTER,
	type HubSort,
	type HubView,
	hubViewOf,
	type SeverityFilter,
} from "./hub-params"

/** `ErrorsSummary` (`@maple/query-engine` route-rows). */
export const ErrorsSummary = Schema.Struct({
	totalErrors: Schema.Number,
	totalSpans: Schema.Number,
	errorRate: Schema.Number,
	affectedServicesCount: Schema.Number,
	affectedTracesCount: Schema.Number,
})
export type ErrorsSummary = typeof ErrorsSummary.Type

/** `ErrorByType` (`@maple/web-data/warehouse/errors`). */
export const VolumeRow = Schema.Struct({
	fingerprintHash: Schema.String,
	errorLabel: Schema.String,
	sampleMessage: Schema.String,
	count: Schema.Number,
	affectedServicesCount: Schema.Number,
	firstSeen: Schema.Date,
	lastSeen: Schema.Date,
})
export type VolumeRow = typeof VolumeRow.Type

/** `ErrorsSparkSeries`. */
export const SparkSeries = Schema.Struct({
	fingerprintHash: Schema.String,
	points: Schema.Array(Schema.Struct({ bucket: Schema.String, count: Schema.Number })),
})
export type SparkSeries = typeof SparkSeries.Type

/** One page of `errorIssues.list`. */
export const IssuePage = Schema.Struct({
	data: Schema.Array(V2ErrorIssue),
	hasMore: Schema.Boolean,
	nextCursor: Schema.NullOr(Schema.String),
})
export type IssuePage = typeof IssuePage.Type

/** A fingerprint's events in the window. */
export const RankedFingerprint = Schema.Struct({ fingerprintHash: Schema.String, count: Schema.Number })
export type RankedFingerprint = typeof RankedFingerprint.Type

/** The window's busiest issues and the ranking they came from, for the list `listKey` names. */
export const BusiestIssues = Schema.Struct({
	listKey: Schema.String,
	ranking: Schema.Array(RankedFingerprint),
	issues: Schema.Array(V2ErrorIssue),
})
export type BusiestIssues = typeof BusiestIssues.Type

export type Search = typeof ErrorsSearch.Type
export type ListQuery = typeof V2ErrorIssueListQuery.Type

/** `ERRORS_WINDOW`: the trend, count and totals look back a fixed day. */
export const ERRORS_WINDOW = "24h"
/** How many buckets the row sparkline gets. */
export const SPARK_BUCKETS = 32
/** Rows per page. */
export const PAGE_LIMIT = 50
/** How many fingerprints the impact sort ranks. */
export const VOLUME_RANK_LIMIT = 500
/** How many ranked fingerprints are looked up at once: the issues API's largest page. */
export const RANK_LOOKUP_LIMIT = 100
export const INVESTIGATIONS_LIMIT = 100

/** Regressed issues are open ones, so a link that asks for them on the Closed list reads as Open. */
export const viewOf = (search: Search): HubView => {
	const view = hubViewOf(search.view)
	return view === "closed" && search.regressed === true ? "open" : view
}
export const sortOf = (search: Search): HubSort => search.sort ?? DEFAULT_HUB_SORT
export const severityOf = (search: Search): SeverityFilter => search.severity ?? DEFAULT_SEVERITY_FILTER

/** The environment as telemetry carries it: "unknown" stands for events that name none. */
const environmentOf = (search: Search): Option.Option<string> =>
	Option.map(Option.liftPredicate(search.env ?? "", Str.isNonEmpty), (env) =>
		env === "unknown" ? "" : env,
	)

/** The sidebar's service and environment narrow the warehouse side too. */
export const warehouseFiltersOf = (orgId: string, search: Search, window: TimeWindow) => ({
	orgId,
	startTime: window.startTime,
	endTime: window.endTime,
	services: search.service ? [search.service] : undefined,
	deploymentEnvs: Option.getOrUndefined(Option.map(environmentOf(search), Arr.of)),
})

/** Every param a filter the issues API applies itself. */
export const listQueryOf = (search: Search): ListQuery => {
	const view = viewOf(search)
	const sort = sortOf(search)
	const severity = severityOf(search)
	const environment = environmentOf(search)
	return {
		limit: PAGE_LIMIT,
		sort: sort === "severity" ? "severity" : "last_seen",
		...(severity !== "all" ? { severity } : undefined),
		...(search.service ? { service_name: search.service } : undefined),
		...Option.match(environment, {
			onNone: () => undefined,
			onSome: (deployment_environment) => ({ deployment_environment }),
		}),
		...(search.kind ? { kind: search.kind } : undefined),
		...(search.regressed === true
			? { workflow_state: "regressed" as const }
			: view === "all"
				? undefined
				: { state: view }),
		...(view === "open" ? undefined : { include_archived: "true" as const }),
		...(search.q ? { search: Str.slice(0, ERROR_ISSUE_SEARCH_MAX_LENGTH)(search.q) } : undefined),
	}
}

/** Names the list a search asks for: its filters, not its window. */
export const listKeyOf = (search: Search): string => encodeJson(listQueryOf(search))

/** The impact sort's read of the window's busiest issues, under the list's own filters. */
export const busiestArgsOf = (orgId: string, search: Search, window: TimeWindow) => ({
	...warehouseFiltersOf(orgId, search, window),
	listKey: listKeyOf(search),
	limit: VOLUME_RANK_LIMIT,
	query: listQueryOf(search),
})

/**
 * Looks ranked fingerprints up busiest first until `wanted` issues match, a page by default. The warehouse cannot
 * apply the list's severity, state or search, so the busiest may all be filtered out.
 */
export const busiestMatches = <E, R>(
	ranking: ReadonlyArray<RankedFingerprint>,
	lookUp: (hashes: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<V2ErrorIssue>, E, R>,
	wanted = PAGE_LIMIT,
): Effect.Effect<ReadonlyArray<V2ErrorIssue>, E, R> =>
	Effect.reduce(
		Arr.chunksOf(ranking, RANK_LOOKUP_LIMIT),
		(): ReadonlyArray<V2ErrorIssue> => [],
		(found, chunk) =>
			found.length >= wanted
				? Effect.succeed(found)
				: Effect.map(lookUp(Arr.map(chunk, (row) => row.fingerprintHash)), (issues) =>
						Arr.dedupeWith([...found, ...issues], (a, b) => a.id === b.id),
					),
	)

const VIEW_STATES = {
	open: ["triage", "regressed", "todo", "in_progress", "in_review"],
	closed: ["verifying", "done", "cancelled", "wontfix"],
	all: "all",
} satisfies Record<HubView, ReadonlyArray<WorkflowState> | "all">

export const viewCovers = (view: HubView, state: WorkflowState): boolean => {
	const states: ReadonlyArray<string> | "all" = VIEW_STATES[view]
	return states === "all" || states.includes(state)
}

/** Most occurrences in the window first; a signal without a count sorts last. */
const byVolume = Order.flip(Order.mapInput(Order.Number, (signal: ErrorSignal) => signal.windowCount ?? -1))

/** The impact list's parts, in order. */
export const HUB_SECTIONS = ["new", "earlier", "other"] as const
export type HubSection = (typeof HUB_SECTIONS)[number]

/** New or back since `sinceMs`; alerts and integrations count no events, so they never rank. */
export const sectionOf = (signal: ErrorSignal, sinceMs: number): HubSection => {
	const { issue } = signal
	if (issue.kind !== "error") return "other"
	const isBack =
		issue.workflowState === "regressed" ||
		(issue.lastRegressedAt !== null && toEpochMs(issue.lastRegressedAt) >= sinceMs)
	return isBack || toEpochMs(issue.firstSeenAt) >= sinceMs ? "new" : "earlier"
}

/** Only the open issues by impact read in parts; a closed one is neither new nor back. */
export const isSectioned = (search: Search): boolean =>
	sortOf(search) === "volume" && viewOf(search) === "open"

const byLastSeen = Order.flip(Order.mapInput(Order.String, (signal: ErrorSignal) => signal.lastSeenAt))

export type ImpactOrder = Readonly<{
	/** The ranking's counts, not the rows' own: those arrive later and would move drawn rows. */
	ranking: ReadonlyArray<RankedFingerprint>
	/** Where the "new" part starts; `null` keeps the list in one part. */
	sinceMs: number | null
}>

const byImpact = (signals: ReadonlyArray<ErrorSignal>, { ranking, sinceMs }: ImpactOrder) => {
	const counts = new Map(Arr.map(ranking, (row) => [row.fingerprintHash, row.count]))
	const rankedCount = new Map(
		Arr.map(signals, (signal) => [
			signal.id,
			Num.sumAll(Arr.map(signal.issue.fingerprintHashes, (hash) => counts.get(hash) ?? 0)),
		]),
	)
	const byCount = Order.flip(
		Order.mapInput(Order.Number, (signal: ErrorSignal) => rankedCount.get(signal.id) ?? 0),
	)
	const byPart = Order.mapInput(Order.Number, (signal: ErrorSignal) =>
		sinceMs === null ? 0 : HUB_SECTIONS.indexOf(sectionOf(signal, sinceMs)),
	)
	return Order.combine(Order.combine(byPart, byCount), byLastSeen)
}

export const sortSignals = (
	signals: ReadonlyArray<ErrorSignal>,
	sort: HubSort,
	impact: ImpactOrder,
): ReadonlyArray<ErrorSignal> =>
	sort === "volume"
		? Arr.sort(signals, byImpact(signals, impact))
		: sort === "severity"
			? Arr.sort(
					signals,
					Order.combine(
						Order.mapInput(Order.Number, (signal: ErrorSignal) => severityRank(signal.severity)),
						byVolume,
					),
				)
			: Arr.sort(signals, (a: ErrorSignal, b: ErrorSignal) =>
					Str.localeCompare(a.lastSeenAt)(b.lastSeenAt),
				)

/** Issues across the loaded pages, first page wins, narrowed to the view. */
export const uniqueIssues = (
	pages: ReadonlyArray<ReadonlyArray<ErrorIssueDocument>>,
	view: HubView,
): ReadonlyArray<ErrorIssueDocument> =>
	Arr.filter(
		Arr.dedupeWith(Arr.flatten(pages), (a, b) => a.id === b.id),
		(issue) => viewCovers(view, issue.workflowState),
	)

export const KIND_LABEL = {
	error: "Exceptions",
	alert: "Alert rules",
	integration: "Integrations",
} satisfies Record<IssueKind, string>

export type FilterParam = "service" | "env" | "kind" | "regressed"

export type FilterChip = Readonly<{ param: FilterParam; label: string; values: ReadonlyArray<string> }>

export const errorFilterChips = (search: Search): ReadonlyArray<FilterChip> => [
	...(search.service ? [{ param: "service" as const, label: "Service", values: [search.service] }] : []),
	...(search.env ? [{ param: "env" as const, label: "Environment", values: [search.env] }] : []),
	...(search.kind ? [{ param: "kind" as const, label: "Source", values: [KIND_LABEL[search.kind]] }] : []),
	...(search.regressed === true
		? [{ param: "regressed" as const, label: "State", values: ["Regressed"] }]
		: []),
]

export const hasErrorFilters = (search: Search): boolean => errorFilterChips(search).length > 0

/** Warehouse `YYYY-MM-DD HH:mm:ss` (UTC) to epoch ms; `null` when it does not parse. */
const warehouseMs = (value: string): number | null => {
	const ms = toEpochMs(value)
	return Number.isNaN(ms) ? null : ms
}

/** The spark's bucket width: the window over `SPARK_BUCKETS`, at least a minute. */
export const bucketSecondsOf = (window: TimeWindow): number => {
	const startMs = warehouseMs(window.startTime)
	const endMs = warehouseMs(window.endTime)
	if (startMs === null || endMs === null || endMs <= startMs) return 3600
	return Num.ReducerMax.combine(
		60,
		Num.round(Num.divideUnsafe(Num.divideUnsafe(Num.subtract(endMs, startMs), 1000), SPARK_BUCKETS), 0),
	)
}

export const sparkWindowOf = (window: TimeWindow | null) =>
	window === null
		? { startMs: 0, endMs: 0, bucketMs: 0 }
		: {
				startMs: warehouseMs(window.startTime) ?? 0,
				endMs: warehouseMs(window.endTime) ?? 0,
				bucketMs: Num.multiply(bucketSecondsOf(window), 1000),
			}

/** The loaded pages' issues, as documents, narrowed to the view. */
export const issuesOf = (
	pages: ReadonlyArray<ReadonlyArray<V2ErrorIssue>>,
	search: Search,
): ReadonlyArray<ErrorIssueDocument> =>
	uniqueIssues(
		Arr.map(pages, (page) => Arr.map(page, errorIssueFromV2)),
		viewOf(search),
	)

/** Issues joined with the warehouse volume, the spark series and live investigations, sorted. */
export const signalsOf = (
	issues: ReadonlyArray<ErrorIssueDocument>,
	joined: Readonly<{
		volume: ReadonlyArray<VolumeRow>
		spark: ReadonlyArray<SparkSeries>
		investigations: Parameters<typeof indexInvestigationsByIssue>[0]
	}>,
	search: Search,
	impact: ImpactOrder,
): ReadonlyArray<ErrorSignal> =>
	sortSignals(
		buildErrorSignals({
			issues,
			warehouse: joined.volume,
			spark: joined.spark,
			investigations: indexInvestigationsByIssue(joined.investigations),
		}),
		sortOf(search),
		impact,
	)
