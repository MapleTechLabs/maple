// @effect-diagnostics experimentalApiUsage:off
import { BrowserHost, Html } from "effect/ui/html"
import { Array as Arr, Effect, Fiber, Layer, Schema, String as Str } from "effect"
import { afterEach, describe, expect, test, vi } from "vitest"
import { spanIdOf, spanNode, traceOf } from "../../fixtures/trace-fixture"
import { Timeline } from "./Timeline"

// The timeline in Chromium on the real browser host: the body is measured, its rows follow real
// scrolling, the keyboard works only while the timeline itself has focus, and a focused row far
// down is scrolled into view.

const COUNT = 300
const nameOf = (i: number) => `s${Str.padStart(4, "0")(String(i))}`
const TRACE = traceOf([
	spanNode(
		"root",
		0,
		Arr.map(Arr.range(0, COUNT - 2), (i) => spanNode(nameOf(i), 1)),
	),
])

const CSS = `
#frame { height: 500px; width: 900px; display: flex; flex-direction: column; }
.flex { display: flex; } .flex-col { flex-direction: column; } .flex-1 { flex: 1 1 0%; }
.min-h-0 { min-height: 0; } .h-full { height: 100%; } .overflow-auto { overflow: auto; }
.relative { position: relative; } .absolute { position: absolute; } .hidden { display: none; }
`

const Host = Html.component({
	name: "TimelineHost",
	model: Schema.Struct({}),
	message: Schema.Never,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) =>
		h.div.attr("id", "frame").children(
			Timeline(h, {
				props: {
					trace: TRACE,
					traceStartTime: TRACE.traceStartTime ?? "",
					selectedSpanId: null,
					colorBy: "preset:service",
					spanEvents: null,
					idPrefix: "t",
				},
			}),
		),
})

const launched: Array<Fiber.Fiber<unknown, unknown>> = []

const start = () => {
	const style = document.createElement("style")
	style.textContent = CSS
	document.head.append(style)
	const root = document.createElement("div")
	document.body.append(root)
	launched.push(Effect.runFork(Layer.launch(BrowserHost.mount(Host, {}, root, { head: false }))))
}

afterEach(async () => {
	await Effect.runPromise(Effect.forEach(launched.splice(0), Fiber.interrupt, { discard: true }))
	document.body.replaceChildren()
	document.head.querySelectorAll("style").forEach((style) => style.remove())
})

const rows = () => Arr.fromIterable(document.querySelectorAll<HTMLElement>("[data-row-id]"))
const rowIds = () => Arr.map(rows(), (row) => row.dataset.rowId ?? "")
const body = () => document.querySelector<HTMLElement>(".select-none.overflow-auto")
const timeline = () => document.querySelector<HTMLElement>("[tabindex='0'].outline-none")
const press = (target: HTMLElement, key: string) =>
	target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }))

describe("trace timeline in the browser", () => {
	test("measures its body, draws the rows in view and follows real scrolling", async () => {
		start()
		await vi.waitFor(() => expect(rows().length).toBeGreaterThan(0))
		expect(rowIds()).toContain(spanIdOf("root"))
		expect(rows().length).toBeLessThan(80)
		const scroller = body()
		if (scroller === null) throw new Error("no body")
		scroller.scrollTop = scroller.scrollHeight / 2
		scroller.dispatchEvent(new Event("scroll"))
		await vi.waitFor(() => expect(rowIds()).not.toContain(spanIdOf("root")))
		expect(rowIds()).toContain(spanIdOf(nameOf(150)))
	})

	test("keys move the focus only while the timeline itself has focus, and keep the row in view", async () => {
		start()
		await vi.waitFor(() => expect(rows().length).toBeGreaterThan(0))
		const element = timeline()
		const input = document.querySelector<HTMLInputElement>('input[placeholder="Search spans…"]')
		if (element === null || input === null) throw new Error("no timeline")
		// A key in the search box is the box's, not the timeline's.
		press(input, "ArrowDown")
		await new Promise((resolve) => requestAnimationFrame(resolve))
		expect(document.querySelector(".ring-primary\\/60")).toBeNull()
		element.focus()
		Arr.forEach(Arr.range(0, 99), () => press(element, "ArrowDown"))
		const focusedRow = () => document.querySelector<HTMLElement>(".ring-primary\\/60")
		await vi.waitFor(() => expect(focusedRow()?.dataset.rowId).toBe(spanIdOf(nameOf(98))))
		// The scroll runs as a command after the focus ring renders, so wait for it to land.
		await vi.waitFor(() => {
			const scroller = body()
			const row = focusedRow()
			if (scroller === null || row === null) throw new Error("no row")
			const top = Number(/translateY\((\d+)px\)/.exec(row.style.transform)?.[1] ?? 0)
			expect(top).toBeGreaterThanOrEqual(scroller.scrollTop)
			expect(top + row.offsetHeight).toBeLessThanOrEqual(scroller.scrollTop + scroller.clientHeight)
		})
	})
})
