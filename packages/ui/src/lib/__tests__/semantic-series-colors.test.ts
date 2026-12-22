import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { getSemanticSeriesColor } from "../semantic-series-colors"
import { presetLabel, presetSpanLabel } from "../time-preset"

describe("HTTP status series", () => {
	it("gives a class and its plain code the tone's token", () => {
		expect(getSemanticSeriesColor("4xx")).toBe("var(--severity-warn)")
		expect(getSemanticSeriesColor("400")).toBe("var(--severity-warn)")
		expect(getSemanticSeriesColor("status: 5xx")).toBe("var(--severity-error)")
	})

	it("gives other codes a literal a canvas can paint, no two alike", () => {
		const colors = Arr.map(["401", "403", "404", "409", "422", "429"], (code) =>
			getSemanticSeriesColor(code),
		)
		expect(new Set(colors).size).toBe(colors.length)
		for (const color of colors) expect(color).toMatch(/^oklch\([\d.]+ [\d.]+ [\d.]+\)$/)
	})

	it("reads an unknown class as no status", () => {
		expect(getSemanticSeriesColor("600")).toBeNull()
		expect(getSemanticSeriesColor("999")).toBeNull()
	})
})

describe("preset labels", () => {
	it("names the window a preset covers", () => {
		const labels = Arr.map(
			["15m", "1h", "24h", "1d", "7d", "1w", "2w", "1mo", "12mo", "nonsense"],
			(preset) => presetLabel(preset),
		)
		expect(labels).toEqual([
			"Last 15 minutes",
			"Last hour",
			"Last 24 hours",
			"Today",
			"Last 7 days",
			"Last 7 days",
			"Last 2 weeks",
			"Last month",
			"Last 12 months",
			"nonsense",
		])
	})

	it("names the span for a comparison", () => {
		const spans = Arr.map(["1h", "1w", "1mo", "today"], (preset) => presetSpanLabel(preset))
		expect(spans).toEqual(["hour", "7 days", "month", "day"])
	})
})
