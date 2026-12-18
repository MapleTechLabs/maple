import {
	type ErrorIssueVerificationId,
	type ErrorPersistenceError,
	MAX_VERIFICATION_ATTEMPTS,
	type OrgId,
	type VerificationVerdict,
} from "@maple/domain/http"
import { UserId } from "@maple/primitives"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	ErrorIssuePullRequests,
	ErrorIssues,
	ErrorIssueVerifications,
	Investigations,
	type ErrorIssueVerificationRow,
} from "@maple/db/tables"
import { CH } from "@maple/query-engine"
import {
	Number as Num,
	Cause,
	Clock,
	Context,
	DateTime,
	Effect,
	Layer,
	Option,
	Schema,
	Array as Arr,
} from "effect"
import { InvestigationStarter } from "@maple/backend/services/errors/InvestigationStarter"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { enqueueFixVerification } from "@maple/backend/services/errors/fix-verification-enqueue"
import { IssueFixVerificationService } from "./IssueFixVerificationService"
import { issueFingerprintHashes } from "./issue-fingerprints"
import { makeErrorDatabaseExecute } from "./error-persistence"
import { systemTenant } from "@maple/backend/services/auth/system-tenant"

const decodeUserIdSync = Schema.decodeUnknownSync(UserId)
const SYSTEM_USER_ID = decodeUserIdSync("system-errors")

/**
 * Verifications examined per tick. The tick runs every minute and each row costs
 * one warehouse read plus (usually) one workflow start, so the cap is what keeps
 * a burst of simultaneous merges from turning one minute's tick into a long
 * outbound-call queue. Leftovers are simply due again next minute.
 */
const MAX_VERIFICATIONS_PER_TICK = 20

/**
 * Distinct versions read per occurrence scan. Membership against the baseline
 * is the decision, so a build dropped from the result could be the single
 * post-merge build that refutes the fix — a full page is treated as incomplete
 * evidence below rather than silently classified from the head.
 */
const VERSION_SCAN_LIMIT = 1000

/**
 * Split one window's version rows against the merge-time baseline.
 *
 * Occurrences with no reported build cannot be attributed either way: counting
 * one as post-merge would refute every fix from a service that does not report
 * `service.version`, and counting it as a stale client would hide a real
 * failure. They are tallied as `unattributed`, and any nonzero tally (or a
 * truncated scan) must force the verdict toward `inconclusive` — evidence that
 * exists but cannot be read is not a clean window.
 */
export const splitVersionRows = (
	rows: ReadonlyArray<{ readonly serviceVersion: string; readonly count: number }>,
	baselineVersions: ReadonlyArray<string>,
	scanLimit: number,
): { postMerge: number; staleClients: number; unattributed: number } => {
	const baseline = new Set(baselineVersions)
	let postMerge = 0
	let staleClients = 0
	let unattributed = 0
	for (const entry of rows) {
		if (entry.serviceVersion === "") unattributed = Num.sum(unattributed, entry.count)
		else if (baseline.has(entry.serviceVersion)) staleClients = Num.sum(staleClients, entry.count)
		else postMerge = Num.sum(postMerge, entry.count)
	}
	// A full page means versions beyond the cap were dropped, and any one of
	// them could be decisive. Marked unattributed so the verdict cannot claim
	// the window was clean.
	if (rows.length >= scanLimit) unattributed = Num.increment(unattributed)
	return { postMerge, staleClients, unattributed }
}

/**
 * Turn a finished verification investigation into a verdict.
 *
 * The mapping reads backwards until you hold the question the run was asked.
 * For an incident, `diagnosed` means the agent established a cause and that
 * is the good outcome. For a verification, the agent was pointed at an error
 * whose occurrence counts already looked clean and asked to find anything
 * that contradicts the fix — so establishing a live cause means the fix did
 * NOT hold, and failing to establish one corroborates that it did.
 *
 * `failed` is not a verdict either way: the run never reached an answer, so
 * it is inconclusive and gets the retry the status earns it.
 */
export const verdictFromInvestigationStatus = (
	investigationStatus: string,
): { readonly verdict: VerificationVerdict; readonly reason: string } => {
	if (investigationStatus === "diagnosed") {
		return {
			verdict: "not_fixed",
			reason: "The verification agent established a live cause for this error after the merge.",
		}
	}
	if (investigationStatus === "inconclusive") {
		return {
			verdict: "verified",
			reason: "No occurrences from post-merge builds, and the verification agent found nothing contradicting the fix.",
		}
	}
	return {
		verdict: "inconclusive",
		reason: `The verification run ended as '${investigationStatus}' without reaching an answer.`,
	}
}

export interface FixVerificationTickResult {
	readonly examined: number
	readonly refuted: number
	readonly investigationsStarted: number
	readonly verdictsApplied: number
	readonly skipped: number
	/** Rows settled as `abandoned` because their issue or pull request link is gone. */
	readonly abandoned: number
	/** Rows whose verdict could not be written this tick; they are due again next minute. */
	readonly failedRows: number
}

export interface FixVerificationTickServiceApi {
	/**
	 * Never fails. A tick that cannot read its own rows logs and reports nothing
	 * done — the rows stay `waiting` and are due again next minute, which is the
	 * right answer for a transient database problem and avoids a failed cron
	 * invocation for something that self-heals.
	 */
	readonly runTick: Effect.Effect<FixVerificationTickResult>
	/**
	 * Single-verification step for the Effect Cluster `FixVerificationWorkflow`.
	 * Returns the next epoch ms to wake (when still waiting, deferred, running an investigation, or
	 * re-armed for another attempt) or `null` once the verification is terminal.
	 */
	readonly verifyOne: (
		orgId: OrgId,
		verificationId: ErrorIssueVerificationId,
	) => Effect.Effect<{ readonly nextAtMs: number | null }>
}

const make: Effect.Effect<
	FixVerificationTickServiceApi,
	never,
	Database | WarehouseQueryService | IssueFixVerificationService | InvestigationStarter
> = Effect.gen(function* () {
	const database = yield* Database
	const warehouse = yield* WarehouseQueryService
	const verification = yield* IssueFixVerificationService
	const dbExecute = makeErrorDatabaseExecute(database, "FixVerificationTickService")

	const starter = yield* InvestigationStarter

	/**
	 * Split occurrences since the merge into "from a build that postdates the fix"
	 * and "from a build that was already running".
	 *
	 * Only the first is evidence against the fix. The second is what the whole
	 * baseline mechanism exists to discount — without it, any product with users
	 * on old builds could never have a fix verified.
	 */
	const occurrenceSplit = Effect.fn("FixVerificationTick.occurrenceSplit")(function* (
		row: ErrorIssueVerificationRow,
		fingerprintHash: string,
		nowMs: number,
	) {
		const owned = yield* dbExecute((db) =>
			issueFingerprintHashes(db, row.orgId, [{ id: row.issueId, fingerprintHash }]),
		)
		const fingerprintHashes = owned.get(row.issueId) ?? [fingerprintHash]
		const compiled = CH.compile(
			CH.errorIssueVersionsSinceQuery({ fingerprintHashes, limit: VERSION_SCAN_LIMIT }),
			{
				orgId: row.orgId,
				startTime: DateTime.makeUnsafe(row.mergedAt),
				endTime: DateTime.makeUnsafe(nowMs),
			},
		)
		const rows = yield* warehouse.compiledQuery(systemTenant(row.orgId, SYSTEM_USER_ID), compiled, {
			profile: "aggregation",
			context: "errorIssueVersionsSince",
		})
		return splitVersionRows(rows, row.baselineVersionsJson, VERSION_SCAN_LIMIT)
	})

	const verdictFromRun = verdictFromInvestigationStatus

	// Not annotated with the public signature: this one can fail on persistence.
	// `runTickSafely` below is what satisfies the never-failing contract.
	const runTick = Effect.gen(function* () {
		const nowMs = yield* Clock.currentTimeMillis

		/**
		 * Applying a verdict is guarded per row rather than per tick. `settledRuns`
		 * re-selects on `status = "running"` and only `applyVerdict` clears it, so a
		 * row that fails deterministically would otherwise abort the tick before
		 * phase 2 is reached — every minute, freezing every other issue in
		 * `verifying` with all-zero counters to show for it. Reports whether the
		 * verdict landed so the counters describe work actually done.
		 */
		const applyVerdictGuarded = (
			row: ErrorIssueVerificationRow,
			verdict: VerificationVerdict,
			note: string,
		) =>
			verification.applyVerdict(row, verdict, note, nowMs).pipe(
				Effect.as(true),
				Effect.catchCause((cause) =>
					Cause.hasInterruptsOnly(cause)
						? Effect.interrupt
						: Effect.logError("[FixVerification] could not apply a verdict").pipe(
								Effect.annotateLogs({
									orgId: row.orgId,
									verificationId: row.id,
									verdict,
									error: summarizeCause(cause),
								}),
								Effect.as(false),
							),
				),
			)

		// The two writes that are not verdicts, guarded per row for the same reason.
		const guardedWrite = (
			row: ErrorIssueVerificationRow,
			action: "abandon" | "defer",
			write: Effect.Effect<void, ErrorPersistenceError>,
		) =>
			write.pipe(
				Effect.as(true),
				Effect.catchCause((cause) =>
					Cause.hasInterruptsOnly(cause)
						? Effect.interrupt
						: Effect.logError("[FixVerification] could not update a verification").pipe(
								Effect.annotateLogs({
									orgId: row.orgId,
									verificationId: row.id,
									action,
									error: summarizeCause(cause),
								}),
								Effect.as(false),
							),
				),
			)

		// Phase 1: settle runs that have finished since the last tick. Done first so
		// a verification that already has an answer is not competing for this
		// minute's budget with one that still needs an agent.
		const settled = yield* verification.settledRuns(MAX_VERIFICATIONS_PER_TICK)
		const settledApplied = yield* Effect.forEach(settled, (run) => {
			const { verdict, reason } = verdictFromRun(run.investigationStatus)
			const note = run.summary === null ? reason : `${reason}\n\n${run.summary}`
			return applyVerdictGuarded(run.verification, verdict, note)
		})

		const due = yield* verification.dueVerifications(nowMs, MAX_VERIFICATIONS_PER_TICK)

		const outcomes = yield* Effect.forEach(due, (row) =>
			Effect.gen(function* () {
				const context = yield* dbExecute((db) =>
					db.run(
						PG.from(ErrorIssues)
							.innerJoin(ErrorIssuePullRequests, "pr", (issue, pr) =>
								pr.id
									.eq(row.pullRequestId)
									.and(pr.orgId.eq(issue.orgId))
									.and(pr.issueId.eq(issue.id)),
							)
							.select(($) => ({
								fingerprintHash: $.fingerprintHash,
								workflowState: $.workflowState,
								url: $.pr.url,
							}))
							.where(($) => [$.orgId.eq(row.orgId), $.id.eq(row.issueId)])
							.limit(1),
					),
				)
				const subject = context[0]
				if (subject === undefined) {
					// The issue or its link is gone, so no later tick can judge this row.
					// Left `waiting` it would hold a slot in every tick's page forever.
					const abandoned = yield* guardedWrite(
						row,
						"abandon",
						verification.abandonVerification(row, nowMs),
					)
					return abandoned ? "abandoned" : "failed"
				}

				const split = yield* occurrenceSplit(row, subject.fingerprintHash, nowMs).pipe(
					Effect.asSome,
					// Interrupts (isolate teardown) are NOT failures — re-raise them so the
					// tick cancels promptly instead of recording a non-answer for this row.
					Effect.catchCause((cause) =>
						Cause.hasInterruptsOnly(cause)
							? Effect.interrupt
							: Effect.logWarning("[FixVerification] occurrence split unavailable").pipe(
									Effect.annotateLogs({
										orgId: row.orgId,
										verificationId: row.id,
										error: summarizeCause(cause),
									}),
									// Leave the row waiting; the warehouse being down is not a verdict.
									// It goes to the back of the due queue, so an org whose warehouse
									// keeps failing does not sit ahead of every other org.
									Effect.andThen(
										guardedWrite(
											row,
											"defer",
											verification.deferVerification(row, nowMs),
										),
									),
									Effect.as(
										Option.none<{
											postMerge: number
											staleClients: number
											unattributed: number
										}>(),
									),
								),
					),
				)
				if (Option.isNone(split)) return "skipped"

				// The decisive case, and it needs no agent: the error fired from a build
				// that did not exist when the fix merged.
				if (split.value.postMerge > 0) {
					const applied = yield* applyVerdictGuarded(
						row,
						"not_fixed",
						`${split.value.postMerge} occurrence(s) since the merge came from builds that were not running when the fix landed.`,
					)
					return applied ? "refuted" : "failed"
				}

				// Occurrences that could not be attributed to a build make the window
				// unreadable: proceeding as though they did not happen is how an error
				// still firing from a version-less service gets `verified` and
				// auto-closed. Inconclusive, not a refutation — those occurrences may
				// equally be old clients — and `applyVerdict` re-arms one longer window
				// before handing the issue back to a human.
				if (split.value.unattributed > 0) {
					const applied = yield* applyVerdictGuarded(
						row,
						"inconclusive",
						"Occurrences since the merge carried no service.version (or the version scan was truncated), so they cannot be attributed to a pre- or post-merge build.",
					)
					return applied ? "verdict" : "failed"
				}

				// Nothing observed at all, from any build, and the window has run its
				// course. That is only meaningful if the issue had enough traffic for
				// silence to mean something — which is exactly what the window length
				// was computed from, so reaching here with a usable pre-merge rate is
				// itself the evidence. With no usable rate, say so rather than guess.
				const hadUsableRate = row.baselineRatePerHour > 0
				if (!hadUsableRate && split.value.staleClients === 0) {
					// A verdict, not a skip: the row leaves `waiting` for good here.
					const applied = yield* applyVerdictGuarded(
						row,
						"inconclusive",
						"This error fired too rarely before the merge for silence afterwards to confirm the fix.",
					)
					return applied ? "verdict" : "failed"
				}

				const enqueued = yield* enqueueFixVerification({
					verification: row,
					pullRequestUrl: subject.url,
					postMergeOccurrences: split.value.postMerge,
					staleClientOccurrences: split.value.staleClients,
				}).pipe(
					Effect.provideService(Database, database),
					Effect.provideService(InvestigationStarter, starter),
					// An interrupt here must never become `{ enqueued: false }`: the fallback
					// below reads that as "no agent available" and can write a terminal
					// `verified` verdict, auto-closing the issue on an isolate teardown.
					Effect.catchCause((cause) =>
						Cause.hasInterruptsOnly(cause)
							? Effect.interrupt
							: Effect.logWarning(
									"[FixVerification] could not enqueue verification agent",
								).pipe(
									Effect.annotateLogs({
										orgId: row.orgId,
										verificationId: row.id,
										error: summarizeCause(cause),
									}),
									Effect.as({ enqueued: false, reason: "error" } as const),
								),
					),
				)

				if (enqueued.enqueued) {
					yield* verification.markRunning(row, enqueued.investigationId, nowMs)
					return "started"
				}

				// No agent available. Rather than leaving the row waiting forever, fall
				// back to the deterministic reading: zero post-merge occurrences across a
				// window sized from this issue's own rate IS the evidence, and the agent
				// was only ever going to corroborate it. Recorded as a verdict so the
				// timeline says what happened and why.
				const fallbackVerdict: VerificationVerdict =
					Num.increment(row.attempt) >= MAX_VERIFICATION_ATTEMPTS || hadUsableRate
						? "verified"
						: "inconclusive"
				// A verdict, and the riskiest one in the tick — it can auto-close without
				// any agent pass — so it is counted as a verdict rather than a skip.
				const applied = yield* applyVerdictGuarded(
					row,
					fallbackVerdict,
					fallbackVerdict === "verified"
						? `No occurrences from post-merge builds across the verification window. (Verified from the occurrence data; no agent pass ran: ${enqueued.reason}.)`
						: `Verification could not reach a confident answer and no agent pass was available: ${enqueued.reason}.`,
				)
				return applied ? "verdict" : "failed"
			}),
		)

		const countOutcome = (outcome: (typeof outcomes)[number]) =>
			Arr.filter(outcomes, (candidate) => candidate === outcome).length
		const refuted = countOutcome("refuted")
		const investigationsStarted = countOutcome("started")
		const skipped = countOutcome("skipped")
		const abandoned = countOutcome("abandoned")
		const verdictsApplied = Num.sum(Arr.filter(settledApplied, Boolean).length, countOutcome("verdict"))
		const failedRows = Num.sum(
			Arr.filter(settledApplied, (applied) => !applied).length,
			countOutcome("failed"),
		)

		yield* Effect.annotateCurrentSpan({
			"maple.verification.examined": due.length,
			"maple.verification.refuted": refuted,
			"maple.verification.investigations_started": investigationsStarted,
			"maple.verification.verdicts_applied": verdictsApplied,
			"maple.verification.skipped": skipped,
			"maple.verification.abandoned": abandoned,
			"maple.verification.failed_rows": failedRows,
		})

		return {
			examined: due.length,
			refuted,
			investigationsStarted,
			verdictsApplied,
			skipped,
			abandoned,
			failedRows,
		}
	}).pipe(Effect.withSpan("FixVerificationTick.runTick"))

	const runTickSafely: FixVerificationTickServiceApi["runTick"] = runTick.pipe(
		// Interrupts are re-raised rather than reported as an empty tick: the
		// worker's `catchTickFailure` re-raises them for every other tick so the
		// isolate tears down gracefully, and swallowing them here would make that
		// guard dead code for this one.
		Effect.catchCause((cause) =>
			Cause.hasInterruptsOnly(cause)
				? Effect.interrupt
				: Effect.logError("[FixVerification] verification tick failed").pipe(
						Effect.annotateLogs({ error: summarizeCause(cause) }),
						Effect.as({
							examined: 0,
							refuted: 0,
							investigationsStarted: 0,
							verdictsApplied: 0,
							skipped: 0,
							abandoned: 0,
							failedRows: 0,
						} satisfies FixVerificationTickResult),
					),
		),
	)

	const verifyOne: FixVerificationTickServiceApi["verifyOne"] = Effect.fn("FixVerificationTick.verifyOne")(
		function* (orgId: OrgId, verificationId: ErrorIssueVerificationId) {
			const nowMs = yield* Clock.currentTimeMillis
			const [row] = yield* dbExecute((db) =>
				db.run(
					PG.from(ErrorIssueVerifications)
						.select()
						.where(($) => [$.orgId.eq(orgId), $.id.eq(verificationId)])
						.limit(1),
				),
			)
			if (row === undefined) return { nextAtMs: null }
			if (row.status === "running") {
				const investigationId = row.investigationId
				if (investigationId === null) {
					return { nextAtMs: Num.sum(nowMs, 60_000) }
				}
				const [inv] = yield* dbExecute((db) =>
					db.run(
						PG.from(Investigations)
							.select("status", "reportJson")
							.where(($) => [$.orgId.eq(orgId), $.id.eq(investigationId)])
							.limit(1),
					),
				)
				if (inv === undefined || inv.status === "investigating") {
					return { nextAtMs: Num.sum(nowMs, 60_000) }
				}
				const { verdict, reason } = verdictFromRun(inv.status)
				const summary =
					typeof inv.reportJson === "object" &&
					inv.reportJson !== null &&
					"summary" in inv.reportJson &&
					typeof inv.reportJson.summary === "string"
						? inv.reportJson.summary
						: null
				const note = summary === null ? reason : `${reason}\n\n${summary}`
				yield* verification.applyVerdict(row, verdict, note, nowMs)
				const [after] = yield* dbExecute((db) =>
					db.run(
						PG.from(ErrorIssueVerifications)
							.select("status", "verifyAfter")
							.where(($) => [$.orgId.eq(orgId), $.id.eq(verificationId)])
							.limit(1),
					),
				)
				if (after !== undefined && after.status === "waiting") {
					return { nextAtMs: after.verifyAfter }
				}
				return { nextAtMs: null }
			}
			if (row.status !== "waiting") return { nextAtMs: null }
			if (row.verifyAfter > nowMs) return { nextAtMs: row.verifyAfter }

			const context = yield* dbExecute((db) =>
				db.run(
					PG.from(ErrorIssues)
						.innerJoin(ErrorIssuePullRequests, "pr", (issue, pr) =>
							pr.id
								.eq(row.pullRequestId)
								.and(pr.orgId.eq(issue.orgId))
								.and(pr.issueId.eq(issue.id)),
						)
						.select(($) => ({
							fingerprintHash: $.fingerprintHash,
							workflowState: $.workflowState,
							url: $.pr.url,
						}))
						.where(($) => [$.orgId.eq(row.orgId), $.id.eq(row.issueId)])
						.limit(1),
				),
			)
			const subject = context[0]
			if (subject === undefined) {
				yield* verification.abandonVerification(row, nowMs)
				return { nextAtMs: null }
			}
			const split = yield* occurrenceSplit(row, subject.fingerprintHash, nowMs).pipe(
				Effect.asSome,
				Effect.catchCause((cause) =>
					Cause.hasInterruptsOnly(cause)
						? Effect.interrupt
						: Effect.logWarning("[FixVerification] occurrence split unavailable").pipe(
								Effect.annotateLogs({
									orgId: row.orgId,
									verificationId: row.id,
									error: summarizeCause(cause),
								}),
								Effect.andThen(verification.deferVerification(row, nowMs)),
								Effect.as(
									Option.none<{
										postMerge: number
										staleClients: number
										unattributed: number
									}>(),
								),
							),
				),
			)
			if (Option.isNone(split)) {
				return { nextAtMs: Num.sum(nowMs, 60_000) }
			}
			if (split.value.postMerge > 0) {
				yield* verification.applyVerdict(
					row,
					"not_fixed",
					`${split.value.postMerge} occurrence(s) since the merge came from builds that were not running when the fix landed.`,
					nowMs,
				)
				return { nextAtMs: null }
			}
			if (split.value.unattributed > 0) {
				yield* verification.applyVerdict(
					row,
					"inconclusive",
					"Occurrences since the merge carried no service.version (or the version scan was truncated), so they cannot be attributed to a pre- or post-merge build.",
					nowMs,
				)
			} else {
				const hadUsableRate = row.baselineRatePerHour > 0
				if (!hadUsableRate && split.value.staleClients === 0) {
					yield* verification.applyVerdict(
						row,
						"inconclusive",
						"This error fired too rarely before the merge for silence afterwards to confirm the fix.",
						nowMs,
					)
				} else {
					const enqueued = yield* enqueueFixVerification({
						verification: row,
						pullRequestUrl: subject.url,
						postMergeOccurrences: split.value.postMerge,
						staleClientOccurrences: split.value.staleClients,
					}).pipe(
						Effect.provideService(Database, database),
						Effect.provideService(InvestigationStarter, starter),
						Effect.catchCause((cause) =>
							Cause.hasInterruptsOnly(cause)
								? Effect.interrupt
								: Effect.logWarning(
										"[FixVerification] could not enqueue verification agent",
									).pipe(
										Effect.annotateLogs({
											orgId: row.orgId,
											verificationId: row.id,
											error: summarizeCause(cause),
										}),
										Effect.as({ enqueued: false, reason: "error" } as const),
									),
						),
					)
					if (enqueued.enqueued) {
						yield* verification.markRunning(row, enqueued.investigationId, nowMs)
						return { nextAtMs: Num.sum(nowMs, 60_000) }
					}
					const fallbackVerdict: VerificationVerdict =
						Num.increment(row.attempt) >= MAX_VERIFICATION_ATTEMPTS || hadUsableRate
							? "verified"
							: "inconclusive"
					yield* verification.applyVerdict(
						row,
						fallbackVerdict,
						fallbackVerdict === "verified"
							? `No occurrences from post-merge builds across the verification window. (Verified from the occurrence data; no agent pass ran: ${enqueued.reason}.)`
							: `Verification could not reach a confident answer and no agent pass was available: ${enqueued.reason}.`,
						nowMs,
					)
				}
			}
			const [after] = yield* dbExecute((db) =>
				db.run(
					PG.from(ErrorIssueVerifications)
						.select("status", "verifyAfter")
						.where(($) => [$.orgId.eq(orgId), $.id.eq(verificationId)])
						.limit(1),
				),
			)
			if (after !== undefined && after.status === "waiting") {
				return { nextAtMs: after.verifyAfter }
			}
			return { nextAtMs: null }
		},
		Effect.catchCause((cause) =>
			Cause.hasInterruptsOnly(cause)
				? Effect.interrupt
				: Effect.logWarning("[FixVerification] single-row verification failed").pipe(
						Effect.annotateLogs({ error: summarizeCause(cause) }),
						Effect.andThen(
							Clock.currentTimeMillis.pipe(
								Effect.map((now) => ({ nextAtMs: Num.sum(now, 60_000) })),
							),
						),
					),
		),
	)

	return { runTick: runTickSafely, verifyOne } satisfies FixVerificationTickServiceApi
})

export class FixVerificationTickService extends Context.Service<
	FixVerificationTickService,
	FixVerificationTickServiceApi
>()("@maple/backend/services/errors/FixVerificationTickService", { make }) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				WarehouseQueryService.layer,
				IssueFixVerificationService.layer,
				InvestigationStarter.layer,
			),
		),
	)
}
