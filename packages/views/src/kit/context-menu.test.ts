// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import { type Html as EffectHtml, Html, HtmlCommand } from "@effect/ui/html"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Effect, type Scope } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import { parityDifference } from "../parity/render"
import * as FoldkitContextMenu from "../ui/context-menu"
import * as FoldkitContextMenuView from "../ui/context-menu-view"
import {
	ContextMenu,
	ContextMenuEvents,
	ContextMenuMessage,
	type ContextMenuModel,
	type ContextMenuParts,
	MountContextMenu,
	MountContextSubmenu,
	WaitContextTypeahead,
} from "./ContextMenu"
import { type ContextMenuEntry, ContextMenuIdleTrigger, ContextMenuView } from "./ContextMenuView"
import { isMounted, type TransitionState } from "./popup-transition"

const foldkitEntries = (h: HtmlBuilder<unknown>): ReadonlyArray<FoldkitContextMenuView.Entry> => [
	{ _tag: "Item", label: "Filter by service", shortcut: "F" },
	{ _tag: "Item", label: "Copy id", content: [h.b([], ["Copy"]), " id"] },
	{ _tag: "Item", label: "Pin", isDisabled: true },
	{ _tag: "Separator" },
	{
		_tag: "Submenu",
		content: [h.span([], ["Open in"])],
		className: "w-48",
		entries: [
			{ _tag: "Item", label: "Logs", shortcut: "L" },
			{ _tag: "Item", label: "Metrics", isDisabled: true },
		],
	},
	{ _tag: "Item", label: "Hide span", variant: "destructive" },
]

const effectEntries = (h: EffectHtml.H<unknown>): ReadonlyArray<ContextMenuEntry<unknown>> => [
	{ _tag: "Item", label: "Filter by service", shortcut: "F" },
	{ _tag: "Item", label: "Copy id", content: [h.b.children("Copy"), " id"] },
	{ _tag: "Item", label: "Pin", isDisabled: true },
	{ _tag: "Separator" },
	{
		_tag: "Submenu",
		content: [h.span.children("Open in")],
		className: "w-48",
		entries: [
			{ _tag: "Item", label: "Logs", shortcut: "L" },
			{ _tag: "Item", label: "Metrics", isDisabled: true },
		],
	},
	{ _tag: "Item", label: "Hide span", variant: "destructive" },
]

type State = Readonly<{
	isOpen: boolean
	transition: TransitionState
	highlighted: number | null
	submenu: number | null
	subHighlighted: number | null
}>

const STATES: ReadonlyArray<State> = [
	{ isOpen: false, transition: "Idle", highlighted: null, submenu: null, subHighlighted: null },
	{ isOpen: true, transition: "EnterStart", highlighted: null, submenu: null, subHighlighted: null },
	{ isOpen: true, transition: "Idle", highlighted: 1, submenu: null, subHighlighted: null },
	{ isOpen: true, transition: "Idle", highlighted: 4, submenu: 4, subHighlighted: 0 },
	{ isOpen: false, transition: "LeaveAnimating", highlighted: null, submenu: null, subHighlighted: null },
]

const foldkitModel = (state: State): FoldkitContextMenu.Model => {
	const base = FoldkitContextMenu.init("cm", { isOpen: state.isOpen, point: { x: 10, y: 20 } })
	return {
		...base,
		highlighted: state.highlighted,
		submenu: state.submenu,
		subHighlighted: state.subHighlighted,
		animation: { ...base.animation, isShowing: state.isOpen, transitionState: state.transition },
	}
}

/** A part that adds nothing: the parts carry handlers, refs and mounts, never markup. */
const inert = <B extends View.PartTarget<string>>(
	builder: B,
	..._args: ReadonlyArray<unknown>
): ReturnType<B["attr"]> => builder.attr("data-inert-part", undefined)

const partsAt = (state: State): ContextMenuParts => {
	const model: ContextMenuModel = {
		isOpen: state.isOpen,
		transition: state.transition,
		transitionGeneration: 0,
		side: "right",
		align: "start",
		point: { x: 10, y: 20 },
		highlighted: state.highlighted,
		submenu: state.submenu,
		subHighlighted: state.subHighlighted,
		typeahead: "",
		typeaheadGeneration: 0,
	}
	return {
		id: "cm",
		isOpen: model.isOpen,
		isVisible: isMounted(model),
		highlighted: model.highlighted,
		submenu: model.submenu,
		subHighlighted: model.subHighlighted,
		model,
		trigger: inert,
		portal: inert,
		popup: inert,
		item: inert,
		subTrigger: inert,
		subPortal: inert,
		subItem: inert,
	}
}

describe("context menu parity", () => {
	it("every entry kind, closed, opening, open, highlighted, with its submenu and leaving", async () => {
		for (const state of STATES) {
			expect(
				await parityDifference(
					(h) =>
						h.submodel({
							slotId: "cm",
							model: foldkitModel(state),
							view: FoldkitContextMenuView.view,
							viewInputs: {
								entries: foldkitEntries(h),
								triggerClassName: "block",
								triggerContent: ["Right-click a span"],
								className: "w-56",
							},
							toParentMessage: (message) => message,
						}),
					(h) =>
						ContextMenuView(h, partsAt(state), {
							entries: effectEntries(h),
							triggerClassName: "block",
							triggerContent: ["Right-click a span"],
							className: "w-56",
						}),
				),
			).toBeNull()
		}
	})

	it("the idle trigger", async () => {
		expect(
			await parityDifference(
				(h) => FoldkitContextMenuView.idleTrigger(h, { className: "flex" }, [h.span([], ["Row"])]),
				(h) => ContextMenuIdleTrigger(h, { className: "flex" }, [h.span.children("Row")]),
			),
		).toBeNull()
	})
})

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
		.resolve(HtmlCommand.WaitForPaint, undefined)
		.resolve(HtmlCommand.WaitForAnimations, FOUND),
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
					.resolve(HtmlCommand.WaitForPaint, undefined)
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
					.resolve(HtmlCommand.WaitForPaint, undefined)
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
					.resolve(HtmlCommand.WaitForPaint, undefined)
					.resolve(HtmlCommand.WaitForAnimations, FOUND)
					.fire(area, "contextmenu", { x: 30, y: 40, button: 2 })
					.expectMount(MOUNT)
					.resolve(HtmlCommand.WaitForPaint, undefined)
					.resolve(HtmlCommand.WaitForAnimations, FOUND)
					.mounted(MountContextMenu, ContextMenuMessage.PressedOutside())
					.expect(menu)
					.toHaveAttribute("data-closed", "")
					.resolve(HtmlCommand.WaitForPaint, undefined)
					.resolve(HtmlCommand.WaitForAnimations, FOUND)
			}),
		))
})
