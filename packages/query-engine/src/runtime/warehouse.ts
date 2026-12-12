import { Effect } from "effect"
import type { WarehouseCapabilities } from "../capabilities"
import * as CH from "../ch"
import type { QueryProfileName, WarehouseQuerySettings } from "../profiles"
import type { QueryEngineWarehouse, QueryTenant } from "./ports"

/**
 * Annotate the current span with warehouse-error context on failure, without
 * touching the error itself. The error type in equals the error type out — this
 * is `Effect.tapError`, not a transformation. Named explicitly so call sites
 * don't read like they're remapping errors.
 */
export const annotateWarehouseError = <
	A,
	Error extends { readonly _tag: string; readonly message: string },
	R,
>(
	effect: Effect.Effect<A, Error, R>,
	context: string,
): Effect.Effect<A, Error, R> =>
	effect.pipe(
		Effect.tapError((error) =>
			Effect.annotateCurrentSpan({
				"maple.query_engine.error_context": context,
				"maple.query_engine.error_tag": error._tag,
				"error.message": error.message,
			}),
		),
	)

/** A query `compile` accepts, for helpers generic over its output. */
type SelectQuery<Output extends object> = CH.CHQuery<CH.ColumnDefs, Output> & CH.NeedsSelect<Output>

/**
 * Compile a CHQuery, execute it via the warehouse SQL executor, and return typed rows.
 * The inner WarehouseQueryService.executeSql span carries the full SQL, fingerprint,
 * length, duration, and tenant data — `query.context` is propagated through
 * SqlQueryOptions so it lands on the same span instead of an extra wrapper.
 */
export const executeCHQuery = Effect.fnUntraced(function* <
	Output extends object,
	Params extends Record<string, unknown>,
	T extends QueryTenant,
>(
	warehouse: QueryEngineWarehouse<T>,
	tenant: T,
	query: SelectQuery<Output> | ((capabilities: WarehouseCapabilities) => SelectQuery<Output>),
	params: Params,
	context: string,
	profile: QueryProfileName = "aggregation",
	settings?: WarehouseQuerySettings,
) {
	const options = { profile, context, settings } as const
	if (typeof query === "function") {
		const compile = (capabilities: WarehouseCapabilities) => CH.compile(query(capabilities), params)
		return yield* annotateWarehouseError(
			warehouse.compiledQueryWithCapabilities(tenant, compile, options),
			context,
		)
	}

	// Handed over unrun: the params come from a lowered `QuerySpec`, already
	// validated against the request schema, so a compile failure is a bug in the
	// lowering — which is exactly what the executor treats it as.
	const compiled = CH.compile(query, params)
	return yield* annotateWarehouseError(warehouse.compiledQuery(tenant, compiled, options), context)
})

/** Same as executeCHQuery but for union queries. */
export const executeCHUnionQuery = Effect.fnUntraced(function* <
	Output extends object,
	Params extends Record<string, unknown>,
	T extends QueryTenant,
>(
	warehouse: QueryEngineWarehouse<T>,
	tenant: T,
	query: CH.CHUnionQuery<Output> | ((capabilities: WarehouseCapabilities) => CH.CHUnionQuery<Output>),
	params: Params,
	context: string,
	profile: QueryProfileName = "aggregation",
) {
	if (typeof query === "function") {
		const compile = (capabilities: WarehouseCapabilities) => CH.compileUnion(query(capabilities), params)
		return yield* annotateWarehouseError(
			warehouse.compiledQueryWithCapabilities(tenant, compile, { profile, context }),
			context,
		)
	}
	const compiled = CH.compileUnion(query, params)
	return yield* annotateWarehouseError(
		warehouse.compiledQuery(tenant, compiled, { profile, context }),
		context,
	)
})
