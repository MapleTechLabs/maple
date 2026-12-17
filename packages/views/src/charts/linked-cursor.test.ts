import { describe, expect, test } from "vitest"
import {
	decodeLinkedReadout,
	draggedRange,
	encodeLinkedReadout,
	labelLeft,
	nearestReadoutPoint,
	zoomLabel,
} from "./linked-cursor"

const HOUR = 3_600_000
const axis = { domainStartMs: 0, domainEndMs: 10 * HOUR, startPx: 0, endPx: 500 }
const clock = (ms: number, withDay: boolean) => `${withDay ? "day " : ""}${ms / HOUR}h`

describe("linked zoom", () => {
	test("a drag reads as the same span whichever way it was dragged", () => {
		const leftToRight = draggedRange(axis, 200, 300, 450)
		expect(leftToRight).toEqual({ startMs: 2 * HOUR, endMs: 5 * HOUR })
		expect(draggedRange(axis, 200, 450, 300)).toEqual(leftToRight)
	})

	test("a drag that leaves the plot ends at the axis, not past it", () => {
		expect(draggedRange(axis, 200, 600, 2_000)).toEqual({ startMs: 8 * HOUR, endMs: 10 * HOUR })
	})

	test("the label sits centred on the band, and stops at the plot's edges", () => {
		expect([
			labelLeft(250, 100, 500),
			labelLeft(10, 100, 500),
			labelLeft(495, 100, 500),
			labelLeft(40, 100, 60),
		]).toEqual([200, 0, 400, 0])
	})

	test("the label gives both ends and the length, with the day once the span is half a day", () => {
		expect([
			zoomLabel({ startMs: 2 * HOUR, endMs: 5 * HOUR }, clock),
			zoomLabel({ startMs: 0, endMs: 30 * HOUR }, clock),
		]).toEqual(["2h to 5h · 3h", "day 0h to day 30h · 1d 6h"])
	})
})

describe("linked readout lookup", () => {
	test("round-trips encoded readout points and handles invalid input safely", () => {
		const points = [
			{ ms: 1_000, value: "42.0%", subline: "3.4 / 8 cores" },
			{ ms: 61_000, value: "68.5%" },
		]
		expect(decodeLinkedReadout(encodeLinkedReadout(points))).toEqual([
			{ ms: 1_000, value: "42.0%", subline: "3.4 / 8 cores" },
			{ ms: 61_000, value: "68.5%", subline: undefined },
		])
		expect(decodeLinkedReadout(null)).toEqual([])
		expect(decodeLinkedReadout("not-json")).toEqual([])
	})

	test("picks the nearest point within cadence and returns null inside real gaps", () => {
		const points = [
			{ ms: 0, value: "10%" },
			{ ms: 60_000, value: "25%" },
			{ ms: 360_000, value: "80%" },
		]
		expect(nearestReadoutPoint(points, 0)?.value).toBe("10%")
		expect(nearestReadoutPoint(points, 50_000)?.value).toBe("25%")
		expect(nearestReadoutPoint(points, 200_000)).toBeNull()
		expect(nearestReadoutPoint(points, 355_000)?.value).toBe("80%")
	})

	test("uses the smallest non-zero step as cadence with irregular intervals and handles unsorted inputs", () => {
		const irregular = [
			{ ms: 0, value: "1%" },
			{ ms: 10_000, value: "2%" },
			{ ms: 50_000, value: "3%" },
		]
		// minStep = 10_000 => maxDist = 15_000. At 26_000 both neighbors are > 15_000 away.
		expect(nearestReadoutPoint(irregular, 24_000)?.value).toBe("2%")
		expect(nearestReadoutPoint(irregular, 26_000)).toBeNull()
		expect(nearestReadoutPoint(irregular, 36_000)?.value).toBe("3%")

		const unsorted = [
			{ ms: 60_000, value: "later" },
			{ ms: 0, value: "earlier" },
		]
		expect(nearestReadoutPoint(unsorted, 10_000)?.value).toBe("earlier")
		expect(nearestReadoutPoint(unsorted, 55_000)?.value).toBe("later")
	})
})
