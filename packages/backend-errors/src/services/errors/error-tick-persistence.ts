import * as PG from "@maple-dev/effect-orm/postgres"
import {
	ErrorIssueEvents,
	ErrorIssueFingerprints,
	ErrorIssues,
	ErrorNotificationDeliveries,
	ErrorTickStates,
	type ErrorIssueEventInsert,
	type ErrorIssueRow,
} from "@maple/db/tables"
import type { MapleDb, MapleDbError } from "@maple/db/client"
import { msToSqlTimestamp } from "@maple/backend-platform/time"
import { FINGERPRINT_VERSION } from "@maple/domain/tinybird/fingerprint"
import { snoozeHolds } from "@maple/domain/error-issue-lifecycle"
import { mergeVersions } from "./issue-versions"
import {
	buildEvent,
	chunks,
	inChunks,
	type ErrorTickScanRow,
	type PendingErrorTriage,
	type PersistErrorTickWindowInput,
	type PersistErrorTickWindowResult,
} from "./error-tick-types"
import { canonicalizeScanRows, mergeScanRows, withReportingService } from "./error-tick-canonicalize"
import {
	EarlyPromotionsPerDay,
	PROMOTION_MIN_OCCURRENCES,
	promoteCandidates,
	seenOnlyInPreviews,
} from "./error-tick-candidates"
import {
	applyRegressions,
	incidentReasonFor,
	isRegression,
	resolveStaleIncidents,
	syncOpenIncidents,
	type ObservedIssue,
} from "./error-tick-incidents"
import { Array as Arr, Effect, Number as Num, Schema } from "effect"

export type {
	ErrorTickScanRow,
	PendingErrorTriage,
	PersistErrorTickWindowInput,
	PersistErrorTickWindowResult,
}
export { EarlyPromotionsPerDay, PROMOTION_MIN_OCCURRENCES, applyRegressions, incidentReasonFor, isRegression }

/**
 * The evaluator no longer holds this org's cursor row. Only reachable when the
 * worker stalled long enough for the crash-recovery TTL to elapse and another
 * invocation took over, so the window must roll back rather than double-apply.
 * Failing the transaction's Effect with it is what rolls the window back.
 */
export class ErrorTickClaimLost extends Schema.TaggedError<ErrorTickClaimLost>()(
	"@maple/backend/services/ErrorTickClaimLostError",
	{
		message: Schema.String,
		orgId: Schema.String,
		stage: Schema.Literals(["preflight", "checkpoint"]),
	},
) {}

const claimLost = (orgId: string, stage: "preflight" | "checkpoint") =>
	new ErrorTickClaimLost({ message: `claim for ${orgId} was lost before ${stage}`, orgId, stage })

export const isErrorTickClaimLost = (error: unknown): error is ErrorTickClaimLost =>
	Schema.is(ErrorTickClaimLost)(error)

/** The batched issue upsert's RETURNING omitted a fingerprint it was handed. */
export class ErrorTickUpsertMissingRow extends Schema.TaggedError<ErrorTickUpsertMissingRow>()(
	"@maple/backend/services/ErrorTickUpsertMissingRowError",
	{ message: Schema.String, fingerprintHash: Schema.String },
) {}

/**
 * Apply one claimed, half-open evaluator window atomically. The durable cursor
 * advances only if every issue, incident, event, and notification-outbox write
 * commits. A transaction retry is safe because none of its generated IDs can
 * escape a rolled-back attempt.
 *
 * Every write is set-based: the cost of a window is a handful of statements
 * per `BULK_CHUNK_ROWS` fingerprints rather than a few per fingerprint. That is what keeps a wide
 * catch-up window inside its lease — a per-row loop over Hyperdrive turns a
 * large window into a transaction that cannot finish before the lease TTL,
 * and a window that can never commit never advances the cursor either.
 */
export const persistErrorTickWindow = (
	db: MapleDb,
	input: PersistErrorTickWindowInput,
): Effect.Effect<
	PersistErrorTickWindowResult,
	MapleDbError | ErrorTickClaimLost | ErrorTickUpsertMissingRow
> =>
	db.transaction(
		Effect.gen(function* () {
			const tx = db
			const windowEnd = input.windowEndMs
			// The raw `sql` bulk updates in `syncOpenIncidents` bind this with no column type behind it,
			// so it has to reach the driver as a string — see `msToSqlTimestamp`.
			const windowEndSql = msToSqlTimestamp(input.windowEndMs)

			// Lock the cursor row for the life of the transaction. `claimTickWindow`
			// skips locked rows, so an in-flight apply can no longer be stolen by the
			// next cron: the TTL degrades to pure crash recovery. Without this a slow
			// window is stolen, rolled back at the checkpoint, and retried at the same
			// width forever — the org silently stops producing issues.
			const held = yield* tx.run(
				PG.from(ErrorTickStates)
					.select("orgId")
					.where(($) => [$.orgId.eq(input.orgId), $.claimToken.eq(input.claimToken)])
					.forUpdate(),
			)
			if (held.length === 0) return yield* claimLost(input.orgId, "preflight")

			const { rows, peers } = yield* canonicalizeScanRows(
				tx,
				input,
				mergeScanRows(Arr.map(input.rows, withReportingService)),
			)
			const fingerprints = Arr.map(rows, (row) => row.fingerprintHash)
			const existingIssues = yield* inChunks(fingerprints, (chunk) =>
				tx.run(
					PG.from(ErrorIssues)
						.select()
						.where(($) => [$.orgId.eq(input.orgId), $.fingerprintHash.in_(...chunk)]),
				),
			)
			const issueByFingerprint = new Map(Arr.map(existingIssues, (row) => [row.fingerprintHash, row]))

			// The cursor row lock makes this evaluator the only writer of error-kind
			// issues for the org, so the prefetch is authoritative: a fingerprint
			// absent here is genuinely new. (Alert-kind issues use an `alert:` prefixed
			// fingerprint and cannot collide.)
			// A fingerprint with no Issue yet goes through the candidate table: it is
			// promoted on sight while the org has early-promotion budget left, and
			// otherwise once it clears PROMOTION_MIN_OCCURRENCES. Promotion returns the ACCUMULATED totals, so a
			// newly promoted issue opens with the occurrences it earned rather than
			// just the ones in this window.
			// Preview errors are held back only here: an existing issue still needs the builds they came
			// from, which tell an old client from a fix that did not hold.
			const unknown = Arr.filter(rows, (row) => !issueByFingerprint.has(row.fingerprintHash))
			const promotable = input.holdPreviewErrors
				? Arr.filter(unknown, (row) => !seenOnlyInPreviews(row))
				: unknown
			yield* Effect.annotateCurrentSpan(
				"maple.errors.preview_fingerprints_held",
				Num.subtract(unknown.length, promotable.length),
			)
			const promoted = yield* promoteCandidates(tx, input, promotable, windowEnd)
			const promotedByFingerprint = new Map(Arr.map(promoted, (row) => [row.fingerprintHash, row]))

			const applicable: Array<{
				readonly row: ErrorTickScanRow
				readonly prior: ErrorIssueRow | undefined
				readonly regression: boolean
				readonly suppressed: boolean
			}> = []
			for (const scanned of rows) {
				const prior = issueByFingerprint.get(scanned.fingerprintHash)
				const promotedRow = promotedByFingerprint.get(scanned.fingerprintHash)
				// A promoted row carries the candidate's ACCUMULATED totals, which the
				// upsert below writes verbatim. Its build set still has to pick up the
				// builds seen in the promoting window itself.
				const row =
					promotedRow === undefined
						? scanned
						: {
								...promotedRow,
								serviceVersions: mergeVersions(
									promotedRow.serviceVersions,
									scanned.serviceVersions,
								),
								environmentObservations: scanned.environmentObservations,
							}

				// Still short of the promotion threshold — it stays a candidate.
				if (prior === undefined && !promotedByFingerprint.has(scanned.fingerprintHash)) continue

				// `wontfix` suppresses the issue until its snooze elapses; a null snooze
				// means suppressed indefinitely.
				if (prior !== undefined && snoozeHolds(prior, input.windowEndMs)) continue
				const regression = prior !== undefined && isRegression(prior, row)
				// An occurrence on a resolved issue that is NOT a regression is an old
				// client still running the pre-fix build. Its counters are still truthful
				// — the event really did happen — but it is not new work: it must not open
				// an incident, notify a destination, or start an investigation. Before the
				// regression rule existed every such occurrence reopened the issue, so the
				// incident always had a reopened issue under it; now the reopen can be
				// skipped, and without this flag the incident path would still fire and
				// re-alert on a bug that is already fixed.
				const suppressed = prior?.workflowState === "done" && !regression
				applicable.push({ row, prior, regression, suppressed })
			}

			const events: Array<ErrorIssueEventInsert> = []
			const observed: Array<ObservedIssue> = []

			if (applicable.length > 0) {
				// One upsert covers new, ongoing, and regressed fingerprints. The SET
				// expressions all read the pre-update row, so the regression flip and the
				// counter accumulation stay consistent with each other.
				const upserted = yield* inChunks(applicable, (chunk) =>
					tx.run(
						PG.insertInto(ErrorIssues)
							.values(
								Arr.map(chunk, ({ row, prior }) => ({
									id: input.makeIssueId(),
									orgId: input.orgId,
									fingerprintHash: row.fingerprintHash,
									fingerprintVersion: FINGERPRINT_VERSION,
									serviceName: row.serviceName,
									exceptionType: row.exceptionType,
									exceptionMessage: row.exceptionMessage,
									errorLabel: row.errorLabel,
									topFrame: row.topFrame,
									workflowState: "triage" as const,
									priority: 3,
									assignedActorId: null,
									leaseHolderActorId: null,
									leaseExpiresAt: null,
									claimedAt: null,
									notes: null,
									firstSeenAt: row.firstSeenMs,
									lastSeenAt: row.lastSeenMs,
									occurrenceCount: row.count,
									seenVersionsJson: mergeVersions(
										prior?.seenVersionsJson ?? [],
										row.serviceVersions,
									),
									resolvedAt: null,
									resolvedByActorId: null,
									snoozeUntil: null,
									archivedAt: null,
									createdAt: windowEnd,
									updatedAt: windowEnd,
								})),
							)
							.onConflictDoUpdate({
								target: ["orgId", "fingerprintHash"],
								set: ($, excluded) => ({
									fingerprintVersion: excluded.fingerprintVersion,
									serviceName: excluded.serviceName,
									exceptionType: excluded.exceptionType,
									exceptionMessage: excluded.exceptionMessage,
									errorLabel: excluded.errorLabel,
									topFrame: excluded.topFrame,
									firstSeenAt: PG.least($.firstSeenAt, excluded.firstSeenAt),
									lastSeenAt: PG.greatest($.lastSeenAt, excluded.lastSeenAt),
									occurrenceCount: $.occurrenceCount.add(excluded.occurrenceCount),
									// The merged set is computed against the pre-update row and arrives
									// via the INSERT values, so this stays one statement.
									seenVersionsJson: excluded.seenVersionsJson,
									// Reopening is NOT decided here. It used to be
									// `case when workflow_state = 'done' then 'triage'`, which reopened a
									// fixed issue on any occurrence at all — including one from a build
									// that predates the fix. That needs the issue's resolved-build set,
									// which SQL cannot reach from `excluded`, so `isRegression` decides in
									// TypeScript and the targeted update below applies it.
									updatedAt: excluded.updatedAt,
								}),
							})
							.returning("id", "fingerprintHash"),
					),
				)

				const idByFingerprint = new Map(Arr.map(upserted, (row) => [row.fingerprintHash, row.id]))
				const peerAliases = Arr.flatMap([...peers], ([fingerprintHash, leader]) => {
					const issueId = idByFingerprint.get(leader)
					return issueId === undefined ? [] : [{ fingerprintHash, issueId }]
				})
				yield* Effect.forEach(
					chunks(peerAliases),
					(chunk) =>
						tx.run(
							PG.insertInto(ErrorIssueFingerprints)
								.values(
									Arr.map(chunk, ({ fingerprintHash, issueId }) => ({
										orgId: input.orgId,
										fingerprintHash,
										issueId,
										source: "group" as const,
										originIssueId: null,
										createdAt: windowEnd,
									})),
								)
								.onConflictDoNothing(),
						),
					{ discard: true },
				)

				const resolvedRows = yield* Effect.forEach(applicable, (entry) => {
					const issueId = idByFingerprint.get(entry.row.fingerprintHash)
					return issueId
						? Effect.succeed({ ...entry, issueId })
						: Effect.fail(
								new ErrorTickUpsertMissingRow({
									message: `Error issue upsert returned no row for ${entry.row.fingerprintHash}`,
									fingerprintHash: entry.row.fingerprintHash,
								}),
							)
				})

				// Apply the reopen decided above. Reopening lands in `regressed`, not
				// `triage`: an issue that was fixed and came back is not the same thing
				// as one nobody has looked at, and flattening the two is what let the
				// same bug be picked up and fixed again from scratch.
				const { reopened: regressedIds, stillSuppressed } = yield* applyRegressions(
					tx,
					input,
					Arr.map(
						Arr.filter(resolvedRows, (entry) => entry.regression),
						(entry) => entry.issueId,
					),
				)

				for (const { row, prior, regression, suppressed, issueId } of resolvedRows) {
					const isNewIssue = prior === undefined
					if (isNewIssue) {
						events.push(
							buildEvent(input, issueId, "created", {
								toState: "triage",
								payload: {
									serviceName: row.serviceName,
									exceptionType: row.exceptionType,
									occurrenceCount: row.count,
								},
							}),
						)
					}

					// Only a reopen that actually applied is a regression; one that lost to a
					// concurrent human transition is an ordinary occurrence on the new state.
					const wasRegression = regression && regressedIds.has(issueId)
					if (wasRegression) {
						events.push(
							buildEvent(input, issueId, "state_change", {
								fromState: "done",
								toState: "regressed",
								payload: { viaRegression: true },
							}),
							buildEvent(input, issueId, "regression", {
								payload: { occurrenceCount: row.count },
							}),
						)
					}

					// Counters were accumulated by the upsert above; everything downstream
					// of `observed` is the incident/notification/investigation path, which
					// a pre-fix straggler must not enter.
					// A lost reopen is suppressed by the state it lost to, not the scan's read.
					if (suppressed || stillSuppressed.has(issueId)) continue

					observed.push({
						issueId,
						row,
						isNewIssue,
						wasRegression,
						priorSeverity: prior?.severity ?? null,
						priorResolvedVersions: prior?.resolvedVersionsJson ?? [],
					})
				}

				// Only retention archives an issue, on the premise that it stopped occurring.
				// One that occurs again was retired too early: a fingerprint bump whose new
				// hashes are not live yet (a self-hosted warehouse that has not applied the
				// view, or a deploy gap), so it comes back with its state intact. A resolved
				// one stays archived unless the occurrence is a regression, handled above.
				const restoredIds = Arr.map(
					Arr.filter(
						resolvedRows,
						(entry) =>
							entry.prior !== undefined &&
							entry.prior.archivedAt !== null &&
							entry.prior.workflowState !== "done" &&
							// A merged-away issue lives on in the one it was merged into.
							entry.prior.mergedIntoIssueId === null,
					),
					(entry) => entry.issueId,
				)
				yield* Effect.forEach(
					chunks(restoredIds),
					(chunk) =>
						tx.run(
							PG.update(ErrorIssues)
								.set({ archivedAt: null, updatedAt: windowEnd })
								// Re-check the read's filter: a merge or close that commits after it
								// must not be undone by restoring a now merged-away or done issue.
								.where(($) => [
									$.orgId.eq(input.orgId),
									$.id.in_(...chunk),
									$.archivedAt.isNotNull(),
									$.mergedIntoIssueId.isNull(),
									$.workflowState.neq("done"),
								]),
						),
					{ discard: true },
				)
			}

			const {
				incidentsOpened,
				pendingTriages,
				notifications: openNotifications,
			} = yield* syncOpenIncidents(tx, input, observed, windowEndSql)

			const { incidentsResolved, notifications: resolveNotifications } = yield* resolveStaleIncidents(
				tx,
				input,
			)

			const notifications = [...openNotifications, ...resolveNotifications]

			yield* Effect.forEach(
				chunks(events),
				(chunk) => tx.run(PG.insertInto(ErrorIssueEvents).values(chunk)),
				{ discard: true },
			)
			yield* Effect.forEach(
				chunks(notifications),
				(chunk) =>
					tx.run(
						PG.insertInto(ErrorNotificationDeliveries)
							.values(chunk)
							.onConflictDoNothing({ target: ["deliveryKey", "destinationId"] }),
					),
				{ discard: true },
			)

			const advanced = yield* tx.run(
				PG.update(ErrorTickStates)
					.set({
						processedThrough: windowEnd,
						bootstrapCompleted: true,
						claimToken: null,
						claimExpiresAt: null,
						updatedAt: windowEnd,
					})
					.where(($) => [$.orgId.eq(input.orgId), $.claimToken.eq(input.claimToken)])
					.returning("orgId"),
			)
			if (advanced.length === 0) return yield* claimLost(input.orgId, "checkpoint")

			return {
				issuesTouched: observed.length,
				incidentsOpened,
				incidentsResolved,
				pendingTriages,
			}
		}),
	)
