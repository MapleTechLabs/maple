import { Effect, type Option } from "effect"
import type { WarehouseReadError } from "@maple/domain/http"
import { baselineWarehouseCapabilities } from "@maple/query-engine"
import type { CompiledQuery } from "@maple/query-engine/ch"
import {
	compiledQueryOf,
	resolveCompiledQuery,
	type CapabilityCompile,
	type CompiledQueryError,
	type CompiledQueryInput,
	type ExecutionTenant,
	type WarehouseCompiledQueryError,
	type WarehouseResponseLimitError,
} from "@maple/query-engine/execution"
import type { SqlQueryOptions, WarehouseQueryServiceApi } from "./WarehouseQueryService"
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

/** `compiledQueryBounded` with one kind of input, for the same reason as `CompiledQueryStub`. */
export type CompiledQueryBoundedStub = <T>(
	tenant: ExecutionTenant,
	compiled: CompiledQueryInput<T>,
	options: Parameters<WarehouseQueryServiceApi["compiledQueryBounded"]>[2],
) => Effect.Effect<ReadonlyArray<T>, WarehouseCompiledQueryError | WarehouseResponseLimitError>

export type WarehouseServiceStubOverrides = Partial<
	Omit<WarehouseQueryServiceApi, "compiledQuery" | "compiledQueryBounded" | "compiledQueryFirst">
> & {
	readonly compiledQuery?: CompiledQueryStub
	readonly compiledQueryBounded?: CompiledQueryBoundedStub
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

const fromCompiledQueryBoundedStub =
	(stub: CompiledQueryBoundedStub): WarehouseQueryServiceApi["compiledQueryBounded"] =>
	(tenant, compiled, options) =>
		stub(tenant, compiledInput(compiled), options)

/** Inert WarehouseQueryService for harnesses that never touch warehouse-backed groups. */
export const makeWarehouseServiceStub = ({
	compiledQuery,
	compiledQueryBounded,
	compiledQueryFirst,
	...overrides
}: WarehouseServiceStubOverrides = {}): WarehouseQueryServiceApi => ({
	query: die,
	crossOrgQuery: die,
	rawSqlQuery: die,
	compiledQuery: compiledQuery === undefined ? die : fromCompiledQueryStub(compiledQuery),
	compiledQueryBounded:
		compiledQueryBounded === undefined ? die : fromCompiledQueryBoundedStub(compiledQueryBounded),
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
