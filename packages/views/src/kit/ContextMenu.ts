import { Command, Component, Mount, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { Number as Num, Array as Arr, Duration, Effect, Option, Schema, Stream } from "effect"
import { popupId } from "./overlay/popup-state.helpers"
import { anchoredPopup } from "./overlay/anchored"
import { Align, positionDefaults, Side } from "./overlay/position"
import { liftToTopLayer } from "./overlay/top-layer"
import { isRovingKey, nextIndex } from "./overlay/roving"
import { typeaheadMatch } from "./Menu"
import {
	closing,
	initPresence,
	isPopupMounted,
	isPopupOpen,
	opening,
	painted,
	PopupPresence,
	settled,
	waitForEnter,
	waitForExit,
} from "./presence"
// Base UI `ContextMenu` (Effect UI), the behaviour of `../ui/context-menu`: a headless component
// whose parts add handlers, refs and mounts to the markup `ContextMenuView` draws. A right-click
// on the trigger opens a menu at the pointer; arrows, Home/End and typeahead move the highlight,
// Enter, Space or a click picks an item; Escape and a press outside close it.
/** An entry the highlight can land on, with its text for typeahead (`undefined`: none). */

/**
 * Base UI `ContextMenu` (`@maple/ui/context-menu`): a right-click on the trigger opens a menu at
 * the pointer (fixed, side right, align start, offset 4); arrows move the highlight, Enter or a
 * click picks an item, Escape and a press outside close it. `context-menu-view.ts` renders it.
 */

export const Point = Schema.Struct({ x: Schema.Number, y: Schema.Number })
export type Point = typeof Point.Type

export const itemId = (id: string, index: number): string => `${id}-item-${index}`
export const subItemId = (id: string, index: number): string => `${id}-sub-item-${index}`
export const subPopupId = (id: string): string => `${id}-sub-popup`

export const ContextMenuKeyEntry = Schema.Struct({
	isEnabled: Schema.Boolean,
	label: Schema.optionalKey(Schema.String),
	/** A submenu trigger: Enter, Space and ArrowRight open its submenu instead of picking it. */
	isSubmenu: Schema.optionalKey(Schema.Boolean),
})
export type ContextMenuKeyEntry = typeof ContextMenuKeyEntry.Type

export const ContextMenuProps = Schema.Struct({
	/** The ids every part derives from (`<id>-popup`, `<id>-item-0`...). */
	id: Schema.String,
})

export const ContextMenuModel = Schema.Struct({
	...PopupPresence,
	side: Side,
	align: Align,
	point: Point,
	highlighted: Schema.NullOr(Schema.Finite),
	/** The open submenu's entry index, and its own highlight. */
	submenu: Schema.NullOr(Schema.Finite),
	subHighlighted: Schema.NullOr(Schema.Finite),
	typeahead: Schema.String,
	typeaheadGeneration: Schema.Finite,
})
export type ContextMenuModel = typeof ContextMenuModel.Type

export const ContextMenuMessage = UiSchema.TaggedEnum({
	OpenedContextMenu: { point: Point },
	PressedOutside: {},
	PressedMenuKey: { key: Schema.String, entries: Schema.Array(ContextMenuKeyEntry) },
	LeftMenu: {},
	HoveredItem: { index: Schema.Finite },
	ClickedItem: { index: Schema.Finite },
	/** Hovering or clicking a submenu trigger opens its submenu. */
	OpenedSubmenu: { index: Schema.Finite },
	HoveredSubItem: { index: Schema.Finite },
	ClickedSubItem: { index: Schema.Finite },
	ChangedPlacement: { side: Side, align: Align },
	ElapsedTypeahead: { generation: Schema.Finite },
	PaintedPopup: { generation: Schema.Finite },
	SettledPopup: { generation: Schema.Finite },
})
export type ContextMenuMessage = typeof ContextMenuMessage.Type

export const ContextMenuEvents = UiSchema.TaggedEnum({
	SelectedItem: { index: Schema.Finite },
	SelectedSubItem: { submenu: Schema.Finite, index: Schema.Finite },
})
export type ContextMenuEvents = typeof ContextMenuEvents.Type

const TYPEAHEAD_RESET = Duration.millis(750)

/** Typeahead's reset after a pause; a newer key drops this one. */
export const WaitContextTypeahead = Command.make(
	"WaitContextTypeahead",
	{ args: { generation: Schema.Finite } },
	(args) => Effect.sleep(TYPEAHEAD_RESET).pipe(Effect.as(ContextMenuMessage.ElapsedTypeahead(args))),
)

export const ContextMenuPopupRef = Html.ref("ContextMenu.popup", "div")
const ItemNode = Html.ref("ContextMenu.item", "div")

const silent = () => Component.noop

type Step = Readonly<{
	model: ContextMenuModel
	commands: ReadonlyArray<Command.Command<ContextMenuMessage | Component.Noop>>
	event: Option.Option<ContextMenuEvents>
}>

const step = (
	model: ContextMenuModel,
	commands: Step["commands"] = [],
	event: Option.Option<ContextMenuEvents> = Option.none(),
): Step => ({ model, commands, event })

const withTransition = (before: ContextMenuModel, next: Step): Step =>
	before.generation === next.model.generation
		? next
		: {
				...next,
				commands: [
					...next.commands,
					next.model.phase === "starting"
						? waitForEnter(next.model.generation, (generation) =>
								ContextMenuMessage.PaintedPopup({ generation }),
							)
						: waitForExit(ContextMenuPopupRef, next.model.generation, (generation) =>
								ContextMenuMessage.SettledPopup({ generation }),
							),
				],
			}

const close = (model: ContextMenuModel): Step =>
	withTransition(
		model,
		step({
			...model,
			highlighted: null,
			submenu: null,
			subHighlighted: null,
			typeahead: "",
			...closing(model),
		}),
	)

/** The highlight moves in `update`, from the current Model, so fast keystrokes never reuse a stale one. */
const highlight = (model: ContextMenuModel, index: number): Step =>
	step({ ...model, highlighted: index }, [HtmlCommand.focus(ItemNode.at(index), silent)])

const pick = (model: ContextMenuModel, index: number): Step => ({
	...close(model),
	event: Option.some(ContextMenuEvents.SelectedItem({ index })),
})

const pressMenuKey = (
	model: ContextMenuModel,
	key: string,
	entries: ReadonlyArray<ContextMenuKeyEntry>,
): Step => {
	if (key === "Escape") return close(model)
	if (isRovingKey(key)) {
		return Option.match(
			nextIndex(
				Arr.map(entries, (entry) => entry.isEnabled),
				model.highlighted,
				key,
			),
			{
				onNone: () => step(model),
				onSome: (index) => highlight({ ...model, typeahead: "" }, index),
			},
		)
	}
	if (key === "Enter" || key === " " || key === "ArrowRight") {
		const highlighted = model.highlighted
		if (highlighted === null) return step(model)
		if (entries[highlighted]?.isSubmenu === true)
			return contextMenuStep(model, ContextMenuMessage.OpenedSubmenu({ index: highlighted }))
		return key === "ArrowRight" ? step(model) : pick(model, highlighted)
	}
	const match = typeaheadMatch(
		Arr.map(entries, (entry) => (entry.isEnabled ? entry.label : undefined)),
		model.highlighted,
		model.typeahead,
		key,
	)
	return Option.match(match.index, {
		onNone: () => step({ ...model, typeahead: "" }),
		onSome: (index) => {
			const generation = Num.increment(model.typeaheadGeneration)
			const next = highlight(
				{ ...model, typeahead: match.buffer, typeaheadGeneration: generation },
				index,
			)
			return { ...next, commands: [...next.commands, WaitContextTypeahead.make({ generation })] }
		},
	})
}

/** The update as plain data, from the Model before a message to the Model and effects after. */
export const contextMenuStep = (model: ContextMenuModel, message: ContextMenuMessage): Step =>
	ContextMenuMessage.match(message, {
		OpenedContextMenu: ({ point }) =>
			withTransition(
				model,
				step({ ...model, point, highlighted: null, typeahead: "", ...opening(model) }),
			),
		PressedOutside: () => close(model),
		PressedMenuKey: ({ key, entries }) => pressMenuKey(model, key, entries),
		LeftMenu: () => step({ ...model, highlighted: null }),
		HoveredItem: ({ index }) =>
			model.highlighted === index && model.submenu === null
				? step(model)
				: highlight({ ...model, submenu: null, subHighlighted: null }, index),
		ClickedItem: ({ index }) => pick(model, index),
		OpenedSubmenu: ({ index }) =>
			model.submenu === index
				? step(model)
				: step({ ...model, highlighted: index, submenu: index, subHighlighted: null }),
		HoveredSubItem: ({ index }) => step({ ...model, subHighlighted: index }),
		ClickedSubItem: ({ index }) =>
			model.submenu === null
				? step(model)
				: {
						...close(model),
						event: Option.some(
							ContextMenuEvents.SelectedSubItem({ submenu: model.submenu, index }),
						),
					},
		ChangedPlacement: ({ side, align }) => step({ ...model, side, align }),
		ElapsedTypeahead: ({ generation }) =>
			step(generation === model.typeaheadGeneration ? { ...model, typeahead: "" } : model),
		PaintedPopup: ({ generation }) => step(painted(model, generation)),
		SettledPopup: ({ generation }) => step(settled(model, generation)),
	})

/** Top layer, `aria-hidden` on the page, scroll lock, focus on the menu, placement at the pointer. */
export const MountContextMenu = Mount.makeStream(
	"MountContextMenu",
	{ args: { id: Schema.String, point: Point } },
	(element: Element, { id, point }) =>
		anchoredPopup(element, {
			lift: liftToTopLayer,
			positionerSelector: ":scope > [data-side]",
			popupSelector: `#${CSS.escape(popupId(id))}`,
			config: {
				...positionDefaults,
				anchor: { _tag: "Point", x: point.x, y: point.y },
				side: "right",
				align: "start",
				alignOffset: 4,
				positionMethod: "fixed",
				fallbackAxisSide: "none",
				shiftCrossAxis: true,
			},
			insideSelectors: ["[data-slot=context-menu-sub-content]"],
			markOutside: Option.some({ mark: true, ariaHidden: true }),
			lockScroll: true,
			focus: Option.some({ returnFocusId: Option.none(), initialFocus: "popup" }),
		}).pipe(
			Stream.filter((event) => event._tag !== "Mounted"),
			Stream.map((event): ContextMenuMessage =>
				event._tag === "Placed"
					? ContextMenuMessage.ChangedPlacement({
							side: event.placed.side,
							align: event.placed.align,
						})
					: ContextMenuMessage.PressedOutside(),
			),
		),
)

/** A submenu beside its trigger (`ContextMenuSubContent`, side right); presses in it are inside. */
export const MountContextSubmenu = Mount.makeStream(
	"MountContextSubmenu",
	{ args: { id: Schema.String, triggerId: Schema.String } },
	(element: Element, { id, triggerId }) =>
		anchoredPopup(element, {
			lift: liftToTopLayer,
			positionerSelector: ":scope > [data-side]",
			popupSelector: `#${CSS.escape(subPopupId(id))}`,
			config: {
				...positionDefaults,
				anchor: { _tag: "Element", id: triggerId },
				side: "right",
				align: "start",
				alignOffset: 4,
				positionMethod: "fixed",
			},
			insideSelectors: ["[data-slot=context-menu-content]"],
			markOutside: Option.none(),
			lockScroll: false,
			focus: Option.none(),
		}).pipe(Stream.drain),
)

const ContextMenuDef = Html.component({
	name: "ContextMenu",
	props: ContextMenuProps,
	model: ContextMenuModel,
	message: ContextMenuMessage,
	events: ContextMenuEvents,
})

const MENU_KEYS: ReadonlySet<string> = new Set([
	"ArrowDown",
	"ArrowUp",
	"Home",
	"End",
	"Enter",
	" ",
	"Escape",
	"ArrowRight",
])

/**
 * The context menu's behaviour. Call it with the consumer's `h` and a `view` closure;
 * `ContextMenuView` draws Base UI's trigger area and popup from the parts.
 */
export const ContextMenu = ContextMenuDef.make({
	init: () => ({
		...initPresence(false),
		side: "right",
		align: "start",
		point: { x: 0, y: 0 },
		highlighted: null,
		submenu: null,
		subHighlighted: null,
		typeahead: "",
		typeaheadGeneration: 0,
	}),
	update: ($, message) => {
		const next = contextMenuStep($.model, message)
		const changed = $.set(next.model).run(...next.commands)
		return Option.match(next.event, { onNone: () => changed, onSome: (event) => changed.emit(event) })
	},
	parts: (p, model) => ({
		id: p.props.id,
		isOpen: isPopupOpen(model.phase),
		isVisible: isPopupMounted(model.phase),
		highlighted: model.highlighted,
		submenu: model.submenu,
		subHighlighted: model.subHighlighted,
		model,
		/** The trigger area: a right-click opens the menu at the pointer instead of the browser's. */
		trigger: p.part("div", (b) =>
			b.on("contextmenu", ({ x, y }) => ContextMenuMessage.OpenedContextMenu({ point: { x, y } }), {
				preventDefault: true,
			}),
		),
		portal: p.part("div", (b) => b.onMount(MountContextMenu({ id: p.props.id, point: model.point }))),
		/** The `role="menu"` popup: its keys, with which entries the highlight can land on. */
		popup: p.part("div", (b, entries: ReadonlyArray<ContextMenuKeyEntry>) =>
			b
				.ref(ContextMenuPopupRef)
				.on(
					"keydown",
					({ key, alt, ctrl, meta }) =>
						MENU_KEYS.has(key) || (!alt && !ctrl && !meta && key.length === 1)
							? ContextMenuMessage.PressedMenuKey({ key, entries })
							: undefined,
					{ preventDefault: true },
				)
				.on("pointerleave", ContextMenuMessage.LeftMenu()),
		),
		/** An item at `index` among the entries; a disabled one takes no pointer. */
		item: p.part("div", (b, index: number, isDisabled: boolean) => {
			const row = b.ref(ItemNode.at(index))
			return isDisabled
				? row
				: row
						.on("pointermove", ContextMenuMessage.HoveredItem({ index }))
						.on("click", ContextMenuMessage.ClickedItem({ index }))
		}),
		subTrigger: p.part("div", (b, index: number) =>
			b
				.on("pointermove", ContextMenuMessage.OpenedSubmenu({ index }))
				.on("click", ContextMenuMessage.OpenedSubmenu({ index })),
		),
		subPortal: p.part("div", (b, triggerId: string) =>
			b.onMount(MountContextSubmenu({ id: p.props.id, triggerId })),
		),
		subItem: p.part("div", (b, index: number, isDisabled: boolean) =>
			isDisabled
				? b
				: b
						.on("pointermove", ContextMenuMessage.HoveredSubItem({ index }))
						.on("click", ContextMenuMessage.ClickedSubItem({ index })),
		),
	}),
})

export type ContextMenuParts = Component.Headless.Parts<typeof ContextMenu>
