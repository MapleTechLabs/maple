import {
	CurrentTenant,
	PromqlDiscoverResponse,
	PromqlExecuteResponse,
	QueryEngineValidationError,
	RawSqlExecuteResponse,
	type PromqlDiscoverRequest,
	type PromqlExecuteRequest,
	type RawSqlExecuteRequest,
} from "@maple/domain/http"
import {
	type QueryEngineExecuteBatchRequest,
	QueryEngineExecuteBatchResponse,
} from "@maple/domain/query-engine"
import { type Context, Effect, Option } from "effect"
import { makeRunAuditedRawSql } from "@maple/backend-core/warehouse/audited-raw-sql"
import type { PromqlQueryService } from "@maple/backend-core/promql/PromqlQueryService"
import { parseWarehouseDateTime } from "@maple/query-engine"
import { mapExecError } from "@maple/backend-core/queries/dashboard-reads"
import type { QueryRunnerDeps } from "@maple/backend-core/queries/query-runner"
import { runQueryEngineBatch } from "@/routes/query-engine-batch"

export const makeAdHocHandlers = ({
	queryEngine,
	warehouse,
	promql,
}: {
	readonly queryEngine: QueryRunnerDeps["queryEngine"]
	readonly warehouse: QueryRunnerDeps["warehouse"]
	readonly promql: Context.Service.Shape<typeof PromqlQueryService>
}) => {
	const runAuditedRawSql = makeRunAuditedRawSql(warehouse)

	return {
		executeBatch: ({ payload }: { readonly payload: QueryEngineExecuteBatchRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				// Resolve the org's warehouse route + config ONCE for the batch.
				// Without it each item independently races resolveRuntimeConfig
				// and they contend — the same ordering problem the other
				// fan-out routes call warmRoute for.
				yield* warehouse.warmRoute(tenant)

				const results = yield* runQueryEngineBatch({
					requests: payload.requests,
					execute: (request) =>
						queryEngine.execute(tenant, request).pipe(Effect.map((response) => response.result)),
				})
				return new QueryEngineExecuteBatchResponse({ results })
			}),
		executePromql: ({ payload }: { readonly payload: PromqlExecuteRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const result = yield* mapExecError(
					promql.widget(tenant, {
						query: payload.query,
						startTime: payload.startTime,
						endTime: payload.endTime,
						...Option.match(Option.fromUndefinedOr(payload.legendFormat), {
							onNone: () => undefined,
							onSome: (legendFormat) => ({ legendFormat }),
						}),
						...Option.match(Option.fromUndefinedOr(payload.minStepSeconds), {
							onNone: () => undefined,
							onSome: (minStepSeconds) => ({ minStepSeconds }),
						}),
						...Option.match(Option.fromUndefinedOr(payload.maxDataPoints), {
							onNone: () => undefined,
							onSome: (maxDataPoints) => ({ maxDataPoints }),
						}),
						...Option.match(Option.fromUndefinedOr(payload.displayType), {
							onNone: () => undefined,
							onSome: (displayType) => ({ displayType }),
						}),
					}),
					"promql query failed",
				).pipe(
					// A query that does not parse or cannot run is the author's to fix: a 400 with the reason.
					Effect.catchTags({
						"@maple/backend/promql/PromqlBadQueryError": (error) =>
							Effect.fail(
								new QueryEngineValidationError({
									message: `Invalid PromQL: ${error.message}`,
									details:
										error.position === undefined ? [] : [`position ${error.position}`],
								}),
							),
						"@maple/backend/promql/PromqlExecutionError": (error) =>
							Effect.fail(
								new QueryEngineValidationError({
									message: error.message,
									details: [],
								}),
							),
					}),
				)
				return new PromqlExecuteResponse({
					data: result.rows,
					meta: {
						resultType: result.resultType,
						seriesCount: result.seriesCount,
						stepSeconds: result.stepSeconds,
						...(result.warnings.length === 0 ? undefined : { warnings: result.warnings }),
					},
				})
			}),
		// The PromQL editor's autocomplete: label names, or one label's values (`__name__`: metrics).
		discoverPromql: ({ payload }: { readonly payload: PromqlDiscoverRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const query = {
					startMs: parseWarehouseDateTime(payload.startTime),
					endMs: parseWarehouseDateTime(payload.endTime),
					matches: payload.match === undefined ? [] : [payload.match],
					limit: payload.limit ?? 500,
				}
				const data = yield* mapExecError(
					(payload.label === undefined
						? promql.labelNames(tenant, query)
						: promql.labelValues(tenant, { ...query, name: payload.label })
					).pipe(Effect.map((answer) => answer.data)),
					"promql discovery failed",
				).pipe(
					Effect.catchTags({
						"@maple/backend/promql/PromqlBadQueryError": (error) =>
							Effect.fail(
								new QueryEngineValidationError({
									message: `Invalid PromQL: ${error.message}`,
									details: [],
								}),
							),
						"@maple/backend/promql/PromqlExecutionError": (error) =>
							Effect.fail(
								new QueryEngineValidationError({
									message: error.message,
									details: [],
								}),
							),
					}),
				)
				return new PromqlDiscoverResponse({ data })
			}),
		executeRawSql: ({ payload }: { readonly payload: RawSqlExecuteRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const result = yield* mapExecError(
					runAuditedRawSql({
						tenant,
						sql: payload.sql,
						startTime: payload.startTime,
						endTime: payload.endTime,
						granularitySeconds: payload.granularitySeconds,
						context: "rawSql",
					}),
					"rawSql query failed",
				)

				return new RawSqlExecuteResponse({
					data: result.rows,
					meta: {
						rowCount: result.rowCount,
						columns: result.columns,
						granularitySeconds: result.granularitySeconds,
					},
				})
			}),
	}
}
