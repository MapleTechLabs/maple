// @effect-diagnostics experimentalApiUsage:off
import { Html, HtmlCommand } from "effect/ui/html"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Effect, Option, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import {
	ContextMenu,
	ContextMenuEvents,
	ContextMenuMessage,
	type ContextMenuModel,
	contextMenuStep,
	MountContextMenu,
	MountContextSubmenu,
	WaitContextTypeahead,
} from "./ContextMenu"
import { type ContextMenuEntry, ContextMenuView } from "./ContextMenuView"
import { initPresence } from "./presence"

const ENTRIES: ReadonlyArray<ContextMenuEntry<never>> = [
	{ _tag: "Item", label: "Filter by service", shortcut: "F" },
	{ _tag: "Item", label: "Exclude service" },
	{ _tag: "Separator" },
	{ _tag: "Item", label: "Pin", isDisabled: true },
	{ _tag: "Submenu", content: ["Open in"], entries: [{ _tag: "Item", label: "Logs" }] },
	{ _tag: "Item", label: "Hide span", variant: "destructive" },
]

const scene = HtmlScene.make(
	ContextMenu,
	{ id: "cm" },
	{
		elements: Html,
		view: (menu, h) =>
			ContextMenuView(h, menu, { entries: ENTRIES, triggerContent: ["Right-click a span"] }),
	},
)

/** Runs a scene: its `expect`, `emitted`, `resolve` and `expectMount` steps are the assertions. */
const expectSteps = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const area = Locator.attr("data-slot", "context-menu-trigger")
const menu = Locator.attr("data-slot", "context-menu-content")
const highlighted = Locator.attr("data-highlighted")
const FOUND = { found: true }
const MOUNT = MountContextMenu({ id: "cm", point: { x: 30, y: 40 } })

const opened = Effect.map(scene, (s) =>
	s
		.fire(area, "contextmenu", { x: 30, y: 40, button: 2 })
		.expectMount(MOUNT)
		.resolve(HtmlCommand.WaitForPaint, undefined),
)

describe("context menu scene", () => {
	it("a right-click opens the menu at the pointer, on the right, with nothing highlighted", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* opened
				s.expect(area)
					.toHaveAttributes({ "data-popup-open": "", "data-pressed": "" })
					.expect(menu)
					.toHaveAttributes({ "data-side": "right", "data-align": "start", "data-open": "" })
					.expect(highlighted)
					.toBeAbsent()
			}),
		))

	it("arrows skip the separator and the disabled item and wrap; Enter picks and closes", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* opened
				s.keydown(menu, "ArrowDown")
					.resolve(HtmlCommand.Focus, FOUND)
					.keydown(menu, "ArrowDown")
					.resolve(HtmlCommand.Focus, FOUND)
					.keydown(menu, "ArrowDown")
					.resolve(HtmlCommand.Focus, FOUND)
					.expect(highlighted)
					.toHaveAttribute("id", "cm-item-4")
					.keydown(menu, "ArrowDown")
					.resolve(HtmlCommand.Focus, FOUND)
					.keydown(menu, "ArrowDown")
					.resolve(HtmlCommand.Focus, FOUND)
					.expect(highlighted)
					.toHaveAttribute("id", "cm-item-0")
					.keydown(menu, "End")
					.resolve(HtmlCommand.Focus, FOUND)
					.keydown(menu, "Enter")
					.emitted(ContextMenuEvents.SelectedItem({ index: 5 }))
					.expect(menu)
					.toHaveAttribute("data-ending-style", "")
					.resolve(HtmlCommand.WaitForAnimations, FOUND)
					.expect(menu)
					.toBeAbsent()
			}),
		))

	it("typeahead highlights an enabled item by its label", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* opened
				s.keydown(menu, "h")
					.resolve(HtmlCommand.Focus, FOUND)
					.resolve(WaitContextTypeahead, ContextMenuMessage.ElapsedTypeahead({ generation: 1 }))
					.expect(highlighted)
					.toHaveAttribute("id", "cm-item-5")
					// The disabled Pin is not a match.
					.keydown(menu, "p")
					.expectNone()
					.expect(highlighted)
					.toHaveAttribute("id", "cm-item-5")
			}),
		))

	it("hovering the submenu trigger opens its submenu; a click there picks from it", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* opened
				s.fire(Locator.attr("id", "cm-item-4"), "pointermove")
					.expectMount(MountContextSubmenu({ id: "cm", triggerId: "cm-item-4" }))
					.expect(Locator.attr("id", "cm-item-4"))
					.toHaveAttributes({
						"aria-expanded": "true",
						"data-popup-open": "",
						"data-highlighted": "",
					})
					.click(HtmlLocator.role("menuitem", { name: "Logs" }))
					.emitted(ContextMenuEvents.SelectedSubItem({ submenu: 4, index: 0 }))
					.resolve(HtmlCommand.WaitForAnimations, FOUND)
			}),
		))

	it("Escape closes the menu, and so does a press outside", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* opened
				s.keydown(menu, "Escape")
					.expect(area)
					.toHaveAttribute("data-popup-open", false)
					.resolve(HtmlCommand.WaitForAnimations, FOUND)
					.fire(area, "contextmenu", { x: 30, y: 40, button: 2 })
					.expectMount(MOUNT)
					.resolve(HtmlCommand.WaitForPaint, undefined)
					.mounted(MountContextMenu, ContextMenuMessage.PressedOutside())
					.expect(menu)
					.toHaveAttribute("data-closed", "")
					.resolve(HtmlCommand.WaitForAnimations, FOUND)
			}),
		))
})

describe("context menu keys on a submenu trigger", () => {
	const entries = [
		{ isEnabled: true, label: "Copy" },
		{ isEnabled: true, isSubmenu: true },
	]
	const at = (highlighted: number): ContextMenuModel => ({
		...initPresence(true),
		side: "right",
		align: "start",
		point: { x: 0, y: 0 },
		highlighted,
		submenu: null,
		subHighlighted: null,
		typeahead: "",
		typeaheadGeneration: 0,
	})

	it.each(["Enter", " ", "ArrowRight"])("%j opens the submenu and picks nothing", (key) => {
		const model = at(1)
		const next = contextMenuStep(model, ContextMenuMessage.PressedMenuKey({ key, entries }))
		expect(next.model.submenu).toBe(1)
		expect(next.event._tag).toBe("None")
	})

	it("ArrowRight on a plain item does nothing; Enter still picks it", () => {
		const model = at(0)
		const right = contextMenuStep(
			model,
			ContextMenuMessage.PressedMenuKey({ key: "ArrowRight", entries }),
		)
		expect(right.event._tag).toBe("None")
		expect(right.model.submenu).toBeNull()
		const enter = contextMenuStep(model, ContextMenuMessage.PressedMenuKey({ key: "Enter", entries }))
		expect(enter.event).toEqual(Option.some(ContextMenuEvents.SelectedItem({ index: 0 })))
	})
})
