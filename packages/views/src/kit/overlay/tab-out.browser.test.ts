import { UiSchema } from "effect/ui"
import { BrowserHost, Html } from "effect/ui/html"
import { Effect, Fiber, Layer, Schema } from "effect"
import { afterEach, describe, expect, test, vi } from "vitest"
import { userEvent } from "vitest/browser"
import { Dialog } from "../Dialog"
import { DialogPortal, DialogTitle } from "../DialogView"
import { Menu } from "../Menu"
import { type MenuEntry, MenuView } from "../MenuView"
import { Popover, PopoverPortal, PopoverWithTrigger } from "../Popover"
import { Select, type SelectEntry, SelectView } from "../Select"

// Keyboard dismissal of anchored popups in Chromium, with real key presses: Tab past an edge closes
// the popup and returns to its trigger, alone and inside another popup; so does a stray Escape.

const HostMessage = UiSchema.TaggedEnum({
	SetDialog: { open: Schema.Boolean },
	SetPopover: { open: Schema.Boolean },
	Ignored: {},
})

const OPTIONS: ReadonlyArray<SelectEntry> = [
	{ _tag: "Item", item: { value: "low", label: "Low" } },
	{ _tag: "Item", item: { value: "high", label: "High" } },
]

const ENTRIES: ReadonlyArray<MenuEntry<typeof HostMessage.Type>> = [
	{ _tag: "Item", value: "edit", label: "Edit" },
	{
		_tag: "Submenu",
		value: "move",
		label: "Move to",
		entries: [{ _tag: "Item", value: "top", label: "Top" }],
	},
]

const selectIn = (h: Html.H<typeof HostMessage.Type>, id: string) =>
	Select(h, {
		key: id,
		props: { id, value: "low", entries: OPTIONS },
		onEmit: () => HostMessage.Ignored(),
		view: (select) => h.div.children(SelectView(h, select, { entries: OPTIONS, ariaLabel: id })),
	})

const Host = Html.component({
	name: "TabOutHost",
	model: Schema.Struct({ dialog: Schema.Boolean, popover: Schema.Boolean }),
	message: HostMessage,
}).make({
	init: () => ({ dialog: false, popover: false }),
	update: {
		SetDialog: ($, { open }) => $.evolve({ dialog: open }),
		SetPopover: ($, { open }) => $.evolve({ popover: open }),
		Ignored: ($) => $.model,
	},
	view: (h, model) =>
		h.main.children(
			selectIn(h, "page"),
			Menu(h, {
				props: { id: "menu" },
				onEmit: () => HostMessage.Ignored(),
				view: (menu) =>
					MenuView(h, menu, {
						entries: ENTRIES,
						toView: ({ trigger, withTrigger }) =>
							h.div.children(
								withTrigger(trigger(h.button.attr("id", "menu-trigger").children("Actions"))),
							),
					}),
			}),
			Popover(h, {
				key: "popover",
				props: { id: "popover", open: model.popover },
				onEmit: {
					RequestedOpen: () => HostMessage.SetPopover({ open: true }),
					RequestedClose: () => HostMessage.SetPopover({ open: false }),
				},
				view: (popover) =>
					h.div.children(
						PopoverWithTrigger(
							h,
							popover,
							popover.trigger(h.button).children("Filter"),
							PopoverPortal(h, popover).children(selectIn(h, "inpopover")),
						),
					),
			}),
			Dialog(h, {
				key: "dialog",
				props: { id: "dialog", kind: "dialog", open: model.dialog },
				onEmit: {
					RequestedOpen: () => HostMessage.SetDialog({ open: true }),
					RequestedClose: () => HostMessage.SetDialog({ open: false }),
				},
				view: (dialog) =>
					h.div.children(
						dialog.trigger(h.button).children("Edit"),
						DialogPortal(h, dialog)?.children(
							DialogTitle(h, "dialog", "dialog").children("Edit"),
							h.input.attrs({ id: "first" }),
							selectIn(h, "indialog"),
							h.input.attrs({ id: "last" }),
						) ?? h.text(""),
					),
			}),
			h.button.attrs({ id: "after" }).children("After"),
		),
})

const launched: Array<Fiber.Fiber<unknown, unknown>> = []

afterEach(async () => {
	await Effect.runPromise(Effect.forEach(launched.splice(0), Fiber.interrupt, { discard: true }))
	document.body.replaceChildren()
	document.body.removeAttribute("style")
})

const byId = (id: string) => document.getElementById(id)
const focusedId = () => document.activeElement?.id

const start = async () => {
	const root = document.createElement("div")
	document.body.append(root)
	launched.push(Effect.runFork(Layer.launch(BrowserHost.mount(Host, {}, root, { head: false }))))
	await vi.waitFor(() => expect(byId("after")).not.toBeNull())
}

/** Opens the popup of `id` by its trigger, and waits until focus is inside it. */
const open = async (id: string) => {
	byId(`${id}-trigger`)?.focus()
	byId(`${id}-trigger`)?.click()
	await vi.waitFor(() => expect(byId(`${id}-portal`)?.contains(document.activeElement)).toBe(true))
}

const closed = (id: string) => vi.waitFor(() => expect(byId(`${id}-portal`)).toBeNull())

describe("Tab past a popup's edge", () => {
	test.each(["page", "menu"])("closes %s and returns focus to its trigger", async (id) => {
		await start()
		await open(id)
		await userEvent.keyboard("{Tab}")
		expect(focusedId()).toBe(`${id}-trigger`)
		await closed(id)
		expect(focusedId()).toBe(`${id}-trigger`)
		await open(id)
		await userEvent.keyboard("{Shift>}{Tab}{/Shift}")
		await closed(id)
		expect(focusedId()).toBe(`${id}-trigger`)
	})

	test("from a submenu closes the whole menu", async () => {
		await start()
		await open("menu")
		await userEvent.keyboard("{ArrowDown}{ArrowDown}{ArrowRight}")
		await vi.waitFor(() => expect(document.activeElement?.textContent).toBe("Top"))
		await userEvent.keyboard("{Tab}")
		await closed("menu")
		expect(focusedId()).toBe("menu-trigger")
	})

	test.each(["dialog", "popover"])("closes a select in a %s, which stays open", async (outer) => {
		await start()
		await open(outer)
		await open(`in${outer}`)
		await userEvent.keyboard("{Tab}")
		await closed(`in${outer}`)
		expect(focusedId()).toBe(`in${outer}-trigger`)
		expect(byId(`${outer}-popup`)?.hasAttribute("data-open")).toBe(true)
	})

	test("Tab goes on from the trigger, and closes the popover around a select at its own edge", async () => {
		await start()
		await open("popover")
		await userEvent.keyboard("{Tab}")
		expect(focusedId()).toBe("inpopover-trigger")
		await userEvent.keyboard("{Tab}")
		await closed("popover")
		expect(focusedId()).toBe("popover-trigger")
		await open("dialog")
		byId("indialog-trigger")?.focus()
		await userEvent.keyboard("{Tab}")
		expect(focusedId()).toBe("last")
	})
})

describe("Escape with focus lost to the page", () => {
	test("closes the select first, then the dialog around it", async () => {
		await start()
		await open("dialog")
		await open("indialog")
		if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
		await userEvent.keyboard("{Escape}")
		await closed("indialog")
		expect(byId("dialog-popup")?.hasAttribute("data-open")).toBe(true)
		await userEvent.keyboard("{Escape}")
		await closed("dialog")
	})

	test.each(["page", "menu", "popover"])("closes %s", async (id) => {
		await start()
		await open(id)
		if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
		await userEvent.keyboard("{Escape}")
		await closed(id)
		expect(byId(`${id}-portal`)).toBeNull()
	})
})
