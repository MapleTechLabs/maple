import { Array as Arr } from "effect"
import { describe, expect, test } from "vitest"
import { shownFor } from "./palette"
import { type PaletteEntry, paletteEntries } from "./palette-entries"

// The Safesight build's palette: the Security hub's pages and connections, none of Maple's telemetry.

const context = { dashboards: [], favorites: [], theme: "light" as const }
const hrefsOf = (entries: ReadonlyArray<PaletteEntry>) =>
	Arr.flatMap(entries, (entry) => (entry.target._tag === "Href" ? [entry.target.href] : []))
const shown = (visibleFlagged: ReadonlyArray<string>) =>
	shownFor({
		...context,
		brand: "safesight",
		query: "",
		serviceNames: [],
		visibleFlagged,
		audience: "operator",
	})

describe("the Safesight palette", () => {
	test("offers the Security pages, their connections and settings, not Maple's telemetry", () => {
		const entries = paletteEntries({ ...context, serviceNames: ["storefront"], brand: "safesight" })
		const hrefs = hrefsOf(entries)
		expect(hrefs).toEqual(
			expect.arrayContaining([
				"/security/findings",
				"/security/compliance",
				"/security/code",
				"/security/detections",
				"/sources",
				"/settings",
				"/integrations?integration=github",
			]),
		)
		for (const maple of ["/traces", "/services", "/dashboards", "/services/storefront", "/security"]) {
			expect(hrefs).not.toContain(maple)
		}
		expect(Arr.map(entries, (entry) => entry.group)).not.toContain("Services")
	})

	test("its Security pages hide for a reader the sidebar hides them from", () => {
		expect(hrefsOf(shown([]).entries)).not.toContain("/security/findings")
		expect(hrefsOf(shown(["/security"]).entries)).toContain("/security/findings")
	})

	test("Maple's palette keeps services and dashboards", () => {
		const hrefs = hrefsOf(paletteEntries({ ...context, serviceNames: ["storefront"] }))
		expect(hrefs).toEqual(expect.arrayContaining(["/traces", "/services/storefront", "/dashboards"]))
	})
})
