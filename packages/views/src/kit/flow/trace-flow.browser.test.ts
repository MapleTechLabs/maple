import { UiSchema } from "effect/ui"
import { BrowserHost, Html } from "effect/ui/html"
import { Array as Arr, Effect, Fiber, Layer, Schema } from "effect"
import { afterEach, describe, expect, test, vi } from "vitest"
import { RICH_TRACE, spanIdOf } from "../../fixtures/trace-fixture"
import { TraceFlow } from "./TraceFlow"

// The trace flow in Chromium on the real browser host: the canvas mount measures the cards and
// sizes the pane, the camera fits, edges draw between measured handles, hovering an edge shows
// its label, and a card click goes up to the page, whose selection comes back as a prop.

const CSS = `
#frame { height: 600px; width: 1000px; display: flex; flex-direction: column; }
.flex { display: flex; } .flex-col { flex-direction: column; } .flex-1 { flex: 1 1 0%; }
.min-h-0 { min-height: 0; } .h-full { height: 100%; } .overflow-hidden { overflow: hidden; }
.w-\\[280px\\] { width: 280px; } .relative { position: relative; }
`

const HostMessage = UiSchema.TaggedEnum({ SelectedSpan: { spanId: Schema.String } })

const Host = Html.component({
	name: "TraceFlowHost",
	model: Schema.Struct({ selected: Schema.NullOr(Schema.String) }),
	message: HostMessage,
}).make({
	init: () => ({ selected: null }),
	update: { SelectedSpan: ($, { spanId }) => $.evolve({ selected: spanId }) },
	view: (h, model) =>
		h.div.attr("id", "frame").children(
			h.p.attr("id", "selected").children(model.selected ?? ""),
			TraceFlow(h, {
				props: {
					rootSpans: RICH_TRACE.rootSpans,
					totalDurationMs: RICH_TRACE.totalDurationMs,
					services: [...new Set(Arr.map(RICH_TRACE.spans, (span) => span.serviceName))],
					selectedSpanId: model.selected,
				},
				onEmit: { SelectedSpan: ({ spanId }) => HostMessage.SelectedSpan({ spanId }) },
			}),
		),
})

const launched: Array<Fiber.Fiber<unknown, unknown>> = []

afterEach(async () => {
	await Effect.runPromise(Effect.forEach(launched.splice(0), Fiber.interrupt, { discard: true }))
	document.body.replaceChildren()
	document.head.querySelectorAll("style").forEach((style) => style.remove())
})

const start = () => {
	const style = document.createElement("style")
	style.textContent = CSS
	document.head.append(style)
	const root = document.createElement("div")
	document.body.append(root)
	launched.push(Effect.runFork(Layer.launch(BrowserHost.mount(Host, {}, root, { head: false }))))
}

const card = (id: string) => document.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`)
const camera = () => document.querySelector<HTMLElement>(".xyflow__viewport")?.style.transform ?? ""

describe("trace flow in the browser", () => {
	test("measures, fits, draws edges and widens a hovered edge with its label", async () => {
		start()
		await vi.waitFor(() => expect(card(spanIdOf("root"))?.style.visibility).toBe("visible"))
		await vi.waitFor(() => expect(camera()).not.toBe("translate(0px, 0px) scale(1)"))
		await vi.waitFor(() =>
			expect(document.querySelectorAll(".react-flow__edge").length).toBeGreaterThan(0),
		)
		const edge = document.querySelector<SVGGElement>(".react-flow__edge")
		const stroke = () => Number(edge?.querySelector("path")?.getAttribute("stroke-width"))
		const before = stroke()
		edge?.querySelector('path[stroke-width="16"]')?.dispatchEvent(new PointerEvent("pointerenter"))
		await vi.waitFor(() => expect(stroke()).toBeCloseTo(before + 0.5))
		await vi.waitFor(() => expect(edge?.querySelector("foreignObject")).not.toBeNull())
		edge?.querySelector('path[stroke-width="16"]')?.dispatchEvent(new PointerEvent("pointerleave"))
		await vi.waitFor(() => expect(stroke()).toBeCloseTo(before))
	})

	test("a card click selects its span, which rings the card", async () => {
		start()
		// The fit frames the root at a readable zoom, so only some cards are drawn: pick one.
		await vi.waitFor(() =>
			expect(document.querySelectorAll('.react-flow__node[style*="visible"]').length).toBeGreaterThan(
				1,
			),
		)
		const target = Arr.findFirst(
			Array.from(document.querySelectorAll<HTMLElement>('.react-flow__node[style*="visible"]')),
			(node) => node.dataset.id !== spanIdOf("root"),
		)
		const id = target._tag === "Some" ? (target.value.dataset.id ?? "") : ""
		expect(id).not.toBe("")
		card(id)?.click()
		await vi.waitFor(() => expect(document.getElementById("selected")?.textContent).toBe(id))
		await vi.waitFor(() => expect(card(id)?.querySelector(".ring-2")).not.toBeNull())
	})

	test("Enter or Space on a focused card selects its span; other keys do not", async () => {
		start()
		const drawn = () =>
			Array.from(document.querySelectorAll<HTMLElement>('.react-flow__node[style*="visible"]'))
		await vi.waitFor(() => expect(drawn().length).toBeGreaterThan(1))
		const press = (node: HTMLElement | undefined, key: string) =>
			node?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }))
		const [first, second] = drawn()
		const selected = () => document.getElementById("selected")?.textContent
		press(first, "a")
		await new Promise((resolve) => setTimeout(resolve, 100))
		expect(selected()).toBe("")
		press(first, "Enter")
		await vi.waitFor(() => expect(selected()).toBe(first?.dataset.id))
		press(second, " ")
		await vi.waitFor(() => expect(selected()).toBe(second?.dataset.id))
	})
})
