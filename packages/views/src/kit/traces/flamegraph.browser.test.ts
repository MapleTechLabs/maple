// @effect-diagnostics experimentalApiUsage:off
import { UiSchema } from "effect/ui"
import { BrowserHost, Html } from "effect/ui/html"
import { DateTime, Array as Arr, Effect, Fiber, Layer, Option, Schema } from "effect"
import { afterEach, describe, expect, test, vi } from "vitest"
import { FIXTURE_START, spanIdOf, spanNode, traceOf } from "../../fixtures/trace-fixture"
import { Flamegraph } from "./Flamegraph"

// The flamegraph in Chromium under a page that owns the selection: a click rings the bar through
// `SelectedSpan`, Shift+click zooms with the crumb and minimap, Reset leaves, a hover shows the span.

const at = (offsetMs: number) =>
	DateTime.formatIso(
		DateTime.makeUnsafe(
			(Option.getOrUndefined(DateTime.make(FIXTURE_START))?.epochMilliseconds ?? Number.NaN) + offsetMs,
		),
	)
const trace = traceOf(
	[
		spanNode(
			"root",
			0,
			[
				spanNode("a", 1, [], { startTime: at(0), durationMs: 40 }),
				spanNode("b", 1, [], { startTime: at(30), durationMs: 40 }),
			],
			{ startTime: at(0), durationMs: 100 },
		),
	],
	100,
)

const HostMessage = UiSchema.TaggedEnum({ Selected: { spanId: Schema.String } })

const Host = Html.component({
	name: "FlamegraphHost",
	model: Schema.Struct({ selected: Schema.NullOr(Schema.String) }),
	message: HostMessage,
}).make({
	init: () => ({ selected: null }),
	update: { Selected: ($, { spanId }) => $.evolve({ selected: spanId }) },
	view: (h, model) =>
		Flamegraph(h, {
			props: {
				id: "browser-flame",
				rootSpans: trace.rootSpans,
				totalDurationMs: trace.totalDurationMs,
				traceStartTime: FIXTURE_START,
				services: ["storefront"],
				selectedSpanId: model.selected,
			},
			onEmit: (event) => HostMessage.Selected({ spanId: event.spanId }),
		}),
})

const launched: Array<Fiber.Fiber<unknown, unknown>> = []

afterEach(async () => {
	await Effect.runPromise(Effect.forEach(launched.splice(0), Fiber.interrupt, { discard: true }))
	document.body.replaceChildren()
})

const start = async () => {
	const root = document.createElement("div")
	root.style.width = "800px"
	document.body.append(root)
	launched.push(Effect.runFork(Layer.launch(BrowserHost.mount(Host, {}, root, { head: false }))))
	await vi.waitFor(() => expect(bar("a")).not.toBeNull())
}

const bar = (id: string) => document.querySelector<HTMLElement>(`[data-flame-bar="${spanIdOf(id)}"]`)
const reset = () =>
	Option.getOrUndefined(
		Arr.findFirst([...document.querySelectorAll("button")], (button) => button.textContent === "Reset"),
	)

describe("flamegraph in the browser", () => {
	test("a click selects the span for the page, which rings its bar", async () => {
		await start()
		bar("b")?.click()
		await vi.waitFor(() => expect(bar("b")?.className).toContain("ring-primary"))
		expect(bar("a")?.className).not.toContain("ring-primary")
	})

	test("Shift+click zooms in with the crumb and the minimap; Reset leaves it", async () => {
		await start()
		bar("a")?.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }))
		await vi.waitFor(() => expect(document.body.textContent).toContain("Minimap"))
		expect(document.body.textContent).toContain("(40.0ms)")
		expect(bar("b")).toBeNull()
		reset()?.click()
		await vi.waitFor(() => expect(document.body.textContent).not.toContain("Minimap"))
		expect(reset()).toBeUndefined()
	})

	test("hovering a bar shows its span's tooltip", async () => {
		await start()
		bar("b")?.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }))
		await vi.waitFor(() =>
			expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(
				"Start offset",
			),
		)
		expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain("+30.0ms")
	})

	test("the tooltip follows the pointer to another bar and closes when it leaves the bars", async () => {
		await start()
		bar("b")?.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }))
		await vi.waitFor(() =>
			expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain("+30.0ms"),
		)
		// A real move: out of b onto a, then over a; the tooltip stays open and moves at once.
		bar("b")?.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, relatedTarget: bar("a") }))
		bar("a")?.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, relatedTarget: bar("b") }))
		await vi.waitFor(() =>
			expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain("span a"),
		)
		bar("a")?.dispatchEvent(
			new PointerEvent("pointerout", { bubbles: true, relatedTarget: document.body }),
		)
		await vi.waitFor(() => expect(document.querySelector('[data-slot="tooltip-popup"]')).toBeNull())
	})

	test("keyboard focus on a bar opens its tooltip; leaving the bars closes it", async () => {
		await start()
		bar("b")?.focus({ focusVisible: true })
		await vi.waitFor(() =>
			expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain("+30.0ms"),
		)
		bar("b")?.blur()
		await vi.waitFor(() => expect(document.querySelector('[data-slot="tooltip-popup"]')).toBeNull())
	})
})
