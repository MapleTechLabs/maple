// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Command, Component, Mount, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { Number as Num, Array as Arr, Duration, Effect, Option, Schema, Stream, String as Str } from "effect"
import { ItemRef, itemId, Submenu, subPopupId, subPortalId } from "./menu.helpers"
import { popupId, triggerId } from "./overlay/popup-state.helpers"
import { anchoredPopup } from "./overlay/anchored"
import { Align, positionDefaults, Side } from "./overlay/position"
import { liftToTopLayer } from "./overlay/top-layer"
import { isRovingKey, nextIndex } from "./overlay/roving"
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

// Base UI `Menu` (Effect UI), the behaviour of `../ui/menu`: a headless component whose parts add
// handlers, refs and mounts (never attributes) to the markup `MenuView` draws. The trigger toggles it; arrows, Home/End and typeahead move the
// highlight, Enter, Space or a click picks; a checkbox or radio item stays open; a submenu opens on
// hover (100 ms) or ArrowRight and closes on ArrowLeft; Escape and a press outside close it, and
// focus goes back to the trigger.

export { itemId, subItemId, subPopupId, subPortalId } from "./menu.helpers"

/** What the update needs to know about a highlightable entry, plus its text for typeahead. */
export const MenuItemRef = Schema.Struct({ ...ItemRef.fields, label: Schema.optionalKey(Schema.String) })
export type MenuItemRef = typeof MenuItemRef.Type

export const MenuProps = Schema.Struct({
	/** The ids every part derives from (`<id>-trigger`, `<id>-item-0`...). */
	id: Schema.String,
	/** `<DropdownMenuContent side align sideOffset>`: below the trigger, start-aligned, 4px off. */
	side: Schema.optional(Side),
	align: Schema.optional(Align),
	sideOffset: Schema.optional(Schema.Finite),
	/** Starts open (a restored menu, a lab state). */
	initialOpen: Schema.optional(Schema.Boolean),
	/** Emits `ChangedOpen` each time it opens or closes, for an owner that styles around it. */
	reportsOpen: Schema.optional(Schema.Boolean),
})
export type MenuProps = typeof MenuProps.Type

export const MenuModel = Schema.Struct({
	...PopupPresence,
	/** Where the positioner placed the popup, after any flip. */
	side: Side,
	align: Align,
	highlighted: Schema.NullOr(Schema.Finite),
	submenu: Schema.NullOr(Submenu),
	submenuGeneration: Schema.Finite,
	/** What typeahead has matched so far; it resets 750 ms after the last key. */
	typeahead: Schema.String,
	typeaheadGeneration: Schema.Finite,
})
export type MenuModel = typeof MenuModel.Type

export const MenuMessage = UiSchema.TaggedEnum({
	ClickedTrigger: {},
	PressedTriggerKey: { key: Schema.String, count: Schema.Finite },
	PressedOutside: {},
	PressedMenuKey: { key: Schema.String, items: Schema.Array(MenuItemRef) },
	HoveredItem: { index: Schema.Finite, item: ItemRef },
	ClickedItem: { index: Schema.Finite, item: ItemRef },
	LeftMenu: {},
	ElapsedSubmenuDelay: { generation: Schema.Finite, index: Schema.Finite, value: Schema.String },
	/** `null` marks a disabled item: reachable, never selected. */
	PressedSubmenuKey: { key: Schema.String, values: Schema.Array(Schema.NullOr(Schema.String)) },
	HoveredSubmenuItem: { index: Schema.Finite },
	ClickedSubmenuItem: { value: Schema.String },
	ChangedPlacement: { side: Side, align: Align },
	ChangedSubmenuPlacement: { side: Side, align: Align },
	ElapsedTypeahead: { generation: Schema.Finite },
	PaintedPopup: { generation: Schema.Finite },
	SettledPopup: { generation: Schema.Finite },
})
export type MenuMessage = typeof MenuMessage.Type

/** What was picked, by the entry's value; a submenu item also names its submenu. */
export const MenuEvents = UiSchema.TaggedEnum({
	SelectedItem: { value: Schema.String },
	ToggledCheckbox: { value: Schema.String },
	SelectedRadio: { value: Schema.String },
	SelectedSubmenuItem: { submenu: Schema.String, value: Schema.String },
	/** Opened or closed; only with `reportsOpen`. */
	ChangedOpen: { open: Schema.Boolean },
})
export type MenuEvents = typeof MenuEvents.Type

const SUBMENU_DELAY = Duration.millis(100)

/** The submenu trigger's hover delay; a newer hover bumps the generation and drops this one. */
export const WaitSubmenuDelay = Command.make(
	"WaitSubmenuDelay",
	{ args: { generation: Schema.Finite, index: Schema.Finite, value: Schema.String } },
	(args) => Effect.sleep(SUBMENU_DELAY).pipe(Effect.as(MenuMessage.ElapsedSubmenuDelay(args))),
)

const TYPEAHEAD_RESET = Duration.millis(750)

/** Typeahead's reset after a pause (floating-ui's `resetMs`); a newer key drops this one. */
export const WaitTypeahead = Command.make("WaitTypeahead", { args: { generation: Schema.Finite } }, (args) =>
	Effect.sleep(TYPEAHEAD_RESET).pipe(Effect.as(MenuMessage.ElapsedTypeahead(args))),
)

export const MenuPopupRef = Html.ref("Menu.popup", "div")
export const MenuItemNode = Html.ref("Menu.item", "div")
const MenuItemLink = Html.ref("Menu.item", "a")
const MenuSubItemNode = Html.ref("Menu.subItem", "div")

const silent = () => Component.noop

/** A highlight moves focus to the item, as Base UI's menu does. */
const focusItem = (index: number) => HtmlCommand.focus(MenuItemNode.at(index), silent)
const focusSubItem = (index: number) => HtmlCommand.focus(MenuSubItemNode.at(index), silent)

const ROOT_KEYS: ReadonlySet<string> = new Set([
	"ArrowDown",
	"ArrowUp",
	"Home",
	"End",
	"Enter",
	" ",
	"Escape",
	"ArrowRight",
])
const SUBMENU_KEYS: ReadonlySet<string> = new Set([...ROOT_KEYS, "ArrowLeft"])

/** A printable key typeahead reads: one character, no modifier (Space picks instead). */
const isTypeaheadKey = (key: string, modifier: boolean): boolean =>
	!modifier && key.length === 1 && key !== " "

/**
 * Base UI's typeahead: the first label starting with what was typed, searched from the
 * highlight; a repeated first letter steps to the next match. A key no label continues
 * with starts over from that key.
 */
export const typeaheadMatch = (
	labels: ReadonlyArray<string | undefined>,
	highlighted: number | null,
	buffer: string,
	key: string,
): Readonly<{ buffer: string; index: Option.Option<number> }> => {
	const lower = (text: string | undefined) => Str.toLowerCase(text ?? "")
	const startsWith = (prefix: string) => (label: string | undefined) =>
		label !== undefined && Str.startsWith(prefix)(lower(label))
	const extended = `${buffer}${Str.toLowerCase(key)}`
	const typed = Arr.some(labels, startsWith(extended)) ? extended : Str.toLowerCase(key)
	const from = highlighted ?? -1
	const isRepeat = typed.length === 1
	const order = Arr.map(Arr.range(1, labels.length), (offset) =>
		Num.remainder(Num.sum(from, offset), labels.length),
	)
	const ordered = isRepeat || highlighted === null ? order : [highlighted, ...order]
	const index = Arr.findFirst(ordered, (at) => startsWith(typed)(labels[at]))
	return { buffer: Option.isSome(index) ? typed : "", index }
}

type Step = Readonly<{
	model: MenuModel
	commands: ReadonlyArray<Command.Command<MenuMessage | Component.Noop>>
	event: Option.Option<MenuEvents>
}>

const step = (
	model: MenuModel,
	commands: Step["commands"] = [],
	event: Option.Option<MenuEvents> = Option.none(),
): Step => ({ model, commands, event })

/** Starts the paint wait when the Model began a transition. */
const withTransition = (before: MenuModel, next: Step): Step =>
	before.generation === next.model.generation
		? next
		: {
				...next,
				commands: [
					...next.commands,
					next.model.phase === "starting"
						? waitForEnter(next.model.generation, (generation) =>
								MenuMessage.PaintedPopup({ generation }),
							)
						: waitForExit(MenuPopupRef, next.model.generation, (generation) =>
								MenuMessage.SettledPopup({ generation }),
							),
				],
			}

const close = (model: MenuModel): Step =>
	withTransition(
		model,
		step({
			...model,
			highlighted: null,
			submenu: null,
			submenuGeneration: Num.increment(model.submenuGeneration),
			typeahead: "",
			...closing(model),
		}),
	)

const closeWith = (model: MenuModel, event: MenuEvents): Step => ({
	...close(model),
	event: Option.some(event),
})

/** The highlight moves in `update`, from the current Model, so fast keystrokes never reuse a stale one. */
const highlight = (model: MenuModel, index: number): Step =>
	step({ ...model, highlighted: index }, [focusItem(index)])

const openSubmenu = (model: MenuModel, index: number, value: string, isKeyboard: boolean): Step =>
	step(
		{
			...model,
			highlighted: index,
			submenu: { index, value, side: "right", align: "start", highlighted: isKeyboard ? 0 : null },
			submenuGeneration: Num.increment(model.submenuGeneration),
		},
		isKeyboard ? [focusSubItem(0)] : [],
	)

const activate = (model: MenuModel, index: number, item: ItemRef, isKeyboard: boolean): Step => {
	if (item.isDisabled === true) return step(model)
	switch (item.kind) {
		case "Item":
			return closeWith(model, MenuEvents.SelectedItem({ value: item.value }))
		case "Submenu":
			return openSubmenu(model, index, item.value, isKeyboard)
		case "Checkbox":
			return step(model, [], Option.some(MenuEvents.ToggledCheckbox({ value: item.value })))
		case "Radio":
			return step(model, [], Option.some(MenuEvents.SelectedRadio({ value: item.value })))
	}
}

const allEnabled = (count: number): ReadonlyArray<boolean> => Arr.makeBy(count, () => true)

/** Opens with a highlight (keyboard) or none (pointer); the Mount focuses the highlighted item. */
const open = (model: MenuModel, highlighted: number | null): Step =>
	withTransition(model, step({ ...model, highlighted, submenu: null, typeahead: "", ...opening(model) }))

const pressMenuKey = (model: MenuModel, key: string, items: ReadonlyArray<MenuItemRef>): Step => {
	if (key === "Escape") return close(model)
	if (isRovingKey(key)) {
		return Option.match(nextIndex(allEnabled(items.length), model.highlighted, key), {
			onNone: () => step(model),
			onSome: (index) => highlight({ ...model, submenu: null, typeahead: "" }, index),
		})
	}
	const current = model.highlighted === null ? undefined : items[model.highlighted]
	if (key === "Enter" || key === " ") {
		return model.highlighted === null || current === undefined
			? step(model)
			: activate(model, model.highlighted, current, true)
	}
	if (key === "ArrowRight") {
		return model.highlighted !== null && current !== undefined && current.kind === "Submenu"
			? openSubmenu(model, model.highlighted, current.value, true)
			: step(model)
	}
	const match = typeaheadMatch(
		Arr.map(items, (item) => item.label),
		model.highlighted,
		model.typeahead,
		key,
	)
	return Option.match(match.index, {
		onNone: () => step({ ...model, typeahead: "" }),
		onSome: (index) => {
			const generation = Num.increment(model.typeaheadGeneration)
			const next = highlight(
				{ ...model, submenu: null, typeahead: match.buffer, typeaheadGeneration: generation },
				index,
			)
			return { ...next, commands: [...next.commands, WaitTypeahead.make({ generation })] }
		},
	})
}

const pressSubmenuKey = (model: MenuModel, key: string, values: ReadonlyArray<string | null>): Step => {
	const submenu = model.submenu
	if (submenu === null) return step(model)
	if (key === "Escape") return close(model)
	if (key === "ArrowLeft") return highlight({ ...model, submenu: null }, submenu.index)
	if (isRovingKey(key)) {
		return Option.match(nextIndex(allEnabled(values.length), submenu.highlighted, key), {
			onNone: () => step(model),
			onSome: (index) =>
				step({ ...model, submenu: { ...submenu, highlighted: index } }, [focusSubItem(index)]),
		})
	}
	const value = submenu.highlighted === null ? undefined : values[submenu.highlighted]
	return (key === "Enter" || key === " ") && value !== undefined && value !== null
		? closeWith(model, MenuEvents.SelectedSubmenuItem({ submenu: submenu.value, value }))
		: step(model)
}

/** Hovering a submenu trigger schedules its submenu; hovering any other item closes it. */
const hoverItem = (model: MenuModel, index: number, item: ItemRef): Step => {
	if (model.highlighted === index && (item.kind !== "Submenu" || model.submenu !== null)) return step(model)
	const generation = Num.increment(model.submenuGeneration)
	const isOwnSubmenuOpen = model.submenu !== null && model.submenu.index === index
	const next = highlight(
		{ ...model, submenu: isOwnSubmenuOpen ? model.submenu : null, submenuGeneration: generation },
		index,
	)
	return item.kind === "Submenu" && !isOwnSubmenuOpen
		? {
				...next,
				commands: [...next.commands, WaitSubmenuDelay.make({ generation, index, value: item.value })],
			}
		: next
}

/** The update as plain data, from the Model before a message to the Model and effects after. */
export const menuStep = (model: MenuModel, message: MenuMessage): Step =>
	MenuMessage.match(message, {
		ClickedTrigger: () => (isPopupOpen(model.phase) ? close(model) : open(model, null)),
		PressedTriggerKey: ({ key, count }) =>
			key === "ArrowDown"
				? open(model, 0)
				: key === "ArrowUp"
					? open(model, Num.decrement(count))
					: step(model),
		PressedOutside: () => close(model),
		PressedMenuKey: ({ key, items }) => pressMenuKey(model, key, items),
		HoveredItem: ({ index, item }) => hoverItem(model, index, item),
		ClickedItem: ({ index, item }) => activate(model, index, item, false),
		LeftMenu: () => step(model.submenu === null ? { ...model, highlighted: null } : model),
		ElapsedSubmenuDelay: ({ generation, index, value }) =>
			generation === model.submenuGeneration && isPopupOpen(model.phase)
				? openSubmenu(model, index, value, false)
				: step(model),
		PressedSubmenuKey: ({ key, values }) => pressSubmenuKey(model, key, values),
		HoveredSubmenuItem: ({ index }) =>
			model.submenu === null || model.submenu.highlighted === index
				? step(model)
				: step({ ...model, submenu: { ...model.submenu, highlighted: index } }, [
						focusSubItem(index),
					]),
		ClickedSubmenuItem: ({ value }) =>
			model.submenu === null
				? step(model)
				: closeWith(model, MenuEvents.SelectedSubmenuItem({ submenu: model.submenu.value, value })),
		ChangedPlacement: ({ side, align }) => step({ ...model, side, align }),
		ChangedSubmenuPlacement: ({ side, align }) =>
			step(model.submenu === null ? model : { ...model, submenu: { ...model.submenu, side, align } }),
		ElapsedTypeahead: ({ generation }) =>
			step(generation === model.typeaheadGeneration ? { ...model, typeahead: "" } : model),
		PaintedPopup: ({ generation }) => step(painted(model, generation)),
		SettledPopup: ({ generation }) => step(settled(model, generation)),
	})

/** The modal backdrop leaves the trigger uncovered, so the trigger keeps its hover state. */
const cutOutTrigger = (positioner: HTMLElement, anchorId: string): void => {
	const backdrop = positioner.previousElementSibling
	const anchor = positioner.ownerDocument.getElementById(anchorId)
	if (!(backdrop instanceof HTMLElement) || anchor === null) return
	const { left, top, right, bottom } = anchor.getBoundingClientRect()
	backdrop.style.clipPath = `polygon(0% 0%, 100% 0%, 100% 100%, 0% 100%, 0% 0%, ${left}px ${top}px, ${left}px ${bottom}px, ${right}px ${bottom}px, ${right}px ${top}px, ${left}px ${top}px)`
}

/** Top layer, scroll lock, focus on the menu (or its highlighted item), placement under the trigger. */
export const MountMenu = Mount.makeStream(
	"MountMenu",
	{ args: { id: Schema.String, side: Side, align: Align, sideOffset: Schema.Finite } },
	(element: Element, { id, side, align, sideOffset }) =>
		anchoredPopup(element, {
			lift: liftToTopLayer,
			positionerSelector: ":scope > [data-side]",
			popupSelector: `#${CSS.escape(popupId(id))}`,
			config: {
				...positionDefaults,
				anchor: { _tag: "Element", id: triggerId(id) },
				side,
				align,
				sideOffset,
				fallbackAxisSide: "none",
			},
			insideSelectors: [`#${CSS.escape(triggerId(id))}`, `#${CSS.escape(subPortalId(id))}`],
			markOutside: Option.some({ mark: true, ariaHidden: false }),
			lockScroll: true,
			focus: Option.some({ returnFocusId: Option.some(triggerId(id)), initialFocus: "highlighted" }),
			afterPlace: (positioner) => cutOutTrigger(positioner, triggerId(id)),
		}).pipe(
			Stream.filter((event) => event._tag !== "Mounted"),
			Stream.map((event): MenuMessage =>
				event._tag === "Placed"
					? MenuMessage.ChangedPlacement({ side: event.placed.side, align: event.placed.align })
					: MenuMessage.PressedOutside(),
			),
		),
)

/** `<DropdownMenuSubContent>`: beside its trigger item (offset 0, -3), free to flip to any side. */
export const MountSubmenu = Mount.makeStream(
	"MountSubmenu",
	{ args: { id: Schema.String, index: Schema.Finite } },
	(element: Element, { id, index }) =>
		anchoredPopup(element, {
			lift: liftToTopLayer,
			positionerSelector: ":scope > [data-side]",
			popupSelector: `#${CSS.escape(subPopupId(id))}`,
			config: {
				...positionDefaults,
				anchor: { _tag: "Element", id: itemId(id, index) },
				side: "right",
				align: "start",
				alignOffset: -3,
			},
			insideSelectors: [],
			markOutside: Option.none(),
			lockScroll: false,
			focus: Option.none(),
		}).pipe(
			Stream.filter((event) => event._tag === "Placed"),
			Stream.map((event): MenuMessage =>
				event._tag === "Placed"
					? MenuMessage.ChangedSubmenuPlacement({
							side: event.placed.side,
							align: event.placed.align,
						})
					: MenuMessage.PressedOutside(),
			),
		),
)

const MenuDef = Html.component({
	name: "Menu",
	props: MenuProps,
	model: MenuModel,
	message: MenuMessage,
	events: MenuEvents,
})

/** The modifier keys a typeahead press must not carry. */
type KeyModifiers = Readonly<{ alt: boolean; ctrl: boolean; meta: boolean }>
const hasModifier = (payload: KeyModifiers): boolean => payload.alt || payload.ctrl || payload.meta

/**
 * The menu's behaviour. Call it with the consumer's `h` and a `view` closure that draws the
 * markup (`MenuView` draws Base UI's) and applies each part to its element.
 */
export const Menu = MenuDef.make({
	init: ($) => ({
		...initPresence($.props.initialOpen ?? false),
		// Where the positioner first draws it; the Mount reports the placement it settles on.
		side: "bottom",
		align: "start",
		highlighted: null,
		submenu: null,
		submenuGeneration: 0,
		typeahead: "",
		typeaheadGeneration: 0,
	}),
	update: ($, message) => {
		const next = menuStep($.model, message)
		const stepped = $.set(next.model).run(...next.commands)
		const isOpen = isPopupOpen(next.model.phase)
		const changed =
			$.props.reportsOpen === true && isOpen !== isPopupOpen($.model.phase)
				? stepped.emit(MenuEvents.ChangedOpen({ open: isOpen }))
				: stepped
		return Option.match(next.event, { onNone: () => changed, onSome: (event) => changed.emit(event) })
	},
	parts: (p, model) => {
		const id = p.props.id
		return {
			id,
			isOpen: isPopupOpen(model.phase),
			/** Rendered: open, or playing its exit. */
			isVisible: isPopupMounted(model.phase),
			highlighted: model.highlighted,
			submenu: model.submenu,
			model,
			/** `<DropdownMenuTrigger>`'s handlers: `count` is how many items ArrowUp can open on. */
			trigger: p.part(["button", "div", "span", "a"], (b, count: number) =>
				b
					.on("click", MenuMessage.ClickedTrigger())
					.on(
						"keydown",
						({ key }) =>
							key === "ArrowDown" || key === "ArrowUp"
								? MenuMessage.PressedTriggerKey({ key, count })
								: undefined,
						{ preventDefault: true },
					),
			),
			/** The portal: placement, outside presses, focus and the top layer. */
			portal: p.part("div", (b) =>
				b.onMount(
					MountMenu({
						id,
						side: p.props.side ?? "bottom",
						align: p.props.align ?? "start",
						sideOffset: p.props.sideOffset ?? 4,
					}),
				),
			),
			/** The modal backdrop: a press on it closes the menu. */
			backdrop: p.part("div", (b) => b.on("click", MenuMessage.PressedOutside())),
			/** The `role="menu"` popup: its keys, with the items' refs and labels in document order. */
			popup: p.part("div", (b, items: ReadonlyArray<MenuItemRef>) =>
				b
					.ref(MenuPopupRef)
					.on(
						"keydown",
						(payload) =>
							ROOT_KEYS.has(payload.key) || isTypeaheadKey(payload.key, hasModifier(payload))
								? MenuMessage.PressedMenuKey({ key: payload.key, items })
								: undefined,
						{ preventDefault: true },
					)
					.on("pointerleave", MenuMessage.LeftMenu()),
			),
			/** A highlightable row at `index` in document order. A disabled one takes no pointer. */
			item: p.part("div", (b, index: number, item: ItemRef) => {
				const row = b.ref(MenuItemNode.at(index))
				return item.isDisabled === true
					? row
					: row
							.on("pointerenter", MenuMessage.HoveredItem({ index, item }))
							.on("click", MenuMessage.ClickedItem({ index, item }))
			}),
			/** `item` on an anchor row. */
			linkItem: p.part("a", (b, index: number, item: ItemRef) => {
				const row = b.ref(MenuItemLink.at(index))
				return item.isDisabled === true
					? row
					: row
							.on("pointerenter", MenuMessage.HoveredItem({ index, item }))
							.on("click", MenuMessage.ClickedItem({ index, item }))
			}),
			/** The open submenu's portal, placed beside its trigger. */
			subPortal: p.part("div", (b, index: number) => b.onMount(MountSubmenu({ id, index }))),
			/** The submenu's popup: `values` are its items' values, `null` for a disabled one. */
			subPopup: p.part("div", (b, values: ReadonlyArray<string | null>) =>
				b.on(
					"keydown",
					({ key }) =>
						SUBMENU_KEYS.has(key) ? MenuMessage.PressedSubmenuKey({ key, values }) : undefined,
					{ preventDefault: true },
				),
			),
			subItem: p.part("div", (b, index: number, value: string, isDisabled: boolean) => {
				const row = b.ref(MenuSubItemNode.at(index))
				return isDisabled
					? row
					: row
							.on("pointerenter", MenuMessage.HoveredSubmenuItem({ index }))
							.on("click", MenuMessage.ClickedSubmenuItem({ value }))
			}),
		}
	},
})

export type MenuParts = Component.Headless.Parts<typeof Menu>
