import { assert, describe, it } from "@effect/vitest"
import { alertAccentColor } from "../alert-formatting"
import { buildChatDigestBlocks, type ChatDigestItem } from "./chat-digest"
import { Array as Arr, String as Str } from "effect"

const item = (n: number): ChatDigestItem => ({
	ruleName: `Rule [${n}]`,
	eventType: "trigger",
	severity: n === 1 ? "critical" : "warning",
	groupKey: "checkout",
	linkUrl: `https://app.test/services/checkout?n=${n}`,
})

describe("buildChatDigestBlocks", () => {
	it("lists each alert with its link, then counts the ones past the cap", () => {
		const [card] = buildChatDigestBlocks(
			Array.from({ length: 12 }, (_, i) => item(i + 1)),
			"https://app.test/alerts",
			0,
		)
		assert.strictEqual(card?.kind, "alert")
		if (card?.kind !== "alert") return
		const lines = Str.split("\n")(card.summary)
		assert.lengthOf(lines, 11)
		assert.include(lines[0], "[Rule 1](https://app.test/services/checkout?n=1)")
		assert.include(lines[0], "Critical")
		assert.strictEqual(lines[10], "…and 2 more")
		assert.include(card.title, "12 alert notifications")
	})

	it("is green only when every alert in it resolved", () => {
		const colorOf = (...eventTypes: ReadonlyArray<ChatDigestItem["eventType"]>) => {
			const [card] = buildChatDigestBlocks(
				Arr.map(eventTypes, (eventType, i) => ({ ...item(i + 2), eventType })),
				"https://app.test/alerts",
				0,
			)
			return card?.kind === "alert" ? card.color : null
		}
		const resolved = alertAccentColor("resolve", "warning")
		assert.strictEqual(colorOf("resolve", "resolve"), resolved)
		assert.notStrictEqual(colorOf("renotify", "resolve"), resolved)
	})
})
