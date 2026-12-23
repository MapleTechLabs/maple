import type { AlertDestinationRow } from "@maple/db/tables"
import { ChatOutboundError, chatConnectorId, type ChatAlertBlock, type ChatBlock } from "@maple/chat-platform"
import { AlertDestinationId, ChatWorkspaceId, OrgId } from "@maple/domain/http"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema, Array as Arr } from "effect"
import { FetchHttpClient } from "effect/http"
import { chatDeliveryFailure } from "../../ChatAlertPoster"
import type { DispatchContext } from "../context"
import { dispatchDelivery } from "../dispatch"
import type { ChatAlertPost, EffectTransportDeps, RenderInput, SecretConfigOf } from "../Transport"
import { buildChatAlertBlocks, chatTransport } from "./chat"
import { unusedLinear } from "../delivery-test-support"

/**
 * The `chat` destination above the connector: what it asks a connector to post, and how a
 * connector's refusal becomes the delivery queue's failure class. No platform is named here — the
 * connector is `testchat`, and what the platform does with the blocks is its own test's business.
 */

const ORG = Schema.decodeSync(OrgId)("org_1")
const WORKSPACE = Schema.decodeSync(ChatWorkspaceId)("11111111-1111-4111-8111-111111111111")
const LINK = "https://web.localhost/alerts"
const CHAT = "https://web.localhost/alerts/rule_1"

const config: SecretConfigOf<"chat"> = {
	type: "chat",
	workspaceId: WORKSPACE,
	channelId: "channel-1",
	channelName: "incidents",
}

const destinationRow: AlertDestinationRow = {
	id: Schema.decodeSync(AlertDestinationId)("7c6b5a49-3821-4e0f-9d8c-7b6a59483726"),
	orgId: ORG,
	name: "Incidents",
	type: "chat",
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

const context: DispatchContext = {
	deliveryKey: "org_1:dest_1:delivery",
	destination: destinationRow,
	publicConfig: { summary: "Acme Engineering", channelLabel: "#incidents" },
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
	sparkline: "▁▂▅▇",
	sentAtMs: 1_700_000_000_000,
	chartUrl: "https://charts.localhost/c.png",
}

const inputFor = (overrides: Partial<RenderInput<SecretConfigOf<"chat">>> = {}) => ({
	config,
	context,
	linkUrl: LINK,
	productName: "Maple",
	chatUrl: CHAT,
	payloadJson: "{}",
	templated: null,
	...overrides,
})

const cardOf = (blocks: ReadonlyArray<ChatBlock>): ChatAlertBlock => {
	assert.strictEqual(blocks.length, 1)
	const [block] = blocks
	if (block?.kind !== "alert") throw new Error("expected one alert block")
	return block
}

const TESTCHAT = chatConnectorId("testchat")

const outboundError = (extra: {
	readonly status?: number
	readonly reason?: Exclude<ChatOutboundError["reason"], undefined>
}) => new ChatOutboundError({ message: "refused", connectorId: TESTCHAT, operation: "post", ...extra })

it("chat alert blocks", () => {
	{
		// is the alert card: title, summary, severity and group, chart, links, footer
		const card = cardOf(buildChatAlertBlocks(inputFor()))
		assert.strictEqual(card.title, "\u{1F6A8} Checkout error rate: Triggered")
		assert.strictEqual(card.color, "#e01e5a")
		assert.include(card.summary, "**Error Rate** is **8%**")
		assert.deepStrictEqual(
			Arr.map(card.fields, (field) => field.label),
			["Severity", "Group"],
		)
		assert.strictEqual(card.fields[1]?.value, "`checkout`")
		assert.strictEqual(card.imageUrl, "https://charts.localhost/c.png")
		assert.deepStrictEqual(card.links, [{ label: "Open in Maple", url: LINK, primary: true }])
		assert.deepStrictEqual(card.footer, ["\u{1F341} Maple Alerts", "`▁▂▅▇`", "Incident `inc_1`"])
		assert.strictEqual(card.sentAtMs, 1_700_000_000_000)
	}
	{
		// a product's org gets a card that opens in and signs as that product
		const card = cardOf(buildChatAlertBlocks(inputFor({ productName: "Acme" })))
		assert.deepStrictEqual(card.links, [{ label: "Open in Acme", url: LINK, primary: true }])
		assert.strictEqual(card.footer[0], "Acme Alerts")
	}
	{
		// offers an open incident's firing card the ack control, with who acknowledged it
		assert.deepStrictEqual(cardOf(buildChatAlertBlocks(inputFor())).acknowledge, {
			incidentId: "inc_1",
			acknowledgedBy: null,
		})
		const acked = cardOf(
			buildChatAlertBlocks(inputFor({ context: { ...context, incidentAcknowledgedBy: "Ada" } })),
		)
		assert.deepStrictEqual(acked.acknowledge, { incidentId: "inc_1", acknowledgedBy: "Ada" })
	}

	// gives no ack control to a resolve, a test or a resolved incident
	for (const overrides of [
		{ eventType: "resolve" as const },
		{ eventType: "test" as const },
		{ incidentStatus: "resolved" },
	]) {
		const card = cardOf(buildChatAlertBlocks(inputFor({ context: { ...context, ...overrides } })))
		assert.isUndefined(card.acknowledge)
	}
	{
		// colours a resolve green
		const card = cardOf(buildChatAlertBlocks(inputFor({ context: { ...context, eventType: "resolve" } })))
		assert.strictEqual(card.color, "#2eb67d")
		assert.include(card.title, "Resolved")
	}
	{
		// leaves the group out of an ungrouped rule
		const card = cardOf(
			buildChatAlertBlocks(inputFor({ context: { ...context, groupKey: "__total__" } })),
		)
		assert.deepStrictEqual(
			Arr.map(card.fields, (field) => field.label),
			["Severity"],
		)
	}
	{
		// uses the rule's own template in place of the title and summary
		const card = cardOf(
			buildChatAlertBlocks(
				inputFor({ templated: { title: "Checkout is on fire", body: "Page **Ada**." } }),
			),
		)
		assert.strictEqual(card.title, "Checkout is on fire")
		assert.strictEqual(card.summary, "Page **Ada**.")
		assert.deepStrictEqual(card.fields, [])
		assert.strictEqual(card.links[0]?.url, LINK)
	}
})

describe("chat transport", () => {
	it.effect("posts to the configured channel of the destination's own org, and quotes the message", () => {
		const posts: Array<ChatAlertPost> = []
		const deps: EffectTransportDeps = {
			sendEmail: () => Effect.die("the chat transport sent an email"),
			linear: unusedLinear,
			postChatAlert: (post) =>
				Effect.sync(() => {
					posts.push(post)
					return { connectorName: "Test Chat", messageId: "message-9" }
				}),
		}
		return Effect.gen(function* () {
			const result = yield* chatTransport.send(inputFor(), deps)
			assert.deepStrictEqual(result, {
				providerMessage: "Delivered to Test Chat #incidents",
				providerReference: "message-9",
				responseCode: null,
			})
			assert.strictEqual(posts[0]?.orgId, ORG)
			assert.strictEqual(posts[0]?.workspaceId, WORKSPACE)
			assert.strictEqual(posts[0]?.channelId, "channel-1")
		})
	})
})

describe("chat through dispatchDelivery", () => {
	it.effect("reaches the chat transport from the destination's secret config, fetching nothing", () => {
		const posts: Array<ChatAlertPost> = []
		const fetchFn: typeof fetch = async () => {
			throw new Error("a chat destination made an HTTP request of its own")
		}
		return Effect.gen(function* () {
			const result = yield* dispatchDelivery(context, "{}", 5_000, LINK, CHAT, {
				sendEmail: () => Effect.die("the chat transport sent an email"),
				linear: unusedLinear,
				postChatAlert: (post) =>
					Effect.sync(() => {
						posts.push(post)
						return { connectorName: "Test Chat", messageId: "message-1" }
					}),
			}).pipe(
				Effect.provide(FetchHttpClient.layer),
				Effect.provideService(FetchHttpClient.Fetch, fetchFn),
			)
			assert.strictEqual(result.providerMessage, "Delivered to Test Chat #incidents")
			assert.strictEqual(posts[0]?.workspaceId, WORKSPACE)
			assert.include(cardOf(posts[0]?.blocks ?? []).title, "Checkout error rate")
		})
	})
})

it("chat delivery failures", () => {
	// follows what the platform said was wrong
	assert.strictEqual(
		chatDeliveryFailure(outboundError({ reason: "auth", status: 200 }))._tag,
		"@maple/http/errors/AlertDeliveryAuthError",
	)
	assert.strictEqual(
		chatDeliveryFailure(outboundError({ reason: "not_found" }))._tag,
		"@maple/http/errors/AlertDeliveryTargetMissingError",
	)
	assert.strictEqual(
		chatDeliveryFailure(outboundError({ reason: "rejected" }))._tag,
		"@maple/http/errors/AlertDeliveryRejectedError",
	)

	// retries a rate limit whatever the status, and not a 400 the platform refused
	// Discord answers 400 to both: code 40003 (DMs opened too fast) and 50007 (blocked).
	const tooFast = chatDeliveryFailure(outboundError({ reason: "rate_limited", status: 400 }))
	assert.strictEqual(tooFast._tag, "@maple/http/errors/AlertDeliveryError")
	assert.isTrue(tooFast.error.retryable)
	const blocked = chatDeliveryFailure(outboundError({ reason: "rejected", status: 400 }))
	assert.isFalse(blocked.error.retryable)

	// falls back to the status, and retries what nobody explained
	assert.strictEqual(
		chatDeliveryFailure(outboundError({ status: 403 }))._tag,
		"@maple/http/errors/AlertDeliveryAuthError",
	)
	const rateLimited = chatDeliveryFailure(outboundError({ status: 429 }))
	assert.strictEqual(rateLimited._tag, "@maple/http/errors/AlertDeliveryError")
	assert.isTrue(rateLimited.error.retryable)
	const unexplained = chatDeliveryFailure(outboundError({}))
	assert.strictEqual(unexplained._tag, "@maple/http/errors/AlertDeliveryError")
	assert.strictEqual(unexplained.destinationType, "chat")
	// The connector's own failure rides along on every branch.
	for (const failure of [
		chatDeliveryFailure(outboundError({ reason: "auth" })),
		chatDeliveryFailure(outboundError({ status: 403 })),
		unexplained,
	]) {
		assert.instanceOf(failure.cause, ChatOutboundError)
	}
})

it("posts a card the sender worded, and keeps it as worded once acknowledged", () => {
	const authored = {
		title: "\u{1F7E0} checkout: database 12x slower than usual",
		summary: "Database p90 latency is **1,031ms**.",
		fields: [{ label: "Slowest queries", value: "• `SELECT orders`", wide: true }],
		links: [{ label: "Slowest traces", url: "https://web.localhost/traces" }],
		imageUrl: "https://charts.localhost/card.png",
		atMs: 1_700_000_060_000,
	}
	const card = cardOf(
		buildChatAlertBlocks(
			inputFor({ context: { ...context, card: authored, incidentAcknowledgedBy: "Ada" } }),
		),
	)
	assert.deepInclude(card, {
		title: authored.title,
		summary: authored.summary,
		fields: authored.fields,
		imageUrl: authored.imageUrl,
		imageAlt: `Chart of the last half hour. ${authored.title}`,
		sentAtMs: authored.atMs,
	})
	assert.deepStrictEqual(card.links, [
		{ label: "Open in Maple", url: LINK, primary: true },
		{ label: "Slowest traces", url: "https://web.localhost/traces", primary: false },
	])
	assert.deepStrictEqual(card.acknowledge, { incidentId: "inc_1", acknowledgedBy: "Ada" })
	assert.notInclude(Arr.join(card.footer, " "), "inc_1")
})
