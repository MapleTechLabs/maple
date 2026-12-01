import { Effect, type Option } from "effect"
import { baselineWarehouseCapabilities } from "@maple/query-engine"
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
 * lambda's parameters untyped. A capability compile reaches it compiled for the baseline.
 */
export type CompiledQueryStub = <T>(
	tenant: ExecutionTenant,
	compiled: CompiledQueryInput<T>,
	options?: SqlQueryOptions,
) => Effect.Effect<ReadonlyArray<T>, WarehouseCompiledQueryError>

/** `compiledQueryFirst` with one signature, for the same reason as `CompiledQueryStub`. */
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

/** The unrun compile a stub reads, for either kind of input. */
const compiledInput = <T>(compiled: CompiledQueryInput<T> | CapabilityCompile<T>): CompiledQueryInput<T> =>
	typeof compiled === "function" ? compiled(baselineWarehouseCapabilities()) : compiled

const fromCompiledQueryStub =
	(stub: CompiledQueryStub): WarehouseQueryServiceApi["compiledQuery"] =>
	<T>(
		tenant: ExecutionTenant,
		compiled: CompiledQueryInput<T> | CapabilityCompile<T>,
		options?: SqlQueryOptions,
	): Effect.Effect<ReadonlyArray<T>, WarehouseCompiledQueryError> =>
		stub(tenant, compiledInput(compiled), options)

const fromCompiledQueryFirstStub =
	(stub: CompiledQueryFirstStub): WarehouseQueryServiceApi["compiledQueryFirst"] =>
	(tenant, compiled, options) =>
		stub(tenant, compiledInput(compiled), options)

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
