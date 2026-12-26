// Sends one batch to the ingest gateway and says what came of it. Every outcome is a value: each one
// means something different for the import, and none is an error of the poller.

import { Array as Arr, Duration, Effect, Number as Num, Option, Schema } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { summarizeUpstreamBody } from "@maple/backend-core/ingest/upstream-body"
import type { GatewayRequest } from "./otlp"

const REQUEST_TIMEOUT = Duration.seconds(60)
const BODY_TIMEOUT = Duration.seconds(10)
/** When a busy gateway does not say how long to wait. */
const BUSY_WAIT_MS = 30_000

/** A key it does not know yet, a route it does not have, or a request that took too long. */
const NOT_ABOUT_THE_DATA = [401, 403, 404, 408]

export type GatewayAnswer =
	/** Taken. `refused` records of it were not. */
	| { readonly _tag: "Taken"; readonly refused: number }
	/** The trial or plan takes no more. */
	| { readonly _tag: "OverLimit" }
	| { readonly _tag: "Busy"; readonly waitMs: number }
	/** `isRefusal`: the gateway read the data and did not take it, so sending the same again will not help. */
	| { readonly _tag: "Failed"; readonly message: string; readonly isRefusal: boolean }

/** What the endpoints answer with a 200: OTLP names what it could not take, the event endpoints what they took. */
const Answer = Schema.fromJsonString(
	Schema.Struct({
		accepted: Schema.optionalKey(Schema.Number),
		partialSuccess: Schema.optionalKey(
			Schema.NullOr(
				Schema.Struct({
					rejectedLogRecords: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])),
					rejectedSpans: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])),
					rejectedDataPoints: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])),
				}),
			),
		),
	}),
)
const decodeAnswer = Schema.decodeUnknownOption(Answer)

const refusedIn = (body: string, sent: number): number =>
	Option.match(decodeAnswer(body), {
		onNone: () => 0,
		onSome: ({ accepted, partialSuccess }) => {
			if (accepted !== undefined) return Num.subtract(sent, accepted)
			const rejected =
				partialSuccess?.rejectedLogRecords ??
				partialSuccess?.rejectedSpans ??
				partialSuccess?.rejectedDataPoints ??
				0
			return Number(rejected)
		},
	})

const retryAfterMs = (headers: Readonly<Record<string, string>>): number => {
	const seconds = Number(headers["retry-after"])
	return seconds > 0 ? Num.multiply(seconds, 1000) : BUSY_WAIT_MS
}

const gzip = (bytes: Uint8Array<ArrayBuffer>) =>
	Effect.promise(async () => {
		const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"))
		return new Uint8Array(await new Response(stream).arrayBuffer())
	})

export const sendToGateway = Effect.fn("MigrationImport.sendToGateway")(function* (
	client: HttpClient.HttpClient,
	gateway: { readonly baseUrl: string; readonly ingestKey: string },
	request: GatewayRequest,
) {
	// The gateway unpacks gzip on the OTLP paths only.
	const isGzipped = request.contentType === "application/json"
	const bytes = new TextEncoder().encode(request.body)
	const body = isGzipped ? yield* gzip(bytes) : bytes
	yield* Effect.annotateCurrentSpan({
		"maple.ingest.path": request.path,
		"maple.ingest.records": request.records,
		"maple.ingest.body_bytes": bytes.byteLength,
		"maple.ingest.sent_bytes": body.byteLength,
	})
	const answer = yield* client
		.execute(
			HttpClientRequest.post(`${gateway.baseUrl}${request.path}`, {
				headers: isGzipped ? { "content-encoding": "gzip" } : {},
			}).pipe(
				HttpClientRequest.bearerToken(gateway.ingestKey),
				HttpClientRequest.bodyUint8Array(body, request.contentType),
			),
		)
		.pipe(
			Effect.timeout(REQUEST_TIMEOUT),
			Effect.annotateSpans({
				"peer.service": "ingest",
				"server.address": new URL(gateway.baseUrl).hostname,
			}),
			Effect.flatMap((response) =>
				Effect.map(
					// With a 200 the gateway has the data, also when its answer gets lost: sent again,
					// all of it would be there twice.
					response.text.pipe(
						Effect.timeout(BODY_TIMEOUT),
						Effect.orElseSucceed(() => ""),
					),
					(text): GatewayAnswer => {
						const { status, headers } = response
						if (status < 300) return { _tag: "Taken", refused: refusedIn(text, request.records) }
						if (status === 402) return { _tag: "OverLimit" }
						if (status === 429) return { _tag: "Busy", waitMs: retryAfterMs(headers) }
						return {
							_tag: "Failed",
							message: `${status}: ${summarizeUpstreamBody(text, headers)}`,
							isRefusal: status < 500 && !Arr.contains(NOT_ABOUT_THE_DATA, status),
						}
					},
				),
			),
			Effect.catch((error) =>
				Effect.succeed<GatewayAnswer>({
					_tag: "Failed",
					message: error.message,
					isRefusal: false,
				}),
			),
		)
	yield* Effect.annotateCurrentSpan({
		"maple.ingest.outcome": answer._tag,
		"maple.ingest.refused_records": answer._tag === "Taken" ? answer.refused : 0,
	})
	return answer
})
