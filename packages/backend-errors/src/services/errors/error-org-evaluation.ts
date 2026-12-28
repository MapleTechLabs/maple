import { randomUUID } from "node:crypto"
import {
	type ActorDocument,
	type ErrorIssueNotFoundError,
	type ErrorIssueTransitionError,
	type ErrorPersistenceError,
	ERROR_INCIDENT_AUTO_RESOLVE_MINUTES,
	ErrorIncidentDocument,
	ErrorIssueDocument,
	ErrorIssueEventId as ErrorIssueEventIdSchema,
	type ErrorIssueId,
	type OrgId,
} from "@maple/domain/http"
import { FINGERPRINT_VERSION } from "@maple/domain/tinybird/fingerprint"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	Actors,
	ErrorIncidents,
	ErrorNotificationDeliveries,
	ErrorFingerprintCandidates,
	ErrorIssues,
	ErrorIssueEvents,
	ErrorIssueFingerprints,
	ErrorIssuePullRequests,
	type ErrorIssueRow,
	ErrorIssueStates,
	ErrorIssueVerifications,
	ErrorNotificationPolicies,
	ErrorTickStates,
} from "@maple/db/tables"
import { CH } from "@maple/query-engine"
import {
	Array as Arr,
	Clock,
	DateTime,
	Duration,
	Effect,
	Option,
	Record as Rec,
	Schema,
	Number as Num,
} from "effect"
import { maybeEnqueueTriage } from "@maple/backend-errors/ai-triage-enqueue"
import {
	loadOrgGrouping,
	resolveGroupingSiblings,
	warehouseGroupingReads,
} from "@maple/backend-errors/grouping-keys"
import { SYSTEM_WORKFLOW_MOVES } from "@maple/domain/error-issue-lifecycle"
import {
	EarlyPromotionsPerDay,
	isErrorTickClaimLost,
	persistErrorTickWindow,
} from "@maple/backend-errors/error-tick-persistence"
import { InvestigationStarter } from "@maple/backend-errors/InvestigationStarter"
import { toPgText } from "@maple/backend-platform/pg-text"
import { SYSTEM_ERRORS_AGENT_NAME } from "@maple/domain/system-agents"
import { InvestigationAlertHooks } from "@maple/backend-errors/investigation-alert-hooks"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { Env } from "@maple/backend-platform/Env"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { StackSymbolicator } from "@maple/backend-errors/sourcemaps/StackSymbolicator"
import { actorRowToDocument, ErrorActorsService } from "./ErrorActorsService"
import { ErrorIssueWorkflowService } from "./ErrorIssueWorkflowService"
import { IssueFixVerificationService } from "./IssueFixVerificationService"
import { ErrorPolicyService, notificationPolicyRouting } from "./ErrorPolicyService"
import { type ErrorEnvironmentObservation, mergeEnvironmentObservations } from "./error-notification-routing"
import { describeCause, makeErrorDatabaseExecute, makePersistenceError } from "./error-persistence"
import { issueFingerprintHashes } from "./issue-fingerprints"
import { NOTIFICATION_DELIVERY_RETENTION_DAYS } from "./error-tick-types"
import { systemTenant } from "@maple/backend-core/auth/system-tenant"
import { SYSTEM_USER_ID, TICK_MINUTE_MS, TICK_MAX_WINDOW_MS } from "./error-tick-window"

const decodeErrorIssueIdSync = Schema.decodeUnknownSync(ErrorIssueDocument.fields.id)
const decodeErrorIncidentIdSync = Schema.decodeUnknownSync(ErrorIncidentDocument.fields.id)
const decodeEventIdSync = Schema.decodeUnknownSync(ErrorIssueEventIdSchema)
const TICK_BOOTSTRAP_WINDOW_MS = Num.multiply(2, TICK_MINUTE_MS)

/** Time alone does not bound work: fingerprint cardinality can explode inside a
 * single minute (a UUID leaking into an exception message). Above this many
 * fingerprints the window is halved and rescanned before anything is applied. */
const TICK_MAX_WINDOW_ROWS = 20_000

/** Halving floor. The rollup is minute-grain, so a one-minute window is
 * indivisible — below that, splitting cannot shed rows. */
const TICK_MAX_WINDOW_SPLITS = 4
const TICK_CLAIM_TTL_MS = Num.multiply(5, TICK_MINUTE_MS)

/**
 * How long a fingerprint may sit below the promotion threshold before it is
 * forgotten. Only an org past its early-promotion budget leaves fingerprints
 * waiting here, so a week lets an error that recurs a few times a week still
 * become an issue there, while one-off storm noise is still dropped.
 */
export const CANDIDATE_RETENTION_MS = Duration.toMillis(Duration.days(7))
const RESOLVED_RETENTION_DAYS = 14
const ARCHIVED_RETENTION_DAYS = 90

/** Outbox rows pruned per org per retention run. */
export const NOTIFICATION_DELIVERY_PRUNE_BATCH = 1000
const DAY_MS = Duration.toMillis(Duration.days(1))

/** The deployment environment of Maple's own pull request previews. */
const MAPLE_PREVIEW_ENV = /^pr-\d+$/

/** How long a pre-bump issue may go unseen before retention retires it; the tick re-keys live ones. */
const FINGERPRINT_BUMP_GRACE_MS = Num.multiply(7, DAY_MS)

export const makeErrorOrgEvaluation = Effect.gen(function* () {
	const database = yield* Database
	const internalOrgId = Option.getOrUndefined((yield* Env).MAPLE_INTERNAL_ORG_ID)
	const actorService = yield* ErrorActorsService
	const workflow = yield* ErrorIssueWorkflowService
	const policies = yield* ErrorPolicyService
	const fixVerification = yield* IssueFixVerificationService
	const defaultPolicy = policies.defaultNotificationPolicy
	const warehouse = yield* WarehouseQueryService
	const earlyPromotionsPerDay = yield* EarlyPromotionsPerDay
	// Starts the investigation agent when an incident opens (org opt-in).
	const starter = yield* InvestigationStarter
	const alertHooks = yield* InvestigationAlertHooks
	// Grouping keys read source-mapped frames where the host binds the source map bucket.
	const symbolicator = yield* Effect.serviceOption(StackSymbolicator)

	const newErrorIssueId = () => decodeErrorIssueIdSync(randomUUID())
	const newErrorIncidentId = () => decodeErrorIncidentIdSync(randomUUID())
	const newEventId = () => decodeEventIdSync(randomUUID())

	const dbExecute = makeErrorDatabaseExecute(database, "ErrorsService")
	const { ensureSystemActor } = actorService
	const { requireIssue, recordEvent, applyTransition } = workflow

	/**
	 * The four unconditional reads at the head of every per-org tick, in ONE
	 * `Database.execute`: one span and one retry boundary for the group. The
	 * invocation's pool is reused across executes (`docs/persistence.md`), so
	 * the batching no longer saves a handshake per read.
	 *
	 * The stale-incident sweep is deliberately NOT batched in here: it has to
	 * observe the `last_triggered_at` writes the fingerprint loop makes, so
	 * prefetching it would auto-resolve incidents this same tick re-triggered.
	 */
	const loadOrgTickPreamble = Effect.fn("ErrorsService.loadOrgTickPreamble")(function* (
		orgId: OrgId,
		nowMs: number,
	) {
		return yield* dbExecute((db) =>
			Effect.gen(function* () {
				const actorRows = yield* db.run(
					PG.from(Actors)
						.select()
						.where(($) => [
							$.orgId.eq(orgId),
							$.type.eq("agent"),
							$.agentName.eq(SYSTEM_ERRORS_AGENT_NAME),
						])
						.limit(1),
				)
				const policyRows = yield* db.run(
					PG.from(ErrorNotificationPolicies)
						.select()
						.where(($) => [$.orgId.eq(orgId)])
						.limit(1),
				)
				const expiredLeases = yield* db.run(
					PG.from(ErrorIssues)
						.select()
						.where(($) => [
							$.orgId.eq(orgId),
							$.leaseExpiresAt.isNotNull(),
							$.leaseExpiresAt.lt(nowMs),
						]),
				)
				// Wake up wontfix issues whose snooze has elapsed, so that new events
				// observed in this tick are treated as regressions rather than skipped.
				const wakeCandidates = yield* db.run(
					PG.from(ErrorIssues)
						.select()
						.where(($) => [
							$.orgId.eq(orgId),
							$.workflowState.in_(...SYSTEM_WORKFLOW_MOVES.wake.from),
							$.snoozeUntil.isNotNull(),
							// Strict, unlike the `<=` every other snooze check uses (see `snoozeHolds`).
							$.snoozeUntil.lt(nowMs),
						]),
				)
				return {
					actorRow: actorRows[0] ?? null,
					policyRow: policyRows[0] ?? null,
					expiredLeases,
					wakeCandidates,
				}
			}),
		)
	})

	/**
	 * Skip a system transition that lost to a concurrent move (it is only ever attempted from a
	 * state where the move is legal, so a refusal is the race), and keep ticking.
	 */
	const skipLostTransition =
		(issueId: ErrorIssueId, via: string) =>
		<A>(
			effect: Effect.Effect<
				A,
				ErrorPersistenceError | ErrorIssueNotFoundError | ErrorIssueTransitionError
			>,
		) =>
			effect.pipe(
				Effect.catchTag("@maple/http/errors/ErrorIssueTransitionError", (error) =>
					Effect.logInfo("Skipped a tick transition another writer beat").pipe(
						Effect.annotateLogs({ issueId, via, message: error.message }),
						Effect.as(undefined),
					),
				),
			)

	const expireLeasesForOrg = Effect.fn("ErrorsService.expireLeases")(function* (
		orgId: OrgId,
		nowMs: number,
		expired: ReadonlyArray<ErrorIssueRow>,
		systemActor: ActorDocument,
	) {
		yield* Effect.forEach(expired, (row) =>
			Effect.gen(function* () {
				const prevActorId = row.leaseHolderActorId
				// Still expired: a heartbeat committed since the preamble read keeps the lease.
				const cleared = yield* dbExecute((db) =>
					db.run(
						PG.update(ErrorIssues)
							.set({
								leaseHolderActorId: null,
								leaseExpiresAt: null,
								claimedAt: null,
								updatedAt: nowMs,
							})
							.where(($) => [$.orgId.eq(orgId), $.id.eq(row.id), $.leaseExpiresAt.lt(nowMs)])
							.returning("id"),
					),
				)
				if (cleared.length === 0) return
				yield* recordEvent(orgId, row.id, systemActor.id, "lease_expired", {
					payload: { previousHolderActorId: prevActorId },
					timestamp: nowMs,
				})
				// Only an issue still `in_progress` drops back to `todo`; one the holder already moved
				// on (to review, verifying, triage) keeps its new state, and so does one a new holder
				// claimed after the clear above (guarded on the lease still being empty).
				const refreshed = yield* requireIssue(orgId, row.id)
				if (refreshed.workflowState === "in_progress" && refreshed.leaseHolderActorId === null) {
					yield* applyTransition(orgId, systemActor.id, refreshed, "todo", {
						payload: { viaLeaseExpiry: true },
						timestamp: nowMs,
						unleased: true,
					}).pipe(skipLostTransition(row.id, "lease_expiry"))
				}
			}),
		)
		return expired.length
	})

	const claimTickWindow = Effect.fn("ErrorsService.claimTickWindow")(function* (
		orgId: OrgId,
		cutoffMs: number,
		nowMs: number,
	) {
		const claimToken = randomUUID()
		const initialProcessedThrough = Num.subtract(cutoffMs, TICK_BOOTSTRAP_WINDOW_MS)
		const claim = yield* dbExecute((db) =>
			Effect.gen(function* () {
				// `for update skip locked` is what makes the TTL a crash-recovery
				// mechanism rather than a deadline. `persistErrorTickWindow` holds this
				// row locked for the life of its transaction, so a legitimately slow
				// apply is skipped here instead of being stolen and rolled back at its
				// checkpoint — the retry-forever loop that stalls an org permanently.
				// Only a dead worker leaves the row unlocked with a lapsed lease.
				const claimable = PG.from(ErrorTickStates)
					.select("orgId")
					.where(($) => [
						$.orgId.eq(orgId),
						$.processedThrough.lt(cutoffMs),
						PG.or($.claimExpiresAt.isNull(), $.claimExpiresAt.lte(nowMs)),
					])
					.forUpdate({ skipLocked: true })

				const claimCursor = db.run(
					PG.update(ErrorTickStates)
						.set({
							claimToken,
							claimExpiresAt: Num.sum(nowMs, TICK_CLAIM_TTL_MS),
							updatedAt: nowMs,
						})
						.where(($) => [PG.inSubquery($.orgId, claimable)])
						.returning("processedThrough", "bootstrapCompleted"),
				)
				const claimed = yield* claimCursor
				if (claimed.length > 0) return claimed
				// Nothing claimed: held, already current, or an org's first tick. Only the last creates a row.
				const created = yield* db.run(
					PG.insertInto(ErrorTickStates)
						.values({
							orgId,
							processedThrough: initialProcessedThrough,
							bootstrapCompleted: false,
							claimToken: null,
							claimExpiresAt: null,
							updatedAt: nowMs,
						})
						.onConflictDoNothing({ target: ["orgId"] })
						.returning("orgId"),
				)
				return created.length === 0 ? claimed : yield* claimCursor
			}),
		)
		const row = claim[0]
		if (row === undefined) return null
		const windowStartMs = row.processedThrough
		return {
			claimToken,
			isBootstrap: !row.bootstrapCompleted,
			windowStartMs,
			windowEndMs: Num.min(Num.sum(windowStartMs, TICK_MAX_WINDOW_MS), cutoffMs),
		}
	})

	const releaseTickClaim = (orgId: OrgId, claimToken: string, nowMs: number) =>
		dbExecute((db) =>
			db.run(
				PG.update(ErrorTickStates)
					.set({ claimToken: null, claimExpiresAt: null, updatedAt: nowMs })
					.where(($) => [$.orgId.eq(orgId), $.claimToken.eq(claimToken)]),
			),
		).pipe(Effect.ignore({ log: "Warn", message: "Failed to release error tick claim" }))

	const processOrg = Effect.fn("ErrorsService.processOrg")(function* (
		orgId: OrgId,
		cutoffMs: number,
		nowMs: number,
		runRetention: boolean,
		quietSinceMs: number | null,
	) {
		yield* Effect.annotateCurrentSpan({ orgId, "maple.errors.run_retention": runRetention })
		const tickWindow = yield* claimTickWindow(orgId, cutoffMs, nowMs)
		if (!tickWindow) {
			return {
				issuesTouched: 0,
				incidentsOpened: 0,
				incidentsResolved: 0,
				issuesReopened: 0,
				issuesArchived: 0,
				issuesDeleted: 0,
				leasesExpired: 0,
			}
		}
		const { windowStartMs } = tickWindow
		yield* Effect.annotateCurrentSpan({ windowStartMs, windowEndMs: tickWindow.windowEndMs })
		const tenant = systemTenant(orgId, SYSTEM_USER_ID)
		const preamble = yield* loadOrgTickPreamble(orgId, nowMs).pipe(
			Effect.onError(() => releaseTickClaim(orgId, tickWindow.claimToken, nowMs)),
		)
		// The actor exists after an org's first tick, so the insert path is a
		// once-per-org cost rather than a per-tick round-trip.
		const systemActor =
			preamble.actorRow !== null
				? actorRowToDocument(preamble.actorRow)
				: yield* ensureSystemActor(orgId).pipe(
						Effect.onError(() => releaseTickClaim(orgId, tickWindow.claimToken, nowMs)),
					)
		const policy = preamble.policyRow ?? defaultPolicy(orgId, nowMs)

		// Most ticks expire nothing, so the call and its span wait for a lease.
		const leasesExpired = Arr.isReadonlyArrayNonEmpty(preamble.expiredLeases)
			? yield* expireLeasesForOrg(orgId, nowMs, preamble.expiredLeases, systemActor).pipe(
					Effect.onError(() => releaseTickClaim(orgId, tickWindow.claimToken, nowMs)),
				)
			: 0

		const woken = yield* Effect.forEach(preamble.wakeCandidates, (row) =>
			applyTransition(orgId, systemActor.id, row, SYSTEM_WORKFLOW_MOVES.wake.to, {
				payload: { viaSnoozeWakeup: true },
				timestamp: nowMs,
				snoozeElapsedBy: nowMs,
			}).pipe(
				Effect.as(true),
				skipLostTransition(row.id, "snooze_wakeup"),
				Effect.map((applied) => applied === true),
			),
		).pipe(Effect.onError(() => releaseTickClaim(orgId, tickWindow.claimToken, nowMs)))
		const issuesReopened = Arr.filter(woken, (applied) => applied).length

		const scanWindow = (endMs: number) =>
			Effect.gen(function* () {
				const tickParams = {
					orgId,
					startTime: DateTime.makeUnsafe(windowStartMs),
					endTime: DateTime.makeUnsafe(endMs),
				}
				const issuesCompiled = tickWindow.isBootstrap
					? CH.compile(CH.errorTickBootstrapIssuesQuery(), tickParams)
					: CH.compile(CH.errorTickIssuesQuery(), tickParams)
				return yield* warehouse
					.compiledQuery(tenant, issuesCompiled, {
						profile: "aggregation",
						context: "errorIssuesScan",
					})
					.pipe(
						Effect.mapError(makePersistenceError),
						Effect.onError(() => releaseTickClaim(orgId, tickWindow.claimToken, nowMs)),
					)
			})

		// Shed rows before the transaction rather than after it fails. A catch-up
		// window, or one minute of a fingerprint-cardinality explosion, can carry
		// far more fingerprints than an apply should hold open at once; halving the
		// window and rescanning costs one extra warehouse query and leaves the
		// remainder for the next cron. Steady state is a single minute and never
		// enters the loop.
		type ScanWindow = ReturnType<typeof scanWindow>
		type ShedWindow = {
			readonly windowEndMs: number
			readonly issuesRaw: Effect.Success<ScanWindow>
			readonly splits: number
		}
		const shedWindow = (state: ShedWindow): Effect.Effect<ShedWindow, Effect.Error<ScanWindow>> => {
			if (state.issuesRaw.length <= TICK_MAX_WINDOW_ROWS || state.splits >= TICK_MAX_WINDOW_SPLITS) {
				return Effect.succeed(state)
			}
			const widthMinutes = Num.round(
				Num.divideUnsafe(Num.subtract(state.windowEndMs, windowStartMs), TICK_MINUTE_MS),
				0,
			)
			if (widthMinutes <= 1) return Effect.succeed(state)
			const nextEndMs = Num.sum(
				windowStartMs,
				Num.multiply(Num.round(Num.divideUnsafe(widthMinutes, 2), 0), TICK_MINUTE_MS),
			)
			return scanWindow(nextEndMs).pipe(
				Effect.flatMap((issuesRaw) =>
					shedWindow({ windowEndMs: nextEndMs, issuesRaw, splits: Num.increment(state.splits) }),
				),
			)
		}
		// Discovery is a scheduling hint, never a watermark. Coalesce quiet minutes
		// behind the unchanged cursor. A newly active org reads the whole pending
		// range, and even persistent false negatives force a read at five minutes.
		const covered = quietSinceMs !== null && !tickWindow.isBootstrap && windowStartMs >= quietSinceMs
		const scanAtMs = yield* Clock.currentTimeMillis
		if (
			covered &&
			!runRetention &&
			Num.subtract(scanAtMs, nowMs) < TICK_MINUTE_MS &&
			Num.subtract(tickWindow.windowEndMs, windowStartMs) < TICK_MAX_WINDOW_MS
		) {
			// A later tick may clear a finite snooze before reading this window.
			// Scan now while suppression still applies. Also scan before resolving
			// an incident, since a late occurrence can keep it open.
			const finiteSnooze = PG.from(ErrorIssues)
				.select("id")
				.where(($) => [
					$.orgId.eq(orgId),
					$.workflowState.in_(...SYSTEM_WORKFLOW_MOVES.wake.from),
					$.snoozeUntil.isNotNull(),
				])
			const staleBefore = Num.subtract(
				tickWindow.windowEndMs,
				Num.multiply(ERROR_INCIDENT_AUTO_RESOLVE_MINUTES, TICK_MINUTE_MS),
			)
			const due = PG.from(ErrorIncidents)
				.select("id")
				.where(($) => [$.orgId.eq(orgId), $.status.eq("open"), $.lastTriggeredAt.lt(staleBefore)])
			const deferred = yield* dbExecute((db) =>
				db.run(
					PG.update(ErrorTickStates)
						.set({ claimToken: null, claimExpiresAt: null, updatedAt: nowMs })
						.where(($) => [
							$.orgId.eq(orgId),
							$.claimToken.eq(tickWindow.claimToken),
							PG.not(PG.exists(finiteSnooze)),
							PG.not(PG.exists(due)),
						])
						.returning("orgId"),
				),
			).pipe(Effect.onError(() => releaseTickClaim(orgId, tickWindow.claimToken, nowMs)))
			if (deferred.length > 0) {
				yield* Effect.annotateCurrentSpan("maple.errors.scan_deferred", true)
				return {
					issuesTouched: 0,
					incidentsOpened: 0,
					incidentsResolved: 0,
					issuesReopened,
					issuesArchived: 0,
					issuesDeleted: 0,
					leasesExpired,
				}
			}
		}
		const initialRows = yield* scanWindow(tickWindow.windowEndMs)
		const { windowEndMs, issuesRaw, splits } = yield* shedWindow({
			windowEndMs: tickWindow.windowEndMs,
			issuesRaw: initialRows,
			splits: 0,
		})
		if (issuesRaw.length > TICK_MAX_WINDOW_ROWS) {
			// An indivisible minute over the cap. Applying it is still the right
			// call — skipping would lose the window — but it is a fingerprinting
			// problem, not a load problem, and it should be visible as one.
			yield* Effect.logWarning("Error tick window exceeds row cap at minimum width").pipe(
				Effect.annotateLogs({
					orgId,
					windowStartMs,
					windowEndMs,
					fingerprints: issuesRaw.length,
					cap: TICK_MAX_WINDOW_ROWS,
				}),
			)
		}
		yield* Effect.annotateCurrentSpan({
			windowEndMs,
			"maple.errors.window_splits": splits,
			"maple.errors.scan_deferred": false,
			"maple.errors.discovery_mismatch": covered && initialRows.length > 0,
			"maple.errors.scan_fingerprints": issuesRaw.length,
		})

		// Every display string crosses from ClickHouse bytes into Postgres text
		// here — the one place to strip what Postgres refuses (`PgText` in `pg-text.ts`).
		const rows = Arr.map(issuesRaw, (raw) => ({
			fingerprintHash: raw.fingerprintHash,
			serviceName: toPgText(raw.serviceName),
			exceptionType: toPgText(raw.exceptionType),
			exceptionMessage: toPgText(raw.exceptionMessage),
			errorLabel: toPgText(raw.errorLabel),
			topFrame: toPgText(raw.topFrame),
			// The warehouse returns every distinct build seen for the fingerprint in
			// the window; an older cluster that predates the column returns nothing.
			serviceVersions: Arr.isArray(raw.serviceVersions)
				? Arr.filter(
						Arr.map(raw.serviceVersions, (version) => String(version)),
						(version) => version !== "",
					)
				: [],
			count: raw.count,
			firstSeenMs: DateTime.toEpochMillis(raw.firstSeen),
			lastSeenMs: DateTime.toEpochMillis(raw.lastSeen),
		}))

		// The hash a fingerprint version bump replaced, so the issue it belonged to carries
		// over. Without it a bump only opens new issues; that is the cost of a failed read.
		const lineage =
			rows.length === 0
				? []
				: yield* warehouse
						.compiledQuery(
							tenant,
							CH.compile(
								CH.errorFingerprintLineageQuery({
									fingerprintHashes: Arr.map(rows, (row) => row.fingerprintHash),
								}),
								{
									orgId,
									// Lineage rows are stamped with their minute; a window can start mid-minute.
									startTime: DateTime.makeUnsafe(
										Num.subtract(
											windowStartMs,
											Num.remainder(windowStartMs, TICK_MINUTE_MS),
										),
									),
									endTime: DateTime.makeUnsafe(windowEndMs),
								},
							),
							{ profile: "list", context: "errorFingerprintLineage" },
						)
						.pipe(
							Effect.catch((error) =>
								Effect.as(
									Effect.logWarning("Error tick lineage read failed").pipe(
										Effect.annotateLogs({ orgId, cause: error.message }),
									),
									[],
								),
							),
						)
		const previousByHash = Arr.groupBy(lineage, (row) => row.fingerprintHash)

		// Hashes sharing a grouping key are one issue (`grouping-keys.ts`). Keying a new hash
		// reads one sample from the window and its span. A failed read of the org's rules
		// groups nothing this window: keying under no rules could fold what the rules keep apart.
		const orgGrouping = yield* dbExecute((db) => loadOrgGrouping(db, orgId)).pipe(
			Effect.asSome,
			Effect.catch((error) =>
				Effect.as(
					Effect.logWarning("Error tick grouping rules read failed").pipe(
						Effect.annotateLogs({ orgId, cause: describeCause(error) }),
					),
					Option.none(),
				),
			),
		)
		const groupedByHash = Option.isNone(orgGrouping)
			? new Map<string, ReadonlyArray<string>>()
			: yield* resolveGroupingSiblings(
					dbExecute,
					warehouseGroupingReads(
						warehouse,
						tenant,
						orgId,
						{ startMs: windowStartMs, endMs: windowEndMs },
						"errorGrouping",
						symbolicator,
					),
					{
						orgId,
						hashes: Arr.map(rows, (row) => row.fingerprintHash),
						nowMs,
						grouping: orgGrouping.value,
						lineage: new Map(
							Arr.map(Rec.toEntries(previousByHash), ([hash, entries]) => [
								hash,
								Arr.map(entries, (entry) => entry.previousFingerprintHash),
							]),
						),
					},
				)

		const routing = notificationPolicyRouting(policy)

		// Query ClickHouse for triggering deployment environments for any fingerprint that does
		// not already have a dispatched open incident, independently of open-time notification
		// flags so later resolve notifications still have the incident's recorded environments,
		// and so an incident that opened outside scope (e.g. QA) can still notify if it hits
		// an in-scope environment (e.g. production) while open.
		const environmentsByHash = new Map<string, ReadonlyArray<ErrorEnvironmentObservation>>()
		if (rows.length > 0) {
			const allHashes = Arr.dedupe(Arr.map(rows, (row) => row.fingerprintHash))
			const openHashes = yield* dbExecute((db) =>
				Effect.forEach(Arr.chunksOf(allHashes, 500), (chunk) =>
					Effect.all([
						db.run(
							PG.from(ErrorIssues)
								.innerJoin(ErrorIssueStates, "state", (issue, state) =>
									PG.and(state.orgId.eq(issue.orgId), state.issueId.eq(issue.id)),
								)
								.innerJoin(ErrorIncidents, "incident", (issue, incident) =>
									PG.and(
										incident.orgId.eq(issue.orgId),
										incident.id.eq(issue.state.openIncidentId),
									),
								)
								.select(($) => ({ fingerprintHash: $.fingerprintHash }))
								.where(($) => [
									$.orgId.eq(orgId),
									$.kind.eq("error"),
									$.fingerprintHash.in_(...chunk),
									$.state.openIncidentId.isNotNull(),
									$.incident.notificationDispatched.eq(true),
								]),
						),
						db.run(
							PG.from(ErrorIssueFingerprints)
								.innerJoin(ErrorIssueStates, "state", (alias, state) =>
									PG.and(state.orgId.eq(alias.orgId), state.issueId.eq(alias.issueId)),
								)
								.innerJoin(ErrorIncidents, "incident", (alias, incident) =>
									PG.and(
										incident.orgId.eq(alias.orgId),
										incident.id.eq(alias.state.openIncidentId),
									),
								)
								.select(($) => ({ fingerprintHash: $.fingerprintHash }))
								.where(($) => [
									$.orgId.eq(orgId),
									$.fingerprintHash.in_(...chunk),
									$.state.openIncidentId.isNotNull(),
									$.incident.notificationDispatched.eq(true),
								]),
						),
					]).pipe(
						Effect.map(([primaryOpen, aliasOpen]) => [
							...Arr.map(primaryOpen, (row) => row.fingerprintHash),
							...Arr.map(aliasOpen, (row) => row.fingerprintHash),
						]),
					),
				).pipe(Effect.map((lists) => new Set(Arr.flatten(lists)))),
			).pipe(
				Effect.catch((error) =>
					Effect.as(
						Effect.logWarning("Error tick open-incident prefilter failed").pipe(
							Effect.annotateLogs({ orgId, cause: describeCause(error) }),
						),
						new Set<string>(),
					),
				),
			)
			const candidateHashes = Arr.filter(allHashes, (hash) => !openHashes.has(hash))
			if (candidateHashes.length > 0) {
				const envRows = yield* Effect.forEach(Arr.chunksOf(candidateHashes, 500), (chunk) =>
					warehouse
						.compiledQuery(
							tenant,
							CH.compile(CH.errorTickEnvironmentsQuery({ fingerprintHashes: chunk }), {
								orgId,
								startTime: DateTime.makeUnsafe(windowStartMs),
								endTime: DateTime.makeUnsafe(windowEndMs),
							}),
							{ profile: "list", context: "errorTickEnvironments" },
						)
						.pipe(
							Effect.catch((error) =>
								Effect.as(
									Effect.logWarning("Error tick environment read failed").pipe(
										Effect.annotateLogs({ orgId, cause: error.message }),
									),
									[],
								),
							),
						),
				).pipe(Effect.map(Arr.flatten))
				for (const raw of envRows) {
					const observation: ErrorEnvironmentObservation = {
						deploymentEnv: toPgText(raw.deploymentEnv),
						count: raw.count,
						serviceVersions: Arr.isArray(raw.serviceVersions)
							? Arr.filter(
									Arr.map(raw.serviceVersions, (version) => String(version)),
									(version) => version !== "",
								)
							: [],
					}
					const prior = environmentsByHash.get(raw.fingerprintHash) ?? []
					environmentsByHash.set(
						raw.fingerprintHash,
						mergeEnvironmentObservations(prior, [observation]),
					)
				}
			}
		}

		// Maple's own previews report to its production org, where one broken pull request opened dozens
		// of issues. Customers' previews still open theirs; so does an error whose environment is unknown.
		const reportable =
			orgId === internalOrgId
				? Arr.filter(rows, (row) => {
						const environments = environmentsByHash.get(row.fingerprintHash) ?? []
						return (
							environments.length === 0 ||
							!Arr.every(environments, ({ deploymentEnv }) =>
								MAPLE_PREVIEW_ENV.test(deploymentEnv),
							)
						)
					})
				: rows
		yield* Effect.annotateCurrentSpan(
			"maple.errors.preview_fingerprints_skipped",
			Num.subtract(rows.length, reportable.length),
		)

		const persistence = yield* dbExecute((db) =>
			persistErrorTickWindow(db, {
				orgId,
				actorId: systemActor.id,
				rows: Arr.map(reportable, (row) => ({
					fingerprintHash: row.fingerprintHash,
					previousFingerprintHashes: Arr.map(
						previousByHash[row.fingerprintHash] ?? [],
						(entry) => entry.previousFingerprintHash,
					),
					groupedFingerprintHashes: groupedByHash.get(row.fingerprintHash) ?? [],
					serviceName: row.serviceName,
					exceptionType: row.exceptionType,
					exceptionMessage: row.exceptionMessage,
					errorLabel: row.errorLabel,
					topFrame: row.topFrame,
					serviceVersions: row.serviceVersions,
					environmentObservations: environmentsByHash.get(row.fingerprintHash) ?? [],
					count: row.count,
					firstSeenMs: row.firstSeenMs,
					lastSeenMs: row.lastSeenMs,
				})),
				policy,
				destinationIds: routing.destinationIds,
				environmentRoutes: routing.environmentRoutes,
				notificationScope: routing.scope,
				windowEndMs,
				autoResolveMinutes: ERROR_INCIDENT_AUTO_RESOLVE_MINUTES,
				claimToken: tickWindow.claimToken,
				earlyPromotionsPerDay,
				groupingDigest: Option.isNone(orgGrouping) ? "" : orgGrouping.value.digest,
				makeIssueId: newErrorIssueId,
				makeIncidentId: newErrorIncidentId,
				makeEventId: newEventId,
			}),
		).pipe(
			Effect.tapError((error) =>
				// A lost claim now means the worker stalled past the crash-recovery
				// TTL — the cursor row lock rules out an ordinary steal. Surface it as
				// its own signal so a recurring stall is distinguishable from a
				// warehouse or database failure.
				isErrorTickClaimLost(error)
					? Effect.logError("Error tick lost its cursor claim before commit").pipe(
							Effect.annotateLogs({
								orgId,
								windowStartMs,
								windowEndMs,
								fingerprints: rows.length,
								claimTtlMs: TICK_CLAIM_TTL_MS,
							}),
						)
					: Effect.void,
			),
			Effect.tapError(() => releaseTickClaim(orgId, tickWindow.claimToken, nowMs)),
			// The window's own failures reach here as themselves; the tick's contract
			// is the persistence error, which is what they rolled the window back as before.
			Effect.catchTags({
				"@maple/backend/services/ErrorTickClaimLostError": (error) =>
					Effect.fail(makePersistenceError(error)),
				"@maple/backend/services/ErrorTickUpsertMissingRowError": (error) =>
					Effect.fail(makePersistenceError(error)),
			}),
		)

		// Post-merge refutation. An issue sitting in `verifying` has a merged fix and
		// a running quiet window; an occurrence in this window from a build that was
		// NOT already running when the fix merged says the fix did not work. That is
		// a decisive answer, available right here from data the tick already read, so
		// it short-circuits the wait and the agent pass entirely.
		//
		// Same membership predicate as `isRegression`, and deliberately scoped by a
		// query rather than folded into `persistErrorTickWindow`: it must observe the
		// committed window, and it touches only the handful of issues in `verifying`.
		if (rows.length > 0) {
			const verifyingIssues = yield* dbExecute((db) =>
				db.run(
					PG.from(ErrorIssues)
						.select("id", "fingerprintHash")
						.where(($) => [$.orgId.eq(orgId), $.workflowState.eq("verifying")]),
				),
			)
			if (verifyingIssues.length > 0) {
				const ownedByIssue = yield* dbExecute((db) =>
					issueFingerprintHashes(db, orgId, verifyingIssues),
				)
				const observationsByFingerprint = new Map(Arr.map(rows, (row) => [row.fingerprintHash, row]))
				yield* Effect.forEach(
					verifyingIssues,
					(issue) => {
						const hashes = ownedByIssue.get(issue.id) ?? [issue.fingerprintHash]
						const matched = Arr.flatMap(hashes, (hash) => {
							const observedRow = observationsByFingerprint.get(hash)
							return observedRow === undefined ? [] : [observedRow]
						})
						// Check each matching fingerprint independently so a pre-merge alias
						// observation cannot pull `firstSeenMs` before `mergedAt` and hide a
						// post-merge primary observation in the same tick window.
						const checkMatched = (index: number): Effect.Effect<void> => {
							const observedRow = matched[index]
							if (observedRow === undefined) return Effect.void
							return fixVerification
								.refuteOnPostMergeOccurrence(
									orgId,
									issue.id,
									{
										firstSeenMs: observedRow.firstSeenMs,
										serviceVersions: observedRow.serviceVersions,
									},
									nowMs,
								)
								.pipe(
									Effect.catch((error) =>
										Effect.logWarning(
											"[FixVerification] post-merge refutation check failed",
										).pipe(
											Effect.annotateLogs({
												orgId,
												issueId: issue.id,
												error: error.message,
											}),
											Effect.as(false),
										),
									),
									Effect.flatMap((refuted) =>
										refuted ? Effect.void : checkMatched(Num.increment(index)),
									),
								)
						}
						return checkMatched(0)
					},
					{ discard: true },
				)
			}
		}

		// The authoritative state and notification outbox are committed above.
		// Starting the agent remains best-effort and runs only after that commit.
		yield* Effect.forEach(
			persistence.pendingTriages,
			(pending) =>
				maybeEnqueueTriage({
					orgId,
					incidentKind: "error",
					incidentId: pending.incidentId,
					issueId: pending.issueId,
					context: {
						reason: pending.reason,
						severity: pending.severity,
						serviceName: pending.row.serviceName,
						exceptionType: pending.row.exceptionType,
						exceptionMessage: pending.row.exceptionMessage,
						errorLabel: pending.row.errorLabel,
						topFrame: pending.row.topFrame,
						fingerprintHash: pending.row.fingerprintHash,
						occurrenceCount: pending.row.count,
						startedAtMs: pending.row.firstSeenMs,
						endedAtMs: pending.row.lastSeenMs,
					},
				}).pipe(
					Effect.provideService(Database, database),
					Effect.provideService(InvestigationStarter, starter),
				),
			{ discard: true },
		)

		const issuesTouched = persistence.issuesTouched
		const incidentsOpened = persistence.incidentsOpened
		const incidentsResolved = persistence.incidentsResolved

		const retention = Effect.gen(function* () {
			// Issues a fingerprint-algorithm bump left behind. One that still occurs is
			// re-keyed onto its new hash by the tick and restamped, so only an issue
			// quiet for FINGERPRINT_BUMP_GRACE_MS is retired here; if it comes back,
			// the tick restores it. Error-kind only: alert and integration issues
			// key off their own identifiers, not the ClickHouse fingerprint.
			const staleFingerprintRows = yield* dbExecute((db) =>
				db.run(
					PG.update(ErrorIssues)
						.set({ archivedAt: nowMs, updatedAt: nowMs })
						.where(($) => [
							$.orgId.eq(orgId),
							$.kind.eq("error"),
							$.fingerprintVersion.lt(FINGERPRINT_VERSION),
							$.lastSeenAt.lt(Num.subtract(nowMs, FINGERPRINT_BUMP_GRACE_MS)),
							$.archivedAt.isNull(),
						])
						.returning("id"),
				),
			)

			const resolvedCutoff = Num.subtract(nowMs, Num.multiply(RESOLVED_RETENTION_DAYS, DAY_MS))
			const archivedRows = yield* dbExecute((db) =>
				db.run(
					PG.update(ErrorIssues)
						.set({ archivedAt: nowMs, updatedAt: nowMs })
						.where(($) => [
							$.orgId.eq(orgId),
							$.workflowState.eq("done"),
							$.archivedAt.isNull(),
							$.resolvedAt.isNotNull(),
							$.resolvedAt.lt(resolvedCutoff),
						])
						.returning("id"),
				),
			)

			// Candidates that never reached the promotion threshold. Without this the
			// holding table would accumulate every one-off fingerprint forever.
			yield* dbExecute((db) =>
				db.run(
					PG.deleteFrom(ErrorFingerprintCandidates).where(($) => [
						$.orgId.eq(orgId),
						$.lastSeenAt.lt(Num.subtract(nowMs, CANDIDATE_RETENTION_MS)),
					]),
				),
			)

			// Outbox rows are only ever inserted and updated. One that has reached a
			// terminal status is history; the delivery key it deduplicates on belongs
			// to a tick window that committed long ago.
			// A bounded batch, like the issue purge below: nothing pruned these before, so
			// an org's first run can face a large backlog. Later runs drain the rest.
			const staleDeliveries = yield* dbExecute((db) =>
				db.run(
					PG.from(ErrorNotificationDeliveries)
						.select("id")
						.where(($) => [
							$.orgId.eq(orgId),
							$.status.in_("success", "failed", "silenced"),
							$.updatedAt.lt(
								Num.subtract(
									nowMs,
									Num.multiply(NOTIFICATION_DELIVERY_RETENTION_DAYS, DAY_MS),
								),
							),
						])
						.limit(NOTIFICATION_DELIVERY_PRUNE_BATCH),
				),
			)
			if (staleDeliveries.length > 0) {
				const deliveryIds = Arr.map(staleDeliveries, (row) => row.id)
				yield* dbExecute((db) =>
					db.run(
						PG.deleteFrom(ErrorNotificationDeliveries).where(($) => [
							$.orgId.eq(orgId),
							$.id.in_(...deliveryIds),
						]),
					),
				)
			}

			const archivedCutoff = Num.subtract(nowMs, Num.multiply(ARCHIVED_RETENTION_DAYS, DAY_MS))
			const toDelete = yield* dbExecute((db) =>
				db.run(
					PG.from(ErrorIssues)
						.select("id")
						.where(($) => [
							$.orgId.eq(orgId),
							$.archivedAt.isNotNull(),
							$.archivedAt.lt(archivedCutoff),
							// A fixed issue old clients still hit holds the build set that keeps them
							// from reopening it; deleting it re-mints the bug as a new triage issue.
							$.lastSeenAt.lt(archivedCutoff),
						])
						.limit(500),
				),
			)
			const deletedCounts = yield* Effect.forEach(
				Arr.chunksOf(
					Arr.map(toDelete, (r) => r.id),
					100,
				),
				(chunk) =>
					dbExecute((db) =>
						db.transaction(
							Effect.gen(function* () {
								const locked = yield* db.run(
									PG.from(ErrorIssues)
										.select("id")
										.where(($) => [
											$.orgId.eq(orgId),
											$.id.in_(...chunk),
											$.archivedAt.isNotNull(),
											$.archivedAt.lt(archivedCutoff),
											$.lastSeenAt.lt(archivedCutoff),
										])
										.orderBy(["id", "asc"])
										.forUpdate({ skipLocked: true }),
								)
								if (locked.length === 0) return 0
								const ids = Arr.map(locked, (r) => r.id)
								yield* db.run(
									PG.deleteFrom(ErrorIncidents).where(($) => [
										$.orgId.eq(orgId),
										$.issueId.in_(...ids),
									]),
								)
								yield* db.run(
									PG.deleteFrom(ErrorIssueStates).where(($) => [
										$.orgId.eq(orgId),
										$.issueId.in_(...ids),
									]),
								)
								yield* db.run(
									PG.deleteFrom(ErrorIssueEvents).where(($) => [
										$.orgId.eq(orgId),
										$.issueId.in_(...ids),
									]),
								)
								// Rows that only mean something next to their issue. No FK cascades exist,
								// so each is deleted here. Investigations are left: each keys a chat session
								// whose storage only the AI worker can release.
								yield* db.run(
									PG.deleteFrom(ErrorIssueVerifications).where(($) => [
										$.orgId.eq(orgId),
										$.issueId.in_(...ids),
									]),
								)
								yield* db.run(
									PG.deleteFrom(ErrorIssuePullRequests).where(($) => [
										$.orgId.eq(orgId),
										$.issueId.in_(...ids),
									]),
								)
								yield* alertHooks.deleteIssueEscalations(db, orgId, ids)
								// The issues merged into a purged one get back what they brought, as an unmerge
								// hands it back: their own hash is their primary again, the rest their aliases.
								const freed = yield* db.run(
									PG.from(ErrorIssues)
										.select("id", "fingerprintHash")
										.where(($) => [$.orgId.eq(orgId), $.mergedIntoIssueId.in_(...ids)]),
								)
								yield* Effect.forEach(
									freed,
									(issue) =>
										Effect.andThen(
											db.run(
												PG.deleteFrom(ErrorIssueFingerprints).where(($) => [
													$.orgId.eq(orgId),
													$.originIssueId.eq(issue.id),
													$.fingerprintHash.eq(issue.fingerprintHash),
												]),
											),
											db.run(
												PG.update(ErrorIssueFingerprints)
													.set({ issueId: issue.id, originIssueId: null })
													.where(($) => [
														$.orgId.eq(orgId),
														$.originIssueId.eq(issue.id),
													]),
											),
										),
									{ discard: true },
								)
								// Whatever the purged issues still own stops landing anywhere.
								yield* db.run(
									PG.deleteFrom(ErrorIssueFingerprints).where(($) => [
										$.orgId.eq(orgId),
										$.issueId.in_(...ids),
									]),
								)
								yield* db.run(
									PG.update(ErrorIssues)
										.set({ mergedIntoIssueId: null, updatedAt: nowMs })
										.where(($) => [$.orgId.eq(orgId), $.mergedIntoIssueId.in_(...ids)]),
								)
								const deleted = yield* db.run(
									PG.deleteFrom(ErrorIssues)
										.where(($) => [$.orgId.eq(orgId), $.id.in_(...ids)])
										.returning("id"),
								)
								return deleted.length
							}),
						),
					),
			)
			const issuesDeleted = Arr.reduce(deletedCounts, 0, (acc, count) => Num.sum(acc, count))
			return {
				issuesArchived: Num.sum(archivedRows.length, staleFingerprintRows.length),
				issuesDeleted,
			}
		})
		const { issuesArchived, issuesDeleted } = runRetention
			? yield* retention
			: { issuesArchived: 0, issuesDeleted: 0 }

		return {
			issuesTouched,
			incidentsOpened,
			incidentsResolved,
			issuesReopened,
			issuesArchived,
			issuesDeleted,
			leasesExpired,
		}
	})

	return processOrg
})
