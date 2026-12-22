import { UiSchema } from "effect/ui"
import { BrowserHost, Html } from "effect/ui/html"
import { Array as Arr, DateTime, Effect, Fiber, Layer, Schema, String as Str } from "effect"
import { afterEach, describe, expect, test, vi } from "vitest"
import { spanIdOf, spanNode, traceOf } from "../../fixtures/trace-fixture"
import { SIDEBAR_WIDTH_STORAGE_KEY } from "../../traces/trace-timeline-types"
import type { TraceData } from "../../traces/trace-data"
import { AppTooltip } from "../AppTooltip"
import { Timeline, TimelineEvents } from "./Timeline"

// The timeline in Chromium on the real browser host: virtualized scrolling, keyboard focus/Alt+Arrow
// subtree folding, minimap drag-select / jump / edge-resize / double-click fit, timeline drag-zoom,
// Shift/middle-drag pan, Cmd/Ctrl+wheel zoom at cursor, sidebar divider drag-resize + persistence,
// toolbar hover tooltips, and external span selection expanding collapsed ancestors.

const COUNT = 300
const nameOf = (i: number) => `s${Str.padStart(4, "0")(String(i))}`
const at = (offsetMs: number) => DateTime.formatIso(DateTime.makeUnsafe(1_790_855_012_411 + offsetMs))

const TRACE = traceOf([
	spanNode(
		"root",
		0,
		Arr.map(Arr.range(0, COUNT - 2), (i) => spanNode(nameOf(i), 1)),
	),
])

// Nested trace with clock skew on one child, for subtree collapse, selection reveal, and skew tooltip tests.
const NESTED_TRACE = traceOf(
	[
		spanNode(
			"root",
			0,
			[
				spanNode(
					"mid",
					1,
					[
						spanNode("leaf", 2, [], {
							spanName: "SELECT leaf",
							startTime: at(25),
							durationMs: 40,
						}),
					],
					{ spanName: "GET /mid", startTime: at(10), durationMs: 80 },
				),
				spanNode("skewed", 1, [], {
					spanName: "skewed child",
					startTime: at(-40),
					durationMs: 15,
					clockSkewMs: 40,
				}),
			],
			{ spanName: "GET /root", startTime: at(0), durationMs: 100 },
		),
	],
	100,
)

const CSS = `
#frame { height: 500px; width: 900px; display: flex; flex-direction: column; }
.flex { display: flex; } .flex-col { flex-direction: column; } .flex-1 { flex: 1 1 0%; }
.min-h-0 { min-height: 0; } .min-w-0 { min-width: 0; } .h-full { height: 100%; } .w-full { width: 100%; }
.overflow-auto { overflow: auto; } .overflow-hidden { overflow: hidden; }
.relative { position: relative; } .absolute { position: absolute; } .hidden { display: none; }
.inset-y-0 { top: 0; bottom: 0; } .left-0 { left: 0; } .right-0 { right: 0; }
.shrink-0 { flex-shrink: 0; }
`

const HostMessage = UiSchema.TaggedEnum({
	SelectedSpan: { spanId: Schema.String },
	SetExternalSelection: { spanId: Schema.NullOr(Schema.String) },
})

const hostOf = (trace: TraceData, withTooltip = false) =>
	Html.component({
		name: "TimelineHost",
		model: Schema.Struct({ selectedSpanId: Schema.NullOr(Schema.String) }),
		message: HostMessage,
	}).make({
		init: () => ({ selectedSpanId: null }),
		update: {
			SelectedSpan: ($, { spanId }) => $.evolve({ selectedSpanId: spanId }),
			SetExternalSelection: ($, { spanId }) => $.evolve({ selectedSpanId: spanId }),
		},
		view: (h, model) =>
			h.div.attr("id", "frame").children(
				h.p.attr("id", "selected-span").children(model.selectedSpanId ?? ""),
				h.button
					.attrs({ id: "select-leaf-ext", type: "button" })
					.on("click", HostMessage.SetExternalSelection({ spanId: spanIdOf("leaf") }))
					.children("Select leaf"),
				Timeline(h, {
					props: {
						trace,
						traceStartTime: trace.traceStartTime ?? "",
						selectedSpanId: model.selectedSpanId,
						colorBy: "preset:service",
						spanEvents: null,
						idPrefix: "t",
					},
					onEmit: (event) =>
						TimelineEvents.match(event, {
							SelectedSpan: ({ spanId }) => HostMessage.SelectedSpan({ spanId }),
							ChangedColorBy: () => undefined,
						}),
				}),
				withTooltip && AppTooltip(h, {}),
			),
	})

const launched: Array<Fiber.Fiber<unknown, unknown>> = []

const start = (trace: TraceData = TRACE, withTooltip = false) => {
	const style = document.createElement("style")
	style.textContent = CSS
	document.head.append(style)
	const root = document.createElement("div")
	document.body.append(root)
	launched.push(
		Effect.runFork(
			Layer.launch(BrowserHost.mount(hostOf(trace, withTooltip), {}, root, { head: false })),
		),
	)
}

afterEach(async () => {
	await Effect.runPromise(Effect.forEach(launched.splice(0), Fiber.interrupt, { discard: true }))
	document.body.replaceChildren()
	document.head.querySelectorAll("style").forEach((style) => style.remove())
	window.localStorage.removeItem(SIDEBAR_WIDTH_STORAGE_KEY)
})

const rows = () => Arr.fromIterable(document.querySelectorAll<HTMLElement>("[data-row-id]"))
const rowIds = () => Arr.map(rows(), (row) => row.dataset.rowId ?? "")
const bodyScroller = () => document.querySelector<HTMLElement>("[data-timeline-scroller]")
const bodyWrapper = () => document.querySelector<HTMLElement>("[data-timeline-body]")
const minimapEl = () => document.querySelector<HTMLElement>("[data-timeline-minimap]")
const dividerEl = () => document.querySelector<HTMLElement>("[data-timeline-divider]")
const timeline = () => document.querySelector<HTMLElement>('[role="tree"]')

const press = (target: HTMLElement, key: string, options: Partial<KeyboardEventInit> = {}) =>
	target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options }))

const viewportOf = () => {
	const el = bodyWrapper()
	if (el === null) throw new Error("no timeline body")
	return { startMs: Number(el.dataset.vpStart), endMs: Number(el.dataset.vpEnd) }
}

const pointer = (type: string, clientX: number, clientY: number, extra: Partial<PointerEventInit> = {}) =>
	new PointerEvent(type, {
		bubbles: true,
		cancelable: true,
		button: 0,
		pointerId: 1,
		pointerType: "mouse",
		clientX,
		clientY,
		...extra,
	})

describe("trace timeline in the browser", () => {
	test("measures its body, draws the rows in view and follows real scrolling", async () => {
		start()
		await vi.waitFor(() => expect(rows().length).toBeGreaterThan(0))
		expect(rowIds()).toContain(spanIdOf("root"))
		expect(rows().length).toBeLessThan(80)
		const scroller = bodyScroller()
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
		press(input, "ArrowDown")
		await new Promise((resolve) => requestAnimationFrame(resolve))
		expect(document.querySelector(".ring-primary\\/60")).toBeNull()
		element.focus()
		Arr.forEach(Arr.range(0, 99), () => press(element, "ArrowDown"))
		const focusedRow = () => document.querySelector<HTMLElement>(".ring-primary\\/60")
		await vi.waitFor(() => expect(focusedRow()?.dataset.rowId).toBe(spanIdOf(nameOf(98))))
		await vi.waitFor(() => {
			const scroller = bodyScroller()
			const row = focusedRow()
			if (scroller === null || row === null) throw new Error("no row")
			const top = Number(/translateY\((\d+)px\)/.exec(row.style.transform)?.[1] ?? 0)
			expect(top).toBeGreaterThanOrEqual(scroller.scrollTop)
			expect(top + row.offsetHeight).toBeLessThanOrEqual(scroller.scrollTop + scroller.clientHeight)
		})
	})

	test("keys still work after a click outside the row list", async () => {
		start()
		await vi.waitFor(() => expect(rows().length).toBeGreaterThan(0))
		const root = bodyWrapper()?.parentElement?.closest<HTMLElement>('[tabindex="-1"]')
		if (root === null || root === undefined) throw new Error("no focusable root")
		root.focus()
		press(root, "ArrowDown")
		await vi.waitFor(() =>
			expect(document.querySelector<HTMLElement>(".ring-primary\\/60")?.dataset.rowId).toBe(
				spanIdOf("root"),
			),
		)
	})

	test("names the focused row to assistive tech and keeps it mounted when scrolled away", async () => {
		start()
		await vi.waitFor(() => expect(rows().length).toBeGreaterThan(0))
		const list = timeline()
		if (list === null) throw new Error("no timeline")
		const active = () => document.getElementById(list.getAttribute("aria-activedescendant") ?? "")
		expect(active()).toBeNull()
		list.focus()
		press(list, "ArrowDown")
		await vi.waitFor(() => expect(active()?.dataset.rowId).toBe(spanIdOf("root")))
		expect(active()?.getAttribute("role")).toBe("treeitem")
		list.scrollTop = list.scrollHeight / 2
		list.dispatchEvent(new Event("scroll"))
		await vi.waitFor(() => expect(rowIds()).toContain(spanIdOf(nameOf(150))))
		expect(active()?.dataset.rowId).toBe(spanIdOf("root"))
		expect(rowIds()).not.toContain(spanIdOf(nameOf(50)))
	})

	test("minimap supports drag-to-select, edge-resize, click-to-jump, hover guide and double-click fit", async () => {
		start(NESTED_TRACE)
		await vi.waitFor(() => expect(rows().length).toBe(4))
		const minimap = minimapEl()
		if (minimap === null) throw new Error("no minimap")
		const rect = minimap.getBoundingClientRect()
		expect(rect.width).toBeGreaterThan(100)
		const full = viewportOf()
		const fullSpan = full.endMs - full.startMs

		// Hovering shows the guide line with a time offset readout.
		minimap.dispatchEvent(pointer("pointermove", rect.left + rect.width * 0.5, rect.top + 10))
		const guide = minimap.querySelector<HTMLElement>("[data-minimap-guide]")
		expect(guide?.style.display).toBe("block")
		expect(guide?.textContent).toContain("+")

		// Dragging 20% -> 60% reframes (zooms) the viewport to roughly 40% of the domain.
		minimap.dispatchEvent(pointer("pointerdown", rect.left + rect.width * 0.2, rect.top + 10))
		window.dispatchEvent(pointer("pointermove", rect.left + rect.width * 0.6, rect.top + 10))
		window.dispatchEvent(pointer("pointerup", rect.left + rect.width * 0.6, rect.top + 10))
		await vi.waitFor(() => expect(viewportOf().endMs - viewportOf().startMs).toBeLessThan(fullSpan * 0.5))
		const zoomed = viewportOf()
		const zoomedWidth = zoomed.endMs - zoomed.startMs

		// Dragging the right edge (at 60%) to 80% widens the viewport from the right only.
		minimap.dispatchEvent(pointer("pointerdown", rect.left + rect.width * 0.6, rect.top + 10))
		window.dispatchEvent(pointer("pointermove", rect.left + rect.width * 0.8, rect.top + 10))
		window.dispatchEvent(pointer("pointerup", rect.left + rect.width * 0.8, rect.top + 10))
		await vi.waitFor(() => expect(viewportOf().endMs).toBeGreaterThan(zoomed.endMs + fullSpan * 0.1))
		expect(viewportOf().startMs).toBeCloseTo(zoomed.startMs, 1)

		// Click outside the zoomed viewport (at 5%) jumps the viewport start toward the left edge while keeping width.
		const beforeJump = viewportOf()
		const beforeJumpWidth = beforeJump.endMs - beforeJump.startMs
		minimap.dispatchEvent(pointer("pointerdown", rect.left + rect.width * 0.05, rect.top + 10))
		window.dispatchEvent(pointer("pointerup", rect.left + rect.width * 0.05, rect.top + 10))
		await vi.waitFor(() => expect(viewportOf().startMs).toBeLessThan(beforeJump.startMs))
		expect(viewportOf().endMs - viewportOf().startMs).toBeCloseTo(beforeJumpWidth, 1)
		expect(zoomedWidth).toBeGreaterThan(0)

		// Double-clicking the minimap fits the trace back to full bounds.
		minimap.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))
		await vi.waitFor(() => expect(viewportOf().endMs - viewportOf().startMs).toBeCloseTo(fullSpan, 1))
	})

	test("timeline body supports drag-zoom, Shift/middle-drag pan, and Ctrl/Cmd+wheel zoom at cursor", async () => {
		start(NESTED_TRACE)
		await vi.waitFor(() => expect(rows().length).toBe(4))
		const scroller = bodyScroller()
		const body = bodyWrapper()
		if (scroller === null || body === null) throw new Error("no timeline body")
		const rect = scroller.getBoundingClientRect()
		const sidebarW = Number(body.dataset.sidebarWidth)
		const laneLeft = rect.left + sidebarW
		const laneWidth = scroller.clientWidth - sidebarW
		const full = viewportOf()
		const fullSpan = full.endMs - full.startMs

		// Dragging across the timeline lane zooms to the selected range and suppresses the trailing row click.
		const firstRow = rows()[0]
		if (firstRow === undefined) throw new Error("no first row")
		firstRow.dispatchEvent(pointer("pointerdown", laneLeft + laneWidth * 0.2, rect.top + 14))
		window.dispatchEvent(pointer("pointermove", laneLeft + laneWidth * 0.6, rect.top + 14))
		window.dispatchEvent(pointer("pointerup", laneLeft + laneWidth * 0.6, rect.top + 14))
		firstRow.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
		await vi.waitFor(() => expect(viewportOf().endMs - viewportOf().startMs).toBeLessThan(fullSpan * 0.5))
		expect(document.getElementById("selected-span")?.textContent).toBe("")

		// Shift+drag pans the zoomed viewport right (dragging left moves window forward in time).
		const beforeShiftPan = viewportOf()
		scroller.dispatchEvent(
			pointer("pointerdown", laneLeft + laneWidth * 0.5, rect.top + 14, { shiftKey: true }),
		)
		window.dispatchEvent(
			pointer("pointermove", laneLeft + laneWidth * 0.3, rect.top + 14, { shiftKey: true }),
		)
		window.dispatchEvent(
			pointer("pointerup", laneLeft + laneWidth * 0.3, rect.top + 14, { shiftKey: true }),
		)
		await vi.waitFor(() => expect(viewportOf().startMs).toBeGreaterThan(beforeShiftPan.startMs))

		// Middle-button drag pans back left (dragging right moves window earlier in time).
		const beforeMiddlePan = viewportOf()
		scroller.dispatchEvent(
			pointer("pointerdown", laneLeft + laneWidth * 0.3, rect.top + 14, { button: 1 }),
		)
		window.dispatchEvent(pointer("pointermove", laneLeft + laneWidth * 0.5, rect.top + 14, { button: 1 }))
		window.dispatchEvent(pointer("pointerup", laneLeft + laneWidth * 0.5, rect.top + 14, { button: 1 }))
		await vi.waitFor(() => expect(viewportOf().startMs).toBeLessThan(beforeMiddlePan.startMs))

		// Ctrl+wheel zoom in anchors at the cursor position (25% into the lane).
		const beforeWheel = viewportOf()
		const anchorFrac = 0.25
		const anchorMs = beforeWheel.startMs + anchorFrac * (beforeWheel.endMs - beforeWheel.startMs)
		scroller.dispatchEvent(
			new WheelEvent("wheel", {
				bubbles: true,
				cancelable: true,
				ctrlKey: true,
				deltaY: -100,
				clientX: laneLeft + laneWidth * anchorFrac,
				clientY: rect.top + 14,
			}),
		)
		await vi.waitFor(() =>
			expect(viewportOf().endMs - viewportOf().startMs).toBeLessThan(
				beforeWheel.endMs - beforeWheel.startMs,
			),
		)
		const afterWheel = viewportOf()
		const afterAnchorFrac = (anchorMs - afterWheel.startMs) / (afterWheel.endMs - afterWheel.startMs)
		expect(afterAnchorFrac).toBeCloseTo(anchorFrac, 2)

		// Dragging past the left edge of the lane clamps the zoom range to the lane edge (not before it).
		const beforeClampedDrag = viewportOf()
		scroller.dispatchEvent(pointer("pointerdown", laneLeft + laneWidth * 0.5, rect.top + 14))
		window.dispatchEvent(pointer("pointermove", laneLeft - 200, rect.top + 14))
		window.dispatchEvent(pointer("pointerup", laneLeft - 200, rect.top + 14))
		await vi.waitFor(() => expect(viewportOf().endMs).toBeLessThan(beforeClampedDrag.endMs))
		expect(viewportOf().startMs).toBeCloseTo(beforeClampedDrag.startMs, 1)

		// Keyboard W zoom after panning without moving the pointer anchors to the new time under the cursor.
		const element = timeline()
		if (element === null) throw new Error("no timeline")
		const hoverFrac = 0.25
		scroller.dispatchEvent(pointer("pointermove", laneLeft + laneWidth * hoverFrac, rect.top + 14))
		element.focus()
		const beforePan = viewportOf()
		press(element, "d")
		await vi.waitFor(() => expect(viewportOf().startMs).toBeGreaterThan(beforePan.startMs))
		const afterPan = viewportOf()
		const currentCursorMs = afterPan.startMs + hoverFrac * (afterPan.endMs - afterPan.startMs)
		press(element, "w")
		await vi.waitFor(() =>
			expect(viewportOf().endMs - viewportOf().startMs).toBeLessThan(afterPan.endMs - afterPan.startMs),
		)
		const afterKeyZoom = viewportOf()
		const afterKeyFrac =
			(currentCursorMs - afterKeyZoom.startMs) / (afterKeyZoom.endMs - afterKeyZoom.startMs)
		expect(afterKeyFrac).toBeCloseTo(hoverFrac, 2)
	})

	test("sidebar divider drag-resizes and persists width, Alt+Arrow folds subtrees, external selection reveals collapsed spans, and tooltips appear", async () => {
		start(NESTED_TRACE, true)
		await vi.waitFor(() => expect(rows().length).toBe(4))

		// Sidebar divider drag resizes the label column and persists width to localStorage.
		const divider = dividerEl()
		if (divider === null) throw new Error("no sidebar divider")
		const beforeWidth = Number(divider.getAttribute("aria-valuenow"))
		divider.dispatchEvent(pointer("pointerdown", beforeWidth, 200))
		window.dispatchEvent(pointer("pointermove", beforeWidth + 50, 200))
		window.dispatchEvent(pointer("pointerup", beforeWidth + 50, 200))
		await vi.waitFor(() => expect(Number(divider.getAttribute("aria-valuenow"))).toBe(beforeWidth + 50))
		expect(window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)).toBe(String(beforeWidth + 50))

		// Alt+ArrowLeft collapses the root and its nested parent; plain ArrowRight leaves mid collapsed; external selection reveals leaf.
		const element = timeline()
		if (element === null) throw new Error("no timeline")
		element.focus()
		press(element, "ArrowDown")
		await vi.waitFor(() =>
			expect(document.querySelector(".ring-primary\\/60")?.getAttribute("data-row-id")).toBe(
				spanIdOf("root"),
			),
		)
		const focused = () => document.getElementById(element.getAttribute("aria-activedescendant") ?? "")
		expect(focused()?.getAttribute("aria-expanded")).toBe("true")
		expect(document.querySelector(`[data-row-id="${spanIdOf("mid")}"]`)?.getAttribute("aria-level")).toBe(
			"2",
		)
		press(element, "ArrowLeft", { altKey: true })
		await vi.waitFor(() => expect(rowIds()).not.toContain(spanIdOf("mid")))
		expect(focused()?.getAttribute("aria-expanded")).toBe("false")
		press(element, "ArrowRight")
		await vi.waitFor(() => expect(rowIds()).toContain(spanIdOf("mid")))
		expect(rowIds()).not.toContain(spanIdOf("leaf"))

		// External selection of a collapsed descendant expands its ancestors and shows the row.
		document.getElementById("select-leaf-ext")?.click()
		await vi.waitFor(() => expect(rowIds()).toContain(spanIdOf("leaf")))

		// Hovering Fit button and Clock Skew badge opens real AppTooltip popups.
		const fitButton = document.querySelector<HTMLElement>("#t-fit")
		const skewBadge = document.querySelector<HTMLElement>("#t-skew")
		if (fitButton === null || skewBadge === null) throw new Error("missing toolbar triggers")
		fitButton.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }))
		await vi.waitFor(() =>
			expect(document.querySelector('[role="tooltip"]')?.textContent).toContain(
				"Fit trace to view (F)",
			),
		)
		fitButton.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse" }))
		skewBadge.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }))
		await vi.waitFor(() =>
			expect(document.querySelector('[role="tooltip"]')?.textContent).toContain(
				"One span was recorded outside its parent",
			),
		)
	})
})
