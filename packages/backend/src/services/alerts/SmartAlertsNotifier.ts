import * as PG from "@maple-dev/effect-orm/postgres"
import { SmartAlertsShadowDecisions, type SmartAlertsShadowDecisionRow } from "@maple/db/tables"
import { SmartAlertsShadowPersistenceError } from "@maple/domain/http"
import type { AlertDestinationId, OrgId } from "@maple/primitives"
import { Array as Arr, Clock, Context, Duration, Effect, Layer, Number as Num, String as Str } from "effect"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { makeDbExecute, makePersistenceErrorMapper } from "@maple/backend/platform/db-execute"
import { Env } from "@maple/backend/platform/Env"
import { NotificationDispatcher, type NotificationRequest } from "./NotificationDispatcher"
import { SmartAlertsShadowService } from "./SmartAlertsShadowService"

/** How long after its minute a decision is still sent: past this it is history, not news. */
export const SMART_ALERTS_NOTIFY_WINDOW_MS = Duration.toMillis(Duration.minutes(15))
/** Decisions sent in one pass; the worker's next report, a minute on, takes the rest. */
const NOTIFY_BATCH = 20
/**
 * How long a pass may keep starting sends. The worker waits on its report for 45 seconds, and a
 * send already started is left to finish, so its ledger entry is always written.
 */
export const SMART_ALERTS_NOTIFY_BUDGET_MS = Duration.toMillis(Duration.seconds(15))

/** The decisions that reach someone. The rest are held back or for review. */
const NOTIFIED = {
	page: { label: "page", severity: "critical", fallback: "Smart Alerts paged for this service." },
	update: { label: "update", severity: "critical", fallback: "The page for this service has an update." },
	warn: {
		label: "warning",
		severity: "warning",
		fallback: "Smart Alerts raised a warning for this service.",
	},
} as const
type NotifiedKind = keyof typeof NOTIFIED

const isNotifiedKind = (decision: string): decision is NotifiedKind => decision in NOTIFIED

export interface SmartAlertsNotifyResult {
	/** Decisions every destination of their kind took. */
	readonly sent: number
	/** Decisions a destination refused; they are tried again on the next pass. */
	readonly failed: number
}

export interface SmartAlertsNotifierApi {
	/**
	 * Sends the org's recent unsent pages, updates and warnings to its Smart Alerts destinations and
	 * stamps the ones that went out. With no destination for a kind, its decisions stay unsent.
	 */
	readonly notifyPending: (
		orgId: OrgId,
	) => Effect.Effect<SmartAlertsNotifyResult, SmartAlertsShadowPersistenceError>
}

const makePersistenceError = makePersistenceErrorMapper(
	SmartAlertsShadowPersistenceError,
	"Smart Alerts notification persistence failed",
)

/** The worker's reason code as a sentence: `severe_errors, http_5xx` reads "Severe errors, http 5xx." */
const reasonSentence = (reason: string, fallback: string): string => {
	const text = Str.trim(Str.replaceAll("_", " ")(reason))
	return Str.isEmpty(text) ? fallback : `${Str.capitalize(text)}.`
}

/** What one decision sends. Every field comes from the stored row, so a retry sends the same body. */
export const smartAlertsNotification = (
	orgId: OrgId,
	row: Pick<SmartAlertsShadowDecisionRow, "minute" | "service" | "reason">,
	kind: NotifiedKind,
	appBaseUrl: string,
): NotificationRequest => {
	const { label, severity, fallback } = NOTIFIED[kind]
	return {
		deliveryKey: `smart:${orgId}:${row.minute}:${kind}:${row.service}:${row.reason}`,
		ruleId: "smart-alerts",
		ruleName: `Smart Alerts ${label} for ${row.service}`,
		groupKey: row.service,
		// The signal type whose summary line is the sender's own sentence.
		signalType: "audit",
		severity,
		comparator: "gte",
		threshold: 0,
		eventType: "trigger",
		incidentId: null,
		incidentStatus: "open",
		// A page and its updates share a key, so a pager keeps them as one incident.
		dedupeKey: `smart:${orgId}:${row.service}${kind === "warn" ? ":warn" : ""}`,
		windowMinutes: 1,
		value: null,
		sampleCount: null,
		detail: reasonSentence(row.reason, fallback),
		linkUrl: `${appBaseUrl}/alerts/smart`,
		occurredAtMs: row.minute,
	}
}

export class SmartAlertsNotifier extends Context.Service<SmartAlertsNotifier, SmartAlertsNotifierApi>()(
	"@maple/backend/services/alerts/SmartAlertsNotifier",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const env = yield* Env
			const dispatcher = yield* NotificationDispatcher
			const shadow = yield* SmartAlertsShadowService
			const dbExecute = makeDbExecute(database, "SmartAlertsNotifier", makePersistenceError)

			const notifyOne = Effect.fn("SmartAlertsNotifier.notifyOne")(function* (
				orgId: OrgId,
				row: SmartAlertsShadowDecisionRow,
				kind: NotifiedKind,
				destinationIds: ReadonlyArray<AlertDestinationId>,
			) {
				const result = yield* dispatcher.dispatch(
					orgId,
					destinationIds,
					smartAlertsNotification(orgId, row, kind, env.MAPLE_APP_BASE_URL),
				)
				// A refused destination keeps the row unsent: the next pass retries it, and the send
				// ledger keeps the destinations that took it from hearing it twice.
				if (result.failed > 0) return "failed" as const
				// Every destination is disabled: nothing went out, and nothing will.
				if (result.delivered === 0) return "skipped" as const
				const now = yield* Clock.currentTimeMillis
				yield* dbExecute((db) =>
					db.run(
						PG.update(SmartAlertsShadowDecisions)
							.set({ notifiedAt: now })
							.where(($) => [
								$.orgId.eq(orgId),
								$.minute.eq(row.minute),
								$.decision.eq(row.decision),
								$.service.eq(row.service),
								$.reason.eq(row.reason),
							]),
					),
				)
				return "sent" as const
			})

			const notifyPending = Effect.fn("SmartAlertsNotifier.notifyPending")(function* (orgId: OrgId) {
				yield* Effect.annotateCurrentSpan({ orgId })
				const settings = yield* shadow.settings(orgId)
				// Only the kinds with somewhere to go: the rest would fill the batch and never leave it.
				const kinds: ReadonlyArray<NotifiedKind> = [
					...(Arr.isReadonlyArrayNonEmpty(settings.pageDestinationIds)
						? (["page", "update"] as const)
						: []),
					...(Arr.isReadonlyArrayNonEmpty(settings.warningDestinationIds)
						? (["warn"] as const)
						: []),
				]
				if (!Arr.isReadonlyArrayNonEmpty(kinds)) return { sent: 0, failed: 0 }
				const now = yield* Clock.currentTimeMillis
				const pending = yield* dbExecute((db) =>
					db.run(
						PG.from(SmartAlertsShadowDecisions)
							.select()
							.where(($) => [
								$.orgId.eq(orgId),
								$.notifiedAt.isNull(),
								$.minute.gte(Num.subtract(now, SMART_ALERTS_NOTIFY_WINDOW_MS)),
								$.decision.in_(...kinds),
							])
							.orderBy(["minute", "asc"])
							.limit(NOTIFY_BATCH),
					),
				)
				const stopAt = Num.sum(now, SMART_ALERTS_NOTIFY_BUDGET_MS)
				const outcomes = yield* Effect.forEach(pending, (row) =>
					Effect.flatMap(Clock.currentTimeMillis, (startedAt) =>
						startedAt < stopAt && isNotifiedKind(row.decision)
							? notifyOne(
									orgId,
									row,
									row.decision,
									row.decision === "warn"
										? settings.warningDestinationIds
										: settings.pageDestinationIds,
								)
							: Effect.succeed("skipped" as const),
					),
				)
				return {
					sent: Arr.filter(outcomes, (outcome) => outcome === "sent").length,
					failed: Arr.filter(outcomes, (outcome) => outcome === "failed").length,
				}
			})

			return { notifyPending } satisfies SmartAlertsNotifierApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(NotificationDispatcher.layer))
}
