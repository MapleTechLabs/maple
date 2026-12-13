// BOUNDARY-FILE: This module owns unparsed external values and narrows them before domain use.
/**
 * Cloudflare edge-analytics collector.
 *
 * Polls the Cloudflare GraphQL Analytics API for every org with a connected Cloudflare account
 * and writes the results into the regular OTel metrics pipeline (`metrics_sum`/`metrics_gauge`
 * Tinybird datasources), so the metric explorer, dashboard builder, and alerting all work on
 * edge data with zero new query paths.
 *
 * Collected datasets are described by the {@link DATASETS} registry — one generic poll pipeline
 * drives them all:
 * - `http_requests` (zone-scoped `httpRequestsAdaptiveGroups`): request counts by cache status ×
 *   response-status class, bytes, visits, and zone-level TTFB / origin-duration percentiles per
 *   5-min bucket.
 * - `workers_invocations` (account-scoped `workersInvocationsAdaptive`): Worker requests/errors
 *   and CPU-time/duration percentiles per script.
 *
 * State lives in `cloudflare_analytics_state` (one row per org × account × dataset × zone —
 * orgs connect multiple Cloudflare accounts, each polled as its own unit with its own lease,
 * call budget and discovery): watermark of the last fully-ingested bucket, cached dataset
 * `settings` (Cloudflare's per-plan limits), a lease column as the tick-overlap guard, and
 * last success/error for the integration UI. The
 * poll loop is resumable by construction — a budget-exhausted backfill simply continues from
 * its watermark on the next tick. Metrics delivery is at-least-once: a window is only ever
 * ingested before its watermark advances and windows never overlap, so steady state writes each
 * row once — but a crash between the gateway accepting a batch and the frontier write landing
 * replays that window next tick (the warehouse has no dedupe key to absorb it).
 */
import { cloudflareDatasetUnavailable } from "@maple/domain/cloudflare-analytics"
import { randomUUID } from "node:crypto"
import {
	type CloudflareFeatureSwitches,
	type CloudflareIntegrationStatus,
	type CloudflareUsageResponse,
	type IntegrationsValidationError,
	type CloudflareFeatureSettingsRequest,
	IntegrationsNotConnectedError,
	IntegrationsPersistenceError,
	IntegrationsRevokedError,
	OrgId,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { leaseClaimable, leaseStillOurs } from "./lease"
import {
	CloudflareAnalyticsState,
	CloudflareHyperdriveConfigs,
	OAuthConnections,
	type CloudflareAnalyticsStateRow as StoredStateRow,
	type CloudflareHyperdriveConfigRow,
} from "@maple/db/tables"
import {
	Number as Num,
	Array as Arr,
	Clock,
	Context,
	Effect,
	Layer,
	Option,
	Predicate,
	Ref,
	Result,
	Schema,
	String as Str,
} from "effect"
import {
	graphqlQuery,
	listHyperdriveConfigs as listAccountHyperdriveConfigs,
	listWorkerScripts,
	listZones,
	type CloudflareHyperdriveConfig,
	type CloudflareZone,
} from "@maple/backend/services/integrations/CloudflareApi"
import type { SourceId, UserId } from "@maple/primitives"
import { pollStatus } from "./integration-inventory"
import type { SourceResourceCount } from "@maple/domain/source-health"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { makeDbExecute, makePersistenceErrorMapper } from "@maple/backend/platform/db-execute"
import { Env } from "@maple/backend/platform/Env"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { CloudflareOAuthService } from "@maple/backend/services/auth/CloudflareOAuthService"
import { OrgClickHouseSettingsService } from "@maple/backend/services/org/OrgClickHouseSettingsService"
import { OrgIngestKeysService } from "@maple/backend/services/org/OrgIngestKeysService"
import { makeIngestSender } from "@maple/backend/services/ingest/ingest-sender"
import {
	isSourcePaused,
	type PollOutcome as SourcePollOutcome,
	reportPoll,
	stampedSourceId,
} from "@maple/backend/services/integrations/integration-sources"
import {
	decodeSettingsResponse,
	MAX_ZONES_PER_QUERY,
	settingsQuery,
	WORKERS_DATASET,
	type DatasetSettingsContract,
} from "./cloudflare-analytics/queries"
import { anyFeatureOn, disabledDatasets } from "./cloudflare-analytics/features"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import { pollFleet } from "./poll-fleet"
import type { MapleDbError } from "@maple/db/client"
import {
	type CloudflareAnalyticsStateRow,
	DATASET_BY_ID,
	ZONE_DATASETS,
	ACCOUNT_DATASETS,
} from "./cloudflare-analytics/datasets"
import {
	SAFETY_LAG_MS,
	floorToBucket,
	planAccountBudgets,
	grantCapOf,
	nextGrantCap,
	WATCH_ALL_ZONES,
	isZoneWatched,
	needsSettingsProbe,
} from "./cloudflare-analytics/poll-plan"
import {
	makeAnalyticsState,
	type StateRowSet,
	SYSTEM_USER_ID,
	hasAnalyticsScopes,
} from "./cloudflare-analytics/analytics-state"
import {
	makeStatusAndSettings,
	type CloudflareAnalyticsStatus,
	type ZoneSettingsUpdate,
} from "./cloudflare-analytics/status-and-settings"
import { makeDatasetChunk, type DatasetPollFailure } from "./cloudflare-analytics/dataset-chunk"
import { makeDatasetExecution, takeCall } from "./cloudflare-analytics/dataset-execution"

export { hasAnalyticsScopes } from "./cloudflare-analytics/analytics-state"

const LEASE_MS = Num.multiply(4, 60_000)

/**
 * How long a connection sits out after any rate-limited poll. Held as the tick lease (see
 * `releaseLease`), which stays under the `2 * LEASE_MS` corrupt-lease escape hatch.
 */
const RATE_LIMIT_BACKOFF_MS = Num.multiply(5, 60_000)

/**
 * Escalating backoff steps for ingest refusing the org's metrics (402 billing, 401/403 key
 * refused), persisted on the anchor row (`backoffUntil`) so they outlast the lease escape hatch.
 * Clears on the first accepted ingest. Rate limits never escalate: they take the lease hold.
 */
const INGEST_REFUSED_BACKOFF_STEPS_MS = [
	Num.multiply(7, 60_000),
	Num.multiply(15, 60_000),
	Num.multiply(30, 60_000),
	Num.multiply(60, 60_000),
] as const

/** Zone discovery (REST pagination) runs hourly; poll ticks in between reuse the state rows. */
const DISCOVERY_TTL_MS = Num.multiply(60, 60_000)

const MISSING_SCOPES_ERROR =
	"Cloudflare connection lacks the analytics scopes — reconnect the integration to update permissions"

/** A dataset with no good poll in this long reads stale, the same window as the inventory. */
const DATASET_STALE_MS = Num.multiply(30, 60_000)

const GRANT_REVOKED_REASON = "The Cloudflare grant was revoked. Reconnect Cloudflare."

const decodeOrgId = Schema.decodeUnknownSync(OrgId)
const encodeJsonSync = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

const toPersistenceError = makePersistenceErrorMapper(
	IntegrationsPersistenceError,
	"Cloudflare analytics database error",
)

const decodeLiveScripts = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)))

/** Cached live-script enumeration from the workers anchor row; null → unavailable → no filtering. */
const parseLiveScripts = (liveScriptsJson: string | null): ReadonlySet<string> | null =>
	liveScriptsJson == null
		? null
		: Option.match(decodeLiveScripts(liveScriptsJson), {
				onNone: () => null,
				onSome: (scripts) => new Set(scripts),
			})

/** `availableFields` naming isn't pinned by docs — match on substring, defaulting to available. */
const quantilesFromAvailableFields = (
	settings: DatasetSettingsContract | null | undefined,
	needle: string,
): boolean => {
	const fields = settings?.availableFields
	if (fields == null) return true
	return Arr.some(fields, (field) => Str.includes(needle)(Str.toLowerCase(field)))
}

/** A connection's persisted poll backoff, as stored on its workers anchor row. */
type ConnectionBackoff = Pick<StoredStateRow, "backoffUntil" | "backoffStreak" | "backoffReason">

const CLEARED_BACKOFF: ConnectionBackoff = { backoffUntil: null, backoffStreak: 0, backoffReason: null }

const isBackedOff = (backoff: ConnectionBackoff, now: number) =>
	backoff.backoffUntil !== null && backoff.backoffUntil > now

/** The next ingest_refused step: a repeat climbs the ladder (capped at its top), another reason starts over. */
const escalateIngestRefusedBackoff = (previous: ConnectionBackoff, end: number): ConnectionBackoff => {
	const steps = INGEST_REFUSED_BACKOFF_STEPS_MS
	const streak = Num.min(
		Num.increment(previous.backoffReason === "ingest_refused" ? previous.backoffStreak : 0),
		steps.length,
	)
	const step = steps[Num.decrement(streak)] ?? steps[0]
	return { backoffUntil: Num.sum(end, step), backoffStreak: streak, backoffReason: "ingest_refused" }
}

/** What one poll did to the connection's backoff. Null leaves the stored state untouched. */
const backoffAfterPoll = (
	previous: ConnectionBackoff,
	poll: {
		readonly deliveryBlocked: boolean
		readonly rateLimited: boolean
		readonly answeredCalls: number
		readonly rowsIngested: number
	},
	end: number,
): ConnectionBackoff | null => {
	if (poll.deliveryBlocked) return escalateIngestRefusedBackoff(previous, end)
	// `rate_limited` rows are no longer written but may still be stored; an answered call clears them.
	const recovered =
		previous.backoffReason === "ingest_refused"
			? poll.rowsIngested > 0
			: previous.backoffReason === "rate_limited" && poll.answeredCalls > 0
	return recovered ? CLEARED_BACKOFF : null
}

interface PollOrgSummary {
	readonly orgId: OrgId
	readonly skipped: string | null
	readonly callsMade: number
	readonly rowsIngested: number
	readonly failures: ReadonlyArray<DatasetPollFailure>
}

interface PollAllOrgsSummary {
	readonly orgs: number
	readonly rowsIngested: number
	readonly failures: number
	readonly skipped: number
	readonly perOrg: ReadonlyArray<{
		readonly orgId: OrgId
		readonly skipped: string | null
		readonly callsMade: number
		readonly rowsIngested: number
		readonly failures: number
	}>
}

export interface CloudflareAnalyticsServiceApi {
	readonly pollAllOrgs: Effect.Effect<PollAllOrgsSummary, IntegrationsPersistenceError>
	readonly pollOrg: (orgId: OrgId) => Effect.Effect<PollOrgSummary, IntegrationsPersistenceError>
	readonly getStatus: (
		orgId: OrgId,
	) => Effect.Effect<CloudflareAnalyticsStatus, IntegrationsPersistenceError>
	readonly getIntegrationStatus: (
		orgId: OrgId,
	) => Effect.Effect<CloudflareIntegrationStatus, IntegrationsPersistenceError>
	readonly getUsage: (orgId: OrgId) => Effect.Effect<CloudflareUsageResponse, IntegrationsPersistenceError>

	/** Non-deleted Hyperdrive config inventory rows, refreshed by the hourly discovery pass. */
	readonly listHyperdriveConfigs: (
		orgId: OrgId,
	) => Effect.Effect<ReadonlyArray<CloudflareHyperdriveConfigRow>, IntegrationsPersistenceError>

	/**
	 * Recovery hook for reconnect — see the implementation below for why this exists.
	 * Scoped to one account when `accountId` is given (the reconnect callback knows it).
	 */
	readonly resetOrgState: (
		orgId: OrgId,
		accountId?: string,
	) => Effect.Effect<void, IntegrationsPersistenceError>

	/** Replace one account's zone selection; paused zones stop polling on the next tick. */
	readonly setZoneSettings: (
		orgId: OrgId,
		userId: UserId,
		update: ZoneSettingsUpdate,
	) => Effect.Effect<void, IntegrationsValidationError | IntegrationsPersistenceError>

	/** Turn features on or off; a switched-off feature is skipped from the next poll on. */
	readonly setFeatures: (
		orgId: OrgId,
		userId: UserId,
		update: CloudflareFeatureSettingsRequest,
	) => Effect.Effect<
		CloudflareFeatureSwitches,
		IntegrationsNotConnectedError | IntegrationsPersistenceError
	>
	/** The enabled HTTP-dataset zone row by name, naming the account that owns it; null when unknown. */
	readonly findHttpZone: (
		orgId: OrgId,
		zoneName: string,
	) => Effect.Effect<
		{ readonly zoneId: string; readonly accountId: string } | null,
		IntegrationsPersistenceError
	>
}

export class CloudflareAnalyticsService extends Context.Service<
	CloudflareAnalyticsService,
	CloudflareAnalyticsServiceApi
>()("@maple/backend/services/CloudflareAnalyticsService", {
	make: Effect.gen(function* () {
		const database = yield* Database
		const env = yield* Env
		const warehouse = yield* WarehouseQueryService
		const oauth = yield* CloudflareOAuthService
		const ingestKeys = yield* OrgIngestKeysService
		const orgClickHouse = yield* OrgClickHouseSettingsService

		const apiBaseUrl = env.MAPLE_CLOUDFLARE_API_BASE_URL

		/** The ingest gateway's OTLP metrics endpoint — poller metrics flow through it like all telemetry. */
		const ingest = yield* makeIngestSender

		const dbExecute = makeDbExecute(database, "CloudflareAnalyticsService", toPersistenceError)

		const state = makeAnalyticsState(dbExecute)
		const { loadStateRows, loadZoneSettings, loadFeatures, updateRows, recordConnectionError } = state
		const statusAndSettings = makeStatusAndSettings(dbExecute, state, oauth, warehouse, orgClickHouse)
		const pollDatasetChunk = makeDatasetChunk(apiBaseUrl, ingest, state)
		const executeDatasets = makeDatasetExecution(pollDatasetChunk, state)

		/**
		 * Ensure one state row per account-scoped dataset exists (zoneId = ""). The workers row
		 * stays the org's lease anchor and gives scope errors somewhere to land even before zone
		 * discovery has ever succeeded; sibling account datasets ride along here.
		 */
		const ensureAccountRows = (orgId: OrgId, accountId: string, now: number) =>
			dbExecute((db) =>
				db.run(
					PG.insertInto(CloudflareAnalyticsState)
						.values(
							Arr.map(ACCOUNT_DATASETS, (dataset) => ({
								id: randomUUID(),
								orgId,
								accountId,
								dataset: dataset.id,
								zoneId: "",
								createdAt: now,
								updatedAt: now,
							})),
						)
						.onConflictDoNothing(),
				),
			)

		/** Persist the org's adaptive call cap on every one of its workers anchor rows. */
		const storeGrantCap = (orgId: OrgId, cap: number) =>
			dbExecute((db) =>
				db.run(
					PG.update(CloudflareAnalyticsState)
						.set({ grantCallCap: cap })
						.where(($) => [$.orgId.eq(orgId), $.dataset.eq(WORKERS_DATASET), $.zoneId.eq("")]),
				),
			)

		/**
		 * Claim the connection's tick lease via its workers anchor row. Returns the claimed anchor
		 * (it carries the zone-discovery timestamp) or null: no anchor yet, another tick owns it,
		 * or a backoff written after this tick planned is still running.
		 */
		const claimLease = (orgId: OrgId, accountId: string, now: number) =>
			dbExecute((db): Effect.Effect<ReadonlyArray<CloudflareAnalyticsStateRow>, MapleDbError> =>
				db.run(
					PG.update(CloudflareAnalyticsState)
						.set({ leaseUntil: Num.sum(now, LEASE_MS), updatedAt: now })
						.where(($) => [
							$.orgId.eq(orgId),
							$.accountId.eq(accountId),
							$.dataset.eq(WORKERS_DATASET),
							$.zoneId.eq(""),
							// A live lease never exceeds now + LEASE_MS; one past 2x is corrupt and reclaimed.
							leaseClaimable($.leaseUntil, now, Num.multiply(2, LEASE_MS)),
							PG.or($.backoffUntil.isNull(), $.backoffUntil.lte(now)),
						])
						.returning(),
				),
			).pipe(Effect.map((rows) => rows[0] ?? null))

		/**
		 * Release the tick lease. `holdUntilMs` keeps it held instead of clearing it, which is how a
		 * rate-limited org sits out the next tick(s) — `claimLease` already refuses a live lease, and
		 * a hold under `2 * LEASE_MS` stays inside its corrupt-lease escape hatch.
		 *
		 * Compare-and-set on `claimedUntil` (the value this tick's claim wrote): a tick that
		 * outlived its own lease must not clear the successor's — releasing the successor's live
		 * lease would let a third tick overlap it and replay the same windows into the gateway.
		 * `backoff` rides the same CAS, so a tick that lost its lease (or was reset) writes nothing.
		 */
		const releaseLease = (
			orgId: OrgId,
			accountId: string,
			now: number,
			claimedUntil: number | null,
			holdUntilMs?: number,
			backoff?: ConnectionBackoff,
		) =>
			dbExecute((db) =>
				db.run(
					PG.update(CloudflareAnalyticsState)
						.set({ ...backoff, leaseUntil: holdUntilMs ?? null, updatedAt: now })
						.where(($) => [
							$.orgId.eq(orgId),
							$.accountId.eq(accountId),
							$.dataset.eq(WORKERS_DATASET),
							$.zoneId.eq(""),
							leaseStillOurs($.leaseUntil, claimedUntil),
						]),
				),
			)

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
						isZoneWatched(settings, zone.id) &&
						!cloudflareDatasetUnavailable(existing?.settingsJson)
					if (!existing || (existing.zoneName === zone.name && existing.enabled === watched))
						return []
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
			const staleAccount = Arr.filter(
				stale,
				(row) => DATASET_BY_ID.get(row.dataset)?.scope === "account",
			)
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
											...(plan.zoneIds.length > 0
												? { zoneTags: plan.zoneIds }
												: undefined),
										},
									},
									apiBaseUrl,
								).pipe(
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
								for (const row of [
									...plan.zones,
									...(plan.includeAccount ? staleAccount : []),
								]) {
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

		// Ingest — via the gateway, so per-org routing (managed Tinybird vs BYO
		// ClickHouse), schema-version gating, WAL durability, and Autumn metering
		// all apply exactly as they do for the org's own telemetry.

		/**
		 * The org's public ingest key (`maple_pk_*`), minted on first use. The gateway resolves the
		 * owning org from it and routes accordingly — that key is the only org attribution needed.
		 */
		const getOrgIngestKey = (orgId: OrgId) =>
			ingestKeys.getOrCreate(orgId, SYSTEM_USER_ID).pipe(Effect.map((keys) => keys.publicKey))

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

		/** One connection's (org × account) poll summary — merged into the org summary. */
		interface PollConnectionSummary {
			readonly accountId: string
			readonly skipped: string | null
			readonly callsMade: number
			readonly rowsIngested: number
			readonly failures: ReadonlyArray<DatasetPollFailure>

			/** Cloudflare's rate limiter refused this account this tick; the org's cap halves. */
			readonly rateLimited: boolean

			/** Why the account could not be read at all; `revoked` means the grant is gone. */
			readonly issue: { readonly message: string; readonly revoked: boolean } | null
		}

		const pollConnection = Effect.fn("CloudflareAnalyticsService.pollConnection")(function* (
			orgId: OrgId,
			accountId: string,
			// Shared across every account of the grant — Cloudflare meters the grant's holder, so
			// a per-account budget would multiply a tick's calls by the account count.
			budget: Ref.Ref<number>,
			// The running total this account may spend up to; the rest is reserved for siblings
			// polled after it (see `planAccountBudgets`).
			callLimit: number,
			// The org's ingest refusal this tick: every account posts with the same org key, so
			// one refusal holds the siblings too instead of re-posting with a refused key.
			orgRefusal: Ref.Ref<string | null>,
			// The grant's pull source, stamped on every resource as `maple_source_id`.
			sourceId: string | undefined,
			// Datasets of switched-off features: kept in state, never asked for.
			disabled: ReadonlySet<string>,
		) {
			yield* Effect.annotateCurrentSpan({
				orgId,
				"maple.cloudflare.account_id": accountId,
				"maple.cloudflare.call_limit": callLimit,
			})
			// The budget is the grant's running total; this account's own spend is the delta, so
			// the org summary's `callsMade` stays a sum rather than counting siblings' calls again.
			const callsAtStart = yield* Ref.get(budget)
			// A skip used to be silent — the reason only ever landed in the returned summary, which
			// nothing read for a plain tick. Annotating the poll span means every skip is now
			// visible on the trace even when the tick rollup below doesn't (yet) escalate it.
			const skip = (reason: string, issue: PollConnectionSummary["issue"] = null) =>
				Effect.annotateCurrentSpan({
					"maple.cloudflare.skip_reason": reason,
					"maple.cloudflare.calls": 0,
					"maple.cloudflare.rows_ingested": 0,
				}).pipe(
					Effect.as({
						accountId,
						skipped: reason,
						callsMade: 0,
						rowsIngested: 0,
						failures: [],
						rateLimited: false,
						issue,
					} satisfies PollConnectionSummary),
				)

			const now = yield* Clock.currentTimeMillis

			// One connection read resolves connected-ness, capability (scope), and a fresh token.
			const tokenResult = yield* Effect.result(oauth.getValidAccessToken(orgId, accountId))
			if (
				Result.isFailure(tokenResult) &&
				Schema.is(IntegrationsNotConnectedError)(tokenResult.failure)
			) {
				return yield* skip("not connected")
			}

			// Claim the tick lease; the anchor row is created lazily the first time a connection
			// is polled. Leases are per account, so sibling accounts of one org tick independently.
			const anchor = yield* claimLease(orgId, accountId, now).pipe(
				Effect.filterOrElse(Predicate.isNotNull, () =>
					ensureAccountRows(orgId, accountId, now).pipe(
						Effect.andThen(claimLease(orgId, accountId, now)),
					),
				),
			)
			if (anchor === null) {
				// A sibling tick may have written a backoff after this tick planned; name it.
				const accountRows = yield* loadStateRows(orgId, accountId)
				const stored = Arr.findFirst(
					accountRows,
					(row) => row.dataset === WORKERS_DATASET && row.zoneId === "" && isBackedOff(row, now),
				)
				if (Option.isNone(stored)) return yield* skip("lease held by another tick")
				yield* Effect.annotateCurrentSpan({
					"maple.cloudflare.poll_outcome": "backoff",
					"maple.cloudflare.backoff_reason": stored.value.backoffReason ?? "",
				})
				return yield* skip(`backoff: ${stored.value.backoffReason ?? "unknown"}`)
			}

			// Set when Cloudflare's GraphQL rate limiter refuses the account. Lives outside the body
			// below so the finalizer can turn it into a backoff or a lease hold.
			const rateLimitedRef = yield* Ref.make(false)
			// Set when ingest refuses this org's metrics (401/402/403). It ends the tick, since
			// every remaining document would rediscover the same org-level condition, and the
			// finalizer escalates the connection's backoff so the next ticks skip it too.
			const deliveryBlockedRef = yield* Ref.make(false)
			// Analytics documents Cloudflare answered without rate limiting, and rows the gateway
			// accepted: together they decide whether a stored backoff clears (`backoffAfterPoll`).
			const answeredCallsRef = yield* Ref.make(0)
			const rowsIngestedRef = yield* Ref.make(0)

			return yield* Effect.gen(function* () {
				const refusal = yield* Ref.get(orgRefusal)
				if (refusal !== null) {
					yield* recordConnectionError(orgId, accountId, refusal, now)
					yield* Ref.set(deliveryBlockedRef, true)
					return yield* skip("ingest refused the org")
				}
				// Token failures: revocation disables the connection's rows until reconnect;
				// transient upstream failures record and retry next tick.
				if (Result.isFailure(tokenResult)) {
					const error = tokenResult.failure
					if (Schema.is(IntegrationsRevokedError)(error)) {
						yield* oauth.markConnectionRevoked(orgId, accountId)
					}
					yield* recordConnectionError(orgId, accountId, error.message, now, {
						disable: Schema.is(IntegrationsRevokedError)(error),
					})
					const revoked = Schema.is(IntegrationsRevokedError)(error)
					return yield* skip(`token unavailable: ${error._tag}`, {
						message: revoked ? GRANT_REVOKED_REASON : error.message,
						revoked,
					})
				}
				const { accessToken, scope } = tokenResult.success

				if (!hasAnalyticsScopes(scope)) {
					yield* recordConnectionError(orgId, accountId, MISSING_SCOPES_ERROR, now)
					return yield* skip("missing analytics scopes", {
						message: MISSING_SCOPES_ERROR,
						revoked: false,
					})
				}

				// Zone discovery (REST pagination) is hourly-TTL'd on the anchor row; ticks in
				// between reuse the reconciled state rows.
				let rows: CloudflareAnalyticsStateRow[]
				let liveScripts = parseLiveScripts(anchor.liveScriptsJson)
				if (
					anchor.discoveredAt == null ||
					Num.subtract(now, anchor.discoveredAt) > DISCOVERY_TTL_MS
				) {
					const zonesResult = yield* Effect.result(listZones(accessToken, accountId, apiBaseUrl))
					if (Result.isFailure(zonesResult)) {
						const error = zonesResult.failure
						// A 401/403 on an ACCOUNT-scoped call means Maple lost access to this
						// account, not that the grant died — losing an account must not stamp the
						// shared connection revoked and stop the grant's other accounts. Disabling
						// this account's rows is what stops it being re-polled; only a failed token
						// refresh (above) is grant-wide.
						yield* recordConnectionError(orgId, accountId, error.message, now, {
							disable: Schema.is(IntegrationsRevokedError)(error),
						})
						return yield* skip(`zone discovery failed: ${error._tag}`, {
							message: error.message,
							revoked: false,
						})
					}
					// Newly-registered account datasets get their rows on the discovery cadence —
					// before reconcileZones, whose loadStateRows picks them up for this tick.
					yield* ensureAccountRows(orgId, accountId, now)
					rows = yield* reconcileZones(
						orgId,
						accountId,
						zonesResult.success.items,
						anchor.id,
						now,
						zonesResult.success.truncated,
					)
					// Workers off: no Worker or Hyperdrive listing either, only zone discovery.
					if (!disabled.has(WORKERS_DATASET)) {
						// Script enumeration rides the same discovery TTL. It filters deleted scripts out of
						// the workers dataset; a failure (typically a pre-workers-scripts.read grant) degrades
						// open: emit everything rather than wedge the org, and keep the last known set.
						const scriptsResult = yield* Effect.result(
							listWorkerScripts(accessToken, accountId, apiBaseUrl),
						)
						if (Result.isFailure(scriptsResult)) {
							yield* Effect.logWarning("cloudflare-analytics script enumeration failed", {
								orgId,
								errorTag: scriptsResult.failure._tag,
								error: scriptsResult.failure.message,
							})
						} else if (scriptsResult.success.truncated) {
							// More live scripts exist than the enumeration cap. An incomplete
							// membership set would silently drop valid Worker metrics, so
							// degrade open: no filter, and clear the persisted set so later
							// ticks don't filter on a stale one either.
							yield* Effect.logWarning("cloudflare-analytics script enumeration truncated", {
								orgId,
								scriptCount: scriptsResult.success.items.length,
							})
							liveScripts = null
							yield* updateRows([anchor.id], { liveScriptsJson: null, updatedAt: now })
						} else {
							liveScripts = new Set(scriptsResult.success.items)
							yield* updateRows([anchor.id], {
								liveScriptsJson: encodeJsonSync(scriptsResult.success.items),
								updatedAt: now,
							})
						}
						// Hyperdrive config inventory rides the same discovery TTL. It only feeds the
						// service map's "what sits behind Hyperdrive" resolution, so a failure (typically
						// a pre-hyperdrive-scope grant surfacing as IntegrationsRevokedError) degrades
						// open: log and keep the last-known rows, never disable the org's analytics.
						const hyperdriveResult = yield* Effect.result(
							listAccountHyperdriveConfigs(accessToken, accountId, apiBaseUrl),
						)
						if (Result.isFailure(hyperdriveResult)) {
							yield* Effect.logWarning("cloudflare-analytics hyperdrive discovery failed", {
								orgId,
								errorTag: hyperdriveResult.failure._tag,
								error: hyperdriveResult.failure.message,
							})
						} else {
							yield* reconcileHyperdriveConfigs(
								orgId,
								accountId,
								hyperdriveResult.success.items,
								now,
								hyperdriveResult.success.truncated,
							)
						}
					}
				} else {
					rows = yield* loadStateRows(orgId, accountId)
				}

				const collected = (all: ReadonlyArray<CloudflareAnalyticsStateRow>) =>
					Arr.filter(all, (row) => !disabled.has(row.dataset))
				const settingsWrote = yield* refreshSettings(
					accessToken,
					accountId,
					collected(rows),
					now,
					budget,
					callLimit,
				)
				if (settingsWrote) rows = yield* loadStateRows(orgId, accountId)
				// A valid connection cannot recover a dataset the upstream settings deny. Record that
				// capability using the existing cache + enabled flag, not an old OAuth/query failure.
				const unavailable = Arr.filter(rows, (row) => cloudflareDatasetUnavailable(row.settingsJson))
				yield* updateRows(
					Arr.map(
						Arr.filter(
							unavailable,
							(row) => row.enabled || row.lastError !== null || row.lastErrorAt !== null,
						),
						(row) => row.id,
					),
					{ enabled: false, lastError: null, lastErrorAt: null, updatedAt: now },
				)
				for (const row of unavailable) {
					row.enabled = false
					row.lastError = null
					row.lastErrorAt = null
				}

				// The org's public ingest key authenticates the gateway POSTs (minted on first use).
				const keyResult = yield* Effect.result(getOrgIngestKey(orgId))
				if (Result.isFailure(keyResult)) {
					yield* recordConnectionError(
						orgId,
						accountId,
						`Cloudflare ingest key unavailable: ${keyResult.failure.message}`,
						now,
					)
					return yield* skip("ingest key unavailable")
				}
				const ingestKey = keyResult.success

				const summary = yield* executeDatasets({
					context: { orgId, accountId, accessToken, ingestKey, sourceId, liveScripts },
					rows,
					collected,
					now,
					budget,
					callLimit,
					callsAtStart,
					orgRefusal,
					progress: { rateLimitedRef, deliveryBlockedRef, answeredCallsRef, rowsIngestedRef },
				})
				return { accountId, skipped: null, ...summary, issue: null } satisfies PollConnectionSummary
			}).pipe(
				Effect.ensuring(
					Effect.gen(function* () {
						const [end, rateLimited, deliveryBlocked, answeredCalls, rowsIngested] =
							yield* Effect.all([
								Clock.currentTimeMillis,
								Ref.get(rateLimitedRef),
								Ref.get(deliveryBlockedRef),
								Ref.get(answeredCallsRef),
								Ref.get(rowsIngestedRef),
							])
						const backoff = backoffAfterPoll(
							anchor,
							{ deliveryBlocked, rateLimited, answeredCalls, rowsIngested },
							end,
						)
						if (backoff !== null) {
							yield* Effect.annotateCurrentSpan({
								"maple.cloudflare.backoff_reason": backoff.backoffReason ?? "cleared",
								"maple.cloudflare.backoff_streak": backoff.backoffStreak,
							})
						}
						// Any rate limit takes the short lease hold, so the next-but-one tick retries.
						const rateLimitHold = rateLimited && !deliveryBlocked
						yield* releaseLease(
							orgId,
							accountId,
							end,
							anchor.leaseUntil,
							rateLimitHold ? Num.sum(end, RATE_LIMIT_BACKOFF_MS) : undefined,
							backoff ?? undefined,
						)
					}).pipe(
						// The ensuring must never fail (that would mask whatever this tick actually did),
						// but a failed write here can wedge the connection behind a lease until the
						// corrupt-lease escape hatch reclaims it, so log loudly instead of ignoring it.
						Effect.catchCause((cause) =>
							Effect.logWarning("cloudflare-analytics lease release failed", {
								orgId,
								accountId,
								error: summarizeCause(cause),
							}),
						),
					),
				),
			)
		})

		/** A connection sitting out its backoff: traced like a poll so the outcome is countable, no upstream call. */
		const skipBackedOffConnection = Effect.fn("CloudflareAnalyticsService.pollConnection")(function* (
			orgId: OrgId,
			accountId: string,
			backoff: ConnectionBackoff,
			now: number,
		) {
			yield* Effect.annotateCurrentSpan({
				orgId,
				"maple.cloudflare.account_id": accountId,
				"maple.cloudflare.skip_reason": "backoff",
				"maple.cloudflare.poll_outcome": "backoff",
				"maple.cloudflare.backoff_reason": backoff.backoffReason ?? "",
				"maple.cloudflare.backoff_streak": backoff.backoffStreak,
				"maple.cloudflare.backoff_remaining_ms": Num.subtract(backoff.backoffUntil ?? now, now),
				"maple.cloudflare.calls": 0,
				"maple.cloudflare.rows_ingested": 0,
			})
			return {
				accountId,
				skipped: `backoff: ${backoff.backoffReason ?? "unknown"}`,
				callsMade: 0,
				rowsIngested: 0,
				failures: [],
				rateLimited: false,
				issue: null,
			} satisfies PollConnectionSummary
		})

		// The grant's source; null while the connection is not linked yet.
		const loadSourceId = (orgId: OrgId) =>
			dbExecute((db) =>
				db.run(
					PG.from(OAuthConnections)
						.select("sourceId")
						.where(($) => [$.orgId.eq(orgId), $.provider.eq("cloudflare")])
						.limit(1),
				),
			).pipe(Effect.map(([connection]) => connection?.sourceId ?? null))

		// A paused source reads nothing; its head windows follow the clock so a resume starts at now.
		const skipPausedWindows = (orgId: OrgId, now: number) => {
			const horizon = floorToBucket(Num.subtract(now, SAFETY_LAG_MS))
			return dbExecute((db) =>
				db.run(
					PG.update(CloudflareAnalyticsState)
						.set({ watermarkAt: horizon, updatedAt: now })
						.where(($) => [$.orgId.eq(orgId), $.watermarkAt.lt(horizon)]),
				),
			)
		}

		/**
		 * What a tick tells the grant's source; null when no account read anything (lease held,
		 * backoff), so a skipped tick leaves the source's last report standing.
		 */
		const sourcePollOutcome = (
			summaries: ReadonlyArray<PollConnectionSummary>,
			refusal: string | null,
			resources: SourceResourceCount | undefined,
		): SourcePollOutcome | null => {
			if (Arr.some(summaries, (summary) => summary.issue?.revoked === true)) {
				return { _tag: "Disconnected", reason: GRANT_REVOKED_REASON }
			}
			const failures = Arr.flatMap(summaries, (summary) => summary.failures)
			const error =
				refusal ??
				Option.getOrUndefined(Arr.findFirst(summaries, (summary) => summary.issue !== null))?.issue
					?.message ??
				failures[0]?.message
			if (error !== undefined) return { _tag: "Failed", error, resources }
			return Arr.some(summaries, (summary) => summary.skipped === null)
				? { _tag: "Ok", resources }
				: null
		}

		/** The polled accounts' enabled datasets, and how many failed or fell behind, as the inventory counts them. */
		const datasetHealth = (
			orgId: OrgId,
			accountIds: ReadonlySet<string>,
			disabled: ReadonlySet<string>,
			now: number,
		) =>
			loadStateRows(orgId).pipe(
				Effect.map((rows): SourceResourceCount | undefined => {
					const enabled = Arr.filter(
						rows,
						(row) => row.enabled && accountIds.has(row.accountId) && !disabled.has(row.dataset),
					)
					const unhealthy = Arr.filter(enabled, (row) => {
						const status = pollStatus(row, now, DATASET_STALE_MS)
						return status === "failing" || status === "stale"
					})
					return enabled.length >= 2
						? { total: enabled.length, unhealthy: unhealthy.length }
						: undefined
				}),
			)

		/** Best effort: a failed health report must not fail the tick it describes. */
		const reportTick = (sourceId: SourceId | null, outcome: SourcePollOutcome, now: number) =>
			dbExecute((db) => reportPoll(db, sourceId, outcome, now)).pipe(
				Effect.catchTag("@maple/http/errors/IntegrationsPersistenceError", (error) =>
					Effect.logWarning("cloudflare-analytics source health report failed").pipe(
						Effect.annotateLogs({ sourceId, error: error.message }),
					),
				),
			)

		/**
		 * Poll every connected account of one org, sequentially, sharing ONE call budget —
		 * Cloudflare meters the grant's holder, not the individual accounts, so a per-account
		 * budget would multiply a tick's calls by the account count. `planAccountBudgets` sets the
		 * order and each account's share so no account starves its siblings. Revoked and
		 * scope-incapable connections are skipped without touching their state rows
		 * (the status endpoint already surfaces both conditions per account).
		 */
		const pollOrg = Effect.fn("CloudflareAnalyticsService.pollOrg")(function* (orgId: OrgId) {
			yield* Effect.annotateCurrentSpan("orgId", orgId)
			const linkedSource = yield* loadSourceId(orgId)
			const startedAt = yield* Clock.currentTimeMillis
			if (yield* dbExecute((db) => isSourcePaused(db, linkedSource, startedAt))) {
				yield* skipPausedWindows(orgId, startedAt)
				yield* Effect.annotateCurrentSpan("maple.cloudflare.skip_reason", "source paused")
				return {
					orgId,
					skipped: "source paused",
					callsMade: 0,
					rowsIngested: 0,
					failures: [],
				} satisfies PollOrgSummary
			}
			const features = yield* loadFeatures(orgId)
			if (!anyFeatureOn(features)) {
				yield* Effect.annotateCurrentSpan("maple.cloudflare.skip_reason", "every feature off")
				return {
					orgId,
					skipped: "every feature off",
					callsMade: 0,
					rowsIngested: 0,
					failures: [],
				} satisfies PollOrgSummary
			}
			const disabled = disabledDatasets(features)
			const status = yield* oauth.getStatus(orgId)
			// One budget for the whole grant, spent by the accounts in planned order.
			const budget = yield* Ref.make(0)
			const orgRefusal = yield* Ref.make<string | null>(null)
			const canPoll = (account: (typeof status.accounts)[number]) =>
				!account.revoked && hasAnalyticsScopes(account.scope)
			const pollable = Arr.filter(status.accounts, canPoll)
			const incapable = Arr.filter(status.accounts, (account) => !canPoll(account))
			// Revocation is grant-wide (one token), but record it per account so the tick
			// rollup names the real cause instead of falling through to "not connected".
			const skipped = Arr.map(incapable, (account): PollConnectionSummary => ({
				accountId: account.accountId,
				skipped: account.revoked ? "revoked" : "missing analytics scopes",
				callsMade: 0,
				rowsIngested: 0,
				failures: [],
				rateLimited: false,
				issue: account.revoked
					? { message: GRANT_REVOKED_REASON, revoked: true }
					: { message: MISSING_SCOPES_ERROR, revoked: false },
			}))
			const stateRows = pollable.length === 0 ? [] : yield* loadStateRows(orgId)
			const grantCap = grantCapOf(stateRows)
			const planNow = pollable.length === 0 ? 0 : yield* Clock.currentTimeMillis
			// A backed-off account makes no call this tick and reserves no share of the budget.
			const pollableIds = new Set(Arr.map(pollable, (account) => account.accountId))
			const backoffs = new Map(
				Arr.flatMap(stateRows, (row) =>
					row.dataset === WORKERS_DATASET &&
					row.zoneId === "" &&
					pollableIds.has(row.accountId) &&
					isBackedOff(row, planNow)
						? [[row.accountId, row] as const]
						: [],
				),
			)
			const zoneSettings = yield* loadZoneSettings(orgId)
			const plan =
				pollable.length === 0
					? []
					: planAccountBudgets(
							Arr.filter(
								Arr.map(pollable, (account) => account.accountId),
								(accountId) => !backoffs.has(accountId),
							),
							Arr.filter(stateRows, (row) => !disabled.has(row.dataset)),
							planNow,
							grantCap,
							zoneSettings,
						)
			const sourceId = stampedSourceId(linkedSource)
			const backedOff = yield* Effect.forEach(backoffs, ([accountId, backoff]) =>
				skipBackedOffConnection(orgId, accountId, backoff, planNow),
			)
			const polled = [
				...backedOff,
				...(yield* Effect.forEach(plan, ({ accountId, callLimit }) =>
					pollConnection(orgId, accountId, budget, callLimit, orgRefusal, sourceId, disabled),
				)),
			]
			// A tick where every account skipped (e.g. still sitting out a backoff) says nothing
			// about the limit, so the cap only moves after a tick that actually polled.
			if (Arr.some(polled, (summary) => summary.skipped === null)) {
				const nextCap = nextGrantCap(grantCap, {
					rateLimited: Arr.some(polled, (summary) => summary.rateLimited),
					callsMade: yield* Ref.get(budget),
				})
				yield* Effect.annotateCurrentSpan({
					"maple.cloudflare.grant_cap": grantCap,
					"maple.cloudflare.grant_cap_next": nextCap,
				})
				if (nextCap !== grantCap) yield* storeGrantCap(orgId, nextCap)
			}
			const summaries = [...skipped, ...polled]
			const reportedAt = yield* Clock.currentTimeMillis
			const resources = Arr.some(polled, (summary) => summary.skipped === null)
				? yield* datasetHealth(
						orgId,
						new Set(Arr.map(pollable, (account) => account.accountId)),
						disabled,
						reportedAt,
					)
				: undefined
			const refusal = yield* Ref.get(orgRefusal)
			const outcome = sourcePollOutcome(summaries, refusal, resources)
			if (outcome !== null) yield* reportTick(linkedSource, outcome, reportedAt)
			if (summaries.length === 0) {
				yield* Effect.annotateCurrentSpan("maple.cloudflare.skip_reason", "not connected")
				return {
					orgId,
					skipped: "not connected",
					callsMade: 0,
					rowsIngested: 0,
					failures: [],
				} satisfies PollOrgSummary
			}
			// The org counts as skipped only when EVERY connection skipped — a single
			// polling account keeps the org out of the zero-rows tick warning.
			const allSkipped = Arr.every(summaries, (summary) => summary.skipped != null)
			return {
				orgId,
				skipped: allSkipped
					? Arr.join(
							Arr.map(summaries, (summary) =>
								summaries.length === 1
									? (summary.skipped ?? "")
									: `${summary.accountId}: ${summary.skipped}`,
							),
							"; ",
						)
					: null,
				callsMade: Arr.reduce(summaries, 0, (sum, summary) => Num.sum(sum, summary.callsMade)),
				rowsIngested: Arr.reduce(summaries, 0, (sum, summary) => Num.sum(sum, summary.rowsIngested)),
				failures: Arr.flatMap(summaries, (summary) => summary.failures),
			} satisfies PollOrgSummary
		})

		const pollAllOrgs = Effect.gen(function* () {
			const connectionRows = yield* dbExecute((db) =>
				db.run(
					PG.from(OAuthConnections)
						.select("orgId", "scope")
						.distinct()
						// Revoked grants fail identically every tick until the account reconnects
						// (which clears revokedAt) — skip them instead of re-erroring forever.
						.where(($) => [$.provider.eq("cloudflare"), $.revokedAt.isNull()]),
				),
			)
			// Orgs where NO connection carries the analytics scopes can't be polled — the status
			// endpoint already surfaces that (analyticsCapable: false), so skipping them here avoids
			// rewriting the same scope error into their state rows every tick. `pollOrg` itself
			// filters incapable accounts of an otherwise-capable org.
			const capableOrgIds = new Set(
				Arr.map(
					Arr.filter(connectionRows, (row) => hasAnalyticsScopes(row.scope)),
					(row) => row.orgId,
				),
			)
			const capable = Arr.map([...capableOrgIds], (orgId) => ({ orgId }))
			// Every org's full summary, including skips: the outage that motivated this had 100%
			// of ticks skip silently for 31 hours because nothing outside pollOrg ever looked at
			// `summary.skipped`. A crashed org still appears, so the rollup below can see a crash-storm.
			const summaries = yield* pollFleet(capable, (row) => pollOrg(decodeOrgId(row.orgId)), {
				message: "cloudflare-analytics org poll failed",
				annotations: (row) => ({ orgId: row.orgId }),
				fallback: (row): PollOrgSummary => ({
					orgId: decodeOrgId(row.orgId),
					skipped: "org poll failed, see the warning log for the cause",
					callsMade: 0,
					rowsIngested: 0,
					failures: [],
				}),
			})
			const rowsIngested = Arr.reduce(summaries, 0, (sum, summary) =>
				Num.sum(sum, summary.rowsIngested),
			)
			const failures = Arr.reduce(summaries, 0, (sum, summary) => Num.sum(sum, summary.failures.length))
			const skipped = Arr.filter(summaries, (summary) => summary.skipped != null).length
			const perOrg = Arr.map(summaries, (summary) => ({
				orgId: summary.orgId,
				skipped: summary.skipped,
				callsMade: summary.callsMade,
				rowsIngested: summary.rowsIngested,
				failures: summary.failures.length,
			}))
			// Per-failure exception events + ERROR logs already fired in the seam; this is the
			// at-a-glance rollup so a failing tick doesn't read as a healthy "complete".
			if (failures > 0) {
				yield* Effect.logWarning("cloudflare-analytics tick completed with dataset failures", {
					failures,
					orgs: capable.length,
				})
			}
			// The outage that motivated this: every capable org skipped every tick, so rowsIngested
			// stayed 0 with no failures either — a tick that "completed" while doing nothing at all.
			// Surface that shape explicitly instead of relying on someone noticing a flat graph.
			// Gated on `skipped > 0` so a genuinely idle tick (orgs caught up / zero traffic —
			// zero rows with zero skips) stays quiet; crashed orgs count as skipped via the
			// synthetic summary above, and pure dataset failures already warn just before this.
			if (capable.length > 0 && rowsIngested === 0 && skipped > 0) {
				yield* Effect.logWarning("cloudflare-analytics tick ingested zero rows", {
					orgs: capable.length,
					skipped,
					reasons: Arr.map(
						Arr.filter(summaries, (summary) => summary.skipped != null),
						(summary) => ({ orgId: summary.orgId, reason: summary.skipped }),
					),
				})
			}
			return {
				orgs: capable.length,
				rowsIngested,
				failures,
				skipped,
				perOrg,
			} satisfies PollAllOrgsSummary
		}).pipe(Effect.withSpan("CloudflareAnalyticsService.pollAllOrgs"))

		/**
		 * Recovery hook for reconnect: clears the disabled/error state a revoked-token error left
		 * behind and forces zone re-discovery on the next tick (so any zone that vanished while
		 * disconnected is immediately re-disabled again by the reconcile, rather than reappearing
		 * as falsely healthy). Reconnecting writes fresh tokens, but rows disabled by
		 * `recordOrgError(..., { disable: true })` would otherwise stay dead forever — zone rows
		 * recover via the discovery reconcile once polling resumes, but the account-scoped workers
		 * anchor row has no other re-enable path.
		 */
		const resetOrgState = Effect.fn("CloudflareAnalyticsService.resetOrgState")(function* (
			orgId: OrgId,
			accountId?: string,
		) {
			yield* Effect.annotateCurrentSpan("orgId", orgId)
			if (accountId !== undefined) {
				yield* Effect.annotateCurrentSpan("maple.cloudflare.account_id", accountId)
			}
			const now = yield* Clock.currentTimeMillis
			yield* dbExecute((db) =>
				db.run(
					PG.update(CloudflareAnalyticsState)
						.set({
							enabled: true,
							lastError: null,
							lastErrorAt: null,
							discoveredAt: null,
							leaseUntil: null,
							...CLEARED_BACKOFF,
							updatedAt: now,
						})
						.where(($) => [
							$.orgId.eq(orgId),
							accountId === undefined ? undefined : $.accountId.eq(accountId),
						]),
				),
			)
			// Manual recovery path: also clear the revocation stamp so pollAllOrgs
			// picks the connection up again (reconnect clears it via upsertConnection,
			// but resetOrgState may be invoked without a fresh OAuth round-trip).
			// Never filtered by `accountId`: the stamp lives on the org's single grant row,
			// whose externalUserId only ever holds the grant's FIRST account — filtering by it
			// would match nothing for every other account and leave the org stuck revoked.
			yield* dbExecute((db) =>
				db.run(
					PG.update(OAuthConnections)
						.set({ revokedAt: null })
						.where(($) => [$.orgId.eq(orgId), $.provider.eq("cloudflare")]),
				),
			)
		})

		return {
			pollAllOrgs,
			pollOrg,
			...statusAndSettings,
			resetOrgState,
		} satisfies CloudflareAnalyticsServiceApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				OrgClickHouseSettingsService.layer,
				WarehouseQueryService.layer,
				CloudflareOAuthService.layer,
				OrgIngestKeysService.layer,
			),
		),
	)
}
