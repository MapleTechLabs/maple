import { randomUUID } from "node:crypto"
import {
	InvestigationFixVerificationSubject,
	InvestigationSnapshotFact,
	InvestigationSnapshotReference,
	InvestigationSubjectSnapshot,
	type OrgId,
} from "@maple/domain/http"
import { InvestigationId, IsoDateTimeString } from "@maple/primitives"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	ErrorIssues,
	ErrorIssueVerifications,
	Investigations,
	type ErrorIssueVerificationRow,
} from "@maple/db/tables"
import { DateTime, Clock, Effect, Schema, Array as Arr, String as Str } from "effect"
import { Database, type DatabaseError } from "@maple/backend/platform/DatabaseLive"
import { nonInterruptCause, summarizeCause } from "@maple/backend/platform/describe-cause"
import { InvestigationStarter } from "@maple/backend/services/errors/InvestigationStarter"

const decodeInvestigationId = Schema.decodeUnknownSync(InvestigationId)
const decodeIso = Schema.decodeUnknownSync(IsoDateTimeString)

export interface EnqueueFixVerificationInput {
	readonly verification: ErrorIssueVerificationRow
	readonly pullRequestUrl: string
	/** Occurrences since the merge from builds absent from the baseline. Zero is the good case. */
	readonly postMergeOccurrences: number
	/** Occurrences since the merge from builds that were already running. */
	readonly staleClientOccurrences: number
}

export type EnqueueFixVerificationResult =
	| { readonly enqueued: true; readonly investigationId: InvestigationId }
	| {
			readonly enqueued: false
			readonly reason: "daily_cap" | "no_binding" | "error" | "already_claimed"
			readonly investigationId?: InvestigationId
	  }

/**
 * Open the investigation that decides a verification's verdict.
 *
 * Deliberately NOT routed through `maybeEnqueueTriage`: that path dedupes on
 * `(incidentKind, incidentId)` and builds an incident snapshot, and a
 * verification has neither. What it shares is `InvestigationStarter`: the org's
 * daily quota, its admission lock and the agent start, so a burst of merges
 * cannot outspend a burst of incidents.
 *
 * The snapshot carries the deterministic evidence as facts. That is the point of
 * the whole design: the agent is asked to interpret a occurrence split that has
 * already been computed, not to go and find one.
 */
export const enqueueFixVerification: (
	input: EnqueueFixVerificationInput,
) => Effect.Effect<EnqueueFixVerificationResult, DatabaseError, Database | InvestigationStarter> = Effect.fn(
	"FixVerificationEnqueue.enqueueFixVerification",
)(function* (input) {
	const database = yield* Database
	const starter = yield* InvestigationStarter
	const nowMs = yield* Clock.currentTimeMillis
	const { verification } = input
	const orgId: OrgId = verification.orgId

	const issueRows = yield* database.execute((db) =>
		db.run(
			PG.from(ErrorIssues)
				.select()
				.where(($) => [$.orgId.eq(orgId), $.id.eq(verification.issueId)])
				.limit(1),
		),
	)
	const issue = issueRows[0]
	if (issue === undefined) {
		yield* Effect.annotateCurrentSpan({
			orgId,
			"maple.investigation.start_result": "issue_missing",
		})
		return { enqueued: false, reason: "error" as const }
	}

	const mergedAtIso = decodeIso(DateTime.formatIso(DateTime.makeUnsafe(verification.mergedAt)))
	const subject = new InvestigationFixVerificationSubject({
		type: "fix_verification",
		issueId: verification.issueId,
		verificationId: verification.id,
		pullRequestUrl: input.pullRequestUrl,
		baselineVersions: verification.baselineVersionsJson,
		mergedAt: mergedAtIso,
	})

	const snapshot = new InvestigationSubjectSnapshot({
		title: `Did ${Arr.join(Str.split("/")(input.pullRequestUrl).slice(-3), "/")} fix ${issue.exceptionType}?`,
		scope: issue.serviceName,
		status: "verifying",
		severity: issue.severity ?? null,
		facts: [
			new InvestigationSnapshotFact({ label: "Service", value: issue.serviceName }),
			new InvestigationSnapshotFact({ label: "Exception", value: issue.exceptionType }),
			new InvestigationSnapshotFact({ label: "Merged at", value: mergedAtIso }),
			new InvestigationSnapshotFact({
				label: "Occurrences before the merge",
				value: String(verification.baselineOccurrenceCount),
			}),
			new InvestigationSnapshotFact({
				label: "Rate before the merge (per hour)",
				value: verification.baselineRatePerHour.toFixed(2),
			}),
			// The decisive number. Non-zero means the fix demonstrably did not work.
			new InvestigationSnapshotFact({
				label: "Occurrences since the merge from builds that postdate it",
				value: String(input.postMergeOccurrences),
			}),
			// Not evidence against the fix — these are old clients still in the wild.
			new InvestigationSnapshotFact({
				label: "Occurrences since the merge from builds that predate it",
				value: String(input.staleClientOccurrences),
			}),
			new InvestigationSnapshotFact({
				label: "Builds affected at merge time",
				value:
					verification.baselineVersionsJson.length === 0
						? "(none reported)"
						: Arr.join(verification.baselineVersionsJson, ", "),
			}),
		],
		references: [
			new InvestigationSnapshotReference({ label: "Pull request", url: input.pullRequestUrl }),
		],
		incidentStartedAt: mergedAtIso,
		incidentEndedAt: null,
		fingerprintHash: issue.fingerprintHash,
		exceptionType: issue.exceptionType,
		serviceName: issue.serviceName,
	})

	// Judged as an ordinary start: a verification carries no incident severity of its own.
	// Claim the verification row atomically inside the admission transaction before spending
	// quota or inserting into `Investigations`, so concurrent ticks never double-spend and a
	// refused/failed admission leaves the row cleanly `waiting` rather than stuck `running / null`.
	const investigationId = decodeInvestigationId(randomUUID())
	const admission = yield* starter.admit({
		orgId,
		nowMs,
		severity: null,
		annotations: { "maple.verification.id": verification.id },
		spend: (db) =>
			Effect.gen(function* () {
				const claimed = yield* db.run(
					PG.update(ErrorIssueVerifications)
						.set({
							status: "running",
							investigationId,
							updatedAt: nowMs,
						})
						.where(($) => [
							$.orgId.eq(orgId),
							$.id.eq(verification.id),
							$.status.eq("waiting"),
							$.attempt.eq(verification.attempt),
						])
						.returning("id"),
				)
				if (claimed.length === 0) return { claimed: false as const }
				const inserted = yield* db.run(
					PG.insertInto(Investigations)
						.values({
							id: investigationId,
							orgId,
							status: "investigating",
							seededBy: "system",
							subjectJson: subject,
							snapshotJson: snapshot,
							// No incidentKind/incidentId: a verification is not an incident, and
							// leaving them null keeps it out of the one-per-incident dedup index.
							issueId: verification.issueId,
							severity: issue.severity ?? null,
							startedAt: nowMs,
							autonomousTurns: 1,
							createdAt: nowMs,
							updatedAt: nowMs,
						})
						.onConflictDoNothing()
						.returning("id"),
				)
				if (inserted.length === 0) {
					yield* db.run(
						PG.update(ErrorIssueVerifications)
							.set({
								status: "waiting",
								investigationId: null,
								updatedAt: nowMs,
							})
							.where(($) => [
								$.orgId.eq(orgId),
								$.id.eq(verification.id),
								$.status.eq("running"),
								$.investigationId.eq(investigationId),
								$.attempt.eq(verification.attempt),
							]),
					)
					return { claimed: true as const, inserted: false as const }
				}
				return { claimed: true as const, inserted: true as const }
			}),
	})
	if (!admission.admitted) return { enqueued: false, reason: "daily_cap" as const }
	if (!admission.value.claimed) {
		yield* Effect.annotateCurrentSpan({
			orgId,
			"maple.investigation.start_result": "already_claimed",
		})
		return { enqueued: false, reason: "already_claimed" as const }
	}
	if (!admission.value.inserted) {
		yield* Effect.annotateCurrentSpan({
			orgId,
			"maple.investigation.start_result": "insert_conflict",
		})
		return { enqueued: false, reason: "error" as const }
	}

	// Admission already committed `running` + `investigationId`; if `startTurn` throws (e.g. a
	// transient DB error while marking a no-binding failure), preserve `investigationId` in the
	// returned result so the caller never loses track of the committed claim.
	const started = yield* starter
		.startTurn({
			orgId,
			investigationId,
			subject,
			snapshot,
			// Raised by the verification tick for a merged fix: no person chose its prompt.
			startedBy: { kind: "producer", producer: "fix_verification" },
			nowMs,
			// The tick reads this outcome back and can answer `no_binding` with a
			// terminal `verified` verdict that auto-closes the issue. Without the id,
			// the trace of that close says nothing about which verification it closed,
			// or that no agent ever ran.
			annotations: { "maple.verification.id": verification.id },
		})
		.pipe(
			Effect.catchCauseFilter(nonInterruptCause, (cause) =>
				Effect.logWarning("[FixVerification] investigation startTurn failed after admission").pipe(
					Effect.annotateLogs({
						orgId,
						verificationId: verification.id,
						investigationId,
						error: summarizeCause(cause),
					}),
					Effect.as({ started: false as const, reason: "error" as const }),
				),
			),
		)
	if (!started.started) {
		if (started.reason === "busy") {
			return { enqueued: true, investigationId }
		}
		return {
			enqueued: false,
			investigationId,
			reason: started.reason === "no_binding" ? ("no_binding" as const) : ("error" as const),
		}
	}
	return { enqueued: true, investigationId }
})
