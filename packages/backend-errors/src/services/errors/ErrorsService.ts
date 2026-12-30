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
	MACHINE_OWNED_WORKFLOW_STATES,
	WORKFLOW_TRANSITIONS,
	canReachInReview,
	ErrorIssuePullRequestInvalidError,
	fixProposalRoute,
	parsePullRequestUrl,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { ErrorIssues } from "@maple/db/tables"
import { parseWarehouseDateTime } from "@maple/query-engine"
import { Array as Arr, Number as Num, Clock, Context, Effect, Layer, Option } from "effect"
import { InvestigationStarter } from "@maple/backend-errors/InvestigationStarter"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { Env } from "@maple/backend-platform/Env"
import { WarehouseConfig } from "@maple/backend-platform/WarehouseConfig"
import { NotificationDispatcher } from "@maple/backend-notifications/NotificationDispatcher"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { OrgClickHouseRuntimeConfig } from "@maple/backend-core/org/OrgClickHouseRuntimeConfig"
import { EdgeCacheService } from "@maple/cache"
import { ErrorActorsService } from "./ErrorActorsService"
import { claimedLeaseMs, ErrorIssueWorkflowService, leaseConflict } from "./ErrorIssueWorkflowService"
import { IssueFixVerificationService } from "./IssueFixVerificationService"
import { ErrorPolicyService } from "./ErrorPolicyService"
import { makeErrorDatabaseExecute } from "./error-persistence"
import { ErrorTick } from "./error-tick"
import { ErrorIssueNotifications } from "./error-issue-notifications"
import { InvestigationAlertHooks } from "./investigation-alert-hooks"

export { CANDIDATE_RETENTION_MS, NOTIFICATION_DELIVERY_PRUNE_BATCH } from "./error-org-evaluation"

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
	| OrgClickHouseRuntimeConfig
	| EdgeCacheService
	| Env
	| WarehouseConfig
	| NotificationDispatcher
	| ErrorActorsService
	| ErrorIssueWorkflowService
	| ErrorPolicyService
	| InvestigationStarter
	| InvestigationAlertHooks
	| IssueFixVerificationService
> = Effect.gen(function* () {
	const database = yield* Database
	const actorService = yield* ErrorActorsService
	const workflow = yield* ErrorIssueWorkflowService
	const fixVerification = yield* IssueFixVerificationService
	const dbExecute = makeErrorDatabaseExecute(database, "ErrorsService")

	const notifications = yield* ErrorIssueNotifications.make
	const { maybeNotifyClaim, maybeNotifyTransition } = notifications
	const { runTick } = yield* ErrorTick.make.pipe(
		Effect.provideService(ErrorIssueNotifications, notifications),
	)

	const { touchActor } = actorService
	const { requireIssue, hydrateIssue, recordEvent, applyTransition } = workflow

	const transitionIssue: ErrorsServiceApi["transitionIssue"] = Effect.fn("ErrorsService.transitionIssue")(
		function* (orgId, actorId, issueId, toState, opts) {
			yield* Effect.annotateCurrentSpan({
				orgId,
				"maple.issue.id": issueId,
				"maple.errors.to_state": toState,
			})
			const timestamp = yield* Clock.currentTimeMillis
			const current = yield* requireIssue(orgId, issueId)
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
			const changesSnooze =
				toState === "wontfix" && snoozeUntilMs !== undefined && snoozeUntilMs !== current.snoozeUntil

			// Checked before the lease is taken, so a stale move writes nothing. A move to the
			// state the issue already has stays a no-op, unless it would change the snooze.
			if (
				opts?.expectedState !== undefined &&
				opts.expectedState !== current.workflowState &&
				(current.workflowState !== toState || changesSnooze)
			) {
				return yield* new ErrorIssueTransitionError({
					message: `This issue is now '${current.workflowState}', not '${opts.expectedState}'. Another change landed first; refresh and retry.`,
					issueId,
					fromState: current.workflowState,
					toState,
				})
			}

			// Validate transition legality before taking a lease so illegal moves (e.g.
			// `cancelled`/`wontfix` → `in_progress`) never acquire a lease or write a `claim` event.
			if (
				current.workflowState !== toState &&
				!WORKFLOW_TRANSITIONS[current.workflowState].includes(toState)
			) {
				const offered = Arr.filter(
					WORKFLOW_TRANSITIONS[current.workflowState],
					(target) => !MACHINE_OWNED_WORKFLOW_STATES.has(target),
				)
				return yield* new ErrorIssueTransitionError({
					message:
						offered.length === 0
							? `Cannot move an issue out of '${current.workflowState}'.`
							: `Cannot move an issue from '${current.workflowState}' to '${toState}'. From '${current.workflowState}' it can go to: ${Arr.join(offered, ", ")}.`,
					issueId,
					fromState: current.workflowState,
					toState,
				})
			}

			// Moving an issue to `in_progress` IS claiming it, so take the lease.
			// This is the path the agents in the internal org actually used — walk
			// `triage → in_progress` by hand, then `→ in_review` — and it left every
			// issue unclaimed, which is why the lease had never once been held.
			// Best-effort: somebody else holding the lease is not a reason to refuse a
			// state change a human or agent is entitled to make, and `applyTransition`
			// already renews the lease of a holder who is still working.
			if (toState === "in_progress" && actorId !== null) {
				yield* holdLease(orgId, actorId, issueId, timestamp, {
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
				...Option.match(Option.fromUndefinedOr(opts?.note), {
					onNone: () => undefined,
					onSome: (note) => ({ note }),
				}),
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
						Option.getOrUndefined(
							Option.map(Option.fromUndefinedOr(opts?.whileState), (whileState) =>
								$.workflowState.eq(whileState),
							),
						),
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

	/**
	 * The lease for work that implies one. A lease the actor already holds keeps its claim, and so
	 * the length it asked for; only a new one gets the default.
	 */
	const holdLease = Effect.fn("ErrorsService.holdLease")(function* (
		orgId: OrgId,
		actorId: ActorId,
		issueId: ErrorIssueId,
		timestamp: number,
		opts?: { readonly whileState?: WorkflowState },
	) {
		const [held] = yield* dbExecute((db) =>
			db.run(
				PG.update(ErrorIssues)
					.set(($) => ({
						leaseExpiresAt: PG.greatest(
							$.leaseExpiresAt,
							PG.typedValue(
								ErrorIssues.columns.leaseExpiresAt,
								Num.sum(timestamp, DEFAULT_LEASE_DURATION_MS),
							),
						),
						updatedAt: timestamp,
					}))
					.where(($) => [
						$.orgId.eq(orgId),
						$.id.eq(issueId),
						$.leaseHolderActorId.eq(actorId),
						$.leaseExpiresAt.gte(timestamp),
						Option.getOrUndefined(
							Option.map(Option.fromUndefinedOr(opts?.whileState), (whileState) =>
								$.workflowState.eq(whileState),
							),
						),
					])
					.returning(),
			),
		)
		if (held !== undefined) {
			// Nothing after this renews an issue already in review, so a longer claim gets its length here.
			const leaseMs = yield* dbExecute((db) => claimedLeaseMs(db, held))
			const leaseExpiresAt = Num.max(held.leaseExpiresAt ?? timestamp, Num.sum(timestamp, leaseMs))
			const { claimedAt } = held
			if (claimedAt === null || leaseExpiresAt === held.leaseExpiresAt)
				return { row: held, leaseExpiresAt }
			// Only the claim read above: the same actor may have claimed again since, for less time.
			yield* dbExecute((db) =>
				db.run(
					PG.update(ErrorIssues)
						.set({ leaseExpiresAt })
						.where(($) => [
							$.orgId.eq(orgId),
							$.id.eq(issueId),
							$.leaseHolderActorId.eq(actorId),
							$.claimedAt.eq(claimedAt),
							$.leaseExpiresAt.lt(leaseExpiresAt),
						]),
				),
			)
			return { row: { ...held, leaseExpiresAt }, leaseExpiresAt }
		}
		return yield* acquireLease(orgId, actorId, issueId, DEFAULT_LEASE_DURATION_MS, timestamp, opts)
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
			if (CLOSED_WORKFLOW_STATES.has(current.workflowState) || current.workflowState === "wontfix") {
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
					payload: { viaClaim: true, leaseDurationMs: leaseMs },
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
			const { row, leaseExpiresAt } = yield* holdLease(orgId, actorId, issueId, timestamp)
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

	return ErrorsService.of({
		transitionIssue,
		claimIssue,
		proposeFix,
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
				OrgClickHouseRuntimeConfig.layer,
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
