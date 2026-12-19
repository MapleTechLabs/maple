import { describe, expect, it } from "vitest"
import type { ConnectorConfig } from "../../ingress.ts"
import { socketIngress } from "../../ingress.ts"
import { BOT_TOKEN, gatewayProtocol, type GatewayState } from "./gateway.ts"
import { INTENTS, MESSAGE_CONTENT_INTENT, OP } from "./gateway-payloads.ts"

const config: ConnectorConfig = new Map([[BOT_TOKEN, "bot-token"]])
const NOW = 1_700_000_000_000

const state = (overrides: Partial<GatewayState> = {}): GatewayState => ({
	awaitingAck: false,
	...overrides,
})

/** A connected, identified bot — the state most cases start from. */
const ready = (overrides: Partial<GatewayState> = {}): GatewayState =>
	state({
		sessionId: "session-1",
		resumeUrl: "wss://gateway-us-east1-b.discord.gg",
		sequence: 7,
		heartbeatIntervalMs: 41_250,
		botUserId: "900000000000000001",
		intents: INTENTS,
		...overrides,
	})

const frame = (payload: Record<string, unknown>): string => JSON.stringify(payload)
const sent = (raw: string | undefined): Record<string, unknown> => JSON.parse(raw ?? "{}")

const dispatch = (name: string, data: Record<string, unknown>, seq = 8): string =>
	frame({ op: OP.dispatch, t: name, s: seq, d: data })

const user = (id: string, overrides: Record<string, unknown> = {}) => ({
	id,
	username: `user-${id}`,
	...overrides,
})

describe("the handshake", () => {
	it("identifies on HELLO when there is no session, asking for message content", () => {
		const step = gatewayProtocol.onFrame(
			state(),
			frame({ op: OP.hello, d: { heartbeat_interval: 41_250 } }),
			NOW,
			config,
		)
		const identify = sent(step.send?.[0])
		expect(identify.op).toBe(OP.identify)
		expect(identify.d).toMatchObject({ token: "bot-token", intents: INTENTS })
		// The privileged intent is required, not optional: without it every message the bot was not
		// mentioned in arrives empty and it can neither read a conversation nor answer a follow-up.
		expect(INTENTS & MESSAGE_CONTENT_INTENT).toBe(MESSAGE_CONTENT_INTENT)
		// And the two it has always had, which deliver GUILD_DELETE and MESSAGE_CREATE.
		expect(INTENTS & ((1 << 0) | (1 << 9))).toBe((1 << 0) | (1 << 9))
		expect(step.state.heartbeatIntervalMs).toBe(41_250)
		// The first heartbeat is jittered inside the interval, as Discord asks.
		expect(step.heartbeatAt).toBe(NOW + 20_625)
	})

	it("resumes on HELLO when a session is held", () => {
		const step = gatewayProtocol.onFrame(
			ready(),
			frame({ op: OP.hello, d: { heartbeat_interval: 41_250 } }),
			NOW,
			config,
		)
		const resume = sent(step.send?.[0])
		expect(resume.op).toBe(OP.resume)
		expect(resume.d).toEqual({ token: "bot-token", session_id: "session-1", seq: 7 })
	})

	it("takes the session identity and the bot's own id from READY", () => {
		const step = gatewayProtocol.onFrame(
			state({ heartbeatIntervalMs: 41_250 }),
			dispatch("READY", {
				session_id: "session-2",
				resume_gateway_url: "wss://gateway-eu-west1-a.discord.gg",
				user: { id: "900000000000000001" },
			}),
			NOW,
			config,
		)
		expect(step.state.sessionId).toBe("session-2")
		expect(step.state.botUserId).toBe("900000000000000001")
		expect(step.state.intents).toBe(INTENTS)
		expect(gatewayProtocol.connectUrl(step.state, config)).toBe(
			"wss://gateway-eu-west1-a.discord.gg/?v=10&encoding=json",
		)
	})
})

describe("session lifecycle", () => {
	it("keeps the session on a resumable Invalid Session", () => {
		const step = gatewayProtocol.onFrame(ready(), frame({ op: OP.invalidSession, d: true }), NOW, config)
		expect(step.directive).toEqual({ _tag: "reconnect", closeCode: 4000 })
		expect(step.state.sessionId).toBe("session-1")
	})

	it("forgets the session on a non-resumable Invalid Session, so the next connect identifies", () => {
		const step = gatewayProtocol.onFrame(ready(), frame({ op: OP.invalidSession, d: false }), NOW, config)
		expect(step.state.sessionId).toBeUndefined()
		expect(step.state.sequence).toBeUndefined()
		expect(gatewayProtocol.connectUrl(step.state, config)).toBe(
			"wss://gateway.discord.gg/?v=10&encoding=json",
		)
	})
})

describe("close codes", () => {
	it.each([
		[4004, "a bad token"],
		[4010, "an invalid shard"],
		[4011, "sharding being required"],
		[4012, "an invalid API version"],
		[4013, "an invalid intent"],
		[4014, "a disallowed intent"],
	])("stops on %i (%s) instead of looping", (code) => {
		const step = gatewayProtocol.onClose(ready(), code, "")
		expect(step.directive?._tag).toBe("stop")
		// And only the intent code names the intent: 4004 is a bad token, and sending an operator to
		// the Bot tab over it is a wasted hour.
		if (code !== 4014) {
			expect(step.directive).toMatchObject({
				reason: expect.not.stringContaining("Message Content Intent"),
			})
		}
	})

	it("sends an operator to the portal on 4014, the one fatal code they can fix", () => {
		// The connector asks for exactly one privileged intent, so a disallowed one has exactly one
		// cause and one fix, and the line an operator reads should be that fix.
		const step = gatewayProtocol.onClose(ready(), 4014, "Disallowed intent(s).")
		expect(step.directive).toEqual({
			_tag: "stop",
			reason: expect.stringContaining("Message Content Intent"),
		})
		// And the session is kept rather than reconnected with: the loop stops here.
		expect(step.state).toEqual(ready())
	})

	it.each([
		[4001, "an unknown opcode"],
		[4002, "a decode error"],
		[4003, "not being authenticated"],
		[4005, "already being authenticated"],
	])("reconnects and keeps the session on %i (%s), which Discord marks reconnectable", (code) => {
		// These read like client bugs, and treating them as fatal would take the
		// bot down for hours over something the next connection fixes.
		const step = gatewayProtocol.onClose(ready(), code, "")
		expect(step.directive).toEqual({ _tag: "reconnect", closeCode: 4000 })
		expect(step.state.sessionId).toBe("session-1")
	})

	it.each([4007, 4009])("forgets the session on %i before reconnecting", (code) => {
		const step = gatewayProtocol.onClose(ready(), code, "")
		expect(step.directive?._tag).toBe("reconnect")
		expect(step.state.sessionId).toBeUndefined()
	})
})

describe("messages", () => {
	const message = (overrides: Record<string, unknown> = {}) =>
		dispatch("MESSAGE_CREATE", {
			id: "1000000000000000001",
			channel_id: "2000000000000000002",
			guild_id: "3000000000000000003",
			author: user("4000000000000000004", { global_name: "Ada" }),
			content: "<@900000000000000001> why is checkout slow?",
			mentions: [user("900000000000000001")],
			...overrides,
		})

	it("reads a payload carrying every field a real one does", () => {
		// The schemas name a fraction of a message object. Nothing may reject a
		// payload for the rest of it, which is the failure mode a hand-written
		// fixture never reproduces.
		const step = gatewayProtocol.onFrame(
			ready(),
			message({
				author: user("4000000000000000004", {
					avatar: null,
					discriminator: "0",
					public_flags: 0,
					avatar_decoration_data: null,
				}),
				mentions: [user("900000000000000001", { bot: true, member: { roles: [] } })],
				timestamp: "2026-09-20T09:00:00.000000+00:00",
				edited_timestamp: null,
				tts: false,
				attachments: [],
				embeds: [],
				pinned: false,
				mention_everyone: false,
				mention_roles: [],
				type: 0,
				flags: 0,
				nonce: "1000000000000000000",
				referenced_message: null,
			}),
			NOW,
			config,
		)
		expect(step.events?.[0]).toMatchObject({ mentionsBot: true })
	})

	it("prefers the server nickname as the display name", () => {
		const step = gatewayProtocol.onFrame(ready(), message({ member: { nick: "Ada L." } }), NOW, config)
		expect(step.events?.[0]).toMatchObject({ author: { displayName: "Ada L." } })
	})
})

describe("component clicks", () => {
	const interaction = (overrides: Record<string, unknown> = {}) =>
		dispatch("INTERACTION_CREATE", {
			id: "6000000000000000006",
			application_id: "7000000000000000007",
			token: "interaction-token",
			type: 3,
			guild_id: "3000000000000000003",
			channel_id: "2000000000000000002",
			message: { id: "1000000000000000001" },
			data: { custom_id: "approval:abc123", component_type: 2 },
			member: { user: user("4000000000000000004", { global_name: "Ada" }) },
			...overrides,
		})

	it("maps a click to an action event naming who clicked, and nothing about their powers", () => {
		const step = gatewayProtocol.onFrame(ready(), interaction(), NOW, config)
		expect(step.events).toEqual([
			{
				type: "action",
				connector: "discord",
				workspaceId: "3000000000000000003",
				channelId: "2000000000000000002",
				messageId: "1000000000000000001",
				actionToken: "approval:abc123",
				// An identity only: whether they may approve is whether they linked this account
				// to a Maple user, which Discord cannot answer and is never asked.
				actor: { id: "4000000000000000004", displayName: "Ada" },
				// The interaction's follow-up webhook, which is how only the clicker is answered.
				replyHandle: "7000000000000000007/interaction-token",
			},
		])
	})
})

describe("leaving a server", () => {
	it("rides out an outage, which is the same dispatch with `unavailable`", () => {
		const step = gatewayProtocol.onFrame(
			ready(),
			dispatch("GUILD_DELETE", { id: "3000000000000000003", unavailable: true }),
			NOW,
			config,
		)
		expect(step.events ?? []).toEqual([])
	})
})

describe("state the host persists", () => {
	const ingress = socketIngress(gatewayProtocol)

	it("survives a round trip through the host's opaque string", () => {
		const opened = ingress.onOpen(ingress.initialState, NOW)
		const hello = ingress.onFrame(
			opened.state,
			frame({ op: OP.hello, d: { heartbeat_interval: 41_250 } }),
			NOW,
			config,
		)
		const beat = ingress.heartbeat(hello.state, NOW + 20_625)
		expect(sent(beat.send?.[0])).toEqual({ op: OP.heartbeat, d: null })
		expect(beat.heartbeatAt).toBe(NOW + 20_625 + 41_250)
	})
})
