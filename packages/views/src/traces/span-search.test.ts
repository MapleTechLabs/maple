import { Option } from "effect"
import { describe, expect, it } from "vitest"
import { spanIdOf, spanNode } from "../fixtures/trace-fixture"
import { matchAt, searchSpans, stepMatchCursor } from "./span-search"

// root → [db (postgres, in `checkout`), cache → hit]
const TREE = [
	spanNode(
		"root",
		0,
		[
			spanNode("db", 1, [], {
				spanName: "SELECT orders",
				serviceName: "checkout",
				spanAttributes: { "db.system.name": "postgresql" },
				resourceAttributes: { "vcs.ref.head.revision": "4c1f9ab" },
			}),
			spanNode("cache", 1, [spanNode("hit", 2, [], { spanAttributes: { "cache.result": "hit" } })]),
		],
		{ spanName: "GET /orders" },
	),
]

const idsOf = (query: string) => searchSpans(TREE, query).ids

describe("searchSpans", () => {
	it("matches a span's name, service and id, whatever the case", () => {
		expect(idsOf("select")).toEqual([spanIdOf("db")])
		expect(idsOf("CHECKOUT")).toEqual([spanIdOf("db")])
		expect(idsOf(spanIdOf("cache"))).toEqual([spanIdOf("cache")])
	})

	it("matches the attributes the rows carry: a key, a value, or key=value", () => {
		expect(idsOf("db.system")).toEqual([spanIdOf("db")])
		expect(idsOf("postgresql")).toEqual([spanIdOf("db")])
		expect(idsOf("cache.result=hit")).toEqual([spanIdOf("hit")])
		expect(idsOf("cache.result=miss")).toEqual([])
		// Resource attributes count too.
		expect(idsOf("4c1f9ab")).toEqual([spanIdOf("db")])
		// Only what the row carries is searched: a key the trace read leaves out finds nothing.
		expect(idsOf("k8s.pod.name")).toEqual([])
	})

	it("lists every match in row order, children after their parent", () => {
		const matches = searchSpans(TREE, "span")
		expect(matches.ids).toEqual([spanIdOf("cache"), spanIdOf("hit")])
		expect(matches.set.has(spanIdOf("hit"))).toBe(true)
	})

	it("a blank query matches nothing, and the same query is answered once", () => {
		expect(idsOf("   ")).toEqual([])
		expect(searchSpans(TREE, "select")).toBe(searchSpans(TREE, "select"))
	})
})

describe("stepMatchCursor", () => {
	it("starts on the first match, or the last with Shift, and wraps at both ends", () => {
		expect(stepMatchCursor(0, 3, false)).toBe(1)
		expect(stepMatchCursor(0, 3, true)).toBe(3)
		expect(stepMatchCursor(3, 3, false)).toBe(1)
		expect(stepMatchCursor(1, 3, true)).toBe(3)
		expect(stepMatchCursor(2, 0, false)).toBe(0)
	})

	it("steps from the last match when a trace read again left fewer than the cursor counted", () => {
		expect(stepMatchCursor(5, 3, false)).toBe(1)
		expect(stepMatchCursor(5, 3, true)).toBe(2)
	})

	it("the cursor names its match; none before the first step", () => {
		const matches = searchSpans(TREE, "span")
		expect(matchAt(matches, 0)).toEqual(Option.none())
		expect(matchAt(matches, 2)).toEqual(Option.some(spanIdOf("hit")))
	})
})
