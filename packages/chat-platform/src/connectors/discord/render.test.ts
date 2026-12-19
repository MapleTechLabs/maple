import { describe, expect, it } from "vitest"
import type { ChatAlertBlock, ChatBlock } from "../../render/blocks"
import { decodeChatAlertAckControlId, type ChatActionToken } from "../../action-token"
import { renderDiscordMessage } from "./render"
import { Array as Arr, Option } from "effect"

const token = (value: string) => value as ChatActionToken

const alert = (overrides: Partial<ChatAlertBlock> = {}): ChatAlertBlock => ({
	kind: "alert",
	color: "#e01e5a",
	title: "\u{1F6A8} High error rate: Triggered",
	summary: "**Error Rate** is **49.7%** — above the 5% threshold, measured over the last 5m.",
	fields: [
		{ label: "Severity", value: "\u{1F534} Critical" },
		{ label: "Group", value: "`electric-sync`" },
	],
	imageUrl: null,
	imageAlt: "High error rate over the alert window",
	links: [
		{ label: "Open in Maple", url: "https://app.maple.dev/alerts/1", primary: true },
		{ label: "View rule", url: "https://app.maple.dev/alerts/rule_1", primary: false },
	],
	footer: ["\u{1F341} Maple Alerts", "`▁▁▇`", "Incident `inc_1`"],
	sentAtMs: 1_700_000_000_000,
	...overrides,
})

const chart = (imageUrl: string | null): ChatBlock => ({
	kind: "chart",
	spec: { type: "ranked", data: [{ name: "checkout", value: 4 }] },
	unit: "number",
	title: "Errors by service",
	summary: "1 item, highest checkout (4)",
	imageUrl,
})

it("renderDiscordMessage", () => {
	{
		// writes prose, a linked entity and a status line into one body
		const payload = renderDiscordMessage([
			{ kind: "prose", markdown: "Checkout is slow." },
			{
				kind: "entity",
				entity: "service",
				label: "checkout",
				detail: "p95 1.20s",
				url: "https://app.maple.dev/services/checkout",
			},
			{ kind: "activity", tools: [{ label: "Looking for errors", status: "running", detail: null }] },
		])

		expect
			.soft(payload.content)
			.toBe(
				Arr.join(
					[
						"Checkout is slow.",
						"> **Service** [checkout](<https://app.maple.dev/services/checkout>)\n> p95 1.20s",
						"Looking for errors…",
					],
					"\n\n",
				),
			)
		// Nothing the model writes may notify a server.
		expect.soft(payload.allowed_mentions).toEqual({ parse: [] })
	}
	{
		// shows a chart as an embed when there is an image, and as a line when there is not
		const withImage = renderDiscordMessage([chart("https://img.maple.dev/a1/0.png")])
		expect.soft(withImage.embeds).toEqual([
			{
				title: "Errors by service",
				description: "1 item, highest checkout (4)",
				image: { url: "https://img.maple.dev/a1/0.png" },
			},
		])
		expect.soft(withImage.content).toBe("")

		const withoutImage = renderDiscordMessage([chart(null)])
		expect.soft(withoutImage.embeds).toEqual([])
		expect.soft(withoutImage.content).toBe("**Errors by service** — 1 item, highest checkout (4)")
	}
	{
		// carries the action token through both buttons' custom ids
		const payload = renderDiscordMessage([
			{
				kind: "approval",
				toolName: "create_alert_rule",
				summary: "name: checkout p95",
				token: token("call_9"),
				outcome: null,
			},
		])

		expect.soft(payload.components).toEqual([
			{
				type: 1,
				components: [
					{
						type: 2,
						style: 3,
						label: "Run create_alert_rule",
						custom_id: "approve:call_9",
					},
					{ type: 2, style: 4, label: "Skip", custom_id: "deny:call_9" },
				],
			},
		])
	}
	{
		// suppresses a URL between escaped backticks, which Discord shows as plain text
		const payload = renderDiscordMessage([
			{ kind: "prose", markdown: "see \\`https://x.example/a\\` and `https://code.example`" },
		])
		expect.soft(payload.content).toBe("see \\`<https://x.example/a>\\` and `https://code.example`")
	}
	{
		// keeps a masked link whose text is itself a URL
		const payload = renderDiscordMessage([
			{ kind: "prose", markdown: "[https://a.example/x](https://b.example/y)" },
		])
		expect.soft(payload.content).toBe("[<https://a.example/x>](<https://b.example/y>)")
	}
})

describe("an alert's acknowledge control on Discord", () => {
	const INCIDENT = "00000000-0000-4000-8000-0000000000a1"

	it("puts an Acknowledge button under an unacknowledged alert", () => {
		const payload = renderDiscordMessage([
			alert({ acknowledge: { incidentId: INCIDENT, acknowledgedBy: null } }),
		])
		expect(payload.components).toHaveLength(1)
		const button = payload.components[0]?.components[0]
		expect(button?.label).toBe("Acknowledge")
		expect(Option.getOrUndefined(decodeChatAlertAckControlId(button?.custom_id ?? ""))).toEqual({
			action: "acknowledge",
			incidentId: INCIDENT,
		})
		expect(Arr.some(payload.embeds[0]?.fields ?? [], (field) => field.name === "Acknowledged by")).toBe(
			false,
		)
	})
})
