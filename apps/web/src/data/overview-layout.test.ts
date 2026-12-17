import { Array as Arr } from "effect"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
	AUTO,
	activeSections,
	editSections,
	homeKey,
	isCustom,
	moveSection,
	readHome,
	recordVisit,
	saveLayout,
	sectionForRoute,
	suggestedSections,
	sizeOf,
	slotOf,
	spansOf,
	viewOf,
	pinCard,
	withCard,
	withOrder,
} from "./overview-layout"

const day = 86_400_000
const today = 20 * day
const key = homeKey("org_a", "viewer_a")
const connected = ["cost", "infra", "reviews", "services", "web"] as const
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
		expect(suggestedSections(readHome(key, today), connected)).toEqual([
			"cost",
			"infra",
			"reviews",
			"services",
		])
		recordVisit(key, "services", today - 14 * day)
		recordVisit(key, "web", today - 13 * day)
		recordVisit(key, "web", today)
		recordVisit(key, "reviews", today)
		recordVisit(key, "reviews", today + 1)
		const state = readHome(key, today)
		expect(state.visits).toHaveLength(3)
		expect(suggestedSections(state, connected)).toEqual(["web", "reviews", "cost", "infra"])
		expect(readHome(key, today + 14 * day).visits).toEqual([])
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
		const state = readHome(key, today)
		expect(state.layout).toEqual(layout)
		expect(activeSections(state, connected, connected)).toEqual(["web", "cost"])
		expect(activeSections(state, connected, [...connected, "deployments"])).toEqual([
			"web",
			"deployments",
			"cost",
		])
		for (const other of [homeKey("org_a", "viewer_b"), homeKey("org_b", "viewer_a")])
			expect(readHome(other, today)).toEqual({ layout: AUTO, visits: [] })
	})
	it("recovers from invalid or unavailable storage", () => {
		const data = storage()
		data.set(key, "{")
		data.set(key + ".visits", "[{}]")
		expect(readHome(key, today)).toEqual({ layout: AUTO, visits: [] })
		vi.stubGlobal("localStorage", undefined)
		expect(saveLayout(key, AUTO)).toBe(false)
		expect(readHome(key, today)).toEqual({ layout: AUTO, visits: [] })
	})
	it("bounds moves, prevents duplicates and retains the last section", () => {
		const order = editSections(["cost"], "infra", "add")
		expect(editSections(order, "infra", "earlier")).toEqual(["infra", "cost"])
		expect(editSections(order, "cost", "earlier")).toEqual(order)
		expect(editSections(order, "infra", "later")).toEqual(order)
		expect(editSections(order, "cost", "add")).toEqual(order)
		expect(editSections(order, "cost", "remove")).toEqual(["infra"])
		expect(editSections(["cost"], "cost", "remove")).toEqual(["cost"])
	})
	it("drops a section before or after its target and ignores a drop that changes nothing", () => {
		const order = ["cost", "infra", "reviews"] as const
		expect(moveSection(order, "reviews", "cost", false)).toEqual(["reviews", "cost", "infra"])
		expect(moveSection(order, "cost", "infra", true)).toEqual(["infra", "cost", "reviews"])
		expect(moveSection(order, "cost", "infra", false)).toBe(order)
		expect(moveSection(order, "cost", "cost", true)).toBe(order)
		expect(moveSection(order, "web", "cost", true)).toBe(order)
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
	it("puts a card back where it was, or at the end of a shorter order", () => {
		expect(pinCard(["services", "cost"], "telemetry", 1)).toEqual(["services", "telemetry", "cost"])
		expect(pinCard(["services"], "telemetry", 3)).toEqual(["services", "telemetry"])
	})
	it("keeps a card's size and view apart from the order, so automatic ranking survives them", () => {
		storage()
		expect(sizeOf(AUTO, "telemetry")).toBe("l")
		expect(sizeOf(AUTO, "cost")).toBe("m")
		expect(isCustom(AUTO)).toBe(false)
		const sized = withCard(AUTO, "cost", { size: "s" })
		const layout = withCard(sized, "cost", { view: "providers" })
		expect(layout.order).toBeNull()
		expect(layout.cards).toEqual([{ id: "cost", size: "s", view: "providers" }])
		expect([sizeOf(layout, "cost"), viewOf(layout, "cost"), viewOf(layout, "infra")]).toEqual([
			"s",
			"providers",
			null,
		])
		expect(isCustom(layout)).toBe(true)
		expect(saveLayout(key, layout)).toBe(true)
		expect(readHome(key, today).layout).toEqual(layout)
	})
	it("reads a layout saved by the grid editor without its positions", () => {
		const data = storage()
		data.set(
			key,
			JSON.stringify({
				order: ["cost"],
				boxes: [{ id: "cost", x: 0, y: 0, w: 6, h: 6 }],
				dismissed: [],
				suggestions: true,
			}),
		)
		expect(readHome(key, today).layout).toEqual({ order: ["cost"], dismissed: [], suggestions: true })
	})
	it("fills a short row with its last automatic card and keeps a chosen size", () => {
		const slots = (
			layout: typeof AUTO,
			order: readonly ("cost" | "infra" | "services" | "telemetry")[],
		) => Arr.map(order, (id) => slotOf(layout, id))
		expect(spansOf(slots(AUTO, ["cost", "infra", "services", "telemetry"]), "wide")).toEqual([
			6, 6, 12, 12,
		])
		const small = withCard(AUTO, "cost", { size: "s" })
		expect(spansOf(slots(small, ["cost", "infra", "services"]), "wide")).toEqual([4, 8, 12])
		expect(spansOf(slots(small, ["cost", "infra", "services"]), "mid")).toEqual([6, 6, 12])
		// Nothing automatic is left to stretch, so the row keeps its gap.
		expect(spansOf(slots(small, ["cost", "telemetry"]), "wide")).toEqual([4, 12])
	})
})
