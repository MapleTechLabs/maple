/**
 * Late-page reconciliation and staleness checks for alert delivery:
 * - `acknowledgeLatePage` / `resolveLatePage` / `lateResolveCandidates`
 * - `repairLatePages` (tick-head scan for unanswered late pages)
 * - `stalePages` and `resolveClosesNewerPage`
 */
import { type AlertPersistenceError, EscalationChainId } from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	AlertDeliveryEvents,
	type AlertDeliveryEventRow,
	AlertDeliverySends,
	AlertDestinations,
	AlertIncidents,
	type AlertIncidentRow,
} from "@maple/db/tables"
import * as AlertingMetrics from "@maple/backend-platform/observability/AlertingMetrics"
import type { makeDbExecute } from "@maple/backend-platform/db-execute"
import {
	acknowledgeDeliveryEventRow,
	lateResolveDeliveryEventRow,
} from "@maple/backend-notifications/alert-delivery-rows"
import type { AlertDestinationDeliveryApi } from "@maple/backend-notifications/AlertDestinationDelivery"
import {
	Array as Arr,
	Duration,
	Effect,
	Metric,
	Number as Num,
	Option,
	Predicate,
	Ref,
	Result,
	Schema,
} from "effect"
import { DELIVERY_LEASE_TTL_MS } from "./alert-delivery-leases"
import { selectRunsAbove } from "./alert-escalation-runs"
import {
	decodeAlertComparatorSync,
	decodeAlertIncidentIdSync,
	decodeAlertIncidentStatusSync,
	decodeAlertRuleIdSync,
	decodeAlertSeveritySync,
	decodeAlertSignalTypeSync,
	dispatchTierFields,
	isolate,
	parseDeliveryPayload,
	type StoredDeliveryPayloadType,
} from "./alert-service-shared"

const STALE_PAGE_MESSAGE = "Not sent: the incident resolved before this page went out"
const STALE_STEP_RESOLVED_MESSAGE = "Not sent: the incident resolved before this escalation step went out"
const STALE_STEP_ACKNOWLEDGED_MESSAGE =
	"Not sent: the incident was acknowledged before this escalation step went out"
const STALE_STEP_DEESCALATED_MESSAGE =
	"Not sent: the incident dropped to a lower severity before this escalation step went out"

const decodeStepPayload = Schema.decodeUnknownOption(
	Schema.Struct({
		// `runId` is absent on a step queued before it was recorded.
		escalation: Schema.Struct({ chainId: EscalationChainId, runId: Schema.optionalKey(Schema.String) }),
	}),
)

/** How far back the late-page repair looks, and how many it repairs per tick. */
const LATE_PAGE_REPAIR_WINDOW_MS = Duration.toMillis(Duration.days(1))
const LATE_PAGE_REPAIR_LIMIT = 50

/** What a late all-clear or pager ack needs from the page it answers. */
export type LatePage = Pick<
	AlertDeliveryEventRow,
	"orgId" | "incidentId" | "destinationId" | "eventType" | "payloadJson"
>

type DeliveryDbExecute = ReturnType<typeof makeDbExecute<AlertPersistenceError>>

export const makeLatePageOps = (options: {
	readonly dbExecute: DeliveryDbExecute
	readonly now: Effect.Effect<number>
	readonly makeUuid: () => string
	readonly destinationDelivery: AlertDestinationDeliveryApi
}) => {
	const { dbExecute, now, makeUuid, destinationDelivery } = options
	const { buildPayload, composeLinkUrl } = destinationDelivery

	/**
	 * A page that reached the pager after someone acknowledged the incident (its first attempts
	 * failed). An acknowledge sent before it landed did not cover it, so one is queued now.
	 */
	const acknowledgeLatePage = Effect.fn("AlertsService.acknowledgeLatePage")(function* (
		row: LatePage,
		nowMs: number,
	) {
		const incidentId = row.incidentId
		if (incidentId === null) return false
		const queued = yield* dbExecute((db) =>
			db.transaction(
				Effect.gen(function* () {
					const acknowledged = yield* db.run(
						PG.from(AlertIncidents)
							.select()
							.where(($) => [
								$.orgId.eq(row.orgId),
								$.id.eq(incidentId),
								$.status.eq("open"),
								$.acknowledgedAt.isNotNull(),
							])
							.limit(1),
					)
					const incident = Arr.head(acknowledged)
					if (Option.isNone(incident)) return false
					yield* db.run(
						PG.insertInto(AlertDeliveryEvents)
							.values(
								acknowledgeDeliveryEventRow(
									incident.value,
									row.destinationId,
									nowMs,
									makeUuid(),
								),
							)
							.onConflictDoNothing(),
					)
					return true
				}),
			),
		)
		yield* Effect.annotateCurrentSpan("maple.alert.pagerduty_late_ack_queued", queued)
		return queued
	})

	/** The canonical resolve payload for `incident`, with the rule fields its page was sent with. */
	const buildLateResolvePayload = (
		incident: AlertIncidentRow,
		page: StoredDeliveryPayloadType,
		nowMs: number,
	) =>
		buildPayload(
			{
				eventType: "resolve",
				incidentId: decodeAlertIncidentIdSync(incident.id),
				incidentStatus: decodeAlertIncidentStatusSync(incident.status),
				dedupeKey: incident.dedupeKey,
				ruleId: decodeAlertRuleIdSync(incident.ruleId),
				ruleName: incident.ruleName,
				groupKey: incident.groupKey,
				groupLabel: incident.groupLabel ?? page.rule?.groupLabel ?? null,
				signalType: decodeAlertSignalTypeSync(incident.signalType),
				severity: decodeAlertSeveritySync(incident.severity),
				...dispatchTierFields(
					page.rule?.severities,
					page.peakSeverity ?? null,
					incident.peakSeverity,
					Option.none(),
				),
				comparator: decodeAlertComparatorSync(incident.comparator),
				threshold: incident.threshold,
				thresholdUpper: incident.thresholdUpper,
				windowMinutes: page.rule?.windowMinutes ?? 5,
				value: incident.lastObservedValue,
				sampleCount: incident.lastSampleCount,
				template: page.template ?? null,
				linkUrl: page.linkUrl ?? composeLinkUrl(null, incident.id),
				sentAtMs: nowMs,
			},
			incident.orgId,
		)

	/**
	 * A page that landed after its incident resolved (it passed the stale check, then the resolve
	 * won the race). The all-clear, if any, did not cover it, so one is queued for its destination
	 * unless a resolve sent or claimed after the page landed, or still waiting, already will.
	 */
	const resolveLatePage = Effect.fn("AlertsService.resolveLatePage")(function* (
		row: LatePage,
		landedAt: number,
	) {
		const incidentId = row.incidentId
		if (incidentId === null || (row.eventType !== "trigger" && row.eventType !== "renotify")) return false
		const page = yield* parseDeliveryPayload(row.payloadJson)
		const queued = yield* dbExecute((db) =>
			db.transaction(
				Effect.gen(function* () {
					// Locked so two workers landing pages on one incident queue one all-clear. Selected by
					// id alone, then checked: a status filter would skip a row a resolve has locked but
					// not committed, where the lock waits for the commit and then reads it resolved.
					const locked = yield* db.run(
						PG.from(AlertIncidents)
							.select()
							.where(($) => [$.orgId.eq(row.orgId), $.id.eq(incidentId)])
							.forUpdate(),
					)
					const incident = Arr.head(locked)
					if (Option.isNone(incident) || incident.value.status === "open") return false
					const covering = yield* db.run(
						PG.from(AlertDeliveryEvents)
							.select("id")
							.where(($) => [
								$.orgId.eq(row.orgId),
								$.incidentId.eq(incidentId),
								$.destinationId.eq(row.destinationId),
								$.eventType.eq("resolve"),
								PG.or(
									$.status.eq("queued"),
									PG.and($.status.eq("processing"), $.claimedAt.gte(landedAt)),
									PG.and($.status.in_("success", "skipped"), $.attemptedAt.gte(landedAt)),
								),
							])
							.limit(1),
					)
					if (covering.length > 0) return false
					const nowMs = yield* now
					const payload = yield* buildLateResolvePayload(incident.value, page, nowMs)
					yield* db.run(
						PG.insertInto(AlertDeliveryEvents)
							.values(
								lateResolveDeliveryEventRow(
									incident.value,
									row.destinationId,
									payload,
									nowMs,
									makeUuid(),
								),
							)
							.onConflictDoNothing(),
					)
					return true
				}),
			),
		)
		yield* Effect.annotateCurrentSpan("maple.alert.late_page_resolve_queued", queued)
		return queued
	})

	/**
	 * The pages among a landed digest's rows whose incident is not seen open, read in one pass:
	 * `resolveLatePage` returns false for every other row without a write. An incident another
	 * transaction holds (a resolve in flight) is skipped, not waited on, and stays a candidate.
	 */
	const lateResolveCandidates = Effect.fn("AlertsService.lateResolveCandidates")(function* (
		rows: ReadonlyArray<AlertDeliveryEventRow>,
	) {
		const pages = Arr.filter(
			rows,
			(row) => (row.eventType === "trigger" || row.eventType === "renotify") && row.incidentId !== null,
		)
		const incidentIds = Arr.dedupe(
			Arr.filterMap(pages, (row) =>
				row.incidentId === null ? Result.failVoid : Result.succeed(row.incidentId),
			),
		)
		const orgIds = Arr.dedupe(Arr.map(pages, (row) => row.orgId))
		if (!Arr.isReadonlyArrayNonEmpty(incidentIds) || !Arr.isReadonlyArrayNonEmpty(orgIds)) return []
		// SKIP LOCKED: a multi-row lock that waits could deadlock a bulk resolve.
		const incidents = yield* dbExecute((db) =>
			db.run(
				PG.from(AlertIncidents)
					.select("id", "orgId", "status")
					.where(($) => [$.orgId.in_(...orgIds), $.id.in_(...incidentIds)])
					.forUpdate({ skipLocked: true }),
			),
		)
		const seenOpen = new Set(
			Arr.filterMap(incidents, (incident) =>
				incident.status === "open"
					? Result.succeed(`${incident.orgId}:${incident.id}`)
					: Result.failVoid,
			),
		)
		return Arr.filter(pages, (row) => !seenOpen.has(`${row.orgId}:${row.incidentId}`))
	})

	/**
	 * Pages that landed after their incident resolved, or after it was acknowledged at a pager,
	 * with no all-clear or ack after them: the worker's own write for it failed. One read across
	 * orgs, bounded to a day; a page landed under a lease ago may still be getting its answer.
	 */
	const selectUnansweredLatePages = (currentTime: number) => {
		const windowStart = Num.subtract(currentTime, LATE_PAGE_REPAIR_WINDOW_MS)
		const settledBefore = Num.subtract(currentTime, DELIVERY_LEASE_TTL_MS)
		return dbExecute((db) =>
			db.run(
				PG.from(AlertDeliveryEvents, "p")
					.innerJoin(AlertIncidents, "i", (p, i) => p.incidentId.eq(i.id).and(p.orgId.eq(i.orgId)))
					.innerJoin(AlertDestinations, "d", (p, d) =>
						p.destinationId.eq(d.id).and(p.orgId.eq(d.orgId)),
					)
					.leftJoin(AlertDeliverySends, "s", (p, s) =>
						s.orgId
							.eq(p.orgId)
							.and(s.destinationId.eq(p.destinationId))
							.and(s.deliveryKey.eq(p.deliveryKey)),
					)
					.select(($) => ({
						orgId: $.orgId,
						incidentId: $.incidentId,
						destinationId: $.destinationId,
						eventType: $.eventType,
						payloadJson: $.payloadJson,
						deliveryKey: $.deliveryKey,
						landedAt: $.updatedAt,
						incidentStatus: $.i.status,
					}))
					.where(($) => {
						// Anything queued, created, claimed or tried after the page landed answers it.
						const answered = (eventType: "resolve" | "acknowledge") =>
							PG.exists(
								PG.from(AlertDeliveryEvents, "c")
									.select(() => ({ one: PG.lit(1) }))
									.where((c) => [
										c.orgId.eq($.orgId),
										c.incidentId.eq($.incidentId),
										c.destinationId.eq($.destinationId),
										c.eventType.eq(eventType),
										PG.or(
											c.status.eq("queued"),
											c.createdAt.gte($.updatedAt),
											c.claimedAt.gte($.updatedAt),
											c.attemptedAt.gte($.updatedAt),
										),
									]),
							)
						return [
							$.status.eq("success"),
							$.eventType.in_("trigger", "renotify"),
							$.scheduledAt.gte(windowStart),
							$.updatedAt.gte(windowStart),
							$.updatedAt.lte(settledBefore),
							PG.or(
								// A page can land after commit with an earlier timestamp after
								// clock rollback. Check for an answer on the closed incident
								// instead of ordering the landing by the displayed close time.
								PG.and(
									$.i.status.neq("open"),
									// Linear can file a ticket as already resolved. Trust the sender's
									// decision across clock changes. Only infer it if the ledger write failed.
									PG.or(
										$.d.type.neq("linear"),
										$.s.resolveIfLate.eq(true),
										PG.and($.s.deliveryKey.isNull(), $.i.resolvedAt.gte($.attemptedAt)),
									),
									PG.not(answered("resolve")),
								),
								// An ack commits with its own pager acks, so any time works: one after the
								// landing that saw the page sent answered it above.
								PG.and(
									$.d.type.eq("pagerduty"),
									$.i.status.eq("open"),
									$.i.acknowledgedAt.isNotNull(),
									PG.not(answered("acknowledge")),
								),
							),
						]
					})
					.orderBy(["landedAt", "asc"])
					.limit(LATE_PAGE_REPAIR_LIMIT),
			),
		)
	}

	/** Queues the all-clear or pager ack a late page never got, so the pager does not stay open. */
	const repairLatePages = Effect.fn("AlertsService.repairLatePages")(function* () {
		const currentTime = yield* now
		const pages = yield* selectUnansweredLatePages(currentTime)
		const outcomes = yield* Ref.make({ queued: 0, failed: 0 })
		yield* Effect.forEach(
			pages,
			(page) =>
				(page.incidentStatus === "open"
					? Effect.flatMap(now, (nowMs) => acknowledgeLatePage(page, nowMs))
					: resolveLatePage(page, page.landedAt)
				).pipe(
					Effect.retry({ times: 2 }),
					Effect.tap((queued) =>
						queued
							? Ref.update(outcomes, (o) => ({ ...o, queued: Num.increment(o.queued) }))
							: Effect.void,
					),
					Effect.tapCause(() =>
						Ref.update(outcomes, (o) => ({ ...o, failed: Num.increment(o.failed) })),
					),
					isolate("A late page's all-clear or ack could not be repaired", {
						deliveryKey: page.deliveryKey,
					}),
				),
			{ discard: true },
		)
		const { queued, failed } = yield* Ref.get(outcomes)
		yield* Metric.update(AlertingMetrics.latePagesRepairedTotal, queued)
		yield* Metric.update(AlertingMetrics.latePageRepairsFailedTotal, failed)
		yield* Effect.annotateCurrentSpan({
			"maple.alert.late_pages_found": pages.length,
			"maple.alert.late_page_repairs": queued,
			"maple.alert.late_page_repairs_failed": failed,
		})
	})

	/**
	 * Paging providers key an alert by rule and group, not by incident. A resolve must not go out
	 * while a newer open incident has paged that destination under the same key: it would close
	 * the newer page. That incident's own resolve closes it later.
	 */
	const resolveClosesNewerPage = Effect.fn("AlertsService.resolveClosesNewerPage")(function* (
		row: AlertDeliveryEventRow,
		incident: AlertIncidentRow,
	) {
		const newer = yield* dbExecute((db) =>
			db.run(
				PG.from(AlertIncidents)
					.select("id")
					.where(($) => [
						$.orgId.eq(row.orgId),
						$.dedupeKey.eq(incident.dedupeKey),
						$.status.eq("open"),
						$.id.neq(incident.id),
					]),
			),
		)
		const newerIds = Arr.map(newer, (candidate) => candidate.id)
		if (!Arr.isReadonlyArrayNonEmpty(newerIds)) return false
		const landed = yield* dbExecute((db) =>
			db.run(
				PG.from(AlertDeliveryEvents)
					.select("id")
					.where(($) => [
						$.orgId.eq(row.orgId),
						$.incidentId.in_(...newerIds),
						$.destinationId.eq(row.destinationId),
						$.eventType.in_("trigger", "renotify"),
						// A claimed page may already be at the provider, so it holds the key too.
						$.status.in_("success", "processing"),
					])
					.limit(1),
			),
		)
		return landed.length > 0
	})

	/**
	 * The pages among `rows` that must no longer go out, with why: a trigger or reminder whose
	 * incident resolved (or is gone), and an escalation step whose incident was acknowledged or
	 * dropped below the tier that started its chain.
	 * Read now, not from the claim batch, which can be a drain old.
	 */
	const stalePages = Effect.fn("AlertsService.stalePages")(function* (
		rows: ReadonlyArray<AlertDeliveryEventRow>,
	) {
		const pages = Arr.filter(
			rows,
			(row) => (row.eventType === "trigger" || row.eventType === "renotify") && row.incidentId !== null,
		)
		const incidentIds = Arr.dedupe(
			Arr.filterMap(pages, (row) =>
				row.incidentId === null ? Result.failVoid : Result.succeed(row.incidentId),
			),
		)
		const orgIds = Arr.dedupe(Arr.map(pages, (row) => row.orgId))
		if (!Arr.isReadonlyArrayNonEmpty(incidentIds) || !Arr.isReadonlyArrayNonEmpty(orgIds)) {
			return new Map<string, string>()
		}
		const incidents = yield* dbExecute((db) =>
			db.run(
				PG.from(AlertIncidents)
					.select("id", "orgId", "status", "acknowledgedAt", "severity", "flowId")
					.where(($) => [$.orgId.in_(...orgIds), $.id.in_(...incidentIds)]),
			),
		)
		const stepped = Arr.filter(incidents, (incident) =>
			Arr.some(
				pages,
				(row) =>
					row.incidentId === incident.id && Predicate.hasProperty(row.payloadJson, "escalation"),
			),
		)
		const runsAbove = Arr.isReadonlyArrayNonEmpty(stepped)
			? yield* dbExecute((db) => selectRunsAbove(db, stepped))
			: []
		const byKey = new Map(
			Arr.map(incidents, (incident) => [`${incident.orgId}:${incident.id}`, incident]),
		)
		const reasonOf = (row: AlertDeliveryEventRow): ReadonlyArray<readonly [string, string]> => {
			const incident = byKey.get(`${row.orgId}:${row.incidentId}`)
			const isStep = Predicate.hasProperty(row.payloadJson, "escalation")
			// A missing incident went with its rule, which queued the all-clear already.
			if (incident === undefined || incident.status !== "open") {
				return [[row.id, isStep ? STALE_STEP_RESOLVED_MESSAGE : STALE_PAGE_MESSAGE]]
			}
			if (isStep && incident.acknowledgedAt !== null) return [[row.id, STALE_STEP_ACKNOWLEDGED_MESSAGE]]
			const isDeescalated = Option.exists(decodeStepPayload(row.payloadJson), ({ escalation }) =>
				Arr.some(
					runsAbove,
					(run) =>
						run.incidentId === incident.id &&
						(escalation.runId === undefined
							? run.chainId === escalation.chainId && !run.sharesChain
							: run.id === escalation.runId),
				),
			)
			return isDeescalated ? [[row.id, STALE_STEP_DEESCALATED_MESSAGE]] : []
		}
		return new Map<string, string>(Arr.flatMap(pages, reasonOf))
	})

	return {
		acknowledgeLatePage,
		resolveLatePage,
		lateResolveCandidates,
		repairLatePages,
		resolveClosesNewerPage,
		stalePages,
	} as const
}

export type LatePageOps = ReturnType<typeof makeLatePageOps>
