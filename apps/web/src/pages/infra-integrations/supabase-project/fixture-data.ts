/** The Supabase project page's fixture rows and states, shared by its baselines, parity, story tests and lab. */
import {
	SupabaseApiTopPathsResponse,
	SupabaseApiTrafficResponse,
	SupabaseLogIssuesResponse,
	SupabaseProjectCallersResponse,
	SupabaseProjectInsights,
	type SupabaseIntegrationStatus,
} from "@maple/domain/http"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Array as Arr, Schema, String as Str } from "effect"
import type { SupabaseProjectRow, SupabaseProjectTimeseriesRow } from "../model/supabase/model"
import type { InfraSupabaseProjectSearch } from "../../../route/search"
import { NOW, project, row, status } from "../supabase-list/fixture-data"

export { NOW }

export type ProjectSearch = typeof InfraSupabaseProjectSearch.Type

export const REF = "storefrontaaaaaaaaaa"

type Answer<A> = { readonly ok: A } | { readonly failed: LoadFailure }

export type ProjectAnswers = Readonly<{
	search?: ProjectSearch
	projectRef?: string
	status?: Answer<SupabaseIntegrationStatus>
	projects?: Answer<ReadonlyArray<SupabaseProjectRow>>
	timeseries?: Answer<ReadonlyArray<SupabaseProjectTimeseriesRow>>
	traffic?: Answer<SupabaseApiTrafficResponse>
	topPaths?: Answer<SupabaseApiTopPathsResponse>
	callers?: Answer<SupabaseProjectCallersResponse>
	issues?: Answer<SupabaseLogIssuesResponse>
	insights?: Answer<SupabaseProjectInsights>
	/** The chart library and theme colours are in, so the plots draw. */
	chartEnv?: boolean
}>

/** Hourly buckets over the default 6h window, ending at `NOW`. */
const HOURS = Arr.makeBy(6, (index) => `2026-10-01 ${Str.padStart(2, "0")(String(Num.sum(6, index)))}:00:00`)

export const bucket = (
	at: string,
	index: number,
	overrides: Partial<SupabaseProjectTimeseriesRow> = {},
): SupabaseProjectTimeseriesRow => ({
	bucket: at,
	cpu: Num.sum(0.18, Num.multiply(index, 0.03)),
	memoryAvg: 0.5,
	memoryMax: 0.55,
	memoryTotal: 1e9,
	diskUsed: 0.14,
	diskSize: 8e9,
	dbSize: Num.sum(10_000_000, Num.multiply(index, 200_000)),
	connectionsAvg: Num.sum(5, index),
	connectionsMax: Num.sum(7, index),
	maxConnections: 60,
	poolerClients: 12,
	commitsPerSecond: index === 0 ? null : Num.sum(4.2, index),
	rollbacksPerSecond: index === 0 ? null : 0.1,
	cacheHitRatio: 0.99,
	authUsers: 120,
	authSamples: 1,
	postgrestPoolMax: 10,
	postgrestPoolInUse: 2,
	postgrestPoolWaiting: 0,
	networkRxPerSecond: null,
	networkTxPerSecond: null,
	diskReadPerSecond: null,
	diskWritePerSecond: null,
	...overrides,
})

export const SERIES = Arr.map(HOURS, (at, index) => bucket(at, index))

/** Backends peak at 57 of 60: the strip warns and the attention list names the saturation. */
const SATURATED = Arr.map(HOURS, (at, index) =>
	bucket(at, index, index === 4 ? { connectionsMax: 57, connectionsAvg: 50 } : {}),
)

export const traffic = (requests: number) =>
	Schema.decodeSync(SupabaseApiTrafficResponse)({
		buckets:
			requests === 0
				? []
				: Arr.map(HOURS, (at, index) => ({
						bucket: at,
						status2xx: Num.sum(900, Num.multiply(index, 10)),
						status3xx: 20,
						status4xx: 30,
						status5xx: index === 3 ? 12 : 1,
					})),
		requests,
		errors5xx: requests === 0 ? 0 : 17,
		errorRate5xx: requests === 0 ? 0 : Num.divideUnsafe(17, requests),
		p95OriginMs: requests === 0 ? 0 : 142,
	})

export const TOP_PATHS = Schema.decodeSync(SupabaseApiTopPathsResponse)({
	paths: [
		{ method: "GET", path: "/rest/v1/orders", requests: 3200, errors5xx: 12, p95OriginMs: 180 },
		{ method: "POST", path: "/auth/v1/token", requests: 900, errors5xx: 0, p95OriginMs: 64 },
	],
})

const mix = (rest: number, postgres: number) => ({
	rest,
	auth: 0,
	storage: 0,
	realtime: 0,
	functions: 0,
	postgres,
	other: 0,
})

export const CALLERS = Schema.decodeSync(SupabaseProjectCallersResponse)({
	callers: [
		{
			serviceName: "checkout-api",
			calls: 4200,
			callsPerMinute: 11.7,
			errors: 84,
			errorRate: 0.02,
			p95DurationMs: 96,
			mix: mix(71, 29),
			series: Arr.map(HOURS, (at, index) => ({
				bucket: at,
				calls: Num.sum(600, Num.multiply(index, 40)),
			})),
		},
		{
			serviceName: "billing-worker",
			calls: 300,
			callsPerMinute: 0.8,
			errors: 0,
			errorRate: 0,
			p95DurationMs: 12,
			mix: mix(0, 300),
			series: [{ bucket: HOURS[5] ?? "", calls: 300 }],
		},
	],
})

export const ISSUES = Schema.decodeSync(SupabaseLogIssuesResponse)({
	issues: [
		{
			projectRef: REF,
			source: "postgres_logs",
			message: 'relation "orders_archive" does not exist',
			maxSeverity: 17,
			count: 120,
			lastSeen: "2026-10-01 11:59:00",
		},
		{
			projectRef: REF,
			source: "edge_logs",
			message: "upstream timed out",
			maxSeverity: 13,
			count: 40,
			lastSeen: "2026-10-01 11:40:00",
		},
	],
})

const lint = (level: "ERROR" | "WARN", title: string, advisor = "security") => ({
	advisor,
	name: title,
	title,
	level,
	categories: ["SECURITY"],
	description: "",
	detail: "Table `public.orders` is exposed",
	remediation: "",
	schema: null,
	object: null,
	objectType: null,
	cacheKey: title,
})

export const insights = (overrides: Readonly<Record<string, unknown>> = {}) =>
	Schema.decodeUnknownSync(SupabaseProjectInsights)({
		projectRef: REF,
		advisors: {
			error: [lint("ERROR", "RLS disabled in public")],
			warn: [lint("WARN", "Unindexed foreign keys", "performance")],
			info: [],
		},
		advisorsCheckedAt: NOW,
		advisorsError: null,
		topQueries: [
			{
				queryId: "1",
				query: "select * from orders where customer_id = $1",
				calls: 9000,
				totalExecMs: 54_000,
				meanExecMs: 6,
				rows: 9000,
			},
			{
				queryId: "2",
				query: "update carts set updated_at = now() where id = $1",
				calls: 2000,
				totalExecMs: 6_000,
				meanExecMs: 3,
				rows: 2000,
			},
		],
		queriesCheckedAt: Num.subtract(NOW, Num.multiply(5, 60_000)),
		queriesError: null,
		...overrides,
	})

const failure = (message: string) => toLoadFailure(new Error(message))
const ok = <A>(value: A) => ({ ok: value })

const EMPTY_INSIGHTS = insights({
	advisors: { error: [], warn: [], info: [] },
	topQueries: [],
	queriesCheckedAt: null,
})

const withLogs = (logsEnabled: boolean, metricsEnabled = true) =>
	status({}, [project(REF, "storefront", metricsEnabled, "ACTIVE_HEALTHY", logsEnabled)])

export const LOADED: ProjectAnswers = {
	status: ok(status()),
	projects: ok([row(REF)]),
	timeseries: ok(SERIES),
	traffic: ok(traffic(6_400)),
	topPaths: ok(TOP_PATHS),
	callers: ok(CALLERS),
	issues: ok(ISSUES),
	insights: ok(insights()),
	chartEnv: true,
}

const QUIET: ProjectAnswers = {
	...LOADED,
	traffic: ok(traffic(0)),
	callers: ok(new SupabaseProjectCallersResponse({ callers: [] })),
	issues: ok(new SupabaseLogIssuesResponse({ issues: [] })),
	insights: ok(EMPTY_INSIGHTS),
}

export const PROJECT_STATES: ReadonlyArray<readonly [string, ProjectAnswers]> = [
	["loading", {}],
	["reads-loading", { status: ok(status()), projects: ok([row(REF)]) }],
	["loaded", LOADED],
	["charts-loading", { ...LOADED, chartEnv: false }],
	["quiet", QUIET],
	["logs-off", { ...QUIET, status: ok(withLogs(false)) }],
	["metrics-off", { ...QUIET, status: ok(withLogs(true, false)), projects: ok([]), timeseries: ok([]) }],
	["no-metrics", { ...QUIET, timeseries: ok([]) }],
	["timeseries-error", { ...LOADED, timeseries: { failed: failure("warehouse timeout") } }],
	[
		"panels-failed",
		{
			...LOADED,
			traffic: { failed: failure("traffic unavailable") },
			callers: { failed: failure("callers unavailable") },
			issues: { failed: failure("log issues unavailable") },
			insights: { failed: failure("advisors unavailable") },
		},
	],
	["saturated", { ...LOADED, timeseries: ok(SATURATED) }],
	[
		"queries-failed",
		{
			...LOADED,
			insights: ok(
				insights({ topQueries: [], queriesError: "permission denied for pg_stat_statements" }),
			),
		},
	],
	["unknown-project", { ...LOADED, projectRef: "unknownaaaaaaaaaaaaa", projects: ok([]) }],
	["status-error", { ...LOADED, status: { failed: failure("Supabase status unavailable") } }],
	[
		"custom-range",
		{ ...LOADED, search: { startTime: "2026-09-30 00:00:00", endTime: "2026-09-30 12:00:00" } },
	],
]
