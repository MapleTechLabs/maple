import { String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { effectUiHtml, firstDifference, foldkitHtml, parityDifference } from "../parity/render"
import { delta } from "../ui/delta"
import { marker, markerContent, markerIcon } from "../ui/marker"
import { metricTypeBadge } from "../ui/metric-type"
import { miniBars } from "../ui/mini-bars"
import { qrCode } from "../ui/qr-code"
import { statFigure } from "../ui/stat-figure"
import { swatch } from "../ui/swatch"
import { toneBars } from "../ui/tone-bars"
import { Delta } from "./Delta"
import { Marker, MarkerContent, MarkerIcon } from "./Marker"
import { MetricTypeBadge } from "./MetricType"
import { MiniBars } from "./MiniBars"
import { QrCode } from "./QrCode"
import { StatFigure } from "./StatFigure"
import { Swatch } from "./Swatch"
import { ToneBars } from "./ToneBars"

describe("mini bars parity", () => {
	it("each option", async () => {
		for (const options of [
			{ values: [] },
			{ values: [1, 4, 0, Number.NaN, -2, 9] },
			{ values: [0, 0.25, 1.5, 0.5], max: 1, className: "h-6 w-20" },
			{ values: [3, 0, 5, 0, 7], floor: 6, color: "var(--chart-1)", gap: 4, minHeight: 10 },
			{ values: [3, 0, 5, 0, 7], floor: 6, floorColor: "var(--border)" },
			{ values: [1, 2, 3, 4, 5, 6, 7, 8], opacityRamp: true, tail: 0.25 },
		] as const) {
			expect(
				await parityDifference(
					(h) => miniBars(h, options),
					(h) => MiniBars(h, options),
				),
			).toBeNull()
		}
	})

	it("a labelled sparkline differs only by the SVG title Effect UI cannot draw", async () => {
		const options = { values: [2, 5, 1], label: "Error rate" }
		const want = await foldkitHtml((h) => miniBars(h, options))
		const got = await effectUiHtml((h) => MiniBars(h, options))
		expect(firstDifference(Str.replace("<title>Error rate</title>", "")(want), got)).toBeNull()
	})
})

describe("tone bars parity", () => {
	it("bars scaled to the tallest, and all-zero bars", async () => {
		for (const bars of [
			[
				{ key: "a", value: 30, tone: "ok", title: "30s" },
				{ key: "b", value: 90, tone: "crit", title: "90s" },
				{ key: "c", value: 1, tone: "neutral", title: "1s" },
			],
			[{ key: "z", value: 0, tone: "warn", title: "0s" }],
		] as const) {
			expect(
				await parityDifference(
					(h) => toneBars(h, { bars, label: "Build times", className: "h-10" }),
					(h) => ToneBars(h, { bars, label: "Build times", className: "h-10" }),
				),
			).toBeNull()
		}
	})
})

describe("delta parity", () => {
	it("no baseline, flat, up, down, inverted and muted", async () => {
		for (const options of [
			{},
			{ current: 5, previous: 0 },
			{ ratio: 0.0001 },
			{ ratio: 0.25, suffix: "vs last week" },
			{ current: 50, previous: 100, comparedWith: "yesterday", className: "text-xs" },
			{ ratio: 0.3, invert: true, muteWorse: true },
			{ ratio: -0.3, invert: true, format: (m: number) => `${m * 100}pts`, suffix: "" },
			{ ratio: 0.002, flatThreshold: 0.01 },
		] as const) {
			expect(
				await parityDifference(
					(h) => delta(h, options),
					(h) => Delta(h, options),
				),
			).toBeNull()
		}
	})
})

describe("stat figure parity", () => {
	it("the figure alone and the KPI block, each size", async () => {
		for (const options of [
			{ value: "42" },
			{
				value: "1.2",
				unit: "ms",
				size: "sm",
				mono: true,
				className: "ml-2",
				valueClassName: "text-primary",
			},
			{ value: "99.9", unit: "", size: "lg" },
			{ value: "12", unit: "req/s", label: "Throughput", caption: "Last hour", className: "w-40" },
			{ value: "3", caption: "Open" },
			{ value: "7", label: "Issues" },
		] as const) {
			expect(
				await parityDifference(
					(h) => statFigure(h, options),
					(h) => StatFigure(h, options),
				),
			).toBeNull()
		}
	})
})

describe("metric type parity", () => {
	it("known and unknown types", async () => {
		for (const type of ["sum", "gauge", "histogram", "exponential_histogram", "summary"]) {
			expect(
				await parityDifference(
					(h) => metricTypeBadge(h, type),
					(h) => MetricTypeBadge(h, type),
				),
			).toBeNull()
		}
	})
})

describe("marker parity", () => {
	it("each variant, the role, the icon and the content", async () => {
		for (const options of [
			{},
			{ variant: "separator", role: "status" },
			{ variant: "border", className: "mt-2" },
		] as const) {
			expect(
				await parityDifference(
					(h) =>
						marker(h, options, [
							markerIcon(h, ["•"]),
							markerContent(h, ["Deployed"], "font-medium"),
						]),
					(h) =>
						Marker(h, options).children(
							MarkerIcon(h).children("•"),
							MarkerContent(h, "font-medium").children("Deployed"),
						),
				),
			).toBeNull()
		}
	})
})

describe("swatch parity", () => {
	it("fill, outline, dot and class-coloured", async () => {
		for (const options of [
			{},
			{ color: "var(--chart-1)" },
			{ color: "#f00", dashed: true, ariaHidden: true },
			{ round: true, className: "bg-primary" },
		] as const) {
			expect(
				await parityDifference(
					(h) => swatch(h, options),
					(h) => Swatch(h, options),
				),
			).toBeNull()
		}
	})
})

describe("qr code parity", () => {
	it("with and without a size class", async () => {
		for (const options of [
			{ value: "https://maple.dev", label: "Scan to open" },
			{ value: "otpauth://totp/Maple?secret=ABC", label: "Authenticator", className: "size-40" },
		]) {
			expect(
				await parityDifference(
					(h) => qrCode(h, options),
					(h) => QrCode(h, options),
				),
			).toBeNull()
		}
	})
})
