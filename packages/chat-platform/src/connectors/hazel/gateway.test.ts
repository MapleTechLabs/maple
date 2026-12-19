import { describe, expect, it } from "vitest"
import type { ConnectorConfig } from "../../ingress.ts"

import { BOT_TOKEN_CONFIG, GATEWAY_URL } from "./api.ts"
import { gatewayProtocol, type GatewayState } from "./gateway.ts"
import { SESSION_CONFLICT_REASON } from "./gateway-payloads.ts"
import { DateTime, Array as Arr } from "effect"

const config: ConnectorConfig = new Map([[BOT_TOKEN_CONFIG, "hzl_bot_token"]])
const NOW = 1_700_000_000_000
const BOT_USER = "11111111-1111-4111-8111-111111111111"
const ADA = "22222222-2222-4222-8222-222222222222"
const ORG = "33333333-3333-4333-8333-333333333333"
const CHANNEL = "44444444-4444-4444-8444-444444444444"

const ready = (overrides: Partial<GatewayState> = {}): GatewayState => ({
	awaitingAck: false,
	sessionId: "session-1",
	offset: "0000000000000007",
	heartbeatIntervalMs: 25_000,
	botUserId: BOT_USER,
	...overrides,
})

const frame = (payload: Record<string, unknown>): string => JSON.stringify(payload)
const sent = (raw: string | undefined): Record<string, unknown> => JSON.parse(raw ?? "{}")

const messageCreate = (content: string, overrides: Record<string, unknown> = {}) => ({
	schemaVersion: 1,
	deliveryId: "d1",
	partitionKey: `org:${ORG}:channel:${CHANNEL}`,
	occurredAt: NOW,
	idempotencyKey: "k1",
	eventType: "message.create",
	payload: {
		id: "55555555-5555-4555-8555-555555555555",
		channelId: CHANNEL,
		authorId: ADA,
		content,
		embeds: null,
		replyToMessageId: null,
		threadChannelId: null,
		createdAt: DateTime.formatIso(DateTime.makeUnsafe(NOW)),
		updatedAt: null,
		deletedAt: null,
	},
	author: { id: ADA, displayName: "Ada Lovelace", isBot: false },
	...overrides,
})

const dispatch = (events: ReadonlyArray<unknown>, nextOffset = "0000000000000008") =>
	frame({ op: "DISPATCH", sessionId: "session-1", events, nextOffset })

describe("the handshake", () => {
	it("waits for HELLO, then identifies from new events only", () => {
		const opened = gatewayProtocol.onOpen({ awaitingAck: false }, NOW)
		expect(opened.send).toBeUndefined()
		expect(opened.heartbeatAt).toBe(NOW + 20_000)
		const hello = gatewayProtocol.onFrame(
			opened.state,
			frame({ op: "HELLO", heartbeatIntervalMs: 25_000 }),
			NOW,
			config,
		)
		expect(hello.send && Arr.map(hello.send, sent)).toEqual([
			{ op: "IDENTIFY", botToken: "hzl_bot_token", resumeOffset: "now" },
		])
		expect(hello.heartbeatAt).toBe(NOW + 25_000)
		expect(gatewayProtocol.connectUrl(hello.state, config)).toBe(GATEWAY_URL)
	})
})

describe("dispatch", () => {
	it("reports a mention without the bot's own markup, named after its author", () => {
		const step = gatewayProtocol.onFrame(
			ready(),
			dispatch([messageCreate(`@[userId:${BOT_USER}] why is checkout slow?`)]),
			NOW,
			config,
		)
		expect(step.events).toEqual([
			{
				type: "message",
				connector: "hazel",
				workspaceId: ORG,
				channelId: CHANNEL,
				messageId: "55555555-5555-4555-8555-555555555555",
				author: { id: ADA, displayName: "Ada Lovelace", isBot: false },
				text: "why is checkout slow?",
				mentionsBot: true,
			},
		])
	})
})

describe("keeping the connection", () => {
	it("heartbeats on its session and reconnects when one goes unanswered", () => {
		const beat = gatewayProtocol.heartbeat(ready(), NOW)
		expect(beat.send && Arr.map(beat.send, sent)).toEqual([{ op: "HEARTBEAT", sessionId: "session-1" }])
		expect(beat.heartbeatAt).toBe(NOW + 25_000)
		const acked = gatewayProtocol.onFrame(beat.state, frame({ op: "HEARTBEAT_ACK" }), NOW, config)
		expect(acked.state.awaitingAck).toBe(false)
		expect(gatewayProtocol.heartbeat(beat.state, NOW + 25_000).directive?._tag).toBe("reconnect")
	})

	it("stops on a refused token, keeps the session through a conflict, and forgets it otherwise", () => {
		const refused = gatewayProtocol.onFrame(
			ready(),
			frame({ op: "INVALID_SESSION", reason: "Invalid bot token" }),
			NOW,
			config,
		)
		expect(refused.directive?._tag).toBe("stop")
		const conflict = gatewayProtocol.onFrame(
			ready(),
			frame({ op: "INVALID_SESSION", reason: SESSION_CONFLICT_REASON }),
			NOW,
			config,
		)
		expect(conflict).toMatchObject({
			state: { sessionId: "session-1" },
			directive: { _tag: "reconnect" },
		})
		const replaced = gatewayProtocol.onFrame(
			ready(),
			frame({ op: "INVALID_SESSION", reason: "session resumed by another connection" }),
			NOW,
			config,
		)
		expect(replaced.state.sessionId).toBeUndefined()
		expect(replaced.state.offset).toBe("0000000000000007")
	})
})
