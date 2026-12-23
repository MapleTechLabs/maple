/**
 * Blocks → a Slack body. The limits are the interesting part: Slack rejects a whole message over
 * one oversized field, so a turn that overruns one must still be a turn.
 */
import { Option, Array as Arr, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { type ChatActionToken } from "../../action-token"
import type { ChatAlertBlock, ChatBlock } from "../../render/blocks"
import { APPROVE_ACTION, DENY_ACTION, renderSlackMessage } from "./render"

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

describe("prose", () => {
	it("keeps every line of an answer that grows past one section when it is converted", () => {
		const lines = Arr.makeBy(100, (n) => `- item ${n}: reads && writes <db>`)
		const payload = renderSlackMessage([{ kind: "prose", markdown: Arr.join(lines, "\n") }])
		const texts = Arr.map(payload.blocks ?? [], (block) =>
			block.type === "section" ? block.text.text : "",
		)
		expect(texts.length).toBeGreaterThan(1)
		expect(Arr.every(texts, (text) => text.length <= 3000)).toBe(true)
		const kept = Str.matchAll(/item \d+: reads &amp;&amp; writes &lt;db&gt;/gu)(Arr.join(texts, "\n"))
		expect(Arr.fromIterable(kept)).toHaveLength(100)
	})
})

describe("charts", () => {
	const chart = (imageUrl: string | null): ChatBlock => ({
		kind: "chart",
		spec: { type: "line" } as never,
		unit: "ms",
		title: "p99",
		summary: "p99 latency over 24h, peaking at 2.1s",
		imageUrl,
	})

	it("falls back to the summary when there is no image, so the numbers are not lost", () => {
		{
			const payload = renderSlackMessage([chart(null)])
			expect.soft(payload.blocks).toHaveLength(1)
			expect.soft(payload.blocks?.[0]?.type).toBe("section")
		}
		{
			// escapes a titleless chart's summary, which is model-authored like any other
			const payload = renderSlackMessage([
				{
					kind: "chart",
					spec: { type: "line" } as never,
					unit: "ms",
					title: null,
					summary: "p99 for <!channel> & <@U0123>",
					imageUrl: null,
				},
			])
			const block = payload.blocks?.[0]
			expect
				.soft(block?.type === "section" && block.text.text)
				.toBe("p99 for &lt;!channel&gt; &amp; &lt;@U0123&gt;")
		}
	})
})

describe("approvals", () => {
	const approval = (value: string): ChatBlock => ({
		kind: "approval",
		toolName: "create_dashboard",
		summary: "Creates a dashboard called Checkout",
		token: token(value),
		outcome: null,
	})

	it("carries each button's decision and the action token as its value", () => {
		{
			const payload = renderSlackMessage([approval("sess-1|call-1")])
			const actions = payload.blocks?.[1]
			expect.soft(actions?.type === "actions" && actions.elements).toEqual([
				{
					type: "button",
					text: { type: "plain_text", text: "Run create_dashboard" },
					action_id: APPROVE_ACTION,
					value: "approve:sess-1|call-1",
					style: "primary",
				},
				{
					type: "button",
					text: { type: "plain_text", text: "Skip" },
					action_id: DENY_ACTION,
					value: "deny:sess-1|call-1",
					style: "danger",
				},
			])
		}
		{
			// keeps a settled proposal's line and loses its buttons
			// Slack leaves a button clickable forever, so a decided proposal must stop offering one —
			// the click would only ever be answered "settled".
			const payload = renderSlackMessage([
				{
					kind: "approval",
					toolName: "create_dashboard",
					summary: "Creates a dashboard called Checkout",
					token: token("call-1"),
					outcome: {
						approved: true,
						decision: "Approved by Ada.",
						text: 'I created the dashboard "Checkout".',
						url: "https://app.maple.dev/dashboards/d_1",
					},
				},
			])
			expect
				.soft(payload.blocks && Arr.some(payload.blocks, (block) => block.type === "actions"))
				.toBe(false)
			expect.soft(payload.blocks?.[0]).toMatchObject({
				type: "section",
				text: {
					text: 'I created the dashboard "Checkout". <https://app.maple.dev/dashboards/d_1|Open in Maple>',
				},
			})
			expect.soft(payload.blocks?.[1]).toMatchObject({
				type: "context",
				elements: [{ text: "Approved by Ada." }],
			})
		}
	})
})

it("the rest of the vocabulary", () => {
	{
		// links an entity and escapes its label
		const payload = renderSlackMessage([
			{
				kind: "entity",
				entity: "trace",
				label: "GET /checkout & pay",
				detail: "2.1s",
				url: "https://app.maple.dev/traces/abc",
			},
		])
		const block = payload.blocks?.[0]
		expect
			.soft(block?.type === "section" && block.text.text)
			.toBe("*Trace* <https://app.maple.dev/traces/abc|GET /checkout &amp; pay>\n2.1s")
	}
	{
		// puts tool activity in a context block, not a card per call
		const payload = renderSlackMessage([
			{
				kind: "activity",
				tools: [
					{ label: "Searching traces", status: "done", detail: null },
					{ label: "Running a query", status: "running", detail: null },
				],
			},
		])
		expect.soft(payload.blocks).toHaveLength(1)
		expect.soft(payload.blocks?.[0]).toMatchObject({
			type: "context",
			elements: [{ text: "Searching traces… · Running a query…" }],
		})
	}

	// renders an error notice loudly and everything else quietly
	expect
		.soft(renderSlackMessage([{ kind: "notice", tone: "error", text: "it broke" }]).blocks?.[0])
		.toEqual({
			type: "section",
			text: { type: "mrkdwn", text: "*it broke*" },
		})
	expect
		.soft(renderSlackMessage([{ kind: "notice", tone: "info", text: "thinking" }]).blocks?.[0]?.type)
		.toBe("context")

	{
		// renders an alert as the coloured card, with no top-level text to duplicate it
		const payload = renderSlackMessage([alert()])
		expect.soft(payload.text).toBeUndefined()
		expect.soft(payload.blocks).toBeUndefined()
		expect.soft(payload.attachments).toHaveLength(1)
		const attachment = payload.attachments?.[0]
		expect.soft(attachment?.color).toBe("#e01e5a")
		expect.soft(attachment?.fallback).toContain("High error rate: Triggered")
		const blocks = attachment?.blocks ?? []
		const section = Option.getOrUndefined(Arr.findFirst(blocks, (block) => block.type === "section"))
		// Markdown is converted, and each field reads as its label over its value.
		expect
			.soft(section?.type === "section" && section.text.text)
			.toBe("*Error Rate* is *49.7%* — above the 5% threshold, measured over the last 5m.")
		expect
			.soft(
				section?.type === "section" &&
					section.fields &&
					Arr.map(section.fields, (field) => field.text),
			)
			.toEqual(["*Severity*\n\u{1F534} Critical", "*Group*\n`electric-sync`"])
		// Only the primary link is styled; every link button carries its url.
		const actions = Option.getOrUndefined(Arr.findFirst(blocks, (block) => block.type === "actions"))
		expect
			.soft(
				actions?.type === "actions" &&
					Arr.map(actions.elements, (button) => [button.url, button.style]),
			)
			.toEqual([
				["https://app.maple.dev/alerts/1", "primary"],
				["https://app.maple.dev/alerts/rule_1", undefined],
			])
		// The sent time is a Slack date token in seconds, with an ISO fallback.
		const context = Option.getOrUndefined(Arr.findFirst(blocks, (block) => block.type === "context"))
		expect
			.soft(context?.type === "context" && context.elements[0]?.text)
			.toContain("<!date^1700000000^{date_short_pretty} at {time}|2023-11-14T22:13:20.000Z>")
	}
})

it("gives a wide field its own section after the fields that share a row", () => {
	const blocks =
		renderSlackMessage([
			alert({
				fields: [
					{ label: "Slowest queries", value: "• `SELECT orders` **1,240ms**", wide: true },
					{ label: "Severity", value: "x" },
				],
			}),
		]).attachments?.[0]?.blocks ?? []
	const sections = Arr.filter(blocks, (block) => block.type === "section")
	expect(sections).toHaveLength(2)
	expect(sections[0]?.type === "section" && sections[0].fields).toEqual([
		{ type: "mrkdwn", text: "*Severity*\nx" },
	])
	expect(sections[1]?.type === "section" && sections[1].text.text).toBe(
		"*Slowest queries*\n• `SELECT orders` *1,240ms*",
	)
})
