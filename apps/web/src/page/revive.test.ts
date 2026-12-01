import { OrgId } from "@maple/domain"
import { Array as Arr, Predicate, Schema } from "effect"
import { describe, expect, test } from "vitest"
import { AppRoute } from "../route"
import type { PageContext } from "./contract"
import { enterRoute, type PageSlot, parkPages } from "./registry"

// Parking and reviving, through the services list: an Effect UI island the root parks whole.

const orgId = Schema.decodeSync(OrgId)("org_acme")
const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }
const otherContext: PageContext = { ...context, orgId: Schema.decodeSync(OrgId)("org_other") }
const services = AppRoute.Services({ search: {} })
const home = AppRoute.Home({ search: {} })

/** The island's own fields: the route it shows and how its element starts. */
const islandOf = (slot: PageSlot | null) => {
	const model: unknown = slot?.model
	return Predicate.hasProperty(model, "route") && Predicate.hasProperty(model, "mode")
		? { route: model.route, mode: model.mode }
		: null
}

const servicesPage = (instance: number): PageSlot | null => enterRoute(null, services, context, instance).slot

describe("a page step that changes nothing", () => {
	test("keeps the parked list", () => {
		const open = servicesPage(1)
		const overview = enterRoute(open, home, context, 2).slot
		const parked = parkPages([], open, overview)
		expect(parkPages(parked, overview, overview)).toBe(parked)
	})
})

describe("reviving a page left earlier", () => {
	test("back on the services list, the parked island comes back under the new instance", () => {
		const left = servicesPage(1)
		const overview = enterRoute(left, home, context, 2).slot
		const parked = parkPages([], left, overview)
		expect(Arr.map(parked, (slot) => slot._tag)).toEqual(["ServicesList"])
		const back = enterRoute(overview, services, context, 3, parked)
		expect(back.slot?.instance).toBe(3)
		expect(islandOf(back.slot)?.mode).toBe("revive")
	})

	test("coming back through a link with other filters takes the new search", () => {
		const left = servicesPage(1)
		const overview = enterRoute(left, home, context, 2).slot
		const filtered = AppRoute.Services({ search: { environments: ["staging"], timePreset: "1h" } })
		const back = enterRoute(overview, filtered, context, 3, parkPages([], left, overview))
		expect(islandOf(back.slot)).toEqual({ route: filtered, mode: "revive" })
	})

	test("leaving the same page twice keeps one parked copy, the newest", () => {
		const first = servicesPage(1)
		const once = parkPages([], first, enterRoute(first, home, context, 2).slot)
		const second = servicesPage(3)
		const twice = parkPages(once, second, enterRoute(second, home, context, 4).slot)
		expect(Arr.map(twice, (slot) => [slot._tag, slot.instance])).toEqual([["ServicesList", 3]])
	})

	test("switching org drops the pages parked for the previous one", () => {
		const left = servicesPage(1)
		const parked = parkPages([], left, enterRoute(left, home, context, 2).slot)
		expect(parkPages(parked, null, enterRoute(null, home, otherContext, 3).slot)).toEqual([])
	})
})
