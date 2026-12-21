import { aiCreditsUsd } from "@maple/domain/billing"
import type { OrgId } from "@maple/primitives"
import type { SecurityAuditRunId } from "@maple/domain/security-audit"
import { SecurityAuditEvents, SecurityAuditOrgReservations, SecurityAuditRuns } from "@maple/db/tables"
import type { MapleDb } from "@maple/db/client"
import type { AuditStoreError } from "@maple/security-audit/store"
import type { makeDbExecute } from "@maple/backend-platform/db-execute"
import * as PG from "@maple-dev/effect-orm/postgres"
import { Array as Arr, Clock, Effect, Number as Num, Option, String as Str } from "effect"
import {
	decodeEventDetail,
	decodeRunId,
	runNotFound,
	type SecurityAuditOrgStore,
} from "./security-audit-views"

/**
 * Marker embedded in `security_audit_org_reservations.agent_id` for spend accrued by a failed or
 * timed-out agent attempt. Keeping failed attempts on separate rows preserves `cost_usd IS NULL`
 * on the main `(runId, agentId)` reservation until the agent succeeds (so `reconcileRunCosts` still
 * recovers lost success writes) and lets replays accumulate without in-memory state.
 */
const FAILED_ATTEMPT_AGENT_ID_MARKER = ":fail:"

/** Reservation key for one failed/timed-out attempt of `agentId`. */
export const failedAttemptAgentId = (agentId: string, attemptId: string): string =>
	`${agentId}${FAILED_ATTEMPT_AGENT_ID_MARKER}${attemptId}`

const isFailedAttemptReservation = (agentId: string): boolean =>
	Str.includes(FAILED_ATTEMPT_AGENT_ID_MARKER)(agentId)

/** Longer than any agent lasts; an unfinished run with no event this recent was abandoned. */
export const STALE_RUN_MS = Num.multiply(Num.multiply(Num.multiply(48, 60), 60), 1000)

/**
 * The run's own row, locked for the caller's transaction so a concurrent cancel or settle waits.
 * Fails for a missing (or another org's) run; None once the run finished, so a late write from a
 * replayed or terminated Workflow is a logged no-op rather than an error it would retry.
 */
export const lockOpenRun = (db: MapleDb, orgId: OrgId, runId: SecurityAuditRunId, write: string) =>
	db
		.run(
			PG.from(SecurityAuditRuns)
				.select("id", "targetId", "sourceRef", "finishedAt")
				.where(($) => [$.orgId.eq(orgId), $.id.eq(runId)])
				.limit(1)
				.forUpdate(),
		)
		.pipe(
			Effect.flatMap((rows) => {
				const row = rows[0]
				if (row === undefined) return Effect.fail(runNotFound(runId))
				if (row.finishedAt === null) return Effect.succeedSome(row)
				return Effect.logInfo("Skipped a write to a finished security audit run").pipe(
					Effect.annotateLogs({ runId, write }),
					Effect.as(Option.none<typeof row>()),
				)
			}),
		)

/**
 * Prices this run's answered agents whose cost write was lost (the workflow logs and moves on), from
 * the cost their own Agent events recorded. Unanswered and failed agents stay unpriced.
 */
export const reconcileRunCosts = (db: MapleDb, orgId: OrgId, runId: SecurityAuditRunId) =>
	Effect.gen(function* () {
		const unpriced = yield* db.run(
			PG.from(SecurityAuditOrgReservations)
				.select("agentId")
				.where(($) => [$.orgId.eq(orgId), $.runId.eq(runId), $.costUsd.isNull()]),
		)
		if (!Arr.isReadonlyArrayNonEmpty(unpriced)) return
		const events = yield* db.run(
			PG.from(SecurityAuditEvents)
				.select(($) => ({ agentId: $.agentId, detail: PG.undecoded($.detail) }))
				.where(($) => [
					$.orgId.eq(orgId),
					$.runId.eq(runId),
					$.kind.eq("Agent"),
					$.agentId.in_(...Arr.map(unpriced, (row) => row.agentId)),
				]),
		)
		yield* Effect.forEach(events, (event) => {
			const agentId = event.agentId
			const cost = Option.flatMapNullishOr(decodeEventDetail(event.detail), (d) => d.costUsd)
			return agentId === null || Option.isNone(cost)
				? Effect.void
				: db.run(
						PG.update(SecurityAuditOrgReservations)
							.set({ costUsd: cost.value })
							.where(($) => [
								$.orgId.eq(orgId),
								$.runId.eq(runId),
								$.agentId.eq(agentId),
								$.costUsd.isNull(),
							]),
					)
		})
	})

export const rollupRunUsage = (db: MapleDb, orgId: OrgId, runId: SecurityAuditRunId) =>
	Effect.gen(function* () {
		const reserved = yield* db.run(
			PG.from(SecurityAuditOrgReservations)
				.select(($) => ({ agentId: $.agentId, costUsd: $.costUsd }))
				.where(($) => [$.orgId.eq(orgId), $.runId.eq(runId)]),
		)
		let invocationsSpent = 0
		let failedAttemptCostUsd = 0
		let hasFailedAttemptCost = false
		const pricedReservations = new Map<string, number>()
		for (const row of reserved) {
			if (isFailedAttemptReservation(row.agentId)) {
				if (row.costUsd !== null) {
					failedAttemptCostUsd = Num.sum(failedAttemptCostUsd, row.costUsd)
					hasFailedAttemptCost = true
				}
			} else {
				invocationsSpent = Num.increment(invocationsSpent)
				if (row.costUsd !== null) {
					pricedReservations.set(row.agentId, row.costUsd)
				}
			}
		}
		const agents = yield* db.run(
			PG.from(SecurityAuditEvents)
				.select(($) => ({
					agentId: $.agentId,
					inputTokens: $.inputTokens,
					outputTokens: $.outputTokens,
					detail: PG.undecoded($.detail),
				}))
				.where(($) => [$.orgId.eq(orgId), $.runId.eq(runId), $.kind.eq("Agent")]),
		)
		let agentCostUsd = 0
		let pricedAgentCount = 0
		for (const cost of pricedReservations.values()) {
			agentCostUsd = Num.sum(agentCostUsd, cost)
			pricedAgentCount = Num.increment(pricedAgentCount)
		}
		const fallbackCountedAgents = new Set<string>()
		for (const agent of agents) {
			if (agent.agentId !== null && pricedReservations.has(agent.agentId)) continue
			if (agent.agentId !== null && fallbackCountedAgents.has(agent.agentId)) continue
			const cost = Option.flatMapNullishOr(decodeEventDetail(agent.detail), (d) => d.costUsd)
			if (Option.isSome(cost)) {
				agentCostUsd = Num.sum(agentCostUsd, cost.value)
				pricedAgentCount = Num.increment(pricedAgentCount)
				if (agent.agentId !== null) fallbackCountedAgents.add(agent.agentId)
			}
		}
		const totalCostUsd = Num.sum(agentCostUsd, failedAttemptCostUsd)
		return {
			hasRecords: reserved.length > 0 || agents.length > 0,
			invocationsSpent,
			inputTokens: Arr.reduce(agents, 0, (n, a) => Num.sum(n, a.inputTokens ?? 0)),
			outputTokens: Arr.reduce(agents, 0, (n, a) => Num.sum(n, a.outputTokens ?? 0)),
			failedAttemptCostUsd,
			costUsd: pricedAgentCount === 0 && !hasFailedAttemptCost ? undefined : totalCostUsd,
		}
	})

export const abandonStaleRun = (db: MapleDb, orgId: OrgId, runId: SecurityAuditRunId, now: number) =>
	Effect.gen(function* () {
		const locked = yield* db.run(
			PG.from(SecurityAuditRuns)
				.select(($) => ({
					finishedAt: $.finishedAt,
					costUsd: $.costUsd,
					invocationsSpent: $.invocationsSpent,
					inputTokens: $.inputTokens,
					outputTokens: $.outputTokens,
				}))
				.where(($) => [$.orgId.eq(orgId), $.id.eq(runId)])
				.limit(1)
				.forUpdate(),
		)
		const current = locked[0]
		if (current === undefined || current.finishedAt !== null) return
		const recent = yield* db.run(
			PG.from(SecurityAuditEvents)
				.select("id")
				.where(($) => [
					$.orgId.eq(orgId),
					$.runId.eq(runId),
					$.at.gte(Num.subtract(now, STALE_RUN_MS)),
				])
				.limit(1),
		)
		if (recent.length > 0) return
		yield* reconcileRunCosts(db, orgId, runId)
		const usage = yield* rollupRunUsage(db, orgId, runId)
		const usageAlreadySet =
			current.costUsd !== null ||
			current.invocationsSpent > 0 ||
			current.inputTokens > 0 ||
			current.outputTokens > 0
		yield* db.run(
			PG.update(SecurityAuditRuns)
				.set({
					status: "failed",
					error: "abandoned: no activity within 48 hours",
					finishedAt: now,
					...(!usage.hasRecords
						? undefined
						: usageAlreadySet
							? current.costUsd === null && usage.costUsd !== undefined
								? { costUsd: usage.costUsd }
								: undefined
							: {
									invocationsSpent: usage.invocationsSpent,
									inputTokens: usage.inputTokens,
									outputTokens: usage.outputTokens,
									...Option.match(Option.fromUndefinedOr(usage.costUsd), {
										onNone: () => undefined,
										onSome: (costUsd) => ({ costUsd }),
									}),
								}),
				})
				.where(($) => [$.orgId.eq(orgId), $.id.eq(runId)]),
		)
	})

/** What the org's agents cost since `since` (epoch ms) as AI credits: models marked up, plus sandbox. */
const sumSpend = (db: MapleDb, orgId: OrgId, since: number) =>
	db
		.run(
			PG.from(SecurityAuditOrgReservations)
				.select(($) => ({ model: PG.sum($.costUsd), sandbox: PG.sum($.sandboxFeeUsd) }))
				.where(($) => [$.orgId.eq(orgId), $.createdAt.gte(since)]),
		)
		.pipe(Effect.map((rows) => Num.sum(aiCreditsUsd(rows[0]?.model ?? 0), rows[0]?.sandbox ?? 0)))

export const makeAuditSpend = (
	orgId: OrgId,
	dbExecute: ReturnType<typeof makeDbExecute<AuditStoreError>>,
) => {
	const reserveOrgInvocation: SecurityAuditOrgStore["reserveOrgInvocation"] = Effect.fn(
		"SecurityAuditStore.reserveOrgInvocation",
	)(function* (rawRunId, agentId, spend) {
		yield* Effect.annotateCurrentSpan({
			"maple.security_audit.spend_limit_usd": spend.limitUsd,
			"maple.security_audit.sandbox_fee_usd": spend.sandboxFeeUsd,
		})
		const runId = yield* decodeRunId(rawRunId)
		const now = yield* Clock.currentTimeMillis
		return yield* dbExecute((db) =>
			db.transaction(
				Effect.gen(function* () {
					// A cancel or settle waits on this lock, and a finished run reserves nothing.
					// It also serialises two tries of one agent, so the check below is race-free.
					const open = yield* lockOpenRun(db, orgId, runId, "org invocation")
					if (Option.isNone(open)) return "run_finished" as const
					const granted = yield* db.run(
						PG.from(SecurityAuditOrgReservations)
							.select("agentId")
							.where(($) => [$.orgId.eq(orgId), $.runId.eq(runId), $.agentId.eq(agentId)])
							.limit(1),
					)
					if (granted.length > 0) return "granted" as const
					// Agents in flight are not priced yet, so concurrent agents can pass
					// together; the overshoot is at most what those agents cost.
					yield* reconcileRunCosts(db, orgId, runId)
					const spent = yield* sumSpend(db, orgId, spend.since)
					if (spent >= spend.limitUsd) return "spend_limit_reached" as const
					yield* db.run(
						PG.insertInto(SecurityAuditOrgReservations).values({
							runId,
							agentId,
							orgId,
							costUsd: null,
							sandboxFeeUsd: spend.sandboxFeeUsd,
							createdAt: now,
						}),
					)
					yield* db.run(
						PG.update(SecurityAuditRuns)
							.set(($) => ({ sandboxUsd: $.sandboxUsd.add(spend.sandboxFeeUsd) }))
							.where(($) => [$.orgId.eq(orgId), $.id.eq(runId)]),
					)
					return "granted" as const
				}),
			),
		)
	})

	const recordAgentCost: SecurityAuditOrgStore["recordAgentCost"] = Effect.fn(
		"SecurityAuditStore.recordAgentCost",
	)(function* (rawRunId, agentId, costUsd) {
		const runId = yield* decodeRunId(rawRunId)
		yield* dbExecute((db) =>
			db.transaction(
				Effect.gen(function* () {
					// Lock the run row so a concurrent cancelRun, settle, or stale abandonment
					// either observes this cost or commits finishedAt before we inspect it.
					const runs = yield* db.run(
						PG.from(SecurityAuditRuns)
							.select(($) => ({ finishedAt: $.finishedAt, costUsd: $.costUsd }))
							.where(($) => [$.orgId.eq(orgId), $.id.eq(runId)])
							.limit(1)
							.forUpdate(),
					)
					const run = runs[0]
					if (run === undefined) return
					const reservations = yield* db.run(
						PG.from(SecurityAuditOrgReservations)
							.select(($) => ({ costUsd: $.costUsd }))
							.where(($) => [$.orgId.eq(orgId), $.runId.eq(runId), $.agentId.eq(agentId)])
							.limit(1),
					)
					const existing = reservations[0]
					if (existing === undefined) return
					yield* db.run(
						PG.update(SecurityAuditOrgReservations)
							.set({ costUsd })
							.where(($) => [$.orgId.eq(orgId), $.runId.eq(runId), $.agentId.eq(agentId)]),
					)
					const delta = Num.subtract(costUsd, existing.costUsd ?? 0)
					if (run.finishedAt !== null && (run.costUsd === null || delta !== 0)) {
						let nextCostUsd: number
						if (run.costUsd === null) {
							const usage = yield* rollupRunUsage(db, orgId, runId)
							nextCostUsd = usage.costUsd ?? costUsd
						} else {
							nextCostUsd = Num.sum(run.costUsd, delta)
						}
						yield* db.run(
							PG.update(SecurityAuditRuns)
								.set({ costUsd: nextCostUsd })
								.where(($) => [$.orgId.eq(orgId), $.id.eq(runId)]),
						)
					}
				}),
			),
		)
	})

	const recordFailedAttemptCost: SecurityAuditOrgStore["recordFailedAttemptCost"] = Effect.fn(
		"SecurityAuditStore.recordFailedAttemptCost",
	)(function* (rawRunId, attemptAgentId, costUsd) {
		if (!(costUsd > 0)) return
		const runId = yield* decodeRunId(rawRunId)
		const now = yield* Clock.currentTimeMillis
		const key = isFailedAttemptReservation(attemptAgentId)
			? attemptAgentId
			: failedAttemptAgentId(attemptAgentId, "0")
		yield* dbExecute((db) =>
			db.transaction(
				Effect.gen(function* () {
					// Lock the run row so a concurrent cancelRun or settle either observes this
					// failed-attempt row or commits finishedAt before we inspect it.
					const runs = yield* db.run(
						PG.from(SecurityAuditRuns)
							.select(($) => ({ finishedAt: $.finishedAt, costUsd: $.costUsd }))
							.where(($) => [$.orgId.eq(orgId), $.id.eq(runId)])
							.limit(1)
							.forUpdate(),
					)
					const run = runs[0]
					if (run === undefined) return yield* runNotFound(runId)
					const inserted = yield* db.run(
						PG.insertInto(SecurityAuditOrgReservations)
							.values({
								runId,
								agentId: key,
								orgId,
								costUsd,
								sandboxFeeUsd: 0,
								createdAt: now,
							})
							.onConflictDoNothing({ target: ["runId", "agentId"] })
							.returning("agentId"),
					)
					// If the run already finished (e.g. cancelled while an agent was in flight) and
					// this attempt is new, fold its cost into the run total without changing invocationsSpent.
					if (inserted.length > 0 && run.finishedAt !== null) {
						yield* db.run(
							PG.update(SecurityAuditRuns)
								.set({ costUsd: Num.sum(run.costUsd ?? 0, costUsd) })
								.where(($) => [$.orgId.eq(orgId), $.id.eq(runId)]),
						)
					}
				}),
			),
		)
	})

	const failedAttemptSpendUsd: SecurityAuditOrgStore["failedAttemptSpendUsd"] = Effect.fn(
		"SecurityAuditStore.failedAttemptSpendUsd",
	)(function* (rawRunId) {
		const runId = yield* decodeRunId(rawRunId)
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(SecurityAuditOrgReservations)
					.select(($) => ({ agentId: $.agentId, costUsd: $.costUsd }))
					.where(($) => [$.orgId.eq(orgId), $.runId.eq(runId)]),
			),
		)
		return Arr.reduce(rows, 0, (total, row) =>
			isFailedAttemptReservation(row.agentId) && row.costUsd !== null
				? Num.sum(total, row.costUsd)
				: total,
		)
	})

	const orgSpendUsd: SecurityAuditOrgStore["orgSpendUsd"] = Effect.fn("SecurityAuditStore.orgSpendUsd")(
		function* (since) {
			return yield* dbExecute((db) => sumSpend(db, orgId, since))
		},
	)

	return {
		reserveOrgInvocation,
		recordAgentCost,
		recordFailedAttemptCost,
		failedAttemptSpendUsd,
		orgSpendUsd,
	}
}
