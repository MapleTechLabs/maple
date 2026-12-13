import { trackOutboundSlot } from "@maple/cache"
import { parseStatement } from "@maple-dev/effect-orm/sql"
import { Number as Num, Deferred, Duration, Effect, HashMap, Option, Ref, Schema, Array as Arr } from "effect"
import {
	baselineWarehouseCapabilities,
	deriveWarehouseCapabilities,
	OPTIONAL_ROLLUP_TABLES,
	type WarehouseCapabilities,
	WarehouseColumnMetadataSchema,
	WarehouseIndexMetadataSchema,
	WarehouseSettingMetadataSchema,
	WarehouseVersionMetadataSchema,
} from "../capabilities"
import { BackendDialect } from "./backend"
import { makeRouteCache, type GetClient } from "./client-cache"
import { managedWarehouseCapabilities } from "./managed-capabilities"
import type { ExecutionTenant, SqlQueryOptions, WarehouseExecutorDeps } from "./ports"
import { routeAttributes } from "./telemetry"

/**
 * Only BYO ClickHouse is probed now, and its answer changes solely when the
 * user migrates their cluster. The cache is isolate-local (and there are two
 * per isolate), so the TTL — not the map — is what bounds probe volume.
 */
const CAPABILITIES_CACHE_TTL_MS = Num.multiply(60, 60_000)
const CAPABILITIES_INSPECTION_TIMEOUT = Duration.seconds(2)

const inspectCapabilities = (getClient: ReturnType<GetClient>, allowSettingOverrides: boolean) => {
	// Losing one system table should disable only the features that depend on it.
	const probe = <A>(target: string, sql: string, schema: Schema.Decoder<ReadonlyArray<A>>) =>
		trackOutboundSlot(getClient.pipe(Effect.flatMap((client) => client.sql(parseStatement(sql))))).pipe(
			Effect.flatMap(({ data }) => Schema.decodeEffect(schema)(data)),
			Effect.catch((error) =>
				Effect.logWarning("Warehouse capability metadata probe failed").pipe(
					Effect.annotateLogs({ target, error: error.message }),
					Effect.as<ReadonlyArray<A>>([]),
				),
			),
		)

	const inspection = Effect.all(
		[
			probe("version", "SELECT version() AS version", WarehouseVersionMetadataSchema),
			probe(
				"indexes",
				`SELECT table, name, type, expr AS expression
FROM system.data_skipping_indices
WHERE database = currentDatabase() AND table IN ('logs', 'traces')`,
				WarehouseIndexMetadataSchema,
			),
			probe(
				"columns",
				`SELECT table, name
FROM system.columns
WHERE database = currentDatabase() AND table IN (${Arr.join(
					Arr.map(["logs", "traces", ...OPTIONAL_ROLLUP_TABLES], (table) => `'${table}'`),
					", ",
				)})`,
				WarehouseColumnMetadataSchema,
			),
			probe(
				"settings",
				`SELECT name, value
FROM system.settings
WHERE name = 'enable_full_text_index'`,
				WarehouseSettingMetadataSchema,
			),
		],
		{ concurrency: "unbounded" },
	).pipe(
		Effect.map(([versions, indexes, columns, settings]) =>
			deriveWarehouseCapabilities({
				serverVersion: versions[0]?.version,
				indexes,
				columns,
				settings,
				allowSettingOverrides,
				optionalTables: OPTIONAL_ROLLUP_TABLES,
			}),
		),
	)

	return inspection.pipe(
		Effect.timeout(CAPABILITIES_INSPECTION_TIMEOUT),
		Effect.catchTag("TimeoutError", (error) =>
			Effect.logWarning("Warehouse capability inspection fell back to conservative plan").pipe(
				Effect.annotateLogs({ target: "inspection", error: error.message }),
				Effect.as(baselineWarehouseCapabilities()),
			),
		),
	)
}

export const makeCapabilities = (
	deps: Pick<WarehouseExecutorDeps, "resolveRoute" | "coalesceCapabilityProbes">,
	getClient: GetClient,
) => {
	const lookup = makeRouteCache<WarehouseCapabilities>(CAPABILITIES_CACHE_TTL_MS)
	const inflightProbes = Ref.makeUnsafe(HashMap.empty<string, Deferred.Deferred<WarehouseCapabilities>>())

	/**
	 * Run `probe` once per key however many callers miss the cache together
	 * (`deps.coalesceCapabilityProbes`). The probe runs detached, so a caller
	 * that is interrupted stops waiting without cancelling it for the others.
	 */
	const coalesceProbe = (key: string, probe: Effect.Effect<WarehouseCapabilities>) =>
		Effect.gen(function* () {
			const mine = yield* Deferred.make<WarehouseCapabilities>()
			const leader = yield* Ref.modify(inflightProbes, (current) => {
				const existing = HashMap.get(current, key)
				return Option.isSome(existing)
					? [existing.value, current]
					: [mine, HashMap.set(current, key, mine)]
			})
			if (leader === mine) {
				yield* Effect.forkDetach(
					probe.pipe(
						Effect.exit,
						Effect.flatMap((exit) => Deferred.done(mine, exit)),
						Effect.ensuring(Ref.update(inflightProbes, HashMap.remove(key))),
					),
				)
			}
			return yield* Deferred.await(leader)
		})

	const resolveCapabilities = Effect.fn("WarehouseQueryService.resolveCapabilities")(function* (
		tenant: ExecutionTenant,
		options?: SqlQueryOptions,
	) {
		const purpose = options?.route ?? "read"
		const resolved = yield* deps.resolveRoute(tenant, purpose, "capabilities")
		const dialect = BackendDialect[resolved.config.kind]
		const attributes = {
			"warehouse.backend": resolved.config.kind,
			"warehouse.route": purpose,
			"warehouse.config_source": resolved.source,
			orgId: tenant.orgId,
		}

		// Backends running the schema we deploy answer from the generated
		// snapshot: no client, no round-trip, no cache entry, and no way to fall
		// back to a conservative plan because a `system.*` probe was denied.
		if (dialect.managedSchema) {
			const capabilities = managedWarehouseCapabilities()
			yield* Effect.annotateCurrentSpan({
				"maple.query.capabilities.cache": "static",
				"maple.query.capabilities.metadata_available": capabilities.metadataAvailable,
				...attributes,
			})
			return capabilities
		}

		const cached = yield* lookup(resolved)
		if (cached.hit) {
			yield* Effect.annotateCurrentSpan({
				"maple.query.capabilities.cache": "hit",
				"maple.query.capabilities.metadata_available": cached.value.metadataAvailable,
			})
			return cached.value
		}

		// This executor is Worker-isolate scoped. Do not share an in-flight
		// Deferred between capability probes: its leader can own Cloudflare I/O
		// that a follower request is forbidden to await. The completed
		// capabilities are plain data and remain safe to cache across requests.
		// Hosts outside a Worker opt in to sharing via `coalesceCapabilityProbes`.
		const probe = inspectCapabilities(getClient(resolved), !dialect.stripTinybirdRestrictedSettings).pipe(
			Effect.tap(cached.store),
			Effect.withSpan("WarehouseQueryService.inspectCapabilities", {
				kind: "client",
				attributes: {
					orgId: tenant.orgId,
					...routeAttributes(resolved, purpose),
					"maple.query.capabilities.cache": "miss",
				},
			}),
		)
		const capabilities = yield* deps.coalesceCapabilityProbes
			? coalesceProbe(resolved.clientCacheKey, probe)
			: probe
		yield* Effect.annotateCurrentSpan({
			"maple.query.capabilities.cache": "miss",
			"maple.query.capabilities.metadata_available": capabilities.metadataAvailable,
			...attributes,
		})
		return capabilities
	})
	// `resolveCapabilities` resolves the route on its way through, so warming
	// it warms both. `ignore` keeps a failed warm-up invisible — the real
	// query behind it fails with its own context a moment later.
	const warmRoute = (tenant: ExecutionTenant, options?: SqlQueryOptions): Effect.Effect<void> =>
		resolveCapabilities(tenant, options).pipe(
			Effect.asVoid,
			Effect.ignore,
			Effect.withSpan("WarehouseQueryService.warmRoute", {
				attributes: { orgId: tenant.orgId },
			}),
		)

	return { resolveCapabilities, warmRoute }
}

export type ResolveCapabilities = ReturnType<typeof makeCapabilities>["resolveCapabilities"]
