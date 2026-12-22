import { Subscription, UiSchema } from "effect/ui"
import { BrowserHost, Html } from "effect/ui/html"
import { Number as Num, Array as Arr, Effect, Fiber, Layer, Schema, Stream } from "effect"
import { afterEach, describe, expect, test, vi } from "vitest"
import { FIXTURE_LOG_LINKS, LOGS_TABLE_BENCH_ROWS } from "../../fixtures/logs-table-bench-fixture"
import { logTimeFormat, toLogRowView } from "./log-row-view"
import { LogsStream } from "./LogsStream"

// The logs stream in Chromium on the real browser host: the virtualizer's window follows real
// scrolling and measured rows, the keyboard moves focus and keeps it in view, and an expanded row
// grows the list and draws its attributes panel.

const ROWS = Arr.map(LOGS_TABLE_BENCH_ROWS, (log) =>
	toLogRowView(log, [], logTimeFormat("UTC"), FIXTURE_LOG_LINKS),
)

// The few layout utilities the stream's frame needs; the test page has no Tailwind.
const CSS = `
#frame { height: 400px; display: flex; flex-direction: column; }
.flex { display: flex; } .flex-col { flex-direction: column; } .flex-1 { flex: 1 1 0%; }
.min-h-0 { min-height: 0; } .relative { position: relative; } .absolute { position: absolute; }
.inset-0 { inset: 0; } .overflow-y-auto { overflow-y: auto; } .hidden { display: none; }
`

const HostMessage = UiSchema.TaggedEnum({ OpenedLog: { index: Schema.Number }, ReceivedBatch: {} })

let batchListenerReady = false
const batchBus = new EventTarget()
const addBatchListener = batchBus.addEventListener.bind(batchBus)
batchBus.addEventListener = (...args: Parameters<EventTarget["addEventListener"]>) => {
	batchListenerReady = true
	return addBatchListener(...args)
}

const Host = Html.component({
	name: "LogsStreamHost",
	model: Schema.Struct({ opened: Schema.Array(Schema.Number), batch: Schema.Number }),
	message: HostMessage,
}).make({
	init: () => ({ opened: [], batch: 0 }),
	subscriptions: () => [
		Subscription.make(
			"LogBatches",
			Stream.map(Stream.fromEventListener(batchBus, "test-log-batch"), () =>
				HostMessage.ReceivedBatch(),
			),
		),
	],
	update: {
		ReceivedBatch: ($) => $.evolve({ batch: $.model.batch + 1 }),
		OpenedLog: ($, { index }) => $.evolve({ opened: [...$.model.opened, index] }),
	},
	view: (h, model) => {
		const rows = model.batch === 0 ? ROWS : model.batch === 1 ? [] : Arr.take(Arr.drop(ROWS, 17), 8)
		return h.div.attr("id", "frame").children(
			h.p.attr("id", "opened").children(Arr.join(Arr.map(model.opened, String), ",")),
			LogsStream(h, {
				props: {
					id: "browser-stream",
					rows,
					rowsKey: String(model.batch),
					wrap: false,
					density: "compact",
					pinnedColumns: [],
					timeZone: "UTC",
					isWaiting: model.batch === 1,
					footerText: `${rows.length} logs`,
					canFilter: true,
				},
				onEmit: (event) =>
					event._tag === "OpenedLog" ? HostMessage.OpenedLog({ index: event.index }) : undefined,
			}),
		)
	},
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
	batchListenerReady = false
	document.body.replaceChildren()
	document.head.querySelectorAll("style").forEach((style) => style.remove())
})

const scroller = () => document.querySelector<HTMLElement>("[data-log-stream]")
const renderedIndices = () =>
	Arr.map(
		Arr.fromIterable(
			document.querySelectorAll<HTMLElement>("[data-log-stream] [role='list'] > [data-index]"),
		),
		(row) => Number(row.dataset.index),
	)
const rowItem = (index: number) =>
	document.querySelector<HTMLElement>(
		`[data-log-stream] [role='list'] > [data-index="${index}"] > [role='listitem']`,
	)
const press = (key: string) =>
	document.body.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }))
const logHeight = () =>
	Number.parseFloat(
		document.querySelector<HTMLElement>("[data-log-stream] [role='list']")?.style.height ?? "0",
	)

describe("logs stream in the browser", () => {
	test("streamed empty and populated batches remeasure the same list after a resize", async () => {
		start()
		await vi.waitFor(() => expect(logHeight()).toBeGreaterThan(ROWS.length * 30))
		const original = scroller()
		expect(rowItem(0)?.textContent).toContain("Synthetic wide log row 0:")
		await vi.waitFor(() => expect(batchListenerReady).toBe(true))
		batchBus.dispatchEvent(new Event("test-log-batch"))
		await vi.waitFor(() => expect(logHeight()).toBe(0))
		expect(renderedIndices()).toEqual([])
		expect(document.querySelector('[aria-busy="true"]')).not.toBeNull()
		document.getElementById("frame")?.style.setProperty("height", "175.5px")
		batchBus.dispatchEvent(new Event("test-log-batch"))
		await vi.waitFor(() => expect(rowItem(0)?.textContent).toContain("Synthetic wide log row 17:"))
		expect(scroller()).toBe(original)
		expect(document.querySelector('[aria-busy="true"]')).toBeNull()
		await vi.waitFor(() => expect(logHeight()).toBeGreaterThan(8 * 30))
		expect(logHeight()).toBeLessThan(ROWS.length)
		expect(scroller()?.clientHeight).toBeLessThanOrEqual(176)
		expect(rowItem(1)?.parentElement?.style.transform).toMatch(/^translateY\(\d+(\.\d+)?px\)$/)
	})

	test("draws only the window, measures it, and moves it with real scrolling", async () => {
		start()
		await vi.waitFor(() => expect(renderedIndices().length).toBeGreaterThan(0))
		const first = renderedIndices()
		expect(first).toContain(0)
		expect(first.length).toBeLessThan(80)
		// Measured rows replace the estimate: the list is as tall as its rows, not 30px each.
		await vi.waitFor(() => expect(logHeight()).toBeGreaterThan(ROWS.length * 30))
		const element = scroller()
		if (element === null) throw new Error("no scroller")
		element.scrollTop = element.scrollHeight / 2
		element.dispatchEvent(new Event("scroll"))
		await vi.waitFor(() => expect(Num.ReducerMin.combineAll(renderedIndices())).toBeGreaterThan(500))
		expect(renderedIndices()).not.toContain(0)
		const middle = Num.ReducerMin.combineAll(renderedIndices())
		const row = document.querySelector<HTMLElement>(
			`[data-log-stream] [role='list'] > [data-index="${middle}"]`,
		)
		expect(row?.style.transform).toMatch(/^translateY\(\d+(\.\d+)?px\)$/)
	})

	test("j and k move the focus and keep the focused row in view; Enter opens it; Escape clears it", async () => {
		start()
		await vi.waitFor(() => expect(rowItem(0)).not.toBeNull())
		press("j")
		await vi.waitFor(() => expect(rowItem(0)?.getAttribute("data-focused")).toBe("true"))
		Arr.forEach(Arr.range(1, 40), () => press("j"))
		await vi.waitFor(() => expect(rowItem(40)?.getAttribute("data-focused")).toBe("true"))
		// The scroller followed the focus down past the first screen.
		expect(scroller()?.scrollTop).toBeGreaterThan(0)
		press("k")
		await vi.waitFor(() => expect(rowItem(39)?.getAttribute("data-focused")).toBe("true"))
		press("Enter")
		await vi.waitFor(() => expect(document.getElementById("opened")?.textContent).toBe("39"))
		press("Escape")
		await vi.waitFor(() => expect(rowItem(39)?.hasAttribute("data-focused")).toBe(false))
	})

	test("→ expands the focused row: its body and attributes panel draw and the list grows", async () => {
		start()
		await vi.waitFor(() => expect(rowItem(0)).not.toBeNull())
		await vi.waitFor(() => expect(logHeight()).toBeGreaterThan(ROWS.length * 30))
		const before = logHeight()
		press("j")
		press("ArrowRight")
		await vi.waitFor(() => expect(rowItem(0)?.getAttribute("data-expanded")).toBe("true"))
		const expanded = document.querySelector<HTMLElement>(
			`[data-log-stream] [role='list'] > [data-index="0"]`,
		)
		expect(expanded?.textContent).toContain("Log Attributes")
		expect(expanded?.querySelector("input[placeholder='Search attributes…']")).not.toBeNull()
		await vi.waitFor(() => expect(logHeight()).toBeGreaterThan(before))
		// The row below starts where the expanded row now ends.
		const next = document.querySelector<HTMLElement>(`[data-log-stream] [role='list'] > [data-index="1"]`)
		await vi.waitFor(() =>
			expect(
				Number(/translateY\((\d+(?:\.\d+)?)px\)/.exec(next?.style.transform ?? "")?.[1]),
			).toBeCloseTo(expanded?.offsetHeight ?? 0, 0),
		)
		press("ArrowLeft")
		await vi.waitFor(() => expect(rowItem(0)?.hasAttribute("data-expanded")).toBe(false))
	})

	test("resting on a chip opens its card in the top layer, under the chip; leaving closes it", async () => {
		start()
		const chip = () =>
			document.querySelector<HTMLElement>(
				`[data-log-stream] [role='list'] > [data-index="0"] button[aria-label^="Copy attribute.0="]`,
			)
		await vi.waitFor(() => expect(chip()).not.toBeNull())
		const target = chip()
		if (target === null) throw new Error("no chip")
		// The chip lane shows from a container width the test page has no rule for: show it.
		if (target.parentElement !== null) target.parentElement.style.display = "flex"
		target.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }))
		target.dispatchEvent(new PointerEvent("pointerenter"))
		const portal = () => document.querySelector<HTMLElement>("[data-slot='hover-card-portal']")
		await vi.waitFor(() => expect(portal()?.matches(":popover-open")).toBe(true), { timeout: 2000 })
		expect(portal()?.textContent).toContain("attribute.0")
		// Drawn where the stream drew it, lifted rather than moved to <body>.
		expect(document.getElementById("frame")?.contains(portal())).toBe(true)
		// The positioner sits 4px under the chip.
		const positioner = portal()?.firstElementChild
		const y = Number(
			/translate\(-?\d+px, (-?\d+)px\)/.exec(
				positioner instanceof HTMLElement ? positioner.style.transform : "",
			)?.[1],
		)
		expect(y).toBe(Num.round(target.getBoundingClientRect().bottom + 4, 0))
		target.dispatchEvent(new PointerEvent("pointerout", { bubbles: true }))
		target.dispatchEvent(new PointerEvent("pointerleave"))
		await vi.waitFor(() => expect(portal()).toBeNull(), { timeout: 2000 })
	})

	test("ignores navigation keys while a dialog is open", async () => {
		start()
		await vi.waitFor(() => expect(rowItem(0)).not.toBeNull())
		const dialog = document.createElement("div")
		dialog.setAttribute("role", "dialog")
		dialog.setAttribute("data-open", "")
		document.body.append(dialog)
		try {
			const event = new KeyboardEvent("keydown", { key: "j", bubbles: true, cancelable: true })
			document.dispatchEvent(event)
			expect(event.defaultPrevented).toBe(false)
			await new Promise((resolve) => requestAnimationFrame(resolve))
			expect(rowItem(0)?.getAttribute("data-focused")).toBeNull()
		} finally {
			dialog.remove()
		}
		press("j")
		await vi.waitFor(() => expect(rowItem(0)?.getAttribute("data-focused")).toBe("true"))
	})
})
