import { canvases, isSameCanvases, waitForPaint, pixelSum } from "./test-canvas"
import { Mount, UiSchema } from "effect/ui"
import { BrowserHost, Html } from "effect/ui/html"
import { DateTime, Array as Arr, Effect, Fiber, Layer, Schema } from "effect"
import { afterEach, describe, expect, test, vi } from "vitest"
import { userEvent } from "vitest/browser"
import * as Chart from "../../charts/chart"
import type { LongRow } from "../../charts/infra-metric-series"
import { LINKED_CURSOR_STYLE } from "../../charts/linked-cursor"
import { styleText } from "../style-text"
import { HeatmapChart } from "./HeatmapChart"
import { HistogramChart } from "./HistogramChart"
import { InfraMetricChart, infraMetricSpec } from "./InfraMetricChart"
import { PieChart } from "./PieChart"
import { MountLinkedCursor } from "./LinkedCursor"

// The chart kit in Chromium on the real browser host: `MountChart` draws each chart into its
// canvas, a new spec redraws the same canvas, the plot follows its container's size, and the
// linked cursor paints every chart of a group from a pointer over one.

// The few layout utilities the frames need; the test page has no Tailwind.
const CSS = `
.flex { display: flex; } .flex-col { flex-direction: column; } .flex-1 { flex: 1 1 0%; }
.min-h-0 { min-height: 0; } .min-w-0 { min-width: 0; } .relative { position: relative; }
.absolute { position: absolute; } .h-full { height: 100%; } .w-full { width: 100%; }
.inset-y-0 { top: 0; bottom: 0; } .left-0 { left: 0; } .top-0 { top: 0; } .shrink-0 { flex-shrink: 0; }
[hidden] { display: none; } .pointer-events-none { pointer-events: none; }
.grid { display: grid; } .grid-cols-1 { grid-template-columns: repeat(1, minmax(0, 1fr)); }
.whitespace-nowrap { white-space: nowrap; }
.truncate { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ts-chart-tooltip__body { max-width: 320px; }
`

const START = Date.UTC(2026, 11, 1, 12)
const bucket = (index: number) => DateTime.formatIso(DateTime.makeUnsafe(START + index * 60_000))

/** Far wider than the tooltip card on one line. */
const LONG_NAME =
	"Example Marketplace Vendor Analytics Platform Annual Commitment (Pay As You Go, Enterprise)"

/** A CPU series over twelve minutes; `step` reshapes it. */
const cpuRows = (step: number, name: string): ReadonlyArray<LongRow> =>
	Arr.map(Arr.range(0, 11), (index) => ({
		bucket: bucket(index),
		attributeValue: name,
		value: step === 0 ? 0.1 + index / 20 : 0.9 - index / 20,
	}))

const histogramRows = (step: number) =>
	Arr.map(Arr.range(0, 7), (index) => ({
		name: `${index * 50}`,
		value: step === 0 ? index + 1 : 8 - index,
	}))

const heatmapRows = (step: number) =>
	Arr.flatMap(Arr.range(0, 5), (x) =>
		Arr.map(["fast", "slow"], (y) => ({ x: `c${x}`, y, value: step === 0 ? x + 1 : 6 - x })),
	)

const Kind = Schema.Literals([
	"timeseries",
	"histogram",
	"heatmap",
	"linked",
	"pie",
	"long-series",
	"long-slice",
])
type Kind = typeof Kind.Type

const HostMessage = UiSchema.TaggedEnum({
	GotChart: { chart: Schema.Literals(["a", "b"]), message: Chart.Message },
	ClickedNext: {},
	CompletedLinkedCursor: {},
})
type HostMessage = typeof HostMessage.Type

const host = (kind: Kind) =>
	Html.component({
		name: `ChartsHost-${kind}`,
		model: Schema.Struct({
			a: Chart.Model,
			b: Chart.Model,
			step: Schema.Number,
			isCursorReady: Schema.Boolean,
		}),
		message: HostMessage,
	}).make({
		init: () => ({ a: Chart.init(), b: Chart.init(), step: 0, isCursorReady: false }),
		update: {
			GotChart: ($, { chart, message }) =>
				chart === "a"
					? $.evolve({ a: Chart.update($.model.a, message) })
					: $.evolve({ b: Chart.update($.model.b, message) }),
			ClickedNext: ($) => $.evolve({ step: $.model.step + 1 }),
			CompletedLinkedCursor: ($) => $.evolve({ isCursorReady: true }),
		},
		view: (h, model) => {
			const onA = (message: Chart.Message): HostMessage => HostMessage.GotChart({ chart: "a", message })
			const onB = (message: Chart.Message): HostMessage => HostMessage.GotChart({ chart: "b", message })
			const spec = (gradientPrefix: string) =>
				infraMetricSpec({
					rows: cpuRows(model.step % 2, kind === "long-series" ? LONG_NAME : "user"),
					unit: "percent",
					theme: {},
					timeZone: "UTC",
					gradientPrefix,
				})
			const chart =
				kind === "timeseries" || kind === "long-series"
					? InfraMetricChart(h, {
							model: model.a,
							onMessage: onA,
							chartId: "cpu",
							spec: spec("cpu"),
							height: 200,
						})
					: kind === "histogram"
						? HistogramChart(h, {
								model: model.a,
								onMessage: onA,
								chartId: "hist",
								data: histogramRows(model.step % 2),
								theme: { "--chart-1": "#0a7" },
								className: "h-full w-full",
							})
						: kind === "heatmap"
							? HeatmapChart(h, {
									model: model.a,
									onMessage: onA,
									chartId: "heat",
									data: heatmapRows(model.step % 2),
									theme: {},
									className: "h-full w-full",
								})
							: kind === "pie" || kind === "long-slice"
								? PieChart(h, {
										model: model.a,
										onMessage: onA,
										chartId: "pie",
										data: [
											{
												name: kind === "long-slice" ? LONG_NAME : "api",
												value:
													model.step === 0 ? 75 : model.step === 1 ? null : "118",
											},
											{ name: "jobs", value: model.step === 1 ? 0 : 25 },
										],
										theme: {},
										donut: kind === "pie",
										legend: "right",
									})
								: null
			return h.div.attr("id", "frame").children(
				h.button
					.attrs({ id: "next", "data-cursor-ready": String(model.isCursorReady) })
					.on("click", HostMessage.ClickedNext())
					.children("Next"),
				kind === "linked"
					? h.div
							.attrs({ id: "group", style: styleText(LINKED_CURSOR_STYLE) })
							.onMount(
								MountLinkedCursor().pipe(
									Mount.map(() => HostMessage.CompletedLinkedCursor()),
								),
							)
							.children(
								InfraMetricChart(h, {
									model: model.a,
									onMessage: onA,
									chartId: "cpu-a",
									linkedChartId: "a",
									spec: spec("a"),
									height: 160,
								}),
								InfraMetricChart(h, {
									model: model.b,
									onMessage: onB,
									chartId: "cpu-b",
									linkedChartId: "b",
									spec: spec("b"),
									height: 160,
								}),
							)
					: h.div
							.attrs({ id: "box", style: styleText({ width: "380px", height: "240px" }) })
							.children(chart),
			)
		},
	})

const launched: Array<Fiber.Fiber<unknown, unknown>> = []

const start = (kind: Kind) => {
	const style = document.createElement("style")
	style.textContent = CSS
	document.head.append(style)
	const root = document.createElement("div")
	document.body.append(root)
	launched.push(Effect.runFork(Layer.launch(BrowserHost.mount(host(kind), {}, root, { head: false }))))
}

afterEach(async () => {
	await Effect.runPromise(Effect.forEach(launched.splice(0), Fiber.interrupt, { discard: true }))
	document.body.replaceChildren()
	document.head.querySelectorAll("style").forEach((style) => style.remove())
})

const box = () => document.getElementById("box")

describe("charts in the browser", () => {
	for (const kind of ["timeseries", "histogram", "heatmap"] as const) {
		test(`${kind}: draws, redraws the same canvas on new data, and follows its container's width`, async () => {
			start(kind)
			const before = await waitForPaint()
			const drawn = canvases()
			document.getElementById("next")?.click()
			await waitForPaint(before)
			// Updated in place: the library kept its canvases.
			expect(isSameCanvases(drawn)).toBe(true)
			const width = () => drawn[0]?.getBoundingClientRect().width ?? 0
			expect(width()).toBeGreaterThan(360)
			box()?.style.setProperty("width", "200px")
			await vi.waitFor(() => expect(width()).toBeLessThan(220))
			expect(isSameCanvases(drawn)).toBe(true)
			await vi.waitFor(() => expect(pixelSum()).toBeGreaterThan(0))
		})
	}

	test("a donut remeasures the legend and total across compact, empty and refreshed states", async () => {
		start("pie")
		const side = () => document.querySelector("[data-chart-legend-row]")
		const total = () => document.querySelector<HTMLElement>("[data-chart-overlay] .tabular-nums")
		const legend = () =>
			document.querySelector<HTMLElement>('div[aria-label="Share by category"]:has(> button)')
		const swatch = () => legend()?.querySelector<HTMLElement>('[style*="--series-color"]')
		await vi.waitFor(() => expect(total()?.textContent).toBe("100"))
		expect(side()).not.toBeNull()
		expect(legend()?.textContent).toContain("75%")
		expect(swatch()?.style.backgroundColor).toBe("var(--series-color)")
		expect(Number.parseFloat(total()?.style.fontSize ?? "")).toBeGreaterThan(0)
		box()?.style.setProperty("width", "215.5px")
		await vi.waitFor(() => expect(side()).toBeNull())
		expect(legend()?.textContent).toContain("api")
		expect(legend()?.textContent).not.toContain("%")
		document.getElementById("next")?.click()
		await vi.waitFor(() => expect(box()?.textContent).toContain("No data"))
		expect(total()).toBeNull()
		box()?.style.setProperty("width", "640px")
		document.getElementById("next")?.click()
		await vi.waitFor(() => expect(total()?.textContent).toBe("143"))
		expect(side()).not.toBeNull()
		expect(legend()?.parentElement?.style.width).toBe("240px")
		expect(total()?.style.letterSpacing).toBe("var(--tracking-figure)")
	})

	test("hovering a bar shows the view's tooltip body in the library's tooltip shell", async () => {
		start("histogram")
		await waitForPaint()
		const surface = document.querySelector<HTMLElement>(".ts-chart-surface")
		const plot = document.querySelector<HTMLElement>("[data-chart-plot]")
		await vi.waitFor(() => expect(plot?.getBoundingClientRect().width ?? 0).toBeGreaterThan(0))
		const bounds = plot?.getBoundingClientRect()
		if (surface === null || bounds === undefined) throw new Error("no plot")
		// A real pointer over the last bar's foot.
		const surfaceBounds = surface.getBoundingClientRect()
		await userEvent.hover(surface, {
			position: {
				x: bounds.left - surfaceBounds.left + bounds.width * 0.93,
				y: bounds.bottom - surfaceBounds.top - 3,
			},
		})
		const shell = () => surface.querySelector(".ts-chart-tooltip__body")
		await vi.waitFor(() => expect(shell()?.textContent).toContain("Count"), { timeout: 5000 })
		// The holder keeps the body the view draws; the shell shows a copy of it.
		const holder = document.querySelector("[data-chart-tooltip-holder]")
		expect(holder?.textContent).toBe(shell()?.textContent)
		expect(shell()?.textContent).toContain("350")
	})

	for (const kind of ["long-series", "long-slice"] as const) {
		test(`${kind}: a long name stays inside the tooltip card`, async () => {
			start(kind)
			await waitForPaint()
			const surface = document.querySelector<HTMLElement>(".ts-chart-surface")
			if (surface === null) throw new Error("no chart")
			// Just right of the middle: on the line's plot, and in the pie's larger slice.
			const { width, height } = surface.getBoundingClientRect()
			await userEvent.hover(surface, { position: { x: width / 2 + 20, y: height / 2 } })
			const card = () => surface.querySelector(".ts-chart-tooltip__body")
			await vi.waitFor(() => expect(card()?.textContent).toContain(LONG_NAME), { timeout: 5000 })
			expect(card()?.scrollWidth).toBeLessThanOrEqual(320)
		})
	}

	test("the linked cursor: a pointer over one chart moves the cursor on its sibling", async () => {
		start("linked")
		await vi.waitFor(() => expect(document.querySelectorAll(".ts-chart-surface").length).toBe(2))
		// The one pointer move below is lost unless the group already listens.
		await vi.waitFor(() => expect(document.getElementById("next")?.dataset.cursorReady).toBe("true"))
		const plots = Arr.fromIterable(document.querySelectorAll<HTMLElement>("[data-chart-plot]"))
		await vi.waitFor(() => expect(plots[0]?.getBoundingClientRect().width ?? 0).toBeGreaterThan(0))
		const first = plots[0]
		const bounds = first?.getBoundingClientRect()
		if (first === undefined || bounds === undefined) throw new Error("no plot")
		first.dispatchEvent(
			new PointerEvent("pointermove", {
				bubbles: true,
				clientX: bounds.left + bounds.width * 0.25,
				clientY: bounds.top + bounds.height / 2,
			}),
		)
		const sibling = document.querySelector<HTMLElement>('[data-linked-cursor-overlay="b"]')
		await vi.waitFor(() => expect(sibling?.style.getPropertyValue("--linked-cursor-visible")).toBe("1"))
		expect(Number(sibling?.style.getPropertyValue("--linked-cursor-ratio"))).toBeCloseTo(0.25, 2)
		// The sibling's overlay sits on its own plot.
		const siblingPlot = plots[1]?.getBoundingClientRect()
		expect(sibling?.getBoundingClientRect().width).toBeCloseTo(siblingPlot?.width ?? 0, 0)
		// The hovered chart draws its own cursor, so its overlay line hides.
		const source = document.querySelector('[data-linked-cursor-chart="a"]')
		expect(source?.hasAttribute("data-linked-cursor-source")).toBe(true)
		first.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: -10, clientY: -10 }))
		document
			.getElementById("group")
			?.dispatchEvent(new PointerEvent("pointerleave", { clientX: -10, clientY: -10 }))
		await vi.waitFor(() => expect(sibling?.style.getPropertyValue("--linked-cursor-visible")).toBe("0"))
	})
})
