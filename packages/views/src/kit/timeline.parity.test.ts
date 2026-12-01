import { String as Str } from "effect"
import { childAttributes } from "foldkit/html"
import { describe, expect, it } from "vitest"
import { parityDifference, definedFields } from "../parity/render"
import { contributionCalendar } from "../ui/contribution-calendar"
import { dragGrip } from "../ui/drag-grip"
import { shiftTimeline, type TimelineRow } from "../ui/shift-timeline"
import { ContributionCalendar } from "./ContributionCalendar"
import { DragGrip } from "./DragGrip"
import { ShiftTimeline } from "./ShiftTimeline"

const HOUR = 3_600_000
const FROM = Date.parse("2026-11-09T00:00:00.000Z")

/** Days from 2026-09-29, one per index, levels cycling; some linked, one selected, one with a tooltip. */
const daysFrom = (count: number) =>
	Array.from({ length: count }, (_, index) => {
		const day = Str.slice(
			0,
			10,
		)(new Date(Date.parse("2026-09-29T00:00:00.000Z") + index * 24 * HOUR).toISOString())
		const base = { day, level: (index % 5) as 0 | 1 | 2 | 3 | 4, label: `${day}: ${index} runs` }
		if (index % 7 === 3) return { ...base, href: `/runs?day=${day}` }
		if (index === 10) return { ...base, isSelected: true }
		if (index === 12) return { ...base, tooltip: { content: `${index} runs`, title: day } }
		return base
	})

describe("contribution calendar parity", () => {
	it("stretched and fixed-size, with and without a summary", async () => {
		for (const options of [
			{ days: daysFrom(80), ariaLabel: "Runs per day" },
			{ days: daysFrom(20), ariaLabel: "Runs", summary: "42 runs", cellSize: 12, className: "mt-4" },
			{ days: [], ariaLabel: "Nothing" },
		]) {
			expect(
				await parityDifference(
					(h) => contributionCalendar(h, options),
					(h) => ContributionCalendar(h, options),
				),
			).toBeNull()
		}
	})

	it("a day with the caller's own trigger has no native tooltip", async () => {
		const day = { day: "2026-10-01", level: 2 as const, label: "Oct 1: 3 runs" }
		expect(
			await parityDifference(
				(h) =>
					contributionCalendar(h, {
						ariaLabel: "Runs",
						days: [
							{ ...day, attributes: childAttributes([h.DataAttribute("hover-card", "day-1")]) },
						],
					}),
				(h) =>
					ContributionCalendar(h, {
						ariaLabel: "Runs",
						days: [{ ...day, attrs: { "data-hover-card": "day-1" } }],
					}),
			),
		).toBeNull()
	})
})

const ana = {
	key: "a",
	startMs: FROM,
	endMs: FROM + HOUR,
	label: "Ana",
	shortLabel: "AN",
	title: "Ana, 1 hour",
	tone: "primary",
} as const

const rows = (onClick: string | undefined): ReadonlyArray<TimelineRow<string>> => [
	{
		key: "final",
		label: "Final schedule",
		detail: "Effective",
		bars: [
			onClick === undefined ? ana : { ...ana, onClick },
			{
				key: "gap",
				id: "gap-0",
				startMs: FROM + HOUR,
				endMs: FROM + 3 * HOUR,
				label: "No one",
				title: "No one on call",
				tone: "gap",
			},
			{
				key: "o",
				startMs: FROM + 30 * HOUR,
				endMs: FROM + 40 * HOUR,
				label: "Cy",
				title: "Cy",
				tone: "info",
			},
		],
	},
	{
		key: "layer",
		label: "Primary",
		isTabStop: false,
		bars: [
			{
				key: "b",
				startMs: FROM - HOUR,
				endMs: FROM + 24 * HOUR,
				label: "Ben",
				title: "Ben",
				tone: "neutral",
			},
		],
	},
	{
		key: "later",
		label: "Later layer",
		emptyText: "Not active in this range",
		bars: [
			{
				key: "c",
				startMs: FROM + 10 * 24 * HOUR,
				endMs: FROM + 11 * 24 * HOUR,
				label: "Cy",
				title: "Cy",
				tone: "neutral",
			},
		],
	},
]

describe("shift timeline parity", () => {
	it("a week with a now line, a zone and a legend", async () => {
		const options = {
			fromMs: FROM,
			toMs: FROM + 7 * 24 * HOUR,
			timeZone: "Europe/Berlin",
			nowMs: FROM + 35 * HOUR,
			ariaLabel: "Shifts",
			nowLabel: "Now, Tue 10 Nov, 11:30",
			zoneLabel: "Europe/Berlin",
			legend: [
				{ tone: "primary", label: "On call" },
				{ tone: "gap", label: "Gap" },
			],
			rows: rows("ClickedBar"),
		} as const
		expect(
			await parityDifference(
				(h) => shiftTimeline(h, options),
				(h) => ShiftTimeline(h, options),
			),
		).toBeNull()
	})

	it("now outside the range, read-only bars and no legend, over a month", async () => {
		const options = {
			fromMs: FROM,
			toMs: FROM + 30 * 24 * HOUR,
			timeZone: "UTC",
			nowMs: FROM - HOUR,
			ariaLabel: "Month",
			nowLabel: "Now",
			rows: rows(undefined),
		}
		expect(
			await parityDifference(
				(h) => shiftTimeline(h, options),
				(h) => ShiftTimeline(h, options),
			),
		).toBeNull()
	})
})

describe("drag grip parity", () => {
	it("with and without a class", async () => {
		for (const className of [undefined, "ml-1"]) {
			const options = {
				label: "Reorder Checkout",
				onMove: (offset: -1 | 1) => `Moved ${offset}`,
				className,
			}
			expect(
				await parityDifference(
					(h) => dragGrip(h, definedFields(options)),
					(h) => DragGrip(h, options),
				),
			).toBeNull()
		}
	})
})
