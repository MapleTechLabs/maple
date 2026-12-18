/**
 * Effect Cluster Workflows and Entities hosted on `apps/alerting`:
 *   - `FixVerificationWorkflow`: bounded post-merge error fix verification lifecycle
 *   - `CustomDomainEntity`: per-domain Cloudflare for SaaS onboarding + serialized "Check now"
 *   - `AlertFlowRunEntity`: per-run exact wake driver for `PgWorkflowEngine` alert flow runs
 *   - `AlertDeliveryDestinationEntity`: per-destination serialized alert delivery drain & retry
 *   - `AlertMemberDeliveryEntity`: per-org escalation member paging drain & retry
 *   - `IssueEscalationEntity`: per-escalation outbox drain & retry
 *   - `SmartAlertsDeliveryEntity`: per-org Smart Alerts shadow notification drain & retry
 */
import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import {
	AlertDeliveryEvents,
	AlertFlowRuns,
	AlertMemberNotifications,
	ErrorIssueVerifications,
	IssueEscalations,
	SmartAlertsShadowDecisions,
	StatusPageCustomDomains,
} from "@maple/db/tables"
import type { AlertingClusterTrigger } from "@maple/backend/platform/cluster-wake"
import { Array as Arr, Clock, DateTime, Effect, Layer, Number as Num, PrimaryKey, Schema } from "effect"
import { ClusterSchema, DeliverAt, Entity } from "effect/cluster"
import { Rpc } from "effect/rpc"
import { Activity, DurableClock, Workflow } from "effect/workflow"

const MIN_RESCHEDULE_MS = 10_000
const slotFor = (dueAtMs: number, windowMs: number): string =>
	String(Math.floor(Num.divideUnsafe(dueAtMs, Num.ReducerMax.combine(1_000, windowMs))))
const clampNextWake = (nowMs: number, candidateMs: number): number =>
	Num.ReducerMax.combine(Num.sum(nowMs, MIN_RESCHEDULE_MS), Math.floor(candidateMs))

// ── 1. Error Fix Verification Workflow ───────────────────────────────────────────────────────

export const FixVerificationWake = Schema.Struct({
	orgId: Schema.String,
	verificationId: Schema.String,
	attempt: Schema.Int,
	verifyAfter: Schema.Int,
})
export type FixVerificationWake = typeof FixVerificationWake.Type

export const FixVerificationWorkflow = Workflow.make("FixVerification", {
	payload: FixVerificationWake,
	idempotencyKey: ({ orgId, verificationId, attempt }) => `${orgId}:${verificationId}:${attempt}`,
})

const StepNext = Schema.NullOr(Schema.Int)

export const makeFixVerificationWorkflowLayer = (
	verifyOne: (orgId: string, verificationId: string) => Effect.Effect<{ readonly nextAtMs: number | null }>,
) =>
	FixVerificationWorkflow.toLayer((input) =>
		Effect.gen(function* () {
			let dueAt = input.verifyAfter
			let step = 0
			let done = false
			// Cap steps to guarantee bounded lifetime even on pathological rows.
			const MAX_STEPS = 48
			yield* Effect.whileLoop({
				while: () => !done && step < MAX_STEPS,
				body: () =>
					Effect.gen(function* () {
						const now = yield* Clock.currentTimeMillis
						if (dueAt > now) {
							yield* DurableClock.sleep({
								name: `wait-${step}-${dueAt}`,
								duration: Num.subtract(dueAt, now),
								inMemoryThreshold: 0,
							})
						}
						return yield* Activity.make({
							name: `verify-${step}-${dueAt}`,
							success: StepNext,
							execute: verifyOne(input.orgId, input.verificationId).pipe(
								Effect.map(({ nextAtMs }) => nextAtMs),
							),
						})
					}),
				step: (nextAtMs) => {
					step = Num.increment(step)
					if (nextAtMs === null) {
						done = true
					} else {
						dueAt = nextAtMs <= dueAt ? Num.sum(dueAt, 60_000) : nextAtMs
					}
				},
			})
		}),
	)

// ── 2. Status Page Custom Domain Entity ──────────────────────────────────────────────────────

export class CustomDomainCheckPayload extends Schema.Class<CustomDomainCheckPayload>(
	"CustomDomainCheckPayload",
)({
	orgId: Schema.String,
	pageId: Schema.String,
	hostname: Schema.String,
	revalidate: Schema.Boolean,
	dueAt: Schema.Int,
	slot: Schema.String,
}) {
	[PrimaryKey.symbol]() {
		return `check:${this.slot}`
	}
	[DeliverAt.symbol]() {
		return DateTime.makeUnsafe(this.dueAt)
	}
}

export class CustomDomainCheckNowPayload extends Schema.Class<CustomDomainCheckNowPayload>(
	"CustomDomainCheckNowPayload",
)({
	orgId: Schema.String,
	pageId: Schema.String,
	hostname: Schema.String,
	revalidate: Schema.Boolean,
	slot: Schema.String,
}) {
	[PrimaryKey.symbol]() {
		return `now:${this.slot}`
	}
}

export const CustomDomainEntity = Entity.make("StatusPageCustomDomain", [
	Rpc.make("Check", { payload: CustomDomainCheckPayload }).annotate(ClusterSchema.Persisted, true),
	Rpc.make("CheckNow", { payload: CustomDomainCheckNowPayload }).annotate(ClusterSchema.Persisted, true),
])

export const customDomainEntityId = (orgId: string, pageId: string, hostname: string) =>
	`${orgId}:${pageId}:${hostname}`

export const makeCustomDomainEntityLayer = (
	pollOne: (input: {
		readonly orgId: string
		readonly pageId: string
		readonly hostname: string
		readonly revalidate: boolean
	}) => Effect.Effect<{ readonly nextAtMs: number | null }>,
) =>
	CustomDomainEntity.toLayer(
		Effect.gen(function* () {
			const makeClient = yield* CustomDomainEntity.client
			const scheduleNext = (orgId: string, pageId: string, hostname: string, nextAtMs: number | null) =>
				Effect.gen(function* () {
					if (nextAtMs === null) return
					const now = yield* Clock.currentTimeMillis
					const dueAt = clampNextWake(now, nextAtMs)
					const client = makeClient(customDomainEntityId(orgId, pageId, hostname))
					yield* client
						.Check(
							new CustomDomainCheckPayload({
								orgId,
								pageId,
								hostname,
								revalidate: false,
								dueAt,
								slot: slotFor(dueAt, 30_000),
							}),
							{ discard: true },
						)
						.pipe(Effect.ignore)
				})
			return CustomDomainEntity.of({
				Check: ({ payload }) =>
					pollOne({
						orgId: payload.orgId,
						pageId: payload.pageId,
						hostname: payload.hostname,
						revalidate: payload.revalidate,
					}).pipe(
						Effect.flatMap(({ nextAtMs }) =>
							scheduleNext(payload.orgId, payload.pageId, payload.hostname, nextAtMs),
						),
					),
				CheckNow: ({ payload }) =>
					pollOne({
						orgId: payload.orgId,
						pageId: payload.pageId,
						hostname: payload.hostname,
						revalidate: payload.revalidate,
					}).pipe(
						Effect.flatMap(({ nextAtMs }) =>
							scheduleNext(payload.orgId, payload.pageId, payload.hostname, nextAtMs),
						),
					),
			})
		}),
		{ concurrency: 1, disableFatalDefects: true },
	)

// ── 3. Alert Flow Run Wake Entity (drives PgWorkflowEngine) ──────────────────────────────────

export class AlertFlowWakePayload extends Schema.Class<AlertFlowWakePayload>("AlertFlowWakePayload")({
	orgId: Schema.String,
	runId: Schema.String,
	wakeAt: Schema.Int,
	slot: Schema.String,
}) {
	[PrimaryKey.symbol]() {
		return `wake:${this.slot}`
	}
	[DeliverAt.symbol]() {
		return DateTime.makeUnsafe(this.wakeAt)
	}
}

export class AlertFlowWakeNowPayload extends Schema.Class<AlertFlowWakeNowPayload>("AlertFlowWakeNowPayload")(
	{
		orgId: Schema.String,
		runId: Schema.String,
		slot: Schema.String,
	},
) {
	[PrimaryKey.symbol]() {
		return `now:${this.slot}`
	}
}

export const AlertFlowRunEntity = Entity.make("AlertFlowRun", [
	Rpc.make("Wake", { payload: AlertFlowWakePayload }).annotate(ClusterSchema.Persisted, true),
	Rpc.make("WakeNow", { payload: AlertFlowWakeNowPayload }).annotate(ClusterSchema.Persisted, true),
])

export const alertFlowRunEntityId = (orgId: string, runId: string) => `${orgId}:${runId}`

export const makeAlertFlowRunEntityLayer = (
	advanceById: (orgId: string, runId: string) => Effect.Effect<{ readonly nextWakeAt: number | null }>,
) =>
	AlertFlowRunEntity.toLayer(
		Effect.gen(function* () {
			const makeClient = yield* AlertFlowRunEntity.client
			const scheduleNext = (orgId: string, runId: string, nextWakeAt: number | null) =>
				Effect.gen(function* () {
					if (nextWakeAt === null) return
					const now = yield* Clock.currentTimeMillis
					const wakeAt = clampNextWake(now, nextWakeAt)
					const client = makeClient(alertFlowRunEntityId(orgId, runId))
					yield* client
						.Wake(
							new AlertFlowWakePayload({
								orgId,
								runId,
								wakeAt,
								slot: slotFor(wakeAt, 5_000),
							}),
							{ discard: true },
						)
						.pipe(Effect.ignore)
				})
			return AlertFlowRunEntity.of({
				Wake: ({ payload }) =>
					advanceById(payload.orgId, payload.runId).pipe(
						Effect.flatMap(({ nextWakeAt }) =>
							scheduleNext(payload.orgId, payload.runId, nextWakeAt),
						),
					),
				WakeNow: ({ payload }) =>
					advanceById(payload.orgId, payload.runId).pipe(
						Effect.flatMap(({ nextWakeAt }) =>
							scheduleNext(payload.orgId, payload.runId, nextWakeAt),
						),
					),
			})
		}),
		{ concurrency: 1, disableFatalDefects: true },
	)

// ── 4. Alert Delivery Destination Entity ─────────────────────────────────────────────────────

export class AlertDeliveryDrainPayload extends Schema.Class<AlertDeliveryDrainPayload>(
	"AlertDeliveryDrainPayload",
)({
	orgId: Schema.String,
	destinationId: Schema.String,
	dueAt: Schema.Int,
	slot: Schema.String,
}) {
	[PrimaryKey.symbol]() {
		return `drain:${this.slot}`
	}
	[DeliverAt.symbol]() {
		return DateTime.makeUnsafe(this.dueAt)
	}
}

export const AlertDeliveryDestinationEntity = Entity.make("AlertDeliveryDestination", [
	Rpc.make("Drain", { payload: AlertDeliveryDrainPayload }).annotate(ClusterSchema.Persisted, true),
])

export const alertDeliveryDestinationEntityId = (orgId: string, destinationId: string) =>
	`${orgId}:${destinationId}`

export const makeAlertDeliveryDestinationEntityLayer = (
	drainDestination: (
		orgId: string,
		destinationId: string,
	) => Effect.Effect<{ readonly nextAtMs: number | null }>,
) =>
	AlertDeliveryDestinationEntity.toLayer(
		Effect.gen(function* () {
			const makeClient = yield* AlertDeliveryDestinationEntity.client
			return AlertDeliveryDestinationEntity.of({
				Drain: ({ payload }) =>
					drainDestination(payload.orgId, payload.destinationId).pipe(
						Effect.flatMap(({ nextAtMs }) => {
							if (nextAtMs === null) return Effect.void
							return Clock.currentTimeMillis.pipe(
								Effect.flatMap((now) => {
									const dueAt = clampNextWake(now, nextAtMs)
									const client = makeClient(
										alertDeliveryDestinationEntityId(
											payload.orgId,
											payload.destinationId,
										),
									)
									return client
										.Drain(
											new AlertDeliveryDrainPayload({
												orgId: payload.orgId,
												destinationId: payload.destinationId,
												dueAt,
												slot: slotFor(dueAt, 5_000),
											}),
											{ discard: true },
										)
										.pipe(Effect.ignore)
								}),
							)
						}),
					),
			})
		}),
		{ concurrency: 1, disableFatalDefects: true },
	)

// ── 5. Alert Member Notification Delivery Entity ─────────────────────────────────────────────

export class AlertMemberDrainPayload extends Schema.Class<AlertMemberDrainPayload>("AlertMemberDrainPayload")(
	{
		orgId: Schema.String,
		dueAt: Schema.Int,
		slot: Schema.String,
	},
) {
	[PrimaryKey.symbol]() {
		return `drain:${this.slot}`
	}
	[DeliverAt.symbol]() {
		return DateTime.makeUnsafe(this.dueAt)
	}
}

export const AlertMemberDeliveryEntity = Entity.make("AlertMemberDelivery", [
	Rpc.make("Drain", { payload: AlertMemberDrainPayload }).annotate(ClusterSchema.Persisted, true),
])

export const makeAlertMemberDeliveryEntityLayer = (
	drainOrg: (orgId: string) => Effect.Effect<{ readonly nextAtMs: number | null }>,
) =>
	AlertMemberDeliveryEntity.toLayer(
		Effect.gen(function* () {
			const makeClient = yield* AlertMemberDeliveryEntity.client
			return AlertMemberDeliveryEntity.of({
				Drain: ({ payload }) =>
					drainOrg(payload.orgId).pipe(
						Effect.flatMap(({ nextAtMs }) => {
							if (nextAtMs === null) return Effect.void
							return Clock.currentTimeMillis.pipe(
								Effect.flatMap((now) => {
									const dueAt = clampNextWake(now, nextAtMs)
									return makeClient(payload.orgId)
										.Drain(
											new AlertMemberDrainPayload({
												orgId: payload.orgId,
												dueAt,
												slot: slotFor(dueAt, 5_000),
											}),
											{ discard: true },
										)
										.pipe(Effect.ignore)
								}),
							)
						}),
					),
			})
		}),
		{ concurrency: 1, disableFatalDefects: true },
	)

// ── 6. Issue Escalation Outbox Entity ────────────────────────────────────────────────────────

export class IssueEscalationProcessPayload extends Schema.Class<IssueEscalationProcessPayload>(
	"IssueEscalationProcessPayload",
)({
	orgId: Schema.String,
	escalationId: Schema.String,
	dueAt: Schema.Int,
	slot: Schema.String,
}) {
	[PrimaryKey.symbol]() {
		return `process:${this.slot}`
	}
	[DeliverAt.symbol]() {
		return DateTime.makeUnsafe(this.dueAt)
	}
}

export const IssueEscalationEntity = Entity.make("IssueEscalation", [
	Rpc.make("Process", { payload: IssueEscalationProcessPayload }).annotate(ClusterSchema.Persisted, true),
])

export const issueEscalationEntityId = (orgId: string, escalationId: string) => `${orgId}:${escalationId}`

export const makeIssueEscalationEntityLayer = (
	processById: (orgId: string, escalationId: string) => Effect.Effect<{ readonly nextAtMs: number | null }>,
) =>
	IssueEscalationEntity.toLayer(
		Effect.gen(function* () {
			const makeClient = yield* IssueEscalationEntity.client
			return IssueEscalationEntity.of({
				Process: ({ payload }) =>
					processById(payload.orgId, payload.escalationId).pipe(
						Effect.flatMap(({ nextAtMs }) => {
							if (nextAtMs === null) return Effect.void
							return Clock.currentTimeMillis.pipe(
								Effect.flatMap((now) => {
									const dueAt = clampNextWake(now, nextAtMs)
									const client = makeClient(
										issueEscalationEntityId(payload.orgId, payload.escalationId),
									)
									return client
										.Process(
											new IssueEscalationProcessPayload({
												orgId: payload.orgId,
												escalationId: payload.escalationId,
												dueAt,
												slot: slotFor(dueAt, 10_000),
											}),
											{ discard: true },
										)
										.pipe(Effect.ignore)
								}),
							)
						}),
					),
			})
		}),
		{ concurrency: 1, disableFatalDefects: true },
	)

// ── 7. Smart Alerts Notification Entity ──────────────────────────────────────────────────────

export class SmartAlertsNotifyPayload extends Schema.Class<SmartAlertsNotifyPayload>(
	"SmartAlertsNotifyPayload",
)({
	orgId: Schema.String,
	dueAt: Schema.Int,
	slot: Schema.String,
}) {
	[PrimaryKey.symbol]() {
		return `notify:${this.slot}`
	}
	[DeliverAt.symbol]() {
		return DateTime.makeUnsafe(this.dueAt)
	}
}

export const SmartAlertsDeliveryEntity = Entity.make("SmartAlertsDelivery", [
	Rpc.make("Notify", { payload: SmartAlertsNotifyPayload }).annotate(ClusterSchema.Persisted, true),
])

export const makeSmartAlertsDeliveryEntityLayer = (
	notifyOrg: (orgId: string) => Effect.Effect<{ readonly nextAtMs: number | null }>,
) =>
	SmartAlertsDeliveryEntity.toLayer(
		Effect.gen(function* () {
			const makeClient = yield* SmartAlertsDeliveryEntity.client
			return SmartAlertsDeliveryEntity.of({
				Notify: ({ payload }) =>
					notifyOrg(payload.orgId).pipe(
						Effect.flatMap(({ nextAtMs }) => {
							if (nextAtMs === null) return Effect.void
							return Clock.currentTimeMillis.pipe(
								Effect.flatMap((now) => {
									const dueAt = clampNextWake(now, nextAtMs)
									return makeClient(payload.orgId)
										.Notify(
											new SmartAlertsNotifyPayload({
												orgId: payload.orgId,
												dueAt,
												slot: slotFor(dueAt, 15_000),
											}),
											{ discard: true },
										)
										.pipe(Effect.ignore)
								}),
							)
						}),
					),
			})
		}),
		{ concurrency: 1, disableFatalDefects: true },
	)

export const ALERTING_CLUSTER_ENTITIES = [
	CustomDomainEntity,
	AlertFlowRunEntity,
	AlertDeliveryDestinationEntity,
	AlertMemberDeliveryEntity,
	IssueEscalationEntity,
	SmartAlertsDeliveryEntity,
] as const

export const makeAlertingClusterLayers = (handlers: {
	readonly fixVerification: (
		orgId: string,
		verificationId: string,
	) => Effect.Effect<{ readonly nextAtMs: number | null }>
	readonly customDomain: (input: {
		readonly orgId: string
		readonly pageId: string
		readonly hostname: string
		readonly revalidate: boolean
	}) => Effect.Effect<{ readonly nextAtMs: number | null }>
	readonly alertFlowRun: (
		orgId: string,
		runId: string,
	) => Effect.Effect<{ readonly nextWakeAt: number | null }>
	readonly alertDelivery: (
		orgId: string,
		destinationId: string,
	) => Effect.Effect<{ readonly nextAtMs: number | null }>
	readonly alertMemberDelivery: (orgId: string) => Effect.Effect<{ readonly nextAtMs: number | null }>
	readonly issueEscalation: (
		orgId: string,
		escalationId: string,
	) => Effect.Effect<{ readonly nextAtMs: number | null }>
	readonly smartAlerts: (orgId: string) => Effect.Effect<{ readonly nextAtMs: number | null }>
}) =>
	Layer.mergeAll(
		makeFixVerificationWorkflowLayer(handlers.fixVerification),
		makeCustomDomainEntityLayer(handlers.customDomain),
		makeAlertFlowRunEntityLayer(handlers.alertFlowRun),
		makeAlertDeliveryDestinationEntityLayer(handlers.alertDelivery),
		makeAlertMemberDeliveryEntityLayer(handlers.alertMemberDelivery),
		makeIssueEscalationEntityLayer(handlers.issueEscalation),
		makeSmartAlertsDeliveryEntityLayer(handlers.smartAlerts),
	)

/** Dispatches an `AlertingClusterTrigger` directly to local `Sharding` / `WorkflowEngine`. */
export const dispatchAlertingClusterTrigger = (trigger: AlertingClusterTrigger) =>
	Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis
		switch (trigger._tag) {
			case "FixVerification": {
				yield* FixVerificationWorkflow.execute(
					{
						orgId: trigger.orgId,
						verificationId: trigger.verificationId,
						attempt: trigger.attempt,
						verifyAfter: trigger.verifyAfter,
					},
					{ discard: true },
				).pipe(Effect.ignore)
				return
			}
			case "CustomDomain": {
				const makeClient = yield* CustomDomainEntity.client
				const client = makeClient(
					customDomainEntityId(trigger.orgId, trigger.pageId, trigger.hostname),
				)
				if (trigger.immediate === true) {
					yield* client
						.CheckNow(
							new CustomDomainCheckNowPayload({
								orgId: trigger.orgId,
								pageId: trigger.pageId,
								hostname: trigger.hostname,
								revalidate: trigger.revalidate === true,
								slot: slotFor(now, 10_000),
							}),
							{ discard: true },
						)
						.pipe(Effect.ignore)
				} else {
					const dueAt = trigger.dueAt ?? now
					yield* client
						.Check(
							new CustomDomainCheckPayload({
								orgId: trigger.orgId,
								pageId: trigger.pageId,
								hostname: trigger.hostname,
								revalidate: trigger.revalidate === true,
								dueAt,
								slot: slotFor(dueAt, 30_000),
							}),
							{ discard: true },
						)
						.pipe(Effect.ignore)
				}
				return
			}
			case "AlertFlowRun": {
				const makeClient = yield* AlertFlowRunEntity.client
				const client = makeClient(alertFlowRunEntityId(trigger.orgId, trigger.runId))
				if (trigger.immediate === true) {
					yield* client
						.WakeNow(
							new AlertFlowWakeNowPayload({
								orgId: trigger.orgId,
								runId: trigger.runId,
								slot: slotFor(now, 2_000),
							}),
							{ discard: true },
						)
						.pipe(Effect.ignore)
				} else {
					const wakeAt = trigger.wakeAt ?? now
					yield* client
						.Wake(
							new AlertFlowWakePayload({
								orgId: trigger.orgId,
								runId: trigger.runId,
								wakeAt,
								slot: slotFor(wakeAt, 5_000),
							}),
							{ discard: true },
						)
						.pipe(Effect.ignore)
				}
				return
			}
			case "AlertDeliveryDestination": {
				const makeClient = yield* AlertDeliveryDestinationEntity.client
				const dueAt = trigger.dueAt ?? now
				yield* makeClient(alertDeliveryDestinationEntityId(trigger.orgId, trigger.destinationId))
					.Drain(
						new AlertDeliveryDrainPayload({
							orgId: trigger.orgId,
							destinationId: trigger.destinationId,
							dueAt,
							slot: slotFor(dueAt, 5_000),
						}),
						{ discard: true },
					)
					.pipe(Effect.ignore)
				return
			}
			case "AlertMemberNotifications": {
				const makeClient = yield* AlertMemberDeliveryEntity.client
				const dueAt = trigger.dueAt ?? now
				yield* makeClient(trigger.orgId)
					.Drain(
						new AlertMemberDrainPayload({
							orgId: trigger.orgId,
							dueAt,
							slot: slotFor(dueAt, 5_000),
						}),
						{ discard: true },
					)
					.pipe(Effect.ignore)
				return
			}
			case "IssueEscalation": {
				const makeClient = yield* IssueEscalationEntity.client
				const dueAt = trigger.dueAt ?? now
				yield* makeClient(issueEscalationEntityId(trigger.orgId, trigger.escalationId))
					.Process(
						new IssueEscalationProcessPayload({
							orgId: trigger.orgId,
							escalationId: trigger.escalationId,
							dueAt,
							slot: slotFor(dueAt, 10_000),
						}),
						{ discard: true },
					)
					.pipe(Effect.ignore)
				return
			}
			case "SmartAlertsNotify": {
				const makeClient = yield* SmartAlertsDeliveryEntity.client
				const dueAt = trigger.dueAt ?? now
				yield* makeClient(trigger.orgId)
					.Notify(
						new SmartAlertsNotifyPayload({
							orgId: trigger.orgId,
							dueAt,
							slot: slotFor(dueAt, 15_000),
						}),
						{ discard: true },
					)
					.pipe(Effect.ignore)
				return
			}
		}
	})

/**
 * Discovers active/pending Alerting rows in Postgres so the hourly `cluster_reconcile` tick can
 * idempotently seed any pre-existing or orphaned items onto Effect Cluster.
 */
export const listAlertingSeedTriggers = (db: MapleDb, nowMs: number) =>
	Effect.gen(function* () {
		const [verifications, domains, flowRuns, deliveries, members, escalations, smartAlerts] =
			yield* Effect.all([
				db.run(
					PG.from(ErrorIssueVerifications)
						.select("id", "orgId", "attempt", "verifyAfter")
						.where(($) => [$.status.in_("waiting", "running")])
						.limit(200),
				),
				db.run(PG.from(StatusPageCustomDomains).select("orgId", "pageId", "hostname").limit(500)),
				db.run(
					PG.from(AlertFlowRuns)
						.select("id", "orgId", "nextWakeAt")
						.where(($) => [$.status.in_("running", "incident_open"), $.nextWakeAt.isNotNull()])
						.limit(200),
				),
				db.run(
					PG.from(AlertDeliveryEvents)
						.select("orgId", "destinationId", "scheduledAt")
						.where(($) => [$.status.in_("pending", "retrying")])
						.limit(200),
				),
				db.run(
					PG.from(AlertMemberNotifications)
						.select("orgId", "scheduledAt")
						.where(($) => [$.status.eq("queued")])
						.limit(200),
				),
				db.run(
					PG.from(IssueEscalations)
						.select("id", "orgId")
						.where(($) => [$.status.eq("queued")])
						.limit(200),
				),
				db.run(
					PG.from(SmartAlertsShadowDecisions)
						.select("orgId")
						.where(($) => [
							$.decision.in_("page", "update", "warn"),
							$.notifiedAt.isNull(),
							$.minute.gte(Num.subtract(nowMs, Num.multiply(15, 60_000))),
						])
						.limit(100),
				),
			])

		const triggers: Array<AlertingClusterTrigger> = []
		for (const row of verifications) {
			triggers.push({
				_tag: "FixVerification",
				orgId: row.orgId,
				verificationId: row.id,
				attempt: row.attempt,
				verifyAfter: row.verifyAfter,
			})
		}
		for (const row of domains) {
			triggers.push({
				_tag: "CustomDomain",
				orgId: row.orgId,
				pageId: row.pageId,
				hostname: row.hostname,
				dueAt: nowMs,
			})
		}
		for (const row of flowRuns) {
			triggers.push({
				_tag: "AlertFlowRun",
				orgId: row.orgId,
				runId: row.id,
				wakeAt: row.nextWakeAt ?? nowMs,
			})
		}
		const seenDestinations = new Set<string>()
		for (const row of deliveries) {
			const key = `${row.orgId}:${row.destinationId}`
			if (seenDestinations.has(key)) continue
			seenDestinations.add(key)
			triggers.push({
				_tag: "AlertDeliveryDestination",
				orgId: row.orgId,
				destinationId: row.destinationId,
				dueAt: Num.ReducerMax.combine(nowMs, row.scheduledAt),
			})
		}
		const seenMemberOrgs = new Set<string>()
		for (const row of members) {
			if (seenMemberOrgs.has(row.orgId)) continue
			seenMemberOrgs.add(row.orgId)
			triggers.push({
				_tag: "AlertMemberNotifications",
				orgId: row.orgId,
				dueAt: Num.ReducerMax.combine(nowMs, row.scheduledAt),
			})
		}
		for (const row of escalations) {
			triggers.push({
				_tag: "IssueEscalation",
				orgId: row.orgId,
				escalationId: row.id,
				dueAt: nowMs,
			})
		}
		const seenSmartOrgs = new Set<string>()
		for (const row of smartAlerts) {
			if (seenSmartOrgs.has(row.orgId)) continue
			seenSmartOrgs.add(row.orgId)
			triggers.push({
				_tag: "SmartAlertsNotify",
				orgId: row.orgId,
				dueAt: nowMs,
			})
		}
		return Arr.fromIterable(triggers)
	})
