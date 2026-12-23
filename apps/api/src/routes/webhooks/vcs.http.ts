import { HttpRouter, type HttpServerRequest } from "effect/http"
import { Number as Num, Array as Arr, Effect, Result, Schema } from "effect"
import type { DatabaseError } from "@maple/backend-platform/DatabaseLive"
import { readBoundedText } from "@maple/backend-platform/http/bounded-body"
import type { VcsProviderClient } from "@maple/backend-vcs/VcsProviderClient"
import { VcsProviderRegistry } from "@maple/backend-vcs/VcsProviderRegistry"
import { VcsSyncQueue } from "@maple/backend-vcs/VcsSyncQueue"
import { VcsWebhookDedupeService } from "@maple/backend-vcs/VcsWebhookDedupeService"
import { textResponse } from "./responses"

/**
 * In-memory sentinels: let the span exit Error while the HTTP layer returns a
 * 5xx. Failed immediately after the span annotation, then caught outside the
 * span (never serialized).
 */
class EnqueueFailure extends Schema.TaggedError<EnqueueFailure>()(
	"@maple/api/routes/VcsWebhookEnqueueFailure",
	{ message: Schema.String },
) {}

class DedupeUnavailable extends Schema.TaggedError<DedupeUnavailable>()(
	"@maple/api/routes/VcsWebhookDedupeUnavailable",
	{ message: Schema.String },
) {}

// Public webhook receiver, one static route per registered provider
// (`/api/integrations/<provider>/webhook`). Generic pipeline: the provider
// verifies the signature + maps the event to jobs; this router just enqueues
// and returns 202. NOT behind auth — authenticity comes from the provider's
// signature check.

/** GitHub does not deliver payloads over 25 MB, so a larger body is never a real delivery. */
export const VCS_WEBHOOK_MAX_BYTES = Num.multiply(Num.multiply(25, 1024), 1024)

export const VcsWebhookRouter = HttpRouter.use((router) =>
	Effect.gen(function* () {
		const registry = yield* VcsProviderRegistry
		const queue = yield* VcsSyncQueue
		const dedupe = yield* VcsWebhookDedupeService

		const makeHandler =
			(provider: VcsProviderClient, route: string) => (req: HttpServerRequest.HttpServerRequest) => {
				return Effect.gen(function* () {
					const deliveryId = (req.headers as Record<string, string | undefined>)[
						"x-github-delivery"
					]
					yield* Effect.annotateCurrentSpan({
						"http.request.method": req.method,
						"http.route": route,
						...(deliveryId ? { "vcs.webhook.delivery_id": deliveryId } : undefined),
					})

					const rejected = (status: number, reason: string, body: string) =>
						Effect.annotateCurrentSpan({
							"http.response.status_code": status,
							"vcs.webhook.outcome": "rejected",
							"vcs.webhook.reason": reason,
						}).pipe(Effect.as(textResponse(body, status)))

					const headers = req.headers as Record<string, string | undefined>
					// Refused before the body is read: nothing unsigned or oversized is buffered.
					if (!headers[provider.webhookSignatureHeader]) {
						return yield* rejected(401, "missing_signature", "Missing webhook signature")
					}
					const read = yield* Effect.result(readBoundedText(req, VCS_WEBHOOK_MAX_BYTES))
					if (Result.isFailure(read)) {
						return read.failure._tag === "@maple/backend/http/RequestBodyTooLargeError"
							? yield* rejected(413, "body_too_large", "Request body too large")
							: yield* rejected(400, "unreadable_body", "Unreadable request body")
					}
					if (read.success.length === 0) {
						yield* Effect.logInfo("[VCS] webhook rejected: empty request body")
						return yield* rejected(400, "empty_body", "Missing request body")
					}

					return yield* provider.webhookToJobs({ headers, rawBody: read.success }).pipe(
						Effect.flatMap((jobs) => {
							if (jobs.length === 0) {
								return Effect.annotateCurrentSpan({
									"http.response.status_code": 202,
									"vcs.webhook.outcome": "handled",
									"vcs.webhook.jobs_enqueued": 0,
								}).pipe(Effect.as(textResponse("accepted", 202)))
							}
							// Fails closed: with the receipt store down the route answers 503 and enqueues
							// nothing, so GitHub marks the delivery failed and it can be redelivered later.
							const delivery = {
								rawBody: read.success,
								auditDeliveryId: Arr.some(jobs, (job) => job.kind === "audit-event")
									? deliveryId
									: undefined,
							}
							return dedupe.claim(provider.id, delivery).pipe(
								Effect.flatMap((claimed) => {
									if (claimed._tag === "duplicate") {
										return Effect.annotateCurrentSpan({
											"http.response.status_code": 200,
											"vcs.webhook.outcome": "duplicate",
											"vcs.webhook.jobs_enqueued": 0,
										}).pipe(Effect.as(textResponse("duplicate", 200)))
									}
									const keyed = Arr.map(jobs, (job) =>
										job.kind === "audit-event"
											? { ...job, replayKeys: claimed.keys }
											: job,
									)
									const logClaimError = (message: string) => (error: DatabaseError) =>
										Effect.logWarning(message).pipe(
											Effect.annotateLogs({
												provider: provider.id,
												error: error.message,
											}),
										)
									return queue.sendBatch(keyed).pipe(
										// A failed enqueue gives the claim back so the sender's retry goes through.
										Effect.tapError(() =>
											dedupe
												.release(provider.id, claimed.keys)
												.pipe(
													Effect.tapError(
														logClaimError(
															"[VCS] failed to release webhook claim after enqueue error",
														),
													),
													Effect.ignore,
												),
										),
										// An unconfirmed claim still blocks replays until its lease runs out.
										Effect.tap(() =>
											dedupe
												.confirm(provider.id, claimed.keys)
												.pipe(
													Effect.tapError(
														logClaimError(
															"[VCS] failed to confirm webhook delivery after enqueue",
														),
													),
													Effect.ignore,
												),
										),
										Effect.flatMap(() =>
											Effect.annotateCurrentSpan({
												"http.response.status_code": 202,
												"vcs.webhook.outcome": "handled",
												"vcs.webhook.jobs_enqueued": jobs.length,
											}),
										),
										Effect.as(textResponse("accepted", 202)),
									)
								}),
							)
						}),
						Effect.catchTags({
							"@maple/http/errors/VcsWebhookSignatureError": (error) =>
								Effect.annotateCurrentSpan({
									"http.response.status_code": 401,
									"error.type": error._tag,
									"vcs.webhook.outcome": "rejected",
									"vcs.webhook.reason": "signature_rejected",
								}).pipe(Effect.as(textResponse(error.message, 401))),
							"@maple/http/errors/VcsWebhookParseError": (error) =>
								Effect.annotateCurrentSpan({
									"http.response.status_code": 400,
									"error.type": error._tag,
									"vcs.webhook.outcome": "rejected",
									"vcs.webhook.reason": "parse_rejected",
								}).pipe(Effect.as(textResponse(error.message, 400))),
							"@maple/backend/lib/DatabaseError": (error) =>
								Effect.annotateCurrentSpan({
									"http.response.status_code": 503,
									"error.type": error._tag,
									"vcs.webhook.outcome": "failed",
									"vcs.webhook.reason": "dedupe_unavailable",
								}).pipe(
									Effect.flatMap(() =>
										Effect.logError("[VCS] webhook dedupe persistence failed").pipe(
											Effect.annotateLogs({ error: error.message }),
										),
									),
									Effect.flatMap(() =>
										Effect.fail(new DedupeUnavailable({ message: error.message })),
									),
								),
							// Annotate + fail so the span exits Error; caught below for the 500 body.
							"@maple/http/errors/VcsQueueError": (error) =>
								Effect.annotateCurrentSpan({
									"http.response.status_code": 500,
									"error.type": error._tag,
									"vcs.webhook.outcome": "failed",
									"vcs.webhook.reason": "enqueue_failed",
								}).pipe(
									Effect.flatMap(() =>
										Effect.logError("[VCS] failed to enqueue webhook jobs").pipe(
											Effect.annotateLogs({ error: error.message }),
										),
									),
									Effect.flatMap(() =>
										Effect.fail(new EnqueueFailure({ message: error.message })),
									),
								),
						}),
					)
				}).pipe(
					// Span status comes from the Effect exit, not an attribute — a rejection
					// that returns a response exits Ok, and only the enqueue failure below
					// propagates far enough to mark this span Error. Do NOT hand-stamp an
					// `otel.status_code` attribute here: this SDK never reads it (that
					// spelling is load-bearing only in the Rust gateway's tracing bridge), so
					// it is dead weight that reads as authoritative.
					Effect.withSpan("VcsWebhook.receive", {
						attributes: { "vcs.provider": provider.id },
					}),
					// Catch OUTSIDE the span so the span exits Error but HTTP gets a 5xx.
					Effect.catchTags({
						"@maple/api/routes/VcsWebhookEnqueueFailure": () =>
							Effect.succeed(textResponse("enqueue failed", 500)),
						"@maple/api/routes/VcsWebhookDedupeUnavailable": () =>
							Effect.succeed(textResponse("Webhook service unavailable", 503)),
					}),
				)
			}

		yield* Effect.forEach(
			registry.ids,
			(id) =>
				registry
					.resolve(id)
					.pipe(
						Effect.flatMap((provider) =>
							router.add(
								"POST",
								`/api/integrations/${id}/webhook`,
								makeHandler(provider, `/api/integrations/${id}/webhook`),
							),
						),
					),
			{ discard: true },
		)
	}),
)
