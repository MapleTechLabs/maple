// BOUNDARY-FILE: Warehouse adapters return opaque raw SQL rows for decoding by the query runtime.
import type { OrgId } from "@maple/domain"
import type {
	QueryEngineAlertReducer,
	QueryEngineEvaluateRequest,
	QuerySpec,
	QueryEngineExecuteRequest,
} from "@maple/domain/query-engine"
import type {
	QueryEngineTimeoutError,
	QueryEngineValidationError,
	RawSqlValidationError,
} from "@maple/domain/http/query-engine"
import type { WarehouseQueryPathError, WarehouseReadError } from "@maple/domain/http/warehouse-errors"
import type { Effect } from "effect"
import type * as CH from "../ch"
import type { WarehouseCapabilities } from "../capabilities"
import type { QueryProfileName, SqlQueryOptions, WarehouseQuerySettings } from "../profiles"
import type { PreparedRawSqlSql } from "./raw-sql"

/** Minimal tenant surface the lowering needs — only the org scope. */
export interface QueryTenant {
	readonly orgId: OrgId
}

/**
 * The warehouse execution port the lowering depends on: a tenant-scoped raw-SQL
 * runner. Generic over the concrete tenant type `T` so this package stays
 * decoupled from apps/api's `TenantContext` — the app passes its
 * `WarehouseQueryService` and `T` is inferred as that concrete tenant.
 */
export interface QueryEngineWarehouse<T extends QueryTenant = QueryTenant> {
	readonly rawSqlQuery: (
		tenant: T,
		sql: PreparedRawSqlSql,
		options: {
			readonly profile: QueryProfileName
			readonly context: string
			readonly settings?: WarehouseQuerySettings
		},
	) => Effect.Effect<
		ReadonlyArray<Record<string, unknown>>,
		WarehouseQueryPathError | RawSqlValidationError
	>
	readonly compiledQuery: <Output>(
		tenant: T,
		compiled: CH.CompiledQueryInput<Output>,
		options?: SqlQueryOptions,
	) => Effect.Effect<ReadonlyArray<Output>, WarehouseReadError>
	/** Capability-aware execution; adapters may deliberately compile the baseline plan. */
	readonly compiledQueryWithCapabilities: <Output>(
		tenant: T,
		compile: (
			capabilities: WarehouseCapabilities,
		) => Effect.Effect<CH.CompiledQuery<Output>, CH.QueryBuilderError>,
		options?: SqlQueryOptions,
	) => Effect.Effect<ReadonlyArray<Output>, WarehouseReadError>
}

export interface TimeRangeBounds {
	readonly startMs: number
	readonly endMs: number
	readonly rangeSeconds: number
}

/**
 * Per-call routing overrides. Not part of the request contract: these are retry
 * knobs a caller sets after a first attempt failed, never something a client
 * sends.
 */
export interface QueryEngineExecuteOptions {
	/**
	 * Restricts which service-overview rollup tiers may answer a traces
	 * timeseries. Set to `"hour"` to retry on a cluster missing migration 0015.
	 */
	readonly overviewTiers?: "hour" | "minute"
}

/** Shared inputs to a validated query handler. The narrowed query travels separately. */
export interface QueryContext<T extends QueryTenant> {
	readonly warehouse: QueryEngineWarehouse<T>
	readonly tenant: T
	readonly request: Pick<QueryEngineExecuteRequest, "startTime" | "endTime">
	readonly range: TimeRangeBounds
}

export interface GroupedAlertObservation {
	readonly groupKey: string
	readonly value: number | null
	readonly sampleCount: number
	readonly hasData: boolean
}

/**
 * One alert evaluation, whatever kind of rule it came from.
 *
 * The `source` discriminator is the whole point: a trace built-in, a query
 * builder draft and user-authored SQL all arrive here as the same request, so
 * `evaluate` / `evaluateSeries` have a single implementation and callers never
 * branch on the rule kind.
 */
export interface AlertEvaluateRequest {
	/** Tinybird-format datetime (`YYYY-MM-DD HH:mm:ss`) — window start. */
	readonly startTime: string
	/** Tinybird-format datetime — window end. */
	readonly endTime: string
	readonly source: AlertBucketSource
	/** Collapses each group's bucket rows into a single scalar. */
	readonly reducer: QueryEngineAlertReducer
	/** Null for raw SQL, whose sample counts come from the `samples` column. */
	readonly sampleCountStrategy: QueryEngineEvaluateRequest["sampleCountStrategy"] | null
	/**
	 * `evaluateSeries` of raw SQL only: evaluate the rule's own window at every check this far apart,
	 * instead of once over the range.
	 */
	readonly checksEveryMs?: number
}

/**
 * Where the observations for one alert evaluation come from. Every alert rule
 * kind — the trace built-ins, the query builder, and user-authored SQL —
 * compiles down to one of these two, so there is exactly one lowering to
 * maintain (see {@link computeAlertBuckets}).
 */
export type AlertBucketSource =
	| { readonly kind: "spec"; readonly query: QuerySpec }
	| {
			readonly kind: "raw_sql"
			readonly sql: string
			readonly windowMinutes: number
			/** The rule's check interval, which sets the query's time and memory limits. */
			readonly intervalMinutes: number
	  }

/** Structural request slice that {@link computeAlertBuckets} needs for one range. */
export interface AlertBucketRequest {
	readonly source: AlertBucketSource
	readonly startTime: string
	readonly endTime: string
	/** One bucket per group spanning [startTime, endTime], instead of the epoch-aligned grid. */
	readonly wholeRange?: boolean
}

/** One warehouse row's contribution to an alert evaluation. */
export interface BucketGroupObs {
	readonly bucket: string
	readonly groupKey: string
	readonly value: number | null
	readonly sampleCount: number
	/** A raw-SQL row without a `bucket` column: one aggregate over the whole range, not a window. */
	readonly untimed?: true
}

export type QueryEngineDirectError = QueryEngineTimeoutError | WarehouseReadError

export type QueryEngineRouteError = QueryEngineValidationError | QueryEngineDirectError

/** Alert evaluation additionally accepts user-authored raw SQL. */
export type QueryEngineEvaluationError =
	| QueryEngineValidationError
	| QueryEngineTimeoutError
	| WarehouseQueryPathError
