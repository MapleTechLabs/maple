/**
 * The transport against a stubbed HTTP client — what a real Slack cannot be asked to reproduce on
 * demand: a 429, a 200 that means failure, and a workspace with no stored token at all.
 */
import { describe, expect, it } from "@effect/vitest"
import { Number as Num, Effect, Layer, Array as Arr, Option } from "effect"

import { HttpClient, HttpClientResponse, type HttpClientRequest } from "effect/http"
import type { InboundMessage } from "../../ingress"
import { ConnectorCredentials, WORKSPACE_CREDENTIALS } from "../../outbound"
import { encodeSlackCredentials } from "./credentials"
import { SLACK_CONNECTOR_ID } from "./id"
import { slackOutbound } from "./outbound"

interface Attempt {
	readonly status: number
	readonly body: string
	readonly headers?: Record<string, string>
}

const CREDENTIALS = encodeSlackCredentials({ bot_token: "xoxb-a-workspaces-own-token" })

/** `null` credentials is a workspace nobody linked — deliberately not `undefined`, which a default
 * parameter would fill back in. */
const stub = (attempts: ReadonlyArray<Attempt>, credentials: string | null = CREDENTIALS) => {
	const seen: Array<HttpClientRequest.HttpClientRequest> = []
	const client = HttpClient.make((request) => {
		const attempt = attempts[Num.ReducerMin.combine(seen.length, attempts.length - 1)] ?? {
			status: 200,
			body: "{}",
		}
		seen.push(request)
		return Effect.succeed(
			HttpClientResponse.fromWeb(
				request,
				new Response(attempt.body, {
					status: attempt.status,
					...Option.match(Option.fromUndefinedOr(attempt.headers), {
						onNone: () => undefined,
						onSome: (headers) => ({ headers }),
					}),
				}),
			),
		)
	})
	const config = new Map<string, string>()
	if (credentials !== null) config.set(WORKSPACE_CREDENTIALS, credentials)
	return {
		seen,
		layer: Layer.mergeAll(
			Layer.succeed(HttpClient.HttpClient)(client),
			Layer.succeed(ConnectorCredentials)(Effect.succeed(config)),
		),
	}
}

const target = { workspaceId: "T1", channelId: "C1", threadId: "1700000000.000100" }

const sentBody = (request: HttpClientRequest.HttpClientRequest): Record<string, unknown> => {
	const body = request.body
	if (body._tag !== "Uint8Array") throw new Error("the request carried no JSON body")
	// SAFETY: the body under test is the one the transport just wrote; a wrong one fails the
	// assertion it feeds rather than escaping as a bad type.
	return JSON.parse(new TextDecoder().decode(body.body)) as Record<string, unknown>
}

const POSTED = '{"ok":true,"channel":"C1","ts":"1700000000.000200"}'

const mention: InboundMessage = {
	type: "message",
	connector: SLACK_CONNECTOR_ID,
	workspaceId: "T1",
	channelId: "C1",
	threadId: "1700000000.000100",
	messageId: "1700000000.000100",
	author: { id: "U1", displayName: "U1", isBot: false },
	text: "why is checkout slow",
	mentionsBot: true,
}

describe("slack transport", () => {
	it.effect("posts with the workspace's own token, in the thread it was asked in", () => {
		const http = stub([{ status: 200, body: POSTED }])
		return Effect.gen(function* () {
			const transport = yield* slackOutbound.transport
			const ref = yield* transport.post(target, [{ kind: "prose", markdown: "hello" }])

			expect(ref).toEqual({ target, messageId: "1700000000.000200" })
			expect(http.seen[0]?.headers["authorization"]).toBe("Bearer xoxb-a-workspaces-own-token")
			expect(sentBody(Arr.getUnsafe(http.seen, 0))).toMatchObject({
				channel: "C1",
				thread_ts: "1700000000.000100",
				text: "hello",
			})
		}).pipe(Effect.provide(http.layer))
	})

	it.effect("refuses to post for a workspace with no stored token, before making a request", () => {
		const http = stub([{ status: 200, body: POSTED }], null)
		return Effect.gen(function* () {
			const transport = yield* slackOutbound.transport
			const failure = yield* transport
				.post(target, [{ kind: "prose", markdown: "hello" }])
				.pipe(Effect.flip)
			expect(failure.message).toContain("not connected to Maple")
			expect(http.seen).toHaveLength(0)
		}).pipe(Effect.provide(http.layer))
	})

	it.effect("asks a channel only for what was wanted, since it answers newest first", () => {
		const http = stub([{ status: 200, body: '{"ok":true,"messages":[]}' }])
		return Effect.gen(function* () {
			const transport = yield* slackOutbound.transport
			yield* transport.history(
				{ workspaceId: "T1", channelId: "C1" },
				{
					limit: 5,
					before: "1700000000.000400",
				},
			)
			expect(sentBody(Arr.getUnsafe(http.seen, 0))).toMatchObject({ limit: 5 })
		}).pipe(Effect.provide(http.layer))
	})

	it.effect("loses one unreadable message rather than the conversation around it", () => {
		const http = stub([
			{
				status: 200,
				body: JSON.stringify({
					ok: true,
					messages: [
						{ ts: "1700000000.000100", user: "U1", text: "kept" },
						// No `ts` at all, and a `ts` that is not one: neither can be dated.
						{ user: "U2", text: "no timestamp" },
						{ ts: "not-a-timestamp", user: "U3", text: "bad timestamp" },
						// No text is still a message; the host leaves it out of the context.
						{ ts: "1700000000.000400", user: "U4" },
					],
				}),
			},
		])
		return Effect.gen(function* () {
			const transport = yield* slackOutbound.transport
			const history = yield* transport.history(target, { limit: 10, before: "1700000000.000500" })
			expect(Arr.map(history, (message) => message.text)).toEqual(["", "kept"])
		}).pipe(Effect.provide(http.layer))
	})

	it.effect("answers a top-level mention in a thread of its own message", () => {
		const http = stub([{ status: 200, body: POSTED }])
		return Effect.gen(function* () {
			const transport = yield* slackOutbound.transport
			const { threadId: _dropped, ...topLevel } = mention
			const conversation = yield* transport.conversation(topLevel)
			// The mention's own `ts` becomes the thread, so the answer sits under the question.
			expect(conversation.target.threadId).toBe("1700000000.000100")
		}).pipe(Effect.provide(http.layer))
	})

	it.effect("names what Slack said was wrong, where it said so", () => {
		const http = stub([
			{ status: 200, body: '{"ok":false,"error":"token_revoked"}' },
			{ status: 200, body: '{"ok":false,"error":"not_in_channel"}' },
			{ status: 200, body: '{"ok":false,"error":"invalid_blocks"}' },
			{ status: 200, body: '{"ok":false,"error":"invalid_attachments"}' },
			{ status: 200, body: '{"ok":false,"error":"fatal_error"}' },
		])
		return Effect.gen(function* () {
			const transport = yield* slackOutbound.transport
			const post = () => Effect.flip(transport.post(target, [{ kind: "prose", markdown: "x" }]))
			expect(yield* post()).toMatchObject({ reason: "auth" })
			expect(yield* post()).toMatchObject({ reason: "not_found" })
			expect(yield* post()).toMatchObject({ reason: "rejected" })
			// An alert card's image Slack could not fetch: the same message is refused every time.
			expect(yield* post()).toMatchObject({ reason: "rejected" })
			// Nothing the caller can act on: no reason, so it is retried like an outage.
			expect("reason" in (yield* post())).toBe(false)
		}).pipe(Effect.provide(http.layer))
	})

	it.effect("lists the workspace's channels across pages, by name, as a query string", () => {
		const http = stub([
			{
				status: 200,
				body: JSON.stringify({
					ok: true,
					channels: [
						{ id: "C2", name: "incidents", is_private: false },
						{ id: "G1", name: "oncall", is_private: true },
					],
					response_metadata: { next_cursor: "page-2" },
				}),
			},
			{
				status: 200,
				body: JSON.stringify({
					ok: true,
					channels: [{ id: "C1", name: "alerts" }],
					response_metadata: { next_cursor: "" },
				}),
			},
		])
		return Effect.gen(function* () {
			const transport = yield* slackOutbound.transport
			const channels = yield* transport.destinations("T1")

			expect(channels).toEqual([
				{ id: "C1", name: "alerts", private: false },
				{ id: "C2", name: "incidents", private: false },
				{ id: "G1", name: "oncall", private: true },
			])
			expect(http.seen).toHaveLength(2)
			const first = new URL(Arr.getUnsafe(http.seen, 0).url)
			expect(first.pathname).toBe("/api/conversations.list")
			expect(first.searchParams.get("types")).toBe("public_channel,private_channel")
			expect(first.searchParams.get("exclude_archived")).toBe("true")
			expect(http.seen[0]?.method).toBe("GET")
			expect(new URL(Arr.getUnsafe(http.seen, 1).url).searchParams.get("cursor")).toBe("page-2")
			expect(http.seen[0]?.headers["authorization"]).toBe("Bearer xoxb-a-workspaces-own-token")
		}).pipe(Effect.provide(http.layer))
	})

	it.effect("reports a token without the listing scopes as an auth failure", () => {
		// A workspace linked before the scopes were added: only a reinstall grants them.
		const http = stub([{ status: 200, body: '{"ok":false,"error":"missing_scope"}' }])
		return Effect.gen(function* () {
			const transport = yield* slackOutbound.transport
			const failure = yield* Effect.flip(transport.destinations("T1"))
			expect(failure).toMatchObject({ operation: "destinations", reason: "auth" })
		}).pipe(Effect.provide(http.layer))
	})
})
