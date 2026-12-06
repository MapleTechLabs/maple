import {
	isTimeBucketQueryCachePolicy,
	queryDefinitionCacheIdentity,
	resolveQueryDefinitionCache,
	type QueryDefinition,
} from "@maple/query-engine/registry"
import {
	runQueryDefinition,
	runQueryDefinitionFirst,
	type QueryEngineDirectError,
} from "@maple/query-engine/runtime"
import { Clock, Effect, Option, Schema } from "effect"
import { baselineWarehouseCapabilities } from "@maple/query-engine"
import type { CompiledQuery, CompiledQueryRowSchema } from "@maple-dev/effect-orm/clickhouse"
import type { QueryEngineServiceApi } from "@maple/backend/services/warehouse/QueryEngineService"
import type { WarehouseQueryServiceApi } from "@maple/backend/services/warehouse/WarehouseQueryService"
import type { TenantContext } from "@maple/domain/http"

const DEFAULT_ROW_SCHEMA_VARIANT = ""

/**
 * Applies registry cache and error policy. Services are values so the returned
 * effects have no requirements and can run inside `cachedDirect`.
 */
export interface QueryRunnerDeps {
	readonly warehouse: WarehouseQueryServiceApi
	readonly queryEngine: QueryEngineServiceApi
}

export const makeQueryRunners = ({ warehouse, queryEngine }: QueryRunnerDeps) => {
	// Per-runner memo of derived row schemas (keyed by definition identity + optional
	// payload variant) so cache hits skip SQL compilation altogether.
	const rowSchemaCache = new WeakMap<
		object,
		Map<string, CompiledQueryRowSchema<unknown> | undefined>
	>()

	const getCachedRowSchema = <Payload, Row>(
		def: QueryDefinition<Payload, Row>,
		variant: string,
	): { readonly hit: boolean; readonly schema: CompiledQueryRowSchema<Row> | undefined } => {
		const byVariant = rowSchemaCache.get(def)
		if (byVariant === undefined || !byVariant.has(variant)) {
			return { hit: false, schema: undefined }
		}
		return {
			hit: true,
			schema: byVariant.get(variant) as CompiledQueryRowSchema<Row> | undefined,
		}
	}

	const setCachedRowSchema = <Payload, Row>(
		def: QueryDefinition<Payload, Row>,
		variant: string,
		schema: CompiledQueryRowSchema<Row> | undefined,
	): void => {
		let byVariant = rowSchemaCache.get(def)
		if (byVariant === undefined) {
			byVariant = new Map()
			rowSchemaCache.set(def, byVariant)
		}
		byVariant.set(variant, schema)
	}

	const withPolicy = <Payload, Row, A, E extends QueryEngineDirectError>(
		def: QueryDefinition<Payload, Row>,
		tenant: TenantContext,
		payload: Payload,
		makeExecute: (precompiled?: CompiledQuery<Row>) => Effect.Effect<A, E>,
		cacheCodec: (row: CompiledQueryRowSchema<Row>) => Schema.Codec<A, unknown>,
	) =>
		Effect.gen(function* () {
			// Static policies do not require a Clock service.
			const nowMs = typeof def.cache === "function" ? yield* Clock.currentTimeMillis : 0
			const cache = resolveQueryDefinitionCache(def, payload, nowMs)
			const labelFailure = (effect: Effect.Effect<A, E>) =>
				effect.pipe(
					Effect.tapError(() =>
						Effect.annotateCurrentSpan({
							"maple.query_engine.failed_step": `${def.id} query failed`,
						}),
					),
				)
			if (cache === undefined || isTimeBucketQueryCachePolicy(cache)) {
				return yield* labelFailure(makeExecute(undefined))
			}

			// Decoded rows hold values JSON cannot keep (a `DateTime.Utc` comes back as
			// a string), so the cache stores them through the query's own row codec.
			// Read an explicit or previously memoized codec without compiling SQL; on a
			// first-ever call without an explicit codec, compile once, memoize the
			// schema, and reuse the compiled query on a miss so nothing double-compiles.
			let rowSchema: CompiledQueryRowSchema<Row> | undefined
			let precompiled: CompiledQuery<Row> | undefined
			if (def.rowSchema !== undefined) {
				rowSchema = Schema.isSchema(def.rowSchema) ? def.rowSchema : def.rowSchema(payload)
			} else {
				const variant = def.rowSchemaVariant?.(payload) ?? DEFAULT_ROW_SCHEMA_VARIANT
				const cached = getCachedRowSchema(def, variant)
				if (cached.hit) {
					rowSchema = cached.schema
				} else {
					const compiled = yield* def
						.compile(payload, tenant.orgId, baselineWarehouseCapabilities())
						.pipe(Effect.orElseSucceed(() => undefined))
					if (compiled !== undefined) {
						rowSchema = compiled.rowSchema
						setCachedRowSchema(def, variant, rowSchema)
						if (!def.capabilityAware) precompiled = compiled
					}
				}
			}

			return yield* queryEngine.cachedDirect(
				tenant,
				def.id,
				queryDefinitionCacheIdentity(def, payload),
				// Suspend so a cache hit never calls `def.compile` eagerly to construct the compute Effect.
				Effect.suspend(() => labelFailure(makeExecute(precompiled))),
				cache,
				rowSchema === undefined ? undefined : cacheCodec(rowSchema),
			)
		})

	const runQuery = <Payload, Row>(
		def: QueryDefinition<Payload, Row>,
		tenant: TenantContext,
		payload: Payload,
	) =>
		withPolicy(
			def,
			tenant,
			payload,
			(precompiled) => runQueryDefinition(warehouse, def, tenant, payload, precompiled),
			(row) => Schema.Array(row),
		)

	const runQueryFirst = <Payload, Row>(
		def: QueryDefinition<Payload, Row>,
		tenant: TenantContext,
		payload: Payload,
	) =>
		withPolicy(
			def,
			tenant,
			payload,
			(precompiled) =>
				runQueryDefinitionFirst(warehouse, def, tenant, payload, precompiled).pipe(
					Effect.map(Option.getOrNull),
				),
			(row) => Schema.NullOr(row),
		)

	return { runQuery, runQueryFirst } as const
}
