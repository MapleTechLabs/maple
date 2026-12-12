import { Effect } from "effect"
import { OrgId } from "@maple/domain"
import type { QueryEngineResult, TimeseriesPoint } from "@maple/domain/query-engine"
import type { WarehouseReadError } from "@maple/domain/http/warehouse-errors"
import { baselineWarehouseCapabilities, type WarehouseCapabilities } from "../capabilities"
import type { SqlQueryOptions } from "../profiles"
import { compiledQueryOf } from "../execution/compiled-input"
import type { QueryTenant, QueryEngineWarehouse } from "./query-engine"

export const tenant = { orgId: OrgId.make("org_test") }
export const makeTraceTimeseriesRow = (
	overrides: Partial<{
		bucket: string
		groupName: string
		count: number
		avgDuration: number
		p50Duration: number
		p95Duration: number
		p99Duration: number
		errorRate: number
		satisfiedCount: number
		toleratingCount: number
		apdexScore: number
		spanCount: number
		estimatedSpanCount: number
	}> = {},
) => ({
	bucket: "2026-01-01 00:00:00",
	groupName: "checkout",
	count: 0,
	spanCount: 0,
	avgDuration: 0,
	p50Duration: 0,
	p95Duration: 0,
	p99Duration: 0,
	errorRate: 0,
	satisfiedCount: 0,
	toleratingCount: 0,
	apdexScore: 0,
	estimatedSpanCount: 0,
	...overrides,
})

type SqlStub = (
	tenant: QueryTenant,
	sql: string,
	options?: SqlQueryOptions,
) => Effect.Effect<ReadonlyArray<Record<string, unknown>>, WarehouseReadError>

/** Compile and decode with the real query definition, substituting only the warehouse round trip. */
export function makeWarehouseStub({
	sqlQuery = () => Effect.die(new Error("Unexpected warehouse query")),
	rawSqlQuery = sqlQuery,
	capabilities = baselineWarehouseCapabilities(),
}: {
	readonly sqlQuery?: SqlStub
	readonly rawSqlQuery?: QueryEngineWarehouse["rawSqlQuery"]
	readonly capabilities?: WarehouseCapabilities
}): QueryEngineWarehouse {
	const compiledQuery: QueryEngineWarehouse["compiledQuery"] = (tenant, input, options) => {
		const compiled = compiledQueryOf(input)
		return sqlQuery(tenant, compiled.sql, options).pipe(
			Effect.flatMap((rows) => compiled.decodeRows(rows).pipe(Effect.orDie)),
		)
	}
	return {
		rawSqlQuery,
		compiledQuery,
		compiledQueryWithCapabilities: (tenant, compile, options) =>
			compiledQuery(tenant, compile(capabilities), options),
	}
}

export const timeseriesData = (result: QueryEngineResult): ReadonlyArray<TimeseriesPoint> => {
	if (result.kind !== "timeseries") {
		throw new Error(`expected timeseries result, got ${result.kind}`)
	}
	return result.data
}
