// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { UiSchema } from "@effect/ui"
import { BrowserHost, Html } from "@effect/ui/html"
import { Array as Arr, Effect, Fiber, Layer, Schema } from "effect"
import { afterEach, describe, expect, test, vi } from "vitest"
import { portalToBody } from "../ui/overlay/portal"
import { pinAboveOverlays } from "../ui/overlay/top-layer"
import { Dialog } from "./Dialog"
import { DialogPortal, DialogTitle } from "./DialogView"

// How overlays stack in Chromium: the app's toast region (pinned above overlays, as the kit `PortalToasts` mount does)
// stays above dialogs in the top layer, and a stray Escape closes the dialog opened last.

const DIALOGS = ["early", "late"] as const
type DialogId = (typeof DIALOGS)[number]

const HostMessage = UiSchema.TaggedEnum({
	Opened: { id: Schema.Literals(DIALOGS) },
	Closed: { id: Schema.Literals(DIALOGS) },
})

/** Two dialogs: `early` comes first in the document, `late` after it. */
const Host = Html.component({
	name: "OverlayStackHost",
	model: Schema.Struct({ early: Schema.Boolean, late: Schema.Boolean }),
	message: HostMessage,
}).make({
	init: () => ({ early: false, late: false }),
	update: {
		Opened: ($, { id }) => $.evolve(id === "early" ? { early: true } : { late: true }),
		Closed: ($, { id }) => $.evolve(id === "early" ? { early: false } : { late: false }),
	},
	view: (h, model) =>
		h.main.children(
			...Arr.map(DIALOGS, (id: DialogId) =>
				Dialog(h, {
					key: id,
					props: { id, kind: "dialog", open: model[id] },
					onEmit: {
						RequestedOpen: () => HostMessage.Opened({ id }),
						RequestedClose: () => HostMessage.Closed({ id }),
					},
					view: (dialog) =>
						h.div.children(
							dialog.trigger(h.button).children(`Open ${id}`),
							DialogPortal(h, dialog)?.children(DialogTitle(h, "dialog", id).children(id)) ??
								h.text(""),
						),
				}),
			),
		),
})

const launched: Array<Fiber.Fiber<unknown, unknown>> = []
const run = (effect: Effect.Effect<unknown>) => {
	launched.push(Effect.runFork(effect))
}

afterEach(async () => {
	await Effect.runPromise(Effect.forEach(launched.splice(0), Fiber.interrupt, { discard: true }))
	document.body.replaceChildren()
	document.body.removeAttribute("style")
})

const byId = (id: string) => document.getElementById(id)

const start = () => {
	const root = document.createElement("div")
	document.body.append(root)
	run(Layer.launch(BrowserHost.mount(Host, {}, root, { head: false })))
}

const open = async (id: DialogId) => {
	byId(`${id}-trigger`)?.click()
	await vi.waitFor(() => expect(byId(`${id}-popup`)?.hasAttribute("data-starting-style")).toBe(false))
}

/** A region at the bottom right with one toast, as the shell draws it (the styles inline). */
const toastRegion = (id: string) => {
	const region = document.createElement("div")
	region.setAttribute("data-base-ui-portal", "")
	region.setAttribute("data-slot", "toast-portal")
	region.id = `${id}-portal`
	const toast = document.createElement("div")
	toast.id = id
	toast.textContent = "Saved"
	toast.style.cssText = "position: fixed; right: 16px; bottom: 16px; width: 240px; height: 64px"
	region.append(toast)
	document.body.append(region)
	return region
}

/** Pins `region` above overlays, as the kit `PortalToasts` mount does, until the test ends. */
const mountToasts = (region: Element) =>
	run(Effect.scoped(Effect.andThen(pinAboveOverlays(region), Effect.never)))

/** Whether `id` is what a pointer at its centre would hit. */
const isTopmost = (id: string): boolean => {
	const element = byId(id)
	if (element === null) return false
	const box = element.getBoundingClientRect()
	const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
	return hit !== null && element.contains(hit)
}

describe("toasts over native overlays", () => {
	test("a toast region mounted before a dialog opens stays above it", async () => {
		start()
		await vi.waitFor(() => expect(byId("early-trigger")).not.toBeNull())
		mountToasts(toastRegion("toast"))
		// Not pinned: a plain portal at the same spot, which the dialog covers.
		run(Effect.scoped(Effect.andThen(portalToBody(toastRegion("plain")), Effect.never)))
		await vi.waitFor(() => expect(byId("toast-portal")?.matches(":popover-open")).toBe(true))
		await open("early")
		expect(byId("early-portal")?.matches(":popover-open")).toBe(true)
		expect(isTopmost("plain")).toBe(false)
		expect(isTopmost("toast")).toBe(true)
		// A second dialog opened above the first: the toast is still on top.
		await open("late")
		expect(isTopmost("toast")).toBe(true)
	})

	test("a toast raised while a dialog is open shows above it", async () => {
		start()
		await vi.waitFor(() => expect(byId("late-trigger")).not.toBeNull())
		await open("late")
		mountToasts(toastRegion("toast"))
		await vi.waitFor(() => expect(isTopmost("toast")).toBe(true))
	})
})

describe("a stray Escape", () => {
	test("closes the dialog opened last, not the one last in the document", async () => {
		start()
		await vi.waitFor(() => expect(byId("late-trigger")).not.toBeNull())
		await open("late")
		await open("early")
		// Focus falls to <body>, outside every portal (the focused control re-rendered away).
		if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
		const escape = () =>
			document.body.dispatchEvent(
				new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
			)
		escape()
		await vi.waitFor(() => expect(byId("early-portal")).toBeNull())
		expect(byId("late-portal")).not.toBeNull()
		escape()
		await vi.waitFor(() => expect(byId("late-portal")).toBeNull())
	})

	test("passes over a dialog that is closing to the open one under it", async () => {
		start()
		await vi.waitFor(() => expect(byId("late-trigger")).not.toBeNull())
		await open("late")
		await open("early")
		// `early` was opened last but is playing its exit, as a dialog does while it closes.
		byId("early-portal")?.querySelector("[role=dialog]")?.setAttribute("data-ending-style", "")
		if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
		document.body.dispatchEvent(
			new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
		)
		await vi.waitFor(() => expect(byId("late-portal")).toBeNull())
	})
})
