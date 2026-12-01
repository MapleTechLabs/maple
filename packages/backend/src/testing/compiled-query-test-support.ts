import { Effect } from "effect"
import {
	type CapabilityCompile,
	type CompiledQueryError,
	type CompiledQueryInput,
	compiledQueryOf,
	type ExecutionTenant,
	type WarehouseCompiledQueryError,
	type WarehouseQueryServiceApi,
} from "@maple/query-engine/execution"
import type { SqlQueryOptions } from "@maple/query-engine/profiles"

const capabilityCompileUnsupported = () =>
	Effect.die("answeringCompiledQuery does not run capability compiles")

export interface CompiledQueryCall {
	readonly tenant: ExecutionTenant
	readonly sql: string
	readonly options: SqlQueryOptions | undefined
}

/**
 * A `compiledQuery` double with the port's overloads: `answer` returns the raw rows for a call,
 * which the query's own `decodeRows` decodes as the real executor does. Capability compiles die.
 */
export const answeringCompiledQuery = (
	answer: (call: CompiledQueryCall) => ReadonlyArray<Record<string, unknown>>,
): WarehouseQueryServiceApi["compiledQuery"] => {
	function compiledQuery<T, Routing extends string | undefined>(
		tenant: ExecutionTenant,
		compiled: CompiledQueryInput<T, Routing>,
		options?: SqlQueryOptions,
	): Effect.Effect<ReadonlyArray<T>, CompiledQueryError<Routing>>
	function compiledQuery<T>(
		tenant: ExecutionTenant,
		compiled: CapabilityCompile<T>,
		options?: SqlQueryOptions,
	): Effect.Effect<ReadonlyArray<T>, WarehouseCompiledQueryError>
	function compiledQuery<T>(
		tenant: ExecutionTenant,
		compiled: CompiledQueryInput<T> | CapabilityCompile<T>,
		options?: SqlQueryOptions,
	): Effect.Effect<ReadonlyArray<T>> {
		if (typeof compiled === "function") {
			return capabilityCompileUnsupported()
		}
		const query = compiledQueryOf(compiled)
		return query.decodeRows(answer({ tenant, sql: query.sql, options })).pipe(Effect.orDie)
	}
	return compiledQuery
}
