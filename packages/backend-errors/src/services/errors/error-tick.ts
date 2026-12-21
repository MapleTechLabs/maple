import { Database } from "@maple/backend-platform/DatabaseLive"
import { managedReadsAreTinybird, WarehouseConfig } from "@maple/backend-platform/WarehouseConfig"
import { type OrgId } from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { ErrorIssues, ErrorIssueStates, OrgClickHouseSettings, OrgIngestKeys } from "@maple/db/tables"
import { CH } from "@maple/query-engine"
import {
	Array as Arr,
	Cause,
	Clock,
	DateTime,
	Duration,
	Number as Num,
	Context,
	Effect,
	Option,
	Ref,
} from "effect"
import { STALE_MS, sweepAbandonedInvestigations } from "@maple/backend-errors/investigation-stale"
import { selectDistinctOrgIds } from "@maple/backend-platform/distinct-org-ids"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { OrgClickHouseRuntimeConfig } from "@maple/backend-core/org/OrgClickHouseRuntimeConfig"
import { EdgeCacheService } from "@maple/cache"
import { runWarehouseOrgTurn } from "@maple/backend-core/warehouse/warehouse-org-quarantine"
import { makeErrorDatabaseExecute } from "./error-persistence"
import { summarizeCause } from "@maple/backend-platform/describe-cause"
import { systemTenant } from "@maple/backend-core/auth/system-tenant"
import { ErrorIssueNotifications } from "./error-issue-notifications"
import { makeAdvanceIdleCursors } from "./error-idle-cursors"
import { makeErrorOrgEvaluation } from "./error-org-evaluation"
import { SYSTEM_USER_ID, TICK_MINUTE_MS, ERROR_ACTIVE_DISCOVERY_WINDOW_MS } from "./error-tick-window"
import type { ErrorsServiceApi } from "./ErrorsService"

/** Wait one full minute beyond bucket close so ordinary OTLP/exporter lag lands
 * before the event-time cursor makes the bucket immutable. */
const TICK_INGESTION_LAG_MS = TICK_MINUTE_MS
// Last-known active-org set, cached so a discovery failure can fail CLOSED
// (reuse the previous active set) instead of fanning out to every known org —
// the latter melts the warehouse exactly when it is already struggling. Keyed
// globally (discovery is cross-org, one set covers the whole managed workspace).
// TTL generous enough to survive a multi-hour warehouse brown-out; a slightly
// stale set only costs a few cheap empty scans of recently-idle orgs.
const ACTIVE_ORGS_CACHE_BUCKET = "errors-active-orgs"
const ACTIVE_ORGS_CACHE_KEY = "active"
const ACTIVE_ORGS_CACHE_TTL_S = Duration.toSeconds(Duration.hours(6))

/**
 * Retention runs one tick an hour. The phase is bucketed on the CRON period,
 * not on the evaluator's catch-up window: the alerting cron fires every minute,
 * so lifecycle work is bucketed on that one-minute cadence.
 */
const RETENTION_PHASE_PERIOD_MS = 60_000
const RETENTION_PHASE_EVERY_N_TICKS = 60

const make = Effect.gen(function* () {
	const database = yield* Database
	const dbExecute = makeErrorDatabaseExecute(database, "ErrorsService")
	const { processNotificationOutbox } = yield* ErrorIssueNotifications
	const warehouse = yield* WarehouseQueryService
	const env = yield* WarehouseConfig
	// A separately configured gateway can point at a different workspace.
	const sharedRollup =
		managedReadsAreTinybird(env) &&
		(Option.isNone(env.CLICKHOUSE_URL) || Option.isNone(env.CLICKHOUSE_PASSWORD))
	const orgChSettings = yield* OrgClickHouseRuntimeConfig
	const edgeCache = yield* EdgeCacheService
	const processOrg = yield* makeErrorOrgEvaluation

	const advanceIdleCursors = makeAdvanceIdleCursors(dbExecute, warehouse, edgeCache)

	// The tick historically scanned the warehouse for every org that ever held
	// an ingest key — overwhelmingly idle orgs with zero recent errors, which
	// dominated Tinybird CPU. Instead, run ONE cross-org scan of recent error
	// events (pinned to managed Tinybird) and only scan orgs that show up.
	// BYO-ClickHouse orgs are invisible to that scan, so they are always treated
	// as active. Fails CLOSED: discovery fails precisely when the warehouse is
	// stressed, so the old "scan every known org" fallback amplified the outage
	// into a fan-out storm. Instead reuse the last-known active set from cache;
	// if none, fall back to just the BYO set. Orgs with existing issue/incident
	// state are still scanned by the caller (`withState`), so auto-resolution
	// keeps working even when discovery is down.

	const resolveActiveOrgs = Effect.fn("ErrorsService.resolveActiveOrgs")(function* (
		knownOrgs: ReadonlyArray<OrgId>,
		discoveryStartMs: number,
	) {
		yield* Effect.annotateCurrentSpan("maple.errors.known_orgs", knownOrgs.length)
		const byoRows = yield* dbExecute((db) =>
			db.run(PG.from(OrgClickHouseSettings).select("orgId").distinct()),
		).pipe(Effect.option)
		// Without the BYO set an org on its own warehouse reads as idle, and
		// managed discovery says nothing about its data: not a discovered result.
		const byoKnown = Option.isSome(byoRows)
		const byo = new Set<OrgId>(
			Arr.map(
				Option.getOrElse(byoRows, () => []),
				(r) => r.orgId,
			),
		)

		const [routingOrg] = knownOrgs
		if (routingOrg === undefined) {
			yield* Effect.annotateCurrentSpan({
				"maple.errors.active_orgs": byo.size,
				"maple.errors.failed_closed": false,
			})
			return { active: byo, discovered: byoKnown }
		}

		const compiled = CH.compile(CH.activeOrgsByErrorEventsQuery(), {
			startTime: DateTime.makeUnsafe(discoveryStartMs),
		})
		return yield* warehouse
			.crossOrgQuery(systemTenant(routingOrg, SYSTEM_USER_ID), compiled, {
				// Bound the one cross-org scan (no OrgId predicate ⇒ can't prune the
				// primary key): abort server-side at 5s instead of riding the ~30s
				// client timeout when the warehouse is slow.
				profile: "discovery",
				context: "errorActiveOrgsDiscovery",
				justification:
					"enumerate orgs with recent error events so the error-issue sweep skips idle orgs",
			})
			.pipe(
				Effect.map((rows) => {
					const active = new Set<OrgId>(byo)
					for (const row of rows) {
						active.add(row.orgId)
					}
					return { active: active, discovered: byoKnown }
				}),
				Effect.tap(({ active }) =>
					Effect.annotateCurrentSpan({
						"maple.errors.active_orgs": active.size,
						"maple.errors.failed_closed": false,
					}),
				),
				// Cache the freshly-discovered set so a later discovery failure can
				// reuse it instead of fanning out to all known orgs. Best-effort.
				Effect.tap(({ active }) =>
					edgeCache
						.rawPut(
							ACTIVE_ORGS_CACHE_BUCKET,
							ACTIVE_ORGS_CACHE_KEY,
							[...active],
							ACTIVE_ORGS_CACHE_TTL_S,
						)
						.pipe(Effect.ignore),
				),
				// Fail CLOSED on a genuine discovery failure: reuse the last-known active
				// set. Interrupts (isolate teardown) are NOT failures — re-raise them so
				// the tick cancels promptly instead of running the fallback.
				Effect.catchCause((cause) =>
					Cause.hasInterruptsOnly(cause)
						? Effect.interrupt
						: Effect.gen(function* () {
								yield* Effect.logWarning(
									"Error active-org discovery failed; reusing last-known active set",
								).pipe(Effect.annotateLogs({ error: summarizeCause(cause) }))
								const cached = yield* edgeCache
									.rawGet<ReadonlyArray<string>>(
										ACTIVE_ORGS_CACHE_BUCKET,
										ACTIVE_ORGS_CACHE_KEY,
									)
									.pipe(Effect.orElseSucceed(() => Option.none<ReadonlyArray<string>>()))
								const active = new Set<string>(byo)
								for (const orgId of Option.getOrElse(
									cached,
									() => [] as ReadonlyArray<string>,
								)) {
									active.add(orgId)
								}
								yield* Effect.annotateCurrentSpan({
									"maple.errors.active_orgs": active.size,
									"maple.errors.failed_closed": true,
								})
								return { active: active, discovered: false }
							}),
				),
			)
	})

	// Align to the latest completed minute. Per-org cursor leases serialize
	// overlapping cron invocations; the cursor advances atomically with issue,
	// incident, audit-event, and notification-outbox writes.
	const runTick: ErrorsServiceApi["runTick"] = Effect.gen(function* () {
		const nowMs = yield* Clock.currentTimeMillis
		const minuteMs = Num.subtract(nowMs, Num.remainder(nowMs, TICK_MINUTE_MS))
		const cutoffMs = Num.subtract(minuteMs, TICK_INGESTION_LAG_MS)
		const discoveryStartMs = Num.subtract(minuteMs, ERROR_ACTIVE_DISCOVERY_WINDOW_MS)

		const retentionRan =
			Num.remainder(nowMs, Num.multiply(RETENTION_PHASE_PERIOD_MS, RETENTION_PHASE_EVERY_N_TICKS)) <
			RETENTION_PHASE_PERIOD_MS

		// `error_issue_states` and `error_issues` hold hundreds of thousands of rows
		// across a couple dozen orgs, so a plain `SELECT DISTINCT` scanned 160k/270k
		// rows a call — together ~36% of all database CPU. Walk the btree instead.
		// `org_ingest_keys` stays a plain DISTINCT on purpose: it is ~1 row per org,
		// where a loose index scan costs an index descent per row and wins nothing.
		const [stateOrgs, issueOrgs, ingestOrgs] = yield* Effect.all(
			[
				dbExecute((db) => selectDistinctOrgIds(db, ErrorIssueStates)),
				dbExecute((db) => selectDistinctOrgIds(db, ErrorIssues)),
				dbExecute((db) => db.run(PG.from(OrgIngestKeys).select("orgId").distinct())),
			],
			{ concurrency: "unbounded" },
		)
		const knownOrgs = new Set<OrgId>([...stateOrgs, ...issueOrgs, ...Arr.map(ingestOrgs, (r) => r.orgId)])

		const { active: activeOrgs, discovered } = yield* resolveActiveOrgs([...knownOrgs], discoveryStartMs)
		// Stateful orgs still need an evaluation to age issues and resolve incidents,
		// even when discovery suggests a quiet window.
		const withState = new Set<OrgId>([...stateOrgs, ...issueOrgs])
		// Only fresh Tinybird discovery with a known BYO set can defer a read.
		// BYO orgs are in activeOrgs. Idle recovery has its own positive lookup,
		// which may have seen a row that arrived after discovery.
		const quietSince = (org: OrgId) =>
			sharedRollup && discovered && withState.has(org) && !activeOrgs.has(org) ? discoveryStartMs : null
		const isActive = (org: OrgId) => activeOrgs.has(org) || withState.has(org)
		// Everything `processOrg` does for an inactive org is a no-op read: lease
		// expiry, snooze wake-up and stale-incident resolution can only match rows
		// in error_issues / error_issue_states / error_incidents, and an org holding
		// any of those is in `withState` by construction. Visiting the rest cost 5
		// Postgres round-trips each per minute — ~1.6M/day, most of the statement
		// volume on the database — to discover nothing.
		const activeScanOrgs = Arr.filter([...knownOrgs], isActive)
		// Housekeeping for orgs that are not being scanned: a failure here must not
		// cost the active orgs their tick.
		const recoveringOrgs = discovered
			? yield* advanceIdleCursors(
					Arr.filter([...knownOrgs], (org) => !isActive(org)),
					cutoffMs,
					nowMs,
				).pipe(
					Effect.catchCause((cause) =>
						Cause.hasInterruptsOnly(cause)
							? Effect.interrupt
							: Effect.logWarning("Idle error tick cursors were not advanced").pipe(
									Effect.annotateLogs({ error: summarizeCause(cause) }),
									Effect.as([] as ReadonlyArray<OrgId>),
								),
					),
				)
			: []

		const scanOrgs = [...activeScanOrgs, ...recoveringOrgs]

		const emptyResult = {
			issuesTouched: 0,
			incidentsOpened: 0,
			incidentsResolved: 0,
			issuesReopened: 0,
			issuesArchived: 0,
			issuesDeleted: 0,
			leasesExpired: 0,
		}

		// One batched read warms the org warehouse-config memo before the fan-out
		// below, so 4 concurrent fibers do not each miss it cold. Best-effort.
		yield* orgChSettings
			.primeRuntimeConfigs(scanOrgs)
			.pipe(Effect.ignore({ log: "Warn", message: "Failed to prime error tick runtime configs" }))

		const orgFailures = yield* Ref.make(0)
		const results = yield* Effect.forEach(
			scanOrgs,
			(org) =>
				runWarehouseOrgTurn(
					edgeCache,
					org,
					nowMs,
					processOrg(org, cutoffMs, nowMs, retentionRan, quietSince(org)),
					{
						skipped: emptyResult,
						skipMessage: "Skipping org with quarantined warehouse",
						failureMessage: "Error tick failed for org",
						failed: Ref.update(orgFailures, Num.increment).pipe(Effect.as(emptyResult)),
					},
				),
			{ concurrency: 4 },
		)

		const totals = Arr.reduce(results, emptyResult, (acc, r) => ({
			issuesTouched: Num.sum(acc.issuesTouched, r.issuesTouched),
			incidentsOpened: Num.sum(acc.incidentsOpened, r.incidentsOpened),
			incidentsResolved: Num.sum(acc.incidentsResolved, r.incidentsResolved),
			issuesReopened: Num.sum(acc.issuesReopened, r.issuesReopened),
			issuesArchived: Num.sum(acc.issuesArchived, r.issuesArchived),
			issuesDeleted: Num.sum(acc.issuesDeleted, r.issuesDeleted),
			leasesExpired: Num.sum(acc.leasesExpired, r.leasesExpired),
		}))

		// Drain after evaluator transactions commit. If delivery fails, the row is
		// rescheduled with backoff and a future tick retries it.
		yield* processNotificationOutbox()

		// One statement for every org, outside the per-org loop: an abandoned run is
		// rare and the matching set is almost always empty, so paying a round-trip per
		// org to discover that would cost more than the sweep saves.
		const investigationsAbandoned = yield* dbExecute((db) =>
			sweepAbandonedInvestigations(db, nowMs),
		).pipe(Effect.map((rows) => rows.length))
		if (investigationsAbandoned > 0) {
			yield* Effect.logWarning("Failed investigations whose agent pass never returned").pipe(
				Effect.annotateLogs({ count: investigationsAbandoned, budgetMs: STALE_MS }),
			)
		}

		yield* Effect.annotateCurrentSpan({
			"maple.errors.known_orgs": knownOrgs.size,
			"maple.errors.orgs_scanned": scanOrgs.length,
			"maple.errors.org_failures": yield* Ref.get(orgFailures),
			"maple.investigation.abandoned": investigationsAbandoned,
			...totals,
		})

		return {
			orgsProcessed: scanOrgs.length,
			...totals,
			retentionRan,
			investigationsAbandoned,
		}
	}).pipe(Effect.withSpan("ErrorsService.runTick"))

	return { runTick }
})

export class ErrorTick extends Context.Service<ErrorTick>()("@maple/backend/services/ErrorTick", { make }) {}
