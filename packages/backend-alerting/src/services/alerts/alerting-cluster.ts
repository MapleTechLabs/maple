/**
 * Effect Cluster Entities hosted on `apps/alerting`:
 *   - `FixVerification`: post-merge error fix verification lifecycle (no step cap)
 *   - `StatusPageCustomDomain`: per-domain Cloudflare for SaaS onboarding + serialized "Check now"
 *   - `AlertFlowRun`: per-run exact wake driver for `PgWorkflowEngine` alert flow runs
 *   - `AlertDeliveryDestination`: per-destination serialized alert delivery drain & retry
 *   - `AlertMemberDelivery`: per-org escalation member paging drain & retry
 *   - `IssueEscalation`: per-escalation outbox drain & retry
 *   - `SmartAlertsDelivery`: per-org Smart Alerts shadow notification drain & retry
 */
import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import {
	AlertDeliveryEvents,
	AlertFlowRuns,
	AlertMemberNotifications,
	ErrorIssueVerifications,
	Investigations,
	IssueEscalations,
	SmartAlertsShadowDecisions,
	StatusPageCustomDomains,
} from "@maple/db/tables"
import {
	AlertDestinationId,
	AlertFlowRunId,
	AlertRuleId,
	ErrorIssueVerificationId,
	IssueEscalationId,
	OrgId,
	StatusPageId,
} from "@maple/primitives"
import { makeScheduledEntity } from "@maple/backend-platform/cluster-entity"
import type { AlertingClusterTrigger } from "@maple/backend-platform/cluster-wake"
import { ESCALATION_CLAIM_LEASE_MS } from "./EscalationService"
import { PG_WORKFLOW_LEASE_MS } from "./pg-workflow-engine"
import { Array as Arr, Clock, Effect, Layer, Number as Num, Schema } from "effect"

const fixVerification = makeScheduledEntity(
	"FixVerification",
	Schema.Struct({ orgId: OrgId, verificationId: ErrorIssueVerificationId }),
	{ minRescheduleMs: 10_000, defaultWindowMs: 30_000 },
)
const customDomain = makeScheduledEntity(
	"StatusPageCustomDomain",
	Schema.Struct({
		orgId: OrgId,
		pageId: StatusPageId,
		hostname: Schema.String,
		revalidate: Schema.Boolean,
	}),
	{
		minRescheduleMs: 10_000,
		defaultWindowMs: 30_000,
		immediateWindowMs: 10_000,
		followUpData: (data) => ({ ...data, revalidate: false }),
	},
)
const alertFlowRun = makeScheduledEntity(
	"AlertFlowRun",
	Schema.Struct({ orgId: OrgId, runId: AlertFlowRunId }),
	{ minRescheduleMs: 10_000, defaultWindowMs: 5_000, immediateWindowMs: 2_000 },
)
const alertDelivery = makeScheduledEntity(
	"AlertDeliveryDestination",
	// `ruleId` narrows one drain to that rule's rows; every follow-up covers the whole destination.
	Schema.Struct({
		orgId: OrgId,
		destinationId: AlertDestinationId,
		ruleId: Schema.optional(AlertRuleId),
	}),
	{
		minRescheduleMs: 10_000,
		defaultWindowMs: 5_000,
		followUpData: ({ orgId, destinationId }) => ({ orgId, destinationId }),
	},
)
const alertMember = makeScheduledEntity("AlertMemberDelivery", Schema.Struct({ orgId: OrgId }), {
	minRescheduleMs: 10_000,
	defaultWindowMs: 5_000,
})
const issueEscalation = makeScheduledEntity(
	"IssueEscalation",
	Schema.Struct({ orgId: OrgId, escalationId: IssueEscalationId }),
	{ minRescheduleMs: 10_000, defaultWindowMs: 10_000 },
)
const smartAlerts = makeScheduledEntity("SmartAlertsDelivery", Schema.Struct({ orgId: OrgId }), {
	minRescheduleMs: 10_000,
	defaultWindowMs: 15_000,
})

export const ALERTING_CLUSTER_ENTITIES = [
	fixVerification.entity,
	customDomain.entity,
	alertFlowRun.entity,
	alertDelivery.entity,
	alertMember.entity,
	issueEscalation.entity,
	smartAlerts.entity,
] as const

export const makeAlertingClusterLayers = (handlers: {
	readonly fixVerification: (
		orgId: OrgId,
		verificationId: ErrorIssueVerificationId,
	) => Effect.Effect<{ readonly nextAtMs: number | null }>
	readonly customDomain: (input: {
		readonly orgId: OrgId
		readonly pageId: StatusPageId
		readonly hostname: string
		readonly revalidate: boolean
	}) => Effect.Effect<{ readonly nextAtMs: number | null }>
	readonly alertFlowRun: (
		orgId: OrgId,
		runId: AlertFlowRunId,
		options?: { readonly force?: boolean },
	) => Effect.Effect<{ readonly nextWakeAt: number | null }>
	readonly alertDelivery: (
		orgId: OrgId,
		destinationId: AlertDestinationId,
		ruleId?: AlertRuleId,
	) => Effect.Effect<{ readonly nextAtMs: number | null }>
	readonly alertMemberDelivery: (orgId: OrgId) => Effect.Effect<{ readonly nextAtMs: number | null }>
	readonly issueEscalation: (
		orgId: OrgId,
		escalationId: IssueEscalationId,
	) => Effect.Effect<{ readonly nextAtMs: number | null }>
	readonly smartAlerts: (orgId: OrgId) => Effect.Effect<{ readonly nextAtMs: number | null }>
}) =>
	Layer.mergeAll(
		fixVerification.toLayer(({ orgId, verificationId }) =>
			handlers.fixVerification(orgId, verificationId),
		),
		customDomain.toLayer((input) => handlers.customDomain(input)),
		alertFlowRun.toLayer(({ orgId, runId }, mode) =>
			handlers
				.alertFlowRun(orgId, runId, { force: mode === "immediate" })
				.pipe(Effect.map(({ nextWakeAt }) => ({ nextAtMs: nextWakeAt }))),
		),
		alertDelivery.toLayer(({ orgId, destinationId, ruleId }) =>
			handlers.alertDelivery(orgId, destinationId, ruleId),
		),
		alertMember.toLayer(({ orgId }) => handlers.alertMemberDelivery(orgId)),
		issueEscalation.toLayer(({ orgId, escalationId }) => handlers.issueEscalation(orgId, escalationId)),
		smartAlerts.toLayer(({ orgId }) => handlers.smartAlerts(orgId)),
	)

/** Dispatches an `AlertingClusterTrigger` directly to local `Sharding`, returning whether enqueue succeeded. */
export const dispatchAlertingClusterTrigger = (trigger: AlertingClusterTrigger) =>
	Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis
		switch (trigger._tag) {
			case "FixVerification":
				return yield* fixVerification.dispatch(
					`${trigger.orgId}:${trigger.verificationId}`,
					{ orgId: trigger.orgId, verificationId: trigger.verificationId },
					Num.ReducerMax.combine(now, trigger.verifyAfter),
				)
			case "CustomDomain": {
				const entityId = `${trigger.orgId}:${trigger.pageId}:${trigger.hostname}`
				const data = {
					orgId: trigger.orgId,
					pageId: trigger.pageId,
					hostname: trigger.hostname,
					revalidate: trigger.revalidate === true,
				}
				return trigger.immediate === true
					? yield* customDomain.dispatchNow(entityId, data)
					: yield* customDomain.dispatch(entityId, data, trigger.dueAt ?? now)
			}
			case "AlertFlowRun": {
				const entityId = `${trigger.orgId}:${trigger.runId}`
				const data = { orgId: trigger.orgId, runId: trigger.runId }
				return trigger.immediate === true
					? yield* alertFlowRun.dispatchNow(entityId, data)
					: yield* alertFlowRun.dispatch(entityId, data, trigger.wakeAt ?? now)
			}
			case "AlertDeliveryDestination": {
				const entityId = `${trigger.orgId}:${trigger.destinationId}`
				const data = { orgId: trigger.orgId, destinationId: trigger.destinationId }
				// A rule's wake gets a unique key: two rules, or a rule and the end of the tick, can
				// fall in one 5s slot, where the second wake would be dropped as already processed.
				return trigger.ruleId === undefined
					? yield* alertDelivery.dispatch(entityId, data, trigger.dueAt ?? now)
					: yield* alertDelivery.dispatchNow(entityId, { ...data, ruleId: trigger.ruleId })
			}
			case "AlertMemberNotifications":
				return yield* alertMember.dispatch(
					trigger.orgId,
					{ orgId: trigger.orgId },
					trigger.dueAt ?? now,
				)
			case "IssueEscalation":
				return yield* issueEscalation.dispatch(
					`${trigger.orgId}:${trigger.escalationId}`,
					{ orgId: trigger.orgId, escalationId: trigger.escalationId },
					trigger.dueAt ?? now,
				)
			case "SmartAlertsNotify":
				// Producer commits omit `dueAt` and get a unique immediate wake key so a notification
				// arriving right after a completed drain in the same 15s bucket is never deduplicated.
				return trigger.dueAt !== undefined
					? yield* smartAlerts.dispatch(trigger.orgId, { orgId: trigger.orgId }, trigger.dueAt)
					: yield* smartAlerts.dispatchNow(trigger.orgId, { orgId: trigger.orgId })
		}
	})

const SEED_PAGE_SIZE = 250
const SEED_MAX_ROWS = 5_000

const paginateSeed = <Row, E>(
	fetchPage: (offset: number, limit: number) => Effect.Effect<ReadonlyArray<Row>, E>,
): Effect.Effect<ReadonlyArray<Row>, E> => {
	const step = (offset: number, acc: ReadonlyArray<Row>): Effect.Effect<ReadonlyArray<Row>, E> =>
		acc.length >= SEED_MAX_ROWS
			? Effect.succeed(acc)
			: fetchPage(offset, SEED_PAGE_SIZE).pipe(
					Effect.flatMap((page) => {
						const next = [...acc, ...page]
						return page.length < SEED_PAGE_SIZE
							? Effect.succeed(next)
							: step(Num.sum(offset, page.length), next)
					}),
				)
	return step(0, [])
}

/**
 * Discovers active/pending Alerting rows in Postgres so the hourly `cluster_reconcile` tick can
 * idempotently seed any pre-existing or orphaned items onto Effect Cluster.
 */
export const listAlertingSeedTriggers = (db: MapleDb, nowMs: number) =>
	Effect.gen(function* () {
		const [verifications, domains, flowRuns, deliveries, members, escalations, smartAlerts] =
			yield* Effect.all([
				paginateSeed((offset, limit) =>
					db.run(
						PG.from(ErrorIssueVerifications)
							.select("id", "orgId", "attempt", "verifyAfter")
							.where(($) => [$.status.in_("waiting", "running")])
							.orderBy(($) => [
								[$.verifyAfter, "asc"],
								[$.id, "asc"],
							])
							.limit(limit)
							.offset(offset),
					),
				),
				paginateSeed((offset, limit) =>
					db.run(
						PG.from(StatusPageCustomDomains)
							.select("orgId", "pageId", "hostname")
							.orderBy(($) => [
								[PG.asBoolean($.lastCheckedAt.isNotNull()), "asc"],
								[$.lastCheckedAt, "asc"],
								[$.pageId, "asc"],
							])
							.limit(limit)
							.offset(offset),
					),
				),
				paginateSeed((offset, limit) =>
					db.run(
						PG.from(AlertFlowRuns)
							.select("id", "orgId", "nextWakeAt")
							.where(($) => [
								$.status.in_("running", "incident_open"),
								$.nextWakeAt.isNotNull(),
							])
							.orderBy(($) => [
								[$.nextWakeAt, "asc"],
								[$.id, "asc"],
							])
							.limit(limit)
							.offset(offset),
					),
				),
				db.run(
					PG.from(AlertDeliveryEvents)
						.select(($) => ({
							orgId: $.orgId,
							destinationId: $.destinationId,
							firstDue: PG.min($.scheduledAt),
						}))
						.where(($) => [
							PG.or(
								$.status.eq("queued"),
								PG.and(
									$.status.eq("processing"),
									$.claimExpiresAt.isNotNull(),
									$.claimExpiresAt.lte(nowMs),
								),
							),
						])
						.groupBy("orgId", "destinationId")
						.orderBy(($) => [[PG.min($.scheduledAt), "asc"]])
						.limit(200),
				),
				db.run(
					PG.from(AlertMemberNotifications)
						.select(($) => ({ orgId: $.orgId, firstDue: PG.min($.scheduledAt) }))
						.where(($) => [
							PG.or(
								$.status.eq("queued"),
								PG.and(
									$.status.eq("sending"),
									$.claimExpiresAt.isNotNull(),
									$.claimExpiresAt.lte(nowMs),
								),
							),
						])
						.groupBy("orgId")
						.orderBy(($) => [[PG.min($.scheduledAt), "asc"]])
						.limit(200),
				),
				db.run(
					PG.from(IssueEscalations)
						.select("id", "orgId")
						.where(($) => [$.status.eq("queued")])
						.orderBy(($) => [
							[$.createdAt, "asc"],
							[$.id, "asc"],
						])
						.limit(200),
				),
				db.run(
					PG.from(SmartAlertsShadowDecisions)
						.select(($) => ({ orgId: $.orgId }))
						.where(($) => [
							$.decision.in_("page", "update", "warn"),
							PG.or($.notifiedAt.isNull(), $.notifyClaimedAt.isNotNull()),
							$.minute.gte(Num.subtract(nowMs, Num.multiply(15, 60_000))),
						])
						.groupBy("orgId")
						.limit(100),
				),
			])

		return Arr.flatten([
			Arr.map(verifications, (row): AlertingClusterTrigger => ({
				_tag: "FixVerification",
				orgId: row.orgId,
				verificationId: row.id,
				attempt: row.attempt,
				verifyAfter: row.verifyAfter,
			})),
			Arr.map(domains, (row): AlertingClusterTrigger => ({
				_tag: "CustomDomain",
				orgId: row.orgId,
				pageId: row.pageId,
				hostname: row.hostname,
				dueAt: nowMs,
			})),
			Arr.map(flowRuns, (row): AlertingClusterTrigger => ({
				_tag: "AlertFlowRun",
				orgId: row.orgId,
				runId: row.id,
				// Clamp overdue flows to `nowMs` so reconcile generates a fresh PrimaryKey slot
				// instead of re-sending an already-processed historical `nextWakeAt` key.
				wakeAt: Num.ReducerMax.combine(nowMs, row.nextWakeAt ?? nowMs),
			})),
			Arr.map(deliveries, (row): AlertingClusterTrigger => ({
				_tag: "AlertDeliveryDestination",
				orgId: row.orgId,
				destinationId: row.destinationId,
				dueAt: Num.ReducerMax.combine(nowMs, row.firstDue ?? nowMs),
			})),
			Arr.map(members, (row): AlertingClusterTrigger => ({
				_tag: "AlertMemberNotifications",
				orgId: row.orgId,
				dueAt: Num.ReducerMax.combine(nowMs, row.firstDue ?? nowMs),
			})),
			Arr.map(escalations, (row): AlertingClusterTrigger => ({
				_tag: "IssueEscalation",
				orgId: row.orgId,
				escalationId: row.id,
				dueAt: nowMs,
			})),
			Arr.map(smartAlerts, (row): AlertingClusterTrigger => ({
				_tag: "SmartAlertsNotify",
				orgId: row.orgId,
				dueAt: nowMs,
			})),
		])
	})

const CUSTOM_DOMAIN_FRESH_INTERVAL_MS = 60_000
const CUSTOM_DOMAIN_PENDING_INTERVAL_MS = Num.multiply(10, 60_000)

/**
 * Lightweight 1-minute outbox scan for overdue alert flow runs, queued escalations (including
 * expired leases and rows written by `apps/ai` diagnoses), recent unnotified Smart Alerts
 * decisions, due fix verifications, and due non-terminal status-page custom domains so work
 * enqueued by `apps/ai` (which cannot bind `AlertingWorker`) or missed wakes recovers within a
 * minute instead of stalling until the hourly reconcile.
 */
export const listOverdueAiAlertingTriggers = (db: MapleDb, nowMs: number) =>
	Effect.gen(function* () {
		const flowLeaseCutoff = Num.subtract(nowMs, PG_WORKFLOW_LEASE_MS)
		const escalationLeaseCutoff = Num.subtract(nowMs, ESCALATION_CLAIM_LEASE_MS)
		const smartAlertsCutoff = Num.subtract(nowMs, Num.multiply(15, 60_000))
		const domainFreshDueCutoff = Num.subtract(nowMs, CUSTOM_DOMAIN_FRESH_INTERVAL_MS)
		const domainPendingDueCutoff = Num.subtract(nowMs, CUSTOM_DOMAIN_PENDING_INTERVAL_MS)
		const [flowRuns, escalations, smartAlerts, waitingVerifications, runningVerifications, domains] =
			yield* Effect.all([
				db.run(
					PG.from(AlertFlowRuns)
						.select("id", "orgId")
						.where(($) => [
							$.status.in_("running", "incident_open"),
							$.nextWakeAt.isNotNull(),
							$.nextWakeAt.lte(nowMs),
							PG.or($.claimedAt.isNull(), $.claimedAt.lt(flowLeaseCutoff)),
						])
						.orderBy(($) => [
							[$.nextWakeAt, "asc"],
							[$.id, "asc"],
						])
						.limit(50),
				),
				db.run(
					PG.from(IssueEscalations)
						.select("id", "orgId")
						.where(($) => [
							$.status.eq("queued"),
							PG.or($.claimedAt.isNull(), $.claimedAt.lt(escalationLeaseCutoff)),
						])
						.orderBy(($) => [
							[$.createdAt, "asc"],
							[$.id, "asc"],
						])
						.limit(50),
				),
				db.run(
					PG.from(SmartAlertsShadowDecisions)
						.select(($) => ({ orgId: $.orgId }))
						.where(($) => [
							$.decision.in_("page", "update", "warn"),
							PG.or($.notifiedAt.isNull(), $.notifyClaimedAt.isNotNull()),
							$.minute.gte(smartAlertsCutoff),
						])
						.groupBy("orgId")
						.limit(100),
				),
				db.run(
					PG.from(ErrorIssueVerifications)
						.select("id", "orgId", "attempt", "verifyAfter")
						.where(($) => [$.status.eq("waiting"), $.verifyAfter.lte(nowMs)])
						.orderBy(($) => [
							[$.verifyAfter, "asc"],
							[$.id, "asc"],
						])
						.limit(50),
				),
				db.run(
					PG.from(ErrorIssueVerifications)
						.select("id", "orgId", "attempt", "verifyAfter")
						.where(($) => [
							$.status.eq("running"),
							// Skip verifications whose investigation is still actively running so they
							// cannot crowd out settled or orphaned running rows behind `.limit(50)`.
							PG.or(
								$.investigationId.isNull(),
								PG.not(
									PG.exists(
										PG.from(Investigations)
											.select("id")
											.where((inv) => [
												inv.orgId.eq($.orgId),
												inv.id.eq($.investigationId),
												inv.status.eq("investigating"),
											]),
									),
								),
							),
						])
						.orderBy(($) => [
							[$.verifyAfter, "asc"],
							[$.id, "asc"],
						])
						.limit(50),
				),
				db.run(
					PG.from(StatusPageCustomDomains)
						.select("orgId", "pageId", "hostname")
						.where(($) => [
							$.status.in_("pending_dns", "pending_ssl"),
							PG.or(
								$.lastCheckedAt.isNull(),
								$.lastCheckedAt.lte(domainPendingDueCutoff),
								// Match `nextDomainCheckAt(domain, lastCheckedAt)` in SQL before `.limit(50)`:
								// freshness is evaluated at `lastCheckedAt`, not `nowMs`.
								PG.and(
									PG.sql.cond`${$.lastCheckedAt} - ${$.createdAt} < interval '60 minutes'`,
									$.lastCheckedAt.lte(domainFreshDueCutoff),
								),
							),
						])
						.orderBy(($) => [
							[PG.asBoolean($.lastCheckedAt.isNotNull()), "asc"],
							[$.lastCheckedAt, "asc"],
							[$.pageId, "asc"],
						])
						.limit(50),
				),
			])
		const toFixVerificationTrigger = (
			row: (typeof waitingVerifications)[number],
		): AlertingClusterTrigger => ({
			_tag: "FixVerification",
			orgId: row.orgId,
			verificationId: row.id,
			attempt: row.attempt,
			verifyAfter: row.verifyAfter,
		})
		return Arr.flatten([
			Arr.map(flowRuns, (row): AlertingClusterTrigger => ({
				_tag: "AlertFlowRun",
				orgId: row.orgId,
				runId: row.id,
				wakeAt: nowMs,
			})),
			Arr.map(escalations, (row): AlertingClusterTrigger => ({
				_tag: "IssueEscalation",
				orgId: row.orgId,
				escalationId: row.id,
				dueAt: nowMs,
			})),
			Arr.map(smartAlerts, (row): AlertingClusterTrigger => ({
				_tag: "SmartAlertsNotify",
				orgId: row.orgId,
				dueAt: nowMs,
			})),
			Arr.map(waitingVerifications, toFixVerificationTrigger),
			Arr.map(runningVerifications, toFixVerificationTrigger),
			Arr.map(domains, (row): AlertingClusterTrigger => ({
				_tag: "CustomDomain",
				orgId: row.orgId,
				pageId: row.pageId,
				hostname: row.hostname,
				dueAt: nowMs,
			})),
		])
	})
