import { describe, expect, test } from "vitest"
import { FUNNEL_ROW_GAP, funnelLayout } from "./funnel-chart"

const ROW_CHROME_H = 20
const MORE_ROW_H = 16

describe("funnelLayout", () => {
	test("fits six stages in an h-60 (240px) panel without shrinking bars below BAR_MIN_H", () => {
		const layout = funnelLayout(6, 0, 240)
		expect(layout.truncated).toBe(false)
		expect(layout.visibleCount).toBe(6)
		expect(layout.barH).toBeGreaterThanOrEqual(8)
		const renderedH =
			layout.visibleCount * (ROW_CHROME_H + layout.barH) + (layout.visibleCount - 1) * FUNNEL_ROW_GAP
		expect(renderedH).toBeLessThanOrEqual(240)
	})

	test("truncates eight stages in 240px within the height budget including the +more row", () => {
		const layout = funnelLayout(8, 0, 240)
		expect(layout.truncated).toBe(true)
		expect(layout.visibleCount).toBeLessThan(8)
		expect(layout.hiddenCount).toBe(8 - layout.visibleCount)
		expect(layout.barH).toBeGreaterThanOrEqual(8)
		const renderedH =
			layout.visibleCount * (ROW_CHROME_H + layout.barH) +
			layout.visibleCount * FUNNEL_ROW_GAP +
			MORE_ROW_H
		expect(renderedH).toBeLessThanOrEqual(240)
	})
})
