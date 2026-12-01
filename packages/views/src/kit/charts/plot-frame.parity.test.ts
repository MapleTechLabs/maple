// @effect-diagnostics experimentalApiUsage:off
import { Option } from "effect"
import { describe, expect, it } from "vitest"
import { type BucketTooltip, bucketTooltipBody } from "../../charts/bucket-tooltip"
import type { Message } from "../../charts/chart"
import type { ChartHostName, ChartRenderer } from "../../charts/chart-mounts"
import { ChartSpec } from "../../charts/chart-spec"
import { plotFrame } from "../../charts/plot-frame"
import { effectUiHtml, firstDifference, foldkitHtml } from "../../parity/render"
import { BucketTooltipBody } from "./BucketTooltip"
import { PlotFrame } from "./PlotFrame"

const spec = ChartSpec.CategoricalHistogram({
	bins: [
		{ name: "a", value: 3 },
		{ name: "b", value: 7 },
	],
	color: "#0a7",
	useLogY: false,
	showTooltip: true,
})

interface Case {
	readonly renderer?: ChartRenderer
	readonly className?: string
	readonly reportPlot?: boolean
	readonly host?: ChartHostName
	readonly legendPlacement?: "bottom" | "right"
	/** Which slots carry a span naming them. */
	readonly slots: ReadonlyArray<"legend" | "footer" | "overlay">
}

const cases: ReadonlyArray<Case> = [
	{ slots: [] },
	{ renderer: "svg", className: "h-full w-full", reportPlot: true, host: "bar", slots: [] },
	{ legendPlacement: "bottom", slots: ["legend"] },
	{ legendPlacement: "right", slots: ["legend", "footer"] },
	{ legendPlacement: "right", slots: [] },
	{ slots: ["overlay", "footer"] },
]

const options = ({ slots: _slots, ...rest }: Case) => rest

const tooltip: BucketTooltip = {
	_tag: "Bucket",
	heading: "14:00",
	highlighted: "api",
	rows: [
		{ label: "api", color: "#0a7", dashed: false, value: "12 ms" },
		{ label: "web", color: "#a70", dashed: true, value: "3 ms" },
	],
	total: "15 ms",
}

const tooltips: ReadonlyArray<BucketTooltip> = [
	tooltip,
	{ _tag: "Bucket", heading: "14:05", rows: tooltip.rows },
]

describe("plot frame parity", () => {
	it("each renderer, host, legend placement, overlay and footer, without a tooltip", async () => {
		for (const frame of cases) {
			const has = (slot: Case["slots"][number]) => frame.slots.includes(slot)
			const want = await foldkitHtml<Message>((h) =>
				plotFrame(h, {
					chartId: "c1",
					spec,
					ariaLabel: "Value distribution",
					...options(frame),
					legend: has("legend") ? h.span([], ["legend"]) : undefined,
					overlay: has("overlay") ? h.span([], ["overlay"]) : undefined,
					...(has("footer") ? { footer: h.span([], ["footer"]) } : undefined),
					tooltipBody: () => Option.none(),
				}),
			)
			const got = await effectUiHtml((h) =>
				PlotFrame(h, {
					chartId: "c1",
					spec,
					ariaLabel: "Value distribution",
					onMessage: (message) => message,
					...options(frame),
					legend: has("legend") ? h.span.children("legend") : undefined,
					overlay: has("overlay") ? h.span.children("overlay") : undefined,
					footer: has("footer") ? h.span.children("footer") : undefined,
					tooltipBody: Option.none(),
				}),
			)
			expect(firstDifference(want, got)).toBeNull()
		}
	})

	it("the bucket tooltip body in the holder, with and without its total and highlight", async () => {
		for (const body of tooltips) {
			const want = await foldkitHtml<Message>((h) =>
				plotFrame(h, {
					chartId: "c1",
					spec,
					ariaLabel: "Latency",
					tooltipBody: (portal) => Option.some(bucketTooltipBody(h, body, portal)),
				}),
			)
			const got = await effectUiHtml((h) =>
				PlotFrame(h, {
					chartId: "c1",
					spec,
					ariaLabel: "Latency",
					onMessage: (message) => message,
					tooltipBody: Option.some(BucketTooltipBody(h, body)),
				}),
			)
			expect(firstDifference(want, got)).toBeNull()
		}
	})
})
