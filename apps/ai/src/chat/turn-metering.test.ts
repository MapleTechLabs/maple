/**
 * What a chat turn charges, and under which idempotency key.
 *
 * The key is the whole subject. Metering used to hang off `submit_diagnosis` keyed on the bare
 * investigation id, so an investigation was billed once no matter how many turns it went on to
 * cost — and a turn that failed before reaching the tool was billed nothing at all. Most of the
 * assertions here are about a charge that used to be silently deduplicated away.
 *
 * The rest are about the routing: `meterTurn` is the single meter on this path, so it has to charge
 * an investigation turn as `triage`, an attended chat turn as `chat` and a bot turn as `bot` — one
 * of the three, never two. The source it picks must be the surface the turn actually ran on, which
 * is why it resolves the same `profileForTurn` label the toolkit is built from.
 */
import {
	type ChatTurnOrigin,
	ChatConnectorId,
	ChatConversationKey,
	connectorSessionId,
} from "@maple/domain/chat-session"
import { ExternalUserId, OrgId } from "@maple/primitives"
import { DateTime, ConfigProvider, Effect, Logger, Schema, Array as Arr, String as Str } from "effect"
import { FetchHttpClient } from "effect/http"
import { afterEach, assert, beforeEach, describe, it } from "vitest"
import type { AiModelSpend } from "@maple/backend/services/billing/autumn-tracker"
import { PrReviewId } from "@maple/domain/http"
import { ownBillingCustomer } from "@maple/backend/services/billing/billing-customer"
import { meterTurn, recordReviewCost } from "./turn-runner"

const ORG = "org_test"
const INVESTIGATION = "0199a4d1-9f3c-7c8e-b2a1-3f5e7d9c1b40"

const orgId = Schema.decodeSync(OrgId)(ORG)

/** The customer the turn bills to; the org itself, as for every unlinked org. */
const customerId = ownBillingCustomer(orgId)

const connectorId = Schema.decodeSync(ChatConnectorId)("testchat")
const conversationKey = Schema.decodeSync(ChatConversationKey)("c1")

const CONNECTOR_ORIGIN: ChatTurnOrigin = {
	kind: "connector",
	connectorId,
	workspaceId: "w1",
	externalUserId: Schema.decodeSync(ExternalUserId)("u-1"),
	displayName: "Ada",
}

const config = ConfigProvider.layer(ConfigProvider.fromUnknown({ AUTUMN_SECRET_KEY: "sk_test" }))

const turn = (sessionId: string, messageId: string) => ({ sessionId, messageId })

interface Tracked {
	readonly featureId: string
	readonly value: number
	readonly key: string
}

interface Charged {
	readonly modelId: string
	readonly inputTokens: number
	readonly outputTokens: number
	readonly cacheReadTokens: number
	/** `track_tokens` carries its key in the `Idempotency-Key` header, not the body. */
	readonly key: string | null
}

/** The track body the tracker builds; read back field by field rather than asserted into shape. */
const trackedFrom = (body: unknown): Tracked => {
	const fields = body as Record<string, unknown>
	return {
		featureId: String(fields["feature_id"]),
		value: Number(fields["value"]),
		key: String(fields["idempotency_key"]),
	}
}

const chargedFrom = (body: unknown, key: string | null): Charged => {
	const fields = body as Record<string, unknown>
	return {
		modelId: String(fields["model_id"]),
		inputTokens: Number(fields["input_tokens"]),
		outputTokens: Number(fields["output_tokens"]),
		cacheReadTokens: Number(fields["cache_read_tokens"]),
		key,
	}
}

let tracked: Array<Tracked>
let charged: Array<Charged>
let realFetch: typeof globalThis.fetch

beforeEach(() => {
	tracked = []
	charged = []
	realFetch = globalThis.fetch
	globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		// The HttpClient sends the JSON body as bytes.
		const body = init?.body
		const text =
			typeof body === "string"
				? body
				: body instanceof Uint8Array
					? new TextDecoder().decode(body)
					: "{}"
		const request = new Request(input, init)
		if (Str.endsWith("/v1/balances.track_tokens")(request.url)) {
			charged.push(chargedFrom(JSON.parse(text), request.headers.get("idempotency-key")))
		} else {
			tracked.push(trackedFrom(JSON.parse(text)))
		}
		return new Response("{}", { status: 200 })
	}
})

afterEach(() => {
	globalThis.fetch = realFetch
})

const meter = (
	sessionId: string,
	messageId: string,
	input: number,
	output: number,
	origin: ChatTurnOrigin = { kind: "app" },
	configLayer: typeof config = config,
	charges: Array<AiModelSpend> = [],
) =>
	Effect.runPromise(
		meterTurn(turn(sessionId, messageId), customerId, origin, { input, output, charges }).pipe(
			Effect.provide(configLayer),
			// Read the global per call: the tests swap `globalThis.fetch`, and the default reference caches it.
			Effect.provideService(FetchHttpClient.Fetch, (input, init) => globalThis.fetch(input, init)),
		),
	)

const keysFor = (featureId: string) =>
	Arr.map(
		Arr.filter(tracked, (t) => t.featureId === featureId),
		(t) => t.key,
	)

describe("meterTurn", () => {
	it("charges nothing for a turn on the org's own OpenRouter key", async () => {
		await Effect.runPromise(
			meterTurn(
				turn(`${ORG}:inv-${INVESTIGATION}`, "msg-1"),
				customerId,
				{ kind: "app" },
				{
					input: 1200,
					output: 340,
					charges: [
						{
							modelId: "openrouter/z-ai/glm-5.3-flash",
							inputTokens: 1200,
							outputTokens: 340,
							cacheReadTokens: 0,
							cacheWriteTokens: 0,
							reasoningTokens: 0,
						},
					],
				},
				{ ownKey: true },
			).pipe(
				Effect.provide(config),
				Effect.provideService(FetchHttpClient.Fetch, (input, init) => globalThis.fetch(input, init)),
			),
		)

		assert.deepEqual(tracked, [])
		assert.deepEqual(charged, [])
	})

	// Exactly one charge per feature: a second meter keyed `chat` on the same turn would not
	// deduplicate against this `triage` key, and every investigation turn would bill twice.
	it("charges input and output under a key that carries the turn", async () => {
		await meter(`${ORG}:inv-${INVESTIGATION}`, "msg-1", 1200, 340)

		assert.deepEqual(
			Arr.map(tracked, (t) => ({ featureId: t.featureId, value: t.value })),
			[
				{ featureId: "ai_input_tokens", value: 1200 },
				{ featureId: "ai_output_tokens", value: 340 },
			],
		)
		assert.deepEqual(keysFor("ai_input_tokens"), [`${INVESTIGATION}:turn-msg-1:triage:input`])
		assert.deepEqual(keysFor("ai_output_tokens"), [`${INVESTIGATION}:turn-msg-1:triage:output`])
	})

	it("bills every turn of an investigation, not just the first", async () => {
		await meter(`${ORG}:inv-${INVESTIGATION}`, "msg-1", 1000, 100)
		await meter(`${ORG}:inv-${INVESTIGATION}`, "msg-2", 2000, 200)
		await meter(`${ORG}:inv-${INVESTIGATION}`, "msg-3", 3000, 300)

		// The regression this guards: one shared key collapsed all three follow-ups into one charge.
		assert.deepEqual(keysFor("ai_input_tokens"), [
			`${INVESTIGATION}:turn-msg-1:triage:input`,
			`${INVESTIGATION}:turn-msg-2:triage:input`,
			`${INVESTIGATION}:turn-msg-3:triage:input`,
		])
		assert.strictEqual(
			Arr.reduce(
				Arr.filter(tracked, (t) => t.featureId === "ai_input_tokens"),
				0,
				(sum, t) => sum + t.value,
			),
			6000,
		)
	})

	it("reuses one key across retries of the same turn", async () => {
		await meter(`${ORG}:inv-${INVESTIGATION}`, "msg-1", 1000, 100)
		await meter(`${ORG}:inv-${INVESTIGATION}`, "msg-1", 1000, 100)

		assert.deepEqual(keysFor("ai_input_tokens"), [
			`${INVESTIGATION}:turn-msg-1:triage:input`,
			`${INVESTIGATION}:turn-msg-1:triage:input`,
		])
	})

	it("keeps its keys disjoint from the fan-out's attempt keys", async () => {
		// The fan-out meters the same investigation as `<id>:<attempt>`. A turn id that happens to
		// be "1" must not land on the key attempt 1 already used, or one of the two goes unbilled.
		await meter(`${ORG}:inv-${INVESTIGATION}`, "1", 500, 50)

		assert.deepEqual(keysFor("ai_input_tokens"), [`${INVESTIGATION}:turn-1:triage:input`])
		assert.notInclude(keysFor("ai_input_tokens"), `${INVESTIGATION}:1:triage:input`)
	})

	it("charges a turn that spent only input", async () => {
		// A turn that died mid-step still burned its prompt. It used to bill nothing at all.
		await meter(`${ORG}:inv-${INVESTIGATION}`, "msg-1", 900, 0)

		assert.deepEqual(
			Arr.map(tracked, (t) => t.featureId),
			["ai_input_tokens"],
		)
	})

	it("charges nothing for a turn that spent nothing", async () => {
		await meter(`${ORG}:inv-${INVESTIGATION}`, "msg-1", 0, 0)

		assert.deepEqual(tracked, [])
	})

	it("charges a plain chat session as `chat`, keyed on the session and the turn", async () => {
		await meter(`${ORG}:default`, "msg-1", 1000, 100)

		assert.deepEqual(keysFor("ai_input_tokens"), [`${ORG}:default:msg-1:chat:input`])
		assert.deepEqual(keysFor("ai_output_tokens"), [`${ORG}:default:msg-1:chat:output`])
	})

	it("charges a connector turn as `bot`", async () => {
		// Same features and the same org; the source is what separates a connector's spend from the
		// in-app chat it shares this runner with. Built rather than spelled, so the tab format lives
		// in one place.
		const session = connectorSessionId(orgId, connectorId, conversationKey)
		await meter(session, "msg-1", 1000, 100, CONNECTOR_ORIGIN)

		assert.deepEqual(keysFor("ai_input_tokens"), [`${session}:msg-1:bot:input`])
		assert.deepEqual(keysFor("ai_output_tokens"), [`${session}:msg-1:bot:output`])
	})

	it("charges by origin, not by session id", async () => {
		// The source comes from the origin's profile — the same one the toolkit is built from —
		// never from the session id.
		await meter(`${ORG}:default`, "msg-1", 1000, 100, CONNECTOR_ORIGIN)

		assert.deepEqual(keysFor("ai_input_tokens"), [`${ORG}:default:msg-1:bot:input`])
	})

	it("skips tracking when the secret key is set but blank", async () => {
		// A blank key reads as unset, as an absent one does: no request with an empty bearer.
		const blankKey = ConfigProvider.layer(ConfigProvider.fromUnknown({ AUTUMN_SECRET_KEY: "  " }))

		await meter(`${ORG}:default`, "msg-1", 1000, 100, { kind: "app" }, blankKey)

		assert.deepEqual(tracked, [])
	})

	it("survives a tracker that rejects, rather than failing a delivered answer", async () => {
		// This runs in `Effect.ensuring` on the turn's own program: a defect escaping here would
		// turn an answer the user already has into a failed turn.
		globalThis.fetch = () => Promise.reject(new Error("autumn is down"))

		await meter(`${ORG}:inv-${INVESTIGATION}`, "msg-1", 1000, 100)

		assert.deepEqual(tracked, [])
	})

	it("gives up on a tracker that never answers, rather than holding the turn slot", async () => {
		// `endTurn` waits on this finalizer, and a wedged slot is only reclaimed after `TURN_STALE_MS`.
		globalThis.fetch = () => new Promise<Response>(() => {})

		const started = DateTime.nowUnsafe().epochMilliseconds
		await meter(`${ORG}:inv-${INVESTIGATION}`, "msg-1", 1000, 100)

		assert.isBelow(DateTime.nowUnsafe().epochMilliseconds - started, 30_000, "metering did not give up")
		assert.deepEqual(tracked, [])
	})

	it("charges an `inv-` tab whose id is not an investigation id as plain chat", async () => {
		// Same guard `submit_diagnosis` applies: the set of sessions that bill as *triage* is
		// exactly the set that gets the tool. It is still a turn, so it still bills — as chat.
		await meter(`${ORG}:inv-not-a-uuid`, "msg-1", 1000, 100)

		assert.deepEqual(keysFor("ai_input_tokens"), [`${ORG}:inv-not-a-uuid:msg-1:chat:input`])
	})

	it("bounds the tracker request itself, not just the finalizer", async () => {
		// Belt and braces: `METERING_TIMEOUT` abandons the wait, the tracker's `TRACK_TIMEOUT` aborts
		// the request. Without the abort the fetch outlives the turn on an isolate that is winding down.
		const signals: Array<AbortSignal | null | undefined> = []
		const passthrough = globalThis.fetch
		globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
			signals.push(init?.signal)
			return passthrough(input, init)
		}

		await meter(`${ORG}:default`, "msg-1", 1000, 100)

		assert.isNotEmpty(signals)
		for (const signal of signals) assert.instanceOf(signal, AbortSignal)
	})
})

const GLM = "openrouter/z-ai/glm-5.3-flash"
const SONNET = "openrouter/anthropic/claude-sonnet-5.5"

const charge = (
	modelId: string,
	inputTokens: number,
	outputTokens: number,
	cacheReadTokens = 0,
): AiModelSpend => ({
	modelId,
	inputTokens,
	outputTokens,
	cacheReadTokens,
	cacheWriteTokens: 0,
	reasoningTokens: 0,
})

describe("meterTurn AI credits", () => {
	const meterCharges = (sessionId: string, messageId: string, charges: Array<AiModelSpend>) =>
		meter(sessionId, messageId, 5000, 500, { kind: "app" }, config, charges)

	it("charges every model call by model, in exclusive pools", async () => {
		await meterCharges(`${ORG}:default`, "msg-1", [
			charge(GLM, 1000, 200, 3000),
			charge(SONNET, 1000, 300),
		])

		assert.deepEqual(charged, [
			{
				modelId: GLM,
				inputTokens: 1000,
				outputTokens: 200,
				cacheReadTokens: 3000,
				key: `${ORG}:default:msg-1:chat:credits:0`,
			},
			{
				modelId: SONNET,
				inputTokens: 1000,
				outputTokens: 300,
				cacheReadTokens: 0,
				key: `${ORG}:default:msg-1:chat:credits:1`,
			},
		])
	})

	it("keeps the legacy token meter running beside it", async () => {
		await meterCharges(`${ORG}:default`, "msg-1", [charge(GLM, 1000, 200)])

		assert.deepEqual(keysFor("ai_input_tokens"), [`${ORG}:default:msg-1:chat:input`])
		assert.strictEqual(charged.length, 1)
	})

	it("keys an investigation's charges on the investigation turn, as triage", async () => {
		await meterCharges(`${ORG}:inv-${INVESTIGATION}`, "msg-2", [charge(GLM, 1000, 200)])

		assert.deepEqual(
			Arr.map(charged, (c) => c.key),
			[`${INVESTIGATION}:turn-msg-2:triage:credits:0`],
		)
	})

	it("reuses the same keys when a turn is metered again", async () => {
		await meterCharges(`${ORG}:default`, "msg-1", [charge(GLM, 1000, 200)])
		await meterCharges(`${ORG}:default`, "msg-1", [charge(GLM, 1000, 200)])

		assert.deepEqual(
			Arr.map(charged, (c) => c.key),
			[`${ORG}:default:msg-1:chat:credits:0`, `${ORG}:default:msg-1:chat:credits:0`],
		)
	})

	it("treats a 409 as a charge Autumn already counted, and warns on any other refusal", async () => {
		// A retried turn reuses its keys, so Autumn's 409 is the expected answer, not a failure.
		const warningsFor = async (status: number) => {
			const warnings: Array<unknown> = []
			globalThis.fetch = async () => new Response("{}", { status })
			await Effect.runPromise(
				meterTurn(
					turn(`${ORG}:default`, "msg-1"),
					customerId,
					{ kind: "app" },
					{
						input: 1000,
						output: 200,
						charges: [charge(GLM, 1000, 200)],
					},
				).pipe(
					Effect.provide(config),
					Effect.provideService(FetchHttpClient.Fetch, (input, init) =>
						globalThis.fetch(input, init),
					),
					Effect.provide(Logger.layer([Logger.make(({ message }) => void warnings.push(message))])),
				),
			)
			return warnings
		}

		assert.deepEqual(await warningsFor(409), [])
		assert.isNotEmpty(await warningsFor(400))
	})

	it("skips a charge that spent nothing, without shifting the others' keys", async () => {
		await meterCharges(`${ORG}:default`, "msg-1", [charge(GLM, 0, 0), charge(SONNET, 1000, 100)])

		assert.deepEqual(
			Arr.map(charged, (c) => c.key),
			[`${ORG}:default:msg-1:chat:credits:1`],
		)
	})

	it("bills a charge the provider priced at its cost plus the markup, not from Autumn's rates", async () => {
		await meterCharges(`${ORG}:default`, "msg-1", [
			{ ...charge(GLM, 1000, 200, 3000), providerCostMicrousd: 2_500_000 },
			charge(SONNET, 1000, 300),
		])

		assert.deepEqual(
			Arr.filter(tracked, (t) => t.featureId === "ai_credits"),
			[{ featureId: "ai_credits", value: 3, key: `${ORG}:default:msg-1:chat:credits:0` }],
		)
		assert.deepEqual(
			Arr.map(charged, (c) => [c.modelId, c.key]),
			[[SONNET, `${ORG}:default:msg-1:chat:credits:1`]],
		)
	})
})

describe("recordReviewCost", () => {
	const REVIEW = Schema.decodeSync(PrReviewId)("00000000-0000-4000-9000-000000000001")
	const org = Schema.decodeSync(OrgId)(ORG)
	const record = (reviewId: typeof REVIEW | undefined, charges: Array<AiModelSpend>, ownKey: boolean) => {
		const added: Array<number> = []
		const reviews = {
			addCost: (_orgId: OrgId, _reviewId: typeof REVIEW, cost: number) =>
				Effect.sync(() => void added.push(cost)),
		}
		return Effect.runPromise(recordReviewCost(reviews, org, reviewId, { charges }, ownKey)).then(
			() => added,
		)
	}
	const priced = (providerCostMicrousd: number): AiModelSpend => ({
		...charge(GLM, 1000, 100),
		providerCostMicrousd,
	})

	it("adds the reported cost of every priced call to the review", async () => {
		assert.deepEqual(
			await record(REVIEW, [priced(1_000), charge(SONNET, 10, 10), priced(250)], false),
			[1_250],
		)
	})

	it("records 0 on the org's own key, which Maple does not bill", async () => {
		assert.deepEqual(await record(REVIEW, [priced(1_000)], true), [0])
	})

	it("records nothing outside a review, or when no call was priced", async () => {
		assert.deepEqual(await record(undefined, [priced(1_000)], false), [])
		assert.deepEqual(await record(REVIEW, [charge(GLM, 1000, 100)], false), [])
	})
})
