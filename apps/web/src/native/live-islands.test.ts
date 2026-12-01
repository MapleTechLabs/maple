// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Which live roots a revive finds and which ones close, as the island mounts and releases them.
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { IslandOwner, LiveIslands, PARKED_ISLANDS_MAX } from "./live-islands"

describe("live islands", () => {
	it("keeps a revivable island parked whole, and a revive shows the same root again", () => {
		const islands = new LiveIslands<string>()
		const first = new IslandOwner()
		expect(islands.add("a", "org_1", "root a", first)).toEqual([])
		expect(islands.release("a", first, true)).toEqual([])
		expect(islands.isParked("a")).toBe(true)
		// Events still reach it while parked (a toast action raised before leaving is dropped by the root).
		expect(islands.get("a")).toBe("root a")

		const back = new IslandOwner()
		expect(islands.take("a", back)).toBe("root a")
		expect(islands.isParked("a")).toBe(false)
	})

	it("closes an island that is not revivable when its element leaves", () => {
		const islands = new LiveIslands<string>()
		const owner = new IslandOwner()
		islands.add("a", "org_1", "root a", owner)
		expect(islands.release("a", owner, false)).toEqual(["root a"])
		expect(islands.get("a")).toBeUndefined()
	})

	it("ignores a late release once another element has taken the island", () => {
		const islands = new LiveIslands<string>()
		const before = new IslandOwner()
		const after = new IslandOwner()
		islands.add("a", "org_1", "root a", before)
		// The layout drew the page again: the new element takes the root before the old one lets go.
		islands.take("a", after)
		expect(islands.release("a", before, false)).toEqual([])
		expect(islands.get("a")).toBe("root a")
	})

	it("closes an older island under the same key when the root builds a new instance", () => {
		const islands = new LiveIslands<string>()
		const owner = new IslandOwner()
		islands.add("a", "org_1", "old a", owner)
		islands.release("a", owner, true)
		expect(islands.add("a", "org_1", "new a", new IslandOwner())).toEqual(["old a"])
		expect(islands.get("a")).toBe("new a")
	})

	it("parks at most the cap, closing the oldest", () => {
		const islands = new LiveIslands<string>()
		const keys = Arr.makeBy(PARKED_ISLANDS_MAX + 1, (index) => `page ${index}`)
		const closed = Arr.flatMap(keys, (key) => {
			const owner = new IslandOwner()
			islands.add(key, "org_1", key, owner)
			return islands.release(key, owner, true)
		})
		expect(closed).toEqual(["page 0"])
		expect(Arr.filter(keys, (key) => islands.isParked(key))).toEqual(Arr.drop(keys, 1))
	})

	it("closes every parked island of another org when one opens in a new org", () => {
		const islands = new LiveIslands<string>()
		const owner = new IslandOwner()
		islands.add("a", "org_1", "root a", owner)
		islands.release("a", owner, true)
		expect(islands.add("b", "org_2", "root b", new IslandOwner())).toEqual(["root a"])
		expect(islands.get("a")).toBeUndefined()
	})
})
