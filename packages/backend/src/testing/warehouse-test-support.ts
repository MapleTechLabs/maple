import { Effect, type Option } from "effect"
import type {
	CapabilityCompile,
	CompiledQueryInput,
	ExecutionTenant,
	SqlQueryOptions,
	WarehouseCompiledQueryError,
} from "@maple/query-engine/execution"
import type { WarehouseQueryServiceApi } from "../services/warehouse/WarehouseQueryService"
const die = () => Effect.die("This service is not available in this test harness")
const dieSync = (): never => {
	throw new Error("This service is not available in this test harness")
}

/**
 * `compiledQuery` with one signature: the real one is overloaded, which leaves a stub
 * lambda's parameters untyped. Capability compiles die, as no stub reads them.
 */
export type CompiledQueryStub = <T>(
	tenant: ExecutionTenant,
	compiled: CompiledQueryInput<T>,
	options?: SqlQueryOptions,
) => Effect.Effect<ReadonlyArray<T>, WarehouseCompiledQueryError>

/** `compiledQueryFirst` over a compiled query only; capability compiles die, as for `compiledQuery`. */
export type CompiledQueryFirstStub = <T>(
	tenant: ExecutionTenant,
	compiled: CompiledQueryInput<T>,
	options?: SqlQueryOptions,
) => Effect.Effect<Option.Option<T>, WarehouseCompiledQueryError>

export type WarehouseServiceStubOverrides = Partial<
	Omit<WarehouseQueryServiceApi, "compiledQuery" | "compiledQueryFirst">
> & {
	readonly compiledQuery?: CompiledQueryStub
	readonly compiledQueryFirst?: CompiledQueryFirstStub
}

const fromCompiledQueryStub =
	(stub: CompiledQueryStub): WarehouseQueryServiceApi["compiledQuery"] =>
	<T>(
		tenant: ExecutionTenant,
		compiled: CompiledQueryInput<T> | CapabilityCompile<T>,
		options?: SqlQueryOptions,
	): Effect.Effect<ReadonlyArray<T>, WarehouseCompiledQueryError> =>
		typeof compiled === "function" ? die() : stub(tenant, compiled, options)

const fromCompiledQueryFirstStub =
	(stub: CompiledQueryFirstStub): WarehouseQueryServiceApi["compiledQueryFirst"] =>
	(tenant, compiled, options) =>
		typeof compiled === "function" ? die() : stub(tenant, compiled, options)

/** Inert WarehouseQueryService for harnesses that never touch warehouse-backed groups. */
export const makeWarehouseServiceStub = ({
	compiledQuery,
	compiledQueryFirst,
	...overrides
}: WarehouseServiceStubOverrides = {}): WarehouseQueryServiceApi => ({
	query: die,
	crossOrgQuery: die,
	rawSqlQuery: die,
	compiledQuery: compiledQuery === undefined ? die : fromCompiledQueryStub(compiledQuery),
	compiledQueryBounded: die,
	compiledQueryWithCapabilities: die,
	compiledQueryFirst:
		compiledQueryFirst === undefined ? die : fromCompiledQueryFirstStub(compiledQueryFirst),
	// Not `die`: warming is best-effort and silent by contract, so a stub that
	// throws would fail a path that only tried to warm up.
	warmRoute: () => Effect.void,
	ingest: die,
	asExecutor: dieSync,
	...overrides,
})
