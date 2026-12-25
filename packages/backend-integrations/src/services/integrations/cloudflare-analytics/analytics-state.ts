import {
	type IntegrationsPersistenceError,
	type OrgId,
	CloudflareFeatureSwitches,
	UserId as UserIdSchema,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { CloudflareAnalyticsState, CloudflareFeatureSettings, CloudflareZoneSettings } from "@maple/db/tables"
import { Array as Arr, Effect, Schema, String as Str, Option } from "effect"
import type { makeDbExecute } from "@maple/backend-platform/db-execute"
import { ALL_CLOUDFLARE_FEATURES } from "./features"
import type { MapleDbError } from "@maple/db/client"
import type { CloudflareAnalyticsStateRow } from "./datasets"
import type { ZoneWatchSettings } from "./poll-plan"

export const featureSwitchesOf = (row: PG.SelectRowOf<typeof CloudflareFeatureSettings>) =>
	new CloudflareFeatureSwitches({
		httpTrafficEnabled: row.httpTrafficEnabled,
		firewallEnabled: row.firewallEnabled,
		dnsEnabled: row.dnsEnabled,
		workersEnabled: row.workersEnabled,
		queuesEnabled: row.queuesEnabled,
		durableObjectsEnabled: row.durableObjectsEnabled,
	})

export type StateRowSet = PG.UpdateSetOf<typeof CloudflareAnalyticsState>

/**
 * OAuth scopes the poller needs (space-delimited ids in `oauth_connections.scope`). Kept next to
 * the service so the HTTP status route and the poll gating share one source of truth.
 *   - account-analytics.read → account-scoped datasets (workersInvocationsAdaptive)
 *   - analytics.read         → zone-scoped datasets (httpRequestsAdaptiveGroups) — WITHOUT this the
 *                              zone GraphQL query is rejected "not authorized" even though zones list
 *   - zone.read              → zone discovery (REST /zones); grants config read, NOT analytics
 * A connection missing any of these is treated as not analytics-capable so the UI prompts a
 * reconnect (existing tokens predating a scope addition won't carry it). Ids verified verbatim
 * against the live registry (GET /client/v4/oauth/scopes).
 */
const CLOUDFLARE_ANALYTICS_SCOPES = ["account-analytics.read", "analytics.read", "zone.read"] as const

export const hasAnalyticsScopes = (scope: string): boolean => {
	const granted = new Set(Arr.filter(Str.split(/[\s,]+/)(scope), (s) => s.length > 0))
	return Arr.every(CLOUDFLARE_ANALYTICS_SCOPES, (required) => granted.has(required))
}

export const decodeUserIdSync = Schema.decodeUnknownSync(UserIdSchema)

/** Synthetic actor stamped on rows the poller writes on the org's behalf (ingest keys, state). */
export const SYSTEM_USER_ID = decodeUserIdSync("system-cloudflare-analytics")

export type AnalyticsDbExecute = ReturnType<typeof makeDbExecute<IntegrationsPersistenceError>>

export const makeAnalyticsState = (dbExecute: AnalyticsDbExecute) => {
	const loadStateRows = (orgId: OrgId, accountId?: string) =>
		dbExecute((db): Effect.Effect<ReadonlyArray<CloudflareAnalyticsStateRow>, MapleDbError> =>
			db.run(
				PG.from(CloudflareAnalyticsState)
					.select()
					.where(($) => [
						$.orgId.eq(orgId),
						Option.getOrUndefined(
							Option.map(Option.fromUndefinedOr(accountId), (accountId) =>
								$.accountId.eq(accountId),
							),
						),
					]),
			),
		).pipe(Effect.map((rows) => Arr.copy(rows)))

	/** The org's stored zone choices by account; accounts missing from the map watch every zone. */
	const loadZoneSettings = (orgId: OrgId, accountId?: string) =>
		dbExecute((db) =>
			db.run(
				PG.from(CloudflareZoneSettings)
					.select("accountId", "watchNewZones", "zoneOverrides")
					.where(($) => [
						$.orgId.eq(orgId),
						Option.getOrUndefined(
							Option.map(Option.fromUndefinedOr(accountId), (accountId) =>
								$.accountId.eq(accountId),
							),
						),
					]),
			),
		).pipe(
			Effect.map(
				(rows) =>
					new Map(
						Arr.map(rows, (row): [string, ZoneWatchSettings] => [
							row.accountId,
							{ watchNewZones: row.watchNewZones, zoneOverrides: row.zoneOverrides },
						]),
					),
			),
		)

	/** The org's feature switches; every feature is on until someone changes one. */
	const loadFeatures = (orgId: OrgId) =>
		dbExecute((db) =>
			db.run(
				PG.from(CloudflareFeatureSettings)
					.select()
					.where(($) => [$.orgId.eq(orgId)])
					.limit(1),
			),
		).pipe(
			Effect.map((rows) => {
				const row = rows[0]
				return row === undefined ? ALL_CLOUDFLARE_FEATURES : featureSwitchesOf(row)
			}),
		)

	/** One IN-list UPDATE over the given state rows; no-op on an empty id list. */
	const updateRows = (rowIds: ReadonlyArray<string>, set: StateRowSet) => {
		const [first, ...rest] = rowIds
		return first === undefined
			? Effect.void
			: dbExecute((db) =>
					db.run(
						PG.update(CloudflareAnalyticsState)
							.set(set)
							.where(($) => [$.id.in_(first, ...rest)]),
					),
				)
	}

	const recordError = (
		rowIds: ReadonlyArray<string>,
		message: string,
		now: number,
		options?: { disable?: boolean },
	) =>
		updateRows(rowIds, {
			lastError: Str.slice(0, 500)(message),
			lastErrorAt: now,
			...(options?.disable ? { enabled: false } : undefined),
			updatedAt: now,
		})

	/** Stamp an error on every state row of one connection (org × account). */
	const recordConnectionError = (
		orgId: OrgId,
		accountId: string,
		message: string,
		now: number,
		options?: { disable?: boolean },
	) =>
		dbExecute((db) =>
			db.run(
				PG.update(CloudflareAnalyticsState)
					.set({
						lastError: Str.slice(0, 500)(message),
						lastErrorAt: now,
						...(options?.disable ? { enabled: false } : undefined),
						updatedAt: now,
					})
					.where(($) => [$.orgId.eq(orgId), $.accountId.eq(accountId)]),
			),
		)

	/**
	 * Advance the HEAD frontier after a live window landed, and seed the backfill frontier on the
	 * first head poll. The coalesce keeps a set `backfillAt`, so a batched re-seed never rewinds
	 * in-progress history for rows that are already backfilling.
	 */
	const advanceHead = (
		rowIds: ReadonlyArray<string>,
		headEndMs: number,
		headStartMs: number,
		now: number,
	) =>
		rowIds.length === 0
			? Effect.void
			: dbExecute((db) =>
					db.run(
						PG.update(CloudflareAnalyticsState)
							.set(($) => ({
								watermarkAt: headEndMs,
								backfillAt: PG.coalesce(
									$.backfillAt,
									PG.typedValue(CloudflareAnalyticsState.columns.backfillAt, headStartMs),
								),
								lastSuccessAt: now,
								lastError: null,
								lastErrorAt: null,
								updatedAt: now,
							}))
							.where(($) => [PG.inList($.id, rowIds)]),
					),
				)

	/** Advance the BACKFILL frontier down after an older history window landed. */
	const advanceBackfill = (rowIds: ReadonlyArray<string>, backfillStartMs: number, now: number) =>
		updateRows(rowIds, {
			backfillAt: backfillStartMs,
			lastSuccessAt: now,
			lastError: null,
			lastErrorAt: null,
			updatedAt: now,
		})

	return {
		loadStateRows,
		loadZoneSettings,
		loadFeatures,
		updateRows,
		recordError,
		recordConnectionError,
		advanceHead,
		advanceBackfill,
	}
}
export type AnalyticsState = ReturnType<typeof makeAnalyticsState>
