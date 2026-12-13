/** The PlanetScale database page's derived state: its database, branch candidates and the scoped reads' inputs. */
import type { ChartEventMarker, EventTone } from "@maple/views/charts/event-marker-spec"
import { chartBucketSeconds } from "@maple/views/charts/infra-metric-series"
import { DateTime, Array as Arr, Option, String as Str } from "effect"
import type { TimeWindow } from "../../../data/time-range"
import {
	type BranchCandidate,
	type BranchResolution,
	mergeBranchCandidates,
	orderBranches,
	resolveSelectedBranch,
} from "../model/planetscale/branch-selection"
import type {
	BranchStat,
	DatabaseList,
	EpochWindowInput,
	EventEntry,
	PlanetscaleStatus,
	TimeseriesInput,
} from "../model/planetscale/data"
import { filtersFromSearch, type PlanetScaleFilters, soleSelectedBranch } from "../model/planetscale/filters"
import { metricsNeverCollected } from "../model/planetscale/setup-steps"
import type { InfraPlanetscaleDatabaseSearch } from "../../../route/search"

type Search = typeof InfraPlanetscaleDatabaseSearch.Type

/** What the page has read: each `null` until it loaded. */
export type DatabaseState = Readonly<{
	dbName: string
	search: Search
	status: PlanetscaleStatus | null
	databases: DatabaseList | null
	branchStats: ReadonlyArray<BranchStat> | null
}>

export const filtersOf = (state: DatabaseState): PlanetScaleFilters => filtersFromSearch(state.search)

export const databaseOf = (state: DatabaseState) =>
	Option.getOrNull(Arr.findFirst(state.databases?.databases ?? [], (db) => db.name === state.dbName))

export const neverCollectedOf = (state: DatabaseState): boolean =>
	state.status !== null && state.status.connected && metricsNeverCollected(state.status)

export const candidatesOf = (state: DatabaseState): ReadonlyArray<BranchCandidate> =>
	orderBranches(
		mergeBranchCandidates(
			databaseOf(state)?.branches ?? [],
			state.branchStats ?? [],
			state.status?.scrape_target?.include_branches ?? [],
			state.status?.scrape_target?.exclude_branches ?? [],
		),
	)

export const resolutionOf = (state: DatabaseState): BranchResolution =>
	resolveSelectedBranch(candidatesOf(state), soleSelectedBranch(filtersOf(state)) ?? undefined)

export const selectedBranchOf = (state: DatabaseState): BranchCandidate | null => {
	const resolution = resolutionOf(state)
	return resolution.kind === "resolved" ? resolution.branch : null
}

const withBranch = <A extends object>(input: A, branch: string | undefined): A =>
	branch === undefined ? input : { ...input, branch }

export const timeseriesInputOf = (state: DatabaseState, window: TimeWindow): TimeseriesInput =>
	withBranch(
		{
			database: state.dbName,
			startTime: window.startTime,
			endTime: window.endTime,
			bucketSeconds: chartBucketSeconds(window.startTime, window.endTime),
		},
		selectedBranchOf(state)?.name,
	)

/** `warehouseTimeToMs`: Query Insights reads it as UTC. */
const utcMs = (value: string) =>
	Option.getOrUndefined(DateTime.make(`${Str.replace(" ", "T")(value)}Z`))?.epochMilliseconds ?? Number.NaN

/** The events read takes the window's bounds read as browser-local time, as the Foldkit page did. */
export const eventsInputOf = (state: DatabaseState, window: TimeWindow): EpochWindowInput =>
	withBranch(
		{
			database: state.dbName,
			startTime:
				Option.getOrUndefined(DateTime.make(window.startTime))?.epochMilliseconds ?? Number.NaN,
			endTime: Option.getOrUndefined(DateTime.make(window.endTime))?.epochMilliseconds ?? Number.NaN,
		},
		selectedBranchOf(state)?.name,
	)

export const insightsInputOf = (state: DatabaseState, window: TimeWindow): EpochWindowInput => ({
	...withBranch(
		{ database: state.dbName, startTime: utcMs(window.startTime), endTime: utcMs(window.endTime) },
		selectedBranchOf(state)?.name,
	),
	limit: 12,
})

type Presentation = Readonly<{ tone: EventTone; short: string; onChart: boolean }>

const DEFAULT_PRESENTATION: Presentation = { tone: "neutral", short: "Event", onChart: false }

const PRESENTATION = new Map<string, Presentation>([
	["deploy_request.opened", { tone: "neutral", short: "DR opened", onChart: false }],
	["deploy_request.queued", { tone: "neutral", short: "DR queued", onChart: false }],
	["deploy_request.in_progress", { tone: "neutral", short: "Deploying", onChart: true }],
	["deploy_request.pending_cutover", { tone: "neutral", short: "Cutover", onChart: true }],
	["deploy_request.schema_applied", { tone: "neutral", short: "Deploy", onChart: true }],
	["deploy_request.errored", { tone: "crit", short: "Deploy failed", onChart: true }],
	["deploy_request.reverted", { tone: "warn", short: "Reverted", onChart: true }],
	["deploy_request.closed", { tone: "neutral", short: "DR closed", onChart: false }],
	["branch.ready", { tone: "neutral", short: "Ready", onChart: false }],
	["branch.sleeping", { tone: "neutral", short: "Asleep", onChart: false }],
	["branch.primary_promoted", { tone: "warn", short: "Promoted", onChart: true }],
	["branch.start_maintenance", { tone: "warn", short: "Maintenance", onChart: true }],
	["branch.out_of_memory", { tone: "crit", short: "OOM", onChart: true }],
	["branch.anomaly", { tone: "crit", short: "Anomaly", onChart: true }],
	["cluster.storage", { tone: "warn", short: "Storage", onChart: true }],
	["keyspace.storage", { tone: "warn", short: "Storage", onChart: true }],
	["database.access_request", { tone: "neutral", short: "Access request", onChart: false }],
])

export const presentEvent = (eventType: string): Presentation =>
	PRESENTATION.get(eventType) ?? DEFAULT_PRESENTATION

export const eventsToChartMarkers = (events: ReadonlyArray<EventEntry>): ReadonlyArray<ChartEventMarker> =>
	Arr.flatMap(events, (event) => {
		const presentation = presentEvent(event.eventType)
		return presentation.onChart
			? [
					{
						id: event.id,
						at: DateTime.formatIso(DateTime.makeUnsafe(event.occurredAt)),
						label: presentation.short,
						tone: presentation.tone,
					},
				]
			: []
	})
