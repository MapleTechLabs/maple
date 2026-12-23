import { createHash } from "node:crypto"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	AlertDeliveryEvents,
	AlertIncidents,
	SmartAlertsShadowDecisions,
	type AlertIncidentRow,
	type SmartAlertsShadowDecisionRow,
} from "@maple/db/tables"
import { SmartAlertsShadowPersistenceError } from "@maple/domain/http"
import { MAPLE_PRODUCT_ID } from "@maple/domain/product"
import type { SmartAlertsEvidence } from "@maple/domain/smart-alerts-shadow"
import { AlertRuleId, type AlertDestinationId, type AlertSilenceId, type OrgId } from "@maple/primitives"
import {
	Array as Arr,
	Cause,
	Clock,
	Context,
	Duration,
	Effect,
	Layer,
	Number as Num,
	Option,
	Order,
	Record,
	Redacted,
	Schema,
	String as Str,
} from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { summarizeCause } from "@maple/backend-platform/describe-cause"
import { makeDbExecute, makePersistenceErrorMapper } from "@maple/backend-platform/db-execute"
import { Env } from "@maple/backend-platform/Env"
import { formatSignalMetric, formatWindow } from "@maple/backend-notifications/alert-formatting"
import {
	NotificationDispatcher,
	type NotificationRequest,
} from "@maple/backend-notifications/NotificationDispatcher"
import { OrgProductService } from "@maple/backend-core/org/OrgProductService"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { buildSmartAlertCard, loadSmartAlertContext, type SmartAlertCardInput } from "./smart-alert-card"
import { SmartAlertsShadowService } from "./SmartAlertsShadowService"
import { firstMatchingSilence, selectActiveSilences } from "./alert-silence-store"
import {
	findSmartAlertIncidentForDecision,
	findSmartAlertRule,
	recordSmartAlertDeliveryEvent,
} from "./smart-alerts-incidents"

/** How long after its minute a decision is still sent: past this it is history, not news. */
export const SMART_ALERTS_NOTIFY_WINDOW_MS = Duration.toMillis(Duration.minutes(15))
/** Decisions that pick the services of one pass, for pages and updates and again for warnings. */
const NOTIFY_BATCH = 10
/** Window scan page size & max pages so suppressed decisions never crowd out unrelated pages. */
const NOTIFY_SCAN_LIMIT = 200
const NOTIFY_MAX_SCAN_PAGES = 10
/** The most a pass reads of the services a full batch picked, oldest first. */
const NOTIFY_SERVICE_ROWS = 50
/** Services of one batch sent at once, so one slow destination does not hold the rest in line. */
const NOTIFY_CONCURRENCY = 3
/**
 * How long a pass may keep starting sends, and how long one decision's send may take. Together
 * they stay under the 45 seconds the worker waits on its report, with the few seconds a card's
 * reads may take on top.
 */
export const SMART_ALERTS_NOTIFY_BUDGET_MS = Duration.toMillis(Duration.seconds(15))
const NOTIFY_SEND_TIMEOUT = Duration.seconds(20)
/**
 * How long a pass holds a decision it took. Longer than one send, so two passes never send it at
 * once, and short enough that even the last claim of a pass is free again for the next report.
 */
export const SMART_ALERTS_NOTIFY_LEASE_MS = Duration.toMillis(Duration.seconds(30))
/** How far back an update looks for the page it belongs to. */
const PAGE_LOOKBACK_MS = Duration.toMillis(Duration.days(1))
const ONE_DAY_MS = Duration.toMillis(Duration.days(1))
const ONE_MINUTE_MS = Duration.toMillis(Duration.minutes(1))

/** The longest service name every card title shows whole, Smart Alerts prefix and event included. */
const SERVICE_SHOWN_WHOLE_IN_TITLE = 100

/** The decisions that reach someone. The rest are held back or for review. */
const NOTIFIED = {
	page: { label: "page", severity: "critical", fallback: "Maple AI Alerts paged for this service." },
	update: { label: "update", severity: "critical", fallback: "The page for this service has an update." },
	warn: {
		label: "warning",
		severity: "warning",
		fallback: "Maple AI Alerts raised a warning for this service.",
	},
} as const
type NotifiedKind = keyof typeof NOTIFIED

const isNotifiedKind: (decision: string) => decision is NotifiedKind = Schema.is(
	Schema.Literals(["page", "update", "warn"]),
)

export interface SmartAlertsNotifyResult {
	/** Decisions a destination took for the first time. */
	readonly sent: number
	/** Decisions a destination refused or did not answer for; a later pass tries it again. */
	readonly failed: number
	/** Decisions that just left the window unsent: a page or warning nobody received. */
	readonly expired: number
}

export interface SmartAlertsNotifierApi {
	/**
	 * Sends the org's recent pages, updates and warnings to its Smart Alerts destinations until each
	 * destination took them, and stamps a decision when the first one does. With no enabled
	 * destination for a kind, its decisions stay unsent.
	 */
	readonly notifyPending: (
		orgId: OrgId,
	) => Effect.Effect<SmartAlertsNotifyResult, SmartAlertsShadowPersistenceError>
	/** True when any enabled kind still has eligible unnotified or claimed decisions inside the window. */
	readonly hasPending: (orgId: OrgId) => Effect.Effect<boolean, SmartAlertsShadowPersistenceError>
}

const makePersistenceError = makePersistenceErrorMapper(
	SmartAlertsShadowPersistenceError,
	"Smart Alerts notification persistence failed",
)

/** The worker's reason code as a sentence: `severe_errors, http_5xx` reads "Severe errors, http 5xx." */
const reasonSentence = (reason: string, fallback: string): string => {
	const text = Str.trim(Str.replaceAll("_", " ")(reason))
	if (Str.isEmpty(text)) return fallback
	return /[.!?]$/u.test(text) ? Str.capitalize(text) : `${Str.capitalize(text)}.`
}

const metricOf = (evidence: SmartAlertsEvidence, value: number): string =>
	formatSignalMetric(value, {
		label: evidence.metric,
		unit: evidence.unit === "per_minute" ? "rpm" : evidence.unit,
	})

/**
 * What the worker measured as one sentence, e.g. "P95 latency was 1,840ms on GET /sync over 5m,
 * 3.3x its 560ms baseline." The reason code alone ("Latency.") says what, never how far off.
 */
export const evidenceSentence = (evidence: SmartAlertsEvidence): string => {
	const target = evidence.target === undefined ? "" : ` on ${evidence.target}`
	const window = evidence.windowMinutes === undefined ? "" : ` over ${formatWindow(evidence.windowMinutes)}`
	const samples =
		evidence.sampleCount === undefined
			? ""
			: ` across ${evidence.sampleCount} ${evidence.sampleCount === 1 ? "sample" : "samples"}`
	const baseline =
		evidence.baseline === undefined
			? ""
			: evidence.baseline > 0 && evidence.value > 0
				? `, ${Num.round(Num.divideUnsafe(evidence.value, evidence.baseline), 1)}x its ${metricOf(evidence, evidence.baseline)} baseline`
				: `, against a ${metricOf(evidence, evidence.baseline)} baseline`
	return `${Str.capitalize(evidence.metric)} was ${metricOf(evidence, evidence.value)}${target}${window}${samples}${baseline}.`
}

/**
 * A short ASCII stand-in for text the worker sent. Keys built from it go into headers, provider
 * dedup fields and logs, where a service name may be too long, non-ASCII, or the org's own data.
 */
const digest = (...parts: ReadonlyArray<string>): string =>
	Str.slice(0, 32)(createHash("sha256").update(Arr.join(parts, "\u0000")).digest("hex"))

const NO_RESULT: SmartAlertsNotifyResult = { sent: 0, failed: 0, expired: 0 }

/**
 * What one decision sends. Every field comes from stored rows, so a retry sends the same body.
 * `pageMinute` is the minute of the page the decision belongs to: its own for a page or a warning.
 */
export const smartAlertsNotification = (
	orgId: OrgId,
	row: Pick<SmartAlertsShadowDecisionRow, "minute" | "service" | "reason"> & {
		readonly evidenceJson?: SmartAlertsEvidence | null
	},
	kind: NotifiedKind,
	pageMinute: number,
	appBaseUrl: string,
	incident?: Pick<
		AlertIncidentRow,
		"id" | "ruleId" | "dedupeKey" | "status" | "severity" | "peakSeverity"
	> | null,
): NotificationRequest => {
	const { label, severity, fallback } = NOTIFIED[kind]
	const incidentSeverity =
		incident == null
			? undefined
			: incident.severity === "critical"
				? ("critical" as const)
				: incident.severity === "warning"
					? ("warning" as const)
					: undefined
	const incidentPeakSeverity =
		incident == null
			? undefined
			: incident.peakSeverity === "critical"
				? ("critical" as const)
				: incident.peakSeverity === "warning"
					? ("warning" as const)
					: undefined
	return {
		deliveryKey: `smart:${orgId}:${row.minute}:${kind}:${digest(row.service, row.reason)}`,
		ruleId: incident?.ruleId ?? (kind === "warn" ? "smart-alerts-warning" : "smart-alerts-page"),
		ruleName: `Maple AI Alerts ${label} for ${row.service}`,
		groupKey: row.service,
		// The rule name says the service already, so a card need not repeat it as a field. A long
		// name can lose its tail in a clamped title (Slack's header is 150), so it keeps the field.
		groupInTitle: row.service.length <= SERVICE_SHOWN_WHOLE_IN_TITLE,
		signalType: "smart_alert",
		signalDisplay: { label: "Maple AI Alerts", unit: "severity" },
		severity,
		ruleSeverities: ["warning", "critical"],
		...Option.match(Option.fromUndefinedOr(incidentSeverity), {
			onNone: () => undefined,
			onSome: (value) => ({ incidentSeverity: value }),
		}),
		...Option.match(Option.fromUndefinedOr(incidentPeakSeverity), {
			onNone: () => undefined,
			onSome: (value) => ({ incidentPeakSeverity: value }),
		}),
		comparator: "gte",
		threshold: kind === "warn" ? 1 : 2,
		eventType: "trigger",
		incidentId: incident?.id ?? null,
		incidentStatus: incident?.status ?? "open",
		dedupeKey:
			incident?.dedupeKey ??
			`smart:${orgId}:${kind === "warn" ? "warn" : "page"}:${pageMinute}:${digest(row.service)}`,
		windowMinutes: 1,
		value: kind === "warn" ? 1 : 2,
		sampleCount: row.evidenceJson?.sampleCount ?? null,
		detail:
			row.evidenceJson == null
				? reasonSentence(row.reason, fallback)
				: evidenceSentence(row.evidenceJson),
		linkUrl:
			incident != null
				? `${appBaseUrl}/alerts/incidents/${incident.id}`
				: `${appBaseUrl}/alerts/smart?decision=${kind}`,
		occurredAtMs: row.minute,
	}
}

/** One decision's part of a pass's counts. */
type Outcome = Pick<SmartAlertsNotifyResult, "sent" | "failed"> & {
	/** Another pass holds the decision: the service's later ones wait behind it. */
	readonly held?: true
}
const NOT_SENT: Outcome = { sent: 0, failed: 0 }
const REFUSED: Outcome = { sent: 0, failed: 1 }
const HELD: Outcome = { sent: 0, failed: 0, held: true }

/** A service's decisions as one pass sends them, until one is held. */
interface ServiceRun {
	readonly isHeld: boolean
	readonly outcomes: ReadonlyArray<Outcome>
}

/**
 * How a send ended, for its span. `no_destination` is a destination deleted or switched off after
 * the pass read the settings: it neither took the decision nor chose to skip it.
 */
export const sendOutcome = (
	answer: Option.Option<{ readonly delivered: number; readonly failed: number; readonly skipped?: number }>,
): "timeout" | "delivered" | "partial" | "failed" | "skipped" | "no_destination" =>
	Option.match(answer, {
		onNone: () => "timeout",
		onSome: ({ delivered, failed, skipped = 0 }) => {
			if (Num.subtract(delivered, skipped) > 0)
				return failed === 0 && skipped === 0 ? "delivered" : "partial"
			if (failed > 0) return "failed"
			return skipped > 0 ? "skipped" : "no_destination"
		},
	})

/** A service's decisions in the order they happened, a page ahead of an update of the same minute. */
const inOrder = Arr.sortBy(
	Order.mapInput(Order.Number, (row: SmartAlertsShadowDecisionRow) => row.minute),
	Order.mapInput(Order.Number, (row: SmartAlertsShadowDecisionRow) => (row.decision === "page" ? 0 : 1)),
)

export class SmartAlertsNotifier extends Context.Service<SmartAlertsNotifier, SmartAlertsNotifierApi>()(
	"@maple/backend/services/alerts/SmartAlertsNotifier",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const env = yield* Env
			const dispatcher = yield* NotificationDispatcher
			const shadow = yield* SmartAlertsShadowService
			const warehouse = yield* WarehouseQueryService
			const orgProduct = yield* OrgProductService
			const dbExecute = makeDbExecute(database, "SmartAlertsNotifier", makePersistenceError)

			/** The decision's chat card, its links on the org's own dashboard. */
			const cardOf = Effect.fn("SmartAlertsNotifier.card")(function* (
				orgId: OrgId,
				input: SmartAlertCardInput,
			) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.smart_alerts.decision": input.kind })
				const [context, links] = yield* Effect.all(
					[loadSmartAlertContext(warehouse, orgId, input), orgProduct.deliveryLinks(orgId)],
					{ concurrency: "unbounded" },
				)
				const card = buildSmartAlertCard(input, context, {
					appBaseUrl: env.MAPLE_APP_BASE_URL,
					hmacKey: Option.getOrNull(Option.map(env.MAPLE_SHARE_TOKEN_HMAC_KEY, Redacted.value)),
				})
				return {
					links,
					card: {
						...card,
						links: Arr.map(card.links, (link) => ({ ...link, url: links.rebase(link.url) })),
					},
				}
			})

			/*
			 * A decision is unsent (no `notifiedAt`), part sent (`notifiedAt` and a claim left in place:
			 * a destination still has to take it) or done (`notifiedAt`, no claim).
			 */
			const notifyOne = Effect.fn("SmartAlertsNotifier.notifyOne")(function* (
				orgId: OrgId,
				row: SmartAlertsShadowDecisionRow,
				kind: NotifiedKind,
				pageMinute: number,
				destinationIds: ReadonlyArray<AlertDestinationId>,
			) {
				const claimedAt = yield* Clock.currentTimeMillis
				// The claim is the lock: a second pass over the same rows finds them taken.
				const claimed = yield* dbExecute((db) =>
					db.run(
						PG.update(SmartAlertsShadowDecisions)
							.set({ notifyClaimedAt: claimedAt })
							.where(($) => [
								$.orgId.eq(orgId),
								$.minute.eq(row.minute),
								$.decision.eq(row.decision),
								$.service.eq(row.service),
								$.reason.eq(row.reason),
								PG.or($.notifiedAt.isNull(), $.notifyClaimedAt.isNotNull()),
								PG.or(
									$.notifyClaimedAt.isNull(),
									$.notifyClaimedAt.lt(
										Num.subtract(claimedAt, SMART_ALERTS_NOTIFY_LEASE_MS),
									),
								),
							])
							.returning("minute"),
					),
				)
				if (!Arr.isReadonlyArrayNonEmpty(claimed)) return HELD
				const incident = yield* dbExecute((db) =>
					findSmartAlertIncidentForDecision(db, orgId, row.service, row.minute),
				)
				const backingRuleId =
					incident?.ruleId ?? (yield* dbExecute((db) => findSmartAlertRule(db, orgId)))?.id ?? null
				const request = smartAlertsNotification(
					orgId,
					row,
					kind,
					pageMinute,
					env.MAPLE_APP_BASE_URL,
					incident,
				)
				// Respect active alert silences (matching the service or the backing Maple AI Alerts rule).
				const activeSilences = yield* dbExecute((db) => selectActiveSilences(db, orgId, claimedAt))
				const matchedSilence = firstMatchingSilence(activeSilences, {
					ruleId: backingRuleId ?? AlertRuleId.make("smart-alerts"),
					serviceNames: [row.service],
					environments: [],
					tags: [],
					groupBy: null,
					groupKey: row.service,
				})
				if (matchedSilence !== null) {
					yield* dbExecute((db) =>
						Effect.gen(function* () {
							if (backingRuleId !== null && Arr.isReadonlyArrayNonEmpty(destinationIds)) {
								const destKeys = Arr.map(
									destinationIds,
									(destinationId) => `${request.deliveryKey}:${destinationId}`,
								)
								const existingRows = yield* db.run(
									PG.from(AlertDeliveryEvents)
										.select("deliveryKey")
										.where(($) => [$.orgId.eq(orgId), $.deliveryKey.in_(...destKeys)]),
								)
								const existingKeys = new Set(Arr.map(existingRows, (r) => r.deliveryKey))
								const unrecordedDestinations = Arr.filter(
									destinationIds,
									(destinationId) =>
										!existingKeys.has(`${request.deliveryKey}:${destinationId}`),
								)
								yield* Effect.forEach(
									unrecordedDestinations,
									(destinationId) =>
										recordSmartAlertDeliveryEvent(db, {
											orgId,
											incidentId: incident?.id ?? null,
											ruleId: backingRuleId,
											destinationId,
											eventType: request.eventType,
											deliveryKey: request.deliveryKey,
											status: "silenced",
											silenceId: matchedSilence.id,
											payload: {
												eventType: request.eventType,
												ruleName: request.ruleName,
												detail: request.detail ?? null,
												service: row.service,
											},
											nowMs: claimedAt,
										}),
									{ discard: true },
								)
							}
							// Leave `notifiedAt` unset (and do not stamp `silencedAt` on the incident) so the
							// decision log does not claim it was sent and a lifting silence within the window delivers it.
							yield* db.run(
								PG.update(SmartAlertsShadowDecisions)
									.set({ notifyClaimedAt: null })
									.where(($) => [
										$.orgId.eq(orgId),
										$.minute.eq(row.minute),
										$.decision.eq(row.decision),
										$.service.eq(row.service),
										$.reason.eq(row.reason),
									]),
							)
						}),
					)
					return NOT_SENT
				}
				// Hold follow-up updates once someone has acknowledged the incident without marking them sent.
				if (kind === "update" && incident !== null && incident.acknowledgedAt !== null) {
					yield* dbExecute((db) =>
						db.run(
							PG.update(SmartAlertsShadowDecisions)
								.set({ notifyClaimedAt: null })
								.where(($) => [
									$.orgId.eq(orgId),
									$.minute.eq(row.minute),
									$.decision.eq(row.decision),
									$.service.eq(row.service),
									$.reason.eq(row.reason),
								]),
						),
					)
					return NOT_SENT
				}
				const { card, links } = yield* cardOf(orgId, {
					kind,
					service: row.service,
					minuteMs: row.minute,
					severity: request.severity,
					evidence: row.evidenceJson,
					fallback: request.detail ?? NOTIFIED[kind].fallback,
				}).pipe(Effect.withTracerEnabled(true))
				const answer = yield* dispatcher.dispatch(orgId, destinationIds, { ...request, card }).pipe(
					Effect.timeoutOption(NOTIFY_SEND_TIMEOUT),
					// The span closes clean either way, so it says how the send ended.
					Effect.tap((answer) =>
						Effect.annotateCurrentSpan({ "maple.delivery.outcome": sendOutcome(answer) }),
					),
					Effect.withSpan("SmartAlertsNotifier.send", {
						attributes: { orgId, "maple.smart_alerts.decision": kind },
					}),
					// The report route opens no spans, so its polling is not scored as traffic. A
					// send is no poll: it is the record that a page or warning went out.
					Effect.withTracerEnabled(true),
				)
				// No answer in time: the claim runs out and a later pass sends it again under the same key.
				if (Option.isNone(answer)) return REFUSED
				const { delivered, failed, skipped = 0, destinations: destResults } = answer.value
				const now = yield* Clock.currentTimeMillis
				// Record delivery outcomes in alert_delivery_events so PagerDuty ack/resolve, delivery log,
				// and the incident timeline stay unified with regular alert rules.
				if (backingRuleId !== null) {
					const results =
						destResults.length > 0
							? Arr.filter(
									destResults,
									(r) =>
										r.skipped !== true &&
										r.status !== "disabled" &&
										r.status !== "missing",
								)
							: Arr.map(destinationIds, (destinationId, idx) => ({
									destinationId,
									status:
										idx < Num.subtract(delivered, skipped)
											? ("delivered" as const)
											: ("failed" as const),
									error: null as string | null,
									providerReference: null,
								}))
					if (results.length > 0) {
						yield* dbExecute((db) =>
							Effect.forEach(
								results,
								(res) =>
									recordSmartAlertDeliveryEvent(db, {
										orgId,
										incidentId: incident?.id ?? null,
										ruleId: backingRuleId,
										destinationId: res.destinationId,
										eventType: request.eventType,
										deliveryKey: request.deliveryKey,
										status: res.status === "delivered" ? "success" : "failed",
										errorMessage: res.error,
										providerReference: res.providerReference ?? null,
										payload: {
											eventType: request.eventType,
											ruleName: request.ruleName,
											detail: request.detail ?? null,
											service: row.service,
											dedupeKey: request.dedupeKey,
											// What a chat card needs to be redrawn once someone acknowledges it.
											linkUrl: links.rebase(request.linkUrl),
											rule: { name: request.ruleName, severity: request.severity },
											card,
											...(links.productId === MAPLE_PRODUCT_ID
												? undefined
												: { product: { name: links.name } }),
										},
										nowMs: now,
									}),
								{ discard: true },
							),
						)
					}
				}
				// A destination that chose to send nothing did not take it: with no other, it stays unsent.
				if (Num.subtract(delivered, skipped) === 0) return failed === 0 ? NOT_SENT : REFUSED
				if (incident !== null) {
					yield* dbExecute((db) =>
						db.run(
							PG.update(AlertIncidents)
								.set({
									lastDeliveredEventType: request.eventType,
									lastNotifiedAt: now,
									updatedAt: now,
								})
								.where(($) => [$.orgId.eq(orgId), $.id.eq(incident.id)]),
						),
					).pipe(
						Effect.ignore({
							log: "Warn",
							message: "Failed to stamp Maple AI Alerts incident notification time",
						}),
					)
				}
				// While a destination still refuses or sends nothing, the claim stays and a later pass
				// asks that one again: the send ledger answers for the ones that already took it.
				const isSettled = failed === 0 && skipped === 0
				yield* dbExecute((db) =>
					db.run(
						PG.update(SmartAlertsShadowDecisions)
							.set({
								notifiedAt: row.notifiedAt ?? now,
								...(isSettled ? { notifyClaimedAt: null } : undefined),
							})
							.where(($) => [
								$.orgId.eq(orgId),
								$.minute.eq(row.minute),
								$.decision.eq(row.decision),
								$.service.eq(row.service),
								$.reason.eq(row.reason),
							]),
					),
				)
				return {
					sent: row.notifiedAt === null ? 1 : 0,
					failed: failed === 0 ? 0 : 1,
				} satisfies Outcome
			})

			/** The pages of `services` since `since`, oldest first: the ones their updates may belong to. */
			const recentPages = (orgId: OrgId, services: ReadonlyArray<string>, since: number) =>
				Arr.isReadonlyArrayNonEmpty(services)
					? dbExecute((db) =>
							db.run(
								PG.from(SmartAlertsShadowDecisions)
									.select("service", "minute")
									.where(($) => [
										$.orgId.eq(orgId),
										$.decision.eq("page"),
										$.service.in_(...services),
										$.minute.gte(since),
									])
									.orderBy(["minute", "asc"]),
							),
						)
					: Effect.succeed([])

			/** One pass over the kinds that share `destinationIds`. */
			const notifyKinds = (
				orgId: OrgId,
				kinds: Arr.NonEmptyReadonlyArray<NotifiedKind>,
				destinationIds: ReadonlyArray<AlertDestinationId>,
				now: number,
			) =>
				Effect.gen(function* () {
					if (!Arr.isReadonlyArrayNonEmpty(destinationIds)) return NO_RESULT
					const oldest = Num.subtract(now, SMART_ALERTS_NOTIFY_WINDOW_MS)
					// Unsent before part sent, so what nobody has seen yet goes out ahead of another try at
					// a destination that refused. Oldest first and a page ahead of an update of its minute,
					// so the cut of a full batch never keeps an update and drops its page.
					// A decision another pass holds is read too: it keeps its service's later ones back.
					// Page past suppressed (silenced or ack-held) rows until we fill NOTIFY_BATCH or exhaust
					// the window so suppressed rows never starve unrelated services.
					const [activeSilences, backingRule, ackedRows] = yield* Effect.all([
						dbExecute((db) => selectActiveSilences(db, orgId, now)),
						dbExecute((db) => findSmartAlertRule(db, orgId)),
						Arr.contains(kinds, "update")
							? dbExecute((db) =>
									db.run(
										PG.from(AlertIncidents)
											.select("groupKey")
											.where(($) => [
												$.orgId.eq(orgId),
												$.signalType.eq("smart_alert"),
												$.status.eq("open"),
												$.acknowledgedAt.isNotNull(),
												$.flowId.isNull(),
											]),
									),
								)
							: Effect.succeed([] as ReadonlyArray<{ readonly groupKey: string | null }>),
					])
					const ackedServices = new Set(
						Arr.filter(
							Arr.map(ackedRows, (r) => r.groupKey),
							(key): key is string => key !== null,
						),
					)
					const silenceRuleId = backingRule?.id ?? AlertRuleId.make("smart-alerts")
					const silencedInScan: Array<{
						readonly row: SmartAlertsShadowDecisionRow
						readonly silenceId: AlertSilenceId
					}> = []
					const unsuppressed: Array<SmartAlertsShadowDecisionRow> = []
					let scanPage = 0
					let hasMoreCandidates = true
					yield* Effect.whileLoop({
						while: () =>
							unsuppressed.length < NOTIFY_BATCH &&
							hasMoreCandidates &&
							scanPage < NOTIFY_MAX_SCAN_PAGES,
						body: () => {
							const offset = Num.multiply(scanPage, NOTIFY_SCAN_LIMIT)
							scanPage = Num.increment(scanPage)
							return dbExecute((db) =>
								db.run(
									PG.from(SmartAlertsShadowDecisions)
										.select()
										.where(($) => [
											$.orgId.eq(orgId),
											$.minute.gte(oldest),
											$.decision.in_(...kinds),
											PG.or($.notifiedAt.isNull(), $.notifyClaimedAt.isNotNull()),
										])
										.orderBy(
											["notifiedAt", "desc"],
											["minute", "asc"],
											["decision", "asc"],
										)
										.limit(NOTIFY_SCAN_LIMIT)
										.offset(offset),
								),
							)
						},
						step: (pageRows) => {
							hasMoreCandidates = pageRows.length === NOTIFY_SCAN_LIMIT
							for (const row of pageRows) {
								if (row.decision === "update" && ackedServices.has(row.service)) continue
								const matched = firstMatchingSilence(activeSilences, {
									ruleId: silenceRuleId,
									serviceNames: [row.service],
									environments: [],
									tags: [],
									groupBy: null,
									groupKey: row.service,
								})
								if (matched !== null) {
									silencedInScan.push({ row, silenceId: matched.id })
									continue
								}
								unsuppressed.push(row)
							}
						},
					})
					// Record silenced delivery events straight from the scan (no NOTIFY_BATCH cap) while
					// skipping any (decision, destination) pair that already has any delivery event
					// (success, failed, processing, or silenced).
					if (Arr.isReadonlyArrayNonEmpty(silencedInScan) && backingRule !== null) {
						yield* dbExecute((db) =>
							Effect.gen(function* () {
								const entries = Arr.flatMap(silencedInScan, ({ row, silenceId }) => {
									if (!isNotifiedKind(row.decision)) return []
									const request = smartAlertsNotification(
										orgId,
										row,
										row.decision,
										row.minute,
										env.MAPLE_APP_BASE_URL,
									)
									return Arr.map(destinationIds, (destinationId) => ({
										row,
										silenceId,
										destinationId,
										request,
										key: `${request.deliveryKey}:${destinationId}`,
									}))
								})
								const allKeys = Arr.dedupe(Arr.map(entries, (entry) => entry.key))
								if (!Arr.isReadonlyArrayNonEmpty(allKeys)) return
								const recordedRows = yield* db.run(
									PG.from(AlertDeliveryEvents)
										.select("deliveryKey")
										.where(($) => [$.orgId.eq(orgId), $.deliveryKey.in_(...allKeys)]),
								)
								const recordedKeys = new Set(Arr.map(recordedRows, (r) => r.deliveryKey))
								const missing = Arr.filter(entries, (entry) => !recordedKeys.has(entry.key))
								if (!Arr.isReadonlyArrayNonEmpty(missing)) return
								const incidentByDecision = new Map<string, AlertIncidentRow | null>()
								yield* Effect.forEach(
									missing,
									(entry) =>
										Effect.gen(function* () {
											const decisionKey = `${entry.row.service}:${entry.row.minute}`
											let incident = incidentByDecision.get(decisionKey)
											if (incident === undefined) {
												incident = yield* findSmartAlertIncidentForDecision(
													db,
													orgId,
													entry.row.service,
													entry.row.minute,
												)
												incidentByDecision.set(decisionKey, incident)
											}
											yield* recordSmartAlertDeliveryEvent(db, {
												orgId,
												incidentId: incident?.id ?? null,
												ruleId: backingRule.id,
												destinationId: entry.destinationId,
												eventType: entry.request.eventType,
												deliveryKey: entry.request.deliveryKey,
												status: "silenced",
												silenceId: entry.silenceId,
												payload: {
													eventType: entry.request.eventType,
													ruleName: entry.request.ruleName,
													detail: entry.request.detail ?? null,
													service: entry.row.service,
												},
												nowMs: now,
											})
										}),
									{ discard: true },
								)
							}),
						).pipe(
							Effect.ignore({
								log: "Warn",
								message: "Failed to record silenced Maple AI Alerts decisions",
							}),
						)
					}
					const picked = Arr.take(unsuppressed, NOTIFY_BATCH)
					const services = Arr.dedupe(Arr.map(picked, (row) => row.service))
					// A full batch can leave out a part-sent page and keep its unsent update, so its
					// services are read again whole, oldest first: the cut can only drop the newest.
					const pending =
						picked.length < NOTIFY_BATCH || !Arr.isReadonlyArrayNonEmpty(services)
							? picked
							: yield* dbExecute((db) =>
									db.run(
										PG.from(SmartAlertsShadowDecisions)
											.select()
											.where(($) => [
												$.orgId.eq(orgId),
												$.minute.gte(oldest),
												$.decision.in_(...kinds),
												$.service.in_(...services),
												PG.or($.notifiedAt.isNull(), $.notifyClaimedAt.isNotNull()),
											])
											.orderBy(["minute", "asc"], ["decision", "asc"])
											.limit(NOTIFY_SERVICE_ROWS),
									),
								)
					// The minute that left the window since the last pass, seen once on its way out.
					const [gone] = yield* dbExecute((db) =>
						db.run(
							PG.from(SmartAlertsShadowDecisions)
								.select(() => ({ count: PG.count() }))
								.where(($) => [
									$.orgId.eq(orgId),
									$.notifiedAt.isNull(),
									$.decision.in_(...kinds),
									$.minute.lt(oldest),
									$.minute.gte(Num.subtract(oldest, ONE_MINUTE_MS)),
								]),
						),
					)
					const updates = Arr.filter(pending, (row) => row.decision === "update")
					// Measured from the updates' own minutes, so a retry finds the page the first try did.
					const pages = yield* recentPages(
						orgId,
						Arr.dedupe(Arr.map(updates, (row) => row.service)),
						Num.subtract(
							Arr.reduce(updates, now, (earliest, row) => Num.min(earliest, row.minute)),
							PAGE_LOOKBACK_MS,
						),
					)
					/** The page an update belongs to: the service's latest one in the day before it, else its day. */
					const pageMinuteOf = (row: SmartAlertsShadowDecisionRow) =>
						row.decision === "update"
							? Option.match(
									Arr.findLast(
										pages,
										(page) =>
											page.service === row.service &&
											page.minute <= row.minute &&
											page.minute >= Num.subtract(row.minute, PAGE_LOOKBACK_MS),
									),
									{
										onNone: () =>
											Num.subtract(row.minute, Num.remainder(row.minute, ONE_DAY_MS)),
										onSome: (page) => page.minute,
									},
								)
							: row.minute
					const stopAt = Num.sum(now, SMART_ALERTS_NOTIFY_BUDGET_MS)
					const notifyRow = (row: SmartAlertsShadowDecisionRow) =>
						Effect.flatMap(Clock.currentTimeMillis, (startedAt) =>
							startedAt < stopAt && isNotifiedKind(row.decision)
								? notifyOne(orgId, row, row.decision, pageMinuteOf(row), destinationIds).pipe(
										// One decision's database error is its own: the sends beside it carry on.
										Effect.catch((error) =>
											Effect.logWarning("Smart Alerts send could not be recorded").pipe(
												Effect.annotateLogs({
													orgId,
													"maple.smart_alerts.decision": row.decision,
													error: summarizeCause(Cause.fail(error)),
												}),
												Effect.as(REFUSED),
											),
										),
									)
								: Effect.succeed(NOT_SENT),
						)
					// A service's decisions go out in order, so a pager hears the page before its update.
					// One that another pass is still sending stops the ones after it for this pass.
					const notifyService = (rows: Arr.NonEmptyReadonlyArray<SmartAlertsShadowDecisionRow>) =>
						Effect.map(
							Effect.reduce(
								inOrder(rows),
								(): ServiceRun => ({ isHeld: false, outcomes: [] }),
								(run, row: SmartAlertsShadowDecisionRow) =>
									run.isHeld
										? Effect.succeed(run)
										: Effect.map(notifyRow(row), (outcome): ServiceRun => ({
												isHeld: outcome.held === true,
												outcomes: Arr.append(run.outcomes, outcome),
											})),
							),
							(run) => run.outcomes,
						)
					const outcomes = yield* Effect.forEach(
						Record.values(Arr.groupBy(pending, (row) => row.service)),
						notifyService,
						{ concurrency: NOTIFY_CONCURRENCY },
					)
					return {
						sent: Num.sumAll(Arr.map(Arr.flatten(outcomes), (outcome) => outcome.sent)),
						failed: Num.sumAll(Arr.map(Arr.flatten(outcomes), (outcome) => outcome.failed)),
						expired: Number(gone?.count ?? 0),
					} satisfies SmartAlertsNotifyResult
				})

			const notifyPending = Effect.fn("SmartAlertsNotifier.notifyPending")(function* (orgId: OrgId) {
				yield* Effect.annotateCurrentSpan({ orgId })
				const settings = yield* shadow.enabledSettings(orgId)
				const now = yield* Clock.currentTimeMillis
				// Pages and warnings each get their own batch and time, so a broken page destination
				// cannot hold warnings back, or the other way round.
				const [pages, warnings] = yield* Effect.all(
					[
						notifyKinds(orgId, ["page", "update"], settings.pageDestinationIds, now),
						notifyKinds(orgId, ["warn"], settings.warningDestinationIds, now),
					],
					{ concurrency: 2 },
				)
				return {
					sent: Num.sum(pages.sent, warnings.sent),
					failed: Num.sum(pages.failed, warnings.failed),
					expired: Num.sum(pages.expired, warnings.expired),
				} satisfies SmartAlertsNotifyResult
			})

			const hasPending = Effect.fn("SmartAlertsNotifier.hasPending")(function* (orgId: OrgId) {
				const settings = yield* shadow.enabledSettings(orgId)
				const kinds: Array<NotifiedKind> = [
					...(settings.pageDestinationIds.length > 0 ? (["page", "update"] as const) : []),
					...(settings.warningDestinationIds.length > 0 ? (["warn"] as const) : []),
				]
				if (!Arr.isReadonlyArrayNonEmpty(kinds)) return false
				const now = yield* Clock.currentTimeMillis
				const oldest = Num.subtract(now, SMART_ALERTS_NOTIFY_WINDOW_MS)
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(SmartAlertsShadowDecisions)
							.select("orgId")
							.where(($) => [
								$.orgId.eq(orgId),
								$.minute.gte(oldest),
								$.decision.in_(...kinds),
								PG.or($.notifiedAt.isNull(), $.notifyClaimedAt.isNotNull()),
							])
							.limit(1),
					),
				)
				return rows.length > 0
			})

			return { notifyPending, hasPending } satisfies SmartAlertsNotifierApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				NotificationDispatcher.layer,
				OrgProductService.layer,
				WarehouseQueryService.layer,
			),
		),
	)
}
