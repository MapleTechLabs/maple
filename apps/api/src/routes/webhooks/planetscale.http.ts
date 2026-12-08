import { Headers, HttpRouter, type HttpServerRequest } from "effect/http"
import { OrgId } from "@maple/domain/http"
import { Clock, Effect, Option, Result, Schema } from "effect"
import { readBoundedText } from "@maple/backend/http/bounded-body"
import { PlanetScaleConnectionService } from "@maple/backend/services/integrations/PlanetScaleConnectionService"
import { PlanetScaleWebhookService } from "@maple/backend/services/integrations/PlanetScaleWebhookService"
import {
	checkPlanetScaleWebhookTimestamp,
	classifyPlanetScaleEvent,
	decodePlanetScaleWebhookPayload,
	projectPlanetScaleWebhookEvent,
	verifyPlanetScaleSignature,
} from "@maple/backend/services/integrations/planetscale/webhook-events"
import {
	MAX_PLANETSCALE_WEBHOOK_QUEUE_BYTES,
	PlanetScaleWebhookQueue,
	preparePlanetScaleWebhookJob,
} from "@maple/backend/services/integrations/planetscale/PlanetScaleWebhookQueue"
import { textResponse } from "./responses"

// Public PlanetScale webhook receiver. NOT behind auth — authenticity comes
// from the HMAC secret PlanetScale generated for the webhook Maple registered on
// the payload's database (`X-PlanetScale-Signature`, SHA-256 hex of the raw body).
// The connection id in the path resolves which org the delivery belongs to.
//
// Health events (OOM, storage thresholds, anomalies) become kind="integration"
// triage issues through a durable queue; lifecycle events use the same queue for
// timeline persistence. Ignore/log events are acknowledged inline. Queue failures return 503.

const ROUTE = "/api/integrations/planetscale/webhook/:connectionId"

/** A delivery is a few kilobytes; this is read before the signature can be checked. */
const PLANETSCALE_WEBHOOK_MAX_BYTES = 1024 * 1024

const decodeOrgIdSync = Schema.decodeUnknownSync(OrgId)

/** The one field read before the signature is verified. */
const decodeWebhookDatabase = Schema.decodeUnknownEffect(
	Schema.fromJsonString(Schema.Struct({ database: Schema.optionalKey(Schema.NullOr(Schema.String)) })),
)

class PlanetScaleWebhookUnavailable extends Schema.TaggedError<PlanetScaleWebhookUnavailable>()(
	"@maple/api/routes/PlanetScaleWebhookUnavailable",
	{ message: Schema.String },
) {}

export const PlanetScaleWebhookRouter = HttpRouter.use((router) =>
	Effect.gen(function* () {
		const connections = yield* PlanetScaleConnectionService
		const webhooks = yield* PlanetScaleWebhookService
		const webhookQueue = yield* PlanetScaleWebhookQueue

		const handle = Effect.fn("PlanetScaleWebhook.receive")(function* (
			req: HttpServerRequest.HttpServerRequest,
		) {
			const params = yield* HttpRouter.params
			const connectionId = params.connectionId ?? ""
			yield* Effect.annotateCurrentSpan({
				"http.request.method": req.method,
				"http.route": ROUTE,
			})

			const reject = (status: number, reason: string, body: string) =>
				Effect.annotateCurrentSpan({
					"http.response.status_code": status,
					"maple.planetscale.webhook.outcome": "rejected",
					"maple.planetscale.webhook.reason": reason,
				}).pipe(Effect.as(textResponse(body, status)))

			const unavailable = (
				reason: string,
				body: string,
			): Effect.Effect<never, PlanetScaleWebhookUnavailable> =>
				Effect.gen(function* () {
					yield* Effect.annotateCurrentSpan({
						"http.response.status_code": 503,
						"error.type": "@maple/api/routes/PlanetScaleWebhookUnavailable",
						"maple.planetscale.webhook.outcome": "enqueue_failed",
						"maple.planetscale.webhook.reason": reason,
					})
					return yield* new PlanetScaleWebhookUnavailable({ message: body })
				})

			if (connectionId.length === 0) {
				return yield* reject(404, "missing_connection", "Unknown webhook endpoint")
			}

			const connection = yield* connections.loadConnectionById(connectionId)
			if (connection === null) {
				return yield* reject(404, "unknown_connection", "Unknown webhook endpoint")
			}
			yield* Effect.annotateCurrentSpan({ orgId: connection.orgId })
			const orgId = decodeOrgIdSync(connection.orgId)

			// An unsigned delivery is refused before its body is read.
			const signature = Option.getOrUndefined(Headers.get(req.headers, "x-planetscale-signature"))
			if (signature === undefined) {
				return yield* reject(401, "signature_rejected", "Invalid signature")
			}
			const read = yield* Effect.result(readBoundedText(req, PLANETSCALE_WEBHOOK_MAX_BYTES))
			if (Result.isFailure(read)) {
				return read.failure._tag === "@maple/backend/http/RequestBodyTooLargeError"
					? yield* reject(413, "body_too_large", "Request body too large")
					: yield* reject(400, "unreadable_body", "Unreadable request body")
			}
			const rawBody = read.success
			if (rawBody.length === 0) {
				return yield* reject(400, "empty_body", "Missing request body")
			}

			// Each database's webhook has its own secret. Only the database name is read before
			// the signature is checked, to pick the secret it must match.
			const target = yield* decodeWebhookDatabase(rawBody).pipe(Effect.option)
			const secret = Option.isNone(target)
				? null
				: yield* webhooks.secretFor(orgId, target.value.database ?? "")
			if (secret === null || !verifyPlanetScaleSignature(rawBody, secret, signature)) {
				return yield* reject(401, "signature_rejected", "Invalid signature")
			}

			const payloadResult = yield* decodePlanetScaleWebhookPayload(rawBody).pipe(
				// Log which field failed to decode — this is a public endpoint and
				// "Unrecognized payload" alone is undebuggable.
				Effect.tapError((error) =>
					Effect.logInfo("PlanetScale webhook payload failed to decode").pipe(
						Effect.annotateLogs({ connectionId, orgId: connection.orgId, error: String(error) }),
					),
				),
				Effect.option,
			)
			if (Option.isNone(payloadResult)) {
				return yield* reject(400, "parse_rejected", "Unrecognized payload")
			}
			const payload = payloadResult.value
			const now = yield* Clock.currentTimeMillis
			// Reject missing or stale timestamps with 400 (permanent client error, never 5xx)
			// so captured deliveries cannot be replayed past the 90-day receipt window or without
			// a signed timestamp (which would bypass receipt dedupe via a fresh `receivedAt`).
			const timestampCheck = checkPlanetScaleWebhookTimestamp(payload, now)
			if (timestampCheck._tag === "missing") {
				return yield* reject(400, "missing_timestamp", "Missing or invalid webhook timestamp")
			}
			if (timestampCheck._tag === "stale") {
				return yield* reject(400, "stale_timestamp", "Webhook timestamp outside tolerance")
			}

			// Events switched off: acknowledged so PlanetScale stops retrying, and dropped.
			if (!connection.eventsEnabled) {
				yield* Effect.annotateCurrentSpan({
					"http.response.status_code": 200,
					"maple.planetscale.webhook.outcome": "dropped",
					"maple.planetscale.webhook.reason": "events_off",
				})
				return textResponse("ok", 200)
			}

			const classified = classifyPlanetScaleEvent(payload.event)
			yield* Effect.annotateCurrentSpan({
				"maple.planetscale.webhook.event": payload.event,
				"maple.planetscale.webhook.database": payload.database ?? "",
				"maple.planetscale.webhook.action": classified.action,
			})

			if (classified.action !== "issue" && classified.action !== "timeline") {
				if (classified.action !== "test")
					yield* Effect.logInfo("PlanetScale webhook lifecycle event acknowledged").pipe(
						Effect.annotateLogs({ orgId: connection.orgId, event: payload.event }),
					)
				yield* Effect.annotateCurrentSpan({
					"http.response.status_code": 200,
					"maple.planetscale.webhook.outcome": "handled",
				})
				return textResponse("ok", 200)
			}
			const event = yield* Effect.fromResult(
				projectPlanetScaleWebhookEvent({
					orgId,
					connectionId,
					payload,
					receivedAt: now,
				}),
			)
			const job = {
				kind: "planetscale-webhook" as const,
				orgId,
				connectionId,
				receivedAt: now,
				event,
			}
			const prepared = preparePlanetScaleWebhookJob(job)
			if (prepared.byteLength > MAX_PLANETSCALE_WEBHOOK_QUEUE_BYTES)
				return yield* reject(
					413,
					"queue_message_too_large",
					"Webhook payload exceeds the durable queue limit",
				)
			const enqueued = yield* webhookQueue.send(prepared).pipe(
				Effect.tapError((error) =>
					Effect.logError("PlanetScale webhook enqueue failed").pipe(
						Effect.annotateLogs({
							orgId: connection.orgId,
							connectionId,
							event: payload.event,
							error: error.message,
						}),
					),
				),
				Effect.option,
			)
			if (Option.isNone(enqueued)) {
				return yield* unavailable("queue_unavailable", "Webhook queue unavailable")
			}
			yield* Effect.logInfo("PlanetScale webhook event enqueued").pipe(
				Effect.annotateLogs({
					orgId: connection.orgId,
					connectionId,
					event: payload.event,
				}),
			)

			yield* Effect.annotateCurrentSpan({
				"http.response.status_code": 202,
				"maple.planetscale.webhook.outcome": "handled",
			})
			return textResponse("accepted", 202)
		})

		yield* router.add("POST", ROUTE, (req) =>
			handle(req).pipe(
				Effect.catchTags({
					"@maple/backend/planetscale/PlanetScaleWebhookProjectionInvalid": (error) =>
						Effect.logWarning(error.message).pipe(
							Effect.annotateLogs({ errorTag: error._tag, cause: error.cause }),
							Effect.as(textResponse(error._tag, 400)),
						),
					"@maple/api/routes/PlanetScaleWebhookUnavailable": ({ message }) =>
						Effect.succeed(textResponse(message, 503)),
					"@maple/http/errors/IntegrationsPersistenceError": (error) =>
						Effect.logError("PlanetScale webhook persistence failed").pipe(
							Effect.annotateLogs({ message: error.message }),
							Effect.as(textResponse("Webhook service unavailable", 503)),
						),
				}),
			),
		)
	}),
)
