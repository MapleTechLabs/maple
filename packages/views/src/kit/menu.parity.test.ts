// @effect-diagnostics experimentalApiUsage:off
import { type Html as EffectHtml, Html } from "@effect/ui/html"
import type { View } from "@effect/ui"
import type { Html as FoldkitHtml, HtmlBuilder } from "foldkit/html"
import { Layer, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { componentHtml, firstDifference, foldkitHtml, parityDifference } from "../parity/render"
import * as FoldkitMenu from "../ui/menu"
import * as FoldkitMenuView from "../ui/menu-view"
import { rowActionsMenu } from "../ui/row-actions-menu"
import type { MenuModel, MenuParts } from "./Menu"
import { type MenuEntry, MenuView } from "./MenuView"
import { RowActionsMenu } from "./RowActionsMenu"
import { isPopupMounted, isPopupOpen, type PopupPhase } from "./presence"

type FoldkitEntries = ReadonlyArray<FoldkitMenuView.MenuEntry>

/** One set of entries covering every kind and option, built for either framework. */
const foldkitEntries = (h: HtmlBuilder<unknown>): FoldkitEntries => [
	{ _tag: "Content", content: h.p([h.Class("px-2")], ["Signed in"]) },
	{ _tag: "Item", value: "edit", label: "Edit", icon: "PencilIcon", shortcut: "⌘E" },
	{ _tag: "Item", value: "dup", label: "Duplicate", meta: "Ana", metaTone: "warning", isCurrent: true },
	{ _tag: "Item", value: "off", label: "Archive", isDisabled: true, tooltip: { content: ["Needs admin"] } },
	{ _tag: "Item", value: "own", label: "Own", content: [h.span([], ["Custom"])], className: "gap-3" },
	{ _tag: "Separator" },
	{
		_tag: "Group",
		label: "View",
		entries: [
			{ _tag: "Checkbox", value: "wrap", label: "Wrap lines", isChecked: true },
			{ _tag: "Checkbox", value: "nums", label: "Line numbers", isChecked: false },
		],
	},
	{
		_tag: "Group",
		labelContent: [h.b([], ["Team"])],
		entries: [{ _tag: "Item", value: "t", label: "Team" }],
	},
	{
		_tag: "RadioGroup",
		label: "Density",
		isItemLabelWrapped: true,
		items: [
			{ value: "compact", label: "Compact", isChecked: true, hint: "8px" },
			{ value: "cozy", label: "Cozy", isChecked: false, content: [h.i([], ["Cozy!"])] },
		],
	},
	{
		_tag: "Submenu",
		value: "move",
		label: "Move to",
		icon: "FolderIcon",
		separatorAfter: 0,
		className: "w-56",
		itemsClassName: "max-h-40 overflow-y-auto",
		header: [h.div([h.Class("p-1")], ["Search"])],
		entries: [
			{ _tag: "Item", value: "a", label: "Inbox", shortcut: "1" },
			{ _tag: "Item", value: "b", label: "Done", variant: "destructive", isDisabled: true },
		],
	},
	{
		_tag: "Submenu",
		value: "empty",
		label: "Nothing",
		placeholder: [h.div([], ["No folders"])],
		entries: [],
	},
	{ _tag: "Label", label: "v1.2", className: "text-3xs" },
	{ _tag: "Item", value: "del", label: "Delete", variant: "destructive" },
]

const effectEntries = (h: EffectHtml.H<unknown>): ReadonlyArray<MenuEntry<unknown>> => [
	{ _tag: "Content", content: h.p.class("px-2").children("Signed in") },
	{ _tag: "Item", value: "edit", label: "Edit", icon: "PencilIcon", shortcut: "⌘E" },
	{ _tag: "Item", value: "dup", label: "Duplicate", meta: "Ana", metaTone: "warning", isCurrent: true },
	{ _tag: "Item", value: "off", label: "Archive", isDisabled: true, tooltip: { content: ["Needs admin"] } },
	{ _tag: "Item", value: "own", label: "Own", content: [h.span.children("Custom")], className: "gap-3" },
	{ _tag: "Separator" },
	{
		_tag: "Group",
		label: "View",
		entries: [
			{ _tag: "Checkbox", value: "wrap", label: "Wrap lines", isChecked: true },
			{ _tag: "Checkbox", value: "nums", label: "Line numbers", isChecked: false },
		],
	},
	{
		_tag: "Group",
		labelContent: [h.b.children("Team")],
		entries: [{ _tag: "Item", value: "t", label: "Team" }],
	},
	{
		_tag: "RadioGroup",
		label: "Density",
		isItemLabelWrapped: true,
		items: [
			{ value: "compact", label: "Compact", isChecked: true, hint: "8px" },
			{ value: "cozy", label: "Cozy", isChecked: false, content: [h.i.children("Cozy!")] },
		],
	},
	{
		_tag: "Submenu",
		value: "move",
		label: "Move to",
		icon: "FolderIcon",
		separatorAfter: 0,
		className: "w-56",
		itemsClassName: "max-h-40 overflow-y-auto",
		header: [h.div.class("p-1").children("Search")],
		entries: [
			{ _tag: "Item", value: "a", label: "Inbox", shortcut: "1" },
			{ _tag: "Item", value: "b", label: "Done", variant: "destructive", isDisabled: true },
		],
	},
	{
		_tag: "Submenu",
		value: "empty",
		label: "Nothing",
		placeholder: [h.div.children("No folders")],
		entries: [],
	},
	{ _tag: "Label", label: "v1.2", className: "text-3xs" },
	{ _tag: "Item", value: "del", label: "Delete", variant: "destructive" },
]

/** Foldkit's animation for a phase: the entry frame, the exit, or idle. */
const transitionOf = (phase: PopupPhase) =>
	phase === "starting" ? "EnterStart" : phase === "ending" ? "LeaveAnimating" : "Idle"

type State = Readonly<{
	phase: PopupPhase
	highlighted: number | null
	submenu: FoldkitMenu.Submenu | null
}>

const foldkitModel = (state: State): FoldkitMenu.Model => {
	const base = FoldkitMenu.init("m", { isOpen: isPopupOpen(state.phase) })
	return {
		...base,
		highlighted: state.highlighted,
		submenu: state.submenu,
		animation: {
			...base.animation,
			isShowing: isPopupOpen(state.phase),
			transitionState: transitionOf(state.phase),
		},
	}
}

const effectModel = (state: State): MenuModel => ({
	phase: state.phase,
	generation: 0,
	side: "bottom",
	align: "start",
	highlighted: state.highlighted,
	submenu: state.submenu,
	submenuGeneration: 0,
	typeahead: "",
	typeaheadGeneration: 0,
})

const STATES: ReadonlyArray<State> = [
	{ phase: "closed", highlighted: null, submenu: null },
	{ phase: "open", highlighted: null, submenu: null },
	{ phase: "starting", highlighted: 0, submenu: null },
	{ phase: "open", highlighted: 3, submenu: null },
	{ phase: "ending", highlighted: null, submenu: null },
	{
		phase: "open",
		highlighted: 11,
		submenu: { index: 11, value: "move", side: "left", align: "end", highlighted: 1 },
	},
	{
		phase: "open",
		highlighted: 12,
		submenu: { index: 12, value: "empty", side: "right", align: "start", highlighted: null },
	},
]

const foldkitMenu =
	(state: State, className?: string) =>
	(h: HtmlBuilder<unknown>): FoldkitHtml =>
		h.submodel({
			slotId: "menu",
			model: foldkitModel(state),
			view: FoldkitMenuView.view,
			viewInputs: {
				entries: foldkitEntries(h),
				...(className === undefined ? undefined : { className }),
				toView: ({ trigger, withTrigger }) =>
					h.span(
						[h.Class("contents")],
						withTrigger(h.button([...trigger, h.Type("button")], ["Open"])),
					),
			},
			toParentMessage: (message) => message,
		})

/** A part that adds nothing: the parts carry handlers, refs and mounts, never markup. */
const inert = <B extends View.PartTarget<string>>(
	builder: B,
	..._args: ReadonlyArray<unknown>
): ReturnType<B["attr"]> => builder.attr("data-inert-part", undefined)

/** The menu's parts at a given Model, without a running instance (`Story.parts` needs one to render). */
const partsAt = (model: MenuModel): MenuParts => ({
	id: "m",
	isOpen: isPopupOpen(model.phase),
	isVisible: isPopupMounted(model.phase),
	highlighted: model.highlighted,
	submenu: model.submenu,
	model,
	trigger: inert,
	portal: inert,
	backdrop: inert,
	popup: inert,
	item: inert,
	linkItem: inert,
	subPortal: inert,
	subPopup: inert,
	subItem: inert,
})

const effectMenu = (state: State, className?: string) => (h: EffectHtml.H<unknown>) =>
	MenuView(h, partsAt(effectModel(state)), {
		entries: effectEntries(h),
		className,
		toView: ({ trigger, withTrigger }) =>
			h.span
				.class("contents")
				.children(withTrigger(trigger(h.button.attr("type", "button").children("Open")))),
	})

describe("menu parity", () => {
	it("every entry kind, closed, opening, open, highlighted, leaving and with a submenu", async () => {
		for (const state of STATES) {
			expect(await parityDifference(foldkitMenu(state, "w-64"), effectMenu(state, "w-64"))).toBeNull()
		}
	})

	it("the row actions menu, closed and open, with its options", async () => {
		for (const isOpen of [false, true]) {
			const want = await foldkitHtml((h) =>
				rowActionsMenu(h, {
					slotId: "row",
					model: FoldkitMenu.init("m", { isOpen }),
					entries: foldkitEntries(h),
					toParentMessage: (message) => message,
					label: "Row actions",
					className: "ml-auto",
				}),
			)
			const got = await componentHtml(RowActionsHost, { isOpen }, Layer.empty)
			expect(firstDifference(want, got)).toBeNull()
		}
	})
})

/** A parent that places one row actions menu, as a table row does. */
const RowActionsHost = Html.component({
	name: "RowActionsHost",
	props: Schema.Struct({ isOpen: Schema.Boolean }),
	model: Schema.Struct({}),
	message: Schema.Unknown,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) =>
		RowActionsMenu(h, {
			key: "row",
			id: "m",
			entries: effectEntries(h),
			onEmit: (event) => event,
			label: "Row actions",
			className: "ml-auto",
			initialOpen: h.props.isOpen,
		}),
})
