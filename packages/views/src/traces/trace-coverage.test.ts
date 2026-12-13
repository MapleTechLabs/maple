import { Array as Arr, Option } from "effect"
import { describe, expect, it } from "vitest"
import { spanNode, traceOf } from "../fixtures/trace-fixture"
import { hasLoadedSpan, namesUnloadedSpan, sampledLabel, truncationLabel } from "./trace-coverage"

const CAPPED = traceOf([
	spanNode(
		"r",
		0,
		Arr.makeBy(4_999, (i) => spanNode(`s${i}`, 1)),
	),
])

describe("truncationLabel", () => {
	it("says nothing for a trace that is shown whole", () => {
		expect(truncationLabel(CAPPED)).toEqual(Option.none())
		expect(truncationLabel({ ...CAPPED, truncated: false, totalSpanCount: 5_000 })).toEqual(Option.none())
	})

	it("names the shown and the stored spans when the total was counted", () => {
		expect(truncationLabel({ ...CAPPED, truncated: true, totalSpanCount: 12_431 })).toEqual(
			Option.some("Showing 5,000 of 12,431 spans"),
		)
	})

	it("names only the shown spans when the count is unknown or not above them", () => {
		const unknown = Option.some("Showing 5,000 spans of a larger trace")
		expect(truncationLabel({ ...CAPPED, truncated: true })).toEqual(unknown)
		expect(truncationLabel({ ...CAPPED, truncated: true, totalSpanCount: 5_000 })).toEqual(unknown)
	})

	it("does not call the spans around a linked time the first ones", () => {
		const around = { spans: CAPPED.spans.slice(0, 300), truncated: true }
		expect(truncationLabel(around)).toEqual(Option.some("Showing 300 spans of a larger trace"))
		expect(truncationLabel({ ...around, totalSpanCount: 12_431 })).toEqual(
			Option.some("Showing 300 of 12,431 spans"),
		)
	})
})

describe("sampledLabel", () => {
	it("reads a sample rate above 1 as 1 in N", () => {
		expect(sampledLabel(10)).toEqual(Option.some("sampled 1 in 10"))
		expect(sampledLabel(2.5)).toEqual(Option.some("sampled 1 in 2.5"))
		expect(sampledLabel(1_000)).toEqual(Option.some("sampled 1 in 1,000"))
		expect(sampledLabel(1.01)).toEqual(Option.some("sampled 1 in 1.01"))
	})

	it("says nothing for an unsampled span, an unknown rate or one that rounds to 1", () => {
		expect(sampledLabel(1)).toEqual(Option.none())
		expect(sampledLabel(undefined)).toEqual(Option.none())
		expect(sampledLabel(0)).toEqual(Option.none())
		expect(sampledLabel(1.004)).toEqual(Option.none())
		expect(sampledLabel(Number.NaN)).toEqual(Option.none())
	})
})

describe("hasLoadedSpan", () => {
	it("holds for a stored span, not for an absent parent's placeholder or an unknown id", () => {
		const gap = { ...spanNode("gap", 0, [spanNode("child", 1)]), isMissing: true }
		expect(hasLoadedSpan([gap], gap.children[0]?.spanId ?? "")).toBe(true)
		expect(hasLoadedSpan([gap], gap.spanId)).toBe(false)
		expect(hasLoadedSpan([gap], "ffffffffffffffff")).toBe(false)
	})
})

describe("namesUnloadedSpan", () => {
	const root = spanNode("r", 0)

	it("is false with no span named, or a loaded one", () => {
		expect(namesUnloadedSpan([root], undefined)).toBe(false)
		expect(namesUnloadedSpan([root], "")).toBe(false)
		expect(namesUnloadedSpan([root], root.spanId)).toBe(false)
	})

	it("is true for an id the tree does not hold, false for an absent parent's placeholder", () => {
		const gap = { ...spanNode("gap", 0, [root]), isMissing: true }
		expect(namesUnloadedSpan([root], "ffffffffffffffff")).toBe(true)
		expect(namesUnloadedSpan([gap], gap.spanId)).toBe(false)
	})
})
