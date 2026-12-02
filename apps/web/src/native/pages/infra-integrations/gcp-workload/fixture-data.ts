/** The Google Cloud workload page's fixture reads and states, shared by its baselines (and, once ported, parity, stories and lab). */
import { GcpResourcesResponse } from "@maple/domain/http"
import { Array as Arr, Option, String as Str } from "effect"
import type {
	BucketPoint,
	FleetRead,
	OverviewRow,
	Resources,
	Statement,
	StatementSpan,
	TraceSide,
} from "../../../../page/infra-integrations/gcp/data"
import { gcpMatchStatements } from "../../../../page/infra-integrations/gcp/cloud-sql-signals"
import { gcpWorkloadSearch } from "../../../../page/infra-integrations/gcp/tabs"
import type { InfraGcpResourceSearch } from "../../../../route/search"
import { FLEET } from "../../../../lab/gcp-infra-fixture"
import { labStatementSpans, RANGE, WORKLOADS } from "../../../../lab/gcp-workload-fixture"
import { type Answer, FAILURE, orgId } from "../cloudflare-list/fixture-data"

export { type Answer, FAILURE, orgId }

export type WorkloadSearch = typeof InfraGcpResourceSearch.Type

/** The fixture's six hours end now. */
export const NOW = new Date(`${Str.replace(" ", "T")(RANGE.endTime)}Z`).getTime()

const RUN = WORKLOADS.run
const SQL = WORKLOADS.sql
const SQL_SIDE = SQL.cloudSql

const inventory = (resource: Resources["resources"][number]): Resources =>
	new GcpResourcesResponse({
		resources: [resource],
		total: 1,
		types: [{ assetType: resource.assetType, count: 1 }],
		projects: [resource.projectId],
	})

/** Query Insights' rows, as the API sends them, for the lab's statements. */
const STATEMENT_ROWS: ReadonlyArray<Statement> = Arr.map(SQL_SIDE.statements, (row) => {
	const executionSeconds = row.totalExecutionMillis / 1000
	return {
		queryHash: row.queryHash,
		statement: row.querystring,
		calls: row.calls,
		executionSeconds,
		lockSeconds: executionSeconds * row.lockShare,
		ioSeconds: executionSeconds * row.ioShare,
		rowCount: row.rows,
		p50Seconds: (row.p50LatencyMillis ?? 0) / 1000,
		p95Seconds: (row.p95LatencyMillis ?? 0) / 1000,
	}
})

const TRACE_SIDE: TraceSide = {
	databases: SQL_SIDE.databases,
	tracedQueries: SQL_SIDE.tracedQueries,
	services: SQL_SIDE.services,
}

/** The first statement the traces matched: the peek's subject. */
export const PEEK_HASH = Option.getOrElse(
	Arr.findFirst(SQL_SIDE.statements, (row) =>
		gcpMatchStatements(SQL_SIDE.statements, SQL_SIDE.tracedQueries).has(row.queryHash),
	).pipe(Option.map((row) => row.queryHash)),
	() => SQL_SIDE.statements[0]?.queryHash ?? "",
)

const PEEK_TRACED = gcpMatchStatements(SQL_SIDE.statements, SQL_SIDE.tracedQueries).get(PEEK_HASH)

export const PEEK_SPANS: ReadonlyArray<StatementSpan> =
	PEEK_TRACED === undefined ? [] : labStatementSpans(PEEK_HASH, PEEK_TRACED.appP95Ms, PEEK_TRACED.services)

/** checkout-api's entry spans: about 3,200 errors over the six hours. */
const OVERVIEW: ReadonlyArray<OverviewRow> = [
	{ serviceName: "checkout-api", errorRate: 0.04, throughput: 3_200 / (6 * 3600) / 0.04 },
]

export type WorkloadAnswers = Readonly<{
	page: "run" | "sql"
	search?: WorkloadSearch
	/** Unset: the read never answers (loading). */
	timeseries?: Answer<ReadonlyArray<BucketPoint>>
	resource?: Answer<Resources>
	overview?: Answer<ReadonlyArray<OverviewRow>>
	sqlInventory?: Answer<Resources>
	topQueries?: Answer<ReadonlyArray<Statement>>
	traceSide?: Answer<TraceSide>
	fleet?: Answer<ReadonlyArray<FleetRead>>
	statementSpans?: Answer<ReadonlyArray<StatementSpan>>
	/** Show every statement, not the top few. */
	showAll?: boolean
	/** False holds the chart library unloaded. */
	charts?: boolean
}>

export const workloadOf = (answers: WorkloadAnswers) => (answers.page === "run" ? RUN : SQL)

/** The URL's search: the fixtures cover six hours, so the window does too unless a state picks one. */
export const searchOf = (answers: WorkloadAnswers): WorkloadSearch => {
	const workload = workloadOf(answers)
	const identity = gcpWorkloadSearch(workload.service, workload.keys)
	return answers.search?.startTime === undefined
		? { timePreset: "6h", ...identity, ...answers.search }
		: { ...identity, ...answers.search }
}

/** The route's `$name`: the workload's first key. */
export const nameOf = (answers: WorkloadAnswers) => workloadOf(answers).keys[0] ?? ""

const RUN_LOADED = {
	page: "run",
	timeseries: { ok: RUN.points },
	resource: { ok: inventory(RUN.resource) },
	overview: { ok: OVERVIEW },
} satisfies WorkloadAnswers

const SQL_LOADED = {
	page: "sql",
	timeseries: { ok: SQL.points },
	resource: { ok: inventory(SQL.resource) },
	overview: { ok: [] },
	sqlInventory: { ok: inventory(SQL.resource) },
	topQueries: { ok: STATEMENT_ROWS },
	traceSide: { ok: TRACE_SIDE },
	fleet: { ok: FLEET },
} satisfies WorkloadAnswers

/** Every state the Foldkit view branched on. */
export const WORKLOAD_STATES: ReadonlyArray<readonly [string, WorkloadAnswers]> = [
	["loading", { page: "run" }],
	["run", RUN_LOADED],
	["run-untraced", { ...RUN_LOADED, overview: { ok: [] } }],
	["run-charts-loading", { ...RUN_LOADED, charts: false }],
	["run-no-metrics", { ...RUN_LOADED, timeseries: { ok: [] } }],
	["run-failed", { ...RUN_LOADED, timeseries: { failed: FAILURE } }],
	[
		"run-custom-range",
		{ ...RUN_LOADED, search: { startTime: "2026-10-14 10:00:00", endTime: "2026-10-14 13:00:00" } },
	],
	["sql", SQL_LOADED],
	["sql-show-all", { ...SQL_LOADED, showAll: true }],
	["sql-top-queries-failed", { ...SQL_LOADED, topQueries: { failed: FAILURE } }],
	["sql-peek", { ...SQL_LOADED, search: { peek: PEEK_HASH }, statementSpans: { ok: PEEK_SPANS } }],
	["sql-peek-spans-loading", { ...SQL_LOADED, search: { peek: PEEK_HASH } }],
	[
		"sql-peek-spans-failed",
		{ ...SQL_LOADED, search: { peek: PEEK_HASH }, statementSpans: { failed: FAILURE } },
	],
]
