import { describe, expect, test } from "vitest"
import {
	axisLabelAnchor,
	axisLabelEvery,
	columnAfterKey,
	columnBarWidth,
	columnCenter,
	type DivergingColumn,
	divergingScale,
	niceStep,
	valueHeight,
	valueTop,
} from "./diverging-bars"

const column = (up: ReadonlyArray<number>, down: ReadonlyArray<number>): DivergingColumn => ({
	key: JSON.stringify([up, down]),
	label: "",
	axisLabel: "",
	up,
	down,
})

describe("niceStep", () => {
	test("picks a round step that covers the range in the ticks allowed", () => {
		expect(niceStep(1_000, 6)).toBe(200)
		expect(niceStep(60, 6)).toBe(10)
		expect(niceStep(430, 6)).toBe(100)
	})

	test("never steps by a fraction of a person", () => {
		expect(niceStep(3, 6)).toBe(1)
		expect(niceStep(0, 6)).toBe(1)
	})
})

describe("divergingScale", () => {
	test("reaches a whole step past the tallest stack on each side", () => {
		const scale = divergingScale([
			column([400, 150, 30], [100, 60, 20]),
			column([200, 0, 0], [300, 0, 40]),
		])
		expect(scale).toEqual({ up: 600, down: 400, ticks: [600, 400, 200, 0, -200, -400] })
	})

	test("stops at zero when nobody left", () => {
		expect(divergingScale([column([40], [])]).ticks.at(-1)).toBe(0)
	})

	test("keeps a step above zero when nobody is active", () => {
		// One step of headroom over the line, so the zero line never sits on the plot's top edge.
		expect(divergingScale([column([0], [30])])).toEqual({
			up: 5,
			down: 30,
			ticks: [5, 0, -5, -10, -15, -20, -25, -30],
		})
	})
})

describe("positions", () => {
	const scale = { up: 600, down: 400, ticks: [] }

	test("put zero where the two sides meet", () => {
		expect(valueTop(scale, 600)).toBe(0)
		expect(valueTop(scale, 0)).toBe(60)
		expect(valueTop(scale, -400)).toBe(100)
		expect(valueHeight(scale, 250)).toBe(25)
	})

	test("centre each column in its slot", () => {
		expect(columnCenter(0, 4)).toBe(12.5)
		expect(columnCenter(3, 4)).toBe(87.5)
	})

	test("anchors dense edge labels inside the plot bounds", () => {
		expect(axisLabelAnchor(columnCenter(0, 92), 92)).toBe("start")
		expect(axisLabelAnchor(columnCenter(45, 92), 92)).toBe("center")
		expect(axisLabelAnchor(columnCenter(91, 92), 92)).toBe("end")
		expect(axisLabelAnchor(columnCenter(0, 4), 4)).toBe("center")
		expect(axisLabelAnchor(columnCenter(0, 1), 1)).toBe("center")
	})

	test("picks thick bars for weekly/monthly series and slender pills for dense daily ones", () => {
		expect(columnBarWidth(92)).toBe("clamp(2px, 62%, 12px)")
		expect(columnBarWidth(27)).toBe("clamp(4px, 76%, 56px)")
		expect(columnBarWidth(12)).toBe("clamp(4px, 76%, 56px)")
	})
})

describe("axisLabelEvery", () => {
	test("labels fewer columns as they outgrow the width", () => {
		expect(axisLabelEvery(7, 900)).toBe(1)
		expect(axisLabelEvery(93, 1_088)).toBe(6)
		expect(axisLabelEvery(365, 640)).toBe(37)
	})
})

describe("columnAfterKey", () => {
	test("steps one column and stops at the ends", () => {
		expect(columnAfterKey("ArrowLeft", 3, 10)).toBe(2)
		expect(columnAfterKey("ArrowRight", 3, 10)).toBe(4)
		expect(columnAfterKey("ArrowLeft", 0, 10)).toBe(0)
		expect(columnAfterKey("ArrowRight", 9, 10)).toBe(9)
	})

	test("starts at the newest column, and jumps to either end", () => {
		expect(columnAfterKey("ArrowLeft", null, 10)).toBe(9)
		expect(columnAfterKey("ArrowRight", null, 10)).toBe(9)
		expect(columnAfterKey("Home", 5, 10)).toBe(0)
		expect(columnAfterKey("End", 5, 10)).toBe(9)
	})

	test("leaves every other key alone, so Tab still leaves the chart", () => {
		expect(columnAfterKey("Tab", 3, 10)).toBeNull()
		expect(columnAfterKey("a", null, 10)).toBeNull()
		expect(columnAfterKey("ArrowLeft", null, 0)).toBeNull()
	})
})
