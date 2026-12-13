import { ceil, floor as mathFloor } from "@maple/math"
import { randomUUID } from "node:crypto"
import {
	ActorDocument,
	type ActorId,
	ERROR_INCIDENT_AUTO_RESOLVE_MINUTES,
	ErrorIncidentDocument,
	ErrorIssueDocument,
	ErrorIssueEventId as ErrorIssueEventIdSchema,
	type ErrorIssueId,
	ErrorIssueLeaseConflictError,
	ErrorIssueNotFoundError,
	ErrorIssueTransitionError,
	ErrorPersistenceError,
	ErrorValidationError,
	type OrgId,
	UserId as UserIdSchema,
	type WorkflowState,
	CLOSED_WORKFLOW_STATES,
	canReachInReview,
	ErrorIssuePullRequestInvalidError,
	fixProposalRoute,
	parsePullRequestUrl,
} from "@maple/domain/http"
import { FINGERPRINT_VERSION } from "@maple/domain/tinybird/fingerprint"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	Actors,
	ErrorIncidents,
	ErrorNotificationDeliveries,
	type ErrorNotificationDeliveryRow,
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
	IssueEscalations,
	OrgClickHouseSettings,
	OrgIngestKeys,
} from "@maple/db/tables"
import { CH, parseWarehouseDateTime } from "@maple/query-engine"
import {
	Number as Num,
	Array as Arr,
	Cause,
	Clock,
	Context,
	DateTime,
	Effect,
	Layer,
	Option,
	Order,
	Record as Rec,
	Ref,
	Schema,
} from "effect"
import { maybeEnqueueTriage } from "@maple/backend/services/errors/ai-triage-enqueue"
import {
	loadOrgGrouping,
	resolveGroupingSiblings,
	warehouseGroupingReads,
} from "@maple/backend/services/errors/grouping-keys"
import { SYSTEM_WORKFLOW_MOVES } from "@maple/domain/error-issue-lifecycle"
import { STALE_MS, sweepAbandonedInvestigations } from "@maple/backend/services/errors/investigation-stale"
import {
	EarlyPromotionsPerDay,
	isErrorTickClaimLost,
	persistErrorTickWindow,
} from "@maple/backend/services/errors/error-tick-persistence"
import { InvestigationStarter } from "@maple/backend/services/errors/InvestigationStarter"
import { toPgText } from "@maple/backend/platform/pg-text"
import { SYSTEM_ERRORS_AGENT_NAME } from "@maple/domain/system-agents"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { selectDistinctOrgIds } from "@maple/backend/platform/distinct-org-ids"
import { Env } from "@maple/backend/platform/Env"
import {
	NotificationDispatcher,
	type NotificationRequest,
} from "@maple/backend/services/alerts/NotificationDispatcher"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { StackSymbolicator } from "@maple/backend/services/sourcemaps/StackSymbolicator"
import { OrgClickHouseSettingsService } from "@maple/backend/services/org/OrgClickHouseSettingsService"
import { EdgeCacheService } from "@maple/cache"
import {
	isOrgWarehouseQuarantined,
	runWarehouseOrgTurn,
} from "@maple/backend/services/warehouse/warehouse-org-quarantine"
import { actorRowToDocument, ErrorActorsService } from "./ErrorActorsService"
import { ErrorIssueWorkflowService, leaseConflict } from "./ErrorIssueWorkflowService"
import { IssueFixVerificationService } from "./IssueFixVerificationService"
import { ErrorPolicyService } from "./ErrorPolicyService"
import { describeCause, makeErrorDatabaseExecute, makePersistenceError } from "./error-persistence"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import { systemTenant } from "@maple/backend/services/auth/system-tenant"

const decodeErrorIssueIdSync = Schema.decodeUnknownSync(ErrorIssueDocument.fields.id)
const decodeErrorIncidentIdSync = Schema.decodeUnknownSync(ErrorIncidentDocument.fields.id)
const decodeEventIdSync = Schema.decodeUnknownSync(ErrorIssueEventIdSchema)
const decodeUserIdSync = Schema.decodeUnknownSync(UserIdSchema)
const SYSTEM_USER_ID = decodeUserIdSync("system-errors")

// Lenient decoders for JSON stored in jsonb columns. Decode failures fall back
// to an empty/null value at each call site — stored blobs are best-effort.
const ErrorNotificationOutboxPayload = Schema.Struct({
	kind: Schema.Literals(["open", "resolve"]),
	issueId: Schema.String,
	incidentId: Schema.String,
	serviceName: Schema.String,
	exceptionType: Schema.String,
	severity: Schema.Literals(["warning", "critical"]),
	threshold: Schema.Number,
	count: Schema.Number,
})
type ErrorNotificationOutboxPayload = typeof ErrorNotificationOutboxPayload.Type
const decodeErrorNotificationOutboxPayload = Schema.decodeUnknownOption(ErrorNotificationOutboxPayload)

const TICK_MINUTE_MS = 60_000
/** Wait one full minute beyond bucket close so ordinary OTLP/exporter lag lands
 * before the event-time cursor makes the bucket immutable. */
const TICK_INGESTION_LAG_MS = TICK_MINUTE_MS
const TICK_BOOTSTRAP_WINDOW_MS = Num.multiply(2, TICK_MINUTE_MS)
/** Bound one warehouse query without dropping backlog: a lagging cursor advances
 * by at most this much per cron and continues catching up on later invocations.
 * Five minutes recovers a one-hour outage in ~12 crons while keeping the widest
 * possible apply at ~5x steady state, so a backlog can never grow a window the
 * transaction cannot commit inside its lease. */
const TICK_MAX_WINDOW_MS = Num.multiply(5, TICK_MINUTE_MS)
/** Time alone does not bound work: fingerprint cardinality can explode inside a
 * single minute (a UUID leaking into an exception message). Above this many
 * fingerprints the window is halved and rescanned before anything is applied. */
const TICK_MAX_WINDOW_ROWS = 20_000
/** Halving floor. The rollup is minute-grain, so a one-minute window is
 * indivisible — below that, splitting cannot shed rows. */
const TICK_MAX_WINDOW_SPLITS = 4
const TICK_CLAIM_TTL_MS = Num.multiply(5, TICK_MINUTE_MS)
const NOTIFICATION_CLAIM_TTL_MS = 30_000
const NOTIFICATION_OUTBOX_BATCH_SIZE = 100
const NOTIFICATION_MAX_ATTEMPTS = 5
/** Active-org discovery window — a superset of the bootstrap scan window so an org
 *  with recent errors still gets scanned, with slack for
 *  cron jitter and MV write lag. */
const ERROR_ACTIVE_DISCOVERY_WINDOW_MS = Num.multiply(15, 60_000)
/** How far behind the cutoff a skipped org's cursor is parked. An error that is
 *  ingested this long after its timestamp is still ahead of the cursor when the
 *  org is scanned again; the price is that many minutes of replay on return. */
const TICK_IDLE_CURSOR_TRAIL_MS = Num.multiply(5, TICK_MINUTE_MS)
const TICK_CURSOR_UPDATE_CHUNK = 500
/** How far back an idle org's errors are still recovered after it went
 *  unobserved (the tick or discovery was down). Older than this, telling a
 *  customer about the error is no longer useful and the cursor skips it. */
const TICK_IDLE_RECOVERY_HORIZON_MS = Num.multiply(Num.multiply(6, 60), TICK_MINUTE_MS)
/** Recovery lookups per tick. They run before the active orgs are scanned and
 *  pile up exactly when the warehouse is coming back, so the rest wait a tick;
 *  an org needs one lookup unless it really has errors to recover. */
const TICK_IDLE_RECOVERY_LOOKUPS = 40
const TICK_IDLE_RECOVERY_LOOKUP_TIMEOUT_MS = 6_000
// Last-known active-org set, cached so a discovery failure can fail CLOSED
// (reuse the previous active set) instead of fanning out to every known org —
// the latter melts the warehouse exactly when it is already struggling. Keyed
// globally (discovery is cross-org, one set covers the whole managed workspace).
// TTL generous enough to survive a multi-hour warehouse brown-out; a slightly
// stale set only costs a few cheap empty scans of recently-idle orgs.
const ACTIVE_ORGS_CACHE_BUCKET = "errors-active-orgs"
const ACTIVE_ORGS_CACHE_KEY = "active"
const ACTIVE_ORGS_CACHE_TTL_S = Num.multiply(Num.multiply(6, 60), 60)
/**
 * How long a fingerprint may sit below the promotion threshold before it is
 * forgotten. Only an org past its early-promotion budget leaves fingerprints
 * waiting here, so a week lets an error that recurs a few times a week still
 * become an issue there, while one-off storm noise is still dropped.
 */
export const CANDIDATE_RETENTION_MS = Num.multiply(
	Num.multiply(Num.multiply(Num.multiply(7, 24), 60), 60),
	1000,
)
const RESOLVED_RETENTION_DAYS = 14
const ARCHIVED_RETENTION_DAYS = 90
/** How long a delivered, failed or silenced notification outbox row is kept for debugging. */
const NOTIFICATION_DELIVERY_RETENTION_DAYS = 30
/** Outbox rows pruned per org per retention run. */
export const NOTIFICATION_DELIVERY_PRUNE_BATCH = 1000
/**
 * Retention runs one tick an hour. The phase is bucketed on the CRON period,
 * not on the evaluator's catch-up window: the alerting cron fires every minute,
 * so lifecycle work is bucketed on that one-minute cadence.
 */
const RETENTION_PHASE_PERIOD_MS = 60_000
const RETENTION_PHASE_EVERY_N_TICKS = 60
const DAY_MS = Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000)
/** How long a pre-bump issue may go unseen before retention retires it; the tick re-keys live ones. */
const FINGERPRINT_BUMP_GRACE_MS = Num.multiply(7, DAY_MS)
const DEFAULT_LEASE_DURATION_MS = Num.multiply(30, 60_000)
const SYSTEM_AGENT_NAME = SYSTEM_ERRORS_AGENT_NAME
export interface ErrorsServiceApi {
	readonly transitionIssue: (
		orgId: OrgId,
		actorId: ActorId,
		issueId: ErrorIssueId,
		toState: WorkflowState,
		opts?: {
			readonly note?: string
			readonly snoozeUntil?: string | null
			/** The state the caller last saw; a mismatch is a 409 so a stale client cannot overwrite. */
			readonly expectedState?: WorkflowState
		},
	) => Effect.Effect<
		ErrorIssueDocument,
		ErrorPersistenceError | ErrorIssueNotFoundError | ErrorIssueTransitionError | ErrorValidationError
	>
	readonly claimIssue: (
		orgId: OrgId,
		actorId: ActorId,
		issueId: ErrorIssueId,
		leaseDurationMs?: number,
	) => Effect.Effect<
		ErrorIssueDocument,
		| ErrorPersistenceError
		| ErrorIssueNotFoundError
		| ErrorIssueLeaseConflictError
		| ErrorIssueTransitionError
	>
	readonly proposeFix: (
		orgId: OrgId,
		actorId: ActorId,
		issueId: ErrorIssueId,
		request: {
			readonly patchSummary: string
			readonly prUrl?: string
			readonly artifacts?: ReadonlyArray<string>
		},
	) => Effect.Effect<
		ErrorIssueDocument,
		// Lease conflict included: proposing a fix claims the issue, so it can now
		// collide with an agent already holding it — which is the point.
		| ErrorPersistenceError
		| ErrorIssueNotFoundError
		| ErrorIssueTransitionError
		| ErrorIssueLeaseConflictError
		| ErrorIssuePullRequestInvalidError
	>
	readonly recordAnomalyLinkEvent: (
		orgId: OrgId,
		issueId: ErrorIssueId,
		actorId: ActorId,
		payload: {
			readonly action: "linked" | "unlinked"
			readonly incidentId: string
			readonly signalType: string
			readonly serviceName: string
			readonly deploymentEnv: string
		},
	) => Effect.Effect<void, ErrorPersistenceError>
	readonly runTick: Effect.Effect<
		{
			readonly orgsProcessed: number
			readonly issuesTouched: number
			readonly incidentsOpened: number
			readonly incidentsResolved: number
			readonly issuesReopened: number
			readonly issuesArchived: number
			readonly issuesDeleted: number
			readonly leasesExpired: number
			readonly retentionRan: boolean
			/** Runs whose agent pass never came back, failed by this tick. Normally zero. */
			readonly investigationsAbandoned: number
		},
		ErrorPersistenceError
	>
}

const make: Effect.Effect<
	ErrorsServiceApi,
	never,
	| Database
	| WarehouseQueryService
	| OrgClickHouseSettingsService
	| EdgeCacheService
	| Env
	| NotificationDispatcher
	| ErrorActorsService
	| ErrorIssueWorkflowService
	| ErrorPolicyService
	| InvestigationStarter
	| IssueFixVerificationService
> = Effect.gen(function* () {
	const database = yield* Database
	const actorService = yield* ErrorActorsService
	const workflow = yield* ErrorIssueWorkflowService
	const policies = yield* ErrorPolicyService
	const fixVerification = yield* IssueFixVerificationService
	const loadPolicyRow = policies.loadNotificationPolicyRow
	const defaultPolicy = policies.defaultNotificationPolicy
	const parsePolicyDestinations = policies.parseNotificationDestinationIds
	const warehouse = yield* WarehouseQueryService
	const orgChSettings = yield* OrgClickHouseSettingsService
	const edgeCache = yield* EdgeCacheService
	const env = yield* Env
	const dispatcher = yield* NotificationDispatcher
	const earlyPromotionsPerDay = yield* EarlyPromotionsPerDay
	// Starts the investigation agent when an incident opens (org opt-in).
	const starter = yield* InvestigationStarter
	// Grouping keys read source-mapped frames where the host binds the source map bucket.
	const symbolicator = yield* Effect.serviceOption(StackSymbolicator)

	const newErrorIssueId = () => decodeErrorIssueIdSync(randomUUID())
	const newErrorIncidentId = () => decodeErrorIncidentIdSync(randomUUID())
	const newEventId = () => decodeEventIdSync(randomUUID())

	const dbExecute = makeErrorDatabaseExecute(database, "ErrorsService")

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
		nowMs: number,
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
			startTime: DateTime.makeUnsafe(Num.subtract(nowMs, ERROR_ACTIVE_DISCOVERY_WINDOW_MS)),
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

	const { ensureSystemActor, touchActor } = actorService
	const rowToActor = actorRowToDocument
	const { requireIssue, hydrateIssue, recordEvent, applyTransition } = workflow

	const recordAnomalyLinkEvent: ErrorsServiceApi["recordAnomalyLinkEvent"] = Effect.fn(
		"ErrorsService.recordAnomalyLinkEvent",
	)(function* (orgId, issueId, actorId, payload) {
		yield* Effect.annotateCurrentSpan({
			orgId,
			"maple.issue.id": issueId,
			"maple.errors.action": payload.action,
		})
		yield* recordEvent(orgId, issueId, actorId, "anomaly_linked", { payload: { ...payload } })
	})

	const transitionIssue: ErrorsServiceApi["transitionIssue"] = Effect.fn("ErrorsService.transitionIssue")(
		function* (orgId, actorId, issueId, toState, opts) {
			yield* Effect.annotateCurrentSpan({
				orgId,
				"maple.issue.id": issueId,
				"maple.errors.to_state": toState,
			})
			const timestamp = yield* Clock.currentTimeMillis
			const current = yield* requireIssue(orgId, issueId)
			// Checked before the lease is taken, so a stale move writes nothing. A move to the
			// state the issue already has stays a no-op, as `applyTransition` treats it.
			if (
				opts?.expectedState !== undefined &&
				opts.expectedState !== current.workflowState &&
				current.workflowState !== toState
			) {
				return yield* new ErrorIssueTransitionError({
					message: `This issue is now '${current.workflowState}', not '${opts.expectedState}'. Another change landed first; refresh and retry.`,
					issueId,
					fromState: current.workflowState,
					toState,
				})
			}

			let snoozeUntilMs: number | null | undefined
			if (opts?.snoozeUntil !== undefined) {
				if (opts.snoozeUntil === null) {
					snoozeUntilMs = null
				} else {
					const parsed = parseWarehouseDateTime(opts.snoozeUntil)
					if (!Number.isFinite(parsed)) {
						return yield* new ErrorValidationError({
							message: "Invalid snoozeUntil timestamp",
							details: [opts.snoozeUntil],
						})
					}
					snoozeUntilMs = parsed
				}
			}

			// Moving an issue to `in_progress` IS claiming it, so take the lease.
			// This is the path the agents in the internal org actually used — walk
			// `triage → in_progress` by hand, then `→ in_review` — and it left every
			// issue unclaimed, which is why the lease had never once been held.
			// Best-effort: somebody else holding the lease is not a reason to refuse a
			// state change a human or agent is entitled to make, and `applyTransition`
			// already renews the lease of a holder who is still working.
			if (toState === "in_progress" && actorId !== null) {
				yield* acquireLease(orgId, actorId, issueId, DEFAULT_LEASE_DURATION_MS, timestamp, {
					whileState: current.workflowState,
				}).pipe(
					Effect.flatMap(({ leaseExpiresAt }) =>
						current.leaseHolderActorId === actorId
							? Effect.void
							: recordEvent(orgId, issueId, actorId, "claim", {
									payload: {
										leaseExpiresAt,
										leaseDurationMs: DEFAULT_LEASE_DURATION_MS,
										viaTransition: true,
									},
									timestamp,
								}),
					),
					Effect.catchTag("@maple/http/errors/ErrorIssueLeaseConflictError", (conflict) =>
						Effect.logInfo("[Errors] in_progress transition left the lease with its holder").pipe(
							Effect.annotateLogs({ issueId, holder: conflict.currentHolderActorId }),
						),
					),
				)
			}

			const updated = yield* applyTransition(orgId, actorId, current, toState, {
				...(opts?.note === undefined ? undefined : { note: opts.note }),
				...(snoozeUntilMs === undefined ? undefined : { snoozeUntilMs }),
				timestamp,
			})

			yield* maybeNotifyTransition(orgId, actorId, updated, current.workflowState)

			return yield* hydrateIssue(orgId, updated)
		},
	)

	/**
	 * Take (or renew) the lease on an issue and return the freshly-read row.
	 *
	 * Shared by `claimIssue` and `proposeFix`. Proposing a fix is picking the
	 * issue up — an agent that only ever calls `propose_fix` should still end up
	 * holding the lease, or the "two agents don't fix the same bug" guarantee is
	 * one an agent has to opt into, and none of them do: across 50 live issues in
	 * the internal org, not one had ever been claimed.
	 */
	const acquireLease = Effect.fn("ErrorsService.acquireLease")(function* (
		orgId: OrgId,
		actorId: ActorId,
		issueId: ErrorIssueId,
		leaseMs: number,
		timestamp: number,
		// Only while the issue is still in this state, so a move that loses its race takes no lease.
		opts?: { readonly whileState?: WorkflowState },
	) {
		const leaseExpiresAt = Num.sum(timestamp, leaseMs)
		const claimed = yield* dbExecute((db) =>
			db.run(
				PG.update(ErrorIssues)
					.set({
						leaseHolderActorId: actorId,
						leaseExpiresAt,
						claimedAt: timestamp,
						updatedAt: timestamp,
					})
					.where(($) => [
						$.orgId.eq(orgId),
						$.id.eq(issueId),
						PG.or(
							$.leaseHolderActorId.isNull(),
							$.leaseHolderActorId.eq(actorId),
							$.leaseExpiresAt.lt(timestamp),
						),
						opts?.whileState === undefined ? undefined : $.workflowState.eq(opts.whileState),
					])
					.returning(),
			),
		)

		const [row] = claimed
		if (row === undefined) {
			const latestRows = yield* dbExecute((db) =>
				db.run(
					PG.from(ErrorIssues)
						.select()
						.where(($) => [$.orgId.eq(orgId), $.id.eq(issueId)])
						.limit(1),
				),
			)
			return yield* leaseConflict(issueId, latestRows[0] ?? null)
		}

		return { row, leaseExpiresAt }
	})

	const claimIssue: ErrorsServiceApi["claimIssue"] = Effect.fn("ErrorsService.claimIssue")(
		function* (orgId, actorId, issueId, leaseDurationMs) {
			const timestamp = yield* Clock.currentTimeMillis
			const leaseMs = leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS
			yield* Effect.annotateCurrentSpan({
				orgId,
				"maple.issue.id": issueId,
				"maple.actor.id": actorId,
				"maple.errors.lease_ms": leaseMs,
			})

			const current = yield* requireIssue(orgId, issueId)
			if (CLOSED_WORKFLOW_STATES.has(current.workflowState)) {
				return yield* new ErrorIssueTransitionError({
					message: `Cannot claim an issue in state '${current.workflowState}'`,
					issueId,
					fromState: current.workflowState,
					toState: "in_progress",
				})
			}

			const { row, leaseExpiresAt } = yield* acquireLease(orgId, actorId, issueId, leaseMs, timestamp)

			// Move to in_progress if the issue is still waiting to be picked up.
			// `regressed` belongs here with triage/todo: claiming a bug that came back
			// is starting work on it, and leaving it in `regressed` would strand it
			// outside the in-progress views.
			let next = row
			if (
				row.workflowState === "triage" ||
				row.workflowState === "regressed" ||
				row.workflowState === "todo"
			) {
				next = yield* applyTransition(orgId, actorId, row, "in_progress", {
					payload: { viaClaim: true },
					timestamp,
				})
			} else {
				// Record one pickup or renewal using ownership before acquireLease updated it.
				yield* recordEvent(orgId, issueId, actorId, "claim", {
					payload: {
						leaseExpiresAt,
						leaseDurationMs: leaseMs,
						renewed: current.leaseHolderActorId === actorId,
					},
					timestamp,
				})
				yield* touchActor(orgId, actorId, timestamp)
			}

			yield* maybeNotifyClaim(orgId, actorId, next)

			return yield* hydrateIssue(orgId, next)
		},
	)

	/**
	 * Record a proposed fix and put the issue under review.
	 *
	 * Three things happen in an order that matters, and the order is the fix to a
	 * real production bug. This used to write the `fix_proposed` event and link
	 * the PR *first*, then transition — so a proposal against a `triage` issue
	 * (the state most issues are in, and the state agents most often find them in)
	 * recorded both writes and only then failed with "Illegal transition from
	 * 'triage' to 'in_review'". The agent saw an error for something half-done.
	 *
	 * Now: everything that can be refused is refused before anything is written,
	 * the issue is claimed, and the walk to `in_review` follows a route the state
	 * machine actually permits.
	 */
	const proposeFix: ErrorsServiceApi["proposeFix"] = Effect.fn("ErrorsService.proposeFix")(
		function* (orgId, actorId, issueId, request) {
			const timestamp = yield* Clock.currentTimeMillis
			const current = yield* requireIssue(orgId, issueId)
			yield* Effect.annotateCurrentSpan({
				orgId,
				"maple.issue.id": issueId,
				"maple.errors.from_state": current.workflowState,
			})

			// Refuse up front, with a reason, rather than mid-write. `cancelled` and
			// `wontfix` cannot reach review; a closed issue has to be reopened
			// deliberately, which is a decision rather than a side effect of
			// attaching a patch.
			if (CLOSED_WORKFLOW_STATES.has(current.workflowState)) {
				return yield* new ErrorIssueTransitionError({
					message: `Issue is '${current.workflowState}' and takes no more fixes. Reopen it first with transition_error_issue if this fix is still needed.`,
					issueId,
					fromState: current.workflowState,
					toState: "in_review",
				})
			}
			if (!canReachInReview(current.workflowState)) {
				return yield* new ErrorIssueTransitionError({
					message: `An issue in '${current.workflowState}' cannot go under review. Move it to 'triage' first with transition_error_issue.`,
					issueId,
					fromState: current.workflowState,
					toState: "in_review",
				})
			}

			// A `pr_url` that is not a pull request URL is refused here, before any
			// write. It used to be accepted, swallowed by the best-effort link below,
			// and then reported back as `- PR: <url>` — so an agent that fat-fingered
			// a URL was told the fix was attached and would be verified after merge,
			// when nothing had been linked and no verification would ever run.
			if (request.prUrl !== undefined && parsePullRequestUrl(request.prUrl) === null) {
				return yield* new ErrorIssuePullRequestInvalidError({
					message:
						"Not a recognizable GitHub pull request URL. Omit pr_url to record the fix without one.",
					rawUrl: request.prUrl,
				})
			}

			// Proposing a fix IS picking the issue up, so it takes the lease. If
			// somebody else holds one this fails here, before any write — which is
			// the duplicate-work collision the lease exists to catch, finally caught
			// on the path agents actually take.
			const { row, leaseExpiresAt } = yield* acquireLease(
				orgId,
				actorId,
				issueId,
				DEFAULT_LEASE_DURATION_MS,
				timestamp,
			)
			if (row.leaseHolderActorId !== current.leaseHolderActorId) {
				yield* recordEvent(orgId, issueId, actorId, "claim", {
					payload: {
						leaseExpiresAt,
						leaseDurationMs: DEFAULT_LEASE_DURATION_MS,
						viaProposeFix: true,
					},
					timestamp,
				})
			}

			const payload: Record<string, unknown> = {
				patchSummary: request.patchSummary,
				...(request.prUrl ? { prUrl: request.prUrl } : undefined),
				...(request.artifacts ? { artifacts: request.artifacts } : undefined),
			} satisfies Record<string, unknown>
			yield* recordEvent(orgId, issueId, actorId, "fix_proposed", {
				payload,
				timestamp,
			})

			// Promote the free-text `prUrl` into a real link, so the merge webhook has
			// something to match on. A URL that is not a pull request, or a link that
			// cannot be stored, is not worth failing a fix proposal over — the
			// proposal itself already succeeded above.
			if (request.prUrl !== undefined) {
				yield* fixVerification
					.linkPullRequest(orgId, actorId, issueId, request.prUrl, "agent")
					.pipe(
						Effect.catch((error) =>
							Effect.logInfo("[FixVerification] propose_fix URL did not become a link").pipe(
								Effect.annotateLogs({ issueId, reason: error.message }),
							),
						),
					)
			}

			// Linking can move the issue itself: a PR that had already merged opens the
			// verification window and puts the issue in `verifying`. Walk from the row
			// as it is now, or the first hop's guard matches nothing and the caller is
			// told the proposal failed after the event, link and window were written.
			const linked = request.prUrl === undefined ? row : yield* requireIssue(orgId, issueId)

			// Usually `triage → in_progress → in_review`; one hop from a state the
			// matrix lets straight through. `verifying` is already past review.
			const next =
				linked.workflowState === "verifying"
					? linked
					: yield* Effect.reduce(
							fixProposalRoute(linked.workflowState),
							() => linked,
							(current, hop) =>
								applyTransition(orgId, actorId, current, hop, {
									payload: { viaProposeFix: true },
									timestamp,
								}),
						)
			yield* touchActor(orgId, actorId, timestamp)
			yield* maybeNotifyTransition(orgId, actorId, next, current.workflowState)
			return yield* hydrateIssue(orgId, next)
		},
	)
	const issueLinkUrl = (issueId: string) =>
		`${env.MAPLE_APP_BASE_URL}/errors/issues/${encodeURIComponent(issueId)}`

	const maybeNotifyTransition = Effect.fn("ErrorsService.maybeNotifyTransition")(function* (
		orgId: OrgId,
		actorId: ActorId | null,
		row: ErrorIssueRow,
		fromState: WorkflowState,
	) {
		const policyRow = yield* loadPolicyRow(orgId)
		if (!policyRow || !policyRow.enabled) return
		const toState = row.workflowState
		if (toState === fromState) return
		const destinationIds = parsePolicyDestinations(policyRow.destinationIdsJson)
		if (destinationIds.length === 0) return

		const shouldNotify =
			(toState === "in_review" && policyRow.notifyOnTransitionInReview) ||
			(toState === "done" && policyRow.notifyOnTransitionDone)
		if (!shouldNotify) return

		yield* dispatcher
			.dispatch(orgId, destinationIds, {
				deliveryKey: `err:${orgId}:${row.id}:transition:${toState}:${row.updatedAt}`,
				ruleId: row.id,
				ruleName: `${row.exceptionType} in ${row.serviceName}`,
				groupKey: row.serviceName,
				signalType: "error_rate",
				severity: policyRow.severity,
				comparator: "gte",
				threshold: policyRow.minOccurrenceCount,
				eventType: toState === "done" ? "resolve" : "trigger",
				incidentId: row.id,
				incidentStatus: toState === "done" ? "resolved" : "open",
				dedupeKey: `error:${orgId}:${row.id}`,
				windowMinutes: 2,
				value: row.occurrenceCount,
				sampleCount: row.occurrenceCount,
				linkUrl: issueLinkUrl(row.id),
			})
			.pipe(Effect.asVoid)
	})

	const maybeNotifyClaim = Effect.fn("ErrorsService.maybeNotifyClaim")(function* (
		orgId: OrgId,
		actorId: ActorId,
		row: ErrorIssueRow,
	) {
		const policyRow = yield* loadPolicyRow(orgId)
		if (!policyRow || !policyRow.enabled) return
		if (!policyRow.notifyOnClaim) return
		const destinationIds = parsePolicyDestinations(policyRow.destinationIdsJson)
		if (destinationIds.length === 0) return

		yield* dispatcher
			.dispatch(orgId, destinationIds, {
				deliveryKey: `err:${orgId}:${row.id}:claim:${row.claimedAt ?? row.updatedAt}`,
				ruleId: row.id,
				ruleName: `${row.exceptionType} in ${row.serviceName}`,
				groupKey: row.serviceName,
				signalType: "error_rate",
				severity: policyRow.severity,
				comparator: "gte",
				threshold: policyRow.minOccurrenceCount,
				eventType: "trigger",
				incidentId: row.id,
				incidentStatus: "open",
				dedupeKey: `error:${orgId}:${row.id}:claim`,
				windowMinutes: 2,
				value: row.occurrenceCount,
				sampleCount: row.occurrenceCount,
				linkUrl: issueLinkUrl(row.id),
			})
			.pipe(Effect.asVoid)
	})

	const notificationWorkerId = `errors-${randomUUID()}`
	const claimableNotificationWhere = (
		$: PG.ColumnAccessor<typeof ErrorNotificationDeliveries.columns>,
		currentTime: number,
	) =>
		PG.or(
			PG.and($.status.eq("queued"), $.scheduledAt.lte(currentTime)),
			PG.and(
				$.status.eq("processing"),
				$.claimExpiresAt.isNotNull(),
				$.claimExpiresAt.lte(currentTime),
			),
		)

	// `claimedBy` is per instance, so two drains in one instance share it. The
	// attempt count is bumped by every claim, which makes it this claim's fence.
	const ownsNotificationClaim = (
		$: PG.ColumnAccessor<typeof ErrorNotificationDeliveries.columns>,
		claimed: { readonly id: ErrorNotificationDeliveryRow["id"]; readonly attemptCount: number },
	) => [
		$.id.eq(claimed.id),
		$.status.eq("processing"),
		$.claimedBy.eq(notificationWorkerId),
		$.attemptCount.eq(claimed.attemptCount),
	]

	const notificationRequest = (
		row: ErrorNotificationDeliveryRow,
		payload: ErrorNotificationOutboxPayload,
	): NotificationRequest => ({
		deliveryKey: row.deliveryKey,
		ruleId: payload.issueId,
		ruleName: `${payload.exceptionType} in ${payload.serviceName}`,
		groupKey: payload.serviceName,
		signalType: "error_rate",
		severity: payload.severity,
		comparator: "gte",
		threshold: payload.threshold,
		eventType: payload.kind === "open" ? "trigger" : "resolve",
		incidentId: payload.incidentId,
		incidentStatus: payload.kind === "open" ? "open" : "resolved",
		dedupeKey: `error:${row.orgId}:${payload.issueId}`,
		windowMinutes: 1,
		value: payload.count,
		sampleCount: payload.count,
		linkUrl: issueLinkUrl(payload.issueId),
	})

	/**
	 * Drain a bounded batch from the error notification outbox. Delivery is
	 * at-least-once: a worker dying after the remote provider accepts a message
	 * but before the success update may retry it, so the stable deliveryKey is
	 * preserved for provider/consumer deduplication.
	 */
	const processNotificationOutbox = Effect.fn("ErrorsService.processNotificationOutbox")(function* () {
		const currentTime = yield* Clock.currentTimeMillis
		const due = yield* dbExecute((db) =>
			db.run(
				PG.from(ErrorNotificationDeliveries)
					.select()
					.where(($) => [claimableNotificationWhere($, currentTime)])
					.orderBy(["scheduledAt", "asc"])
					.limit(NOTIFICATION_OUTBOX_BATCH_SIZE),
			),
		)

		yield* Effect.forEach(
			due,
			(row) =>
				Effect.gen(function* () {
					// Read per row, not once per drain: a drain runs up to 100 rows at
					// 15s each, and a lease dated from its start would be born expired,
					// so an overlapping tick could claim the row again and re-send it.
					const claimTime = yield* Clock.currentTimeMillis
					const claimedRows = yield* dbExecute((db) =>
						db.run(
							PG.update(ErrorNotificationDeliveries)
								.set(($) => ({
									status: "processing",
									attemptCount: $.attemptCount.add(1),
									claimedAt: claimTime,
									claimExpiresAt: Num.sum(claimTime, NOTIFICATION_CLAIM_TTL_MS),
									claimedBy: notificationWorkerId,
									updatedAt: claimTime,
								}))
								.where(($) => [$.id.eq(row.id), claimableNotificationWhere($, claimTime)])
								.returning(),
						),
					)
					const claimed = claimedRows[0]
					if (claimed === undefined) return

					const payloadOption = decodeErrorNotificationOutboxPayload(claimed.payloadJson)
					if (Option.isNone(payloadOption)) {
						yield* dbExecute((db) =>
							db.run(
								PG.update(ErrorNotificationDeliveries)
									.set({
										status: "failed",
										attemptedAt: claimTime,
										errorMessage: "Stored error notification payload is invalid",
										claimedAt: null,
										claimExpiresAt: null,
										claimedBy: null,
										updatedAt: claimTime,
									})
									.where(($) => ownsNotificationClaim($, claimed)),
							),
						)
						return
					}

					const result = yield* dispatcher.dispatch(
						claimed.orgId,
						[claimed.destinationId],
						notificationRequest(claimed, payloadOption.value),
					)
					const destination = result.destinations?.[0]
					const delivered = destination?.status === "delivered" || result.delivered > 0
					const retryable = destination == null || destination.status === "failed"
					const exhausted = claimed.attemptCount >= NOTIFICATION_MAX_ATTEMPTS
					const retryDelayMs = Num.ReducerMin.combine(
						Num.multiply(30_000, 2 ** Num.decrement(claimed.attemptCount)),
						Num.multiply(15, 60_000),
					)
					const finishedAt = yield* Clock.currentTimeMillis

					const finished = yield* dbExecute((db) =>
						db.run(
							PG.update(ErrorNotificationDeliveries)
								.set(
									delivered
										? {
												status: "success",
												attemptedAt: finishedAt,
												errorMessage: null,
												claimedAt: null,
												claimExpiresAt: null,
												claimedBy: null,
												updatedAt: finishedAt,
											}
										: retryable && !exhausted
											? {
													status: "queued",
													scheduledAt: Num.sum(finishedAt, retryDelayMs),
													attemptedAt: finishedAt,
													errorMessage:
														destination?.error ?? "Notification delivery failed",
													claimedAt: null,
													claimExpiresAt: null,
													claimedBy: null,
													updatedAt: finishedAt,
												}
											: {
													status: "failed",
													attemptedAt: finishedAt,
													errorMessage:
														destination?.error ??
														destination?.status ??
														"Notification delivery failed",
													claimedAt: null,
													claimExpiresAt: null,
													claimedBy: null,
													updatedAt: finishedAt,
												},
								)
								.where(($) => ownsNotificationClaim($, claimed))
								.returning("id"),
						),
					)
					if (finished.length === 0) {
						yield* Effect.logInfo("Skipped a delivery finish another claim beat").pipe(
							Effect.annotateLogs({
								deliveryId: claimed.id,
								attemptCount: claimed.attemptCount,
								delivered,
							}),
						)
					}
				}),
			{ concurrency: 5 },
		)
	})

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
							$.agentName.eq(SYSTEM_AGENT_NAME),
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
		if (expired.length === 0) return 0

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
				yield* db.run(
					PG.insertInto(ErrorTickStates)
						.values({
							orgId,
							processedThrough: initialProcessedThrough,
							bootstrapCompleted: false,
							claimToken: null,
							claimExpiresAt: null,
							updatedAt: nowMs,
						})
						.onConflictDoNothing({ target: ["orgId"] }),
				)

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

				const claimed = yield* db.run(
					PG.update(ErrorTickStates)
						.set({
							claimToken,
							claimExpiresAt: Num.sum(nowMs, TICK_CLAIM_TTL_MS),
							updatedAt: nowMs,
						})
						.where(($) => [PG.inSubquery($.orgId, claimable)])
						.returning("processedThrough", "bootstrapCompleted"),
				)
				return claimed
			}),
		)
		const row = claim[0]
		if (row === undefined) return null
		const windowStartMs = row.processedThrough
		return {
			claimToken,
			isBootstrap: !row.bootstrapCompleted,
			windowStartMs,
			windowEndMs: Num.ReducerMin.combine(Num.sum(windowStartMs, TICK_MAX_WINDOW_MS), cutoffMs),
		}
	})

	const releaseTickClaim = (orgId: OrgId, claimToken: string, nowMs: number) =>
		dbExecute((db) =>
			db.run(
				PG.update(ErrorTickStates)
					.set({ claimToken: null, claimExpiresAt: null, updatedAt: nowMs })
					.where(($) => [$.orgId.eq(orgId), $.claimToken.eq(claimToken)]),
			),
		).pipe(Effect.ignore)

	const processOrg = Effect.fn("ErrorsService.processOrg")(function* (
		orgId: OrgId,
		cutoffMs: number,
		nowMs: number,
		runRetention: boolean,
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
			Effect.tapError(() => releaseTickClaim(orgId, tickWindow.claimToken, nowMs)),
		)
		// The actor exists after an org's first tick, so the insert path is a
		// once-per-org cost rather than a per-tick round-trip.
		const systemActor =
			preamble.actorRow !== null
				? rowToActor(preamble.actorRow)
				: yield* ensureSystemActor(orgId).pipe(
						Effect.tapError(() => releaseTickClaim(orgId, tickWindow.claimToken, nowMs)),
					)
		const policy = preamble.policyRow ?? defaultPolicy(orgId, nowMs)

		const leasesExpired = yield* expireLeasesForOrg(
			orgId,
			nowMs,
			preamble.expiredLeases,
			systemActor,
		).pipe(Effect.tapError(() => releaseTickClaim(orgId, tickWindow.claimToken, nowMs)))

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
		).pipe(Effect.tapError(() => releaseTickClaim(orgId, tickWindow.claimToken, nowMs)))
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
						Effect.tapError(() => releaseTickClaim(orgId, tickWindow.claimToken, nowMs)),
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
				Num.multiply(ceil(Num.divideUnsafe(widthMinutes, 2)), TICK_MINUTE_MS),
			)
			return scanWindow(nextEndMs).pipe(
				Effect.flatMap((issuesRaw) =>
					shedWindow({ windowEndMs: nextEndMs, issuesRaw, splits: Num.increment(state.splits) }),
				),
			)
		}
		const { windowEndMs, issuesRaw, splits } = yield* shedWindow({
			windowEndMs: tickWindow.windowEndMs,
			issuesRaw: yield* scanWindow(tickWindow.windowEndMs),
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

		const persistence = yield* dbExecute((db) =>
			persistErrorTickWindow(db, {
				orgId,
				actorId: systemActor.id,
				rows: Arr.map(rows, (row) => ({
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
					count: row.count,
					firstSeenMs: row.firstSeenMs,
					lastSeenMs: row.lastSeenMs,
				})),
				policy,
				destinationIds: parsePolicyDestinations(policy.destinationIdsJson),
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
				const versionsByFingerprint = new Map(
					Arr.map(rows, (row) => [row.fingerprintHash, row.serviceVersions]),
				)
				yield* Effect.forEach(
					verifyingIssues,
					(issue) => {
						const observed = versionsByFingerprint.get(issue.fingerprintHash)
						if (observed === undefined) return Effect.void
						return fixVerification
							.refuteOnPostMergeOccurrence(orgId, issue.id, observed, nowMs)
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
									),
								),
							)
					},
					{ discard: true },
				)
			}
		}

		// The authoritative state and notification outbox are committed above.
		// Starting the agent remains best-effort and runs only after that commit.
		yield* Effect.forEach(persistence.pendingTriages, (pending) =>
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
			if (toDelete.length > 0) {
				const ids = Arr.map(toDelete, (r) => r.id)
				yield* dbExecute((db) =>
					db.run(
						PG.deleteFrom(ErrorIncidents).where(($) => [
							$.orgId.eq(orgId),
							$.issueId.in_(...ids),
						]),
					),
				)
				yield* dbExecute((db) =>
					db.run(
						PG.deleteFrom(ErrorIssueStates).where(($) => [
							$.orgId.eq(orgId),
							$.issueId.in_(...ids),
						]),
					),
				)
				yield* dbExecute((db) =>
					db.run(
						PG.deleteFrom(ErrorIssueEvents).where(($) => [
							$.orgId.eq(orgId),
							$.issueId.in_(...ids),
						]),
					),
				)
				// Rows that only mean something next to their issue. No FK cascades exist,
				// so each is deleted here. Investigations are left: each keys a chat session
				// whose storage only the AI worker can release.
				yield* dbExecute((db) =>
					db.run(
						PG.deleteFrom(ErrorIssueVerifications).where(($) => [
							$.orgId.eq(orgId),
							$.issueId.in_(...ids),
						]),
					),
				)
				yield* dbExecute((db) =>
					db.run(
						PG.deleteFrom(ErrorIssuePullRequests).where(($) => [
							$.orgId.eq(orgId),
							$.issueId.in_(...ids),
						]),
					),
				)
				yield* dbExecute((db) =>
					db.run(
						PG.deleteFrom(IssueEscalations).where(($) => [
							$.orgId.eq(orgId),
							$.issueId.in_(...ids),
						]),
					),
				)
				// The issues merged into a purged one get back what they brought, as an unmerge
				// hands it back: their own hash is their primary again, the rest their aliases.
				const freed = yield* dbExecute((db) =>
					db.run(
						PG.from(ErrorIssues)
							.select("id", "fingerprintHash")
							.where(($) => [$.orgId.eq(orgId), $.mergedIntoIssueId.in_(...ids)]),
					),
				)
				yield* Effect.forEach(
					freed,
					(issue) =>
						dbExecute((db) =>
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
										.where(($) => [$.orgId.eq(orgId), $.originIssueId.eq(issue.id)]),
								),
							),
						),
					{ discard: true },
				)
				// Whatever the purged issues still own stops landing anywhere.
				yield* dbExecute((db) =>
					db.run(
						PG.deleteFrom(ErrorIssueFingerprints).where(($) => [
							$.orgId.eq(orgId),
							$.issueId.in_(...ids),
						]),
					),
				)
				yield* dbExecute((db) =>
					db.run(
						PG.update(ErrorIssues)
							.set({ mergedIntoIssueId: null, updatedAt: nowMs })
							.where(($) => [$.orgId.eq(orgId), $.mergedIntoIssueId.in_(...ids)]),
					),
				)
				yield* dbExecute((db) =>
					db.run(PG.deleteFrom(ErrorIssues).where(($) => [$.orgId.eq(orgId), $.id.in_(...ids)])),
				)
			}
			return {
				issuesArchived: Num.sum(archivedRows.length, staleFingerprintRows.length),
				issuesDeleted: toDelete.length,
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

	// A skipped org's cursor must not freeze: `claimTickWindow` resumes from it,
	// so an org that returns after a quiet month would replay that month five
	// minutes per tick before reaching the errors it has now.
	//
	// The orgs passed here were skipped because this tick's discovery found no
	// error events for them, so their cursor moves forward without a scan. It is
	// parked `TICK_IDLE_CURSOR_TRAIL_MS` short of the cutoff, for errors that
	// arrive late, and moved only once it trails that by a full window: one write
	// per idle org every few minutes.
	//
	// A cursor older than the discovery window was not being moved: the tick or
	// discovery was down, or the row predates this. Whatever errors that stretch
	// holds would otherwise be dropped, so the org's first error minute in it is
	// looked up (one keyed read) and the cursor is set there; the org is returned
	// to be scanned this tick. It hops error to error on later ticks until the
	// lookup finds nothing, and is then parked like any idle org. The lookup
	// reaches back `TICK_IDLE_RECOVERY_HORIZON_MS` at most.
	//
	// An org that is being scanned never comes through here and always replays
	// from its cursor. Callers skip this when discovery failed: the reused set
	// proves nothing about who is idle.
	const advanceIdleCursors = Effect.fn("ErrorsService.advanceIdleCursors")(function* (
		idleOrgs: ReadonlyArray<OrgId>,
		cutoffMs: number,
		nowMs: number,
	) {
		if (idleOrgs.length === 0) return []
		const idle = new Set(idleOrgs)
		const parkedAtMs = Num.subtract(cutoffMs, TICK_IDLE_CURSOR_TRAIL_MS)
		const horizonMs = Num.subtract(cutoffMs, TICK_IDLE_RECOVERY_HORIZON_MS)
		// A lease that has lapsed belongs to a tick that died mid-org. Left in
		// place it would pin the cursor for as long as the org stays idle.
		const unclaimed = ($: PG.ColumnAccessor<typeof ErrorTickStates.columns>) =>
			PG.or($.claimExpiresAt.isNull(), $.claimExpiresAt.lte(nowMs))
		const tickStates = yield* dbExecute((db) =>
			db.run(
				PG.from(ErrorTickStates)
					.select("orgId", "processedThrough")
					.where(($) => [
						$.processedThrough.lte(Num.subtract(parkedAtMs, TICK_MAX_WINDOW_MS)),
						unclaimed($),
					]),
			),
		)
		const trailing = Arr.filter(tickStates, (row) => idle.has(row.orgId))

		// `skip locked` for the reason `claimTickWindow` has it: a lapsed lease can
		// still have its apply transaction open, holding the row. Waiting on that
		// lock here would stall the whole tick; the row is picked up next time.
		const moveCursors = (orgIds: ReadonlyArray<OrgId>, toMs: number) =>
			Effect.forEach(
				Arr.chunksOf(orgIds, TICK_CURSOR_UPDATE_CHUNK),
				(chunk) =>
					dbExecute((db) =>
						db.run(
							PG.update(ErrorTickStates)
								.set({
									processedThrough: toMs,
									claimToken: null,
									claimExpiresAt: null,
									updatedAt: nowMs,
								})
								.where(($) => [
									PG.inSubquery(
										$.orgId,
										PG.from(ErrorTickStates)
											.select("orgId")
											.where(($inner) => [
												$inner.orgId.in_(...chunk),
												$inner.processedThrough.lt(toMs),
												unclaimed($inner),
											])
											.forUpdate({ skipLocked: true }),
									),
								]),
						),
					),
				{ discard: true },
			)

		const isObserved = (row: { readonly processedThrough: number }) =>
			row.processedThrough >= Num.subtract(nowMs, ERROR_ACTIVE_DISCOVERY_WINDOW_MS)

		// A quarantined org stays where it is until the quarantine ends, so it is
		// passed over before the cap: counted, it would keep a lookup from an org
		// behind it on every one of those ticks. Probed a cap-sized wave at a time,
		// so the common case is one wave and a wall of quarantined orgs is not
		// read through one by one.
		const probed = yield* Effect.reduce(
			Arr.chunksOf(
				// Most recent first: a short outage gap before rows that are weeks old.
				Arr.sort(
					Arr.filter(trailing, (row) => !isObserved(row)),
					Order.flip(
						Order.mapInput(
							Order.Number,
							(row: (typeof trailing)[number]) => row.processedThrough,
						),
					),
				),
				TICK_IDLE_RECOVERY_LOOKUPS,
			),
			(): ReadonlyArray<(typeof trailing)[number]> => [],
			(found, wave) =>
				found.length >= TICK_IDLE_RECOVERY_LOOKUPS
					? Effect.succeed(found)
					: Effect.forEach(wave, (row) => isOrgWarehouseQuarantined(edgeCache, row.orgId), {
							concurrency: 4,
						}).pipe(
							Effect.map((quarantined) => [
								...found,
								...Arr.filter(wave, (_, index) => !quarantined[index]),
							]),
						),
		)
		const lookups = probed.slice(0, TICK_IDLE_RECOVERY_LOOKUPS)

		// Where each unobserved org's cursor belongs: its first error minute, or
		// the parking point when the stretch is empty. A failed lookup leaves the
		// cursor alone for the next tick.
		const recovered = yield* Effect.forEach(
			lookups,
			(row) =>
				Effect.gen(function* () {
					const cursorMs = row.processedThrough
					const fromMs = Num.ReducerMax.combine(cursorMs, horizonMs)
					const rows = yield* (
						warehouse
							.compiledQuery(
								systemTenant(row.orgId, SYSTEM_USER_ID),
								CH.compile(CH.errorTickFirstErrorMinuteQuery(), {
									orgId: row.orgId,
									startTime: DateTime.makeUnsafe(fromMs),
									endTime: DateTime.makeUnsafe(cutoffMs),
								}),
								{ profile: "discovery", context: "errorTickFirstErrorMinute" },
							)
							// The executor adds a client buffer and retries on top of the
							// profile's 5s. A slow lookup is retried next tick, not waited on.
							.pipe(Effect.timeout(TICK_IDLE_RECOVERY_LOOKUP_TIMEOUT_MS))
					)
					if (cursorMs < horizonMs) {
						yield* Effect.logInfo("Idle error tick cursor moved past the recovery horizon").pipe(
							Effect.annotateLogs({
								orgId: row.orgId,
								skippedFromMs: cursorMs,
								skippedMs: Num.subtract(horizonMs, cursorMs),
							}),
						)
					}
					const first = rows[0]
					const firstErrorMs = first === undefined ? null : DateTime.toEpochMillis(first.minute)
					return [{ orgId: row.orgId, firstErrorMs }]
				}).pipe(
					Effect.catchCause((cause) =>
						Cause.hasInterruptsOnly(cause)
							? Effect.interrupt
							: Effect.logWarning("Idle error tick cursor lookup failed").pipe(
									Effect.annotateLogs({ orgId: row.orgId, error: summarizeCause(cause) }),
									Effect.as([]),
								),
					),
				),
			{ concurrency: 4 },
		).pipe(Effect.map((results) => results.flat()))

		const parked = [
			...Arr.map(Arr.filter(trailing, isObserved), (row) => row.orgId),
			...Arr.map(
				Arr.filter(recovered, (row) => row.firstErrorMs === null),
				(row) => row.orgId,
			),
		]
		yield* moveCursors(parked, parkedAtMs)
		const recovering = Arr.flatMap(recovered, (row) =>
			row.firstErrorMs === null ? [] : [{ orgId: row.orgId, firstErrorMs: row.firstErrorMs }],
		)
		yield* Effect.forEach(recovering, (row) => moveCursors([row.orgId], row.firstErrorMs), {
			discard: true,
		})

		yield* Effect.annotateCurrentSpan({
			"maple.errors.idle_cursors_parked": parked.length,
			"maple.errors.idle_cursors_recovering": recovering.length,
		})
		return Arr.map(recovering, (row) => row.orgId)
	})

	// Align to the latest completed minute. Per-org cursor leases serialize
	// overlapping cron invocations; the cursor advances atomically with issue,
	// incident, audit-event, and notification-outbox writes.
	const runTick: ErrorsServiceApi["runTick"] = Effect.gen(function* () {
		const nowMs = yield* Clock.currentTimeMillis
		const cutoffMs = Num.subtract(
			Num.multiply(mathFloor(Num.divideUnsafe(nowMs, TICK_MINUTE_MS)), TICK_MINUTE_MS),
			TICK_INGESTION_LAG_MS,
		)

		const retentionRan =
			Num.remainder(
				mathFloor(Num.divideUnsafe(nowMs, RETENTION_PHASE_PERIOD_MS)),
				RETENTION_PHASE_EVERY_N_TICKS,
			) === 0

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

		const { active: activeOrgs, discovered } = yield* resolveActiveOrgs([...knownOrgs], nowMs)
		// Orgs that hold issue/incident state must be scanned even with no recent
		// errors: the scan returning empty is what drives auto-resolution and
		// aging. Only pure ingest-key-only orgs with neither recent errors nor
		// existing state are skipped.
		const withState = new Set<OrgId>([...stateOrgs, ...issueOrgs])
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
				runWarehouseOrgTurn(edgeCache, org, nowMs, processOrg(org, cutoffMs, nowMs, retentionRan), {
					skipped: emptyResult,
					skipMessage: "Skipping org with quarantined warehouse",
					failureMessage: "Error tick failed for org",
					failed: Ref.update(orgFailures, (n) => Num.increment(n)).pipe(Effect.as(emptyResult)),
				}),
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

	return ErrorsService.of({
		transitionIssue,
		claimIssue,
		proposeFix,
		recordAnomalyLinkEvent,
		runTick,
	})
})

export class ErrorsService extends Context.Service<ErrorsService, ErrorsServiceApi>()(
	"@maple/backend/services/ErrorsService",
	{ make },
) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				WarehouseQueryService.layer,
				OrgClickHouseSettingsService.layer,
				ErrorActorsService.layer,
				ErrorIssueWorkflowService.layer,
				ErrorPolicyService.layer,
				NotificationDispatcher.layer,
				IssueFixVerificationService.layer,
				InvestigationStarter.layer,
			),
		),
	)
}
