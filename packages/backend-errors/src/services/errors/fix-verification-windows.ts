import { randomUUID } from "node:crypto"
import {
	type ActorDocument,
	ErrorIssueVerificationId as ErrorIssueVerificationIdSchema,
	ErrorIssueVerificationDocument,
	ErrorIssueVerificationsResponse,
	type OrgId,
	verificationVerdictAutoCloses,
	verificationWindowMs,
	MAX_VERIFICATION_ATTEMPTS,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	ErrorIssueEvents,
	ErrorIssues,
	ErrorIssueVerifications,
	Investigations,
	type ErrorIssuePullRequestRow,
	type ErrorIssueRow,
	type ErrorIssueVerificationRow,
} from "@maple/db/tables"
import { DateTime, Duration, Number as Num, Array as Arr, Effect, Option, Schema } from "effect"
import { AlertingClusterWake } from "@maple/backend-platform/cluster-wake"
import { nonInterruptCause, summarizeCause } from "@maple/backend-platform/describe-cause"
import type { makeErrorDatabaseExecute } from "./error-persistence"
import type { IssueFixVerificationServiceApi } from "./IssueFixVerificationService"
import type { ErrorActorsServiceApi } from "./ErrorActorsService"
import type { ErrorIssueWorkflowServiceApi } from "./ErrorIssueWorkflowService"

const decodeVerificationIdSync = Schema.decodeUnknownSync(ErrorIssueVerificationIdSchema)
const decodeDateTimeSync = Schema.decodeUnknownSync(ErrorIssueVerificationDocument.fields.createdAt)

const decodeReportSummary = Schema.decodeUnknownOption(Schema.Struct({ summary: Schema.String }))

const HOUR_MS = Duration.toMillis(Duration.hours(1))

/**
 * The issue's own occurrence rate, in occurrences per hour, over the span it has
 * been observed.
 *
 * A lifetime average rather than a trailing window, and deliberately so: the
 * numbers are already on the issue row, so sizing a verification window costs no
 * query at all, and a warehouse read on every merge would put a ClickHouse
 * dependency on the webhook path. The trade is real — an error that was quiet
 * for a month and then started firing hourly reads as slower than it is now, and
 * gets a longer window than it needs. Erring long is the safe direction here:
 * the cost is a late auto-close, not a wrong one.
 *
 * Returns 0 when the span is degenerate (a brand-new issue seen once), which
 * `verificationWindowMs` reads as "no usable rate" and answers with the band
 * maximum.
 */
export const occurrenceRatePerHour = (
	row: Pick<ErrorIssueRow, "occurrenceCount" | "firstSeenAt" | "lastSeenAt">,
): number => {
	const spanMs = Num.subtract(row.lastSeenAt, row.firstSeenAt)
	if (spanMs <= 0 || row.occurrenceCount <= 0) return 0
	return Num.divideUnsafe(row.occurrenceCount, Num.divideUnsafe(spanMs, HOUR_MS))
}

/**
 * Whether any of the builds observed in a window postdates the merge.
 *
 * The same membership test `isRegression` applies to a resolution, applied to a
 * merge instead: a build already running when the fix landed is an old client
 * still in the wild, and a build absent from that set is the fix demonstrably
 * not working. An empty observation carries no information and is not treated as
 * evidence either way — note this differs from `isRegression`, which treats
 * "no build information at all" as a regression. That asymmetry is deliberate:
 * a regression check errs toward reopening, while a verification that guessed
 * the same way would refute every fix arriving from a service that does not
 * report `service.version`.
 */
export const hasPostMergeVersion = (
	baselineVersions: ReadonlyArray<string>,
	observedVersions: ReadonlyArray<string>,
): boolean => {
	const fresh = Arr.filter(observedVersions, (version) => version !== "")
	if (fresh.length === 0) return false
	return Arr.some(fresh, (version) => !baselineVersions.includes(version))
}

export const makeFixVerificationWindows = (
	dbExecute: ReturnType<typeof makeErrorDatabaseExecute>,
	actors: Pick<ErrorActorsServiceApi, "ensureSystemActor">,
	workflow: Pick<
		ErrorIssueWorkflowServiceApi,
		| "requireIssue"
		| "buildEvent"
		| "recordEvent"
		| "recordEventAudit"
		| "applyTransitionInTx"
		| "applyTransition"
	>,
) => {
	const newVerificationId = () => decodeVerificationIdSync(randomUUID())
	const isoFromMs = (ms: number) => decodeDateTimeSync(DateTime.formatIso(DateTime.makeUnsafe(ms)))

	const verificationToDocument = (row: ErrorIssueVerificationRow): ErrorIssueVerificationDocument =>
		new ErrorIssueVerificationDocument({
			id: row.id,
			issueId: row.issueId,
			pullRequestId: row.pullRequestId,
			status: row.status,
			mergedAt: isoFromMs(row.mergedAt),
			verifyAfter: isoFromMs(row.verifyAfter),
			baselineVersions: row.baselineVersionsJson,
			baselineOccurrenceCount: row.baselineOccurrenceCount,
			baselineRatePerHour: row.baselineRatePerHour,
			postMergeOccurrenceCount: row.postMergeOccurrenceCount,
			investigationId: row.investigationId ?? null,
			verdict: row.verdict ?? null,
			verdictNote: row.verdictNote ?? null,
			attempt: row.attempt,
			createdAt: isoFromMs(row.createdAt),
			updatedAt: isoFromMs(row.updatedAt),
		})

	const listVerifications: IssueFixVerificationServiceApi["listVerifications"] = Effect.fn(
		"IssueFixVerificationService.listVerifications",
	)(function* (orgId, issueId) {
		yield* workflow.requireIssue(orgId, issueId)
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(ErrorIssueVerifications)
					.select()
					.where(($) => [$.orgId.eq(orgId), $.issueId.eq(issueId)])
					.orderBy(["createdAt", "desc"]),
			),
		)
		return new ErrorIssueVerificationsResponse({
			verifications: Arr.map(rows, verificationToDocument),
		})
	})

	/**
	 * Open a verification window for one issue whose linked PR just merged.
	 *
	 * Failures here are logged and swallowed rather than propagated: a webhook
	 * delivery covering several issues must not lose the rest because one issue
	 * was mid-transition, and GitHub retries a 500 on the whole delivery, which
	 * would re-verify the issues that already succeeded.
	 */
	const openVerification = Effect.fn("IssueFixVerificationService.openVerification")(function* (input: {
		readonly orgId: OrgId
		readonly issue: ErrorIssueRow
		readonly link: ErrorIssuePullRequestRow
		readonly mergedAtMs: number
		readonly nowMs: number
		readonly systemActor: ActorDocument
	}) {
		const { orgId, issue, link, mergedAtMs, nowMs, systemActor } = input

		const ratePerHour = occurrenceRatePerHour(issue)
		const windowMs = verificationWindowMs({ severity: issue.severity ?? null, ratePerHour })
		const verifyAfterMs = Num.sum(mergedAtMs, windowMs)

		const verificationId = newVerificationId()
		// `onConflictDoNothing` against the unique partial index: the concurrent
		// delivery that lost the race stops here rather than opening a second
		// window, and `.returning()` is what says which one this was — a driver
		// write-result shape would not.
		const opened = yield* dbExecute((db) =>
			db.run(
				PG.insertInto(ErrorIssueVerifications)
					.values({
						id: verificationId,
						orgId,
						issueId: issue.id,
						pullRequestId: link.id,
						status: "waiting",
						mergedAt: mergedAtMs,
						verifyAfter: verifyAfterMs,
						// The builds this issue was known to affect at merge time. Everything
						// downstream is a membership test against this array.
						baselineVersionsJson: issue.seenVersionsJson,
						baselineOccurrenceCount: issue.occurrenceCount,
						baselineRatePerHour: ratePerHour,
						attempt: 0,
						createdAt: nowMs,
						updatedAt: nowMs,
					})
					.onConflictDoNothing()
					.returning("id"),
			),
		)
		if (opened.length === 0) return

		yield* workflow.recordEvent(orgId, issue.id, systemActor.id, "verification_started", {
			payload: {
				verificationId,
				pullRequestId: link.id,
				url: link.url,
				repoFullName: link.repoFullName,
				number: link.number,
				windowMs,
				verifyAfter: DateTime.formatIso(DateTime.makeUnsafe(verifyAfterMs)),
				ratePerHour,
				baselineVersions: issue.seenVersionsJson,
			},
			timestamp: nowMs,
		})

		// A cancelled or wontfix issue has no legal edge into `verifying`, and an
		// issue already verifying stays put. Both are normal, so a rejected
		// transition leaves the verification row in place rather than failing.
		yield* workflow
			.applyTransition(orgId, systemActor.id, issue, "verifying", {
				payload: { viaPullRequestMerge: true, pullRequestId: link.id },
				timestamp: nowMs,
			})
			.pipe(
				Effect.catchTags({
					"@maple/http/errors/ErrorIssueTransitionError": (error) =>
						Effect.logInfo("[FixVerification] issue could not enter verifying").pipe(
							Effect.annotateLogs({
								issueId: issue.id,
								workflowState: issue.workflowState,
								reason: error.message,
							}),
						),
					"@maple/http/errors/ErrorIssueNotFoundError": () => Effect.void,
				}),
			)

		// Dispatch after `verifying` commits so an overdue window sees the updated issue state.
		const alertingWake = yield* Effect.serviceOption(AlertingClusterWake)
		if (Option.isSome(alertingWake)) {
			yield* alertingWake.value.trigger({
				_tag: "FixVerification",
				orgId,
				verificationId,
				attempt: 0,
				verifyAfter: verifyAfterMs,
			})
		}

		return verificationId
	})

	/**
	 * Open a post-merge verification window for every issue linked to a PR that
	 * has merged, and return how many were actually opened.
	 *
	 * Shared by the two ways Maple learns a fix merged: the `pull_request` webhook,
	 * and a link attached to a PR that had *already* merged. The second is not an
	 * edge case — attaching the PR after the fact is the normal human order of
	 * operations — and GitHub never redelivers a past `closed` event, so without
	 * this call from the link path the window would never open and the issue would
	 * sit in `in_review` forever.
	 */
	const openMergedVerifications = Effect.fn("IssueFixVerificationService.openMergedVerifications")(
		function* (orgId: OrgId, links: ReadonlyArray<ErrorIssuePullRequestRow>, nowMs: number) {
			const systemActor = yield* actors.ensureSystemActor(orgId)

			// One issue's problem must not cost the others. The API doc on
			// `onPullRequestEvent` and `openVerification`'s both promise a multi-issue
			// delivery does not lose the rest when one issue fails, but only the
			// transition/not-found cases were caught — every `dbExecute` in here fails
			// outward as `ErrorPersistenceError` and aborted the remaining links, which
			// the sink then swallowed, so those links were dropped with no retry and no
			// trace of why.
			const openForLink = Effect.fn("IssueFixVerificationService.openForLink")(function* (
				link: (typeof links)[number],
			) {
				// The stored merge, not a delivery's payload: the window runs from when the PR really merged.
				const mergedAtMs = link.mergedAt ?? nowMs
				const mergeCommitSha = link.mergeCommitSha
				// One live verification per issue, and one verification per link, ever.
				// GitHub sends `merged: true` on every later action, so an edit to a
				// merged PR or a redelivery must not reopen a window that already settled.
				// Keyed on the link id: an unlink and re-link is a new link and verifies again.
				const existing = yield* dbExecute((db) =>
					db.run(
						PG.from(ErrorIssueVerifications)
							.select("id")
							.where(($) => [
								$.orgId.eq(orgId),
								$.issueId.eq(link.issueId),
								PG.or($.status.in_("waiting", "running"), $.pullRequestId.eq(link.id)),
							])
							.limit(1),
					),
				)
				if (Arr.isReadonlyArrayNonEmpty(existing)) return false

				const issueRows = yield* dbExecute((db) =>
					db.run(
						PG.from(ErrorIssues)
							.select()
							.where(($) => [$.orgId.eq(orgId), $.id.eq(link.issueId)])
							.limit(1),
					),
				)
				const issue = Arr.head(issueRows)
				if (Option.isNone(issue)) return false

				yield* workflow.recordEvent(orgId, link.issueId, systemActor.id, "pr_merged", {
					payload: {
						pullRequestId: link.id,
						url: link.url,
						repoFullName: link.repoFullName,
						number: link.number,
						mergeCommitSha,
						mergedAt: DateTime.formatIso(DateTime.makeUnsafe(mergedAtMs)),
					},
					timestamp: nowMs,
				})

				yield* openVerification({
					orgId,
					issue: issue.value,
					link: { ...link, mergedAt: mergedAtMs, mergeCommitSha },
					mergedAtMs,
					nowMs,
					systemActor,
				})
				return true
			})

			const opened = yield* Effect.forEach(links, (link) =>
				openForLink(link).pipe(
					Effect.catchCauseFilter(nonInterruptCause, (cause) =>
						Effect.logError("[IssueFixVerification] could not open a verification").pipe(
							Effect.annotateLogs({
								orgId,
								issueId: link.issueId,
								pullRequestId: link.id,
								error: summarizeCause(cause),
							}),
							Effect.as(false),
						),
					),
				),
			)
			return Arr.filter(opened, Boolean).length
		},
	)

	const refuteOnPostMergeOccurrence: IssueFixVerificationServiceApi["refuteOnPostMergeOccurrence"] =
		Effect.fn("IssueFixVerificationService.refuteOnPostMergeOccurrence")(
			function* (orgId, issueId, observed, nowMs) {
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(ErrorIssueVerifications)
							.select()
							.where(($) => [
								$.orgId.eq(orgId),
								$.issueId.eq(issueId),
								$.status.in_("waiting", "running"),
							])
							.limit(1),
					),
				)
				const verification = rows[0]
				if (verification === undefined) return false
				// A deferred scan may predate this verification. Builds are aggregated
				// per fingerprint without individual timestamps. For a window spanning
				// the merge, leave the decision to the version scan from mergedAt.
				if (observed.firstSeenMs < verification.mergedAt) return false
				if (!hasPostMergeVersion(verification.baselineVersionsJson, observed.serviceVersions))
					return false

				yield* applyVerdict(
					verification,
					"not_fixed",
					"An occurrence arrived from a build that was not running when the fix merged, so the fix did not resolve this error.",
					nowMs,
				)
				return true
			},
		)

	const settledRuns: IssueFixVerificationServiceApi["settledRuns"] = Effect.fn(
		"IssueFixVerificationService.settledRuns",
	)(function* (limit) {
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(ErrorIssueVerifications)
					// On the org too: the run's summary is written into this org's issue.
					.innerJoin(Investigations, "inv", (verification, inv) =>
						verification.investigationId.eq(inv.id).and(verification.orgId.eq(inv.orgId)),
					)
					.select(({ inv, ...verification }) => ({
						...verification,
						investigationStatus: inv.status,
						// Undecoded: a malformed report must not stall every settled run behind it.
						reportJson: PG.undecoded(inv.reportJson),
					}))
					.where(($) => [
						$.status.eq("running"),
						// `investigating` is still in flight. Everything else — diagnosed,
						// inconclusive, failed — is a finished run with something to say.
						$.inv.status.neq("investigating"),
					])
					.limit(limit),
			),
		)
		return Arr.map(rows, ({ investigationStatus, reportJson, ...verification }) => ({
			verification,
			investigationStatus,
			summary: Option.getOrNull(
				Option.map(decodeReportSummary(reportJson), (report) => report.summary),
			),
		}))
	})

	const dueVerifications: IssueFixVerificationServiceApi["dueVerifications"] = Effect.fn(
		"IssueFixVerificationService.dueVerifications",
	)(function* (nowMs, limit) {
		return yield* dbExecute((db) =>
			db.run(
				PG.from(ErrorIssueVerifications)
					.select()
					.where(($) => [$.status.eq("waiting"), $.verifyAfter.lte(nowMs)])
					// Least recently touched first, so a row the tick deferred goes to the
					// back. Unordered, the same rows could fill every page while the rest never came up.
					.orderBy(["updatedAt", "asc"])
					.limit(limit),
			),
		)
	})

	const markRunning: IssueFixVerificationServiceApi["markRunning"] = Effect.fn(
		"IssueFixVerificationService.markRunning",
	)(function* (row, investigationId, nowMs) {
		// CAS on the state the tick selected the row in: the error tick can refute
		// this row while the agent is being enqueued, and resurrecting a terminal
		// `not_fixed` back to `running` would overwrite that decisive verdict.
		const updated = yield* dbExecute((db) =>
			db.run(
				PG.update(ErrorIssueVerifications)
					.set({
						status: "running",
						investigationId,
						updatedAt: nowMs,
					})
					.where(($) => [
						$.orgId.eq(row.orgId),
						$.id.eq(row.id),
						$.status.eq(row.status),
						$.attempt.eq(row.attempt),
						row.status === "running" && row.investigationId === null
							? $.investigationId.isNull()
							: undefined,
					])
					.returning("id"),
			),
		)
		return updated.length > 0
	})

	const abandonVerification: IssueFixVerificationServiceApi["abandonVerification"] = Effect.fn(
		"IssueFixVerificationService.abandonVerification",
	)(function* (row, nowMs) {
		yield* dbExecute((db) =>
			db.run(
				PG.update(ErrorIssueVerifications)
					.set({ status: "abandoned", updatedAt: nowMs })
					.where(($) => [$.id.eq(row.id), $.status.eq(row.status), $.attempt.eq(row.attempt)]),
			),
		)
	})

	const deferVerification: IssueFixVerificationServiceApi["deferVerification"] = Effect.fn(
		"IssueFixVerificationService.deferVerification",
	)(function* (row, nowMs) {
		yield* dbExecute((db) =>
			db.run(
				PG.update(ErrorIssueVerifications)
					.set({ updatedAt: nowMs })
					.where(($) => [$.id.eq(row.id), $.status.eq(row.status), $.attempt.eq(row.attempt)]),
			),
		)
	})

	const applyVerdict: IssueFixVerificationServiceApi["applyVerdict"] = Effect.fn(
		"IssueFixVerificationService.applyVerdict",
	)(function* (row, verdict, note, nowMs) {
		const systemActor = yield* actors.ensureSystemActor(row.orgId)

		// Every status write CASes on the state and attempt the caller read. Two
		// writers travel these rows — the error tick's refutation and this path —
		// so a stale snapshot must become a no-op, never a `verified` written over
		// a decisive `not_fixed`. For `not_fixed` from a live state (`waiting` or
		// `running`), accept either live state on the same attempt so an in-flight
		// refutation still lands if the row concurrently moved `waiting` → `running`,
		// while never overwriting terminal states or newer attempts. The verdict
		// event commits in the same transaction: a status that settled without its
		// event is invisible to the timeline AND to the next tick, so nothing could
		// ever repair it.
		const guard = ($: PG.ColumnAccessor<typeof ErrorIssueVerifications.columns>) => [
			$.orgId.eq(row.orgId),
			$.id.eq(row.id),
			verdict === "not_fixed" && (row.status === "waiting" || row.status === "running")
				? $.status.in_("waiting", "running")
				: $.status.eq(row.status),
			$.attempt.eq(row.attempt),
		]
		const lostRace = Effect.logInfo("[FixVerification] verdict lost a race and was not applied").pipe(
			Effect.annotateLogs({ orgId: row.orgId, verificationId: row.id, verdict }),
		)

		// An inconclusive verdict re-arms one longer window rather than settling.
		// Past the attempt cap it hands the issue back to a human instead of
		// looping forever in `verifying`.
		if (verdict === "inconclusive" && Num.increment(row.attempt) < MAX_VERIFICATION_ATTEMPTS) {
			// Wait at least as long again as the first window did, and never less
			// than the untriaged-severity window — an inconclusive result means the
			// last look was too short, so a shorter retry would be pointless.
			const firstWindowMs = Num.subtract(row.verifyAfter, row.mergedAt)
			const extendedMs = Num.max(
				verificationWindowMs({ severity: null, ratePerHour: row.baselineRatePerHour }),
				firstWindowMs,
			)
			const retryEvent = workflow.buildEvent(
				row.orgId,
				row.issueId,
				systemActor.id,
				"verification_verdict",
				nowMs,
				{
					payload: {
						verificationId: row.id,
						verdict: "inconclusive",
						note,
						retrying: true,
						verifyAfter: DateTime.formatIso(DateTime.makeUnsafe(Num.sum(nowMs, extendedMs))),
					},
				},
			)
			const landed = yield* dbExecute((db) =>
				db.transaction(
					Effect.gen(function* () {
						const updated = yield* db.run(
							PG.update(ErrorIssueVerifications)
								.set({
									status: "waiting",
									attempt: Num.increment(row.attempt),
									verifyAfter: Num.sum(nowMs, extendedMs),
									verdict: null,
									verdictNote: note,
									investigationId: null,
									updatedAt: nowMs,
								})
								.where(guard)
								.returning("id"),
						)
						if (updated.length === 0) return false
						yield* db.run(PG.insertInto(ErrorIssueEvents).values(retryEvent))
						return true
					}),
				),
			)
			if (!landed) yield* lostRace
			return landed
		}

		const status =
			verdict === "verified" ? "verified" : verdict === "not_fixed" ? "not_fixed" : "inconclusive"

		const issueRows = yield* dbExecute((db) =>
			db.run(
				PG.from(ErrorIssues)
					.select()
					.where(($) => [$.orgId.eq(row.orgId), $.id.eq(row.issueId)])
					.limit(1),
			),
		)
		const issue = Arr.head(issueRows)

		const autoCloses =
			Option.isSome(issue) &&
			verdict === "verified" &&
			verificationVerdictAutoCloses(issue.value.severity ?? null)

		// A vanished issue still gets its verdict on the verification row; there is
		// just no timeline to write the event to.
		const verdictEvent = Option.map(issue, (issue) =>
			workflow.buildEvent(row.orgId, row.issueId, systemActor.id, "verification_verdict", nowMs, {
				payload: {
					verificationId: row.id,
					verdict,
					note,
					autoClosed: autoCloses,
					severity: issue.severity ?? null,
					postMergeOccurrenceCount: row.postMergeOccurrenceCount,
					investigationId: row.investigationId,
				},
			}),
		)

		// `verified` on a high/critical issue deliberately transitions nothing: the
		// verdict and its evidence are on the timeline, and a human closes it. See
		// `verificationVerdictAutoCloses`.
		const target =
			verdict === "not_fixed"
				? "in_progress"
				: autoCloses
					? "done"
					: verdict === "inconclusive"
						? "in_review"
						: null

		// Commit the verdict, its timeline event, and the issue workflow transition in a single
		// transaction so a transient persistence failure rolls both back and the next tick retries
		// cleanly instead of stranding the issue in `verifying` behind a terminal verification.
		const outcome = yield* dbExecute((db) =>
			db.transaction(
				Effect.gen(function* () {
					const updated = yield* db.run(
						PG.update(ErrorIssueVerifications)
							.set({
								status,
								verdict,
								verdictNote: note,
								updatedAt: nowMs,
							})
							.where(guard)
							.returning("id"),
					)
					if (updated.length === 0) return { landed: false, transitioned: false }
					if (Option.isSome(verdictEvent))
						yield* db.run(PG.insertInto(ErrorIssueEvents).values(verdictEvent.value))
					if (Option.isNone(issue) || target === null) {
						return { landed: true, transitioned: false }
					}
					const transitioned = yield* workflow
						.applyTransitionInTx(db, row.orgId, systemActor.id, issue.value, target, {
							payload: { viaVerification: row.id, verdict },
							timestamp: nowMs,
						})
						.pipe(
							Effect.catchTag("@maple/http/errors/ErrorIssueTransitionError", (error) =>
								Effect.logInfo("[FixVerification] verdict could not move the issue").pipe(
									Effect.annotateLogs({
										issueId: row.issueId,
										from: issue.value.workflowState,
										to: target,
										reason: error.message,
									}),
									Effect.as(false),
								),
							),
						)
					return { landed: true, transitioned }
				}),
			),
		)
		if (!outcome.landed) {
			yield* lostRace
			return false
		}
		if (outcome.transitioned && Option.isSome(issue) && target !== null) {
			yield* workflow.recordEventAudit(row.orgId, row.issueId, systemActor.id, "state_change", {
				fromState: issue.value.workflowState,
				toState: target,
			})
		}
		return true
	})

	return {
		openMergedVerifications,
		operations: {
			listVerifications,
			settledRuns,
			refuteOnPostMergeOccurrence,
			dueVerifications,
			markRunning,
			abandonVerification,
			deferVerification,
			applyVerdict,
		},
	}
}
