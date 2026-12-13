// @effect-diagnostics experimentalApiUsage:off
import { UiSchema } from "effect/ui"
import { BrowserHost, Html } from "effect/ui/html"
import { DateTime, Array as Arr, Effect, Fiber, Layer, Schema } from "effect"
import { afterEach, describe, expect, test, vi } from "vitest"
import * as Chart from "../../charts/chart"
import { styleText } from "../style-text"
import { AreaChart } from "./AreaChart"
import { BarChart } from "./BarChart"

// The area and bar charts in Chromium on the real browser host: each draws into its canvas, a new
// definition (new rows, a series hidden from the legend) redraws the same canvas, not a new one.

// The few layout utilities the frames need; the test page has no Tailwind.
const CSS = `
.flex { display: flex; } .flex-col { flex-direction: column; } .flex-1 { flex: 1 1 0%; }
.min-h-0 { min-height: 0; } .min-w-0 { min-width: 0; } .relative { position: relative; }
.absolute { position: absolute; } .h-full { height: 100%; } .w-full { width: 100%; }
.top-0 { top: 0; } .left-0 { left: 0; } .shrink-0 { flex-shrink: 0; }
[hidden] { display: none; } .pointer-events-none { pointer-events: none; }
`

const START = Date.UTC(2026, 11, 1, 12)
const NOW = START + 3_600_000

/** Two services over twelve minutes; `step` reshapes them. */
const rows = (step: number) =>
	Arr.map(Arr.range(0, 11), (index) => ({
		bucket: DateTime.formatIso(DateTime.makeUnsafe(START + index * 60_000)),
		api: step === 0 ? 10 + index : 22 - index,
		web: 4 + (index % 3),
	}))

const Kind = Schema.Literals(["area", "bar"])
type Kind = typeof Kind.Type

const HostMessage = UiSchema.TaggedEnum({ GotChart: { message: Chart.Message }, ClickedNext: {} })
type HostMessage = typeof HostMessage.Type

const host = (kind: Kind) =>
	Html.component({
		name: `QueryChartHost-${kind}`,
		model: Schema.Struct({ chart: Chart.Model, step: Schema.Number }),
		message: HostMessage,
	}).make({
		init: () => ({ chart: Chart.init(), step: 0 }),
		update: {
			GotChart: ($, { message }) => $.evolve({ chart: Chart.update($.model.chart, message) }),
			ClickedNext: ($) => $.evolve({ step: $.model.step + 1 }),
		},
		view: (h, model) => {
			const onMessage = (message: Chart.Message): HostMessage => HostMessage.GotChart({ message })
			const inputs = {
				model: model.chart,
				onMessage,
				chartId: kind,
				data: rows(model.step % 2),
				theme: { "--chart-1": "#0a7", "--chart-2": "#a70" },
				nowMs: NOW,
				timeZone: "UTC",
				legend: "visible",
			} as const
			return h.div
				.attr("id", "frame")
				.children(
					h.button.attr("id", "next").on("click", HostMessage.ClickedNext()).children("Next"),
					h.div
						.attrs({ id: "box", style: styleText({ width: "380px", height: "240px" }) })
						.children(kind === "area" ? AreaChart(h, inputs) : BarChart(h, inputs)),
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

const canvases = () =>
	Arr.fromIterable(document.querySelectorAll<HTMLCanvasElement>(".ts-chart-surface canvas"))

/** One canvas's pixels as one number, 0 for a blank canvas. */
const canvasSum = (canvas: HTMLCanvasElement): number => {
	const context = canvas.getContext("2d")
	if (context === null || canvas.width === 0 || canvas.height === 0) return 0
	const { data } = context.getImageData(0, 0, canvas.width, canvas.height)
	return Arr.reduce(Arr.fromIterable(data), 0, (sum, value, index) => sum + value * ((index % 997) + 1))
}

const pixelSum = (): number => Arr.reduce(canvases(), 0, (sum, canvas) => sum + canvasSum(canvas))

/** The same canvas elements, not equal copies: the chart was updated, not remounted. */
const isSameCanvases = (drawn: ReadonlyArray<HTMLCanvasElement>) => {
	const now = canvases()
	return now.length === drawn.length && Arr.every(now, (canvas, index) => canvas === drawn[index])
}

const legendEntry = (name: string) =>
	Arr.findFirst(
		Arr.fromIterable(document.querySelectorAll<HTMLButtonElement>("button[title]")),
		(button) => button.title === name,
	)

describe("query-builder charts in the browser", () => {
	for (const kind of ["area", "bar"] as const) {
		test(`${kind}: draws, redraws the same canvas on new rows and on a series hidden from the legend`, async () => {
			start(kind)
			await vi.waitFor(() => expect(pixelSum()).toBeGreaterThan(0), { timeout: 5000 })
			const drawn = canvases()
			const first = pixelSum()
			document.getElementById("next")?.click()
			await vi.waitFor(() => expect(pixelSum()).not.toBe(first), { timeout: 5000 })
			expect(isSameCanvases(drawn)).toBe(true)
			const both = pixelSum()
			const web = legendEntry("web")
			expect(web._tag).toBe("Some")
			if (web._tag === "Some") web.value.click()
			await vi.waitFor(() => expect(pixelSum()).not.toBe(both), { timeout: 5000 })
			expect(isSameCanvases(drawn)).toBe(true)
			expect(pixelSum()).toBeGreaterThan(0)
		})
	}
})
