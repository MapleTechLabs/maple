/** The errors hub's data: its wire shapes, the URL's list query and the join of issues with volume. */
import type { ErrorIssueDocument, IssueKind, WorkflowState } from "@maple/domain/http"
import {
	ERROR_ISSUE_SEARCH_MAX_LENGTH,
	V2ErrorIssue,
	type V2ErrorIssueListQuery,
} from "@maple/domain/http/v2"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { Number as Num, Array as Arr, Order, Schema, String as Str } from "effect"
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

export type Search = typeof ErrorsSearch.Type
export type ListQuery = typeof V2ErrorIssueListQuery.Type

/** `ERRORS_WINDOW`: the trend, count and totals look back a fixed day. */
export const ERRORS_WINDOW = "24h"
/** How many buckets the row sparkline gets. */
export const SPARK_BUCKETS = 32
/** Rows per page. */
export const PAGE_LIMIT = 50
/** How many fingerprints a volume-ranked list considers. */
export const VOLUME_RANK_LIMIT = 100
export const INVESTIGATIONS_LIMIT = 100

export const viewOf = (search: Search): HubView => hubViewOf(search.view)
export const sortOf = (search: Search): HubSort => search.sort ?? DEFAULT_HUB_SORT
export const severityOf = (search: Search): SeverityFilter => search.severity ?? DEFAULT_SEVERITY_FILTER

/** The sidebar's service and environment narrow the warehouse side too. */
export const warehouseFiltersOf = (orgId: string, search: Search, window: TimeWindow) => ({
	orgId,
	startTime: window.startTime,
	endTime: window.endTime,
	services: search.service ? [search.service] : undefined,
	deploymentEnvs: search.env ? [search.env] : undefined,
})

/** Every param a filter the issues API applies itself. */
export const listQueryOf = (search: Search, rankedHashes: ReadonlyArray<string> | null): ListQuery => {
	const view = viewOf(search)
	const sort = sortOf(search)
	const severity = severityOf(search)
	return {
		limit: PAGE_LIMIT,
		sort: sort === "severity" ? "severity" : "last_seen",
		...(severity !== "all" ? { severity } : undefined),
		...(search.service ? { service_name: search.service } : undefined),
		...(search.env ? { deployment_environment: search.env } : undefined),
		...(search.kind ? { kind: search.kind } : undefined),
		...(search.regressed === true
			? { workflow_state: "regressed" as const }
			: view === "all"
				? undefined
				: { state: view }),
		...(view === "open" ? undefined : { include_archived: "true" as const }),
		...(search.q ? { search: Str.slice(0, ERROR_ISSUE_SEARCH_MAX_LENGTH)(search.q) } : undefined),
		...(rankedHashes === null ? undefined : { fingerprint_hash: Arr.join(rankedHashes, ",") }),
	}
}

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

export const sortSignals = (signals: ReadonlyArray<ErrorSignal>, sort: HubSort): ReadonlyArray<ErrorSignal> =>
	sort === "volume"
		? Arr.sort(signals, byVolume)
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
	pages: ReadonlyArray<IssuePage>,
	search: Search,
): ReadonlyArray<ErrorIssueDocument> =>
	uniqueIssues(
		Arr.map(pages, (page) => Arr.map(page.data, errorIssueFromV2)),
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
): ReadonlyArray<ErrorSignal> =>
	sortSignals(
		buildErrorSignals({
			issues,
			warehouse: joined.volume,
			spark: joined.spark,
			investigations: indexInvestigationsByIssue(joined.investigations),
		}),
		sortOf(search),
	)
