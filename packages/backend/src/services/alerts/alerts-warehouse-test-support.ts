// Typed stand-ins for the warehouse's overloaded query methods, shared by the alert suites.
import { Effect } from "effect"
import type { WarehouseQueryServiceApi } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { baselineWarehouseCapabilities } from "@maple/query-engine"
import {
	type CapabilityCompile,
	type CompiledQueryError,
	type CompiledQueryInput,
	compiledQueryOf,
	type ExecutionTenant,
	type SqlQueryOptions,
	type WarehouseCompiledQueryError,
} from "@maple/query-engine/execution"

// Both compiled-query forms decode stubbed rows; the capability-aware form compiles
// against baseline capabilities, as the real executor does without a probe.
export const resolveStubCompiled = <T>(compiled: CompiledQueryInput<T> | CapabilityCompile<T>) =>
	typeof compiled === "function"
		? Effect.runSync(Effect.orDie(compiled(baselineWarehouseCapabilities())))
		: compiledQueryOf(compiled)

const compiledSqlOf = <T, Routing extends string | undefined>(
	compiled: CompiledQueryInput<T, Routing> | CapabilityCompile<T>,
): string =>
	typeof compiled === "function"
		? resolveStubCompiled(compiled).sql
		: "sql" in compiled
			? compiled.sql
			: Effect.runSync(Effect.orDie(compiled)).sql

/** A `compiledQuery` stand-in over both overloads that decodes the rows `rowsFor` answers. */
export const stubCompiledQuery = (
	rowsFor: (
		options: SqlQueryOptions | undefined,
		tenant: ExecutionTenant,
		sql: () => string,
	) => Effect.Effect<ReadonlyArray<Record<string, unknown>>, WarehouseCompiledQueryError>,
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
	): Effect.Effect<ReadonlyArray<T>, WarehouseCompiledQueryError> {
		return rowsFor(options, tenant, () => compiledSqlOf(compiled)).pipe(
			Effect.flatMap((rows) => resolveStubCompiled(compiled).decodeRows(rows).pipe(Effect.orDie)),
		)
	}
	return compiledQuery
}

/** A query a wrapped warehouse is about to run: its tenant, and its SQL read on demand. */
export interface WarehouseQueryCall {
	readonly method: "rawSqlQuery" | "compiledQuery" | "compiledQueryWithCapabilities" | "compiledQueryFirst"
	readonly tenant: ExecutionTenant
	readonly sql: () => string
}

/** `base` with every SQL-running method passed through `around`, typed as the real overloads. */
export const aroundWarehouseQueries = (
	base: WarehouseQueryServiceApi,
	around: <A, E>(call: WarehouseQueryCall, effect: Effect.Effect<A, E>) => Effect.Effect<A, E>,
): WarehouseQueryServiceApi => {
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
	function compiledQuery<T, Routing extends string | undefined>(
		tenant: ExecutionTenant,
		compiled: CompiledQueryInput<T, Routing> | CapabilityCompile<T>,
		options?: SqlQueryOptions,
	): Effect.Effect<ReadonlyArray<T>, CompiledQueryError<Routing> | WarehouseCompiledQueryError> {
		const call = { method: "compiledQuery" as const, tenant, sql: () => compiledSqlOf(compiled) }
		return typeof compiled === "function"
			? around(call, base.compiledQuery(tenant, compiled, options))
			: around(call, base.compiledQuery(tenant, compiled, options))
	}
	return {
		...base,
		rawSqlQuery: (tenant, sql, options) =>
			around({ method: "rawSqlQuery", tenant, sql: () => sql }, base.rawSqlQuery(tenant, sql, options)),
		compiledQuery,
		compiledQueryWithCapabilities: (tenant, compile, options) =>
			around(
				{ method: "compiledQueryWithCapabilities", tenant, sql: () => compiledSqlOf(compile) },
				base.compiledQueryWithCapabilities(tenant, compile, options),
			),
		compiledQueryFirst: (tenant, compiled, options) =>
			around(
				{ method: "compiledQueryFirst", tenant, sql: () => compiledSqlOf(compiled) },
				base.compiledQueryFirst(tenant, compiled, options),
			),
	}
}
