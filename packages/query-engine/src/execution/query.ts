import { type WarehouseQueryRequest, WarehouseQueryResponse } from "@maple/domain/http/warehouse"
import {
	WarehouseResultDecodeError,
	WarehouseScopeError,
	WarehouseValidationError,
} from "@maple/domain/http/warehouse-errors"
import { Effect, String as Str } from "effect"
import {
	baselineWarehouseCapabilities,
	attributeIndexMode,
	logBodySearchMode,
	type WarehouseCapabilities,
} from "../capabilities"
import { compilePipeQuery, type CompiledQuery, type TenantScope } from "../ch"
import type { PreparedRawSqlSql } from "../runtime/raw-sql"
import type { ResolveCapabilities } from "./capabilities"
import { resolveCompiledQuery } from "./compiled-input"
import type { ExecuteSql } from "./execute-sql"
import type {
	CapabilityCompile,
	CompiledQueryInput,
	ExecutionTenant,
	SqlQueryOptions,
	WarehouseQueryServiceApi,
} from "./ports"
import type { WarehouseResponseLimits } from "./response-limits"

type ScopedStatement = Pick<CompiledQuery<unknown>, "sql" | "tenantScope">

const CAPABILITY_AWARE_PIPES: ReadonlySet<string> = new Set([
	"list_logs",
	"list_log_pattern_samples",
	"logs_count",
	"logs_facets",
	"list_traces",
	"traces_facets",
	"custom_traces_timeseries",
	"custom_traces_breakdown",
	// Routes off the operation rollups only on a cluster the probe saw them on.
	"top_operations",
])

const decodeError = (pipeName: string) => (cause: { readonly message: string }) =>
	new WarehouseResultDecodeError({ pipeName, message: cause.message, cause })

const withCapabilitySettings = (
	capabilities: WarehouseCapabilities | undefined,
	options: SqlQueryOptions,
): SqlQueryOptions =>
	capabilities?.fullTextSearchSetting === "available"
		? {
				...options,
				settings: { ...options.settings, enableFullTextIndex: 1 },
			}
		: options

const annotateCapabilityPlan = (capabilities: WarehouseCapabilities) =>
	Effect.annotateCurrentSpan({
		"maple.query.capabilities.metadata_available": capabilities.metadataAvailable,
		"maple.query.plan.log_body": logBodySearchMode(capabilities),
		"maple.query.plan.log_attributes": attributeIndexMode(capabilities, "logs"),
		"maple.query.plan.trace_attributes": attributeIndexMode(capabilities, "traces"),
		"maple.query.plan.full_text_setting": capabilities.fullTextSearchSetting,
	})

const withCompiledRouting = <T>(compiled: CompiledQuery<T>, options: SqlQueryOptions): SqlQueryOptions =>
	compiled.route === "ingest" ? { ...options, route: "ingest" } : options

const withDefaultProfile = (options?: SqlQueryOptions): SqlQueryOptions => ({
	...options,
	profile: options?.profile ?? "aggregation",
})

// Scope comes from the builder's top-level predicate check. SQL text alone cannot establish it.
const validateTenantScope = Effect.fn("WarehouseQueryService.validateTenantScope")(function* (
	tenant: ExecutionTenant,
	tenantScope: TenantScope,
	context: string,
) {
	if (Str.trim(tenant.orgId) === "") {
		return yield* new WarehouseScopeError({
			pipeName: context,
			message: `org_id must not be empty (${context})`,
		})
	}
	if (tenantScope !== "single-tenant") {
		return yield* new WarehouseScopeError({
			pipeName: context,
			message:
				`compiled query is not tenant-scoped: no top-level OrgId predicate (${context}). ` +
				`Deliberate cross-tenant reads must declare .crossTenant() and run through crossOrgQuery.`,
		})
	}
})

export const makeQueries = (executeSql: ExecuteSql, resolveCapabilities: ResolveCapabilities) => {
	// Untraced: `executeSql` below records the statement and every caller has its own span.
	const executeScopedSql = Effect.fnUntraced(function* (
		tenant: ExecutionTenant,
		compiled: ScopedStatement,
		pipe: string,
		options: SqlQueryOptions | undefined,
	) {
		yield* validateTenantScope(tenant, compiled.tenantScope, pipe)
		return yield* executeSql({ tenant, sql: compiled.sql, pipe, options, execution: "trusted" })
	})

	const executeScopedSqlBounded = Effect.fn("WarehouseQueryService.executeScopedSqlBounded")(function* (
		tenant: ExecutionTenant,
		compiled: ScopedStatement,
		pipe: string,
		options: SqlQueryOptions | undefined,
		responseLimits: WarehouseResponseLimits,
	) {
		yield* validateTenantScope(tenant, compiled.tenantScope, pipe)
		return yield* executeSql({
			tenant,
			sql: compiled.sql,
			pipe,
			options,
			execution: "trusted",
			responseLimits,
		})
	})

	const query = Effect.fn("WarehouseQueryService.query")(function* (
		tenant: ExecutionTenant,
		payload: WarehouseQueryRequest,
		options?: SqlQueryOptions,
	) {
		yield* Effect.annotateCurrentSpan("pipe", payload.pipeName)
		yield* Effect.annotateCurrentSpan("orgId", tenant.orgId)

		if (Str.trim(tenant.orgId) === "") {
			return yield* new WarehouseScopeError({
				pipeName: payload.pipeName,
				message: "org_id must not be empty",
			})
		}

		const normalizedOptions = withDefaultProfile(options)
		const capabilities = CAPABILITY_AWARE_PIPES.has(payload.pipeName)
			? yield* resolveCapabilities(tenant, normalizedOptions)
			: undefined
		if (capabilities) yield* annotateCapabilityPlan(capabilities)
		const lowered = compilePipeQuery(
			payload.pipeName,
			{
				...payload.params,
				org_id: tenant.orgId,
			},
			capabilities ?? baselineWarehouseCapabilities(),
		)

		if (!lowered) {
			return yield* new WarehouseValidationError({
				message: `Unsupported pipe: ${payload.pipeName}`,
				pipeName: payload.pipeName,
			})
		}

		// The pipe params come off the wire, so a value the query cannot encode is
		// the caller's problem to hear about — the one compile path in the product
		// where that is true, and the reason it reports rather than crashes.
		const compiled = yield* lowered.pipe(
			Effect.mapError(
				(error) =>
					new WarehouseValidationError({
						message: `Could not compile pipe ${payload.pipeName}: ${error.message}`,
						pipeName: payload.pipeName,
					}),
			),
		)

		const rows = yield* executeScopedSql(
			tenant,
			compiled,
			payload.pipeName,
			withCapabilitySettings(capabilities, normalizedOptions),
		)
		const decodedRows = yield* compiled
			.decodeRows(rows)
			.pipe(Effect.mapError(decodeError(payload.pipeName)))

		// Pipes are a wire contract (`@maple/domain/tinybird` types, the CLI over
		// HTTP), so rows go back out in their wire form: decoding validated them,
		// and encoding turns a `DateTime.Utc` column back into the string it was.
		const wireRows = yield* compiled
			.encodeRows(decodedRows)
			.pipe(Effect.mapError(decodeError(payload.pipeName)))

		return new WarehouseQueryResponse({
			data: Array.from(wireRows),
		})
	})

	const rawSqlQuery = Effect.fnUntraced(function* (
		tenant: ExecutionTenant,
		sql: PreparedRawSqlSql,
		options?: Pick<SqlQueryOptions, "profile" | "context" | "settings">,
	) {
		// Raw SQL is prepared upstream and isolated by the route's credentials.
		return yield* executeSql({ tenant, sql, pipe: "rawSqlQuery", options, execution: "raw" })
	})

	/** The compiled query and its options, choosing the plan by capabilities when it is a `CapabilityCompile`. */
	const selectCompiled = Effect.fnUntraced(function* <T>(
		tenant: ExecutionTenant,
		compiled: CompiledQueryInput<T> | CapabilityCompile<T>,
		options: SqlQueryOptions,
	) {
		let input: CompiledQueryInput<T>
		let capabilities: WarehouseCapabilities | undefined
		if (typeof compiled === "function") {
			capabilities = yield* resolveCapabilities(tenant, options)
			yield* annotateCapabilityPlan(capabilities)
			input = compiled(capabilities)
		} else {
			input = compiled
		}
		const selected = yield* resolveCompiledQuery<T>(input)
		const executionOptions = withCapabilitySettings(capabilities, options)
		yield* Effect.annotateCurrentSpan("query.optimization.capabilityAware", capabilities !== undefined)
		return { selected, options: withCompiledRouting(selected, executionOptions) }
	})

	const readCompiled = Effect.fnUntraced(function* <T>(
		tenant: ExecutionTenant,
		compiled: CompiledQueryInput<T> | CapabilityCompile<T>,
		defaultContext: string,
		rawOptions?: SqlQueryOptions,
	) {
		const { selected, options } = yield* selectCompiled<T>(
			tenant,
			compiled,
			withDefaultProfile(rawOptions),
		)
		const context = options.context ?? defaultContext
		const rows = yield* executeScopedSql(tenant, selected, context, options)
		return { selected, rows, context }
	})

	const executeCompiledQuery = Effect.fn("WarehouseQueryService.executeCompiledQuery")(function* <T>(
		tenant: ExecutionTenant,
		compiled: CompiledQueryInput<T> | CapabilityCompile<T>,
		rawOptions?: SqlQueryOptions,
	) {
		const { selected, rows, context } = yield* readCompiled<T>(
			tenant,
			compiled,
			"compiledQuery",
			rawOptions,
		)
		return yield* selected.decodeRows(rows).pipe(Effect.mapError(decodeError(context)))
	})

	// Preserve the public overload that narrows route errors for ingest-pinned queries.
	const compiledQuery = executeCompiledQuery as WarehouseQueryServiceApi["compiledQuery"]

	const compiledQueryFirst = Effect.fn("WarehouseQueryService.compiledQueryFirst")(function* <T>(
		tenant: ExecutionTenant,
		compiled: CompiledQueryInput<T> | CapabilityCompile<T>,
		rawOptions?: SqlQueryOptions,
	) {
		const { selected, rows, context } = yield* readCompiled<T>(
			tenant,
			compiled,
			"compiledQueryFirst",
			rawOptions,
		)
		return yield* selected.decodeFirstRow(rows).pipe(Effect.mapError(decodeError(context)))
	})

	const compiledQueryBounded = Effect.fn("WarehouseQueryService.compiledQueryBounded")(function* <T>(
		tenant: ExecutionTenant,
		compiled: CompiledQueryInput<T> | CapabilityCompile<T>,
		{
			responseLimits,
			...rawOptions
		}: SqlQueryOptions & {
			readonly responseLimits: WarehouseResponseLimits
		},
	) {
		const { selected, options } = yield* selectCompiled<T>(
			tenant,
			compiled,
			withDefaultProfile(rawOptions),
		)
		const context = options.context ?? "compiledQueryBounded"
		const rows = yield* executeScopedSqlBounded(tenant, selected, context, options, responseLimits)
		return yield* selected.decodeRows(rows).pipe(Effect.mapError(decodeError(context)))
	})

	// Keep cross-org reads explicit and auditable in traces.
	const crossOrgQuery = Effect.fn("WarehouseQueryService.crossOrgQuery")(function* <T>(
		tenant: ExecutionTenant,
		input: CompiledQueryInput<T>,
		rawOptions: SqlQueryOptions & { readonly justification: string },
	) {
		const options = withDefaultProfile(rawOptions)
		const context = options.context ?? "crossOrgQuery"
		const compiled = yield* resolveCompiledQuery<T>(input)
		if (compiled.tenantScope !== "cross-tenant") {
			return yield* new WarehouseScopeError({
				pipeName: context,
				message:
					`tenant-scoped query routed through crossOrgQuery (${context}). ` +
					`Use compiledQuery — the cross-org path skips scope enforcement.`,
			})
		}
		// Annotated so "who reads across tenants, and why" is answerable from the
		// traces themselves rather than from code review alone.
		yield* Effect.annotateCurrentSpan("tenant.scope", "cross-org")
		yield* Effect.annotateCurrentSpan("tenant.crossOrg.justification", rawOptions.justification)

		const rows = yield* executeSql({
			tenant,
			sql: compiled.sql,
			pipe: context,
			options: withCompiledRouting(compiled, options),
			execution: "cross-org",
		})
		return yield* compiled.decodeRows(rows).pipe(Effect.mapError(decodeError(context)))
	})

	return {
		query,
		compiledQuery,
		compiledQueryFirst,
		compiledQueryBounded,
		compiledQueryWithCapabilities: executeCompiledQuery,
		rawSqlQuery,
		crossOrgQuery,
	}
}
