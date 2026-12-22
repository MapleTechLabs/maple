import { cloudflareDatasetUnavailable } from "@maple/domain/cloudflare-analytics"
import { randomUUID } from "node:crypto"
import type { OrgId } from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { CloudflareAnalyticsState, CloudflareHyperdriveConfigs } from "@maple/db/tables"
import { Array as Arr, Effect, Ref, Schema, String as Str } from "effect"
import { HttpClient } from "effect/http"
import {
	graphqlQuery,
	type CloudflareHyperdriveConfig,
	type CloudflareZone,
} from "@maple/backend-integrations/CloudflareApi"
import {
	decodeSettingsResponse,
	MAX_ZONES_PER_QUERY,
	settingsQuery,
	type DatasetSettingsContract,
} from "./queries"
import type { MapleDbError } from "@maple/db/client"
import { type CloudflareAnalyticsStateRow, DATASET_BY_ID, ZONE_DATASETS } from "./datasets"
import { WATCH_ALL_ZONES, isZoneWatched, needsSettingsProbe } from "./poll-plan"
import type { StateRowSet, AnalyticsDbExecute, AnalyticsState } from "./analytics-state"
import { takeCall } from "./dataset-execution"

const encodeJsonSync = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** `availableFields` naming isn't pinned by docs — match on substring, defaulting to available. */
const quantilesFromAvailableFields = (
	settings: DatasetSettingsContract | null | undefined,
	needle: string,
): boolean => {
	const fields = settings?.availableFields
	if (fields == null) return true
	return Arr.some(fields, (field) => Str.includes(needle)(Str.toLowerCase(field)))
}

export const makeAccountDiscovery = (
	dbExecute: AnalyticsDbExecute,
	state: AnalyticsState,
	apiBaseUrl: string,
	httpClient: HttpClient.HttpClient,
) => {
	const { loadStateRows, loadZoneSettings, updateRows } = state
	/**
	 * Reconcile discovered zones against http_requests state rows and stamp the discovery time
	 * on the anchor row. Returns the org's resulting row set so the caller skips a re-SELECT.
	 */
	const reconcileZones = Effect.fn("CloudflareAnalyticsService.reconcileZones")(function* (
		orgId: OrgId,
		accountId: string,
		zones: ReadonlyArray<CloudflareZone>,
		anchorId: string,
		now: number,
		zonesTruncated: boolean,
	) {
		const rows = yield* loadStateRows(orgId, accountId)
		const settings = (yield* loadZoneSettings(orgId, accountId)).get(accountId) ?? WATCH_ALL_ZONES
		yield* Effect.annotateCurrentSpan(
			"maple.cloudflare.zones_unwatched",
			Arr.filter(zones, (zone) => !isZoneWatched(settings, zone.id)).length,
		)
		// Every zone-scoped dataset gets one state row per discovered zone — reconcile them all.
		const byDatasetZone = new Map<string, CloudflareAnalyticsStateRow>()
		for (const row of rows) {
			if (DATASET_BY_ID.get(row.dataset)?.scope === "zone") {
				byDatasetZone.set(`${row.dataset}:${row.zoneId}`, row)
			}
		}

		const missing = Arr.flatMap(ZONE_DATASETS, (dataset) =>
			Arr.map(
				Arr.filter(zones, (zone) => !byDatasetZone.has(`${dataset.id}:${zone.id}`)),
				(zone) => ({
					id: randomUUID(),
					orgId,
					accountId,
					dataset: dataset.id,
					zoneId: zone.id,
					zoneName: zone.name,
					enabled: isZoneWatched(settings, zone.id),
					createdAt: now,
					updatedAt: now,
				}),
			),
		)
		const inserted =
			missing.length === 0
				? []
				: yield* dbExecute(
						(db): Effect.Effect<ReadonlyArray<CloudflareAnalyticsStateRow>, MapleDbError> =>
							db.run(
								PG.insertInto(CloudflareAnalyticsState)
									.values(missing)
									.onConflictDoNothing()
									.returning(),
							),
					)

		// Pause every unwatched row, listed or not: this repairs a reconnect's blanket re-enable
		// even when the zone fell past a truncated listing.
		const paused = Arr.filter(
			rows,
			(row) =>
				DATASET_BY_ID.get(row.dataset)?.scope === "zone" &&
				row.enabled &&
				!isZoneWatched(settings, row.zoneId),
		)
		yield* updateRows(
			Arr.map(paused, (row) => row.id),
			{ enabled: false, updatedAt: now },
		)
		for (const row of paused) row.enabled = false

		const drifted = Arr.flatMap(ZONE_DATASETS, (dataset) =>
			Arr.flatMap(zones, (zone) => {
				const existing = byDatasetZone.get(`${dataset.id}:${zone.id}`)
				const watched =
					isZoneWatched(settings, zone.id) && !cloudflareDatasetUnavailable(existing?.settingsJson)
				if (!existing || (existing.zoneName === zone.name && existing.enabled === watched)) return []
				return [{ existing, zone, watched }]
			}),
		)
		yield* Effect.forEach(
			drifted,
			({ existing, zone, watched }) =>
				// Respect cached capability; the daily settings refresh owns recovery.
				Effect.andThen(
					updateRows([existing.id], { zoneName: zone.name, enabled: watched, updatedAt: now }),
					Effect.sync(() => {
						existing.zoneName = zone.name
						existing.enabled = watched
					}),
				),
			{ discard: true },
		)

		// A 401 or 403 turns every row of the account off. Zone rows come back above; the account's
		// own (Workers, queues, Durable Objects) have nothing else that turns them on again.
		const regained = Arr.filter(
			rows,
			(row) =>
				DATASET_BY_ID.get(row.dataset)?.scope === "account" &&
				!row.enabled &&
				!cloudflareDatasetUnavailable(row.settingsJson),
		)
		yield* updateRows(
			Arr.map(regained, (row) => row.id),
			{ enabled: true, updatedAt: now },
		)
		for (const row of regained) row.enabled = true

		// `rows` is already scoped to this connection's account, so a zone that moved to a
		// sibling account is disabled here and freshly discovered by that account's tick.
		// Never off a truncated listing: a zone past the discovery cap was unseen, not
		// removed, and disabling it would silently stop its telemetry.
		const seen = new Set(Arr.map(zones, (zone) => zone.id))
		const vanished = zonesTruncated
			? []
			: Arr.filter(
					rows,
					// Already-vanished rows (off, settings cleared) are written once, not every discovery.
					(row) =>
						DATASET_BY_ID.get(row.dataset)?.scope === "zone" &&
						!seen.has(row.zoneId) &&
						(row.enabled || row.settingsJson !== null),
				)
		yield* updateRows(
			Arr.map(vanished, (row) => row.id),
			{
				enabled: false,
				settingsJson: null,
				settingsFetchedAt: null,
				lastError: "Zone no longer present on the Cloudflare account",
				lastErrorAt: now,
				updatedAt: now,
			},
		)
		for (const row of vanished) {
			row.enabled = false
			row.settingsJson = null
			row.settingsFetchedAt = null
		}

		yield* updateRows([anchorId], { discoveredAt: now, updatedAt: now })

		return [...rows, ...inserted]
	})

	/**
	 * Refresh stale per-plan dataset settings. Returns true when anything was written — the
	 * caller then reloads its row set (and skips the reload otherwise).
	 */
	const refreshSettings = Effect.fn("CloudflareAnalyticsService.refreshSettings")(function* (
		accessToken: string,
		accountId: string,
		rows: ReadonlyArray<CloudflareAnalyticsStateRow>,
		now: number,
		budget: Ref.Ref<number>,
		callLimit: number,
	) {
		const first = rows[0]
		if (first === undefined) return false
		const watch = (yield* loadZoneSettings(first.orgId, accountId)).get(accountId) ?? WATCH_ALL_ZONES
		const stale = Arr.filter(rows, (row) => needsSettingsProbe(row, watch, now))
		if (stale.length === 0) return false

		const staleZone = Arr.filter(stale, (row) => DATASET_BY_ID.get(row.dataset)?.scope === "zone")
		const staleAccount = Arr.filter(stale, (row) => DATASET_BY_ID.get(row.dataset)?.scope === "account")
		// Multiple zone datasets share a zone's settings node — chunk by DISTINCT zoneId so a
		// zone with several stale dataset rows costs one settings slot, not one per dataset.
		const staleZoneIds = [...new Set(Arr.map(staleZone, (row) => row.zoneId))].sort()
		const zoneIdChunks = Arr.chunksOf(staleZoneIds, MAX_ZONES_PER_QUERY)

		// The account settings ride along with the first zone chunk; with no zones we still
		// need one account-only call for the account-scoped rows.
		const plans: Array<{
			zones: ReadonlyArray<CloudflareAnalyticsStateRow>
			zoneIds: ReadonlyArray<string>
			includeAccount: boolean
		}> =
			zoneIdChunks.length > 0
				? Arr.map(zoneIdChunks, (zoneIds, index) => {
						const idSet = new Set(zoneIds)
						return {
							zones: Arr.filter(staleZone, (row) => idSet.has(row.zoneId)),
							zoneIds,
							includeAccount: index === 0 && staleAccount.length > 0,
						}
					})
				: staleAccount.length > 0
					? [{ zones: [], zoneIds: [], includeAccount: true }]
					: []

		// `stopped` ends the pass: the call budget ran out or the token was revoked.
		const outcome = yield* Effect.reduce(
			plans,
			() => ({ wrote: false, stopped: false }),
			(state, plan) =>
				state.stopped
					? Effect.succeed(state)
					: Effect.gen(function* () {
							if (!(yield* takeCall(budget, callLimit))) return { ...state, stopped: true }
							const result = yield* graphqlQuery(
								accessToken,
								{
									query: settingsQuery({ withZones: plan.zoneIds.length > 0 }),
									variables: {
										accountTag: accountId,
										...(plan.zoneIds.length > 0 ? { zoneTags: plan.zoneIds } : undefined),
									},
								},
								apiBaseUrl,
							).pipe(
								Effect.provideService(HttpClient.HttpClient, httpClient),
								// Token died mid-refresh: stop burning settings calls — every further one
								// would 401 too. The poll loop records the revoke on its first chunk.
								Effect.catchTags({
									"@maple/http/errors/IntegrationsRevokedError": (error) =>
										Effect.logWarning("cloudflare-analytics settings query failed", {
											errorTag: error._tag,
											error: error.message,
										}).pipe(Effect.as("revoked" as const)),
									"@maple/http/errors/IntegrationsUpstreamError": (error) =>
										Effect.logWarning("cloudflare-analytics settings query failed", {
											errorTag: error._tag,
											error: error.message,
										}).pipe(Effect.as(null)),
								}),
							)
							if (result === "revoked") return { ...state, stopped: true }
							if (result == null || result.errors.length > 0) return state

							const decoded = yield* decodeSettingsResponse(result.data).pipe(
								Effect.catch((error) =>
									Effect.logWarning(
										"cloudflare-analytics settings response decode failed",
										{
											error: String(error),
										},
									).pipe(Effect.as(null)),
								),
							)
							if (decoded == null) return state

							// Group rows by their resulting update payload — zones on the same Cloudflare
							// plan (the common case) collapse into one UPDATE.
							const updates = new Map<string, { ids: string[]; set: StateRowSet }>()
							for (const row of [...plan.zones, ...(plan.includeAccount ? staleAccount : [])]) {
								const dataset = DATASET_BY_ID.get(row.dataset)
								if (!dataset) continue
								const settings = dataset.settingsNode(decoded, row)
								if (settings === undefined) continue
								// A denied row stays denied until Cloudflare answers definitively: a missing node or an
								// `enabled: null` answer keeps the cached denial, but the probe is still stamped so the row
								// waits a full TTL instead of spending a settings call every tick.
								const answered = settings == null ? null : encodeJsonSync(settings)
								const keepsDenial =
									cloudflareDatasetUnavailable(row.settingsJson) &&
									settings?.enabled !== true &&
									!cloudflareDatasetUnavailable(answered)
								const settingsJson = keepsDenial ? row.settingsJson : answered
								const quantilesAvailable = quantilesFromAvailableFields(
									settings,
									dataset.availableFieldsNeedle,
								)
								const disabled = cloudflareDatasetUnavailable(settingsJson)
								const recovered =
									!disabled &&
									settings?.enabled === true &&
									cloudflareDatasetUnavailable(row.settingsJson)
								const set: StateRowSet = {
									settingsJson,
									settingsFetchedAt: now,
									quantilesAvailable,
									...(disabled
										? { enabled: false, lastError: null, lastErrorAt: null }
										: recovered
											? { enabled: true }
											: undefined),
									updatedAt: now,
								}
								const key = `${settingsJson}|${quantilesAvailable}|${disabled ? "false" : recovered ? "true" : ""}`
								const group = updates.get(key)
								if (group) group.ids.push(row.id)
								else updates.set(key, { ids: [row.id], set })
							}
							yield* Effect.forEach(
								updates.values(),
								(group) => updateRows(group.ids, group.set),
								{
									discard: true,
								},
							)
							return { ...state, wrote: state.wrote || updates.size > 0 }
						}),
		)
		return outcome.wrote
	})

	/**
	 * Upsert the org's Hyperdrive configs by `(orgId, configId)` and soft-delete rows whose
	 * config disappeared upstream — mirrors the PlanetScale inventory reconcile so identity
	 * is kept if a config re-appears.
	 */
	const reconcileHyperdriveConfigs = Effect.fn("CloudflareAnalyticsService.reconcileHyperdriveConfigs")(
		function* (
			orgId: OrgId,
			accountId: string,
			configs: ReadonlyArray<CloudflareHyperdriveConfig>,
			now: number,
			configsTruncated: boolean,
		) {
			yield* Effect.annotateCurrentSpan({
				orgId,
				"maple.cloudflare.account_id": accountId,
				"maple.cloudflare.hyperdrive_config_count": configs.length,
			})
			const dedupedConfigs = Array.from(
				new Map(Arr.map(configs, (config) => [config.id, config])).values(),
			)
			const upstreamIds = Arr.map(dedupedConfigs, (config) => config.id)

			yield* dbExecute((db) =>
				db.transaction(
					Effect.gen(function* () {
						yield* Effect.forEach(
							Arr.chunksOf(dedupedConfigs, 250),
							(chunk) =>
								db.run(
									PG.insertInto(CloudflareHyperdriveConfigs)
										.values(
											Arr.map(chunk, (config) => ({
												id: randomUUID(),
												orgId,
												accountId,
												configId: config.id,
												name: config.name,
												originHost: config.origin.host,
												originPort: config.origin.port,
												originScheme: config.origin.scheme,
												originDatabase: config.origin.database,
												originUser: config.origin.user,
												deletedAt: null,
												createdAt: now,
												updatedAt: now,
											})),
										)
										.onConflictDoUpdate({
											target: ["orgId", "configId"],
											set: (_, excluded) => ({
												accountId: excluded.accountId,
												name: excluded.name,
												originHost: excluded.originHost,
												originPort: excluded.originPort,
												originScheme: excluded.originScheme,
												originDatabase: excluded.originDatabase,
												originUser: excluded.originUser,
												deletedAt: null,
												updatedAt: excluded.updatedAt,
											}),
										}),
								),
							{ discard: true },
						)

						// Soft-delete only THIS account's vanished configs — a sibling account's inventory
						// is invisible to this listing and must not be reaped by it. Pre-multi-account rows
						// (null accountId) are adopted by whichever account's reconcile still sees them.
						// Never off a truncated listing: a config past the cap was unseen, not removed.
						if (!configsTruncated) {
							yield* db.run(
								PG.update(CloudflareHyperdriveConfigs)
									.set({ deletedAt: now, updatedAt: now })
									.where(($) => [
										$.orgId.eq(orgId),
										$.deletedAt.isNull(),
										PG.or($.accountId.isNull(), $.accountId.eq(accountId)),
										upstreamIds.length > 0
											? PG.notInList($.configId, upstreamIds)
											: undefined,
									]),
							)
						}
					}),
				),
			)
		},
	)

	return { reconcileZones, refreshSettings, reconcileHyperdriveConfigs }
}
