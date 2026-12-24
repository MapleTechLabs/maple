// SAFETY-FILE: JSON in this test is emitted by the fixture or unit under test before its fields are asserted.
/**
 * Wire-level proof that OpenRouter calls are attributed and tagged.
 *
 * The only place the tags and the attribution headers exist together is the outgoing HTTP request,
 * so the test swaps `FetchHttpClient.Fetch` for a capture and reads what would have gone over the wire.
 *
 * The fake responds 400, which the provider classifies as a non-retryable invalid request. That
 * keeps the run to a single request with no backoff; the resulting failure is expected and ignored.
 */
import {
	ConfigProvider,
	Effect,
	Layer,
	Option,
	Redacted,
	Schema,
	Stream,
	Array as Arr,
	String as Str,
} from "effect"
import { Decision, DecisionModel, LanguageModel, Prompt, Tool, Toolkit } from "effect/ai"
import { FetchHttpClient } from "effect/http"
import { assert, describe, it } from "@effect/vitest"
import { expect } from "vitest"
import { PR_REVIEW_MODELS } from "@maple/domain/http"

import {
	DEFAULT_DECISION_MODEL,
	DEFAULT_HUNTED_REVIEW_MODEL,
	DEFAULT_REVIEW_HUNT_MODEL,
	layerDecisionModel,
	layerLlm,
	loadLlmSettings,
	resolveReviewHuntModel,
	resolveReviewModel,
	resolveSecurityAuditModel,
	securityAuditModelIds,
	resolveSecurityAuditDiscoveryFallback,
	DEFAULT_AUDIT_MODELS,
	resolveTriageModel,
	type LlmCallTags,
	type LlmSettings,
	type ResolvedModel,
} from "./Llm"

interface CapturedRequest {
	readonly url: string
	readonly headers: Record<string, string>
	readonly body: Record<string, unknown>
}

/**
 * Run one `LanguageModel.generateText` against a fetch that records the request instead of sending it.
 *
 * `resolve` picks which resolver builds the model, because the review model differs from triage in
 * its defaults and the only honest way to check a default is to watch what leaves.
 */
const captureRequest = (
	env: LlmSettings,
	tags?: LlmCallTags,
	resolve: (env: LlmSettings, tags?: LlmCallTags) => ResolvedModel = resolveTriageModel,
	declareTool = false,
	prompt: Prompt.RawInput = [
		{ role: "system" as const, content: "You are concise." },
		{ role: "user" as const, content: "hi" },
	],
): Effect.Effect<CapturedRequest> =>
	Effect.gen(function* () {
		let captured: CapturedRequest | undefined

		const fakeFetch: typeof globalThis.fetch = async (input, init) => {
			const headers: Record<string, string> = {}
			new Headers(init?.headers).forEach((value, key) => {
				headers[Str.toLowerCase(key)] = value
			})
			// The body arrives as bytes, not a string — `Response` is the cheapest correct decoder.
			const bodyText = await new Response(init?.body ?? "{}").text()
			captured = {
				url: input instanceof Request ? input.url : input.toString(),
				headers,
				body: JSON.parse(bodyText) as Record<string, unknown>,
			}
			return new Response(JSON.stringify({ error: "captured" }), { status: 400 })
		}

		const model = resolve(env, tags)

		const call = declareTool
			? Effect.asVoid(
					LanguageModel.generateText({
						prompt,
						toolkit: Toolkit.make(listServices),
						disableToolCallResolution: true,
					}),
				)
			: Effect.asVoid(LanguageModel.generateText({ prompt }))
		yield* call.pipe(
			Effect.provide(model.layer),
			Effect.ignore,
			Effect.provide(layerLlm(env)),
			// `Fetch` is a context Reference read per request rather than a Layer requirement, so it
			// has to reach the fiber running the call, not the layer that built the client.
			Effect.provideService(FetchHttpClient.Fetch, fakeFetch),
		)

		if (captured === undefined) return yield* Effect.die("no request reached the transport")
		return captured
	})

const openRouterEnv: LlmSettings = { OPENROUTER_API_KEY: Redacted.make("test-key") }

const tags: LlmCallTags = { surface: "chat", orgId: "org_123", sessionId: "chat_abc" }

describe("resolveTriageModel — OpenRouter attribution", () => {
	it.live("tags the request body with surface, org and session", () =>
		Effect.gen(function* () {
			const captured = yield* captureRequest(openRouterEnv, tags)

			expect(captured.body).toMatchObject({
				user: "org_123",
				session_id: "chat_abc",
				trace: { trace_name: "chat" },
			})
		}),
	)

	it.live("omits session_id when the caller has no session to group by", () =>
		Effect.gen(function* () {
			const captured = yield* captureRequest(openRouterEnv, { surface: "chat", orgId: "org_123" })

			expect(captured.body).toMatchObject({ user: "org_123", trace: { trace_name: "chat" } })
			expect(captured.body).not.toHaveProperty("session_id")
		}),
	)

	it.live("truncates an over-long session id to OpenRouter's 256-character limit", () =>
		Effect.gen(function* () {
			const captured = yield* captureRequest(openRouterEnv, {
				...tags,
				sessionId: Str.repeat(400)("s"),
			})

			expect(captured.body.session_id).toHaveLength(256)
		}),
	)

	it.live("stamps the calling span's ids on the trace field so Broadcast nests under it", () =>
		Effect.gen(function* () {
			const span = yield* Effect.currentSpan
			const captured = yield* captureRequest(openRouterEnv, tags)

			// OpenRouter's exporter uses these verbatim as the W3C ids of the trace it emits.
			expect(captured.body.trace).toMatchObject({ trace_name: "chat", trace_id: span.traceId })
			// The parent is whichever span is innermost at the transport — the model's, not ours —
			// but it must be a real 16-hex span id that lives in our trace.
			expect((captured.body.trace as { parent_span_id: string }).parent_span_id).toMatch(
				/^[0-9a-f]{16}$/,
			)
			expect(captured.body.usage).toEqual({ include: true })
		}).pipe(Effect.withSpan("chat")),
	)

	it.live("keeps the headers and tags off the Workers AI path", () =>
		Effect.gen(function* () {
			const captured = yield* captureRequest(
				{ MAPLE_LLM_PROVIDER: "workers-ai", CLOUDFLARE_API_KEY: Redacted.make("test-key") },
				tags,
			)

			expect(captured.url).not.toContain("openrouter.ai")
			expect(captured.headers).not.toHaveProperty("http-referer")
			expect(captured.headers).not.toHaveProperty("x-title")
			// These are OpenRouter's body fields; Cloudflare must never be sent them.
			expect(captured.body).not.toHaveProperty("user")
			expect(captured.body).not.toHaveProperty("session_id")
			expect(captured.body).not.toHaveProperty("trace")
			expect(captured.body).not.toHaveProperty("cache_control")
		}),
	)
})

const WireBlock = Schema.Struct({ text: Schema.String, cache_control: Schema.optionalKey(Schema.Unknown) })
const WireMessages = Schema.Array(
	Schema.Struct({
		role: Schema.String,
		content: Schema.Union([Schema.String, Schema.Null, Schema.Array(WireBlock)]),
	}),
)

/** Each message as the model reads it, and whether it carries the cache breakpoint. */
const wireMessages = (body: Record<string, unknown>) =>
	Arr.map(Schema.decodeUnknownSync(WireMessages)(body.messages), (message) => {
		const blocks =
			typeof message.content === "string" ? [{ text: message.content }] : (message.content ?? [])
		return {
			role: message.role,
			text: Arr.join(
				Arr.map(blocks, (block) => block.text),
				"",
			),
			breakpoint: Arr.some(blocks, (block) => "cache_control" in block),
		}
	})

const readable = (messages: ReturnType<typeof wireMessages>) =>
	Arr.map(messages, ({ role, text }) => ({ role, text }))

/** What a marked-block cache stores for a request: its messages up to the breakpoint. */
const storedPrefix = (body: Record<string, unknown>) => {
	const messages = wireMessages(body)
	if ("cache_control" in body) return readable(messages)
	return Option.match(
		Arr.findLastIndex(messages, (message) => message.breakpoint),
		{ onNone: () => [], onSome: (index) => readable(Arr.take(messages, index + 1)) },
	)
}

const runStatus = (turn: number) => ({
	role: "user" as const,
	content: `<run-status>turn ${turn}/500 · tool-calls ${turn - 1}/500 · elapsed ${turn * 3}s/600s</run-status>`,
})

const REVIEW_TASK = [
	{ role: "system" as const, content: "You review one pull request." },
	{ role: "user" as const, content: "Review pull request #7." },
]

/** Two consecutive model calls of an unattended run, as the engine sends them. */
const FIRST_CALL: Prompt.RawInput = [...REVIEW_TASK, runStatus(1)]
const SECOND_CALL: Prompt.RawInput = [
	...REVIEW_TASK,
	{
		role: "assistant",
		content: [
			{
				type: "tool-call",
				id: "call_0",
				name: "pr_changed_files",
				params: {},
				providerExecuted: false,
			},
		],
	},
	{
		role: "tool",
		content: [
			{
				type: "tool-result",
				id: "call_0",
				name: "pr_changed_files",
				isFailure: false,
				result: "2 changed files",
				providerExecuted: false,
			},
		],
	},
	runStatus(2),
]

const consecutiveCalls = (model: string) => {
	const send = (prompt: Prompt.RawInput) =>
		captureRequest(
			{ ...openRouterEnv, MAPLE_REVIEW_MODEL_OPENROUTER: model },
			tags,
			resolveReviewModel,
			false,
			prompt,
		)
	return Effect.all([send(FIRST_CALL), send(SECOND_CALL)])
}

describe("prompt cache prefix under the run-status line", () => {
	it.live.each(["openai/gpt-6.1-sol", "anthropic/claude-sonnet-5.5", "anthropic/claude-sonnet-5.6"])(
		"%s: what one call stores in the cache is the start of the next call",
		(model) =>
			Effect.gen(function* () {
				const [first, second] = yield* consecutiveCalls(model)
				const stored = storedPrefix(first.body)

				// Everything but the status line, which no later call repeats.
				expect(stored).toEqual(Arr.dropRight(readable(wireMessages(first.body)), 1))
				expect(Arr.take(readable(wireMessages(second.body)), stored.length)).toEqual(stored)
				// And the second call stores its own history for the third.
				expect(storedPrefix(second.body)).toEqual(
					Arr.dropRight(readable(wireMessages(second.body)), 1),
				)
			}),
	)

	it.live.each(["openai/gpt-6.1-sol", "anthropic/claude-sonnet-5.5", "anthropic/claude-sonnet-5.6"])(
		"%s: a run's first call reads the instructions another run stored",
		(model) =>
			Effect.gen(function* () {
				const send = (prompt: Prompt.RawInput) =>
					captureRequest(
						{ ...openRouterEnv, MAPLE_REVIEW_MODEL_OPENROUTER: model },
						tags,
						resolveReviewModel,
						false,
						prompt,
					)
				const other: Prompt.RawInput = [
					...Arr.take(REVIEW_TASK, 1),
					{ role: "user", content: "Review pull request #8." },
					runStatus(1),
				]
				const [first, second] = yield* Effect.all([send(FIRST_CALL), send(other)])
				const firstBreakpoint = (body: Record<string, unknown>) => {
					const messages = wireMessages(body)
					return Option.map(
						Arr.findFirstIndex(messages, (message) => message.breakpoint),
						(index) => readable(Arr.take(messages, index + 1)),
					)
				}

				expect(Option.getOrThrow(firstBreakpoint(first.body))).toEqual([
					{ role: "system", text: "You review one pull request." },
				])
				expect(firstBreakpoint(second.body)).toEqual(firstBreakpoint(first.body))
			}),
	)
})

describe("OpenRouter provider order", () => {
	it.live("keeps the data policy on a security audit's requests", () =>
		Effect.gen(function* () {
			const captured = yield* captureRequest(openRouterEnv, tags, (env, callTags) =>
				resolveSecurityAuditModel(env, "discovery", callTags),
			)

			expect(captured.body.provider).toEqual({ data_collection: "deny" })
		}),
	)
})

describe("reasoning effort", () => {
	it.live("sends the security audit's high effort", () =>
		Effect.gen(function* () {
			const captured = yield* captureRequest(openRouterEnv, tags, (env, callTags) =>
				resolveSecurityAuditModel(env, "discovery", callTags),
			)

			expect(captured.body).toMatchObject({ reasoning: { effort: "high" } })
		}),
	)
})

describe("resolveSecurityAuditModel", () => {
	it("runs on the org's pick over the deployment's override", () => {
		const env = { ...openRouterEnv, MAPLE_AUDIT_DISCOVERY_MODEL_OPENROUTER: "openai/gpt-6-luna" }
		expect(
			resolveSecurityAuditModel(env, "discovery", undefined, "anthropic/claude-haiku-5.5").name,
		).toBe("anthropic/claude-haiku-5.5")
	})

	it("keeps a saved Claude Sonnet 5.5 pick in its own stage, as 5.6", () => {
		expect(
			securityAuditModelIds(openRouterEnv, {
				discovery: "anthropic/claude-sonnet-5.5",
				validation: "anthropic/claude-haiku-5.5",
			}),
		).toEqual({ discovery: "anthropic/claude-sonnet-5.6", validation: "anthropic/claude-haiku-5.5" })
	})
})

describe("resolveSecurityAuditDiscoveryFallback", () => {
	const eu = { ...openRouterEnv, MAPLE_REGION: "eu" }

	it("falls back to the region's hunter when the org hunts on another model", () => {
		const fallback = resolveSecurityAuditDiscoveryFallback(eu, {
			discovery: "openai/gpt-6-luna",
			validation: DEFAULT_AUDIT_MODELS.eu.validation,
		})
		expect(fallback?.name).toBe(DEFAULT_AUDIT_MODELS.eu.discovery)
	})
})

it("a hunted review runs on two models of its own, under the same overrides", () => {
	const hunter = Option.getOrThrow(resolveReviewHuntModel(openRouterEnv))
	expect.soft(hunter.name).toBe(DEFAULT_REVIEW_HUNT_MODEL)
	// Not the unknown-model default, which would cut a long report short.
	expect.soft(hunter.limits.output).toBeGreaterThan(8_000)
	expect
		.soft(Option.isNone(resolveReviewHuntModel({ ...openRouterEnv, MAPLE_LLM_PROVIDER: "workers-ai" })))
		.toBe(true)

	const eu = { ...openRouterEnv, MAPLE_REGION: "eu" }
	expect
		.soft(resolveReviewModel(eu, undefined, Option.none(), true, true).name)
		.toBe(DEFAULT_HUNTED_REVIEW_MODEL)
	expect
		.soft(resolveReviewModel(eu, undefined, Option.some("openai/gpt-6.1-sol"), true, true).name)
		.toBe("openai/gpt-6.1-sol")
})

it("resolveReviewModel", () => {
	// runs on the organization's pick ahead of the deployment override
	const env = { ...openRouterEnv, MAPLE_REVIEW_MODEL_OPENROUTER: "anthropic/claude-sonnet-5" }
	expect
		.soft(resolveReviewModel(env, undefined, Option.some("xiaomi/mimo-v2.6-pro")).name)
		.toBe("xiaomi/mimo-v2.6-pro")
	expect.soft(resolveReviewModel(env).name).toBe("anthropic/claude-sonnet-5")

	// knows the window of every model an organization can pick
	for (const { id } of PR_REVIEW_MODELS) {
		expect
			.soft(resolveReviewModel(openRouterEnv, undefined, Option.some(id)).limits.context)
			.toBeGreaterThan(128_000)
	}
})

/**
 * The usage block of a streamed completion, as an upstream that keeps reasoning tokens *outside*
 * `completion_tokens` reports it. Numbers are from a real failing chat turn.
 */
const disjointReasoningUsage = {
	prompt_tokens: 21_435,
	completion_tokens: 293,
	total_tokens: 21_728,
	prompt_tokens_details: { cached_tokens: 16_128, cache_write_tokens: 0 },
	completion_tokens_details: { reasoning_tokens: 321 },
}

/**
 * A streamed completion, as chunks on the wire.
 *
 * `chunks` are the content chunks; the last chunk is the terminal one, which is where OpenRouter
 * puts the usage block. Both halves are overridable because the two things these tests pin — how a
 * usage block is folded, and what happens when none arrives — are facts about different chunks.
 */
const sseBody = (
	usage: Record<string, unknown>,
	options: {
		readonly chunks?: ReadonlyArray<Record<string, unknown>>
		readonly terminalChoices?: ReadonlyArray<Record<string, unknown>>
		/** Send the terminal chunk, and `[DONE]` after it, with no usage block on any chunk. */
		readonly omitUsage?: boolean
		/** Send no terminal chunk at all: content chunks, then `[DONE]`. */
		readonly omitTerminal?: boolean
	} = {},
): string => {
	const envelope = {
		id: "gen-1",
		object: "chat.completion.chunk",
		created: 1_789_056_870,
		model: "z-ai/glm-5.3-flash",
	}
	const chunks = options.chunks ?? [
		{ choices: [{ index: 0, delta: { role: "assistant", content: "hi" } }] },
	]
	const terminal =
		options.omitTerminal === true
			? []
			: [
					`data: ${JSON.stringify({
						...envelope,
						choices: options.terminalChoices ?? [{ index: 0, delta: {}, finish_reason: "stop" }],
						...(options.omitUsage === true ? undefined : { usage }),
					})}`,
					"",
				]
	return Arr.join(
		[
			...Arr.flatMap(chunks, (chunk) => [`data: ${JSON.stringify({ ...envelope, ...chunk })}`, ""]),
			...terminal,
			"data: [DONE]",
			"",
		],
		"\n",
	)
}

/**
 * The one tool the streaming fixtures declare. A `tool-call` part is decoded against the toolkit
 * the call declared, so a stream that returns one is only readable with the tool in hand.
 */
const listServices = Tool.make("list_services")

/**
 * How one streaming fixture is shaped: the wire, plus whether the call declares a tool. Only a
 * fixture that returns a tool call declares one — a `tool-call` part is decoded against the
 * toolkit the call was made with, and the calls without one are the plain-completion shape.
 */
type StreamFixture = Parameters<typeof sseBody>[1] & { readonly declareTool?: boolean }

/** Stream one completion off a fake transport and return every part it emitted. */
const streamParts = (usage: Record<string, unknown>, options: StreamFixture = {}) =>
	Effect.gen(function* () {
		const fakeFetch: typeof globalThis.fetch = async () =>
			new Response(sseBody(usage, options), {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			})

		const model = resolveTriageModel(openRouterEnv)
		const stream =
			options.declareTool === true
				? LanguageModel.streamText({
						prompt: "hi",
						toolkit: Toolkit.make(listServices),
						// What the agent engine sends: the run owns tool execution, the model call only
						// reports the calls it was asked for.
						disableToolCallResolution: true,
					})
				: LanguageModel.streamText({ prompt: "hi" })
		return yield* Stream.runCollect(stream).pipe(
			// One provide, not a chain: the model layer needs the clients the LLM stack builds, so
			// they go in as a single merged layer rather than two lifecycles stacked on each other.
			Effect.provide(Layer.provide(model.layer, layerLlm(openRouterEnv))),
			Effect.provideService(FetchHttpClient.Fetch, fakeFetch),
		)
	})

/** Stream one completion off a fake transport and return the run's `finish` part. */
const streamFinishPart = (usage: Record<string, unknown>, options?: StreamFixture) =>
	Effect.gen(function* () {
		const parts = yield* streamParts(usage, options)
		const finish = Arr.findFirst(parts, (part) => part.type === "finish")
		if (Option.isNone(finish)) return yield* Effect.die("the stream carried no finish part")
		return finish.value
	})

/**
 * Guards the `@effect/ai-openrouter` patch in `patches/`.
 *
 * The package derives the output text component as `completion_tokens - reasoning_tokens`, which
 * assumes reasoning tokens are counted inside the completion total. Some OpenRouter upstreams
 * report them side by side, so the derived component goes negative and the agent engine — which
 * decodes every usage field as a natural number — throws away a response the model already
 * produced. The patch folds the two together when they are disjoint; this is what proves it is
 * still applied, since a `bun install` that dropped it would leave the numbers below negative.
 */
describe("streamed usage — reasoning tokens reported outside the completion total", () => {
	it.live("folds them back into the completion total", () =>
		Effect.gen(function* () {
			// Unpatched, this is what fails the turn: text would be 293 - 321.
			const finish = yield* streamFinishPart(disjointReasoningUsage)

			expect(finish.usage.outputTokens.text).toBe(293)
			expect(finish.usage.outputTokens.reasoning).toBe(321)
			expect(finish.usage.outputTokens.total).toBe(614)
			// The input side is already coherent and must come through unchanged.
			expect(finish.usage.inputTokens.total).toBe(21_435)
			expect(finish.usage.inputTokens.cacheRead).toBe(16_128)
		}),
	)

	it.live("does the same for cached tokens reported outside the prompt total", () =>
		Effect.gen(function* () {
			const finish = yield* streamFinishPart({
				...disjointReasoningUsage,
				prompt_tokens: 5_000,
				prompt_tokens_details: { cached_tokens: 16_128, cache_write_tokens: 0 },
			})

			expect(finish.usage.inputTokens.total).toBe(21_128)
			expect(finish.usage.inputTokens.uncached).toBe(5_000)
		}),
	)

	it.live("leaves a provider that already nests reasoning inside the completion untouched", () =>
		Effect.gen(function* () {
			const finish = yield* streamFinishPart({
				...disjointReasoningUsage,
				completion_tokens: 614,
				completion_tokens_details: { reasoning_tokens: 321 },
			})

			expect(finish.usage.outputTokens.total).toBe(614)
			expect(finish.usage.outputTokens.text).toBe(293)
		}),
	)
})

/**
 * Guards the second `@effect/ai-openrouter` patch in `patches/`.
 *
 * The stream decoder emits the turn's `finish` part — and with it the tool calls the model
 * declared, `reasoning-end` and `text-end` — only from a chunk carrying a `usage` block. OpenRouter
 * does not always send one, and a stream that ends without it produced no finish part at all: the
 * agent engine then rejects the turn with `ModelProtocolError: Model response ended without a
 * finish part` after the model has already answered, and the pass it recovers has neither the
 * assistant's message nor the tool calls in it.
 *
 * Measured in production between 2026-09-10 and 2026-09-12: 518 of 539 failed investigation passes
 * died on exactly that error, and OpenRouter's own Broadcast trace for the same
 * `gen_ai.response.id` recorded the generation as complete, `finish_reason: tool_calls`, with a
 * full token count. The patch appends a synthetic terminal chunk when the stream ends without one,
 * so the flush runs exactly once either way.
 *
 * What it does NOT restore is the accounting. Nothing reported usage, so the finish part carries
 * none, and the model-call span stamps no `gen_ai.usage.*` and no `gen_ai.usage.cost` — the turn
 * still reads as a call that cost nothing. Only the provider can close that half.
 */
describe("streamed completion — a stream that ends without a usage block", () => {
	it.live("still emits the finish part, carrying the reason the stream declared", () =>
		Effect.gen(function* () {
			const finish = yield* streamFinishPart(disjointReasoningUsage, { omitUsage: true })

			expect(finish.reason).toBe("stop")
			// Nothing reported usage, and nothing may invent it: the reader takes every field as
			// optional, and a zero would be indistinguishable from a free call.
			expect(finish.usage.inputTokens.total).toBeUndefined()
			expect(finish.usage.outputTokens.total).toBeUndefined()
		}),
	)
})

/**
 * The decision model's own transport check.
 *
 * Clef is a native `ai/run` model rather than a chat completion, and the only honest way to check
 * that the model id, the questions and the Cloudflare credential all reach it is to watch what
 * leaves.
 */
describe("layerDecisionModel — Clef on Workers AI", () => {
	const workersAiEnv: LlmSettings = {
		CLOUDFLARE_ACCOUNT_ID: "test-account",
		CLOUDFLARE_API_KEY: Redacted.make("cf-key"),
	}

	const ticket = Decision.make({
		input: Schema.Struct({ message: Schema.String }),
		decisions: {
			department: Decision.classify({
				instructions: "Which team owns this ticket",
				criteria: { billing: "Charges and refunds", technical: "Bugs and outages" },
			}),
		},
	})

	const captureDecision = (env: LlmSettings): Effect.Effect<CapturedRequest> =>
		Effect.gen(function* () {
			let captured: CapturedRequest | undefined

			const fakeFetch: typeof globalThis.fetch = async (input, init) => {
				const headers: Record<string, string> = {}
				new Headers(init?.headers).forEach((value, key) => {
					headers[Str.toLowerCase(key)] = value
				})
				const bodyText = await new Response(init?.body ?? "{}").text()
				captured = {
					url: input instanceof Request ? input.url : input.toString(),
					headers,
					body: JSON.parse(bodyText) as Record<string, unknown>,
				}
				return new Response(JSON.stringify({ error: "captured" }), { status: 400 })
			}

			yield* DecisionModel.decide(ticket, { input: { message: "refund me" } }).pipe(
				Effect.ignore,
				Effect.provide(layerDecisionModel(env)),
				Effect.provideService(FetchHttpClient.Fetch, fakeFetch),
			)

			if (captured === undefined) return yield* Effect.die("no request reached the transport")
			return captured
		})

	it.live("posts the model variant and the decision's questions to the run endpoint", () =>
		Effect.gen(function* () {
			const captured = yield* captureDecision(workersAiEnv)

			assert.strictEqual(
				captured.url,
				`https://api.cloudflare.com/client/v4/accounts/test-account/ai/run/${DEFAULT_DECISION_MODEL}`,
			)
			assert.strictEqual(captured.headers.authorization, "Bearer cf-key")
			assert.strictEqual(captured.body.model, "clef")
			assert.deepStrictEqual(captured.body.questions, {
				department: {
					type: "choice",
					instructions: "Which team owns this ticket",
					criteria: { billing: "Charges and refunds", technical: "Bugs and outages" },
				},
			})
		}),
	)

	it.live("sends score levels as descriptions and keys the answer's probabilities by label", () =>
		Effect.gen(function* () {
			const severity = Decision.make({
				input: Schema.Struct({ message: Schema.String }),
				decisions: {
					severity: Decision.rate({
						instructions: "How urgent is this incident",
						criteria: [
							{ label: "low", description: "Cosmetic, no user impact" },
							{ label: "medium", description: "Degraded for some users" },
							{ label: "high", description: "Outage or data loss" },
						],
					}),
				},
			})
			let questions: unknown
			const fakeFetch: typeof globalThis.fetch = async (_input, init) => {
				const body = JSON.parse(await new Response(init?.body ?? "{}").text()) as Record<
					string,
					unknown
				>
				questions = body.questions
				const answer = { type: "score", score: 2, probabilities: { "0": 0.1, "1": 0.2, "2": 0.7 } }
				const output = { answers: { severity: answer }, usage: { input_tokens: 1, output_tokens: 1 } }
				return new Response(JSON.stringify({ result: output }), { status: 200 })
			}

			const response = yield* DecisionModel.decide(severity, { input: { message: "db down" } }).pipe(
				Effect.provide(layerDecisionModel(workersAiEnv)),
				Effect.provideService(FetchHttpClient.Fetch, fakeFetch),
			)

			assert.deepStrictEqual(questions, {
				severity: {
					type: "score",
					instructions: "How urgent is this incident",
					criteria: ["Cosmetic, no user impact", "Degraded for some users", "Outage or data loss"],
				},
			})
			assert.strictEqual(response.answers.severity.rating, 2)
			assert.strictEqual(response.answers.severity.label, "high")
			assert.deepStrictEqual(response.answers.severity.probabilities, {
				low: 0.1,
				medium: 0.2,
				high: 0.7,
			})
		}),
	)
})

describe("loadLlmSettings", () => {
	const load = (env: Record<string, unknown>) =>
		loadLlmSettings.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))))

	it.effect("reads the env through the ConfigProvider, trimmed, with blanks treated as unset", () =>
		Effect.gen(function* () {
			const settings = yield* load({
				OPENROUTER_API_KEY: " or-key ",
				MAPLE_REGION: " eu ",
				MAPLE_TRIAGE_MODEL_OPENROUTER: "   ",
			})

			assert.strictEqual(Redacted.value(settings.OPENROUTER_API_KEY ?? Redacted.make("")), "or-key")
			assert.strictEqual(settings.MAPLE_REGION, "eu")
			assert.strictEqual(settings.MAPLE_TRIAGE_MODEL_OPENROUTER, undefined)
			assert.strictEqual(resolveTriageModel(settings).name, "openai/gpt-6-luna")
		}),
	)
})
