// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The connect flow's parts held to `page/kit/connect-flow`'s markup.
import { baselineDifference } from "@maple/views/parity/baseline"
import { describe, expect, it } from "vitest"
import { ChoiceTiles, FlowColumns, FlowRail, FoundChips, StatusRow, StepCard } from "./ConnectFlow"

const RAIL = {
	eyebrow: "What Maple reads",
	items: [{ icon: "GearIcon", title: "Connection tab", detail: "On the source page" }],
	trust: "Read-only. Revoke any time.",
	timeNote: "Takes about 1 minute",
	docs: { label: "Docs", href: "https://maple.dev/docs" },
} as const

describe("connect flow kit parity", () => {
	it("draws a step card with its note, in columns beside a rail", async () => {
		expect(
			await baselineDifference((h) =>
				FlowColumns(
					h,
					[StepCard(h, { icon: "KeyIcon", title: "Name", note: "Write-only token" }, ["body"])],
					FlowRail(h, RAIL),
				),
			),
		).toBeNull()
	})

	it("draws a rail with no time note or docs, and a bare step card", async () => {
		const rail = { eyebrow: "Where", items: RAIL.items }
		expect(
			await baselineDifference((h) =>
				FlowColumns(h, [StepCard(h, { title: "Name" }, [])], FlowRail(h, rail)),
			),
		).toBeNull()
	})

	it.each(["idle", "working", "ok", "error"] as const)("draws a %s status row with chips", async (tone) => {
		const chips = [{ label: "acme", detail: "3 zones" }, { label: "shop" }]
		expect(
			await baselineDifference((h) =>
				StatusRow(h, { tone, text: "Found", meta: "3s" }, [FoundChips(h, chips)]),
			),
		).toBeNull()
	})

	it("draws choice tiles, selectable and not", async () => {
		const tiles = [
			{ title: "Token", description: "Scoped", tag: "Recommended", isSelected: true, onSelect: "a" },
			{ title: "Key", description: "Broader" },
		]
		expect(await baselineDifference((h) => ChoiceTiles(h, tiles))).toBeNull()
	})
})
