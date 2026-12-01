import { Effect } from "effect"
import type { WarehouseReadError } from "@maple/domain/http"
import type { CompiledQuery } from "@maple/query-engine/ch"
import {
	compiledQueryOf,
	type CapabilityCompile,
	type CompiledQueryInput,
	type ExecutionTenant,
	type SqlQueryOptions,
} from "@maple/query-engine/execution"
import type { WarehouseQueryServiceApi } from "../services/warehouse/WarehouseQueryService"
const die = () => Effect.die("This service is not available in this test harness")
const dieSync = (): never => {
	throw new Error("This service is not available in this test harness")
}
/** Inert WarehouseQueryService for harnesses that never touch warehouse-backed groups. */
export const makeWarehouseServiceStub = (
	overrides: Partial<WarehouseQueryServiceApi> = {},
): WarehouseQueryServiceApi => ({
	query: die,
	crossOrgQuery: die,
	rawSqlQuery: die,
	compiledQuery: die,
	compiledQueryBounded: die,
	compiledQueryWithCapabilities: die,
	compiledQueryFirst: die,
	// Not `die`: warming is best-effort and silent by contract, so a stub that
	// throws would fail a path that only tried to warm up.
	warmRoute: () => Effect.void,
	ingest: die,
	asExecutor: dieSync,
	...overrides,
})

/** Wire rows for one compiled query; `options` carries the call's `context`. */
export type CompiledRowsFor = (
	compiled: CompiledQuery<unknown>,
	options: SqlQueryOptions | undefined,
	tenant: ExecutionTenant,
) => ReadonlyArray<Record<string, unknown>>

/** As {@link CompiledRowsFor}, for a double that can also fail the read. */
export type CompiledReadFor = (
	compiled: CompiledQuery<unknown>,
	options: SqlQueryOptions | undefined,
	tenant: ExecutionTenant,
) => Effect.Effect<ReadonlyArray<Record<string, unknown>>, WarehouseReadError>

/**
 * A `compiledQuery` that answers with the wire rows `readFor` returns, decoded as the
 * executor decodes them. Capability compiles are not modelled here and die.
 */
export const compiledQueryReading =
	(readFor: CompiledReadFor): WarehouseQueryServiceApi["compiledQuery"] =>
	<T>(
		tenant: ExecutionTenant,
		input: CompiledQueryInput<T> | CapabilityCompile<T>,
		options?: SqlQueryOptions,
	): Effect.Effect<ReadonlyArray<T>, WarehouseReadError> => {
		if (typeof input === "function")
			return Effect.die("capability compiles are not modelled by this stub")
		const compiled = compiledQueryOf(input)
		return readFor(compiled, options, tenant).pipe(
			Effect.flatMap((rows) => compiled.decodeRows(rows).pipe(Effect.orDie)),
		)
	}

/** A `compiledQuery` that always answers with the wire rows `rowsFor` returns. */
export const compiledQueryAnswering = (rowsFor: CompiledRowsFor): WarehouseQueryServiceApi["compiledQuery"] =>
	compiledQueryReading((compiled, options, tenant) => Effect.succeed(rowsFor(compiled, options, tenant)))
