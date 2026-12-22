import { afterEach, describe, expect, it, vi } from "vitest"
import {
	AUTO,
	activeSections,
	editSections,
	columnOf,
	heightKey,
	homeKey,
	moveSection,
	neighbourOf,
	readHome,
	recordVisit,
	saveHeight,
	saveLayout,
	saveShown,
	sectionForRoute,
	suggestedSections,
	viewOf,
	withView,
	withOrder,
} from "./overview-layout"

const day = 86_400_000
const today = 20 * day
const key = homeKey("org_a", "viewer_a")
const connected = ["services", "infra", "cost", "reviews", "web"] as const
const width = 1440
const storage = () => {
	const data = new Map<string, string>()
	vi.stubGlobal("localStorage", {
		getItem: (k: string) => data.get(k) ?? null,
		setItem: (k: string, v: string) => data.set(k, v),
	})
	return data
}
afterEach(() => vi.unstubAllGlobals())
describe("Overview preferences", () => {
	it("counts one visit per area and UTC day for two weeks and breaks ties by workspace priority", () => {
		storage()
		expect(suggestedSections(readHome(key, today, width), connected)).toEqual([
			"services",
			"infra",
			"cost",
			"reviews",
		])
		recordVisit(key, "services", today - 14 * day)
		recordVisit(key, "web", today - 13 * day)
		recordVisit(key, "web", today)
		recordVisit(key, "reviews", today)
		recordVisit(key, "reviews", today + 1)
		const state = readHome(key, today, width)
		expect(state.visits).toHaveLength(3)
		expect(suggestedSections(state, connected)).toEqual(["web", "reviews", "services", "infra"])
		expect(readHome(key, today + 14 * day, width).visits).toEqual([])
		expect(sectionForRoute("CodeReviewPullRequests")).toBe("reviews")
		expect(sectionForRoute("Home")).toBeNull()
	})
	it("isolates visits and layout per user and organization, preserving explicit choices across visits", () => {
		storage()
		const layout = {
			order: ["web", "deployments", "web", "cost"],
			suggestions: false,
			dismissed: ["budget"],
		} as const
		expect(saveLayout(key, layout)).toBe(true)
		recordVisit(key, "reviews", today)
		const state = readHome(key, today, width)
		expect(state.layout).toEqual(layout)
		expect(activeSections(state, connected, connected)).toEqual(["web", "cost"])
		expect(activeSections(state, connected, [...connected, "deployments"])).toEqual([
			"web",
			"deployments",
			"cost",
		])
		for (const other of [homeKey("org_a", "viewer_b"), homeKey("org_b", "viewer_a")])
			expect(readHome(other, today, width)).toEqual({ layout: AUTO, visits: [], heights: {} })
	})
	it("keeps the suggested cards of the last visit until the user picks their own", () => {
		storage()
		saveShown(key, ["web", "deployments"])
		const state = readHome(key, today, width)
		expect(state.shown).toEqual(["web", "deployments"])
		expect(activeSections(state, connected, connected)).toEqual(["web"])
		expect(activeSections(state, connected, ["cost"])).toEqual(suggestedSections(state, connected))
		const picked = { ...state, layout: { ...AUTO, order: ["cost"] } } as const
		expect(activeSections(picked, connected, connected)).toEqual(["cost"])
	})
	it("recovers from invalid or unavailable storage", () => {
		const data = storage()
		data.set(key, "{")
		data.set(key + ".visits", "[{}]")
		expect(readHome(key, today, width)).toEqual({ layout: AUTO, visits: [], heights: {} })
		vi.stubGlobal("localStorage", undefined)
		expect(saveLayout(key, AUTO)).toBe(false)
		expect(readHome(key, today, width)).toEqual({ layout: AUTO, visits: [], heights: {} })
	})
	it("bounds moves, prevents duplicates and retains the last section", () => {
		const order = editSections(["cost"], "reviews", "add")
		expect(editSections(order, "reviews", "earlier")).toEqual(["reviews", "cost"])
		expect(editSections(order, "cost", "earlier")).toEqual(order)
		expect(editSections(order, "reviews", "later")).toEqual(order)
		expect(editSections(order, "cost", "add")).toEqual(order)
		expect(editSections(order, "cost", "remove")).toEqual(["reviews"])
		expect(editSections(["cost"], "cost", "remove")).toEqual(["cost"])
	})

	it("keeps a saved card the viewer may not see when the visible ones are rearranged", () => {
		const layout = { ...AUTO, order: ["deployments", "cost", "services"] } as const
		const allowed = ["services", "telemetry", "cost"] as const
		expect(withOrder(layout, allowed, ["services", "cost"]).order).toEqual([
			"services",
			"cost",
			"deployments",
		])
		expect(withOrder(AUTO, allowed, ["cost"]).order).toEqual(["cost"])
	})

	it("moves a card past the next one in its own column, never into the other", () => {
		const order = ["services", "cost", "infra", "reviews"] as const
		expect(Array.from(order, columnOf)).toEqual(["main", "side", "main", "side"])
		expect(neighbourOf(order, "services", 1)).toBe("infra")
		expect(neighbourOf(order, "services", -1)).toBeUndefined()
		expect(editSections(order, "services", "later")).toEqual(["cost", "infra", "services", "reviews"])
		expect(editSections(order, "reviews", "earlier")).toEqual(["services", "reviews", "cost", "infra"])
		expect(editSections(order, "infra", "later")).toBe(order)
		expect(moveSection(order, "cost", "infra", true)).toBe(order)
		expect(moveSection(order, "cost", "reviews", true)).toEqual(["services", "infra", "reviews", "cost"])
	})

	it("keeps a card's view apart from the order, so automatic ranking survives it", () => {
		storage()
		const layout = withView(AUTO, "cost", "providers")
		expect(layout.order).toBeNull()
		expect([viewOf(layout, "cost"), viewOf(layout, "infra")]).toEqual(["providers", null])
		expect(saveLayout(key, layout)).toBe(true)
		expect(readHome(key, today, width).layout).toEqual(layout)
	})

	it("reads a layout saved with card sizes, and writes one a tab from before the columns still reads", () => {
		const data = storage()
		const sized = { ...AUTO, order: ["cost"], cards: [{ id: "cost", size: "s", view: null }] }
		data.set(key, JSON.stringify(sized))
		expect(readHome(key, today, width).layout).toEqual(sized)
		expect(withView(AUTO, "cost", "provider").cards).toEqual([
			{ id: "cost", size: null, view: "provider" },
		])
	})

	it("remembers each card's height per view, for the window width it was measured at", () => {
		storage()
		saveHeight(key, heightKey("infra", "sources"), 300, width)
		saveHeight(key, heightKey("infra", "findings"), 220, width)
		saveHeight(key, heightKey("web", null), 180, width)
		expect(readHome(key, today, width).heights).toEqual({
			"infra.sources": 300,
			"infra.findings": 220,
			web: 180,
		})
		expect(readHome(key, today, 390).heights).toEqual({})
		saveHeight(key, "web", 240, 390)
		expect(readHome(key, today, 390).heights).toEqual({ web: 240 })
		expect(readHome(key, today, width).heights).toEqual({})
	})
})
