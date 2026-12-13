import {
	type ErrorIssueDocument,
	type ErrorIssueLeaseConflictError,
	type ErrorIssueNotFoundError,
	type ErrorPersistenceError,
	type ActorId,
	type ErrorIssueId,
	ErrorIssueTransitionError,
	ErrorValidationError,
	type OrgId,
	type WorkflowState,
	CLOSED_WORKFLOW_STATES,
	canReachInReview,
	ErrorIssuePullRequestInvalidError,
	fixProposalRoute,
	parsePullRequestUrl,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	ErrorIssues,
	type ErrorIssueRow,
	ErrorIssueStates,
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
	Ref,
} from "effect"
import { STALE_MS, sweepAbandonedInvestigations } from "@maple/backend/services/errors/investigation-stale"
import { InvestigationStarter } from "@maple/backend/services/errors/InvestigationStarter"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { selectDistinctOrgIds } from "@maple/backend/platform/distinct-org-ids"
import { Env } from "@maple/backend/platform/Env"
import { NotificationDispatcher } from "@maple/backend/services/alerts/NotificationDispatcher"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { OrgClickHouseSettingsService } from "@maple/backend/services/org/OrgClickHouseSettingsService"
import { EdgeCacheService } from "@maple/cache"
import { runWarehouseOrgTurn } from "@maple/backend/services/warehouse/warehouse-org-quarantine"
import { ErrorActorsService } from "./ErrorActorsService"
import { ErrorIssueWorkflowService, leaseConflict } from "./ErrorIssueWorkflowService"
import { IssueFixVerificationService } from "./IssueFixVerificationService"
import { ErrorPolicyService } from "./ErrorPolicyService"
import { makeErrorDatabaseExecute } from "./error-persistence"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import { systemTenant } from "@maple/backend/services/auth/system-tenant"
import { makeErrorNotificationOutbox } from "./error-notification-outbox"
import { makeAdvanceIdleCursors } from "./error-idle-cursors"
import { makeErrorOrgEvaluation } from "./error-org-evaluation"
import { SYSTEM_USER_ID, TICK_MINUTE_MS, ERROR_ACTIVE_DISCOVERY_WINDOW_MS } from "./error-tick-window"

export { CANDIDATE_RETENTION_MS, NOTIFICATION_DELIVERY_PRUNE_BATCH } from "./error-org-evaluation"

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
const ACTIVE_ORGS_CACHE_TTL_S = Num.multiply(Num.multiply(6, 60), 60)

/**
 * Retention runs one tick an hour. The phase is bucketed on the CRON period,
 * not on the evaluator's catch-up window: the alerting cron fires every minute,
 * so lifecycle work is bucketed on that one-minute cadence.
 */
const RETENTION_PHASE_PERIOD_MS = 60_000
const RETENTION_PHASE_EVERY_N_TICKS = 60
const DEFAULT_LEASE_DURATION_MS = Num.multiply(30, 60_000)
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
	const parsePolicyDestinations = policies.parseNotificationDestinationIds
	const warehouse = yield* WarehouseQueryService
	const orgChSettings = yield* OrgClickHouseSettingsService
	const edgeCache = yield* EdgeCacheService
	const env = yield* Env
	const dispatcher = yield* NotificationDispatcher

	const processOrg = yield* makeErrorOrgEvaluation
	const dbExecute = makeErrorDatabaseExecute(database, "ErrorsService")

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

	const { touchActor } = actorService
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

	const processNotificationOutbox = makeErrorNotificationOutbox(dbExecute, dispatcher, issueLinkUrl)

	// Align to the latest completed minute. Per-org cursor leases serialize
	// overlapping cron invocations; the cursor advances atomically with issue,
	// incident, audit-event, and notification-outbox writes.
	const runTick: ErrorsServiceApi["runTick"] = Effect.gen(function* () {
		const nowMs = yield* Clock.currentTimeMillis
		const cutoffMs = Num.subtract(
			Num.multiply(Math.floor(Num.divideUnsafe(nowMs, TICK_MINUTE_MS)), TICK_MINUTE_MS),
			TICK_INGESTION_LAG_MS,
		)

		const retentionRan =
			Num.remainder(
				Math.floor(Num.divideUnsafe(nowMs, RETENTION_PHASE_PERIOD_MS)),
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
