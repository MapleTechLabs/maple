import { cloudflareDatasetUnavailable } from "@maple/domain/cloudflare-analytics"
import {
	type OrgId,
	CloudflareAnalyticsWorkersStatus,
	CloudflareAnalyticsZoneStatus,
	CloudflareConnectedAccountStatus,
	CloudflareFeatureSwitches,
	type CloudflareFeatureSettingsRequest,
	CloudflareIntegrationStatus,
	CloudflareServiceUsage,
	CloudflareUsageBucket,
	CloudflareUsageResponse,
	IntegrationsNotConnectedError,
	IntegrationsPersistenceError,
	IntegrationsValidationError,
} from "@maple/domain/http"
import * as CH from "@maple/query-engine/ch"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	CloudflareAnalyticsState,
	CloudflareFeatureSettings,
	CloudflareHyperdriveConfigs,
	CloudflareZoneSettings,
} from "@maple/db/tables"
import { Array as Arr, Clock, Effect, Option, String as Str, Record as Rec } from "effect"
import type { UserId } from "@maple/primitives"
import type { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import type { CloudflareOAuthService } from "@maple/backend/services/auth/CloudflareOAuthService"
import type { OrgClickHouseSettingsService } from "@maple/backend/services/org/OrgClickHouseSettingsService"
import { HTTP_DATASET, WORKERS_DATASET } from "./queries"
import { ALL_CLOUDFLARE_FEATURES, disabledDatasets } from "./features"
import * as Integrations from "@maple/query-engine-integrations"
import { parseWarehouseDateTime } from "@maple/query-engine"
import { systemTenant } from "@maple/backend/services/auth/system-tenant"
import { type CloudflareAnalyticsStateRow, DATASET_BY_ID } from "./datasets"
import {
	SAFETY_LAG_MS,
	BACKFILL_MS,
	floorToBucket,
	type ZoneWatchSettings,
	WATCH_ALL_ZONES,
	isZoneWatched,
} from "./poll-plan"
import {
	type AnalyticsDbExecute,
	type AnalyticsState,
	SYSTEM_USER_ID,
	decodeUserIdSync,
	featureSwitchesOf,
	hasAnalyticsScopes,
} from "./analytics-state"

/** Integrations-page usage window: last 24h in hourly buckets. */
const USAGE_WINDOW_MS = 24 * 60 * 60_000
const USAGE_BUCKET_SECONDS = 3600
const WORKER_SERVICE_PREFIX = "cloudflare-worker/"
const QUEUE_SERVICE_PREFIX = "cloudflare-queue/"
const ZONE_SERVICE_PREFIX = "cloudflare/"

/** Epoch ms → warehouse DateTime64 literal (`YYYY-MM-DD HH:MM:SS.mmm`, UTC). */
const toWarehouseDateTime64 = (ms: number) => {
	const d = new Date(ms)
	const pad = (n: number, w = 2) => Str.padStart(w, "0")(n.toString())
	return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}`
}

export interface ZoneSettingsUpdate {
	readonly accountId: string
	readonly watchNewZones: boolean
	readonly zones: ReadonlyArray<{ readonly zoneId: string; readonly watched: boolean }>
}

interface CloudflareAnalyticsZoneStatusFields {
	readonly id: string
	readonly name: string
	readonly enabled: boolean
	readonly watched: boolean
	readonly lastSyncedAt: number | null
	readonly lastError: string | null
	readonly watermarkAt: number | null
	readonly backfillAt: number | null
}

interface CloudflareAnalyticsWorkersStatusFields {
	readonly enabled: boolean
	readonly lastSyncedAt: number | null
	readonly lastError: string | null
	readonly watermarkAt: number | null
	readonly backfillAt: number | null
}

/** One connected account's collection state. */
interface CloudflareAnalyticsAccountStatus {
	readonly accountId: string
	readonly zones: ReadonlyArray<CloudflareAnalyticsZoneStatusFields>
	readonly workers: CloudflareAnalyticsWorkersStatusFields | null
	readonly watchNewZones: boolean
}

export interface CloudflareAnalyticsStatus {
	/** Per-account breakdown, ordered by accountId for stability. */
	readonly accounts: ReadonlyArray<CloudflareAnalyticsAccountStatus>

	/** All accounts' zones merged — the pre-multi-account org-wide view. */
	readonly zones: ReadonlyArray<CloudflareAnalyticsZoneStatusFields>

	/** Merged workers state across accounts (first account's when several exist). */
	readonly workers: CloudflareAnalyticsWorkersStatusFields | null
}

export const makeStatusAndSettings = (
	dbExecute: AnalyticsDbExecute,
	{ loadStateRows, loadZoneSettings, loadFeatures, updateRows }: AnalyticsState,
	oauth: CloudflareOAuthService["Service"],
	warehouse: WarehouseQueryService["Service"],
	orgClickHouse: OrgClickHouseSettingsService["Service"],
) => {
	const listHyperdriveConfigsForOrg = Effect.fn("CloudflareAnalyticsService.listHyperdriveConfigs")(
		function* (orgId: OrgId) {
			yield* Effect.annotateCurrentSpan("orgId", orgId)
			return yield* dbExecute((db) =>
				db.run(
					PG.from(CloudflareHyperdriveConfigs)
						.select()
						.where(($) => [$.orgId.eq(orgId), $.deletedAt.isNull()]),
				),
			)
		},
	)

	const getStatus = Effect.fn("CloudflareAnalyticsService.getStatus")(function* (orgId: OrgId) {
		const rows = yield* loadStateRows(orgId)
		const zoneSettings = yield* loadZoneSettings(orgId)
		const features = yield* loadFeatures(orgId)
		const disabled = disabledDatasets(features)
		const settingsOf = (accountId: string) => zoneSettings.get(accountId) ?? WATCH_ALL_ZONES
		// A switched-off feature reads as not collecting, so its rows never look stalled.
		const toZone = (row: CloudflareAnalyticsStateRow): CloudflareAnalyticsZoneStatusFields => ({
			id: row.zoneId,
			name: row.zoneName ?? row.zoneId,
			enabled: row.enabled && !disabled.has(row.dataset),
			watched: isZoneWatched(settingsOf(row.accountId), row.zoneId),
			lastSyncedAt: row.lastSuccessAt,
			lastError: row.lastError,
			watermarkAt: row.watermarkAt,
			backfillAt: row.backfillAt,
		})
		const toWorkers = (row: CloudflareAnalyticsStateRow): CloudflareAnalyticsWorkersStatusFields => ({
			enabled: row.enabled && !disabled.has(row.dataset),
			lastSyncedAt: row.lastSuccessAt,
			lastError: row.lastError,
			watermarkAt: row.watermarkAt,
			backfillAt: row.backfillAt,
		})
		const accountIds = [...new Set(Arr.map(rows, (row) => row.accountId))].sort()
		const accounts = Arr.map(accountIds, (accountId): CloudflareAnalyticsAccountStatus => {
			const accountRows = Arr.filter(rows, (row) => row.accountId === accountId)
			const workersRow = Option.getOrUndefined(
				Arr.findFirst(accountRows, (row) => row.dataset === WORKERS_DATASET),
			)
			return {
				accountId,
				zones: Arr.map(
					Arr.filter(accountRows, (row) => row.dataset === HTTP_DATASET),
					toZone,
				).sort((a, b) => Str.localeCompare(b.name)(a.name)),
				workers: workersRow ? toWorkers(workersRow) : null,
				watchNewZones: settingsOf(accountId).watchNewZones,
			}
		})
		// Merged legacy view: all accounts' zones (zone ids are globally unique), and the
		// first workers row — matching the single-account shape existing consumers render.
		const workersRow = Option.getOrUndefined(
			Arr.findFirst(rows, (row) => row.dataset === WORKERS_DATASET),
		)
		return {
			accounts,
			zones: Arr.map(
				Arr.filter(rows, (row) => row.dataset === HTTP_DATASET),
				toZone,
			).sort((a, b) => Str.localeCompare(b.name)(a.name)),
			workers: workersRow ? toWorkers(workersRow) : null,
		} satisfies CloudflareAnalyticsStatus
	})

	/**
	 * Warehouse-derived ingest usage for the integrations page: hourly request volume,
	 * datapoint counts, and the most recent metric timestamp per zone/Worker service.
	 * Proves end-to-end delivery (data is queryable) rather than poller bookkeeping.
	 */
	const getUsage = Effect.fn("CloudflareAnalyticsService.getUsage")(function* (orgId: OrgId) {
		const now = yield* Clock.currentTimeMillis
		const windowStart = now - USAGE_WINDOW_MS

		const connection = yield* oauth.getStatus(orgId)
		if (!connection.connected) {
			return new CloudflareUsageResponse({
				windowStart,
				windowEnd: now,
				bucketSeconds: USAGE_BUCKET_SECONDS,
				totalRequests: 0,
				previousTotalRequests: 0,
				firewallBlockedEvents: 0,
				services: [],
			})
		}

		const compiled = CH.compile(Integrations.cloudflareUsageQuery(), {
			orgId,
			bucketSeconds: USAGE_BUCKET_SECONDS,
			startTime: toWarehouseDateTime64(windowStart),
			endTime: toWarehouseDateTime64(now),
		})
		// Metrics flow through the ingest gateway, which routes each org to the SAME
		// warehouse the gateway wrote to: a BYO-CH org's own ClickHouse when it is
		// write-ready, otherwise managed Tinybird (the gateway's fallback). Mirror
		// that decision here — pin to the ingest (Tinybird) config exactly when the
		// org is NOT write-ready. Reading the org's CH unconditionally would return
		// empty for drifted/not-ready BYO-CH orgs whose metrics landed in Tinybird.
		const clickHouseReady = yield* orgClickHouse.isWarehouseWriteReady(orgId).pipe(
			Effect.mapError(
				(error) =>
					new IntegrationsPersistenceError({
						message: `Failed to resolve warehouse readiness: ${error.message}`,
					}),
			),
		)
		// Companion scalar stats (previous-24h total + firewall blocked count) share the
		// readiness decision and run concurrently with the bucketed usage query.
		const compiledStats = CH.compile(Integrations.cloudflareUsageStatsQuery(), {
			orgId,
			prevStartTime: toWarehouseDateTime64(windowStart - USAGE_WINDOW_MS),
			currentStartTime: toWarehouseDateTime64(windowStart),
			endTime: toWarehouseDateTime64(now),
		})
		const routeOptions = clickHouseReady ? {} : { route: "ingest" as const }
		const [rows, statsRows] = yield* Effect.all(
			[
				warehouse.compiledQuery(systemTenant(orgId, SYSTEM_USER_ID), compiled, {
					profile: "aggregation",
					context: "cloudflareUsage",
					...routeOptions,
				}),
				warehouse.compiledQuery(systemTenant(orgId, SYSTEM_USER_ID), compiledStats, {
					profile: "aggregation",
					context: "cloudflareUsageStats",
					...routeOptions,
				}),
			],
			{ concurrency: 2 },
		).pipe(
			Effect.mapError(
				(error) =>
					new IntegrationsPersistenceError({
						message: `Failed to load Cloudflare usage: ${error.message}`,
					}),
			),
		)
		// Single-row aggregate; absent when the org has no matching rows at all.
		const stats = statsRows[0]
		const previousTotalRequests = Math.round(stats?.previousRequests ?? 0)
		const firewallBlockedEvents = Math.round(stats?.firewallBlockedEvents ?? 0)

		interface ServiceAgg {
			buckets: Array<CloudflareUsageBucket>
			totalRequests: number
			totalDatapoints: number
			lastDataAt: number | null
		}
		const byService = new Map<string, ServiceAgg>()
		for (const row of rows) {
			const agg = byService.get(row.serviceName) ?? {
				buckets: [],
				totalRequests: 0,
				totalDatapoints: 0,
				lastDataAt: null,
			}
			// `requests`/`datapoints` are already decoded to numbers by the query's
			// derived row schema (`CHNumber` coerces ClickHouse's string-quoted 64-bit
			// ints). Round requests since counts are integers.
			const requests = Math.round(row.requests)
			const datapoints = row.datapoints
			agg.buckets.push(
				new CloudflareUsageBucket({
					bucketStart: parseWarehouseDateTime(row.bucket),
					requests,
					datapoints,
				}),
			)
			agg.totalRequests += requests
			agg.totalDatapoints += datapoints
			const lastMs = parseWarehouseDateTime(row.lastTimeUnix)
			if (Number.isFinite(lastMs)) {
				agg.lastDataAt = agg.lastDataAt == null ? lastMs : Math.max(agg.lastDataAt, lastMs)
			}
			byService.set(row.serviceName, agg)
		}

		const SERVICE_KINDS: ReadonlyArray<readonly ["worker" | "queue" | "zone", string]> = [
			["worker", WORKER_SERVICE_PREFIX],
			["queue", QUEUE_SERVICE_PREFIX],
			["zone", ZONE_SERVICE_PREFIX],
		]
		const KIND_ORDER: Record<"zone" | "worker" | "queue", number> = {
			zone: 0,
			worker: 1,
			queue: 2,
		} satisfies Record<"zone" | "worker" | "queue", number>
		const services = Arr.map([...byService.entries()], ([serviceName, agg]) => {
			const match = Option.getOrUndefined(
				Arr.findFirst(SERVICE_KINDS, ([, prefix]) => Str.startsWith(prefix)(serviceName)),
			)
			return new CloudflareServiceUsage({
				serviceName,
				kind: match?.[0] ?? ("zone" as const),
				displayName: match ? Str.slice(match[1].length)(serviceName) : serviceName,
				totalRequests: agg.totalRequests,
				totalDatapoints: agg.totalDatapoints,
				lastDataAt: agg.lastDataAt,
				buckets: agg.buckets,
			})
		}).sort((a, b) =>
			a.kind === b.kind
				? Str.localeCompare(b.displayName)(a.displayName)
				: KIND_ORDER[a.kind] - KIND_ORDER[b.kind],
		)

		return new CloudflareUsageResponse({
			windowStart,
			windowEnd: now,
			bucketSeconds: USAGE_BUCKET_SECONDS,
			totalRequests: Arr.reduce(services, 0, (sum, s) => sum + s.totalRequests),
			previousTotalRequests,
			firewallBlockedEvents,
			services,
		})
	})

	/** The full HTTP-facing integration status (connections + analytics collection state). */
	const getIntegrationStatus = Effect.fn("CloudflareAnalyticsService.getIntegrationStatus")(function* (
		orgId: OrgId,
	) {
		const connection = yield* oauth.getStatus(orgId)
		if (!connection.connected) {
			return new CloudflareIntegrationStatus({
				connected: false,
				accountId: null,
				accountName: null,
				connectedByUserId: null,
				scope: null,
				analyticsCapable: false,
				connectedAt: null,
				accounts: [],
				zones: [],
				workers: null,
				features: ALL_CLOUDFLARE_FEATURES,
			})
		}
		const analytics = yield* getStatus(orgId)
		const features = yield* loadFeatures(orgId)
		const analyticsByAccount = new Map(
			Arr.map(analytics.accounts, (account) => [account.accountId, account]),
		)
		const accounts = Arr.map(connection.accounts, (account) => {
			const accountAnalytics = analyticsByAccount.get(account.accountId)
			return new CloudflareConnectedAccountStatus({
				accountId: account.accountId,
				accountName: account.accountName,
				connectedByUserId: decodeUserIdSync(account.connectedByUserId),
				scope: account.scope,
				analyticsCapable: hasAnalyticsScopes(account.scope),
				revoked: account.revoked,
				zones: Arr.map(
					accountAnalytics?.zones ?? [],
					(zone) => new CloudflareAnalyticsZoneStatus(zone),
				),
				workers: accountAnalytics?.workers
					? new CloudflareAnalyticsWorkersStatus(accountAnalytics.workers)
					: null,
				watchNewZones: accountAnalytics?.watchNewZones ?? WATCH_ALL_ZONES.watchNewZones,
			})
		})
		// Legacy top-level view: first (oldest) connection's identity + every CONNECTED
		// account's zones. State rows of since-disconnected accounts stay in Postgres
		// (they resume the watermark on reconnect) but must not render as live zones.
		const primary = Arr.headNonEmpty(connection.accounts)
		const mergedZones = Arr.flatMap(accounts, (account) => account.zones).sort((a, b) =>
			Str.localeCompare(b.name)(a.name),
		)
		const mergedWorkers =
			Option.getOrUndefined(Arr.findFirst(accounts, (account) => account.workers != null))?.workers ??
			null
		return new CloudflareIntegrationStatus({
			connected: true,
			accountId: primary.accountId,
			accountName: primary.accountName,
			connectedByUserId: decodeUserIdSync(primary.connectedByUserId),
			scope: primary.scope,
			analyticsCapable: Arr.some(accounts, (account) => account.analyticsCapable && !account.revoked),
			connectedAt: connection.connectedAt,
			accounts,
			zones: mergedZones,
			workers: mergedWorkers,
			features,
		})
	})

	/**
	 * Store one account's zone choice and pause or resume the zones whose choice changed. Drift
	 * from a failed write or a racing tick is repaired by the next discovery pass.
	 */
	const setZoneSettings = Effect.fn("CloudflareAnalyticsService.setZoneSettings")(function* (
		orgId: OrgId,
		userId: UserId,
		update: ZoneSettingsUpdate,
	) {
		yield* Effect.annotateCurrentSpan({ orgId, "maple.cloudflare.account_id": update.accountId })
		const accountRows = yield* loadStateRows(orgId, update.accountId)
		if (accountRows.length === 0) {
			return yield* new IntegrationsValidationError({
				message: `Cloudflare account ${update.accountId} is not connected`,
			})
		}
		const zoneRows = Arr.filter(accountRows, (row) => DATASET_BY_ID.get(row.dataset)?.scope === "zone")
		const known = new Set(Arr.map(zoneRows, (row) => row.zoneId))
		const unknown = Option.getOrUndefined(Arr.findFirst(update.zones, (zone) => !known.has(zone.zoneId)))
		if (unknown !== undefined) {
			return yield* new IntegrationsValidationError({
				message: `Zone ${unknown.zoneId} is not on Cloudflare account ${update.accountId}`,
			})
		}
		const previous =
			(yield* loadZoneSettings(orgId, update.accountId)).get(update.accountId) ?? WATCH_ALL_ZONES
		const next: ZoneWatchSettings = {
			watchNewZones: update.watchNewZones,
			zoneOverrides: Rec.fromEntries(Arr.map(update.zones, (zone) => [zone.zoneId, zone.watched])),
		}
		const now = yield* Clock.currentTimeMillis
		yield* dbExecute((db) =>
			db.run(
				PG.insertInto(CloudflareZoneSettings)
					.values({
						orgId,
						accountId: update.accountId,
						watchNewZones: next.watchNewZones,
						zoneOverrides: next.zoneOverrides,
						createdAt: now,
						updatedAt: now,
						updatedBy: userId,
					})
					.onConflictDoUpdate({
						target: ["orgId", "accountId"],
						set: () => ({
							watchNewZones: next.watchNewZones,
							zoneOverrides: next.zoneOverrides,
							updatedAt: now,
							updatedBy: userId,
						}),
					}),
			),
		)
		const changed = Arr.filter(
			zoneRows,
			(row) => isZoneWatched(previous, row.zoneId) !== isZoneWatched(next, row.zoneId),
		)
		const paused = Arr.filter(changed, (row) => !isZoneWatched(next, row.zoneId))
		const resumed = Arr.filter(changed, (row) => isZoneWatched(next, row.zoneId))
		yield* updateRows(
			Arr.map(paused, (row) => row.id),
			{ enabled: false, updatedAt: now },
		)
		yield* updateRows(
			Arr.map(
				Arr.filter(resumed, (row) => !cloudflareDatasetUnavailable(row.settingsJson)),
				(row) => row.id,
			),
			{ enabled: true, updatedAt: now },
		)
		// A resumed zone may have left Cloudflare while paused; rediscover before polling it.
		if (resumed.length > 0) {
			yield* updateRows(
				Arr.map(
					Arr.filter(accountRows, (row) => row.dataset === WORKERS_DATASET && row.zoneId === ""),
					(row) => row.id,
				),
				{ discoveredAt: null, updatedAt: now },
			)
		}
		yield* Effect.annotateCurrentSpan({
			"maple.cloudflare.rows_paused": paused.length,
			"maple.cloudflare.rows_resumed": resumed.length,
		})
	})

	const setFeatures = Effect.fn("CloudflareAnalyticsService.setFeatures")(function* (
		orgId: OrgId,
		userId: UserId,
		update: CloudflareFeatureSettingsRequest,
	) {
		yield* Effect.annotateCurrentSpan({ orgId })
		if (!(yield* oauth.getStatus(orgId)).connected) {
			return yield* new IntegrationsNotConnectedError({ message: "Cloudflare is not connected" })
		}
		// Only the switches sent: a concurrent save of another one keeps its value.
		const set = {
			...Option.match(Option.fromUndefinedOr(update.httpTrafficEnabled), {
				onNone: () => undefined,
				onSome: (httpTrafficEnabled) => ({
					httpTrafficEnabled,
				}),
			}),
			...Option.match(Option.fromUndefinedOr(update.firewallEnabled), {
				onNone: () => undefined,
				onSome: (firewallEnabled) => ({ firewallEnabled }),
			}),
			...Option.match(Option.fromUndefinedOr(update.dnsEnabled), {
				onNone: () => undefined,
				onSome: (dnsEnabled) => ({ dnsEnabled }),
			}),
			...Option.match(Option.fromUndefinedOr(update.workersEnabled), {
				onNone: () => undefined,
				onSome: (workersEnabled) => ({ workersEnabled }),
			}),
			...Option.match(Option.fromUndefinedOr(update.queuesEnabled), {
				onNone: () => undefined,
				onSome: (queuesEnabled) => ({ queuesEnabled }),
			}),
			...Option.match(Option.fromUndefinedOr(update.durableObjectsEnabled), {
				onNone: () => undefined,
				onSome: (durableObjectsEnabled) => ({
					durableObjectsEnabled,
				}),
			}),
		}
		const current = yield* loadFeatures(orgId)
		if (Rec.isEmptyRecord<string, unknown>(set)) return current
		const now = yield* Clock.currentTimeMillis
		// A feature turned back on starts from now: neither its head nor its backfill reads the off window.
		const horizon = floorToBucket(now - SAFETY_LAG_MS)
		const backfillDone = floorToBucket(now - SAFETY_LAG_MS - BACKFILL_MS)
		const { next, resumed } = yield* dbExecute((db) =>
			db.transaction(
				Effect.gen(function* () {
					const rows = yield* db.run(
						PG.insertInto(CloudflareFeatureSettings)
							.values({
								orgId,
								...ALL_CLOUDFLARE_FEATURES,
								...set,
								createdAt: now,
								updatedAt: now,
								updatedBy: userId,
							})
							.onConflictDoUpdate({
								target: ["orgId"],
								set: () => ({ ...set, updatedAt: now, updatedBy: userId }),
							})
							.returning(),
					)
					const stored = rows[0]
					const next =
						stored === undefined
							? new CloudflareFeatureSwitches({ ...current, ...set })
							: featureSwitchesOf(stored)
					const stillOff = disabledDatasets(next)
					const resumed = Arr.filter(
						[...disabledDatasets(current)],
						(dataset) => !stillOff.has(dataset),
					)
					const [firstResumed, ...restResumed] = resumed
					if (firstResumed === undefined) return { next, resumed }
					yield* db.run(
						PG.update(CloudflareAnalyticsState)
							.set({ watermarkAt: horizon, updatedAt: now })
							.where(($) => [
								$.orgId.eq(orgId),
								$.dataset.in_(firstResumed, ...restResumed),
								PG.or($.watermarkAt.isNull(), $.watermarkAt.lt(horizon)),
							]),
					)
					yield* db.run(
						PG.update(CloudflareAnalyticsState)
							.set({ backfillAt: backfillDone, updatedAt: now })
							.where(($) => [
								$.orgId.eq(orgId),
								$.dataset.in_(firstResumed, ...restResumed),
								$.backfillAt.isNull(),
							]),
					)
					return { next, resumed }
				}),
			),
		)
		yield* Effect.annotateCurrentSpan("maple.cloudflare.resumed_datasets", resumed.length)
		return next
	})

	const findHttpZone = Effect.fn("CloudflareAnalyticsService.findHttpZone")(function* (
		orgId: OrgId,
		zoneName: string,
	) {
		yield* Effect.annotateCurrentSpan("orgId", orgId)
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(CloudflareAnalyticsState)
					.select("zoneId", "accountId")
					.where(($) => [
						$.orgId.eq(orgId),
						$.dataset.eq(HTTP_DATASET),
						$.zoneName.eq(zoneName),
						// A zone that moved between accounts (or belongs to one the grant no
						// longer covers) leaves a disabled row behind; it names the wrong account.
						$.enabled.eq(true),
						// "" is a pre-multi-account orphan and names no account.
						$.accountId.neq(""),
					])
					.orderBy(($) => [[$.updatedAt, "desc"]])
					.limit(1),
			),
		)
		return rows[0] ?? null
	})

	return {
		getStatus,
		getIntegrationStatus,
		getUsage,
		listHyperdriveConfigs: listHyperdriveConfigsForOrg,
		setZoneSettings,
		setFeatures,
		findHttpZone,
	}
}
