import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertDestinations, type AlertDestinationRow } from "@maple/db/tables"
import {
	type AlertComparator,
	type AlertDestinationId,
	type AlertEventType,
	type AlertSeverity,
	type AlertSignalType,
	type OrgId,
} from "@maple/domain/http"
import { DateTime, Context, Effect, Layer, Option, Schema, Array as Arr } from "effect"
import { HttpClient } from "effect/http"
import { dispatchDelivery as dispatchDeliveryImpl } from "./delivery/dispatch"
import type { DispatchContext } from "./delivery/context"
import type { SignalDisplay } from "./alert-signal-display"
import { hydrateDestinationRow } from "./AlertDestinationHydration"
import { secretKeyringFromEnv } from "@maple/backend/platform/SecretBox"
import { ChatAlertPoster } from "./ChatAlertPoster"
import { LinearIssueTracker } from "./LinearIssueTracker"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { EmailService } from "@maple/backend/platform/EmailService"
import { Env } from "@maple/backend/platform/Env"
import { emailDeliverySender } from "./AlertDestinationDelivery"
import { AlertRuntime } from "./AlertRuntime"
import { rebaseAppUrl } from "@maple/backend/platform/app-origins"
import { emailBrandOf, OrgProductService } from "@maple/backend/services/org/OrgProductService"
import { makeDbExecute } from "@maple/backend/platform/db-execute"
import { makePersistenceError } from "./alert-persistence"
import { ledgerResult, makeDeliverySendLedger } from "./delivery/send-ledger"

/*
 * Shared notification dispatch for alert-adjacent features (error issues /
 * incidents). Best-effort side channel: failures are logged and swallowed.
 * Sends go on the alert send ledger under (destination, deliveryKey), so a caller that
 * retries after a landed send whose own success write was lost records it instead of resending.
 */

const NOTIFICATION_DELIVERY_CONCURRENCY = 5

class NotificationDispatchError extends Schema.TaggedError<NotificationDispatchError>()(
	"@maple/backend/services/NotificationDispatchError",
	{
		message: Schema.String,
		cause: Schema.optionalKey(Schema.Defect()),
	},
) {}

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))

export interface NotificationRequest {
	readonly deliveryKey: string
	readonly ruleId: string
	readonly ruleName: string
	readonly groupKey: string | null
	readonly signalType: AlertSignalType
	readonly severity: AlertSeverity
	readonly comparator: AlertComparator
	readonly threshold: number
	readonly thresholdUpper?: number | null
	readonly eventType: AlertEventType
	readonly incidentId: string | null
	readonly incidentStatus: string
	readonly dedupeKey: string
	readonly windowMinutes: number
	readonly value: number | null
	readonly sampleCount: number | null
	/** What happened in the sender's own words; signal types that carry one show it as the summary. */
	readonly detail?: string | null
	/** Names what was measured when `signalType` alone would name it wrongly. */
	readonly signalDisplay?: SignalDisplay | null
	readonly linkUrl: string
	/**
	 * Epoch ms fixed when the notification was queued, sent as `sentAt`: every attempt of one
	 * `deliveryKey` then has the same body, which a receiver binding its idempotency key to the body needs.
	 */
	readonly occurredAtMs: number
	/**
	 * Triage-escalation extension: merged into the outbound JSON payload (and
	 * flips its eventType to "escalation") so a customer's agent/webhook gets
	 * the full triage context — severity, summary, suspected cause, evidence.
	 * Chat-style destinations still render from the alert-shaped fields above.
	 */
	readonly escalation?: Record<string, unknown>
}

export interface NotificationDispatcherApi {
	readonly dispatch: (
		orgId: OrgId,
		destinationIds: ReadonlyArray<AlertDestinationId>,
		context: NotificationRequest,
	) => Effect.Effect<{
		readonly delivered: number
		readonly failed: number
		/** Of `delivered`, the destinations that chose to send nothing. Absent when none did. */
		readonly skipped?: number
		readonly destinations: ReadonlyArray<NotificationDestinationResult>
	}>
}

/** Every failure this path can catch collapses to the same per-destination row. */
const failedResult = (
	row: AlertDestinationRow,
	error: { readonly message: string },
): Effect.Effect<NotificationDestinationResult> =>
	Effect.succeed({
		destinationId: row.id,
		destinationName: row.name,
		status: "failed",
		error: error.message,
	})

export interface NotificationDestinationResult {
	readonly destinationId: AlertDestinationId
	readonly destinationName: string | null
	readonly status: "delivered" | "failed" | "disabled" | "missing"
	readonly error: string | null
	/** A `delivered` destination that chose to send nothing: nobody received this one there. */
	readonly skipped?: true
}

/*
 * Hoisted out of the class options with an explicit annotation so the
 * `NotificationDispatcher.of(...)` return does not create a circular
 * inference through the class's own base expression.
 */
const make: Effect.Effect<
	NotificationDispatcherApi,
	NotificationDispatchError,
	| Database
	| Env
	| EmailService
	| ChatAlertPoster
	| LinearIssueTracker
	| HttpClient.HttpClient
	| OrgProductService
> = Effect.gen(function* () {
	const database = yield* Database
	const httpClient = yield* HttpClient.HttpClient
	const env = yield* Env
	const email = yield* EmailService
	const chatAlertPoster = yield* ChatAlertPoster
	const linear = yield* LinearIssueTracker
	const runtime = yield* AlertRuntime
	const orgProduct = yield* OrgProductService

	const keyring = yield* secretKeyringFromEnv(env, (message) => new NotificationDispatchError({ message }))
	const sendLedger = makeDeliverySendLedger(
		makeDbExecute(database, "NotificationDispatcher", makePersistenceError),
	)

	const dispatchOne = Effect.fn("NotificationDispatcher.dispatchOne")(function* (
		row: AlertDestinationRow,
		request: NotificationRequest,
	) {
		yield* Effect.annotateCurrentSpan({
			"maple.destination.id": row.id,
			"maple.destination.type": row.type,
		})
		const ledgerTarget = {
			orgId: row.orgId,
			destinationId: row.id,
			deliveryKeys: [request.deliveryKey],
		} as const
		const recorded = (yield* sendLedger.sentFor(ledgerTarget)).get(request.deliveryKey)
		if (recorded !== undefined) {
			yield* Effect.annotateCurrentSpan({
				"maple.delivery.ledger_hit": true,
				"maple.delivery.outcome": "delivered",
			})
			return ledgerResult(recorded)
		}
		const attemptedAt = yield* runtime.now
		const hydrated = yield* hydrateDestinationRow(row, keyring, {
			onPublicConfigInvalid: () =>
				new NotificationDispatchError({ message: "Stored destination config is invalid" }),
			onDecryptFailure: () =>
				new NotificationDispatchError({ message: "Failed to decrypt destination secret" }),
			onSecretConfigInvalid: () =>
				new NotificationDispatchError({ message: "Stored destination secret is invalid" }),
		})
		const context: DispatchContext = {
			destination: row,
			publicConfig: hydrated.publicConfig,
			secretConfig: hydrated.secretConfig,
			deliveryKey: request.deliveryKey,
			ruleId: request.ruleId,
			ruleName: request.ruleName,
			groupKey: request.groupKey,
			signalType: request.signalType,
			severity: request.severity,
			comparator: request.comparator,
			threshold: request.threshold,
			thresholdUpper: request.thresholdUpper ?? null,
			eventType: request.eventType,
			incidentId: request.incidentId,
			incidentStatus: request.incidentStatus,
			dedupeKey: request.dedupeKey,
			windowMinutes: request.windowMinutes,
			value: request.value,
			sampleCount: request.sampleCount,
			detail: request.detail ?? null,
			signalDisplay: request.signalDisplay ?? null,
		}
		// Links are composed on Maple's dashboard; a product's org opens them in its own app, and its
		// emails carry the product's name.
		const links = yield* orgProduct.links(row.orgId)
		const linkUrl = rebaseAppUrl(request.linkUrl, env.MAPLE_APP_BASE_URL, links.baseUrl)
		// Every request here is an error issue or its escalation, which no alert incident or rule page has.
		const chatUrl = linkUrl
		const payloadJson = yield* encodeJson({
			eventType: request.escalation ? "escalation" : request.eventType,
			...(request.escalation ? { escalation: request.escalation } : undefined),
			incidentId: request.incidentId,
			incidentStatus: request.incidentStatus,
			dedupeKey: request.dedupeKey,
			rule: {
				id: request.ruleId,
				name: request.ruleName,
				signalType: request.signalType,
				severity: request.severity,
				groupKey: request.groupKey,
				comparator: request.comparator,
				threshold: request.threshold,
				thresholdUpper: request.thresholdUpper ?? null,
				windowMinutes: request.windowMinutes,
			},
			observed: {
				value: request.value,
				sampleCount: request.sampleCount,
			},
			...(request.detail != null ? { detail: request.detail } : undefined),
			linkUrl,
			chatUrl,
			sentAt: DateTime.formatIso(DateTime.makeUnsafe(request.occurredAtMs)),
		}).pipe(
			Effect.mapError(
				(cause) =>
					new NotificationDispatchError({
						message: "Failed to encode notification payload",
						cause,
					}),
			),
		)
		const result = yield* dispatchDeliveryImpl(
			context,
			payloadJson,
			runtime.deliveryTimeoutMs(),
			linkUrl,
			chatUrl,
			{
				sendEmail: emailDeliverySender(email, links.fromName),
				brand: emailBrandOf(links),
				postChatAlert: chatAlertPoster.post,
				linear,
			},
		).pipe(
			Effect.provideService(HttpClient.HttpClient, httpClient),
			Effect.tapError(() => Effect.annotateCurrentSpan({ "maple.delivery.outcome": "failed" })),
		)
		// Nothing was sent, so there is nothing a retry could repeat: it asks the destination again.
		if (result.skipped === true) {
			yield* Effect.annotateCurrentSpan({ "maple.delivery.outcome": "skipped" })
			return result
		}
		// No all-clear follows these notices, so a late send needs none.
		const sentAt = yield* runtime.now
		yield* sendLedger.recordSent(ledgerTarget, { attemptedAt, sentAt, resolveIfLate: false }, result)
		yield* Effect.annotateCurrentSpan({
			"maple.delivery.outcome": "delivered",
			...(result.responseCode != null
				? { "http.response.status_code": result.responseCode }
				: undefined),
		})
		return result
	})

	const dispatch: NotificationDispatcherApi["dispatch"] = Effect.fn("NotificationDispatcher.dispatch")(
		function* (
			orgId: OrgId,
			destinationIds: ReadonlyArray<AlertDestinationId>,
			context: NotificationRequest,
		) {
			if (destinationIds.length === 0) return { delivered: 0, failed: 0, destinations: [] }

			const rowsOption = yield* database
				.execute((db) =>
					db.run(
						PG.from(AlertDestinations)
							.select()
							.where(($) => [$.orgId.eq(orgId), $.id.in_(...destinationIds)]),
					),
				)
				.pipe(
					Effect.tapError((error) =>
						Effect.logError("NotificationDispatcher: failed to load destinations").pipe(
							Effect.annotateLogs({ orgId, message: error.message }),
						),
					),
					Effect.asSome,
					// A failed lookup must not masquerade as "these destinations do
					// not exist": "missing" is terminal to every consumer (escalation
					// outbox, error policies), while "failed" keeps their retry
					// machinery in play for what is a transient database error.
					Effect.catchTag("@maple/backend/lib/DatabaseError", () => Effect.succeedNone),
				)

			if (Option.isNone(rowsOption)) {
				return {
					delivered: 0,
					failed: destinationIds.length,
					destinations: Arr.map(destinationIds, (destinationId): NotificationDestinationResult => ({
						destinationId,
						destinationName: null,
						status: "failed",
						error: "destination_lookup_failed",
					})),
				}
			}

			const rowsById = new Map(Arr.map(rowsOption.value, (row) => [row.id, row]))
			const results = yield* Effect.forEach(
				destinationIds,
				(destinationId) => {
					const row = rowsById.get(destinationId)
					if (!row) {
						return Effect.succeed<NotificationDestinationResult>({
							destinationId,
							destinationName: null,
							status: "missing",
							error: "destination_missing",
						})
					}
					if (!row.enabled) {
						return Effect.succeed<NotificationDestinationResult>({
							destinationId,
							destinationName: row.name,
							status: "disabled",
							error: "destination_disabled",
						})
					}
					return dispatchOne(row, context).pipe(
						Effect.map((result): NotificationDestinationResult => ({
							destinationId: row.id,
							destinationName: row.name,
							status: "delivered",
							error: null,
							...(result.skipped === true ? { skipped: true as const } : undefined),
						})),
						Effect.tapError((error) =>
							Effect.logError("NotificationDispatcher: delivery failed").pipe(
								Effect.annotateLogs({
									orgId,
									destinationId: row.id,
									destinationType: row.type,
									message: error instanceof Error ? error.message : String(error),
								}),
							),
						),
						// Every failure reports the same way here: the delivery error classes exist
						// to drive the queue's retry decision, which this path does not run.
						Effect.catch((error) => failedResult(row, error)),
					)
				},
				{ concurrency: NOTIFICATION_DELIVERY_CONCURRENCY },
			)

			const skipped = Arr.filter(results, (result) => result.skipped === true).length
			return {
				delivered: Arr.filter(results, (result) => result.status === "delivered").length,
				failed: Arr.filter(results, (result) => result.status === "failed").length,
				...(skipped > 0 ? { skipped } : undefined),
				destinations: results,
			}
		},
	)

	return NotificationDispatcher.of({ dispatch })
})

export class NotificationDispatcher extends Context.Service<
	NotificationDispatcher,
	NotificationDispatcherApi
>()("@maple/backend/services/NotificationDispatcher", { make }) {
	// The chat poster is self-provided (it needs only what every caller already
	// supplies) so wiring stays unchanged in app.ts and the alerting worker.
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(ChatAlertPoster.layer),
		Layer.provide(EmailService.layer),
		Layer.provide(LinearIssueTracker.layer),
		Layer.provide(OrgProductService.layer),
	)
}
