/**
 * Drains the issue-escalation outbox (`issue_escalations`, written by the AI
 * triage workflow's persist step and manual severity changes) through the
 * org's escalation policy to the shared NotificationDispatcher.
 *
 * Severity → destination routing is the *triage-outcome* channel: detection
 * noise stays on alert-rule destinations / the error notification policy, so
 * a severity escalation is at-most-once per issue+level (outbox dedupeKey),
 * upward-only (enforced by the writers via escalationReasonFor).
 */
import {
	AlertPersistenceError,
	AlertSignalType,
	EscalationConfidence,
	EscalationDestinationOutcome,
	IssueEscalationPolicyRule,
	type AlertSeverity,
	type IssueSeverity,
	type OrgId,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	AlertDestinations,
	ErrorIssues,
	IssueEscalationPolicies,
	IssueEscalations,
	type IssueEscalationPolicyRow,
	type IssueEscalationRow,
} from "@maple/db/tables"
import {
	Number as Num,
	Cause,
	Clock,
	Context,
	Effect,
	Layer,
	Option,
	Ref,
	Schema,
	Array as Arr,
	String as Str,
} from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { OrgProductService } from "@maple/backend-core/org/OrgProductService"
import { evaluateEscalationPolicy } from "@maple/backend-notifications/escalation-policy"
import { makePersistenceError } from "@maple/backend-notifications/alert-persistence"
import { truncate } from "@maple/backend-notifications/alert-formatting"
import {
	NotificationDispatcher,
	type NotificationRequest,
} from "@maple/backend-notifications/NotificationDispatcher"
import { summarizeCause } from "@maple/backend-platform/describe-cause"
import { transitionRow } from "@maple/backend-platform/transition-row"

const ESCALATIONS_PER_TICK = 50
const MAX_ATTEMPTS = 3
// A claim that never reaches its pre-dispatch "sent" flip (a defect) frees the row after this.
export const ESCALATION_CLAIM_LEASE_MS = Num.multiply(Num.multiply(5, 60), 1000)
const CLAIM_LEASE_MS = ESCALATION_CLAIM_LEASE_MS

type EscalationStatus = IssueEscalationRow["status"]

/** A tick's claim on a row: its attempts value fences every later write against a newer claim. */
interface EscalationClaim {
	readonly row: IssueEscalationRow
	readonly attempt: number
}

const decodePolicyRules = Schema.decodeUnknownOption(Schema.Array(IssueEscalationPolicyRule))
const decodeSignalType = Schema.decodeUnknownOption(AlertSignalType)
const ISSUE_ESCALATION_SIGNAL_DISPLAY = { label: "Issue escalation", unit: "count" } as const
const decodeJsonRecord = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown))
const decodeTriage = Schema.decodeUnknownOption(Schema.Struct({ summary: Schema.NonEmptyString }))
/** Fits a chat card's summary line; the issue page has the rest. */
const DETAIL_LIMIT = 300
/** A stored outcome; `skipped` marks a chat workspace whose alerts were off, so nothing was sent. */
const StoredOutcome = Schema.Struct({
	...EscalationDestinationOutcome.fields,
	skipped: Schema.optionalKey(Schema.Boolean),
})
const decodeOutcomes = Schema.decodeUnknownOption(Schema.Array(StoredOutcome))
const decodeConfidence = Schema.decodeUnknownOption(EscalationConfidence)

const chatSeverityFor = (severity: IssueSeverity): AlertSeverity =>
	severity === "critical" || severity === "high" ? "critical" : "warning"

interface EscalationTickResult {
	readonly processed: number
	readonly sent: number
	readonly skipped: number
	readonly failed: number
	readonly retried: number
}

export interface EscalationServiceApi {
	readonly runEscalationTick: Effect.Effect<EscalationTickResult, AlertPersistenceError>
	/**
	 * Single-row drain for the Effect Cluster `IssueEscalationEntity`. Returns the next retry
	 * epoch ms if delivery failed transiently, or `null` when settled/skipped/exhausted.
	 */
	readonly processById: (
		orgId: OrgId,
		escalationId: IssueEscalationRow["id"],
	) => Effect.Effect<{ readonly nextAtMs: number | null }, AlertPersistenceError>
}

/*
 * Hoisted out of the class options with an explicit annotation so the
 * `EscalationService.of(...)` return does not create a circular inference
 * through the class's own base expression.
 */
type EscalationServiceRequirements = Database | NotificationDispatcher | OrgProductService

const make: Effect.Effect<EscalationServiceApi, never, EscalationServiceRequirements> = Effect.gen(
	function* () {
		const database = yield* Database
		const dispatcher = yield* NotificationDispatcher
		const orgProduct = yield* OrgProductService

		const dbExecute = makeDbExecute(database, "EscalationService", makePersistenceError)

		const loadPolicy = (orgId: OrgId) =>
			dbExecute((db) =>
				db.run(
					PG.from(IssueEscalationPolicies)
						.select()
						.where(($) => [$.orgId.eq(orgId)])
						.limit(1),
				),
			).pipe(Effect.map((rows) => rows[0] ?? null))

		/**
		 * Moves a claimed row, guarded on the claim still holding (attempts) and the status it
		 * expects. False when another claim took the row; nothing is written then.
		 */
		const finalize = (
			claim: EscalationClaim,
			from: Arr.NonEmptyReadonlyArray<EscalationStatus>,
			status: EscalationStatus,
			timestamp: number,
			error?: string,
			deliveryResults?: unknown,
		) =>
			transitionRow({ table: "issue_escalations", id: claim.row.id, from, to: status }, (from) =>
				dbExecute((db) =>
					db.run(
						PG.update(IssueEscalations)
							.set({
								status,
								error: error ?? null,
								...(!(deliveryResults === undefined)
									? { deliveryResultsJson: deliveryResults }
									: undefined),
								// A requeue releases the lease so the next tick can retry at once, and
								// drops the processedAt the pre-dispatch "sent" flip stamped.
								...(status === "queued"
									? { claimedAt: null, processedAt: null }
									: { processedAt: timestamp }),
							})
							.where(($) => [
								$.orgId.eq(claim.row.orgId),
								$.id.eq(claim.row.id),
								$.status.in_(...from),
								$.attempts.eq(claim.attempt),
							])
							.returning("id"),
					),
				),
			).pipe(
				Effect.as(true),
				Effect.catchTag("@maple/backend/TransitionConflictError", (conflict) =>
					Effect.logWarning("Escalation claim lost before finalize").pipe(
						Effect.annotateLogs({ escalationId: claim.row.id, message: conflict.message }),
						Effect.as(false),
					),
				),
			)

		const processOne = Effect.fn("EscalationService.processOne")(function* (
			row: IssueEscalationRow,
			policyCache: Map<OrgId, IssueEscalationPolicyRow | null>,
			claimedAtRef?: Ref.Ref<number | null>,
		) {
			const timestamp = yield* Clock.currentTimeMillis

			// Lease claim: only a queued row with no live lease, at the attempts this tick read. A
			// concurrent tick loses the CAS and skips; an expired lease (a claim that died) is fair game.
			// A claim that died still spent its attempt, so an exhausted row settles instead.
			const exhausted = row.attempts >= MAX_ATTEMPTS
			// Who an earlier attempt reached: a retry leaves them out and still counts them.
			const reached = Arr.filter(
				Option.getOrElse(decodeOutcomes(row.deliveryResultsJson), () => []),
				(outcome) => outcome.status === "delivered" && outcome.skipped !== true,
			)
			const exhaustedStatus = reached.length > 0 ? ("sent" as const) : ("failed" as const)
			const claimed = yield* dbExecute((db) =>
				db.run(
					PG.update(IssueEscalations)
						.set(
							exhausted
								? {
										status: exhaustedStatus,
										error: exhaustedStatus === "sent" ? null : "max_attempts_exceeded",
										processedAt: timestamp,
									}
								: { attempts: Num.increment(row.attempts), claimedAt: timestamp },
						)
						.where(($) => [
							$.orgId.eq(row.orgId),
							$.id.eq(row.id),
							$.status.eq("queued"),
							$.attempts.eq(row.attempts),
							PG.or(
								$.claimedAt.isNull(),
								$.claimedAt.lt(Num.subtract(timestamp, CLAIM_LEASE_MS)),
							),
						])
						// The returned row is the claim: empty means the CAS lost.
						.returning("id"),
				),
			)
			if (claimed.length === 0) {
				return "contended" as const
			}
			if (exhausted) {
				return exhaustedStatus
			}
			if (claimedAtRef !== undefined) {
				yield* Ref.set(claimedAtRef, timestamp)
			}
			const claim: EscalationClaim = { row, attempt: Num.increment(row.attempts) }

			let policy = policyCache.get(row.orgId)
			if (policy === undefined) {
				policy = yield* loadPolicy(row.orgId)
				policyCache.set(row.orgId, policy)
			}
			const rules =
				policy == null ? [] : Option.getOrElse(decodePolicyRules(policy.rulesJson), () => [])
			const payload = Option.getOrElse(
				decodeJsonRecord(row.payloadJson),
				(): Record<string, unknown> => ({}),
			)
			const configuredDestinationIds = Arr.flatMap(rules, (rule) => rule.destinationIds)
			const destinationRows =
				configuredDestinationIds.length === 0
					? []
					: yield* dbExecute((db) =>
							db.run(
								PG.from(AlertDestinations)
									.select("id")
									.where(($) => [
										$.orgId.eq(row.orgId),
										$.enabled.eq(true),
										$.id.in_(...configuredDestinationIds),
									]),
							),
						)
			const confidence = Option.getOrUndefined(decodeConfidence(payload.confidence))
			const decision = evaluateEscalationPolicy({
				enabled: policy?.enabled ?? false,
				rules,
				severity: row.severity,
				source: row.source,
				...(!(confidence === undefined) ? { confidence } : undefined),
				enabledDestinationIds: new Set(Arr.map(destinationRows, (destination) => destination.id)),
			})
			yield* Effect.annotateCurrentSpan({
				"maple.escalation.policy_outcome": decision.outcome,
				...(decision.skipReason
					? { "maple.escalation.skip_reason": decision.skipReason }
					: undefined),
				"maple.escalation.destination_count": decision.destinationIds.length,
			})
			if (decision.outcome === "skip") {
				// Nobody is left to ask, but an earlier attempt already reached someone.
				if (reached.length > 0) {
					const moved = yield* finalize(claim, ["queued"], "sent", timestamp)
					return moved ? ("sent" as const) : ("contended" as const)
				}
				const moved = yield* finalize(claim, ["queued"], "skipped", timestamp, decision.skipReason)
				return moved ? ("skipped" as const) : ("contended" as const)
			}

			const issueRows = yield* dbExecute((db) =>
				db.run(
					PG.from(ErrorIssues)
						.select()
						.where(($) => [$.orgId.eq(row.orgId), $.id.eq(row.issueId)])
						.limit(1),
				),
			)
			const issue = issueRows[0]
			if (issue === undefined) {
				const moved = yield* finalize(claim, ["queued"], "skipped", timestamp, "issue_missing")
				return moved ? ("skipped" as const) : ("contended" as const)
			}

			const sourceRef =
				issue.sourceRefJson == null ? null : Option.getOrNull(decodeJsonRecord(issue.sourceRefJson))

			// The org's own dashboard: a product's org opens the issue and investigation in its app.

			const { baseUrl } = yield* orgProduct.links(row.orgId)

			const linkUrl = `${baseUrl}/errors/issues/${issue.id}`
			const what = Option.match(decodeTriage(payload.triage), {
				onNone: () => issue.exceptionMessage,
				onSome: (triage) => triage.summary,
			})
			const signalType = decodeSignalType(sourceRef?.signalType)
			const where = issue.serviceName === "" ? "" : ` in ${issue.serviceName}`
			const request: NotificationRequest = {
				// Stable across retries (no attempt suffix) so any downstream
				// consumer that dedupes on the key absorbs a re-send.
				deliveryKey: `escalation:${row.id}`,
				ruleId: typeof sourceRef?.ruleId === "string" ? sourceRef.ruleId : issue.id,
				ruleName: issue.exceptionType || "Issue escalation",
				groupKey: null,
				signalType: Option.getOrElse(signalType, () => "error_rate" as const),
				// An issue no alert rule opened measured nothing: "Error Rate" would name it wrongly.
				signalDisplay: Option.isNone(signalType) ? ISSUE_ESCALATION_SIGNAL_DISPLAY : null,
				severity: chatSeverityFor(row.severity),
				comparator: "gt",
				threshold: 0,
				thresholdUpper: null,
				eventType: "trigger",
				incidentId: null,
				incidentStatus: "open",
				dedupeKey: row.dedupeKey,
				windowMinutes: 0,
				value: null,
				sampleCount: null,
				detail: truncate(`${Str.capitalize(row.severity)} severity${where}: ${what}`, DETAIL_LIMIT),
				linkUrl,
				occurredAtMs: row.createdAt,
				escalation: {
					issue: {
						id: issue.id,
						kind: issue.kind,
						title: issue.exceptionType,
						serviceName: issue.serviceName,
						workflowState: issue.workflowState,
						severity: row.severity,
						severitySource: issue.severitySource,
						linkUrl,
					},
					...Option.match(Option.fromUndefinedOr(payload.triage), {
						onNone: () => undefined,
						onSome: (triage) => ({ triage }),
					}),
					source: row.source,
					reason: row.reason,
					...(row.investigationId != null
						? {
								investigation: {
									id: row.investigationId,
									url: `${baseUrl}/investigations/${row.investigationId}`,
								},
							}
						: undefined),
					...(row.runId != null ? { runId: row.runId } : undefined),
				},
			}

			// At-most-once: flip to "sent" BEFORE dispatching. With the old
			// dispatch-then-finalize order, a finalize failure after a successful
			// delivery left the row queued and the next tick re-paged everyone.
			// Now the failure window drops the escalation instead; the design
			// explicitly prefers a rare drop over a duplicate page. The row being
			// "sent" also keeps a concurrent tick's claim CAS (status = queued)
			// from picking it up mid-dispatch. A lost lease means another tick owns it: never dispatch.
			const flipped = yield* finalize(claim, ["queued"], "sent", timestamp)
			if (!flipped) {
				return "contended" as const
			}
			const remaining = Arr.filter(
				decision.destinationIds,
				(id) => !Arr.some(reached, (outcome) => outcome.destinationId === id),
			)
			const result = yield* dispatcher.dispatch(row.orgId, remaining, request)
			yield* finalize(claim, ["sent"], "sent", timestamp, undefined, [
				...reached,
				...result.destinations,
			])
			const delivered = Num.sum(reached.length, result.delivered)

			if (result.failed === 0 && delivered > 0) {
				return "sent" as const
			}
			if (result.failed === 0) {
				// No enabled destinations matched, nothing to retry.
				yield* finalize(claim, ["sent"], "skipped", timestamp, "no_enabled_destinations")
				return "skipped" as const
			}
			if (claim.attempt >= MAX_ATTEMPTS) {
				if (delivered > 0) return "sent" as const
				yield* finalize(claim, ["sent"], "failed", timestamp, "delivery_failed")
				return "failed" as const
			}
			// Genuine delivery failure (dispatch reported it): surrender the early
			// "sent" and requeue; next tick retries with the already-bumped attempts
			// counter, for the destinations this one did not reach.
			yield* finalize(claim, ["sent"], "queued", timestamp, "delivery_failed_will_retry")
			return "retried" as const
		})

		const runEscalationTick: EscalationServiceApi["runEscalationTick"] = Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis
			const rows = yield* dbExecute((db) =>
				db.run(
					PG.from(IssueEscalations)
						.select()
						.where(($) => [
							$.status.eq("queued"),
							PG.or($.claimedAt.isNull(), $.claimedAt.lt(Num.subtract(now, CLAIM_LEASE_MS))),
						])
						.orderBy(["createdAt", "asc"])
						.limit(ESCALATIONS_PER_TICK),
				),
			)

			const policyCache = new Map<OrgId, IssueEscalationPolicyRow | null>()
			// catchCause isolates defects: a dying processOne is logged and
			// counted as "failed", and the row keeps whatever state it reached:
			// still "queued" and leased before the pre-dispatch sent-flip, so a tick
			// after the lease retries it (up to MAX_ATTEMPTS); "sent" after the flip,
			// so it is never re-delivered (at-most-once). Interruption is re-raised.
			const outcomes = yield* Effect.forEach(rows, (row) =>
				processOne(row, policyCache).pipe(
					Effect.catchCause((cause) =>
						Cause.hasInterruptsOnly(cause)
							? Effect.interrupt
							: Effect.logError("Escalation processing failed").pipe(
									Effect.annotateLogs({
										escalationId: row.id,
										orgId: row.orgId,
										cause: summarizeCause(cause),
									}),
									Effect.as("failed" as const),
								),
					),
				),
			)
			const count = (outcome: (typeof outcomes)[number]) =>
				Arr.filter(outcomes, (o) => o === outcome).length
			return {
				processed: Num.subtract(outcomes.length, count("contended")),
				sent: count("sent"),
				skipped: count("skipped"),
				failed: count("failed"),
				retried: count("retried"),
			}
		}).pipe(Effect.withSpan("EscalationService.runEscalationTick"))

		const nextForCurrentRow = (orgId: OrgId, escalationId: IssueEscalationRow["id"]) =>
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis
				const [current] = yield* dbExecute((db) =>
					db.run(
						PG.from(IssueEscalations)
							.select("status", "claimedAt")
							.where(($) => [$.orgId.eq(orgId), $.id.eq(escalationId)])
							.limit(1),
					),
				)
				if (current === undefined || current.status !== "queued") {
					return { nextAtMs: null }
				}
				if (current.claimedAt !== null && current.claimedAt >= Num.subtract(now, CLAIM_LEASE_MS)) {
					return { nextAtMs: Num.sum(current.claimedAt, CLAIM_LEASE_MS) }
				}
				return { nextAtMs: Num.sum(now, 15_000) }
			})

		const processById: EscalationServiceApi["processById"] = Effect.fn("EscalationService.processById")(
			function* (orgId: OrgId, escalationId: IssueEscalationRow["id"]) {
				const now = yield* Clock.currentTimeMillis
				const [row] = yield* dbExecute((db) =>
					db.run(
						PG.from(IssueEscalations)
							.select()
							.where(($) => [$.orgId.eq(orgId), $.id.eq(escalationId), $.status.eq("queued")])
							.limit(1),
					),
				)
				if (row === undefined) return { nextAtMs: null }
				if (row.claimedAt !== null && row.claimedAt >= Num.subtract(now, CLAIM_LEASE_MS)) {
					return { nextAtMs: Num.sum(row.claimedAt, CLAIM_LEASE_MS) }
				}
				const policyCache = new Map<OrgId, IssueEscalationPolicyRow | null>()
				const claimedAtRef = yield* Ref.make<number | null>(null)
				const outcome = yield* processOne(row, policyCache, claimedAtRef).pipe(
					Effect.catchCause((cause) =>
						Cause.hasInterruptsOnly(cause)
							? Effect.interrupt
							: Effect.logError("Escalation processing failed").pipe(
									Effect.annotateLogs({
										escalationId: row.id,
										orgId: row.orgId,
										cause: summarizeCause(cause),
									}),
									Effect.as("failed" as const),
								),
					),
				)
				if (outcome === "failed") {
					const myClaimedAt = yield* Ref.get(claimedAtRef)
					if (myClaimedAt !== null) {
						// Release only if this invocation still owns the claim so a newer holder is untouched.
						yield* dbExecute((db) =>
							db.run(
								PG.update(IssueEscalations)
									.set({ claimedAt: null })
									.where(($) => [
										$.orgId.eq(orgId),
										$.id.eq(row.id),
										$.status.eq("queued"),
										$.claimedAt.eq(myClaimedAt),
									]),
							),
						).pipe(Effect.ignore)
					}
					const next = yield* nextForCurrentRow(orgId, escalationId)
					if (next.nextAtMs === null) return next
					const after = yield* Clock.currentTimeMillis
					return { nextAtMs: Num.ReducerMax.combine(next.nextAtMs, Num.sum(after, 60_000)) }
				}
				if (outcome === "contended") {
					return yield* nextForCurrentRow(orgId, escalationId)
				}
				if (outcome === "retried") {
					const after = yield* Clock.currentTimeMillis
					return { nextAtMs: Num.sum(after, 60_000) }
				}
				return { nextAtMs: null }
			},
		)

		return EscalationService.of({ runEscalationTick, processById })
	},
)

export class EscalationService extends Context.Service<EscalationService, EscalationServiceApi>()(
	"@maple/backend/services/EscalationService",
	{ make },
) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(NotificationDispatcher.layer),
		Layer.provide(OrgProductService.layer),
	)
}
