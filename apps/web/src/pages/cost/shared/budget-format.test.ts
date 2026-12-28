import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { source, sources, type SourceWire } from "../main/scene"
import { missingCostText } from "./budget-format"

const START = "2026-11-01"
const textOf = (list: ReadonlyArray<Partial<SourceWire>>, filters = {}) =>
	missingCostText(filters, START, sources(Arr.map(list, (over) => source(over))).sources)

describe("missingCostText", () => {
	it("says nothing while every source it covers is up to date", () => {
		expect(textOf([])).toBeNull()
		expect(textOf([{}, { status: "syncing", backfillDate: START }])).toBeNull()
		// Read as far back as its provider goes: nothing more is coming.
		expect(textOf([{ backfillDate: "2026-11-05", historyComplete: true }])).toBeNull()
		// Paused on purpose: its history stays, and nothing is coming.
		expect(textOf([{ status: "paused", backfillDate: null }])).toBeNull()
	})

	it("names a source that stopped before one still importing", () => {
		expect(
			textOf([{ status: "error" }, { status: "pending", backfillDate: null, historyComplete: false }]),
		).toBe("A cost source is not syncing")
		expect(textOf([{ status: "error" }, { status: "held" }])).toBe("2 cost sources are not syncing")
		expect(textOf([{ status: "syncing", backfillDate: "2026-11-05", historyComplete: false }])).toBe(
			"Still importing this period's cost",
		)
	})

	it("reads only the sources the budget covers", () => {
		expect(textOf([{ status: "error" }], { provider: ["vercel"] })).toBeNull()
		expect(textOf([{ status: "error" }], { account: ["999"] })).toBeNull()
	})

	it("counts a Google Cloud export for a project, which its billing account does not name", () => {
		const list = [
			{ accountId: "123" },
			{ provider: "gcp", accountId: "01AB-CD", status: "error" },
		] as const
		expect(textOf(list, { account: ["checkout-prod"] })).toBe("A cost source is not syncing")
		expect(textOf(list, { account: ["123"] })).toBeNull()
		expect(textOf(list, { provider: ["aws"], account: ["checkout-prod"] })).toBeNull()
	})

	it("leaves out a Google Cloud export when the budget names another one's billing account", () => {
		const list = [
			{ provider: "gcp", accountId: "01AB-CD" },
			{ provider: "gcp", accountId: "02EF-GH", status: "error" },
		] as const
		expect(textOf(list, { account: ["01AB-CD"] })).toBeNull()
		expect(textOf(list, { account: ["02EF-GH"] })).toBe("A cost source is not syncing")
	})
})
