import { Array as Arr, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import {
	analyticsReads,
	clearedFilters,
	directoryReads,
	facetsInputs,
	groupUsersHref,
	isScoped,
	listInputs,
	searchHref,
	userHref,
	viewHref,
} from "./list-search"

const window = { startTime: "2026-06-24 04:00:00", endTime: "2026-06-25 04:00:00" }

describe("listInputs", () => {
	it("reads the rail's namespace picks when nothing is pinned", () => {
		expect(listInputs({ namespaces: ["checkout", "platform"] }, window, null).namespaces).toEqual([
			"checkout",
			"platform",
		])
	})

	it("lets the org pin override the rail's picks", () => {
		expect(listInputs({ namespaces: ["checkout"] }, window, "storefront").namespaces).toEqual([
			"storefront",
		])
	})

	it("sends a blank search as no search", () => {
		expect(listInputs({ q: "   " }, window, null).search).toBeUndefined()
		expect(listInputs({ q: " ada " }, window, null).search).toBe("ada")
	})

	it("cuts a shared URL's namespace and group picks to the 50 the API accepts", () => {
		const picks = Arr.map(Arr.range(1, 60), (n) => `pick_${n}`)
		const inputs = listInputs({ namespaces: picks, groups: picks }, window, null)
		expect(inputs.namespaces).toHaveLength(50)
		expect(inputs.groups).toHaveLength(50)
	})

	it("drops a group pick the API would refuse instead of failing the read", () => {
		const inputs = listInputs({ groups: ["grp_acme", Str.repeat(501)("g"), ""] }, window, null)
		expect(inputs.groups).toEqual(["grp_acme"])
	})

	it("cuts a pasted search to the length the API accepts", () => {
		expect(listInputs({ q: Str.repeat(450)("a") }, window, null).search).toHaveLength(200)
	})

	it("keeps the rail's picks out of the facets, and only the pin in", () => {
		expect(facetsInputs(window, null).namespaces).toEqual([])
		expect(facetsInputs(window, "storefront").namespaces).toEqual(["storefront"])
	})
})

describe("the directory's reads", () => {
	const reads = (search: Parameters<typeof directoryReads>[0], pin: string | null = null) =>
		directoryReads(search, window, "org_acme", pin)

	it("reads the groups instead of the users while grouped, and the users otherwise", () => {
		expect(reads({ groupBy: "group" }).list).toBeUndefined()
		expect(reads({ groupBy: "group" }).groups).toBeDefined()
		expect(reads({}).list).toBeDefined()
		expect(reads({}).groups).toBeUndefined()
	})

	it("reads one picked group's numbers beside the users, at its whole size", () => {
		const narrowed = reads({ groups: ["grp_acme"], hasErrors: true, q: "ada" })
		expect(narrowed.list).toMatchObject({ groups: ["grp_acme"], hasErrors: true, search: "ada" })
		expect(narrowed.groups).toEqual({
			orgId: "org_acme",
			...window,
			namespaces: [],
			groups: ["grp_acme"],
		})
	})

	it("reads no group numbers for two picked groups", () => {
		expect(reads({ groups: ["grp_acme", "grp_globex"] }).groups).toBeUndefined()
	})

	it("re-reads every slot under a new pin, and never the facets for a rail pick", () => {
		expect(reads({}, "shop").list?.namespaces).toEqual(["shop"])
		expect(reads({}, "shop").facets.namespaces).toEqual(["shop"])
		expect(reads({ namespaces: ["checkout"] }).facets).toEqual(reads({}).facets)
	})
})

describe("links", () => {
	it("links a row to the user page over the directory's window", () => {
		expect(userHref({ timePreset: "24h", q: "ada" })("user/42")).toBe("/users/user/42?timePreset=24h")
		const href = userHref({ startTime: "2026-11-01 00:00:00", endTime: "2026-11-02 00:00:00", q: "ada" })(
			"ada",
		)
		const params = new URL(href, "https://app.test").searchParams
		expect(params.get("startTime")).toBe("2026-11-01 00:00:00")
		expect(params.get("endTime")).toBe("2026-11-02 00:00:00")
		expect(params.has("q")).toBe(false)
	})

	it("links a group to the users in it, over the same filters", () => {
		const href = groupUsersHref({ groupBy: "group", hasErrors: true, timePreset: "1w" })("grp_acme")
		const params = new URL(href, "https://app.test").searchParams
		expect(params.has("groupBy")).toBe(false)
		expect(params.get("groups")).toContain("grp_acme")
		expect(params.get("hasErrors")).toBe("true")
		expect(params.get("timePreset")).toBe("1w")
	})
})

describe("the analytics view's reads", () => {
	const window = { startTime: "2026-08-04 00:00:00", endTime: "2026-11-04 13:00:00" }
	const reads = (search: Parameters<typeof analyticsReads>[0], pin: string | null = null) =>
		analyticsReads({ view: "analytics", ...search }, window, "org_1", pin)

	it("reads nothing on the directory", () => {
		expect(analyticsReads({}, window, "org_1", null).activity).toBeUndefined()
	})

	it("narrows the numbers to the picked namespaces and services", () => {
		const picked = reads({ namespaces: ["payments"], services: ["checkout-api"] })
		expect(picked.activity).toMatchObject({ namespaces: ["payments"], services: ["checkout-api"] })
		expect(picked.retention).toMatchObject({ services: ["checkout-api"], interval: "week" })
		expect(picked.lifecycle).toMatchObject({ services: ["checkout-api"], interval: "day" })
	})

	it("keeps the rail's own counts on the pin alone, so a pick never empties its list", () => {
		expect(reads({ namespaces: ["payments"], services: ["checkout-api"] }).scopes).toEqual(
			reads({}).scopes,
		)
		expect(reads({}, "shop").scopes?.namespaces).toEqual(["shop"])
	})

	it("lets the org pin override the namespace picks", () => {
		expect(reads({ namespaces: ["payments"] }, "shop").activity?.namespaces).toEqual(["shop"])
	})

	it("drops a service pick the API would refuse instead of failing the whole view", () => {
		const tooLong = Str.repeat(256)("s")
		expect(reads({ services: ["checkout-api", tooLong, ""] }).activity?.services).toEqual([
			"checkout-api",
		])
		expect(isScoped({ services: [tooLong] })).toBe(false)
	})
})

describe("the view tabs", () => {
	const analytics = {
		view: "analytics",
		namespaces: ["payments"],
		services: ["checkout-api"],
		retention: "month",
		lifecycle: "week",
		timePreset: "6mo",
	} as const
	const directory = { q: "ada", hasErrors: true, groups: ["grp_acme"], timePreset: "24h" } as const

	it("links the view on screen to itself, picks and range and all", () => {
		expect(viewHref("analytics", analytics)).toBe(searchHref(analytics))
		expect(viewHref("directory", directory)).toBe(searchHref(directory))
	})

	it("keeps every pick across a round trip, and lets each view open on its own range", () => {
		const away = { ...analytics, view: undefined, timePreset: undefined }
		expect(viewHref("directory", analytics)).toBe(searchHref(away))
		// Coming back, the services and both intervals are still in the URL.
		expect(viewHref("analytics", away)).toBe(searchHref({ ...analytics, timePreset: undefined }))
		expect(viewHref("analytics", directory)).toBe(
			searchHref({ ...directory, view: "analytics", timePreset: undefined }),
		)
	})

	it("clears only the rail on screen", () => {
		const both = { ...directory, ...analytics }
		expect(clearedFilters(both)).toEqual({ ...both, namespaces: undefined, services: undefined })
		expect(clearedFilters({ ...both, view: undefined })).toEqual({
			...both,
			view: undefined,
			hasErrors: undefined,
			hasReplay: undefined,
			namespaces: undefined,
			groups: undefined,
		})
	})
})
