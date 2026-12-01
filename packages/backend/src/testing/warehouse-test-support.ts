import { Effect, type Option } from "effect"
import { baselineWarehouseCapabilities } from "@maple/query-engine"
import type { CompiledQuery } from "@maple/query-engine/ch"
import {
	resolveCompiledQuery,
	type CapabilityCompile,
	type CompiledQueryError,
	type CompiledQueryInput,
	type ExecutionTenant,
	type WarehouseCompiledQueryError,
} from "@maple/query-engine/execution"
import type { SqlQueryOptions, WarehouseQueryServiceApi } from "../services/warehouse/WarehouseQueryService"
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

/** Any query a double receives, compiled: an unrun compile, or a capability compile against baseline capabilities. */
export const resolveFakeQuery = <T>(
	input: CompiledQueryInput<T> | CapabilityCompile<T>,
): Effect.Effect<CompiledQuery<T>> =>
	typeof input === "function"
		? Effect.orDie(input(baselineWarehouseCapabilities()))
		: resolveCompiledQuery(input)

/** What a test double answers for one query, already resolved to a `CompiledQuery`. */
export type FakeCompiledQueryHandler<E extends WarehouseCompiledQueryError = never> = <T>(
	tenant: ExecutionTenant,
	compiled: CompiledQuery<T>,
	options: SqlQueryOptions | undefined,
) => Effect.Effect<ReadonlyArray<T>, E>

/**
 * A `compiledQuery` for test doubles: satisfies both overloads (an unrun compile or a
 * capability compile, resolved against baseline capabilities) and hands the handler the compiled query.
 */
export const fakeCompiledQuery = <E extends WarehouseCompiledQueryError = never>(
	handler: FakeCompiledQueryHandler<E>,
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
	): Effect.Effect<ReadonlyArray<T>, E> {
		return Effect.flatMap(resolveFakeQuery(compiled), (query) => handler(tenant, query, options))
	}
	return compiledQuery
}
