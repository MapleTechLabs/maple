import { SERVICE_EDGE_ROW_LIMIT } from "@maple/domain/query-engine"
import { Array as Arr } from "effect"
import * as Num from "effect/Number"
import { ServiceDbQuerySummaryResponse } from "@maple/domain/http"
import type { SignalPresences } from "@maple/views/data/signal-presence"
import type { ServiceMapSearch } from "../../route/search"
import type { MapBundle } from "./data"
import { MAP_NAMESPACES_BUNDLE } from "../../lab/service-map-namespaces-fixture"
import { MAP_RUNTIMES_BUNDLE, MAP_RUNTIMES_ENVIRONMENTS } from "../../lab/service-map-runtimes-fixture"

// The service map's states, shared by the Foldkit baselines and the native page's parity, story
// and lab fixtures. Times are explicit UTC.

export type Bundle = MapBundle

/** 2026-10-24T15:00:00Z. */
export const MAP_NOW = 1_792_854_000_000
export const MAP_WINDOW = { startTime: "2026-10-24 14:00:00", endTime: "2026-10-24 15:00:00" }
export const MAP_FACETS_WINDOW = { startTime: "2026-10-23 15:00:00", endTime: "2026-10-24 15:00:00" }

export const EMPTY_BUNDLE: Bundle = {
	edges: [],
	dbEdges: [],
	dbEdgesTimedOut: false,
	overview: [],
	platforms: [],
	workloads: [],
	runtimes: [],
}

export const DB_NODE = "db:postgresql:fleet"

export const DB_SUMMARY = new ServiceDbQuerySummaryResponse({
	summary: {
		queryCount: 186_400,
		estimatedQueryCount: 186_400,
		errorCount: 64,
		estimatedErrorCount: 64,
		errorRate: Num.divideUnsafe(64, 186_400),
		avgDurationMs: 3.8,
		p50DurationMs: 2.1,
		p95DurationMs: 12.6,
		activeServiceCount: 1,
	},
	timeseries: [
		{
			bucket: "2026-10-24 14:00:00",
			queryCount: 90_000,
			estimatedQueryCount: 90_000,
			errorCount: 30,
			errorRate: Num.divideUnsafe(30, 90_000),
			avgDurationMs: 3.6,
			p50DurationMs: 2,
			p95DurationMs: 11.8,
		},
		{
			bucket: "2026-10-24 14:30:00",
			queryCount: 96_400,
			estimatedQueryCount: 96_400,
			errorCount: 34,
			errorRate: Num.divideUnsafe(34, 96_400),
			avgDurationMs: 4,
			p50DurationMs: 2.2,
			p95DurationMs: 13.4,
		},
	],
	topQueries: [
		{
			queryKey: "q1",
			queryLabel: "SELECT vehicles",
			sampleStatement: "SELECT * FROM vehicles WHERE fleet_id = $1",
			sampleService: "fleet-api",
			serviceCount: 1,
			queryCount: 120_000,
			estimatedQueryCount: 120_000,
			errorCount: 12,
			errorRate: Num.divideUnsafe(12, 120_000),
			avgDurationMs: 2.4,
			p50DurationMs: 1.8,
			p95DurationMs: 7.2,
			lastSeen: "2026-10-24 14:59:40",
		},
		{
			queryKey: "q2",
			queryLabel: "UPDATE positions",
			sampleStatement: "UPDATE positions SET lat = $1, lon = $2 WHERE vehicle_id = $3",
			sampleService: "fleet-api",
			serviceCount: 1,
			queryCount: 66_400,
			estimatedQueryCount: 66_400,
			errorCount: 52,
			errorRate: Num.divideUnsafe(52, 66_400),
			avgDurationMs: 6.3,
			p50DurationMs: 3.1,
			p95DurationMs: 21.5,
			lastSeen: "2026-10-24 14:59:58",
		},
	],
})

const [FIRST_EDGE] = MAP_RUNTIMES_BUNDLE.edges

/** As many edges as the API sends: the fleet's own, then one caller's many quiet jobs. */
export const MAP_AT_LIMIT_BUNDLE: Bundle = {
	...MAP_RUNTIMES_BUNDLE,
	edges: [
		...MAP_RUNTIMES_BUNDLE.edges,
		...(FIRST_EDGE === undefined
			? []
			: Arr.makeBy(Num.subtract(SERVICE_EDGE_ROW_LIMIT, MAP_RUNTIMES_BUNDLE.edges.length), (index) => ({
					...FIRST_EDGE,
					targetService: `job-${Num.increment(index)}`,
				}))),
	],
}

/** How the fixture answers one state's reads; `pending` leaves that read unanswered. */
export type MapAnswers = Readonly<{
	search?: typeof ServiceMapSearch.Type
	facets?: ReadonlyArray<string> | "failed" | "pending"
	bundle?: Bundle | "failed" | "pending"
	presence?: SignalPresences
	/** ELK answers and the canvas measures its cards; off, the map stays on its skeleton. */
	isRevealed?: boolean
	selected?: string
	isInfrastructureTab?: boolean
	dbSummary?: ServiceDbQuerySummaryResponse | "failed" | "pending"
	isChartReady?: boolean
	pinnedNamespace?: string
}>

const PRESENT: SignalPresences = { traces: { status: "present", lastSeenMs: MAP_NOW } }
const ABSENT: SignalPresences = { traces: { status: "absent", lastSeenMs: null } }

const loaded: MapAnswers = {
	facets: MAP_RUNTIMES_ENVIRONMENTS,
	bundle: MAP_RUNTIMES_BUNDLE,
	presence: PRESENT,
	isRevealed: true,
}

export const MAP_STATES: ReadonlyArray<readonly [string, MapAnswers]> = [
	["loading", { facets: "pending", bundle: "pending" }],
	["facets-failed", { facets: "failed", bundle: "pending" }],
	["bundle-failed", { facets: MAP_RUNTIMES_ENVIRONMENTS, bundle: "failed" }],
	["laying-out", { ...loaded, isRevealed: false }],
	["empty-presence-unknown", { facets: MAP_RUNTIMES_ENVIRONMENTS, bundle: EMPTY_BUNDLE }],
	["empty-absent", { facets: MAP_RUNTIMES_ENVIRONMENTS, bundle: EMPTY_BUNDLE, presence: ABSENT }],
	["empty-present", { facets: MAP_RUNTIMES_ENVIRONMENTS, bundle: EMPTY_BUNDLE, presence: PRESENT }],
	["loaded", loaded],
	["db-timed-out", { ...loaded, bundle: { ...MAP_RUNTIMES_BUNDLE, dbEdges: [], dbEdgesTimedOut: true } }],
	["edge-limit", { ...loaded, bundle: MAP_AT_LIMIT_BUNDLE }],
	["namespaces", { ...loaded, bundle: MAP_NAMESPACES_BUNDLE }],
	["pinned-namespace", { ...loaded, bundle: MAP_NAMESPACES_BUNDLE, pinnedNamespace: "shop" }],
	["selected-service", { ...loaded, selected: "fleet-api" }],
	["selected-service-infrastructure", { ...loaded, selected: "fleet-api", isInfrastructureTab: true }],
	["selected-database-loading", { ...loaded, selected: DB_NODE, dbSummary: "pending" }],
	["selected-database-failed", { ...loaded, selected: DB_NODE, dbSummary: "failed" }],
	["selected-database", { ...loaded, selected: DB_NODE, dbSummary: DB_SUMMARY }],
	["selected-database-charts", { ...loaded, selected: DB_NODE, dbSummary: DB_SUMMARY, isChartReady: true }],
	["focused", { ...loaded, search: { focusService: "fleet-api" } }],
	["focused-hide", { ...loaded, search: { focusService: "fleet-api", focusMode: "hide" } }],
	["all-environments", { ...loaded, search: { environment: "__all__" } }],
	["custom-range", { ...loaded, search: { startTime: MAP_WINDOW.startTime, endTime: MAP_WINDOW.endTime } }],
	["view-3d", { ...loaded, search: { view: "3d" } }],
	["view-tiles", { ...loaded, search: { view: "tiles" } }],
	["view-tiles-selected", { ...loaded, search: { view: "tiles" }, selected: "fleet-api" }],
]
