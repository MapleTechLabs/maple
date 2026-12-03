import { baselineDifference } from "../parity/baseline"
import { describe, expect, it } from "vitest"
import { definedFields } from "../parity/render"
import { chartFrameClass } from "../ui/chart-frame.helpers"
import { type ChartSkeletonVariant } from "../ui/chart-skeleton.helpers"
import { Alert, AlertAction, AlertDescription, AlertTitle } from "./Alert"
import { ChartNoData } from "./ChartFrame"
import { ChartSkeleton } from "./ChartSkeleton"
import { ChartEmpty, ChartError, ChartLoading, ChartPlotArea } from "./ChartState"
import { Crossfade } from "./Crossfade"
import { ErrorCountPill } from "./ErrorCountPill"
import { InfoHint } from "./InfoHint"
import { Message, MessageAvatar, MessageContent, MessageFooter, MessageGroup, MessageHeader } from "./Message"
import { BackdropBar, LevelMeter, Meter, SegmentedBar } from "./Meter"
import { RevealIcon } from "./RevealIcon"
import { RollingNumber } from "./RollingNumber"
import { Spinner } from "./Spinner"
import { StatusDot } from "./StatusDot"
import { StatusLabel } from "./StatusLabel"

describe("alert parity", () => {
	it("each variant, size and role", async () => {
		for (const options of [
			{},
			{ variant: "crit" },
			{ variant: "warn", size: "sm", className: "mt-2" },
			{ variant: "info", role: "note" },
			{ variant: "crit", role: null },
		] as const) {
			expect(await baselineDifference((h) => Alert(h, options).children("Body"))).toBeNull()
		}
	})

	it("the title, description and action parts", async () => {
		for (const className of [undefined, "mt-1"]) {
			expect(
				await baselineDifference((h) =>
					Alert(h, {}).children(
						AlertTitle(h, className).children("T"),
						AlertDescription(h, className).children("D"),
						AlertAction(h, className).children("A"),
					),
				),
			).toBeNull()
		}
	})
})

describe("message parity", () => {
	it("each part and alignment", async () => {
		for (const align of [undefined, "start", "end"] as const) {
			expect(
				await baselineDifference((h) =>
					MessageGroup(h).children(
						Message(h, align === undefined ? {} : { align, className: "x" }).children(
							MessageAvatar(h).children("AV"),
							MessageContent(h, "c").children(
								MessageHeader(h, "h").children("H"),
								"Hi",
								MessageFooter(h).children("F"),
							),
						),
					),
				),
			).toBeNull()
		}
	})
})

describe("info hint parity", () => {
	it("info and warning", async () => {
		for (const options of [{}, { variant: "info" }, { variant: "warning" }] as const) {
			expect(await baselineDifference((h) => InfoHint(h, "Explains it", options))).toBeNull()
		}
	})
})

describe("spinner parity", () => {
	it("hidden, announced, sized and classed", async () => {
		for (const [className, size, isAnnounced] of [
			[undefined, undefined, false],
			["size-3", 12, false],
			[undefined, 16, true],
		] as const) {
			expect(await baselineDifference((h) => Spinner(h, className, size, isAnnounced))).toBeNull()
		}
	})
})

describe("status dot and label parity", () => {
	it("tones and sizes", async () => {
		for (const options of [
			{},
			{ tone: "crit", size: "sm" },
			{ tone: "ok", className: "ml-1" },
		] as const) {
			expect(await baselineDifference((h) => StatusDot(h, options))).toBeNull()
		}
	})

	it("the label's tone, weight and size", async () => {
		for (const options of [
			{ tone: "ok" },
			{ tone: "crit", strong: true, size: "2xs" },
			{ tone: "warn", size: "xs", className: "shrink-0" },
		] as const) {
			expect(await baselineDifference((h) => StatusLabel(h, options, "Firing"))).toBeNull()
		}
	})
})

describe("reveal icon parity", () => {
	it("default and sized", async () => {
		for (const options of [{}, { size: 12, className: "ml-auto" }]) {
			expect(await baselineDifference((h) => RevealIcon(h, "ArrowRightIcon", options))).toBeNull()
		}
	})
})

describe("chart frame parity", () => {
	it("the no-data message", async () => {
		for (const options of [{}, { className: chartFrameClass("fill") }]) {
			expect(await baselineDifference((h) => ChartNoData(h, options))).toBeNull()
		}
	})
})

describe("error count pill parity", () => {
	it("nouns, tones, glyphs, alignment and sizes", async () => {
		for (const options of [
			{ count: 1 },
			{ count: 3, tone: "warn", noun: "failure" },
			{ count: 12, noun: null },
			{ count: 2, iconName: "CircleWarningIcon", size: "default" },
			{ count: 1, iconName: "CircleWarningIcon", isAligned: true, className: "ml-2" },
			{ count: 7, isAligned: true },
		] as const) {
			expect(await baselineDifference((h) => ErrorCountPill(h, options))).toBeNull()
		}
	})
})

describe("crossfade parity", () => {
	it("glyph and text layers, shown and hidden", async () => {
		for (const [variant, as] of [
			["glyph", undefined],
			["text", "div"],
		] as const) {
			expect(
				await baselineDifference((h) =>
					Crossfade(h, definedFields({ variant, as, className: "size-4" }), [
						{ isShown: true, children: ["A"] },
						{
							isShown: false,
							children: ["B"],
							hiddenClassName: "-translate-y-1.5",
							className: "x",
						},
					]),
				),
			).toBeNull()
		}
	})
})

describe("rolling number parity", () => {
	it("digits, units and symbols", async () => {
		for (const text of ["0", "1.2K", "185ms", "$12.50", ""]) {
			expect(
				await baselineDifference((h) => RollingNumber(h, { text, className: "text-sm" })),
			).toBeNull()
		}
	})
})

describe("meter parity", () => {
	it("the meter's tracks, tones, corners and label", async () => {
		for (const options of [
			{ value: 0.4 },
			{ value: 0, label: "Usage" },
			{ value: 3, max: 4, tone: "crit", track: "tone", corners: "bar", label: "Disk" },
			{ value: 0.001, track: "muted", minVisible: 5, fillClassName: "f", className: "c" },
			{ value: 2, max: 0 },
		] as const) {
			expect(await baselineDifference((h) => Meter(h, options))).toBeNull()
		}
	})

	it("the segmented bar's shares, colours and label", async () => {
		const segments = [
			{ key: "a", value: 3, className: "bg-a", title: "A" },
			{ key: "b", value: 0 },
			{ key: "c", value: 1, color: "#09f" },
		]
		for (const options of [
			{ segments },
			{ segments, total: 10, minVisible: 2, label: "Mix", className: "h-2" },
			{ segments: [] },
		]) {
			expect(await baselineDifference((h) => SegmentedBar(h, options))).toBeNull()
		}
	})

	it("the backdrop bar, drawn or not", async () => {
		for (const options of [
			{ value: 0.5 },
			{ value: 3, max: 4, align: "right", className: "bg-x" },
			{ value: 0 },
		] as const) {
			expect(await baselineDifference((h) => BackdropBar(h, options) ?? h.span)).toBeNull()
		}
	})

	it("the level meter, plain and ramped", async () => {
		for (const options of [
			{ value: 2, label: "Price" },
			{ value: 1, max: 5, label: "Cost", ramp: "low-is-good" },
			{ value: 3, label: "Risk", ramp: "high-is-good", className: "x" },
			{ value: 5, label: "Load", ramp: "low-is-good" },
		] as const) {
			expect(await baselineDifference((h) => LevelMeter(h, options))).toBeNull()
		}
	})
})

const VARIANTS: ReadonlyArray<ChartSkeletonVariant> = [
	"line",
	"area",
	"bar",
	"histogram",
	"heatmap",
	"hbar",
	"funnel",
	"funnel-dropoff",
	"paths",
	"pie",
	"gauge",
	"stat",
]

describe("chart skeleton parity", () => {
	it("every ghost shape", async () => {
		for (const variant of VARIANTS) {
			expect(await baselineDifference((h) => ChartSkeleton(h, variant, "h-40"))).toBeNull()
		}
	})
})

describe("chart state parity", () => {
	it("empty, with and without a hint or height", async () => {
		for (const options of [{}, { hint: "Try a wider range", height: 120, className: "x" }]) {
			expect(await baselineDifference((h) => ChartEmpty(h, options, ["No data"]))).toBeNull()
		}
	})

	it("error and loading, sized by the parent or a height", async () => {
		for (const options of [{}, { height: 200, className: "x" }]) {
			expect(
				await baselineDifference((h) => ChartError(h, options).children("Query failed")),
			).toBeNull()
			expect(
				await baselineDifference((h) => ChartLoading(h, { ...options, variant: "bar" })),
			).toBeNull()
		}
	})

	it("the plot area around its state", async () => {
		expect(
			await baselineDifference((h) =>
				ChartPlotArea(h, 160, "mt-2").children(ChartLoading(h, { variant: "line" })),
			),
		).toBeNull()
	})
})
