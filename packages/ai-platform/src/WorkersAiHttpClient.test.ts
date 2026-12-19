/**
 * The Workers AI shim — the seam that decides whether a model call is keyless and neuron-billed
 * (the binding's `run`) or a REST request against `api.cloudflare.com` with an API token.
 *
 * That distinction is invisible in types and silent at runtime: when the binding isn't recognised
 * the upstream provider just falls through to REST with `BINDING_PLACEHOLDER` credentials and 401s
 * at the *end* of a turn. Worth pinning, especially since prod attaches an AI Gateway resource
 * while local dev declares a plain `ai` binding.
 */
import { describe, it } from "@effect/vitest"
import { assert } from "vitest"
import { Effect } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { workersAiHttpClient } from "./WorkersAiHttpClient"

const WORKERS_AI_URL = "https://api.cloudflare.com/client/v4/accounts/abc123/ai/v1/chat/completions"

/** A client that records what reached it, standing in for the REST fallback. */
const recordingFallback = () => {
	const seen: Array<string> = []
	const client = HttpClient.make((request) => {
		seen.push(request.url)
		return Effect.succeed(HttpClientResponse.fromWeb(request, new Response("fallback")))
	})
	return { client, seen }
}

const jsonRequest = (url: string, body: unknown) =>
	HttpClientRequest.post(url).pipe(HttpClientRequest.bodyJsonUnsafe(body))

describe("workersAiHttpClient", () => {
	it.live("routes a native `ai/run` call through the binding, model from the URL, body intact", () =>
		Effect.gen(function* () {
			const calls: Array<{ model: string; inputs: Record<string, unknown> }> = []
			const binding = {
				run: async (model: string, inputs: Record<string, unknown>) => {
					calls.push({ model, inputs })
					return new Response("{}", { status: 200 })
				},
			}
			const { client, seen } = recordingFallback()

			const response = yield* workersAiHttpClient(client, binding).execute(
				jsonRequest(
					"https://api.cloudflare.com/client/v4/accounts/abc123/ai/run/@cf/cloudflare/clef",
					{
						model: "clef",
						state: "checkout is down",
						questions: { urgent: { type: "noul", instructions: "Is this urgent?" } },
					},
				),
			)

			assert.equal(response.status, 200)
			assert.isEmpty(seen)
			assert.equal(calls[0]?.model, "@cf/cloudflare/clef")
			// Clef's own `model` field is the variant selector, so it stays in the inputs.
			assert.equal(calls[0]?.inputs.model, "clef")
			assert.equal(calls[0]?.inputs.state, "checkout is down")
		}),
	)

	it.live("strips Workers AI's native accounting trailer but keeps every OpenAI chunk", () =>
		Effect.gen(function* () {
			// Found end-to-end, not by types: the binding's `run` streams OpenAI-shaped deltas and then appends
			// one frame of its OWN native accounting, which the upstream provider rejects with
			// "Invalid ... stream event". Because it arrives last, the whole reply streams fine and then
			// the turn dies on the final frame — every chat turn ended in `reason: "error"`.
			const chunk = (payload: string) => `data: ${payload}\n\n`
			const openAiDelta = JSON.stringify({
				choices: [{ delta: { content: "PONG" }, index: 0 }],
				object: "chat.completion.chunk",
			})
			// The `include_usage` chunk also carries `neurons`, so the filter must not eat it: it has
			// `choices` and `object`, which the native trailer does not.
			const usageChunk = JSON.stringify({
				choices: [],
				object: "chat.completion.chunk",
				usage: { prompt_tokens: 10, completion_tokens: 1, neurons: 0.36 },
			})
			const nativeTrailer = JSON.stringify({
				response: "",
				usage: { prompt_tokens: 16804, completion_tokens: 36, neurons: 260.1 },
			})

			const binding = {
				run: async () =>
					new Response(
						new ReadableStream<Uint8Array>({
							start(controller) {
								const encoder = new TextEncoder()
								controller.enqueue(encoder.encode(chunk(openAiDelta)))
								controller.enqueue(encoder.encode(chunk(usageChunk)))
								controller.enqueue(encoder.encode(chunk("[DONE]")))
								controller.enqueue(encoder.encode(chunk(nativeTrailer)))
								controller.close()
							},
						}),
					),
			}
			const { client } = recordingFallback()

			const response = yield* workersAiHttpClient(client, binding).execute(
				jsonRequest(WORKERS_AI_URL, { model: "@cf/test", messages: [] }),
			)
			const body = yield* response.text

			assert.include(body, openAiDelta, "the content delta passes through")
			assert.include(body, usageChunk, "the OpenAI usage chunk is NOT mistaken for the trailer")
			assert.include(body, "[DONE]", "the terminator passes through")
			assert.notInclude(body, "260.1", "the native trailer is dropped")
		}),
	)
})
