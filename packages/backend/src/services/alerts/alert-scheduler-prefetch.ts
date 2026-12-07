import {
	type AlertPersistenceError,
	type AlertRuleId,
	type OrgId,
	UNGROUPED_GROUP_KEY,
} from "@maple/domain/http"
import type { AlertChecksRow } from "@maple/domain/tinybird"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	AlertIncidents,
	type AlertIncidentRow,
	AlertRuleClaims,
	AlertRules,
	AlertRuleStates,
} from "@maple/db/tables"
import {
	Array as Arr,
	Cause,
	Duration,
	Effect,
	Metric,
	MutableHashMap,
	Option,
	Record,
	Ref,
	Result,
} from "effect"
import * as AlertingMetrics from "@maple/backend/observability/AlertingMetrics"
import type { DatabaseApi } from "@maple/backend/platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend/platform/db-execute"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import { ALERTING_SYSTEM_USER_ID, systemTenant } from "@maple/backend/services/auth/system-tenant"
import type { OrganizationFeatureFlagsServiceApi } from "@maple/backend/services/org/OrganizationFeatureFlagsService"
import type { WarehouseQueryServiceApi } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { routingFlowsByRule, selectRoutingFlows, type RoutingFlow } from "./alert-flow-routing"
import { makePersistenceError } from "./alert-persistence"
import type { StoredAlertRuleRow } from "./AlertRuleModel"
import type { AlertRuntimeApi } from "./AlertRuntime"
import {
	decodeOrgIdSync,
	QUIET_AFTER_RESOLVE_CEILING_MS,
	STATE_HEARTBEAT_MS,
	type TickPrefetch,
} from "./alert-service-shared"

// `alert_rules.last_scheduled_at` is still exposed on the API and read by the
// web diagnosis panel, but it is only refreshed this often — the per-minute
// claim itself lives in the unpublished `alert_rule_claims` table so it never
// enters Electric's replication stream. Mirrors STATE_HEARTBEAT_MS.
const SCHEDULER_HEARTBEAT_MS = STATE_HEARTBEAT_MS

/** How long a tick waits on an org's flags before leaving its flows as they are. */
const FLAG_READ_WITHIN = Duration.seconds(2)

// A Worker invocation has six outbound slots. The delivery drain runs beside these POSTs
// with three and Postgres needs one, so a stalled insert never makes a page wait for a slot.
const ALERT_CHECK_INGEST_CONCURRENCY = 2
// A healthy alert_checks POST is under a second; a stalled one is dropped, never retried,
// because a write the warehouse already accepted would be counted twice.
const ALERT_CHECK_INGEST_TIMEOUT = Duration.seconds(5)
// Caps the whole ingest so a warehouse-wide stall across many orgs still ends the tick early.
const ALERT_CHECK_INGEST_BUDGET = Duration.seconds(15)

const EMPTY_INCIDENTS: ReadonlyArray<AlertIncidentRow> = []

const groupCacheKey = (orgId: string, ruleId: string, groupKey: string) =>
	`${orgId}\u0000${ruleId}\u0000${groupKey}`
const ruleCacheKey = (orgId: string, ruleId: string) => `${orgId}\u0000${ruleId}`

/**
 * Set-based Postgres & warehouse primitives for the alert scheduler tick: distributed rule-claim
 * chunking/release, tick-head state & incident prefetch, end-of-tick housekeeping, and batched
 * `alert_checks` audit ingest.
 */
export const makeAlertSchedulerPrefetch = (options: {
	readonly database: DatabaseApi
	readonly runtime: AlertRuntimeApi
	readonly warehouse: WarehouseQueryServiceApi
	readonly featureFlags: OrganizationFeatureFlagsServiceApi
}) => {
	const { database, runtime, warehouse, featureFlags } = options
	const now = runtime.now
	const dbExecute = makeDbExecute(database, "AlertsService", makePersistenceError)

	/**
	 * Rules are claimed a chunk at a time, not one statement per rule.
	 *
	 * This was the single largest cost in the service: 6,127 `INSERT
	 * alert_rule_claims` per hour at p50 1,187ms — 8,155s of wall time, MORE
	 * than every warehouse query in the alerting worker combined (5,388s), to
	 * acquire a lock guarding a query whose own p50 is 393ms. With the rule
	 * loop at concurrency 5 and `MAX_CONNECTIONS` also 5, every slot spent
	 * ~40% of each rule's critical path on the claim alone.
	 *
	 * Chunked rather than one batch for the whole tick, and that is the
	 * correctness constraint, not a tuning knob. `SCHEDULER_LOCK_TTL_MS` is
	 * 30s against a 60s tick interval, and the tick itself runs p50 51s / p95
	 * 85s — so it already overruns its interval and overlaps itself. Claiming
	 * every rule at tick head would date the whole tick's locks from T0: a
	 * rule evaluated at T0+50s would hold a lock that expired at T0+30s, and
	 * the next tick starting at T0+60s would re-claim and evaluate it
	 * CONCURRENTLY. Per-chunk claiming keeps a lock's age bounded by how long
	 * one chunk takes (~10s at this size) instead of by the whole tick, which
	 * preserves the guarantee the per-rule claim gave.
	 *
	 * Both statements still run inside ONE `execute` — under `DatabasePgLive`
	 * the handshake count is what costs, not the statement count.
	 *
	 * The claim: one multi-row `INSERT`, whose `INSERT` arm covers a rule's
	 * first tick. `setWhere` gates each row INDEPENDENTLY, so a loser's
	 * conflict update stays a no-op and `RETURNING` comes back as exactly the
	 * winners — the same row-level CAS as before, one round trip instead of N.
	 *
	 * The heartbeat: `alert_rules.last_scheduled_at` is gated in SQL so it
	 * touches zero rows — and writes no WAL tuple — on the ~4 of every 5 ticks
	 * that fall inside the heartbeat window. It runs only for the claim
	 * winners, and its failure is swallowed so it cannot cost a rule its
	 * evaluation: the claims are already committed by then, and the heartbeat
	 * is cosmetic.
	 */
	const claimRuleChunk = (chunk: ReadonlyArray<StoredAlertRuleRow>, timestamp: number, lockTtlMs: number) =>
		dbExecute((db) =>
			Effect.gen(function* () {
				const claimed = yield* db.run(
					PG.insertInto(AlertRuleClaims)
						.values(
							Arr.map(chunk, (row) => ({
								ruleId: row.id,
								orgId: row.orgId,
								lastScheduledAt: timestamp,
							})),
						)
						.onConflictDoUpdate({
							target: ["ruleId"],
							set: { lastScheduledAt: timestamp },
							where: ($) => $.lastScheduledAt.lt(timestamp - lockTtlMs),
						})
						.returning(($) => ({ id: $.ruleId })),
				)

				const [first, ...rest] = claimed
				if (first === undefined) return claimed

				yield* db
					.run(
						PG.update(AlertRules)
							.set({ lastScheduledAt: timestamp })
							.where(($) => [
								$.id.in_(first.id, ...Arr.map(rest, (row) => row.id)),
								PG.or(
									$.lastScheduledAt.isNull(),
									$.lastScheduledAt.lt(timestamp - SCHEDULER_HEARTBEAT_MS),
								),
							]),
					)
					.pipe(
						Effect.ignore({
							log: "Warn",
							message: "Failed to stamp lastScheduledAt on claimed alert rules",
						}),
					)

				return claimed
			}),
		)

	// Each rule's last claim time, and the query limit failures it has run up.
	const loadClaims = (rows: ReadonlyArray<StoredAlertRuleRow>) =>
		(Arr.isReadonlyArrayEmpty(rows)
			? Effect.succeed([])
			: dbExecute((db) =>
					db.run(
						PG.from(AlertRuleClaims)
							.select("ruleId", "lastScheduledAt", "consecutiveLimitFailures")
							.where(($) => [$.ruleId.in_(...Arr.map(rows, (row) => row.id))]),
					),
				)
		).pipe(
			Effect.map((claims) => ({
				lastClaimedAt: new Map(
					Arr.map(claims, (claim) => [claim.ruleId, claim.lastScheduledAt] as const),
				),
				limitFailures: new Map(
					Arr.map(claims, (claim) => [claim.ruleId, claim.consecutiveLimitFailures] as const),
				),
			})),
		)

	// Expires each claim at the given timestamp (the predicate leaves a newer
	// claim alone), so the next tick finds the rule due and orders it first.
	// Best-effort: an unreleased claim still expires after SCHEDULER_LOCK_TTL_MS.
	const releaseClaims = (claims: ReadonlyArray<{ id: AlertRuleId; timestamp: number }>) =>
		Effect.forEach(
			Record.values(Arr.groupBy(claims, (claim) => String(claim.timestamp))),
			(group) => {
				const [first, ...rest] = group
				return dbExecute((db) =>
					db.run(
						PG.update(AlertRuleClaims)
							.set({ lastScheduledAt: 0 })
							.where(($) => [
								$.ruleId.in_(first.id, ...Arr.map(rest, (claim) => claim.id)),
								$.lastScheduledAt.eq(first.timestamp),
							]),
					),
				)
			},
			{ discard: true },
		).pipe(Effect.ignore({ log: "Warn", message: "Failed to release alert rule claims" }))

	/**
	 * Load the tick's state and open-incident rows in ONE `execute`.
	 *
	 * Two statements, one dial — the handshake is the cost, not the statement
	 * (`ErrorsService.loadOrgTickPreamble`). `orgId` is in both predicates for
	 * the index rather than for correctness: rule ids are globally unique, so
	 * the id list already scopes the read, but without `orgId` neither predicate
	 * can use its leading index column.
	 */
	const loadTickPrefetch = Effect.fnUntraced(function* (rows: ReadonlyArray<StoredAlertRuleRow>) {
		if (Arr.isReadonlyArrayEmpty(rows)) {
			return {
				stateFor: () => null,
				openIncidentFor: () => null,
				openIncidentsForRule: () => EMPTY_INCIDENTS,
				stateKeysForRule: () => [],
				quietFor: () => [],
				quietGroupsForRule: () => [],
				flowsFor: () => [],
			} satisfies TickPrefetch
		}

		const ruleIds = Arr.map(rows, (row) => row.id)
		const orgIds = Arr.dedupe(Arr.map(rows, (row) => row.orgId))

		const { stateRows, incidentRows, quietRows, flowRows } = yield* dbExecute((db) =>
			Effect.all(
				{
					flowRows: Arr.isReadonlyArrayNonEmpty(orgIds)
						? selectRoutingFlows(db, orgIds)
						: Effect.succeed<ReadonlyArray<RoutingFlow>>([]),
					stateRows: db.run(
						PG.from(AlertRuleStates)
							.select()
							.where(($) => [$.orgId.in_(...orgIds), $.ruleId.in_(...ruleIds)]),
					),
					incidentRows: db.run(
						PG.from(AlertIncidents)
							.select()
							.where(($) => [
								$.orgId.in_(...orgIds),
								$.ruleId.in_(...ruleIds),
								$.status.eq("open"),
								// A flow's incident names its trigger rule but belongs to the flow's run.
								$.flowId.isNull(),
							]),
					),
					// Almost always empty, and read off its own partial index.
					quietRows: db.run(
						PG.from(AlertIncidents)
							.select("id", "orgId", "ruleId", "groupKey", "quietSince")
							.where(($) => [
								$.orgId.in_(...orgIds),
								$.ruleId.in_(...ruleIds),
								$.quietSince.isNotNull(),
								$.flowId.isNull(),
							]),
					),
				},
				{ concurrency: "unbounded" },
			),
		)

		const stateByGroup = MutableHashMap.fromIterable(
			Arr.map(
				stateRows,
				(state) => [groupCacheKey(state.orgId, state.ruleId, state.groupKey), state] as const,
			),
		)

		// `groupKey` is nullable on this table. The per-group lookup replaces an
		// `eq(groupKey, …)` predicate, and SQL equality never matches NULL, so a
		// null-keyed incident must not be reachable from it — hence the filterMap.
		// The per-rule grouping below keeps them: its consumer coalesces null to
		// the ungrouped key.
		const incidentByGroup = MutableHashMap.fromIterable(
			Arr.filterMap(incidentRows, (incident) =>
				incident.groupKey === null
					? Result.failVoid
					: Result.succeed([
							groupCacheKey(incident.orgId, incident.ruleId, incident.groupKey),
							incident,
						] as const),
			),
		)

		// A quiet past its ceiling is over, whatever the group has read since.
		const nowMs = yield* now
		const isLapsed = (row: (typeof quietRows)[number]) =>
			row.quietSince !== null && nowMs - row.quietSince >= QUIET_AFTER_RESOLVE_CEILING_MS
		const lapsed = Arr.filter(quietRows, isLapsed)
		const quiet = Arr.filter(quietRows, (row) => !isLapsed(row))
		if (Arr.isReadonlyArrayNonEmpty(lapsed)) {
			const lapsedIds = Arr.map(lapsed, (row) => row.id)
			yield* dbExecute((db) =>
				db.run(
					PG.update(AlertIncidents)
						.set({ quietSince: null })
						.where(($) => [$.orgId.in_(...orgIds), $.id.in_(...lapsedIds)]),
				),
			)
		}
		const quietByGroup = Arr.groupBy(quiet, (row) =>
			groupCacheKey(row.orgId, row.ruleId, row.groupKey ?? UNGROUPED_GROUP_KEY),
		)
		const quietByRule = Arr.groupBy(quiet, (row) => ruleCacheKey(row.orgId, row.ruleId))
		const incidentsByRule = Arr.groupBy(incidentRows, (incident) =>
			ruleCacheKey(incident.orgId, incident.ruleId),
		)
		const stateKeysByRule = Arr.groupBy(stateRows, (state) => ruleCacheKey(state.orgId, state.ruleId))

		// The rollout flag gates the engine too: an org whose flag reads off keeps its rules' own
		// incidents. Flags that cannot be read leave its flows as they are.
		const flowOrgs = Arr.dedupe(Arr.map(flowRows, (flow) => flow.orgId))
		const withdrawnOrgs = yield* Effect.forEach(
			flowOrgs,
			(orgId) =>
				featureFlags
					.known(orgId, FLAG_READ_WITHIN)
					.pipe(
						Effect.map((known) =>
							Option.exists(known, (flags) => !flags.alertFlows) ? [orgId] : [],
						),
					),
			{ concurrency: 8 },
		).pipe(Effect.map((orgs) => new Set(Arr.flatten(orgs))))
		const flowsByRule = routingFlowsByRule(Arr.filter(flowRows, (flow) => !withdrawnOrgs.has(flow.orgId)))
		return {
			flowsFor: (orgId, ruleId) => flowsByRule.get(ruleCacheKey(orgId, ruleId)) ?? [],
			stateFor: (orgId, ruleId, groupKey) =>
				Option.getOrNull(MutableHashMap.get(stateByGroup, groupCacheKey(orgId, ruleId, groupKey))),
			openIncidentFor: (orgId, ruleId, groupKey) =>
				Option.getOrNull(MutableHashMap.get(incidentByGroup, groupCacheKey(orgId, ruleId, groupKey))),
			openIncidentsForRule: (orgId, ruleId) =>
				Record.get(incidentsByRule, ruleCacheKey(orgId, ruleId)).pipe(
					Option.getOrElse(() => EMPTY_INCIDENTS),
				),
			stateKeysForRule: (orgId, ruleId) =>
				Record.get(stateKeysByRule, ruleCacheKey(orgId, ruleId)).pipe(
					Option.match({
						onNone: () => [],
						onSome: (states) => Arr.map(states, (state) => state.groupKey),
					}),
				),
			quietFor: (orgId, ruleId, groupKey) =>
				Arr.map(
					Record.get(quietByGroup, groupCacheKey(orgId, ruleId, groupKey)).pipe(
						Option.getOrElse((): typeof quiet => []),
					),
					(row) => row.id,
				),
			quietGroupsForRule: (orgId, ruleId) =>
				Arr.map(
					Record.get(quietByRule, ruleCacheKey(orgId, ruleId)).pipe(
						Option.getOrElse((): typeof quiet => []),
					),
					(row) => ({ id: row.id, groupKey: row.groupKey ?? UNGROUPED_GROUP_KEY }),
				),
		} satisfies TickPrefetch
	})

	/**
	 * Apply the tick's accumulated `alert_rule_states` housekeeping set-based.
	 *
	 * Replaces two per-rule statements that were each gated to touch zero rows
	 * in steady state — cheap in WAL terms, but still a full dial apiece under
	 * `DatabasePgLive`, every rule, every minute. At most three statements per
	 * tick now, and none at all when nothing evaluated.
	 *
	 * `orgId` is in each predicate for the index, not for correctness: rule ids
	 * are globally unique (`alert_rules.id` is the primary key), so the id lists
	 * already scope these to the right tenant. Without it the predicate could
	 * not use the `(org_id, rule_id, group_key)` primary key at all.
	 *
	 * Best-effort by design. Housekeeping must not fail a tick whose real work —
	 * evaluation, incidents, notifications — has already completed. This does
	 * cost per-rule attribution: a failure here is logged for the tick rather
	 * than recorded against the individual rule as it was when inline.
	 */
	const flushRuleStateHousekeeping = Effect.fnUntraced(function* (
		selfHeal: ReadonlyArray<{
			readonly orgId: OrgId
			readonly ruleId: AlertRuleId
			readonly grouped: boolean
			/** Anomaly and uptime rules only: state rows to drop. They skip the shape self-heal below. */
			readonly staleGroupKeys: ReadonlyArray<string> | undefined
		}>,
		clearError: ReadonlyArray<{
			readonly orgId: OrgId
			readonly ruleId: AlertRuleId
		}>,
		timestamp: number,
		limitFailures: ReadonlyMap<string, number>,
	) {
		const bestEffort = (label: string) => (effect: Effect.Effect<unknown, AlertPersistenceError>) =>
			effect.pipe(
				Effect.tapError((error) =>
					Effect.logWarning(label).pipe(Effect.annotateLogs({ message: error.message })),
				),
				Effect.ignore,
			)

		// Anomaly rules own both a heartbeat row and per-anomaly rows, so they only drop the
		// groups they no longer report. Zero statements unless an anomaly has gone.
		yield* Effect.forEach(
			Arr.filter(selfHeal, (t) => t.staleGroupKeys !== undefined && t.staleGroupKeys.length > 0),
			(target) =>
				dbExecute((db) =>
					db.run(
						PG.deleteFrom(AlertRuleStates).where(($) => [
							$.orgId.eq(target.orgId),
							$.ruleId.eq(target.ruleId),
							$.groupKey.in_(...(target.staleGroupKeys ?? [])),
						]),
					),
				).pipe(bestEffort("Failed to drop state rows for ended anomalies")),
			{ discard: true },
		)
		const keyedRules = Arr.filter(selfHeal, (t) => t.staleGroupKeys === undefined)
		const selfHealOrgIds = Arr.dedupe(Arr.map(keyedRules, (t) => t.orgId))
		// One pass: since Effect 4.0.0 `partition` returns [passes, fails], so the
		// `Result` success arm carries the grouped ids and the failure arm the ungrouped.
		const [groupedRuleIds, ungroupedRuleIds] = Arr.partition(keyedRules, (t) =>
			t.grouped ? Result.succeed(t.ruleId) : Result.fail(t.ruleId),
		)

		// A grouped rule can never legitimately own an ungrouped state row, and
		// an ungrouped rule can never own a grouped one. Two statements because
		// the two shapes need opposite `group_key` predicates.
		if (groupedRuleIds.length > 0) {
			yield* dbExecute((db) =>
				db.run(
					PG.deleteFrom(AlertRuleStates).where(($) => [
						$.orgId.in_(...selfHealOrgIds),
						$.ruleId.in_(...groupedRuleIds),
						$.groupKey.eq(UNGROUPED_GROUP_KEY),
					]),
				),
			).pipe(bestEffort("Failed to self-heal ungrouped state rows for grouped rules"))
		}

		if (ungroupedRuleIds.length > 0) {
			yield* dbExecute((db) =>
				db.run(
					PG.deleteFrom(AlertRuleStates).where(($) => [
						$.orgId.in_(...selfHealOrgIds),
						$.ruleId.in_(...ungroupedRuleIds),
						$.groupKey.neq(UNGROUPED_GROUP_KEY),
					]),
				),
			).pipe(bestEffort("Failed to self-heal grouped state rows for ungrouped rules"))
		}

		// Only rules that evaluated cleanly are listed, so a rule that failed
		// this tick keeps the `lastError` `recordEvaluationFailure` wrote for it.
		if (clearError.length > 0) {
			yield* dbExecute((db) =>
				db.run(
					PG.update(AlertRuleStates)
						.set({ lastError: null, lastErrorKind: null, updatedAt: timestamp })
						.where(($) => [
							$.orgId.in_(...Arr.dedupe(Arr.map(clearError, (t) => t.orgId))),
							$.ruleId.in_(...Arr.map(clearError, (t) => t.ruleId)),
							$.lastError.isNotNull(),
						]),
				),
			).pipe(bestEffort("Failed to clear stored evaluation errors"))
			// A clean check ends a run of query limit failures; only rules that had one are written.
			const [firstReset, ...restReset] = Arr.filter(
				clearError,
				(target) => (limitFailures.get(target.ruleId) ?? 0) > 0,
			)
			if (firstReset !== undefined) {
				yield* dbExecute((db) =>
					db.run(
						PG.update(AlertRuleClaims)
							.set({ consecutiveLimitFailures: 0 })
							.where(($) => [
								$.ruleId.in_(firstReset.ruleId, ...Arr.map(restReset, (t) => t.ruleId)),
								$.consecutiveLimitFailures.gt(0),
							]),
					),
				).pipe(bestEffort("Failed to reset alert rule query limit failures"))
			}
		}
	})

	// One POST per org. Awaited by the tick so the Worker stays alive for the writes; a failed
	// or timed-out POST, or one cut by the budget, drops its rows (Postgres holds the alert state).
	const ingestAlertChecks = Effect.fn("AlertsService.ingestAlertChecks")(function* (
		checks: ReadonlyArray<AlertChecksRow>,
	) {
		const written = yield* Ref.make(0)
		yield* Effect.forEach(
			Record.toEntries(Arr.groupBy(checks, (check) => check.OrgId)),
			([orgId, rows]) =>
				// Not metered to Autumn: internal bookkeeping rows, not customer telemetry.
				warehouse
					.ingest(
						systemTenant(decodeOrgIdSync(orgId), ALERTING_SYSTEM_USER_ID),
						"alert_checks",
						rows,
					)
					.pipe(
						Effect.timeout(ALERT_CHECK_INGEST_TIMEOUT),
						Effect.andThen(Ref.update(written, (n) => n + rows.length)),
						Effect.catchCause((cause) =>
							Cause.hasInterruptsOnly(cause)
								? Effect.interrupt
								: Effect.logWarning("Dropped alert_checks audit rows").pipe(
										Effect.annotateLogs({
											orgId,
											rowCount: rows.length,
											cause: summarizeCause(cause),
										}),
									),
						),
					),
			{ concurrency: ALERT_CHECK_INGEST_CONCURRENCY, discard: true },
		).pipe(
			Effect.timeout(ALERT_CHECK_INGEST_BUDGET),
			Effect.catchCause((cause) =>
				Cause.hasInterruptsOnly(cause)
					? Effect.interrupt
					: Effect.logWarning("alert_checks ingest hit its budget"),
			),
		)
		const droppedCount = checks.length - (yield* Ref.get(written))
		if (droppedCount > 0) {
			yield* Metric.update(AlertingMetrics.alertChecksDroppedTotal, droppedCount)
		}
		yield* Effect.annotateCurrentSpan({
			"maple.alerting.alert_checks_rows": checks.length,
			"maple.alerting.alert_checks_dropped": droppedCount,
		})
		return droppedCount
	})

	return {
		claimRuleChunk,
		loadClaims,
		releaseClaims,
		loadTickPrefetch,
		flushRuleStateHousekeeping,
		ingestAlertChecks,
	} as const
}

export type AlertSchedulerPrefetch = ReturnType<typeof makeAlertSchedulerPrefetch>
