import type { AlertDestinationRow } from "@maple/db/tables"
import { OrgId } from "@maple/primitives"
import { AlertDestinationId } from "@maple/domain/http"
import { assert, describe, it } from "@effect/vitest"
import { Number as Num, Effect, Option, Result, Schema, Array as Arr, String as Str } from "effect"
import { FetchHttpClient, type HttpClient } from "effect/http"
import type { DispatchContext } from "../context"
import type { RenderInput, SecretConfigOf } from "../Transport"
import {
	fetchTelegramChats,
	TELEGRAM_BOT_TOKEN_PATTERN,
	telegramTransport,
	verifyTelegramCredentials,
} from "./telegram"

const DESTINATION_ID = Schema.decodeSync(AlertDestinationId)("7c6b5a49-3821-4e0f-9d8c-7b6a59483726")

const BOT_TOKEN = "123456789:AAHqwertyuiopasdfghjklzxcvbnm123456"
const CHAT_ID = "-1001234567890"
const LINK = "https://web.localhost/alerts"
const CHAT = "https://web.localhost/alerts/rule_1"

/** Runs a Bot API call on the fetch client with `fetchFn` as the wire. */
const withFetch = <A>(effect: Effect.Effect<A, never, HttpClient.HttpClient>, fetchFn: typeof fetch) =>
	effect.pipe(Effect.provide(FetchHttpClient.layer), Effect.provideService(FetchHttpClient.Fetch, fetchFn))

const destinationRow: AlertDestinationRow = {
	id: DESTINATION_ID,
	orgId: Schema.decodeSync(OrgId)("org_1"),
	name: "On-call Telegram",
	type: "telegram",
	enabled: true,
	configJson: {},
	secretCiphertext: "",
	secretIv: "",
	secretTag: "",
	lastTestedAt: null,
	lastTestError: null,
	consecutiveFailures: 0,
	lastFailureAt: null,
	disabledAt: null,
	disabledReason: null,
	createdAt: 0,
	updatedAt: 0,
	createdBy: "user_1",
	updatedBy: "user_1",
}

const config: SecretConfigOf<"telegram"> = { type: "telegram", botToken: BOT_TOKEN, chatId: CHAT_ID }

const makeContext = (overrides: Partial<DispatchContext> = {}): DispatchContext => ({
	deliveryKey: "org_1:dest_1:delivery",
	destination: destinationRow,
	publicConfig: { summary: `Chat ${CHAT_ID}`, channelLabel: CHAT_ID },
	secretConfig: config,
	ruleId: "rule_1",
	ruleName: "Checkout error rate",
	groupKey: "checkout",
	signalType: "error_rate",
	severity: "critical",
	comparator: "gt",
	threshold: 0.05,
	thresholdUpper: null,
	eventType: "trigger",
	incidentId: "inc_1",
	incidentStatus: "open",
	dedupeKey: "org_1:rule_1:checkout",
	windowMinutes: 5,
	value: 0.08,
	sampleCount: 1200,
	template: null,
	sentAtMs: Date.parse("2026-06-02T00:00:00.000Z"),
	...overrides,
})

const inputFor = (overrides: Partial<RenderInput<typeof config>> = {}): RenderInput<typeof config> => ({
	config,
	context: makeContext(),
	linkUrl: LINK,
	productName: "Maple",
	chatUrl: CHAT,
	payloadJson: '{"canonical":"payload"}',
	templated: null,
	...overrides,
})

/**
 * Decoded rather than cast: the point of these cases is that the wire body has
 * a particular shape, so asserting it is the test, not a formality.
 */
const SendMessageBody = Schema.Struct({
	chat_id: Schema.String,
	text: Schema.String,
	parse_mode: Schema.String,
	link_preview_options: Schema.Record(Schema.String, Schema.Unknown),
	reply_markup: Schema.Struct({
		inline_keyboard: Schema.Array(
			Schema.Array(Schema.Struct({ text: Schema.String, url: Schema.String })),
		),
	}),
})
const decodeSendMessageBody = Schema.decodeUnknownSync(Schema.fromJsonString(SendMessageBody))

const render = (input: RenderInput<typeof config> = inputFor()) => {
	const spec = telegramTransport.render(input)
	return { spec, body: decodeSendMessageBody(spec.body) }
}

describe("telegramTransport.render", () => {
	it("posts to sendMessage with the token in the path and the chat in the body", () => {
		{
			const { spec, body } = render()
			assert.strictEqual(spec.url, `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`)
			assert.strictEqual(body.chat_id, CHAT_ID)
			assert.strictEqual(body.parse_mode, "HTML")
			// The token must never reach the body or a header — only the path, which
			// `sensitivePath` keeps off the span.
			assert.isFalse(Str.includes(BOT_TOKEN)(spec.body))
			assert.isFalse(Str.includes(BOT_TOKEN)(JSON.stringify(spec.headers)))
		}
		{
			// carries the Open in Maple link as the only inline keyboard button
			const [row] = render().body.reply_markup.inline_keyboard
			assert.deepStrictEqual(
				Arr.map(row ?? [], (button) => button.url),
				[LINK],
			)
		}

		/**
		 * The reason `parse_mode: "HTML"` needs escaping is not only injection:
		 * `formatThresholdSummary` legitimately emits `> 5%`, which Telegram reads as
		 * an unclosed tag and rejects the whole message with 400.
		 */
		{
			// escapes the threshold comparator so HTML mode can parse the message
			const { text } = render(inputFor({ context: makeContext({ eventType: "resolve" }) })).body
			assert.include(text, "&gt;")
			assert.isFalse(/<(?!\/?(?:b|i|code|pre|a|s|u)\b)/.test(text), text)
		}
		{
			// escapes HTML metacharacters in the rule name
			const input = inputFor({ context: makeContext({ ruleName: "<b>Pwn</b> & co" }) })
			const { text } = render(input).body
			assert.include(text, "&lt;b&gt;Pwn&lt;/b&gt; &amp; co")
			assert.isFalse(Str.includes("<b>Pwn")(text))
		}
		{
			// escapes a product name in the sign-off, so HTML mode can parse it
			const { text } = render(inputFor({ productName: "Ops & Co" })).body
			assert.include(text, "Ops &amp; Co Alerts")
			assert.notInclude(text, "Ops & Co")
		}
		{
			// previews the chart when there is one, and nothing otherwise
			assert.deepStrictEqual(render().body.link_preview_options, { is_disabled: true })
			const withChart = render(
				inputFor({ context: makeContext({ chartUrl: "https://maple.dev/c/abc.png" }) }),
			)
			assert.deepStrictEqual(withChart.body.link_preview_options, {
				url: "https://maple.dev/c/abc.png",
				show_above_text: true,
			})
		}
	})

	it("templated bodies", () => {
		{
			// converts Markdown emphasis and links to Telegram's tag subset
			const { text } = render(
				inputFor({
					templated: { title: "Custom title", body: "Custom **body** [Open](https://maple.dev/x)" },
				}),
			).body
			assert.include(text, "<b>Custom title</b>")
			assert.include(text, "<b>body</b>")
			assert.include(text, '<a href="https://maple.dev/x">Open</a>')
		}
		{
			// leaves a non-http link target as inert text
			const { text } = render(
				inputFor({ templated: { title: "T", body: "[Tap](tg://user?id=1)" } }),
			).body
			assert.isFalse(Str.includes("<a href")(text))
			assert.include(text, "[Tap](tg://user?id=1)")
		}
		{
			// caps the text at Telegram's 4096-character limit
			const { text } = render(inputFor({ templated: { title: "T", body: Str.repeat(9000)("x") } })).body
			assert.isAtMost(text.length, 4096)
		}
	})
})

describe("telegramTransport.interpret", () => {
	const interpret = (raw: string) => telegramTransport.interpret!(inputFor(), raw)

	it("reads the message id off a successful send", () => {
		const result = interpret(JSON.stringify({ ok: true, result: { message_id: 42 } }))
		assert.isTrue(Result.isSuccess(result))
		if (Result.isSuccess(result)) assert.strictEqual(result.success.providerReference, "42")
	})

	/**
	 * Telegram reports logical failures as HTTP 200 + `{ ok: false }`, so the
	 * runner's status classifier never sees them — retryability is decided here
	 * or not at all.
	 */
	it("classifies Telegram errors and retryability by code", () => {
		for (const [errorCode, name, retryable] of [
			[401, "AlertDeliveryAuthError", false],
			[403, "AlertDeliveryTargetMissingError", false],
			[400, "AlertDeliveryRejectedError", false],
			[429, "AlertDeliveryError", true],
		] as const) {
			const result = interpret(
				JSON.stringify({
					ok: false,
					error_code: errorCode,
					description: "Forbidden: bot was kicked",
				}),
			)
			assert.isTrue(Result.isFailure(result))
			if (Result.isFailure(result)) {
				assert.strictEqual(result.failure._tag, `@maple/http/errors/${name}`)
				assert.strictEqual(result.failure.error.retryable, retryable)
				// A 200 body's code is not an HTTP status, so clients never show it as one.
				assert.strictEqual(result.failure.providerStatus, undefined)
				assert.strictEqual(result.failure.providerErrorCode, String(errorCode))
			}
		}
	})

	it("fails rather than claiming delivery on a non-JSON response", () => {
		assert.isTrue(Result.isFailure(interpret("<html>502</html>")))
	})
})

describe("TELEGRAM_BOT_TOKEN_PATTERN", () => {
	it("accepts a @BotFather token and rejects the usual wrong pastes", () => {
		assert.isTrue(TELEGRAM_BOT_TOKEN_PATTERN.test(BOT_TOKEN))
		assert.isFalse(TELEGRAM_BOT_TOKEN_PATTERN.test(`bot${BOT_TOKEN}`))
		assert.isFalse(TELEGRAM_BOT_TOKEN_PATTERN.test(CHAT_ID))
		assert.isFalse(TELEGRAM_BOT_TOKEN_PATTERN.test("123456789:short"))
	})
})

describe("verifyTelegramCredentials", () => {
	const stub = (responses: ReadonlyArray<{ status: number; body: unknown }>) => {
		const calls: string[] = []
		let index = 0
		const fetchFn: typeof fetch = async (input) => {
			calls.push(String(input instanceof Request ? input.url : input))
			const next = Option.getOrThrow(
				Arr.get(responses, Num.ReducerMin.combine(index++, responses.length - 1)),
			)
			return new Response(JSON.stringify(next.body), {
				status: next.status,
				headers: { "content-type": "application/json" },
			})
		}
		return { fetchFn, calls }
	}

	const ok = { status: 200, body: { ok: true, result: {} } }

	it.effect("is valid when both getMe and getChat succeed", () =>
		Effect.gen(function* () {
			{
				const { fetchFn, calls } = stub([ok, ok])
				const result = yield* withFetch(verifyTelegramCredentials(BOT_TOKEN, CHAT_ID, 1000), fetchFn)
				assert.deepStrictEqual(result, { status: "valid" })
				assert.strictEqual(calls.length, 2)
				assert.include(calls[1], `chat_id=${encodeURIComponent(CHAT_ID)}`)
			}
			{
				// rejects a bad token without asking about the chat
				const { fetchFn, calls } = stub([{ status: 401, body: { ok: false, error_code: 401 } }])
				const result = yield* withFetch(verifyTelegramCredentials(BOT_TOKEN, CHAT_ID, 1000), fetchFn)
				assert.strictEqual(result.status, "invalid")
				assert.strictEqual(calls.length, 1)
			}

			/** The dominant misconfiguration: a real token aimed at a chat the bot was never added to. */
			{
				// rejects a chat the bot cannot reach, quoting Telegram's reason
				const { fetchFn } = stub([
					ok,
					{
						status: 400,
						body: { ok: false, error_code: 400, description: "Bad Request: chat not found" },
					},
				])
				const result = yield* withFetch(verifyTelegramCredentials(BOT_TOKEN, CHAT_ID, 1000), fetchFn)
				assert.strictEqual(result.status, "invalid")
				if (result.status === "invalid") assert.include(result.reason, "chat not found")
			}
			{
				// fails open on a 5xx so a Telegram outage cannot block a save
				const { fetchFn } = stub([{ status: 503, body: {} }])
				const result = yield* withFetch(verifyTelegramCredentials(BOT_TOKEN, CHAT_ID, 1000), fetchFn)
				assert.deepStrictEqual(result, { status: "unknown" })
			}
			{
				// fails open when the request throws
				const fetchFn: typeof fetch = () => Promise.reject(new Error("network down"))
				const result = yield* withFetch(verifyTelegramCredentials(BOT_TOKEN, CHAT_ID, 1000), fetchFn)
				assert.deepStrictEqual(result, { status: "unknown" })
			}
		}),
	)

	it.effect("inspects ok and error_code on HTTP 200 responses", () =>
		Effect.gen(function* () {
			{
				// rejects a bad token reported inside HTTP 200 without calling getChat
				const { fetchFn, calls } = stub([
					{ status: 200, body: { ok: false, error_code: 401, description: "Unauthorized" } },
				])
				const result = yield* withFetch(verifyTelegramCredentials(BOT_TOKEN, CHAT_ID, 1000), fetchFn)
				assert.deepStrictEqual(result, {
					status: "invalid",
					reason: "Telegram rejected the bot token",
				})
				assert.strictEqual(calls.length, 1)
			}
			{
				// rejects an unreachable chat reported inside HTTP 200, quoting Telegram's reason
				const { fetchFn } = stub([
					ok,
					{
						status: 200,
						body: { ok: false, error_code: 403, description: "Forbidden: bot was kicked" },
					},
				])
				const result = yield* withFetch(verifyTelegramCredentials(BOT_TOKEN, CHAT_ID, 1000), fetchFn)
				assert.strictEqual(result.status, "invalid")
				if (result.status === "invalid") assert.include(result.reason, "bot was kicked")
			}
			{
				// fails open on HTTP 200 rate-limit / logical errors without claiming valid
				const { fetchFn } = stub([
					{ status: 200, body: { ok: false, error_code: 429, description: "Too Many Requests" } },
				])
				const result = yield* withFetch(verifyTelegramCredentials(BOT_TOKEN, CHAT_ID, 1000), fetchFn)
				assert.deepStrictEqual(result, { status: "unknown" })
			}
			{
				// fails open on HTTP 200 non-JSON or missing ok: true rather than accepting credentials
				const fetchFn: typeof fetch = async () =>
					new Response("<html>502 Bad Gateway</html>", {
						status: 200,
						headers: { "content-type": "text/html" },
					})
				const result = yield* withFetch(verifyTelegramCredentials(BOT_TOKEN, CHAT_ID, 1000), fetchFn)
				assert.deepStrictEqual(result, { status: "unknown" })
			}
			{
				// keeps transient non-2xx HTTP status failing open even if a body carries a 4xx error_code
				const { fetchFn } = stub([{ status: 503, body: { ok: false, error_code: 401 } }])
				const result = yield* withFetch(verifyTelegramCredentials(BOT_TOKEN, CHAT_ID, 1000), fetchFn)
				assert.deepStrictEqual(result, { status: "unknown" })
			}
		}),
	)
})

describe("fetchTelegramChats", () => {
	const respondWith = (status: number, body: unknown) => {
		const calls: string[] = []
		const fetchFn: typeof fetch = async (input) => {
			calls.push(String(input instanceof Request ? input.url : input))
			return new Response(JSON.stringify(body), {
				status,
				headers: { "content-type": "application/json" },
			})
		}
		return { fetchFn, calls }
	}

	const chatOf = (id: number, title: string, type: string) => ({ id, type, title })

	/**
	 * The case this feature exists for. Bots join groups with privacy mode ON,
	 * so an ordinary group message never reaches `getUpdates` — only
	 * `my_chat_member` (fired when the bot is added) does. If this stops being
	 * collected, "Detect chats" silently returns nothing for the most common
	 * setup there is.
	 */
	it.effect("finds a group from the bot-added update alone, with no message sent", () =>
		Effect.gen(function* () {
			{
				const { fetchFn } = respondWith(200, {
					ok: true,
					result: [
						{ my_chat_member: { chat: chatOf(-1001234567890, "Acme On-call", "supergroup") } },
					],
				})
				const result = yield* withFetch(fetchTelegramChats(BOT_TOKEN, 1000), fetchFn)
				assert.deepStrictEqual(result, {
					status: "ok",
					chats: [{ id: "-1001234567890", title: "Acme On-call", type: "supergroup" }],
				})
			}

			/**
			 * `getUpdates` CONFIRMS (and discards) every update before `offset`, so
			 * sending one would delete the bot owner's pending updates as a side effect
			 * of them clicking a button in our UI.
			 */
			{
				// does not confirm updates — no offset is ever sent
				const { fetchFn, calls } = respondWith(200, { ok: true, result: [] })
				yield* withFetch(fetchTelegramChats(BOT_TOKEN, 1000), fetchFn)
				assert.lengthOf(calls, 1)
				assert.notInclude(calls[0], "offset")
			}
			{
				// dedupes chats and returns the most recent first
				const { fetchFn } = respondWith(200, {
					ok: true,
					result: [
						{ message: { chat: chatOf(-100111, "Older", "supergroup") } },
						{ message: { chat: chatOf(-100111, "Older", "supergroup") } },
						{ channel_post: { chat: chatOf(-100222, "Newer", "channel") } },
					],
				})
				const result = yield* withFetch(fetchTelegramChats(BOT_TOKEN, 1000), fetchFn)
				assert.strictEqual(result.status, "ok")
				if (result.status === "ok") {
					assert.deepStrictEqual(
						Arr.map(result.chats, (chat) => chat.id),
						["-100222", "-100111"],
					)
				}
			}
			{
				// names a one-to-one chat by username when it has no title
				const { fetchFn } = respondWith(200, {
					ok: true,
					result: [{ message: { chat: { id: 42, type: "private", username: "ada" } } }],
				})
				const result = yield* withFetch(fetchTelegramChats(BOT_TOKEN, 1000), fetchFn)
				assert.strictEqual(result.status, "ok")
				if (result.status === "ok") {
					assert.deepStrictEqual(result.chats, [{ id: "42", title: "ada", type: "private" }])
				}
			}

			/** A fixable state, and nothing like a bad token — it earns its own sentence. */
			{
				// explains a webhook conflict instead of reporting a generic failure
				const { fetchFn } = respondWith(409, {
					ok: false,
					error_code: 409,
					description: "Conflict: can't use getUpdates method while webhook is active",
				})
				const result = yield* withFetch(fetchTelegramChats(BOT_TOKEN, 1000), fetchFn)
				assert.strictEqual(result.status, "invalid")
				if (result.status === "invalid") assert.include(result.reason, "webhook")
			}
			{
				// reports a rejected token as such
				const { fetchFn } = respondWith(401, {
					ok: false,
					error_code: 401,
					description: "Unauthorized",
				})
				const result = yield* withFetch(fetchTelegramChats(BOT_TOKEN, 1000), fetchFn)
				assert.deepStrictEqual(result, {
					status: "invalid",
					reason: "Telegram rejected the bot token",
				})
			}
			{
				// never throws when the request fails
				const fetchFn: typeof fetch = () => Promise.reject(new Error("network down"))
				const result = yield* withFetch(fetchTelegramChats(BOT_TOKEN, 1000), fetchFn)
				assert.strictEqual(result.status, "invalid")
			}
		}),
	)
})
