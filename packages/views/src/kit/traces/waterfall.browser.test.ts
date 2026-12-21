import { UiSchema } from "effect/ui"
import { BrowserHost, Html } from "effect/ui/html"
import { Number as Num, Array as Arr, Effect, Fiber, Layer, Schema, String as Str } from "effect"
import { afterEach, describe, expect, test, vi } from "vitest"
import { spanIdOf, spanNode, traceOf } from "../../fixtures/trace-fixture"
import { Waterfall } from "./Waterfall"

// The waterfall in Chromium on the real browser host: the virtualizer's window follows real
// scrolling over measured rows, a selection far down the list is scrolled into view, and a click
// goes up to the page, whose selection comes back as a prop.

const COUNT = 600
/** Unique once padded to a span id: `s0450`. */
const nameOf = (i: number) => `s${Str.padStart(4, "0")(String(i))}`
const TRACE = traceOf([
	spanNode(
		"root",
		0,
		Arr.map(Arr.range(0, COUNT - 2), (i) => spanNode(nameOf(i), 1)),
	),
])

// The few layout utilities the waterfall's frame needs; the test page has no Tailwind.
const CSS = `
#frame { height: 400px; display: flex; flex-direction: column; }
.flex { display: flex; } .flex-col { flex-direction: column; } .flex-1 { flex: 1 1 0%; }
.min-h-0 { min-height: 0; } .h-full { height: 100%; } .overflow-hidden { overflow: hidden; }
.overflow-auto { overflow: auto; } .h-7 { height: 28px; } .hidden { display: none; }
.relative { position: relative; } .absolute { position: absolute; }
`

const HostMessage = UiSchema.TaggedEnum({ SelectedSpan: { spanId: Schema.String } })

const hostOf = (initial: string | null, hasSearch: boolean, idPrefix?: string) =>
	Html.component({
		name: "WaterfallHost",
		model: Schema.Struct({ selected: Schema.NullOr(Schema.String) }),
		message: HostMessage,
	}).make({
		init: () => ({ selected: initial }),
		update: { SelectedSpan: ($, { spanId }) => $.evolve({ selected: spanId }) },
		view: (h, model) =>
			h.div.attr("id", "frame").children(
				h.p.attr("id", "selected").children(model.selected ?? ""),
				Waterfall(h, {
					props: {
						idPrefix,
						rootSpans: TRACE.rootSpans,
						totalDurationMs: TRACE.totalDurationMs,
						traceStartTime: TRACE.traceStartTime ?? "",
						selectedSpanId: model.selected,
						hasSearch,
					},
					onEmit: { SelectedSpan: ({ spanId }) => HostMessage.SelectedSpan({ spanId }) },
				}),
			),
	})

const launched: Array<Fiber.Fiber<unknown, unknown>> = []

const start = (selected: string | null = null, hasSearch = false, idPrefix?: string) => {
	const style = document.createElement("style")
	style.textContent = CSS
	document.head.append(style)
	const root = document.createElement("div")
	document.body.append(root)
	launched.push(
		Effect.runFork(
			Layer.launch(BrowserHost.mount(hostOf(selected, hasSearch, idPrefix), {}, root, { head: false })),
		),
	)
}

afterEach(async () => {
	await Effect.runPromise(Effect.forEach(launched.splice(0), Fiber.interrupt, { discard: true }))
	document.body.replaceChildren()
	document.head.querySelectorAll("style").forEach((style) => style.remove())
})

const scroller = () => document.querySelector<HTMLElement>("[data-waterfall-keys]")
const renderedRows = () => Arr.fromIterable(document.querySelectorAll<HTMLElement>("[data-index]"))
const hasText = (row: HTMLElement, text: string) => Str.includes(text)(row.textContent ?? "")
const renderedIndices = () => Arr.map(renderedRows(), (row) => Number(row.dataset.index))
const listHeight = () =>
	Number.parseFloat(
		/height: ([\d.]+)px/.exec(scroller()?.firstElementChild?.getAttribute("style") ?? "")?.[1] ?? "0",
	)

describe("waterfall in the browser", () => {
	test("scopes depth controls when comparing traces", async () => {
		start()
		start(null, false, "second")
		await vi.waitFor(() => expect(document.querySelectorAll("[id^=second-depth-]")).toHaveLength(4))
		expect(document.querySelectorAll("[id^=waterfall-depth-]")).toHaveLength(4)
	})

	test("draws only the window over measured rows and moves it with real scrolling", async () => {
		start()
		await vi.waitFor(() => expect(renderedIndices().length).toBeGreaterThan(0))
		expect(renderedIndices()).toContain(0)
		expect(renderedIndices().length).toBeLessThan(80)
		// Each row is measured at its drawn 28px height, so the list is as tall as all of them.
		await vi.waitFor(() => expect(listHeight()).toBe(COUNT * 28))
		const element = scroller()
		if (element === null) throw new Error("no scroller")
		element.scrollTop = element.scrollHeight / 2
		element.dispatchEvent(new Event("scroll"))
		await vi.waitFor(() => expect(Num.ReducerMin.combineAll(renderedIndices())).toBeGreaterThan(200))
		expect(renderedIndices()).not.toContain(0)
		const first = Num.ReducerMin.combineAll(renderedIndices())
		const row = document.querySelector<HTMLElement>(`[data-index="${first}"]`)
		expect(row?.style.transform).toBe(`translateY(${first * 28}px)`)
	})

	test("a selected span far down the list is scrolled into view on mount", async () => {
		const target = spanIdOf(nameOf(450))
		start(target)
		await vi.waitFor(() =>
			expect(Arr.some(renderedRows(), (row) => hasText(row, `span ${nameOf(450)}`))).toBe(true),
		)
		const element = scroller()
		const row = Arr.findFirst(renderedRows(), (candidate) => hasText(candidate, `span ${nameOf(450)}`))
		if (element === null || row._tag === "None") throw new Error("no row")
		const top =
			row.value.offsetTop + Number(/translateY\(([\d.]+)px\)/.exec(row.value.style.transform)?.[1] ?? 0)
		expect(top).toBeGreaterThanOrEqual(element.scrollTop)
		expect(top + 28).toBeLessThanOrEqual(element.scrollTop + element.clientHeight)
	})

	test("Enter in the search scrolls to the match, and again after scrolling away", async () => {
		start(null, true)
		const input = () => document.querySelector<HTMLInputElement>('input[aria-label="Search spans"]')
		const inView = () => {
			const element = scroller()
			const row = Arr.findFirst(renderedRows(), (candidate) =>
				hasText(candidate, `span ${nameOf(450)}`),
			)
			if (element === null || row._tag === "None") return false
			const top = Number(/translateY\(([\d.]+)px\)/.exec(row.value.style.transform)?.[1] ?? 0)
			return top >= element.scrollTop && top + 28 <= element.scrollTop + element.clientHeight
		}
		const pressEnter = () =>
			input()?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
		await vi.waitFor(() => expect(input()).not.toBeNull())
		const box = input()
		if (box === null) throw new Error("no search box")
		box.value = nameOf(450)
		box.dispatchEvent(new Event("input", { bubbles: true }))
		// Typing alone leaves the list where it is; Enter goes to the match.
		await vi.waitFor(() => expect(document.body.textContent).toContain(`1 of ${COUNT}`))
		expect(inView()).toBe(false)
		pressEnter()
		await vi.waitFor(() => expect(inView()).toBe(true))
		const element = scroller()
		if (element === null) throw new Error("no scroller")
		element.scrollTop = 0
		element.dispatchEvent(new Event("scroll"))
		await vi.waitFor(() => expect(inView()).toBe(false))
		pressEnter()
		await vi.waitFor(() => expect(inView()).toBe(true))
	})

	test("announces collapsed and expanded branches", async () => {
		start()
		const toggle = () =>
			document.querySelector<HTMLButtonElement>('[data-index="0"] button[aria-expanded]')
		await vi.waitFor(() => expect(toggle()?.ariaExpanded).toBe("true"))
		toggle()?.click()
		await vi.waitFor(() => expect(toggle()?.ariaExpanded).toBe("false"))
		toggle()?.click()
		await vi.waitFor(() => expect(toggle()?.ariaExpanded).toBe("true"))
	})

	test("a click on a row is reported to the page, whose selection marks the row", async () => {
		start()
		const button = () => document.querySelector<HTMLButtonElement>('button[aria-label="span s0003"]')
		await vi.waitFor(() => expect(button()).not.toBeNull())
		expect(button()?.ariaPressed).toBe("false")
		button()?.click()
		await vi.waitFor(() => expect(button()?.ariaPressed).toBe("true"))
		await vi.waitFor(() =>
			expect(document.getElementById("selected")?.textContent).toBe(spanIdOf(nameOf(3))),
		)
		await vi.waitFor(() =>
			expect(scroller()?.getAttribute("data-waterfall-selected")).toBe(spanIdOf(nameOf(3))),
		)
	})
})
