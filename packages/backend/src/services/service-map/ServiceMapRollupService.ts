import { floor } from "@maple/math"
import { UserId as UserIdSchema, type OrgId } from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { OrgClickHouseSettings, OrgIngestKeys } from "@maple/db/tables"
import * as CH from "@maple/query-engine/ch"
import { Number as Num, Clock, Cause, Context, Effect, Layer, Schema, Array as Arr } from "effect"
import { Database, type DatabaseError } from "@maple/backend/platform/DatabaseLive"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { OrgClickHouseSettingsService } from "@maple/backend/services/org/OrgClickHouseSettingsService"

import { formatWarehouseDateTime } from "@maple/query-engine"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import { systemTenant } from "@maple/backend/services/auth/system-tenant"
const decodeUserIdSync = Schema.decodeUnknownSync(UserIdSchema)
const SYSTEM_USER_ID = decodeUserIdSync("system-service-map-rollup")

const HOUR_MS = CH.SERVICE_MAP_ROLLUP_HOUR_MS

/**
 * How many completed hours back the rollup re-checks on every run. Bounds the
 * per-run cost to a constant and lets a few missed cron ticks catch up. Hours
 * already present in `service_map_edges_hourly` are skipped; an hour with
 * genuinely zero cross-service calls is re-attempted each run until it ages out
 * of this window.
 *
 * That re-attempt is NOT free — the join is empty only *after* it has scanned
 * the hour's spans. Keep the org set gated (see `resolveActiveOrgs`): when the
 * rollup fanned out across every org that ever held an ingest key, this window
 * turned ~260 orgs into ~6 executions each per tick, of two queries, one of
 * them a raw-`traces` self-join.
 */
const LOOKBACK_HOURS = CH.SERVICE_MAP_ROLLUP_LOOKBACK_HOURS

/**
 * Discovery window for the active-org scan. Must be a SUPERSET of the per-org
 * lookback so no org that produced spans in a candidate hour is skipped.
 */
const ACTIVE_DISCOVERY_HOURS = Num.sum(LOOKBACK_HOURS, 2)

const ORG_CONCURRENCY = 4

interface ServiceMapRollupResult {
	readonly orgsProcessed: number
	readonly hoursRolledUp: number
	readonly edgesWritten: number
	readonly resolutionsWritten: number
	readonly resolutionHoursChecked: number
	readonly emptyResolutionHours: number
	readonly orgFailures: number
}

export interface ServiceMapRollupServiceApi {
	/**
	 * Aggregate service-to-service edges for any completed hour in the trailing
	 * `LOOKBACK_HOURS` window not yet present in `service_map_edges_hourly`, and
	 * ingest them. Per-org failures are logged and counted, never thrown.
	 */
	readonly runRollupTick: Effect.Effect<ServiceMapRollupResult, DatabaseError>
}

/**
 * Scheduled hourly rollup for the service map's service-to-service edges.
 *
 * The edge itself cannot be computed by a materialized view: its downstream
 * service is only recoverable by joining a Client/Producer span to its child
 * Server/Consumer span (modern OTEL instrumentation no longer emits a
 * `peer.service` attribute). This service runs that join — `serviceMapEdgesRollupSQL`
 * — once per completed hour and ingests the pre-aggregated result through the
 * Events API bridge, so the dashboard read path (`serviceDependenciesSQL`)
 * stays cheap.
 */
export class ServiceMapRollupService extends Context.Service<
	ServiceMapRollupService,
	ServiceMapRollupServiceApi
>()("@maple/backend/services/ServiceMapRollupService", {
	make: Effect.gen(function* () {
		const database = yield* Database
		const warehouse = yield* WarehouseQueryService
		const orgChSettings = yield* OrgClickHouseSettingsService

		const processOrg = Effect.fn("ServiceMapRollupService.processOrg")(function* (orgId: OrgId) {
			yield* Effect.annotateCurrentSpan("orgId", orgId)
			const tenant = systemTenant(orgId, SYSTEM_USER_ID)
			const currentTimeMs = yield* Clock.currentTimeMillis
			const currentHourMs = Num.multiply(floor(Num.divideUnsafe(currentTimeMs, HOUR_MS)), HOUR_MS)
			const oldestHourMs = Num.subtract(currentHourMs, Num.multiply(LOOKBACK_HOURS, HOUR_MS))

			const candidates = CH.serviceMapRollupCandidateHours(oldestHourMs, currentHourMs)
			const windowParams = CH.serviceMapRollupWindowParams(orgId, oldestHourMs, currentHourMs)

			const existingCompiled = CH.serviceMapEdgesExistingHoursSQL(windowParams)
			const existingRows = yield* warehouse.compiledQuery(tenant, existingCompiled, {
				profile: "aggregation",
				context: "serviceMapRollupExistingHours",
			})
			const existing = CH.serviceMapHourSet(existingRows)

			const missing = CH.serviceMapRollupMissingHours(candidates, existing)

			const rolledUp = yield* Effect.forEach(missing, (hourMs) =>
				Effect.gen(function* () {
					const hourParams = CH.serviceMapRollupHourParams(orgId, hourMs)

					const rollup = CH.serviceMapEdgesRollupSQL(hourParams)
					const rows = yield* warehouse.compiledQuery(tenant, rollup, {
						profile: "aggregation",
						context: "serviceMapRollup",
					})
					if (rows.length > 0) {
						// Not metered to Autumn: derived from spans that were already billed
						// on arrival at the ingest gateway.
						yield* warehouse.ingest(tenant, "service_map_edges_hourly_ingest", rows)
					}

					// Companion write: address-resolutions, used by the external-edges
					// query's anti-join to suppress internal-service overlap. Separate
					// SQL pass (~same cost as the edges JOIN) so the existing rollup
					// query keeps its tight shape; failure of one ingest doesn't
					// invalidate the other (per-org Effect failure already isolated).
					//
					// A bounded repair pass below re-evaluates this companion stream
					// for already-sealed edge hours, so a transient ingest failure does
					// not leave a permanent address-resolution gap.
					const resolutionsRollup = CH.serviceMapResolutionsRollupSQL(hourParams)
					const resolutionsRows = yield* warehouse.compiledQuery(tenant, resolutionsRollup, {
						profile: "aggregation",
						context: "serviceMapResolutionsRollup",
					})
					if (resolutionsRows.length > 0) {
						yield* warehouse.ingest(tenant, "service_address_resolutions_hourly", resolutionsRows)
					}
					return { edges: rows.length, resolutions: resolutionsRows.length }
				}),
			)

			// Edge rows are the seal for an hour, but the companion resolution
			// ingest can fail independently. Recompute resolution rows for sealed
			// hours in the bounded lookback as an idempotent repair pass
			// (ReplacingMergeTree deduplicates the same mapping key).
			//
			// Only for hours that have no resolution rows yet: the repair join
			// reads raw `traces`, so re-running it for every sealed hour on every
			// tick was the single most expensive thing this service did.
			const resolvedRows = yield* warehouse.compiledQuery(
				tenant,
				CH.serviceMapResolutionsExistingHoursSQL(windowParams),
				{ profile: "aggregation", context: "serviceMapResolutionsExistingHours" },
			)
			const resolved = CH.serviceMapHourSet(resolvedRows)

			const repaired = yield* Effect.forEach(
				CH.serviceMapResolutionRepairHours(candidates, existing, resolved),
				(hourMs) =>
					Effect.gen(function* () {
						const resolutionsRows = yield* warehouse.compiledQuery(
							tenant,
							CH.serviceMapResolutionsRollupSQL(CH.serviceMapRollupHourParams(orgId, hourMs)),
							{ profile: "aggregation", context: "serviceMapResolutionsRepair" },
						)
						if (resolutionsRows.length > 0) {
							yield* warehouse.ingest(
								tenant,
								"service_address_resolutions_hourly",
								resolutionsRows,
							)
						}
						return resolutionsRows.length
					}),
			)
			const resolutionCounts = [...Arr.map(rolledUp, (hour) => hour.resolutions), ...repaired]
			return {
				hoursRolledUp: rolledUp.length,
				edgesWritten: Arr.reduce(rolledUp, 0, (sum, hour) => Num.sum(sum, hour.edges)),
				resolutionsWritten: Arr.reduce(resolutionCounts, 0, (sum, count) => Num.sum(sum, count)),
				resolutionHoursChecked: resolutionCounts.length,
				emptyResolutionHours: Arr.filter(resolutionCounts, (count) => count === 0).length,
				failed: false,
			}
		})

		/**
		 * Which orgs actually produced spans in the discovery window.
		 *
		 * One cross-org scan of `traces_aggregates_hourly` replaces per-org
		 * guessing — the same gating the error-issue and anomaly ticks already
		 * use (`packages/query-engine/src/ch/queries/activity.ts`). Idle orgs
		 * have no spans to join, so every hour they are handed costs two
		 * warehouse scans to prove a join is empty.
		 *
		 * Fails OPEN, unlike the anomaly tick: a skipped rollup hour is a
		 * permanent gap in the service map once it ages past `LOOKBACK_HOURS`,
		 * whereas a skipped anomaly evaluation is only a late alert. A discovery
		 * outage costs one hour of the old fan-out; failing closed could cost
		 * the edges outright.
		 */
		const resolveActiveOrgs = Effect.fn("ServiceMapRollupService.resolveActiveOrgs")(function* (
			knownOrgs: ReadonlyArray<OrgId>,
		) {
			const [routingOrg] = knownOrgs
			if (routingOrg === undefined) return undefined

			const nowMs = yield* Clock.currentTimeMillis
			const startTime = formatWarehouseDateTime(
				Num.subtract(nowMs, Num.multiply(ACTIVE_DISCOVERY_HOURS, HOUR_MS)),
			)
			return yield* warehouse
				.crossOrgQuery(
					systemTenant(routingOrg, SYSTEM_USER_ID),
					CH.compile(CH.activeOrgsByTracesQuery(), { startTime }),
					{
						profile: "discovery",
						context: "serviceMapRollupActiveOrgs",
						justification:
							"enumerate orgs with recent span aggregates so the hourly service-map rollup skips idle orgs",
					},
				)
				.pipe(
					Effect.map((rows) => {
						const active: ReadonlySet<OrgId> = new Set<OrgId>(Arr.map(rows, (row) => row.orgId))
						return active
					}),
					Effect.catchCause((cause) =>
						Cause.hasInterruptsOnly(cause)
							? Effect.interrupt
							: Effect.as(
									Effect.logWarning(
										"Service map rollup active-org discovery failed; processing every known org",
									).pipe(Effect.annotateLogs({ error: summarizeCause(cause) })),
									undefined,
								),
					),
				)
		})

		const runRollupTick: ServiceMapRollupServiceApi["runRollupTick"] = Effect.gen(function* () {
			const orgRows = yield* database.execute((db) =>
				db.run(PG.from(OrgIngestKeys).select("orgId").distinct()),
			)

			// A BYO-ClickHouse org's service map reads its own cluster, while this
			// rollup can only write the managed warehouse: the rows would never be
			// read, and they would be derived from data the org controls.
			const byoRows = yield* database.execute((db) =>
				db.run(PG.from(OrgClickHouseSettings).select("orgId").distinct()),
			)
			const byoOrgs: ReadonlySet<OrgId> = new Set(Arr.map(byoRows, (row) => row.orgId))
			const knownOrgs = Arr.filter(
				Arr.map(orgRows, (row) => row.orgId),
				(orgId) => !byoOrgs.has(orgId),
			)
			const active = yield* resolveActiveOrgs(knownOrgs)
			const targetOrgs =
				active === undefined ? knownOrgs : Arr.filter(knownOrgs, (orgId) => active.has(orgId))
			yield* Effect.annotateCurrentSpan({
				"maple.service_map.byo_orgs_skipped": Num.subtract(orgRows.length, knownOrgs.length),
				"maple.service_map.known_orgs": knownOrgs.length,
				"maple.service_map.target_orgs": targetOrgs.length,
				"maple.service_map.active_org_discovery": active === undefined ? "failed" : "ok",
			})

			// One batched read warms the org warehouse-config memo before the fan-out
			// below, so 4 concurrent fibers do not each miss it cold. Best-effort.
			yield* orgChSettings.primeRuntimeConfigs(targetOrgs).pipe(
				Effect.ignore({
					log: "Warn",
					message: "Failed to prime service map rollup runtime configs",
				}),
			)

			const results = yield* Effect.forEach(
				targetOrgs,
				(orgId) =>
					processOrg(orgId).pipe(
						// Interrupts (isolate teardown) are NOT failures — re-raise them
						// so the tick cancels promptly instead of logging phantom
						// per-org failures.
						Effect.catchCause((cause) =>
							Cause.hasInterruptsOnly(cause)
								? Effect.interrupt
								: Effect.as(
										Effect.logError("Service map rollup failed for org").pipe(
											Effect.annotateLogs({
												orgId,
												error: summarizeCause(cause),
											}),
										),
										{
											hoursRolledUp: 0,
											edgesWritten: 0,
											resolutionsWritten: 0,
											resolutionHoursChecked: 0,
											emptyResolutionHours: 0,
											failed: true,
										},
									),
						),
					),
				{ concurrency: ORG_CONCURRENCY },
			)

			return {
				orgsProcessed: targetOrgs.length,
				hoursRolledUp: Arr.reduce(results, 0, (sum, r) => Num.sum(sum, r.hoursRolledUp)),
				edgesWritten: Arr.reduce(results, 0, (sum, r) => Num.sum(sum, r.edgesWritten)),
				resolutionsWritten: Arr.reduce(results, 0, (sum, r) => Num.sum(sum, r.resolutionsWritten)),
				resolutionHoursChecked: Arr.reduce(results, 0, (sum, r) =>
					Num.sum(sum, r.resolutionHoursChecked),
				),
				emptyResolutionHours: Arr.reduce(results, 0, (sum, r) =>
					Num.sum(sum, r.emptyResolutionHours),
				),
				orgFailures: Arr.filter(results, (r) => r.failed).length,
			}
		}).pipe(Effect.withSpan("ServiceMapRollupService.runRollupTick"))

		return { runRollupTick }
	}),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(Layer.mergeAll(WarehouseQueryService.layer, OrgClickHouseSettingsService.layer)),
	)
}
