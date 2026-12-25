/**
 * Slack payloads → normalized events, from payloads shaped like the ones its documentation prints.
 *
 * The fixtures are deliberately whole envelopes rather than the fields the mapping happens to
 * read: a decode that started requiring one more key would pass a hand-trimmed fixture and fail a
 * real delivery.
 */
import { describe, expect, it } from "vitest"
import { blockActionsToInbound, eventCallbackToInbound } from "./events"
import { decodeBlockActions, decodeEventRequest } from "./payloads"
import { Option } from "effect"

const BOT = "U0LAN0Z89"

const envelope = (event: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
	token: "z26uFbvR1xHJEdHE1OQiO6t8",
	team_id: "T061EG9R6",
	api_app_id: "A0MDYCDME",
	event,
	type: "event_callback",
	event_id: "Ev0MDYGDKJ",
	event_time: 1_515_449_522,
	authorizations: [
		{
			enterprise_id: null,
			team_id: "T061EG9R6",
			user_id: BOT,
			is_bot: true,
			is_enterprise_install: false,
		},
	],
	is_ext_shared_channel: false,
	event_context: "EC12345",
	...extra,
})

const mapped = (payload: Record<string, unknown>) => {
	const decoded = decodeEventRequest(JSON.stringify(payload))
	if (Option.isNone(decoded)) throw new Error("the fixture did not decode")
	const request = decoded.value
	if (request.type !== "event_callback") throw new Error("the fixture is not an event callback")
	return eventCallbackToInbound(request)
}

describe("slack mentions", () => {
	it("reads a mention it cannot attribute to a bot user verbatim", () => {
		// No `authorizations`: the text is still the question, just with the mention left in it.
		const { authorizations: _dropped, ...unattributed } = envelope({
			type: "app_mention",
			user: "U061F7AUR",
			text: `<@${BOT}> hello`,
			ts: "1515449522.000016",
			channel: "C0LAN2Q65",
		})
		const events = mapped(unattributed)
		expect(events[0]).toMatchObject({ text: `<@${BOT}> hello`, mentionsBot: true })
	})

	it("cuts its own mention and keeps the lines of what was pasted", () => {
		const textOf = (text: string) =>
			mapped(
				envelope({
					type: "app_mention",
					user: "U061F7AUR",
					text,
					ts: "1515449522.000016",
					channel: "C0LAN2Q65",
				}),
			)[0]
		const trace = "TypeError: x is undefined\n    at checkout (cart.ts:4)\n    at main (app.ts:9)"
		expect(textOf(`<@${BOT}> why?\n${trace}`)).toMatchObject({ text: `why?\n${trace}` })
		expect(textOf(`hey  <@${BOT}|maple>  why is p95 up`)).toMatchObject({ text: "hey why is p95 up" })
		expect(textOf(`why?\n<@${BOT}>\n\n${trace}`)).toMatchObject({ text: `why?\n\n${trace}` })
		expect(textOf(`why?\r\n<@${BOT}>\r\nmore`)).toMatchObject({ text: "why?\r\nmore" })
	})
})

describe("slack thread replies", () => {
	const reply = (fields: Record<string, unknown>) =>
		mapped(
			envelope({
				type: "message",
				user: "U061F7AUR",
				text: "same error on eu",
				ts: "1515449530.000016",
				thread_ts: "1515449522.000016",
				channel: "C0LAN2Q65",
				...fields,
			}),
		)

	it("reads words sent with a file or also sent to the channel, and no other subtype", () => {
		for (const subtype of ["file_share", "thread_broadcast"]) {
			expect(reply({ subtype })).toMatchObject([{ type: "message", text: "same error on eu" }])
		}
		expect(reply({ subtype: "file_share", text: "" })).toEqual([])
		expect(reply({ subtype: "message_changed" })).toEqual([])
		expect(reply({ subtype: "file_share", bot_id: "B01" })).toEqual([])
	})
})

describe("slack workspace removal", () => {
	it("unlinks on revoked tokens too", () => {
		expect(mapped(envelope({ type: "tokens_revoked", tokens: { bot: [BOT], oauth: [] } }))).toEqual([
			{ type: "workspace-removed", connector: "slack", workspaceId: "T061EG9R6" },
		])
	})
})

describe("slack url verification", () => {
	it("decodes the handshake as its own kind of request", () => {
		const decoded = decodeEventRequest(
			JSON.stringify({
				token: "Jhj5dZrVaK7ZwHHjRyZWjbDl",
				challenge: "3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P",
				type: "url_verification",
			}),
		)
		expect(Option.isSome(decoded) && decoded.value.type).toBe("url_verification")
	})
})

describe("slack button presses", () => {
	const payload = (overrides: Record<string, unknown> = {}) => ({
		type: "block_actions",
		team: { id: "T061EG9R6", domain: "maple" },
		user: { id: "U061F7AUR", username: "ada", name: "ada", team_id: "T061EG9R6" },
		api_app_id: "A0MDYCDME",
		token: "9s8d9as89d8as9d8as989",
		container: { type: "message", message_ts: "1515449522.000016", channel_id: "C0LAN2Q65" },
		message: { ts: "1515449522.000016", thread_ts: "1515449400.000001" },
		trigger_id: "12321423423.333649436676.d8c1bb837935619ccad0f624c448ffb3",
		channel: { id: "C0LAN2Q65", name: "incidents" },
		response_url: "https://hooks.slack.com/actions/T061EG9R6/1234/abcd",
		actions: [
			{
				action_id: "maple_approve",
				block_id: "b1",
				text: { type: "plain_text", text: "Run create_dashboard" },
				value: "sess-1|call-1",
				type: "button",
				action_ts: "1515449530.000000",
			},
		],
		...overrides,
	})

	const mapAction = (raw: Record<string, unknown>) => {
		const decoded = decodeBlockActions(JSON.stringify(raw))
		if (Option.isNone(decoded)) throw new Error("the fixture did not decode")
		return blockActionsToInbound(decoded.value)
	}

	it("round-trips the token the button carried, with an actor Slack told us nothing about", () => {
		expect(mapAction(payload())).toEqual([
			{
				type: "action",
				connector: "slack",
				workspaceId: "T061EG9R6",
				channelId: "C0LAN2Q65",
				// The control sits on Maple's answer, which lives in the thread the question opened —
				// so this is the same conversation the proposal was made in, which is what scopes
				// the approval.
				threadId: "1515449400.000001",
				messageId: "1515449522.000016",
				actionToken: "sess-1|call-1",
				// An id and a name, which is all Slack sends.
				actor: { id: "U061F7AUR", displayName: "ada" },
			},
		])
	})
})
