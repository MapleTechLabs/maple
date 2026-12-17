import { trackOutboundSlot } from "@maple/cache"
import {
	WarehouseConfigError,
	WarehouseUpstreamError,
	RawSqlValidationError,
	WarehouseQueryError,
} from "@maple/domain/http/warehouse-errors"
import { Number as Num, Clock, Context, Effect, Option, Result, Schema, String as Str } from "effect"
import { RAW_SQL_ROW_CAP_MESSAGE, type PreparedRawSqlSql } from "../runtime/raw-sql"
import { warehouseTargetIdentity } from "./backend"
import type { GetClient } from "./client-cache"
import { findIngestPinnedTable } from "./datasource-routing"
import type { WarehouseDriverError } from "./driver-error"
import { mapWarehouseError, type WarehouseExecutionError, type WarehouseReadExecutionError } from "./errors"
import type { ExecutionTenant, RoutePurpose, SqlQueryOptions, WarehouseExecutorDeps } from "./ports"
import { prepareStatement } from "./prepare-statement"
import { WarehouseResponseLimitError, type WarehouseResponseLimits } from "./response-limits"
import { retryRead } from "./retry-policy"
import { recordTiming, routeAttributes, tenantAttributes, traceStatement } from "./telemetry"

/** Optional invocation-local policy. Admission precedes DB span attributes and the
 * retry loop, so a denied read neither looks like traffic nor retries itself. */
export type GuardManagedRead = <A, E>(
	endpoint: string,
	orgId: string,
	pipe: string,
	run: (probe: boolean) => Effect.Effect<A, E>,
) => Effect.Effect<A, E | WarehouseUpstreamError>

export class ManagedReadGuard extends Context.Reference<GuardManagedRead | undefined>(
	"@maple/query-engine/ManagedReadGuard",
	{ defaultValue: () => undefined },
) {}

/** SQL that reached the executor still carrying a `__PARAM_…__` placeholder. */
class UnresolvedQueryParamError extends Schema.TaggedError<UnresolvedQueryParamError>()(
	"@maple/query-engine/execution/UnresolvedQueryParamError",
	{ param: Schema.String, message: Schema.String },
) {}

interface Read {
	readonly tenant: ExecutionTenant
	readonly pipe: string
	readonly options: SqlQueryOptions | undefined
}
type CompiledRead = Read & {
	readonly execution: "trusted" | "cross-org"
	readonly sql: string
	readonly responseLimits?: never
}
type BoundedRead = Read & {
	readonly execution: "trusted"
	readonly sql: string
	readonly responseLimits: WarehouseResponseLimits
}
type RawRead = Read & {
	readonly execution: "raw"
	readonly sql: PreparedRawSqlSql
	readonly responseLimits?: never
}
type SqlRead = CompiledRead | BoundedRead | RawRead
type Rows = ReadonlyArray<Record<string, unknown>>

const readError =
	({ pipe, execution, responseLimits }: SqlRead) =>
	(error: WarehouseDriverError | WarehouseResponseLimitError) => {
		if (!Schema.is(WarehouseResponseLimitError)(error)) {
			return mapWarehouseError(pipe, error, execution === "raw" ? "caller" : "maple")
		}
		// Raw SQL owns its budget. Only explicitly bounded compiled reads can handle a limit by paging.
		if (execution === "raw")
			return new RawSqlValidationError({
				code: "ResourceLimit",
				message: error.kind === "rows" ? RAW_SQL_ROW_CAP_MESSAGE : error.message,
			})
		if (responseLimits !== undefined) return error
		return new WarehouseQueryError({ message: error.message, pipeName: pipe, cause: error })
	}

export const makeSqlExecutor = (
	deps: Pick<WarehouseExecutorDeps, "resolveRoute" | "invalidateRoute">,
	getClient: GetClient,
) => {
	// The service map relies on a client span for every routed execution.
	const executeSqlOnce = Effect.fn("WarehouseQueryService.executeSql", { kind: "client" })(function* (
		read: SqlRead,
	) {
		const { tenant, sql, pipe, options, execution, responseLimits } = read
		const startedAtMs = yield* Clock.currentTimeMillis
		// Identify the query even when route resolution consumes the request budget.
		yield* Effect.annotateCurrentSpan({
			...tenantAttributes(tenant),
			"query.pipe": pipe,
			"query.context": options?.context ?? pipe,
			...(options?.profile && { "query.profile": options.profile }),
		})
		const leftoverMatch = Str.match(/__PARAM_[A-Za-z]+_(\w+)__/)(sql)
		if (Option.isSome(leftoverMatch)) {
			const leftoverParam = leftoverMatch.value
			// oxlint-disable-next-line maple/no-effect-die -- an unresolved placeholder is a query-construction bug
			return yield* Effect.die(
				new UnresolvedQueryParamError({
					param: leftoverParam[1] ?? "",
					message: `Compiled SQL contains unresolved param '${leftoverParam[1]}' — the query declared it but the runtime params object did not provide it`,
				}),
			)
		}

		const purpose: RoutePurpose =
			execution === "raw" ? "raw" : options?.route === "ingest" ? "ingest" : "read"
		// Only a read `validateTenantScope` let through is one tenant's alone, and only that
		// may run on credentials scoped to the tenant.
		const resolved = yield* deps.resolveRoute(
			tenant,
			purpose,
			pipe,
			execution === "trusted"
				? { kind: "tenant", sql }
				: execution === "cross-org"
					? { kind: "cross-org" }
					: undefined,
		)
		if (
			options?.requireOrgCredentials &&
			resolved.source !== "org-byo" &&
			resolved.source !== "org-jwt"
		) {
			return yield* new WarehouseConfigError({
				pipeName: pipe,
				message: "This read requires organization-scoped warehouse credentials",
			})
		}
		// Safety net for the silent-empty-table failure: an ingest-pinned table
		// read against an org's own BYO ClickHouse returns no rows, not an error.
		if (purpose !== "ingest" && resolved.source === "org-byo") {
			const pinnedTable = findIngestPinnedTable(sql)
			if (pinnedTable !== undefined) {
				yield* Effect.logWarning(
					'Query reads an ingest-pinned datasource from a BYO ClickHouse — declare .route("ingest") at the query definition',
					{ pipe, table: pinnedTable, orgId: tenant.orgId },
				)
			}
		}

		const run = Effect.fnUntraced(function* (probe: boolean) {
			yield* Effect.annotateCurrentSpan({
				...routeAttributes(resolved, purpose),
				clientSource: resolved.source === "org-byo" ? "org_override" : "managed",
				...(purpose === "ingest" && { "query.routing": "ingest" }),
			})
			const prepared = prepareStatement(sql, resolved.config.kind, execution, options, responseLimits)
			const trace = yield* traceStatement(tenant, pipe, options, resolved, prepared)
			const client = yield* getClient(resolved).pipe(
				Effect.mapError((error) =>
					mapWarehouseError(pipe, error, execution === "raw" ? "caller" : "maple"),
				),
			)
			// Backoff sleeps must not occupy an outbound slot.
			const query = trackOutboundSlot(
				client.sql(prepared.statement, prepared.driverOptions).pipe(Effect.mapError(readError(read))),
			)
			// Count actual executions, including a failed final attempt. This state belongs to this span.
			let attempts = 0
			const attempt = Effect.suspend(() => {
				attempts = Num.increment(attempts)
				return query
			})
			const sqlStartedMs = yield* Clock.currentTimeMillis
			const result = yield* retryRead(attempt, pipe, prepared.attemptTimeoutMs, probe).pipe(
				Effect.tapError((error) =>
					Effect.gen(function* () {
						const retries = Num.ReducerMax.combine(0, Num.decrement(attempts))
						const durationMs = yield* recordTiming(startedAtMs, sqlStartedMs, retries)
						yield* trace.failure(error, durationMs, retries)
					}),
				),
				// readError preserves a limit only for a caller-provided budget. End this span
				// successfully, then restore that failure in the caller's error channel.
				Effect.catchIf(Schema.is(WarehouseResponseLimitError), Effect.succeed),
			)
			if (Schema.is(WarehouseResponseLimitError)(result)) {
				yield* Effect.annotateCurrentSpan("maple.warehouse.response_limit", result.kind)
				return Result.fail(result)
			}

			yield* trace.success(result.data.length, result.responseBytes)
			yield* recordTiming(startedAtMs, sqlStartedMs, Num.decrement(attempts))
			return Result.succeed(result.data)
		})
		const guard = yield* ManagedReadGuard
		if (
			!guard ||
			resolved.source === "org-byo" ||
			purpose === "ingest" ||
			resolved.config.kind === "chdb"
		) {
			return yield* run(false)
		}
		const { address, namespace } = warehouseTargetIdentity(resolved.config)
		return yield* guard(`${resolved.config.kind}:${address}:${namespace}`, tenant.orgId, pipe, run)
	})

	function executeSql(read: CompiledRead): Effect.Effect<Rows, WarehouseReadExecutionError>
	function executeSql(
		read: BoundedRead,
	): Effect.Effect<Rows, WarehouseReadExecutionError | WarehouseResponseLimitError>
	function executeSql(read: RawRead): Effect.Effect<Rows, WarehouseExecutionError | RawSqlValidationError>
	function executeSql(read: SqlRead) {
		const attempt = executeSqlOnce(read).pipe(Effect.flatMap(Effect.fromResult))
		const { invalidateRoute } = deps
		if (!invalidateRoute) return attempt
		// Re-resolve once after a credential rotation, only if a stale override was dropped.
		return attempt.pipe(
			Effect.catchTag("@maple/http/errors/WarehouseAuthError", (error) =>
				Effect.gen(function* () {
					if (!(yield* invalidateRoute(read.tenant))) return yield* error
					yield* Effect.annotateCurrentSpan("warehouse.config.auth_retry", true)
					return yield* attempt
				}),
			),
		)
	}
	return executeSql
}

export type ExecuteSql = ReturnType<typeof makeSqlExecutor>
