import { describe, expect, it } from "vitest"
import { Schema, Array as Arr } from "effect"

import { OrgId } from "@maple/primitives"
import { ChatMessage } from "@maple/domain/chat-session"
import { chatChartId, verifyChatChartId, type VerifiedChatChartClaims } from "../../platform/signed-ids"
import { chatChartFrom, chatChartImageUrl, chatChartResponse, chatChartSession } from "./chat-chart"
import { parseChartSpec } from "@maple/domain/chat-chart-spec"

const KEY = "test-share-hmac-key"
const ORG_ID = Schema.decodeSync(OrgId)("org_2fJ8xQ1aBcDeFgHiJkLmNoPqRs")
const SESSION_ID = `${ORG_ID}:tab-8f21`
const MESSAGE_ID = "01JB8QK0Q9R5W0C4V8ZD2M6X7T"

const claimsFor = (id: string): VerifiedChatChartClaims => {
	const claims = verifyChatChartId(id, KEY)
	if (claims === undefined) throw new Error("expected the id this test just minted to verify")
	return claims
}

const claims = (chartIndex: number, overrides?: { readonly sessionId?: string }) =>
	claimsFor(
		chatChartId(
			{
				orgId: ORG_ID,
				sessionId: overrides?.sessionId ?? SESSION_ID,
				messageId: MESSAGE_ID,
				chartIndex,
			},
			KEY,
		),
	)

const fence = (body: string) => Arr.join(["```chart", body, "```"], "\n")

const reply = (text: string, overrides?: { readonly role?: "user" | "assistant"; readonly id?: string }) =>
	new ChatMessage({
		id: overrides?.id ?? MESSAGE_ID,
		role: overrides?.role ?? "assistant",
		text,
		toolCalls: [],
		createdAt: 1_770_000_000_000,
		startSeq: 1,
	})

const LINE_SOURCE = JSON.stringify({
	type: "line",
	title: "p95 latency",
	unit: "ms",
	data: [
		{ bucket: "2026-09-11T10:00:00Z", series: { "checkout-api": 142, "cart-api": 61 } },
		{ bucket: "2026-09-11T10:01:00Z", series: { "checkout-api": 388, "cart-api": 58 } },
	],
})
const LINE = fence(LINE_SOURCE)

const RANKED_SOURCE = JSON.stringify({
	type: "ranked",
	title: "errors by type",
	unit: "count",
	data: [
		{ name: "TimeoutError", value: 412 },
		{ name: "AuthError", value: 88 },
	],
})
const RANKED = fence(RANKED_SOURCE)

describe("chatChartImageUrl", () => {
	it("mints nothing when the deployment has no signing key", () => {
		expect(
			chatChartImageUrl({
				appBaseUrl: "https://app.maple.dev",
				hmacKey: null,
				orgId: ORG_ID,
				sessionId: SESSION_ID,
				messageId: MESSAGE_ID,
				chartIndex: 0,
			}),
		).toBeNull()
	})
})

describe("chatChartSession", () => {
	it("hands back the conversation to read when the id's two orgs agree", () => {
		expect(chatChartSession(claims(0))).toBe(SESSION_ID)
	})

	it("refuses an id whose session belongs to another org", () => {
		// The signature proves this repo minted the payload; it does not make its
		// two halves agree. A URL claiming one org while naming another org's
		// conversation must not reach that conversation at all.
		expect(chatChartSession(claims(0, { sessionId: "org_other:tab-8f21" }))).toBeNull()
	})

	it("refuses a session id that names no org", () => {
		expect(chatChartSession(claims(0, { sessionId: "tab-8f21" }))).toBeNull()
		expect(chatChartSession(claims(0, { sessionId: ":tab-8f21" }))).toBeNull()
	})
})

describe("chatChartFrom", () => {
	it("reads the chart at the index the id names", () => {
		const messages = [reply(`Latency climbed.\n\n${LINE}\n\nAnd by type:\n\n${RANKED}`)]

		const first = chatChartFrom(messages, claims(0))
		expect(first?.kind).toBe("line")

		const second = chatChartFrom(messages, claims(1))
		expect(second?.kind).toBe("ranked")
	})
})

describe("chatChartResponse", () => {
	const specOf = (source: string) => {
		const spec = parseChartSpec(source)
		if (spec === null) throw new Error("expected a chart spec")
		return spec
	}

	it("drops a value that scaling took off the number line", () => {
		// `ChartSpec` checks finiteness before scaling; ×1000 for seconds can undo
		// it. A non-finite number encodes as a JSON `null` and plots as a NaN
		// coordinate, so it must not reach the wire.
		const chart = chatChartResponse(
			specOf(
				JSON.stringify({
					type: "line",
					unit: "s",
					data: [
						{ bucket: "2026-09-11T10:00:00Z", series: { api: 1.5 } },
						{ bucket: "2026-09-11T10:01:00Z", series: { api: Number.MAX_VALUE } },
					],
				}),
			),
		)
		if (chart.kind === "ranked") throw new Error("expected a timeseries chart")

		expect(chart.series[0]?.points).toEqual([[Date.parse("2026-09-11T10:00:00Z"), 1500]])
	})
})
