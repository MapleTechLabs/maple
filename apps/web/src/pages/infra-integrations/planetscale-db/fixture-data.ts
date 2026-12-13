/** The PlanetScale database page's fixture rows and states, shared by its baselines, parity, story tests and lab. */
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Array as Arr, String as Str } from "effect"
import type {
	BranchStat,
	DatabaseList,
	EventEntry,
	PlanetscaleStatus,
	QueryInsights,
	TimeseriesRow,
} from "../model/planetscale/data"
import type { InfraPlanetscaleDatabaseSearch } from "../../../route/search"
import { database, inventory, NOW, status } from "../planetscale-list/fixture-data"

export { NOW }

export type DatabaseSearch = typeof InfraPlanetscaleDatabaseSearch.Type

export const DB = "maple"

type Answer<A> = { readonly ok: A } | { readonly failed: LoadFailure }

export type DatabaseAnswers = Readonly<{
	search?: DatabaseSearch
	dbName?: string
	status?: Answer<PlanetscaleStatus>
	databases?: Answer<DatabaseList>
	branchStats?: Answer<ReadonlyArray<BranchStat>>
	timeseries?: Answer<ReadonlyArray<TimeseriesRow>>
	events?: Answer<ReadonlyArray<EventEntry>>
	insights?: Answer<QueryInsights>
	/** The chart library and theme colours are in, so the plots draw. */
	chartEnv?: boolean
}>

export const INVENTORY = inventory([
	database(DB, "postgresql", "us-east", "ready", ["main", "staging", "pr-42"]),
	database("billing", "mysql", "us-west"),
])

export const branchStat = (branch: string, connections: number, storage: number | null): BranchStat => ({
	branch,
	database: DB,
	connectionsAvg: connections,
	connectionsMax: Num.multiply(connections, 1.5),
	cpuMaxPercent: Num.sum(30, Num.divideUnsafe(connections, 10)),
	memMaxPercent: 60,
	replicaLagMaxSeconds: 0.4,
	storageUsedPercent: storage,
})

export const BRANCH_STATS = [branchStat("main", 120, 72), branchStat("staging", 8, 12)]

/** Hourly buckets over the default 12h window, ending at `NOW`. */
export const SERIES: ReadonlyArray<TimeseriesRow> = Arr.makeBy(12, (index) => ({
	bucket: `2026-10-01 ${Str.padStart(2, "0")(String(index))}:00:00`,
	connectionsAvg: Num.sum(100, Num.multiply(index, 4)),
	cpuMaxPercent: Num.sum(30, index),
	memMaxPercent: 60,
	replicaLagMaxSeconds: 0.3,
	storageUsedPercent: Num.sum(70, Num.multiply(index, 0.2)),
}))

const event = (
	id: string,
	eventType: string,
	title: string,
	occurredAt: number,
	overrides: Partial<EventEntry> = {},
): EventEntry => ({
	id,
	databaseName: DB,
	branchName: "main",
	category: "deploy_request",
	eventType,
	state: null,
	externalId: id,
	title,
	source: "webhook",
	actorLogin: "octocat",
	url: `https://app.planetscale.com/acme/${DB}/deploy-requests/${id}`,
	occurredAt,
	...overrides,
})

export const EVENTS: ReadonlyArray<EventEntry> = [
	event(
		"12",
		"deploy_request.schema_applied",
		"Add index on orders.customer_id",
		Num.subtract(NOW, Num.multiply(2, 3_600_000)),
	),
	event("11", "branch.sleeping", "pr-42 went to sleep", Num.subtract(NOW, Num.multiply(5, 3_600_000)), {
		branchName: "pr-42",
		actorLogin: null,
		url: null,
	}),
]

export const insights = (overrides: Partial<QueryInsights> = {}): QueryInsights => ({
	branch: "main",
	unavailableReason: null,
	rows: [
		{
			fingerprint: "f1",
			normalizedSql: "select * from orders where customer_id = ?",
			statementType: "select",
			queryCount: 9_000,
			errorCount: 0,
			errorRate: 0,
			totalDurationMillis: 54_000,
			timePerQueryMillis: 6,
			p50LatencyMillis: 4,
			p99LatencyMillis: 40,
			rowsReadPerQuery: 12,
			lastRunAt: Num.subtract(NOW, 60_000),
		},
		{
			fingerprint: "f2",
			normalizedSql: "update carts set updated_at = now() where id = ?",
			statementType: "update",
			queryCount: 2_000,
			errorCount: 60,
			errorRate: 0.03,
			totalDurationMillis: 6_000,
			timePerQueryMillis: 3,
			p50LatencyMillis: 2,
			p99LatencyMillis: 18,
			rowsReadPerQuery: 1,
			lastRunAt: null,
		},
	],
	...overrides,
})

const failure = (message: string) => toLoadFailure(new Error(message))
const ok = <A>(value: A) => ({ ok: value })

export const LOADED: DatabaseAnswers = {
	status: ok(status()),
	databases: ok(INVENTORY),
	branchStats: ok(BRANCH_STATS),
	timeseries: ok(SERIES),
	events: ok(EVENTS),
	insights: ok(insights()),
	chartEnv: true,
}

export const DATABASE_STATES: ReadonlyArray<readonly [string, DatabaseAnswers]> = [
	["loading", {}],
	["loaded", LOADED],
	["charts-loading", { ...LOADED, chartEnv: false }],
	["reads-loading", { status: ok(status()), databases: ok(INVENTORY), chartEnv: true }],
	["not-connected", { status: ok(status({ connected: false, organization: null })) }],
	[
		"never-collected",
		{ ...LOADED, status: ok(status({ api_metrics: { last_polled_at: null, last_error: null } })) },
	],
	["revoked", { ...LOADED, status: ok(status({ revoked_at: "2026-10-01T10:00:00.000Z" })) }],
	[
		"metrics-failing",
		{
			...LOADED,
			status: ok(
				status({
					api_metrics: { last_polled_at: "2026-10-01T11:58:00.000Z", last_error: "timeout" },
				}),
			),
		},
	],
	["one-branch", { ...LOADED, search: { branches: ["staging"] } }],
	["two-branches", { ...LOADED, search: { branches: ["main", "staging"] } }],
	["filtered", { ...LOADED, search: { branchStates: ["ready"], branchRoles: ["development"] } }],
	["unknown-branch", { ...LOADED, search: { branches: ["gone"] } }],
	["no-data-branch", { ...LOADED, search: { branches: ["pr-42"] }, timeseries: ok([]) }],
	[
		"reads-failed",
		{
			...LOADED,
			branchStats: { failed: failure("branch stats unavailable") },
			timeseries: { failed: failure("warehouse timeout") },
			events: { failed: failure("events unavailable") },
			insights: { failed: failure("insights unavailable") },
		},
	],
	[
		"insights-unavailable",
		{
			...LOADED,
			insights: ok(
				insights({ unavailableReason: "Query Insights is off for this database.", rows: [] }),
			),
		},
	],
	["quiet", { ...LOADED, events: ok([]), insights: ok(insights({ rows: [] })) }],
	["unknown-database", { ...LOADED, dbName: "gone-db", branchStats: ok([]), timeseries: ok([]) }],
	[
		"custom-range",
		{ ...LOADED, search: { startTime: "2026-09-30 00:00:00", endTime: "2026-09-30 12:00:00" } },
	],
]
