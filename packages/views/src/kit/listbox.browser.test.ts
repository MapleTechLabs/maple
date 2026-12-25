import { UiSchema } from "effect/ui"
import { BrowserHost, Html } from "effect/ui/html"
import { Effect, Schema } from "effect"
import { afterEach, describe, expect, test, vi } from "vitest"
import { Combobox } from "./Combobox"
import { ComboboxChipsView } from "./ComboboxView"
import { Select, type SelectEntry, SelectView } from "./Select"

// The listboxes in a real browser: the mounts lift the popup to the top layer in place (no move to
// `<body>`), the pointer and keys reach the parts, and a pick, a close and a reopen patch without a
// renderer error.

const ENTRIES: ReadonlyArray<SelectEntry> = [
	{ _tag: "Item", item: { value: "production", label: "Production" } },
	{ _tag: "Item", item: { value: "staging", label: "Staging" } },
]

const PageMessage = UiSchema.TaggedEnum({
	ChangedEnv: { value: Schema.String },
	ChangedServices: { selected: Schema.Array(Schema.String) },
})

/** A page that owns both values, with a sibling after each control that the patches must step around. */
const Page = Html.component({
	name: "ListboxPage",
	model: Schema.Struct({ env: Schema.String, services: Schema.Array(Schema.String) }),
	message: PageMessage,
}).make({
	init: () => ({ env: "staging", services: [] }),
	update: {
		ChangedEnv: ($, { value }) => $.evolve({ env: value }),
		ChangedServices: ($, { selected }) => $.evolve({ services: selected }),
	},
	view: (h, model) =>
		h.div.children(
			h.p.attrs({ id: "env-readout" }).children(model.env),
			Select(h, {
				props: { id: "env", value: model.env, entries: ENTRIES },
				onEmit: { ChangedValue: ({ value }) => PageMessage.ChangedEnv({ value }) },
				view: (select) =>
					h.div.children(SelectView(h, select, { entries: ENTRIES, ariaLabel: "Environment" })),
			}),
			Combobox(h, {
				props: {
					id: "services",
					mode: "multiple",
					items: ["checkout-svc", "payment-svc"],
					selected: model.services,
				},
				onEmit: (event) =>
					event._tag === "ChangedSelection"
						? PageMessage.ChangedServices({ selected: event.selected })
						: undefined,
				view: (combobox) =>
					h.div.children(
						ComboboxChipsView(h, combobox, {
							items: ["checkout-svc", "payment-svc"],
							ariaLabel: "Services",
							placeholder: "Add",
							emptyText: "None",
						}),
					),
			}),
			h.footer.attrs({ id: "outside" }).children("outside"),
		),
})

const settle = Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 60)))

/** Waits until `check` stops throwing: a popup opens, is placed and closes over several tasks. */
const until = (check: () => void) => Effect.promise(() => vi.waitFor(check))

const byId = (id: string): HTMLElement => {
	const element = document.getElementById(id)
	if (element === null) expect.fail(`#${id} is not in the page`)
	return element
}

const press = (element: Element) => {
	element.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))
	element.dispatchEvent(new MouseEvent("click", { bubbles: true }))
}

/** The Select's list raised above the page, its positioner fixed against the trigger. */
const expectSelectPlaced = () => {
	const portal = byId("env-portal")
	expect(portal.matches(":popover-open")).toBe(true)
	expect(portal.querySelector<HTMLElement>("[data-slot=select-positioner]")?.style.position).toBe("fixed")
}
const expectClosed = (id: string) => expect(document.getElementById(id)).toBeNull()

const errors: Array<unknown> = []
const onError = (event: ErrorEvent) => errors.push(event.error)
afterEach(() => {
	window.removeEventListener("error", onError)
	errors.length = 0
	document.body.replaceChildren()
})

describe("listboxes in the browser", () => {
	test("the Select opens in the top layer, picks, and closes on a press outside", async () => {
		window.addEventListener("error", onError)
		const container = document.createElement("div")
		document.body.append(container)
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					yield* BrowserHost.mountEffect(Page, Effect.succeed({}), container)
					yield* settle
					press(byId("env-trigger"))
					yield* until(expectSelectPlaced)
					// Drawn where the view put it.
					expect(container.contains(byId("env-portal"))).toBe(true)
					expect(byId("env-trigger").getAttribute("aria-expanded")).toBe("true")
					press(byId("env-item-0"))
					yield* until(() => expectClosed("env-portal"))
					expect(byId("env-readout").textContent).toBe("production")
					press(byId("env-trigger"))
					yield* until(expectSelectPlaced)
					press(byId("outside"))
					yield* until(() => expectClosed("env-portal"))
					expect(byId("env-trigger").getAttribute("aria-expanded")).toBe("false")
				}),
			),
		)
		expect(errors).toEqual([])
	})

	test("a clipping, transformed ancestor clips neither the Select's list nor the combobox's", async () => {
		window.addEventListener("error", onError)
		const container = document.createElement("div")
		// A 1px tall clipping box that is also the containing block of fixed descendants.
		container.style.cssText = "margin-top: 240px; height: 1px; overflow: hidden; transform: translateZ(0)"
		document.body.append(container)
		const isTopmost = (id: string) => {
			const box = byId(id).getBoundingClientRect()
			const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
			return hit !== null && byId(id).contains(hit)
		}
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					yield* BrowserHost.mountEffect(Page, Effect.succeed({}), container)
					yield* settle
					press(byId("env-trigger"))
					yield* until(expectSelectPlaced)
					// The list is aligned on the picked item, so the first one sits above the 1px box.
					yield* until(() => expect(isTopmost("env-item-0")).toBe(true))
					press(byId("outside"))
					yield* until(() => expectClosed("env-portal"))
					const input = byId("services-input")
					if (!(input instanceof HTMLInputElement))
						return expect.fail("the chips input is not an input")
					input.focus()
					input.value = "svc"
					input.dispatchEvent(new InputEvent("input", { bubbles: true }))
					yield* until(() => {
						expect(byId("services-portal").matches(":popover-open")).toBe(true)
						expect(isTopmost("services-input-0")).toBe(true)
					})
				}),
			),
		)
		expect(errors).toEqual([])
	})

	test("the chips combobox opens on typing, toggles a chip, and keeps its list open", async () => {
		window.addEventListener("error", onError)
		const container = document.createElement("div")
		document.body.append(container)
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					yield* BrowserHost.mountEffect(Page, Effect.succeed({}), container)
					yield* settle
					const input = byId("services-input")
					if (!(input instanceof HTMLInputElement))
						return expect.fail("the chips input is not an input")
					input.focus()
					input.value = "svc"
					input.dispatchEvent(new InputEvent("input", { bubbles: true }))
					yield* until(() => expect(byId("services-portal").matches(":popover-open")).toBe(true))
					expect(container.contains(byId("services-portal"))).toBe(true)
					input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }))
					input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
					yield* until(() =>
						expect(container.querySelectorAll("[data-slot=combobox-chip]")).toHaveLength(1),
					)
					// Time for a close that must not come.
					yield* settle
					expect(input.value).toBe("")
					expect(document.getElementById("services-portal")).not.toBeNull()
					input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
					yield* until(() => expectClosed("services-portal"))
				}),
			),
		)
		expect(errors).toEqual([])
	})
})
