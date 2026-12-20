import type { AlertDestinationId, OrgId, UserId } from "@maple/domain/http"
import type { ChatConnectorId } from "@maple/primitives"
import * as Policy from "@maple/domain/policy"
import { Number as Num, Array as Arr, Cache, Cause, Effect, Option } from "effect"
import type { DatabaseApi } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { summarizeCause } from "@maple/backend-platform/describe-cause"
import type { OrgMembersServiceApi } from "@maple/backend-core/org/OrgMembersService"
import {
	applyEscalationPlan,
	continuesPass,
	enabledDestinationIds,
	loadStepRecipients,
	planEscalationWork,
	selectEscalationWork,
	stepDestinationIds,
	withoutDepartedMembers,
	type EscalationApplyOutcome,
	type EscalationWorkRow,
	type MemberRecipient,
} from "./alert-escalation-runs"
import { makePersistenceError } from "@maple/backend-notifications/alert-persistence"
import { selectStoredAlertRules, type NormalizedRule, type StoredAlertRuleRow } from "./AlertRuleModel"
import type { AlertRuntimeApi } from "@maple/backend-notifications/AlertRuntime"
import type { AlertRuleStoredConfigInvalidError } from "@maple/domain/http"
import type { AlertIncidentNotifications } from "./alert-incident-notifications"
import { decodeUserIdOption } from "./alert-service-shared"

/** Who can still be paged in an org, and who is told when a chain reaches nobody. */
interface MemberDirectory {
	readonly memberIds: ReadonlySet<string>
	readonly adminIds: ReadonlyArray<UserId>
}

/**
 * Advances active alert escalation chain runs (`alert_escalation_runs`) due on the current tick:
 * checks active silences, resolves on-call/member recipients, falls back to org admins when a pass
 * reaches nobody, and commits each step via CAS.
 */
export const makeAlertEscalationAdvancer = (options: {
	readonly database: DatabaseApi
	readonly runtime: AlertRuntimeApi
	readonly orgMembers: OrgMembersServiceApi
	readonly directMessageConnectors: ReadonlySet<ChatConnectorId>
	readonly normalizeRuleRow: (
		row: StoredAlertRuleRow,
	) => Effect.Effect<NormalizedRule, AlertRuleStoredConfigInvalidError>
	readonly notifications: AlertIncidentNotifications
}) => {
	const { database, runtime, orgMembers, directMessageConnectors, normalizeRuleRow, notifications } =
		options
	const { findActiveSilence } = notifications
	const now = runtime.now
	const makeUuid = () => runtime.makeUuid()
	const dbExecute = makeDbExecute(database, "AlertsService", makePersistenceError)

	/**
	 * The org's members and admins, or null to page everyone resolved: no directory on this
	 * deployment, one that could not be read, or one that listed nobody (delivery then decides).
	 */
	const memberDirectory = (orgId: OrgId) =>
		orgMembers.listMembers(orgId).pipe(
			Effect.map((members): MemberDirectory | null =>
				members.length === 0
					? null
					: {
							memberIds: new Set(Arr.map(members, (member) => member.userId)),
							adminIds: Arr.getSomes(
								Arr.map(
									Arr.filter(
										members,
										(member) =>
											member.role !== undefined &&
											Policy.can(Policy.grantsOf([member.role]), "members:manage"),
									),
									(member) => decodeUserIdOption(member.userId),
								),
							),
						},
			),
			Effect.catchTags({
				"@maple/http/errors/AlertMemberDirectoryNotConfiguredError": () => Effect.succeed(null),
				"@maple/http/errors/AlertMemberDirectoryUnavailableError": () =>
					Effect.as(Effect.logWarning("Member directory unavailable at an escalation step"), null),
			}),
		)

	/**
	 * The silence covering a run's incident now, if any; a due step under one is deferred. A rule
	 * whose stored config no longer decodes cannot be matched, and its chain keeps paging.
	 */
	const activeSilenceForEscalation = Effect.fn("AlertsService.activeSilenceForEscalation")(function* (
		row: EscalationWorkRow,
		nowMs: number,
	) {
		const ruleRows = yield* dbExecute((db) =>
			db.run(
				selectStoredAlertRules()
					.where(($) => [$.orgId.eq(row.orgId), $.id.eq(row.ruleId)])
					.limit(1),
			),
		)
		const ruleRow = ruleRows[0]
		if (ruleRow === undefined) return null
		const rule = yield* normalizeRuleRow(ruleRow).pipe(
			Effect.asSome,
			Effect.catchTag("@maple/http/errors/AlertRuleStoredConfigInvalidError", (error) =>
				Effect.logWarning("Escalation silence check skipped: the rule's config is invalid").pipe(
					Effect.annotateLogs({
						ruleId: row.ruleId,
						runId: row.id,
						error: error.message,
					}),
					Effect.as(Option.none<NormalizedRule>()),
				),
			),
		)
		if (Option.isNone(rule)) return null
		return yield* findActiveSilence(row.orgId, rule.value, row.groupKey, row.labelsJson, nowMs)
	})

	/** One step of a run: plan from the row, then a conditional write that only one tick can win. */
	const advanceEscalationStep = Effect.fn("AlertsService.advanceEscalationStep")(function* (
		row: EscalationWorkRow,
		nowMs: number,
		directoryOf: (orgId: OrgId) => Effect.Effect<MemberDirectory | null>,
		/** Every earlier step of this pass was skipped just now: the pass has reached nobody. */
		isPassUnreached: boolean,
	) {
		yield* Effect.annotateCurrentSpan({
			orgId: row.orgId,
			"maple.escalation.run_id": row.id,
			"maple.escalation.chain_id": row.chainId,
			"maple.alert.incident_id": row.incidentId,
		})
		const unsilenced = planEscalationWork(row, false, nowMs)
		// Only a step about to go out asks whether a silence covers the incident: one rule read.
		const silence = unsilenced.kind === "send" ? yield* activeSilenceForEscalation(row, nowMs) : null
		const plan = silence === null ? unsilenced : planEscalationWork(row, true, nowMs)
		yield* Effect.annotateCurrentSpan({
			"maple.escalation.silenced": silence !== null,
			...(silence === null ? undefined : { "maple.alert_silence.id": silence.id }),
		})
		const done = (outcome: EscalationApplyOutcome) => ({
			outcome,
			next: Option.none<EscalationWorkRow>(),
		})
		if (plan.kind === "wait") return done("idle")
		if (plan.kind !== "send") {
			const settled = yield* dbExecute((db) =>
				db.transaction(
					applyEscalationPlan(db, {
						row,
						plan,
						nowMs,
						enabled: new Set<AlertDestinationId>(),
						makeDeliveryId: makeUuid,
					}),
				),
			)
			yield* Effect.annotateCurrentSpan({
				"maple.escalation.plan": plan.kind,
				"maple.escalation.outcome": settled,
			})
			return done(settled)
		}
		const step = plan.step
		const enabled = yield* dbExecute((db) =>
			enabledDestinationIds(db, row.orgId, stepDestinationIds(step)),
		)
		// A pass ending having reached nobody, on this run or on this pass of it: if this step
		// reaches nobody either, admins are paged.
		const isLastChance =
			(row.stepsSent === 0 || row.stepIndex === 0 || isPassUnreached) && !continuesPass(plan)
		const pagesPeople = Arr.some(step.targets, (target) => target.type !== "destination")
		const directory =
			pagesPeople || (isLastChance && enabled.size === 0) ? yield* directoryOf(row.orgId) : null
		const memberIds = directory?.memberIds ?? null
		// Who is on call is read now, at step time, not when the chain was saved.
		const resolved = yield* dbExecute((db) =>
			loadStepRecipients(db, row.orgId, step, nowMs, directMessageConnectors, memberIds),
		)
		const paged = withoutDepartedMembers(resolved, memberIds)
		if (paged.missingUserIds.length > 0) {
			yield* Effect.annotateCurrentSpan(
				"maple.escalation.recipients_missing",
				paged.missingUserIds.length,
			)
			yield* Effect.logWarning("Escalation step targets people who left the organization").pipe(
				Effect.annotateLogs({
					runId: row.id,
					incidentId: row.incidentId,
					userIds: Arr.join(paged.missingUserIds, ","),
				}),
			)
		}
		if (paged.gapScheduleIds.length > 0) {
			yield* Effect.annotateCurrentSpan("maple.escalation.oncall_gap", true)
			yield* Effect.logWarning("Escalation step targets a schedule with nobody on call").pipe(
				Effect.annotateLogs({
					runId: row.id,
					incidentId: row.incidentId,
					scheduleIds: Arr.join(paged.gapScheduleIds, ","),
				}),
			)
		}
		const reachesNobody = enabled.size === 0 && paged.recipients.length === 0
		const admins: ReadonlyArray<MemberRecipient> =
			reachesNobody && isLastChance
				? Arr.map(directory?.adminIds ?? [], (userId) => ({ userId, channel: "email" }))
				: []
		if (reachesNobody && isLastChance) {
			yield* Effect.annotateCurrentSpan("maple.escalation.last_resort_admins", admins.length)
			yield* Effect.logError("Escalation chain reached nobody; paging the org's admins").pipe(
				Effect.annotateLogs({
					runId: row.id,
					incidentId: row.incidentId,
					admins: admins.length,
				}),
			)
		}
		const outcome = yield* dbExecute((db) =>
			db.transaction(
				applyEscalationPlan(db, {
					row,
					plan,
					nowMs,
					enabled,
					recipients: admins.length > 0 ? admins : paged.recipients,
					gapScheduleNames: paged.gapScheduleNames,
					lastResort: admins.length > 0,
					makeDeliveryId: makeUuid,
				}),
			),
		)
		yield* Effect.annotateCurrentSpan({
			"maple.escalation.plan": plan.kind,
			"maple.escalation.outcome": outcome,
			"maple.escalation.step": Num.increment(plan.stepIndex),
			"maple.escalation.pass": Num.increment(plan.passIndex),
			"maple.escalation.lateness_ms": Num.subtract(nowMs, row.nextStepAt),
			"maple.escalation.targets": enabled.size,
			"maple.escalation.users_paged": admins.length > 0 ? admins.length : paged.userIds.length,
		})
		// A step that reached nobody mid-pass left the run on its next step, due as it was.
		return outcome === "skipped" && plan.next.kind === "step" && continuesPass(plan)
			? {
					outcome,
					next: Option.some<EscalationWorkRow>({
						...row,
						status: "active",
						stepIndex: plan.next.stepIndex,
						passIndex: plan.next.passIndex,
					}),
				}
			: done(outcome)
	})

	/** One run: its due step, then straight on through the steps of the pass that reach nobody. */
	const advanceEscalationRun = (
		row: EscalationWorkRow,
		nowMs: number,
		directoryOf: (orgId: OrgId) => Effect.Effect<MemberDirectory | null>,
		isPassUnreached = false,
	): Effect.Effect<EscalationApplyOutcome, Effect.Error<ReturnType<typeof advanceEscalationStep>>> =>
		Effect.flatMap(advanceEscalationStep(row, nowMs, directoryOf, isPassUnreached), ({ outcome, next }) =>
			Option.match(next, {
				onNone: () => Effect.succeed(outcome),
				// Only a skip leads here, so the pass stays unreached if it was from its first step.
				onSome: (nextRow) =>
					advanceEscalationRun(nextRow, nowMs, directoryOf, row.stepIndex === 0 || isPassUnreached),
			}),
		)

	/** Sends every due escalation step, so the drain that follows delivers it this tick. */
	const advanceEscalations = Effect.fn("AlertsService.advanceEscalations")(function* () {
		const nowMs = yield* now
		const work = yield* dbExecute((db) => selectEscalationWork(db, nowMs))
		// One directory read per org and tick, however many of its runs are due.
		const directories = yield* Cache.make({ lookup: memberDirectory, capacity: 256 })
		const directoryOf = (orgId: OrgId) => Cache.get(directories, orgId)
		const outcomes = yield* Effect.forEach(
			work,
			(row) =>
				advanceEscalationRun(row, nowMs, directoryOf).pipe(
					Effect.catchCause((cause) =>
						Cause.hasInterruptsOnly(cause)
							? Effect.interrupt
							: Effect.logError("Escalation step failed").pipe(
									Effect.annotateLogs({
										runId: row.id,
										incidentId: row.incidentId,
										cause: summarizeCause(cause),
									}),
									Effect.as("failed" as const),
								),
					),
				),
			{ concurrency: 4 },
		)
		const sent = Arr.filter(outcomes, (outcome) => outcome === "sent").length
		yield* Effect.annotateCurrentSpan({
			"maple.escalation.runs": work.length,
			"maple.escalation.sent": sent,
			"maple.escalation.failed": Arr.filter(outcomes, (outcome) => outcome === "failed").length,
		})
		return sent
	})

	return { advanceEscalations } as const
}
