import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { HttpServerRequest } from "effect/http"
import { readBoundedText } from "./bounded-body"

const encoder = new TextEncoder()

/** A POST whose body arrives in the given chunks, with no declared length. */
const chunked = (chunks: ReadonlyArray<Uint8Array>, headers: Record<string, string> = {}) =>
	HttpServerRequest.fromWeb(new Request("http://api.localhost/hook", streamingInit(headers, chunks)))

/**
 * A streamed POST. Node needs `duplex: "half"` for a stream body, a key the Workers
 * `RequestInit` type does not declare, so the init is built apart from the call.
 */
function streamingInit(headers: HeadersInit, chunks: ReadonlyArray<Uint8Array>) {
	const init = {
		method: "POST",
		headers,
		body: new ReadableStream<Uint8Array>({
			start: (controller) => {
				for (const chunk of chunks) controller.enqueue(chunk)
				controller.close()
			},
		}),
		duplex: "half",
	}
	return init
}

describe("readBoundedText", () => {
	it.effect("refuses a body one byte over the limit, declared or streamed", () =>
		Effect.gen(function* () {
			const body = encoder.encode("0123456789")
			const streamed = yield* readBoundedText(chunked([body.subarray(0, 5), body.subarray(5)]), 9).pipe(
				Effect.flip,
			)
			assert.strictEqual(streamed._tag, "@maple/backend/http/RequestBodyTooLargeError")
			const declared = yield* readBoundedText(chunked([], { "content-length": "10" }), 9).pipe(
				Effect.flip,
			)
			assert.strictEqual(declared._tag, "@maple/backend/http/RequestBodyTooLargeError")
		}),
	)
})
