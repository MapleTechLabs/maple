// @effect-diagnostics experimentalApiUsage:off
import { Html, HtmlCommand } from "@effect/ui/html"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Effect, Option, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import {
	Menu,
	MenuEvents,
	MenuMessage,
	MountMenu,
	MountSubmenu,
	typeaheadMatch,
	WaitSubmenuDelay,
	WaitTypeahead,
} from "./Menu"
import { type MenuEntry, MenuView } from "./MenuView"
import { Tooltip } from "./Tooltip"

const ENTRIES: ReadonlyArray<MenuEntry<never>> = [
	{ _tag: "Item", value: "edit", label: "Edit" },
	{
		_tag: "Submenu",
		value: "move",
		label: "Move to",
		entries: [
			{ _tag: "Item", value: "inbox", label: "Inbox" },
			{ _tag: "Item", value: "trash", label: "Trash", isDisabled: true },
			{ _tag: "Item", value: "done", label: "Done" },
		],
	},
	{ _tag: "Item", value: "export", label: "Export" },
	{ _tag: "Separator" },
	{ _tag: "Checkbox", value: "wrap", label: "Wrap lines", isChecked: false },
	{ _tag: "Item", value: "archive", label: "Archive", isDisabled: true },
	{ _tag: "Item", value: "delete", label: "Delete", variant: "destructive" },
]

const scene = HtmlScene.make(
	Menu,
	{ id: "m" },
	{
		elements: Html,
		view: (menu, h) =>
			MenuView(h, menu, {
				entries: ENTRIES,
				toView: ({ trigger, withTrigger }) =>
					h.div.children(withTrigger(trigger(h.button.children("Actions")))),
			}),
	},
)

/** Runs a scene: its `expect`, `emitted`, `resolve` and `expectMount` steps are the assertions. */
const expectSteps = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const trigger = HtmlLocator.role("button", { name: "Actions" })
const menu = Locator.attr("data-slot", "dropdown-menu-content")
const submenu = Locator.attr("data-slot", "dropdown-menu-sub-content")
const highlighted = Locator.attr("data-highlighted")
const row = (id: string) => Locator.attr("id", id)
const MOUNT = MountMenu({ id: "m", side: "bottom", align: "start", sideOffset: 4 })
const FOCUSED = { found: true }

/** Opens from the keyboard (ArrowDown on the trigger) with the first item highlighted, transition run. */
const openedByKeyboard = Effect.map(scene, (s) =>
	s.keydown(trigger, "ArrowDown").expectMount(MOUNT).resolve(HtmlCommand.WaitForPaint, undefined),
)

describe("menu scene", () => {
	it("a click opens the menu with nothing highlighted; Escape closes it and the exit plays out", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene
				s.click(trigger)
					.expect(trigger)
					.toHaveAttributes({
						"aria-expanded": "true",
						"data-popup-open": "",
						"aria-controls": "m-popup",
					})
					.expect(menu)
					.toHaveAttributes({ "data-open": "", "data-starting-style": "" })
					.expectMount(MOUNT)
					.resolve(HtmlCommand.WaitForPaint, undefined)
					.expect(menu)
					.toHaveAttribute("data-starting-style", false)
					.expect(highlighted)
					.toBeAbsent()
					.keydown(menu, "Escape")
					.expect(trigger)
					.toHaveAttributes({ "aria-expanded": "false", "data-popup-open": false })
					.expect(menu)
					.toHaveAttributes({ "data-closed": "", "data-ending-style": "" })
					.resolve(HtmlCommand.WaitForAnimations, FOCUSED)
					.expect(menu)
					.toBeAbsent()
			}),
		))

	it("ArrowDown opens on the first item, ArrowUp on the last; arrows wrap and Home/End jump", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* openedByKeyboard
				s.expect(highlighted).toHaveAttribute("id", "m-item-0").keydown(menu, "ArrowUp")
				// Focus follows the highlight, as Base UI's menu does.
				s.expectExact(HtmlCommand.Focus)
					.resolve(HtmlCommand.Focus, FOCUSED)
					.expect(highlighted)
					.toHaveAttribute("id", "m-item-5")
					.keydown(menu, "ArrowDown")
					.resolve(HtmlCommand.Focus, FOCUSED)
					.expect(highlighted)
					.toHaveAttribute("id", "m-item-0")
					.keydown(menu, "End")
					.resolve(HtmlCommand.Focus, FOCUSED)
					.expect(highlighted)
					.toHaveAttribute("id", "m-item-5")
					.keydown(menu, "Home")
					.check((current) => assert.isTrue(current.defaultPrevented))
					.resolve(HtmlCommand.Focus, FOCUSED)
					.expect(highlighted)
					.toHaveAttributes({ id: "m-item-0", tabindex: "0" })
					// Tab is not the menu's: its default stays.
					.keydown(menu, "Tab")
					.expectIgnored()
					.check((current) => assert.isFalse(current.defaultPrevented))
			}),
		))

	it("ArrowUp on the trigger opens on the last item", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene
				s.keydown(trigger, "ArrowUp")
					.expectMount(MOUNT)
					.resolve(HtmlCommand.WaitForPaint, undefined)
					.expect(highlighted)
					.toHaveAttribute("id", "m-item-5")
			}),
		))

	it("typeahead highlights the item whose label starts with what was typed", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* openedByKeyboard
				// "e" steps past the highlighted Edit to Export; "ex" stays there.
				s.keydown(menu, "e")
					.resolve(HtmlCommand.Focus, FOCUSED)
					.keepPending(WaitTypeahead)
					.expect(highlighted)
					.toHaveAttribute("id", "m-item-2")
					.keydown(menu, "x")
					.resolve(HtmlCommand.Focus, FOCUSED)
					.expect(highlighted)
					.toHaveAttribute("id", "m-item-2")
					// The first pause is stale (a key came after it); the second clears what was typed.
					.resolve(WaitTypeahead, MenuMessage.ElapsedTypeahead({ generation: 1 }))
					.resolve(WaitTypeahead, MenuMessage.ElapsedTypeahead({ generation: 2 }))
					.keydown(menu, "d")
					.resolve(HtmlCommand.Focus, FOCUSED)
					.resolve(WaitTypeahead, MenuMessage.ElapsedTypeahead({ generation: 3 }))
					.expect(highlighted)
					.toHaveAttribute("id", "m-item-5")
					.keydown(menu, "W")
					.resolve(HtmlCommand.Focus, FOCUSED)
					.resolve(WaitTypeahead, MenuMessage.ElapsedTypeahead({ generation: 4 }))
					.expect(highlighted)
					.toHaveAttribute("id", "m-item-3")
					// A key no label starts with leaves the highlight where it is.
					.keydown(menu, "q")
					.expectNone()
					.expect(highlighted)
					.toHaveAttribute("id", "m-item-3")
			}),
		))

	it("Enter on a disabled item does nothing; on an enabled one it picks it and closes", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* openedByKeyboard
				s.keydown(menu, "End")
					.resolve(HtmlCommand.Focus, FOCUSED)
					.keydown(menu, "ArrowUp")
					.resolve(HtmlCommand.Focus, FOCUSED)
					.expect(highlighted)
					.toHaveAttributes({ id: "m-item-4", "aria-disabled": "true" })
					.keydown(menu, "Enter")
					.expectNone()
					.expect(menu)
					.toHaveAttribute("data-open", "")
					.keydown(menu, "ArrowDown")
					.resolve(HtmlCommand.Focus, FOCUSED)
					.keydown(menu, "Enter")
					.emitted(MenuEvents.SelectedItem({ value: "delete" }))
					.expect(menu)
					.toHaveAttribute("data-ending-style", "")
					.resolve(HtmlCommand.WaitForAnimations, FOCUSED)
			}),
		))

	it("Space toggles a checkbox item, reports it and keeps the menu open", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* openedByKeyboard
				s.keydown(menu, "w")
					.resolve(HtmlCommand.Focus, FOCUSED)
					.resolve(WaitTypeahead, MenuMessage.ElapsedTypeahead({ generation: 1 }))
					.keydown(menu, " ")
					.emitted(MenuEvents.ToggledCheckbox({ value: "wrap" }))
					.expectNone()
					.expect(menu)
					.toHaveAttribute("data-open", "")
			}),
		))

	it("a click picks an item and closes; the backdrop closes without a pick", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene
				s.click(trigger)
					.expectMount(MOUNT)
					.resolve(HtmlCommand.WaitForPaint, undefined)
					.click(row("m-item-2"))
					.emitted(MenuEvents.SelectedItem({ value: "export" }))
					.resolve(HtmlCommand.WaitForAnimations, FOCUSED)
					.click(trigger)
					.expectMount(MOUNT)
					.resolve(HtmlCommand.WaitForPaint, undefined)
					.click(Locator.attr("data-base-ui-inert"))
					.expect(trigger)
					.toHaveAttribute("aria-expanded", "false")
					.resolve(HtmlCommand.WaitForAnimations, FOCUSED)
			}),
		))

	it("ArrowRight opens the submenu on its first item; ArrowLeft returns; Enter there picks and closes all", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* openedByKeyboard
				s.keydown(menu, "ArrowDown")
					.resolve(HtmlCommand.Focus, FOCUSED)
					.keydown(menu, "ArrowRight")
					.resolve(HtmlCommand.Focus, FOCUSED)
					.expectMount(MountSubmenu({ id: "m", index: 1 }))
					.expect(row("m-item-1"))
					.toHaveAttributes({ "aria-expanded": "true", "data-popup-open": "" })
					.expect(Locator.inside(submenu, highlighted))
					.toHaveAttribute("id", "m-sub-item-0")
					.keydown(submenu, "ArrowLeft")
					.resolve(HtmlCommand.Focus, FOCUSED)
					.expect(submenu)
					.toBeAbsent()
					.expect(highlighted)
					.toHaveAttribute("id", "m-item-1")
					.keydown(menu, "ArrowRight")
					.resolve(HtmlCommand.Focus, FOCUSED)
					.expectMount(MountSubmenu({ id: "m", index: 1 }))
					// The disabled item is reachable, but Enter on it does nothing.
					.keydown(submenu, "ArrowDown")
					.resolve(HtmlCommand.Focus, FOCUSED)
					.keydown(submenu, "Enter")
					.expectNone()
					.keydown(submenu, "ArrowDown")
					.resolve(HtmlCommand.Focus, FOCUSED)
					.keydown(submenu, "Enter")
					.emitted(MenuEvents.SelectedSubmenuItem({ submenu: "move", value: "done" }))
					.expect(submenu)
					.toBeAbsent()
					.resolve(HtmlCommand.WaitForAnimations, FOCUSED)
			}),
		))

	it("hovering the submenu trigger opens it after the delay; a stale delay is dropped", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* openedByKeyboard
				s.fire(row("m-item-1"), "pointerenter")
					.resolve(HtmlCommand.Focus, FOCUSED)
					.expectExact(WaitSubmenuDelay)
					// The pointer moves on before the delay ends: that hover is stale.
					.keepPending(WaitSubmenuDelay)
					.fire(row("m-item-2"), "pointerenter")
					.resolve(HtmlCommand.Focus, FOCUSED)
					.resolve(
						WaitSubmenuDelay,
						MenuMessage.ElapsedSubmenuDelay({ generation: 1, index: 1, value: "move" }),
					)
					.expect(submenu)
					.toBeAbsent()
					.fire(row("m-item-1"), "pointerenter")
					.resolve(HtmlCommand.Focus, FOCUSED)
					.resolve(
						WaitSubmenuDelay,
						MenuMessage.ElapsedSubmenuDelay({ generation: 3, index: 1, value: "move" }),
					)
					.expectMount(MountSubmenu({ id: "m", index: 1 }))
					.expect(submenu)
					.toExist()
					// Opened by the pointer: nothing in it is highlighted yet.
					.expect(Locator.inside(submenu, highlighted))
					.toBeAbsent()
					.fire(row("m-sub-item-0"), "pointerenter")
					.resolve(HtmlCommand.Focus, FOCUSED)
					.click(row("m-sub-item-0"))
					.emitted(MenuEvents.SelectedSubmenuItem({ submenu: "move", value: "inbox" }))
					.resolve(HtmlCommand.WaitForAnimations, FOCUSED)
			}),
		))

	it("the mount's placement flips the popup's side; its outside press closes the menu", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* scene
				s.click(trigger)
					.expectMount(MOUNT)
					.resolve(HtmlCommand.WaitForPaint, undefined)
					.mounted(MountMenu, MenuMessage.ChangedPlacement({ side: "top", align: "end" }))
					.expect(menu)
					.toHaveAttributes({ "data-side": "top", "data-align": "end" })
					.mounted(MountMenu, MenuMessage.PressedOutside())
					.expect(trigger)
					.toHaveAttribute("aria-expanded", "false")
					.resolve(HtmlCommand.WaitForAnimations, FOCUSED)
			}),
		))
})

/** A menu whose last item is off, with a tooltip that says why. */
const tooltipScene = HtmlScene.make(
	Menu,
	{ id: "m", initialOpen: true },
	{
		elements: Html,
		view: (menu, h) =>
			MenuView(h, menu, {
				entries: [
					{ _tag: "Item", value: "edit", label: "Edit" },
					{
						_tag: "Item",
						value: "archive",
						label: "Archive",
						isDisabled: true,
						tooltip: { content: ["Needs admin"] },
					},
				],
				toView: ({ trigger, withTrigger }) =>
					h.div.children(withTrigger(trigger(h.button.children("Actions")))),
			}),
	},
)

describe("a disabled item's tooltip", () => {
	const wrapper = Locator.attr("id", "m-item-1-tooltip")
	const popup = Locator.attr("data-slot", "tooltip-popup")
	it("the item's Tooltip draws its popup inside the item's wrapper while it is open", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* tooltipScene
				s.expectMount(MOUNT)
					.expect(popup)
					.toBeAbsent()
					.givenChild(Tooltip, "m-item-1-tooltip", {
						isOpen: true,
						isShowing: true,
						hoverGeneration: 1,
						triggerId: "m-item-1-tooltip",
						isPressingTrigger: false,
						placed: null,
					})
					.expect(wrapper)
					.toHaveAttribute("data-popup-open", "")
					.expect(Locator.inside(wrapper, popup))
					.toHaveText("Needs admin")
					.expect(popup)
					.toHaveAttribute("id", "m-item-tooltip-popup")
			}),
		))
})

describe("typeahead", () => {
	const labels = ["Edit", "Export", "Delete", "Duplicate"]
	it("matches what was typed from the highlight, and a repeated letter steps on", () => {
		assert.deepStrictEqual(typeaheadMatch(labels, null, "", "e"), { buffer: "e", index: Option.some(0) })
		assert.deepStrictEqual(typeaheadMatch(labels, 0, "", "e"), { buffer: "e", index: Option.some(1) })
		assert.deepStrictEqual(typeaheadMatch(labels, 0, "e", "x"), { buffer: "ex", index: Option.some(1) })
		assert.deepStrictEqual(typeaheadMatch(labels, 1, "ex", "z"), { buffer: "", index: Option.none() })
		assert.deepStrictEqual(typeaheadMatch(labels, 1, "ex", "d"), { buffer: "d", index: Option.some(2) })
		assert.deepStrictEqual(typeaheadMatch(labels, 2, "d", "u"), { buffer: "du", index: Option.some(3) })
	})
})

describe("menu scene: reportsOpen", () => {
	const reporting = HtmlScene.make(
		Menu,
		{ id: "m", reportsOpen: true },
		{
			elements: Html,
			view: (menu, h) =>
				MenuView(h, menu, {
					entries: ENTRIES,
					toView: ({ trigger, withTrigger }) =>
						h.div.children(withTrigger(trigger(h.button.children("Actions")))),
				}),
		},
	)

	it("reports each open and close, however it closes", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* reporting
				s.click(trigger)
					.emitted(MenuEvents.ChangedOpen({ open: true }))
					.expectMount(MOUNT)
					.resolve(HtmlCommand.WaitForPaint, undefined)
					.keydown(menu, "Escape")
					.emitted(MenuEvents.ChangedOpen({ open: false }))
					.resolve(HtmlCommand.WaitForAnimations, FOCUSED)
			}),
		))
})
