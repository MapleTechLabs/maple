// @effect-diagnostics experimentalApiUsage:off
import { UiSchema } from "@effect/ui"
import { BrowserHost, Html } from "@effect/ui/html"
import { Effect, Fiber, Layer, Schema } from "effect"
import { afterEach, describe, expect, test, vi } from "vitest"
import { Dialog } from "./Dialog"
import { DialogFooter, DialogHeader, DialogPortal, DialogTitle } from "./DialogView"
import { Popover, PopoverPortal, PopoverWithTrigger } from "./Popover"
import { Tooltip, TooltipPortal } from "./Tooltip"

// The overlays in Chromium on the real browser host: the portal lifted to the top layer, the
// scroll lock, focus moved in, trapped and returned, Escape and outside presses, and re-renders.

const HostMessage = UiSchema.TaggedEnum({
	RequestedOpen: {},
	RequestedClose: {},
	TypedName: { value: Schema.String },
})

const Host = Html.component({
	name: "DialogHost",
	model: Schema.Struct({ open: Schema.Boolean, name: Schema.String }),
	message: HostMessage,
}).make({
	init: () => ({ open: false, name: "" }),
	update: {
		RequestedOpen: ($) => $.evolve({ open: true }),
		RequestedClose: ($) => $.evolve({ open: false }),
		TypedName: ($, { value }) => $.evolve({ name: value }),
	},
	view: (h, model) =>
		h.main.children(
			h.p.attr("id", "outside").children(`Name: ${model.name}`),
			Dialog(h, {
				props: { id: "rename", kind: "dialog", open: model.open },
				onEmit: {
					RequestedOpen: () => HostMessage.RequestedOpen(),
					RequestedClose: () => HostMessage.RequestedClose(),
				},
				view: (dialog) =>
					h.div.children(
						dialog.trigger(h.button).children("Rename"),
						DialogPortal(h, dialog)?.children(
							DialogHeader(h, "dialog").children(
								DialogTitle(h, "dialog", "rename").children("Rename"),
							),
							h.input
								.attrs({ id: "name", "aria-label": "Name" })
								.value(model.name)
								.on("input", ({ value }) => HostMessage.TypedName({ value })),
							// A control with its own keydown handler, which takes only Space.
							h.button
								.attrs({ id: "toggle", type: "button" })
								.on("keydown", ({ key }) =>
									key === " " ? HostMessage.TypedName({ value: "toggled" }) : undefined,
								)
								.children("Toggle"),
							DialogFooter(h, "dialog").children(
								dialog.close(h.button.attr("id", "cancel")).children("Cancel"),
							),
						) ?? h.text(""),
					),
			}),
		),
})

const launched: Array<Fiber.Fiber<unknown, unknown>> = []

const container = () => {
	const root = document.createElement("div")
	document.body.append(root)
	return root
}

const launch = <A, E>(layer: Layer.Layer<A, E>) => {
	launched.push(Effect.runFork(Layer.launch(layer)))
}

const start = (component: "dialog" | "tooltip" | "popover") => {
	const root = container()
	launch(
		component === "dialog"
			? BrowserHost.mount(Host, {}, root, { head: false })
			: component === "tooltip"
				? BrowserHost.mount(TooltipHost, {}, root, { head: false })
				: BrowserHost.mount(PopoverHost, {}, root, { head: false }),
	)
	return root
}

afterEach(async () => {
	await Effect.runPromise(Effect.forEach(launched.splice(0), Fiber.interrupt, { discard: true }))
	document.body.replaceChildren()
	document.body.removeAttribute("style")
})

const byId = (id: string) => document.getElementById(id)
const press = (target: Element, key: string) =>
	target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }))

describe("dialog in the browser", () => {
	test("opens into <body>, locks scroll, moves and traps focus; Escape closes and hands focus back", async () => {
		const root = start("dialog")
		await vi.waitFor(() => expect(byId("rename-trigger")).not.toBeNull())
		const trigger = byId("rename-trigger")
		trigger?.focus()
		trigger?.click()
		await vi.waitFor(() => expect(byId("rename-popup")?.hasAttribute("data-starting-style")).toBe(false))
		// Lifted above the page where it was drawn: the renderer still owns it.
		const portal = byId("rename-portal")
		expect(root.contains(portal)).toBe(true)
		expect(portal?.matches(":popover-open")).toBe(true)
		expect(document.body.style.overflow).toBe("hidden")
		expect(byId("outside")?.getAttribute("aria-hidden")).toBe("true")
		expect(document.activeElement?.id).toBe("name")

		// The guard after the popup wraps focus to its first control, the one before to its last.
		const guards = portal?.querySelectorAll<HTMLElement>("[data-base-ui-focus-guard]") ?? []
		guards[1]?.focus()
		expect(document.activeElement?.id).toBe("name")
		guards[0]?.focus()
		expect(document.activeElement?.getAttribute("aria-label")).toBe("Close")

		press(document.activeElement ?? document.body, "Escape")
		await vi.waitFor(() => expect(byId("rename-portal")).toBeNull())
		expect(document.body.style.overflow).toBe("")
		expect(byId("outside")?.hasAttribute("aria-hidden")).toBe(false)
		expect(document.activeElement).toBe(byId("rename-trigger"))
	})

	test("typing re-renders the page and the dialog: the portal stays lifted and keeps its field", async () => {
		const root = start("dialog")
		await vi.waitFor(() => expect(byId("rename-trigger")).not.toBeNull())
		byId("rename-trigger")?.click()
		await vi.waitFor(() => expect(byId("name")).not.toBeNull())
		const input = document.querySelector<HTMLInputElement>("#name")
		expect(input).not.toBeNull()
		if (input !== null) input.value = "Checkout"
		input?.dispatchEvent(new Event("input", { bubbles: true }))
		await vi.waitFor(() => expect(byId("outside")?.textContent).toBe("Name: Checkout"))
		expect(byId("rename-portal")?.matches(":popover-open")).toBe(true)
		expect(byId("name")).toBe(input)
		expect(root.contains(byId("rename-portal"))).toBe(true)
	})

	test("a press outside the popup and the Cancel button each close it", async () => {
		start("dialog")
		await vi.waitFor(() => expect(byId("rename-trigger")).not.toBeNull())
		byId("rename-trigger")?.click()
		await vi.waitFor(() => expect(byId("rename-popup")?.hasAttribute("data-open")).toBe(true))
		// Presses reach the scrim that covers the page.
		const backdrop = document.querySelector("[data-slot=dialog-backdrop]")
		backdrop?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))
		await vi.waitFor(() => expect(byId("rename-portal")).toBeNull())

		byId("rename-trigger")?.click()
		await vi.waitFor(() => expect(byId("cancel")).not.toBeNull())
		byId("cancel")?.click()
		await vi.waitFor(() => expect(byId("rename-portal")).toBeNull())
	})
})

const TooltipHost = Html.component({
	name: "TooltipHost",
	model: Schema.Struct({}),
	message: Schema.Never,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) =>
		h.main.children(
			Tooltip(h, {
				props: { id: "copy", openDelayMs: 0 },
				view: (tooltip) =>
					h.div.children(
						tooltip.trigger(h.button).children("Copy"),
						TooltipPortal(h, tooltip)?.children("Copy the trace id") ?? h.text(""),
					),
			}),
		),
})

test("Escape from a control with its own keydown handler still closes the dialog", async () => {
	start("dialog")
	await vi.waitFor(() => expect(byId("rename-trigger")).not.toBeNull())
	byId("rename-trigger")?.click()
	await vi.waitFor(() => expect(byId("toggle")).not.toBeNull())
	const toggle = byId("toggle")
	toggle?.focus()
	press(toggle ?? document.body, "Escape")
	await vi.waitFor(() => expect(byId("rename-portal")).toBeNull())
})

describe("tooltip in the browser", () => {
	test("keyboard focus opens it in the top layer, placed by the trigger; Escape closes it", async () => {
		start("tooltip")
		await vi.waitFor(() => expect(byId("copy-trigger")).not.toBeNull())
		const trigger = byId("copy-trigger")
		// Focus from a key press matches :focus-visible.
		press(document.body, "Tab")
		trigger?.focus()
		await vi.waitFor(() => expect(byId("copy-popup")).not.toBeNull())
		await vi.waitFor(() => expect(byId("copy-portal")?.matches(":popover-open")).toBe(true))
		const positioner = document.querySelector<HTMLElement>("[data-slot=tooltip-positioner]")
		await vi.waitFor(() => expect(positioner?.style.getPropertyValue("--anchor-width")).not.toBe(""))
		press(trigger ?? document.body, "Escape")
		await vi.waitFor(() => expect(byId("copy-portal")).toBeNull())
	})

	test("Escape closes a tooltip the pointer opened, with focus elsewhere on the page", async () => {
		start("tooltip")
		await vi.waitFor(() => expect(byId("copy-trigger")).not.toBeNull())
		const trigger = byId("copy-trigger")
		trigger?.dispatchEvent(new PointerEvent("pointerenter", { bubbles: false }))
		await vi.waitFor(() => expect(byId("copy-portal")?.matches(":popover-open")).toBe(true))
		expect(document.activeElement).toBe(document.body)
		press(document.body, "Escape")
		await vi.waitFor(() => expect(byId("copy-portal")).toBeNull())
	})
})

const PopoverHostMessage = UiSchema.TaggedEnum({ RequestedOpen: {}, RequestedClose: {} })

const PopoverHost = Html.component({
	name: "PopoverHost",
	model: Schema.Struct({ open: Schema.Boolean }),
	message: PopoverHostMessage,
}).make({
	init: () => ({ open: false }),
	update: {
		RequestedOpen: ($) => $.evolve({ open: true }),
		RequestedClose: ($) => $.evolve({ open: false }),
	},
	view: (h, model) =>
		h.main.children(
			h.p.attr("id", "elsewhere").children("Elsewhere"),
			Popover(h, {
				props: { id: "filters", open: model.open, initialFocus: "first-tabbable" },
				onEmit: {
					RequestedOpen: () => PopoverHostMessage.RequestedOpen(),
					RequestedClose: () => PopoverHostMessage.RequestedClose(),
				},
				view: (popover) =>
					h.div.children(
						PopoverWithTrigger(
							h,
							popover,
							popover.trigger(h.button).children("Filters"),
							PopoverPortal(h, popover, { ariaLabel: "Filters" }).children(
								popover.close(h.button.attr("id", "done")).children("Done"),
							),
						),
					),
			}),
		),
})

describe("popover in the browser", () => {
	test("placed under its trigger; the trigger toggles it, a press elsewhere closes it", async () => {
		start("popover")
		await vi.waitFor(() => expect(byId("filters-trigger")).not.toBeNull())
		byId("filters-trigger")?.click()
		await vi.waitFor(() => expect(byId("filters-popup")?.hasAttribute("data-starting-style")).toBe(false))
		expect(byId("filters-portal")?.matches(":popover-open")).toBe(true)
		expect(document.activeElement?.id).toBe("done")
		const positioner = document.querySelector<HTMLElement>("[data-slot=popover-positioner]")
		await vi.waitFor(() => expect(positioner?.style.getPropertyValue("--anchor-width")).not.toBe(""))
		const trigger = byId("filters-trigger")?.getBoundingClientRect()
		const popup = byId("filters-popup")?.getBoundingClientRect()
		expect((popup?.top ?? 0) >= (trigger?.bottom ?? 0)).toBe(true)

		// A press on the trigger is not a press outside: the click toggles it closed once.
		byId("filters-trigger")?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))
		byId("filters-trigger")?.click()
		await vi.waitFor(() => expect(byId("filters-portal")).toBeNull())
		expect(document.activeElement).toBe(byId("filters-trigger"))

		byId("filters-trigger")?.click()
		await vi.waitFor(() => expect(byId("done")).not.toBeNull())
		byId("elsewhere")?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))
		await vi.waitFor(() => expect(byId("filters-portal")).toBeNull())
	})
})
