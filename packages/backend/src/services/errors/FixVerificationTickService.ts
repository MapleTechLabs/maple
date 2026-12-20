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

	/**
	 * Resolve a finished verification investigation into the final verdict + note, re-checking
	 * post-merge occurrences before settling to `verified` / `inconclusive` so a recurrence that
	 * arrived while the investigation ran still refutes the fix. Returns `Option.none()` when the
	 * warehouse re-check is transiently unavailable so the caller defers settlement.
	 */
	const resolveSettledVerdict = (
		row: ErrorIssueVerificationRow,
		investigationStatus: string,
		summary: string | null,
		nowMs: number,
	) =>
		Effect.gen(function* () {
			const { verdict, reason } = verdictFromRun(investigationStatus)
			if (verdict !== "not_fixed") {
				const [issue] = yield* dbExecute((db) =>
					db.run(
						PG.from(ErrorIssues)
							.select("fingerprintHash")
							.where(($) => [$.orgId.eq(row.orgId), $.id.eq(row.issueId)])
							.limit(1),
					),
				)
				if (issue !== undefined) {
					const split = yield* occurrenceSplit(row, issue.fingerprintHash, nowMs).pipe(
						Effect.asSome,
						Effect.catchCause((cause) =>
							Cause.hasInterruptsOnly(cause)
								? Effect.interrupt
								: Effect.logWarning(
										"[FixVerification] post-merge re-check unavailable before verdict",
									).pipe(
										Effect.annotateLogs({
											orgId: row.orgId,
											verificationId: row.id,
											error: summarizeCause(cause),
										}),
										Effect.as(Option.none()),
									),
						),
					)
					if (Option.isNone(split)) return Option.none()
					if (split.value.postMerge > 0) {
						return Option.some({
							verdict: "not_fixed" as const,
							note: `${split.value.postMerge} occurrence(s) since the merge came from builds that were not running when the fix landed.`,
						})
					}
					if (verdict === "verified" && split.value.unattributed > 0) {
						return Option.some({
							verdict: "inconclusive" as const,
							note: "Occurrences since the merge carried no service.version (or the version scan was truncated), so they cannot be attributed to a pre- or post-merge build.",
						})
					}
					if (
						verdict === "verified" &&
						row.baselineRatePerHour <= 0 &&
						split.value.staleClients === 0
					) {
						return Option.some({
							verdict: "inconclusive" as const,
							note: "This error fired too rarely before the merge for silence afterwards to confirm the fix.",
						})
					}
				}
			}
			const note = summary === null ? reason : `${reason}\n\n${summary}`
			return Option.some({ verdict, note })
		})

	const evaluateWaitingRow = (row: ErrorIssueVerificationRow, nowMs: number) =>
		Effect.gen(function* () {
			const applyVerdictGuarded = (verdict: VerificationVerdict, note: string) =>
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
			const guardedWrite = (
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
				const abandoned = yield* guardedWrite("abandon", verification.abandonVerification(row, nowMs))
				return abandoned ? ("abandoned" as const) : ("failed" as const)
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
								Effect.andThen(
									guardedWrite("defer", verification.deferVerification(row, nowMs)),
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
			if (Option.isNone(split)) return "skipped" as const

			if (split.value.postMerge > 0) {
				const applied = yield* applyVerdictGuarded(
					"not_fixed",
					`${split.value.postMerge} occurrence(s) since the merge came from builds that were not running when the fix landed.`,
				)
				return applied ? ("refuted" as const) : ("failed" as const)
			}

			if (split.value.unattributed > 0) {
				const applied = yield* applyVerdictGuarded(
					"inconclusive",
					"Occurrences since the merge carried no service.version (or the version scan was truncated), so they cannot be attributed to a pre- or post-merge build.",
				)
				return applied ? ("verdict" as const) : ("failed" as const)
			}

			const hadUsableRate = row.baselineRatePerHour > 0
			if (!hadUsableRate && split.value.staleClients === 0) {
				const applied = yield* applyVerdictGuarded(
					"inconclusive",
					"This error fired too rarely before the merge for silence afterwards to confirm the fix.",
				)
				return applied ? ("verdict" as const) : ("failed" as const)
			}

			// Claim the verification row (`waiting` → `running`, `investigationId = null`) BEFORE
			// admitting/starting an investigation so concurrent ticks or a transient `markRunning`
			// failure after enqueue cannot spawn duplicate verification investigations.
			const claimed = yield* verification.markRunning(row, null, nowMs).pipe(
				Effect.asSome,
				Effect.catchCause((cause) =>
					Cause.hasInterruptsOnly(cause)
						? Effect.interrupt
						: Effect.logError("[FixVerification] could not claim verification row").pipe(
								Effect.annotateLogs({
									orgId: row.orgId,
									verificationId: row.id,
									error: summarizeCause(cause),
								}),
								Effect.as(Option.none<boolean>()),
							),
				),
			)
			if (Option.isNone(claimed)) return "failed" as const
			if (!claimed.value) return "skipped" as const

			const claimedRow: ErrorIssueVerificationRow = {
				...row,
				status: "running",
				investigationId: null,
			}

			const enqueued = yield* enqueueFixVerification({
				verification: claimedRow,
				pullRequestUrl: subject.url,
				postMergeOccurrences: split.value.postMerge,
				staleClientOccurrences: split.value.staleClients,
			}).pipe(
				Effect.provideService(Database, database),
				Effect.provideService(InvestigationStarter, starter),
				Effect.catchCause((cause) =>
					Cause.hasInterruptsOnly(cause)
						? Effect.interrupt
						: Effect.logWarning("[FixVerification] could not enqueue verification agent").pipe(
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
				const linked = yield* verification
					.markRunning(claimedRow, enqueued.investigationId, nowMs)
					.pipe(
						Effect.as(true),
						Effect.catchCause((cause) =>
							Cause.hasInterruptsOnly(cause)
								? Effect.interrupt
								: Effect.logError(
										"[FixVerification] could not attach verification investigation",
									).pipe(
										Effect.annotateLogs({
											orgId: row.orgId,
											verificationId: row.id,
											investigationId: enqueued.investigationId,
											error: summarizeCause(cause),
										}),
										Effect.as(false),
									),
						),
					)
				return linked ? ("started" as const) : ("failed" as const)
			}

			const fallbackVerdict: VerificationVerdict =
				Num.increment(row.attempt) >= MAX_VERIFICATION_ATTEMPTS || hadUsableRate
					? "verified"
					: "inconclusive"
			const applied = yield* verification
				.applyVerdict(
					claimedRow,
					fallbackVerdict,
					fallbackVerdict === "verified"
						? `No occurrences from post-merge builds across the verification window. (Verified from the occurrence data; no agent pass ran: ${enqueued.reason}.)`
						: `Verification could not reach a confident answer and no agent pass was available: ${enqueued.reason}.`,
					nowMs,
				)
				.pipe(
					Effect.as(true),
					Effect.catchCause((cause) =>
						Cause.hasInterruptsOnly(cause)
							? Effect.interrupt
							: Effect.logError("[FixVerification] could not apply a verdict").pipe(
									Effect.annotateLogs({
										orgId: row.orgId,
										verificationId: row.id,
										verdict: fallbackVerdict,
										error: summarizeCause(cause),
									}),
									Effect.as(false),
								),
					),
				)
			return applied ? ("verdict" as const) : ("failed" as const)
		})

	// Not annotated with the public signature: this one can fail on persistence.
	// `runTickSafely` below is what satisfies the never-failing contract.
	const runTick = Effect.gen(function* () {
		const nowMs = yield* Clock.currentTimeMillis
		const settled = yield* verification.settledRuns(MAX_VERIFICATIONS_PER_TICK)
		const settledOutcomes = yield* Effect.forEach(settled, (run) =>
			resolveSettledVerdict(run.verification, run.investigationStatus, run.summary, nowMs).pipe(
				Effect.flatMap(
					Option.match({
						onNone: () => Effect.succeed("skipped" as const),
						onSome: ({ verdict, note }) =>
							verification
								.applyVerdict(run.verification, verdict, note, nowMs)
								.pipe(Effect.as("applied" as const)),
					}),
				),
				Effect.catchCause((cause) =>
					Cause.hasInterruptsOnly(cause)
						? Effect.interrupt
						: Effect.logError("[FixVerification] could not apply a verdict").pipe(
								Effect.annotateLogs({
									orgId: run.verification.orgId,
									verificationId: run.verification.id,
									error: summarizeCause(cause),
								}),
								Effect.as("failed" as const),
							),
				),
			),
		)
		const due = yield* verification.dueVerifications(nowMs, MAX_VERIFICATIONS_PER_TICK)
		const outcomes = yield* Effect.forEach(due, (row) => evaluateWaitingRow(row, nowMs))

		const countOutcome = (outcome: (typeof outcomes)[number]) =>
			Arr.filter(outcomes, (candidate) => candidate === outcome).length
		const refuted = countOutcome("refuted")
		const investigationsStarted = countOutcome("started")
		const skipped = Num.sum(
			Arr.filter(settledOutcomes, (outcome) => outcome === "skipped").length,
			countOutcome("skipped"),
		)
		const abandoned = countOutcome("abandoned")
		const verdictsApplied = Num.sum(
			Arr.filter(settledOutcomes, (outcome) => outcome === "applied").length,
			countOutcome("verdict"),
		)
		const failedRows = Num.sum(
			Arr.filter(settledOutcomes, (outcome) => outcome === "failed").length,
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

	const nextAfterRow = (orgId: OrgId, verificationId: ErrorIssueVerificationId) =>
		dbExecute((db) =>
			db.run(
				PG.from(ErrorIssueVerifications)
					.select("status", "verifyAfter")
					.where(($) => [$.orgId.eq(orgId), $.id.eq(verificationId)])
					.limit(1),
			),
		).pipe(
			Effect.map(([after]) =>
				after !== undefined && after.status === "waiting"
					? { nextAtMs: after.verifyAfter }
					: { nextAtMs: null },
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
				if (investigationId === null) return { nextAtMs: Num.sum(nowMs, 60_000) }
				const [inv] = yield* dbExecute((db) =>
					db.run(
						PG.from(Investigations)
							.select(($) => ({
								status: $.status,
								// Undecoded: a malformed report must not stall verification settlement.
								reportJson: PG.undecoded($.reportJson),
							}))
							.where(($) => [$.orgId.eq(orgId), $.id.eq(investigationId)])
							.limit(1),
					),
				)
				if (inv === undefined || inv.status === "investigating") {
					return { nextAtMs: Num.sum(nowMs, 60_000) }
				}
				const summary =
					typeof inv.reportJson === "object" &&
					inv.reportJson !== null &&
					"summary" in inv.reportJson &&
					typeof inv.reportJson.summary === "string"
						? inv.reportJson.summary
						: null
				const resolved = yield* resolveSettledVerdict(row, inv.status, summary, nowMs)
				if (Option.isNone(resolved)) {
					return { nextAtMs: Num.sum(nowMs, 60_000) }
				}
				yield* verification.applyVerdict(row, resolved.value.verdict, resolved.value.note, nowMs)
				return yield* nextAfterRow(orgId, verificationId)
			}
			if (row.status !== "waiting") return { nextAtMs: null }
			if (row.verifyAfter > nowMs) return { nextAtMs: row.verifyAfter }
			const outcome = yield* evaluateWaitingRow(row, nowMs)
			if (outcome === "started" || outcome === "skipped" || outcome === "failed") {
				return { nextAtMs: Num.sum(nowMs, 60_000) }
			}
			return yield* nextAfterRow(orgId, verificationId)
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
