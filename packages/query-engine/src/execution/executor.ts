import { WarehouseQueryRequest } from "@maple/domain/http/warehouse"
import type { WarehouseQueryName } from "@maple/domain/warehouse-queries"
import { Effect } from "effect"
import type { PipeRowMap } from "../ch"
import type { WarehouseExecutorApi } from "../observability"
import { makeCapabilities } from "./capabilities"
import { makeClientCache } from "./client-cache"
import { makeSqlExecutor } from "./execute-sql"
import { makeIngest } from "./ingest"
import type {
	CompiledQueryInput,
	ExecutionTenant,
	SqlQueryOptions,
	WarehouseExecutorDeps,
	WarehouseQueryServiceApi,
} from "./ports"
import { makeQueries } from "./query"

/** One pair of caches per executor, shared by its tenant facades. */
export const makeWarehouseExecutor = (deps: WarehouseExecutorDeps): WarehouseQueryServiceApi => {
	const getClient = makeClientCache(deps.createClient)
	const { resolveCapabilities, warmRoute } = makeCapabilities(deps, getClient)
	const queries = makeQueries(makeSqlExecutor(deps, getClient), resolveCapabilities)
	const ingest = makeIngest(deps.resolveRoute, getClient)
	const { query, compiledQuery, compiledQueryFirst } = queries

	// The facade only binds the tenant and defaults `query.context` — the
	// canonical `WarehouseQueryService.executeSql` span carries all
	// instrumentation, so no extra span layer is added here.
	const asExecutor = (tenant: ExecutionTenant): WarehouseExecutorApi => ({
		orgId: tenant.orgId,
		query: <P extends WarehouseQueryName>(
			pipe: P,
			params: Record<string, unknown>,
			options?: SqlQueryOptions,
		) =>
			query(tenant, new WarehouseQueryRequest({ pipeName: pipe, params }), {
				context: `pipe:${pipe}`,
				...options,
			}).pipe(
				Effect.map((response) => ({
					// SAFETY: `compilePipeQuery` decodes each pipe's rows with its builder schema and
					// `WarehouseQueryResponse` serialises wire values matching `PipeRowMap[P]`.
					data: response.data as ReadonlyArray<PipeRowMap[P]>,
				})),
			),
		compiledQuery: <T>(compiled: CompiledQueryInput<T>, options?: SqlQueryOptions) =>
			compiledQuery(tenant, compiled, { context: "warehouseExecutor.compiledQuery", ...options }),
		compiledQueryFirst: <T>(compiled: CompiledQueryInput<T>, options?: SqlQueryOptions) =>
			compiledQueryFirst(tenant, compiled, {
				context: "warehouseExecutor.compiledQueryFirst",
				...options,
			}),
		warmRoute: warmRoute(tenant),
	})

	return { ...queries, warmRoute, ingest, asExecutor }
}
