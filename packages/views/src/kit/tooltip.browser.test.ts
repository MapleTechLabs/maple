import { BrowserHost, Html } from "effect/ui/html"
import { Array as Arr, Effect, Fiber, Layer, Schema, String as Str } from "effect"
import { afterEach, expect, test, vi } from "vitest"
import { AppTooltip } from "./AppTooltip"
import { RowLink } from "./Table"
import { Timestamp } from "./Timestamp"
import { tooltipScope, tooltipTrigger } from "./TooltipTrigger"

// The app tooltip in Chromium on real pointer events: a packed group, a rail row and a linked row.

const DAYS = ["Monday", "Tuesday", "Wednesday"]

const Fixture = Html.component({
	name: "TooltipFixture",
	model: Schema.Struct({}),
	message: Schema.Never,
}).make({
	init: () => ({}),
	update: {},
	view: (h) =>
		h.div.children(
			h.div
				.attr("style", "display:flex;gap:4px;margin:200px 0 0 200px")
				.children(
					...Arr.map(DAYS, (day) =>
						h.button
							.attrs({ id: day, ...tooltipTrigger(day, { title: day, isGrouped: true }) })
							.children("x"),
					),
				),
			h.div
				.attrs({ id: "rail", ...tooltipScope })
				.children(
					h.span.attr("id", "label").children("Visitor ids"),
					h.span.attrs(tooltipTrigger("v_1")).children("1 id"),
				),
			h.div
				.attr("style", "position:relative;height:30px")
				.children(
					RowLink(h, { href: "#row", label: "Open" }),
					h.span.attr("id", "plain").children("Title"),
					Timestamp(h, { value: 1_790_855_012_411, timeZone: "UTC", className: "covered" }),
				),
			AppTooltip(h, {}),
		),
})

let last: Element | null = null
/** Listeners the fixture has put on `document`, by event type. */
const listening: Array<string> = []
const launched: Array<Fiber.Fiber<unknown, unknown>> = []

const start = () => {
	const add = document.addEventListener.bind(document)
	vi.spyOn(document, "addEventListener").mockImplementation(
		(
			type: string,
			listener: EventListenerOrEventListenerObject,
			options?: boolean | AddEventListenerOptions,
		) => {
			listening.push(type)
			add(type, listener, options)
		},
	)
	const style = document.createElement("style")
	style.textContent = `.after\\:absolute::after{content:"";position:absolute;inset:0}`
	document.head.append(style)
	const root = document.createElement("div")
	document.body.append(root)
	launched.push(Effect.runFork(Layer.launch(BrowserHost.mount(Fixture, {}, root, { head: false }))))
}

afterEach(async () => {
	last = null
	vi.restoreAllMocks()
	listening.length = 0
	await Effect.runPromise(Effect.forEach(launched.splice(0), Fiber.interrupt, { discard: true }))
	document.body.replaceChildren()
	document.head.querySelectorAll("style").forEach((style) => style.remove())
})

const popup = () => document.querySelector('[data-slot="tooltip-popup"]')
const centerOf = (selector: string) => {
	const box = document.querySelector(selector)?.getBoundingClientRect() ?? new DOMRect()
	return { clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 }
}

/** The pointer at an element's centre, hitting whatever is on top there as a real mouse does. */
const moveTo = (selector: string) => {
	const at = centerOf(selector)
	const target = document.elementFromPoint(at.clientX, at.clientY)
	const base = { bubbles: true, pointerType: "mouse", ...at }
	if (target !== last) {
		last?.dispatchEvent(new PointerEvent("pointerout", { ...base, relatedTarget: target }))
		target?.dispatchEvent(new PointerEvent("pointerover", { ...base, relatedTarget: last }))
		last = target
	}
	target?.dispatchEvent(new PointerEvent("pointermove", base))
}

/** Drawn, and hearing the pointer: a hover sent before its listeners attach is lost. */
const ready = () =>
	vi.waitFor(
		() => {
			expect(document.querySelector("#Monday")).not.toBeNull()
			// Two hover streams (a trigger's own, and one under a row link); only the latter needs moves.
			const hover = Arr.filter(listening, Str.startsWith("pointero"))
			expect(hover.sort()).toEqual(["pointerout", "pointerout", "pointerover", "pointerover"])
			expect(listening).toContain("pointermove")
		},
		{ timeout: 5000 },
	)

test("moving along a packed group keeps one popup and swaps its text", async () => {
	start()
	await ready()
	moveTo("#Monday")
	await vi.waitFor(() => expect(popup()?.textContent ?? "").toContain("Monday"))
	const opened = popup()
	moveTo("#Tuesday")
	await vi.waitFor(() => expect(popup()?.textContent ?? "").toContain("Tuesday"))
	moveTo("#Wednesday")
	await vi.waitFor(() => expect(popup()?.textContent ?? "").toContain("Wednesday"))
	expect(popup()).toBe(opened)
})

test("a rail row opens its value's tooltip from its label", async () => {
	start()
	await ready()
	moveTo("#label")
	await vi.waitFor(() => expect(popup()?.textContent ?? "").toContain("v_1"), { timeout: 3000 })
})

test("a time under a stretched row link still shows its date, and only there", async () => {
	start()
	await ready()
	moveTo("time.covered")
	expect(last?.tagName).toBe("A")
	await vi.waitFor(() => expect(popup()?.textContent ?? "").toContain("2026"), { timeout: 3000 })
	moveTo("#plain")
	await vi.waitFor(() => expect(popup()).toBeNull(), { timeout: 3000 })
})

test("a covered time closes when the pointer leaves the window", async () => {
	start()
	await ready()
	moveTo("time.covered")
	await vi.waitFor(() => expect(popup()).not.toBeNull(), { timeout: 3000 })
	last?.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse" }))
	await vi.waitFor(() => expect(popup()).toBeNull(), { timeout: 3000 })
})
