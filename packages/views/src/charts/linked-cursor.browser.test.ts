import { Effect, Fiber, Stream } from "effect"
import { describe, expect, test } from "vitest"
import { type ChartRange, encodeLinkedReadout, linkedCursorStream } from "./linked-cursor"

const HOUR = 3_600_000
/** The plot's box on screen: 500px wide from x=100, over a ten-hour axis. */
const PLOT_BOX = {
	left: 100,
	right: 600,
	top: 0,
	bottom: 200,
	width: 500,
	height: 200,
	x: 100,
	y: 0,
	toJSON: () => ({}),
}

/** One chart of a linked group as the views render it: plot anchor, page overlay, cursor overlay. */
const setUp = () => {
	const group = document.createElement("div")
	group.innerHTML = `
		<div data-linked-cursor-chart="latency">
			<div data-chart-plot data-chart-time-axis="0,${10 * HOUR},0,500"></div>
			<div data-chart-overlay><button data-marker></button></div>
			<div data-linked-cursor-overlay="latency">
				<div data-linked-cursor-line></div>
				<div data-linked-zoom-band></div>
				<span data-linked-zoom-label></span>
			</div>
		</div>`
	document.body.append(group)
	const find = (selector: string) =>
		group.querySelector<HTMLElement>(selector) ?? document.createElement("div")
	const plot = Object.assign(find("[data-chart-plot]"), { getBoundingClientRect: () => PLOT_BOX })
	return { group, plot, marker: find("[data-marker]"), label: find("[data-linked-zoom-label]") }
}
type Parts = ReturnType<typeof setUp>

/** A pointer event at `x`; a move carries the held primary button unless `buttons` says otherwise. */
const pointer = (type: string, x: number, pointerType = "mouse", buttons = type === "pointermove" ? 1 : 0) =>
	new PointerEvent(type, { bubbles: true, clientX: x, clientY: 100, button: 0, buttons, pointerType })

/** The spans the zoom reports while `gesture` plays on a mounted group. */
const rangesFor = (gesture: (parts: Parts) => void) =>
	Effect.runPromise(
		Effect.gen(function* () {
			const parts = setUp()
			const seen: Array<ChartRange> = []
			const fiber = yield* Effect.forkChild(
				Stream.runForEach(
					linkedCursorStream<ChartRange | null>(parts.group, null, {
						timeZone: "UTC",
						selected: (range) => range,
					}),
					(emitted) =>
						Effect.sync(() => {
							if (emitted !== null) seen.push(emitted)
						}),
				),
			)
			yield* Effect.sleep(10)
			yield* Effect.sync(() => gesture(parts))
			yield* Effect.sleep(10)
			yield* Fiber.interrupt(fiber)
			parts.group.remove()
			return seen
		}),
	)

describe("linked zoom gesture", () => {
	test("a drag across the plot labels the span while it moves and reports it on release", async () => {
		const labels: Array<string> = []
		const ranges = await rangesFor(({ plot, label }) => {
			plot.dispatchEvent(pointer("pointerdown", 300))
			plot.dispatchEvent(pointer("pointermove", 450))
			labels.push(label.textContent)
			plot.dispatchEvent(pointer("pointerup", 450))
			labels.push(label.textContent)
		})
		expect(ranges).toEqual([{ startMs: 4 * HOUR, endMs: 7 * HOUR }])
		expect(labels[0]).toContain("· 3h")
		expect(labels[1]).toBe("")
	})

	test("a press that barely moves is a click, not a zoom", async () => {
		const ranges = await rangesFor(({ plot }) => {
			plot.dispatchEvent(pointer("pointerdown", 300))
			plot.dispatchEvent(pointer("pointermove", 303))
			plot.dispatchEvent(pointer("pointerup", 303))
		})
		expect(ranges).toEqual([])
	})

	test("Escape drops the drag in flight", async () => {
		const ranges = await rangesFor(({ plot }) => {
			plot.dispatchEvent(pointer("pointerdown", 300))
			plot.dispatchEvent(pointer("pointermove", 450))
			document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
			plot.dispatchEvent(pointer("pointerup", 450))
		})
		expect(ranges).toEqual([])
	})

	test("a drag whose release never arrived ends at the next move with no button down", async () => {
		const labels: Array<string> = []
		const ranges = await rangesFor(({ plot, label }) => {
			plot.dispatchEvent(pointer("pointerdown", 300))
			plot.dispatchEvent(pointer("pointermove", 450))
			plot.dispatchEvent(pointer("pointermove", 470, "mouse", 0))
			labels.push(label.textContent)
			plot.dispatchEvent(pointer("pointerup", 470))
		})
		expect(ranges).toEqual([])
		expect(labels).toEqual([""])
	})

	test("a press on what the page lays over the plot, or a touch, starts no drag", async () => {
		const ranges = await rangesFor(({ plot, marker }) => {
			marker.dispatchEvent(pointer("pointerdown", 300))
			plot.dispatchEvent(pointer("pointermove", 450))
			plot.dispatchEvent(pointer("pointerup", 450))
			plot.dispatchEvent(pointer("pointerdown", 300, "touch"))
			plot.dispatchEvent(pointer("pointermove", 450, "touch"))
			plot.dispatchEvent(pointer("pointerup", 450, "touch"))
		})
		expect(ranges).toEqual([])
	})

	test("a drag cancelled with Escape still owns its release: that click never reaches the chart", async () => {
		const clicks: Array<string> = []
		const ranges = await rangesFor(({ plot }) => {
			plot.addEventListener("click", () => clicks.push("after Escape"))
			plot.dispatchEvent(pointer("pointerdown", 300))
			plot.dispatchEvent(pointer("pointermove", 450))
			document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
			plot.dispatchEvent(pointer("pointermove", 470))
			plot.dispatchEvent(pointer("pointerup", 470))
			plot.dispatchEvent(new MouseEvent("click", { bubbles: true }))
		})
		expect(ranges).toEqual([])
		expect(clicks).toEqual([])
	})

	test("the click that ends a drag never reaches the chart; a plain click does", async () => {
		const clicks: Array<string> = []
		await rangesFor(({ plot }) => {
			plot.addEventListener("click", () => clicks.push("plain"))
			plot.dispatchEvent(new MouseEvent("click", { bubbles: true }))
		})
		await rangesFor(({ plot }) => {
			plot.addEventListener("click", () => clicks.push("after drag"))
			plot.dispatchEvent(pointer("pointerdown", 300))
			plot.dispatchEvent(pointer("pointermove", 450))
			plot.dispatchEvent(pointer("pointerup", 450))
			plot.dispatchEvent(new MouseEvent("click", { bubbles: true }))
		})
		expect(clicks).toEqual(["plain"])
	})
})

describe("linked synced readouts", () => {
	const setUpReadouts = () => {
		const encoded = encodeLinkedReadout([
			{ ms: 2 * HOUR, value: "42%", subline: "3.4 / 8 cores" },
			{ ms: 4 * HOUR, value: "78%", subline: "6.2 / 8 cores" },
		])
		const group = document.createElement("div")
		group.innerHTML = `
			<span data-linked-cursor-time></span>
			<div data-linked-readout='${encoded}'>
				<div data-default-slot><span data-default-val>61%</span></div>
				<div data-live-slot>
					<span data-linked-readout-value></span>
					<span data-linked-readout-subline></span>
				</div>
			</div>
			<div data-linked-cursor-chart="cpu">
				<div data-chart-plot data-chart-time-axis="0,${10 * HOUR},0,500"></div>
				<div data-linked-cursor-overlay="cpu">
					<div data-linked-cursor-line></div>
					<div data-linked-zoom-band></div>
					<span data-linked-zoom-label></span>
				</div>
			</div>
			<div data-linked-cursor-chart="empty">
				<div data-chart-plot></div>
				<div data-linked-cursor-overlay="empty">
					<div data-linked-cursor-line></div>
				</div>
			</div>`
		document.body.append(group)
		const find = (selector: string) =>
			group.querySelector<HTMLElement>(selector) ?? document.createElement("div")
		const plot = Object.assign(find('[data-linked-cursor-chart="cpu"] [data-chart-plot]'), {
			getBoundingClientRect: () => PLOT_BOX,
		})
		const emptyPlot = Object.assign(find('[data-linked-cursor-chart="empty"] [data-chart-plot]'), {
			getBoundingClientRect: () => PLOT_BOX,
		})
		return {
			group,
			plot,
			emptyPlot,
			timeBadge: find("[data-linked-cursor-time]"),
			readout: find("[data-linked-readout]"),
			defaultVal: find("[data-default-val]"),
			liveVal: find("[data-linked-readout-value]"),
			liveSubline: find("[data-linked-readout-subline]"),
		}
	}

	test("hover updates live readout and snapped time without detaching default text nodes, and leave/drag/empty-axis clear cleanly", async () => {
		await Effect.runPromise(
			Effect.gen(function* () {
				const parts = setUpReadouts()
				const defaultTextNode = parts.defaultVal.firstChild
				const fiber = yield* Effect.forkChild(
					Stream.runDrain(
						linkedCursorStream<ChartRange | null>(parts.group, null, {
							timeZone: "UTC",
							selected: (range) => range,
						}),
					),
				)
				yield* Effect.sleep(10)

				// Hover near 4h (x=310 => 4.2h, snaps to 4h bucket: 78% and 4:00 AM UTC).
				parts.plot.dispatchEvent(pointer("pointermove", 310, "mouse", 0))
				expect(parts.readout.getAttribute("data-hovering")).toBe("true")
				expect(parts.liveVal.textContent).toBe("78%")
				expect(parts.liveSubline.textContent).toBe("6.2 / 8 cores")
				expect(parts.timeBadge.textContent).toContain("4:00")
				// Renderer-owned default Text node stays attached and untouched.
				expect(parts.defaultVal.firstChild).toBe(defaultTextNode)
				expect(parts.defaultVal.textContent).toBe("61%")

				// Hovering a plot without a time axis clears the stale readout & time badge.
				parts.emptyPlot.dispatchEvent(pointer("pointermove", 310, "mouse", 0))
				expect(parts.readout.hasAttribute("data-hovering")).toBe(false)
				expect(parts.timeBadge.textContent).toBe("")

				// Hover again, then drag: drag start hides hover readouts.
				parts.plot.dispatchEvent(pointer("pointermove", 200, "mouse", 0))
				expect(parts.readout.getAttribute("data-hovering")).toBe("true")
				expect(parts.liveVal.textContent).toBe("42%")
				parts.plot.dispatchEvent(pointer("pointerdown", 200))
				parts.plot.dispatchEvent(pointer("pointermove", 320))
				expect(parts.readout.hasAttribute("data-hovering")).toBe(false)
				expect(parts.timeBadge.textContent).toBe("")
				parts.plot.dispatchEvent(pointer("pointerup", 320))

				// Simulate Effect UI patching its held Text node after hover/leave/drag.
				if (defaultTextNode instanceof Text) defaultTextNode.data = "91%"
				expect(parts.defaultVal.textContent).toBe("91%")

				yield* Fiber.interrupt(fiber)
				parts.group.remove()
			}),
		)
	})
})
