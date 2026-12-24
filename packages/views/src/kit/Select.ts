import { Mount, UiSchema, type View } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr, Option, Schema, Stream, Effect, Queue } from "effect"
import { triggerId } from "./overlay/popup-state.helpers"
import { anchoredPopup } from "./overlay/anchored"
import { Align, positionDefaults, Side } from "./overlay/position"
import { isRovingKey, nextIndex } from "./overlay/roving"
import { alignItemWithTrigger } from "./overlay/select-align"
import { liftToTopLayer } from "./overlay/top-layer"
import { SR_ONLY_STYLE } from "./overlay/transition.helpers"
import {
	selectGroupLabelStyles,
	selectItemIndicatorIconStyles,
	selectItemIndicatorStyles,
	selectItemStyles,
	selectItemTextStyles,
	selectLabelStyles,
	selectListStyles,
	selectPopupStyles,
	selectPopupSurfaceStyles,
	selectPositionerStyles,
	selectScrollDownArrowIconStyles,
	selectScrollDownArrowStyles,
	selectScrollUpArrowIconStyles,
	selectScrollUpArrowStyles,
	selectSeparatorStyles,
	selectTriggerIconClassName,
	selectTriggerVariants,
	selectValueStyles,
} from "./select.styles"
import { optionsOf, selectedIndexOf, selectLabelId } from "./select-view.helpers"
import { CheckIcon, ChevronDownIcon, ChevronExpandYIcon, ChevronUpIcon } from "./control-icons"
import { IconTree } from "./IconTree"
import {
	closing,
	FocusGuard,
	isPopupMounted,
	isPopupOpen,
	opening,
	painted,
	PopupPresence,
	settled,
	waitForEnter,
	waitForExit,
	SR_ONLY_STYLE_TEXT,
	stateAttributes,
} from "./presence"
import { styleText } from "./style-text"
// Base UI `Select` (Effect UI), drawn as `../ui/select-view` draws it. `Select` is headless: it
// owns the open state, the highlight and the keys, and its parts carry the ids, ARIA and handlers.
// `SelectView` draws the trigger and popup through those parts:
// `Select(h, { props, onEmit, view: (select) => h.div.children(SelectView(h, select, inputs)) })`.
// The caller owns the value: a pick is `ChangedValue`, and the trigger shows the `value` prop.

export const listId = (id: string): string => `${id}-list`
export const itemId = (id: string, index: number): string => `${id}-item-${index}`

const htmlOrNull = (element: Element | null): HTMLElement | null =>
	element instanceof HTMLElement ? element : null

const SCROLL_EDGE_TOLERANCE_PX = 1

/** `handleScrollArrowVisibility`: an arrow per direction the list can still scroll. */
type ScrollArrows = Readonly<{ up: boolean; down: boolean }>

const scrollArrowsOf = (scroller: HTMLElement | null): ScrollArrows => {
	if (scroller === null) return { up: false, down: false }
	const max = Num.ReducerMax.combine(0, Num.subtract(scroller.scrollHeight, scroller.clientHeight))
	const top = Num.ReducerMin.combine(Num.ReducerMax.combine(scroller.scrollTop, 0), max)
	return { up: top > SCROLL_EDGE_TOLERANCE_PX, down: Num.subtract(max, top) > SCROLL_EDGE_TOLERANCE_PX }
}

/** The list's scroll events, as arrow visibility; resting on an arrow scrolls an item per 40 ms. */
const listScrolls = (root: Element, id: string, alignItem: boolean) =>
	Stream.callback<ScrollArrows>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const scroller = htmlOrNull(document.getElementById(listId(id)))
				const timer = { handle: 0 }
				const stop = () => {
					window.clearInterval(timer.handle)
					timer.handle = 0
				}
				const onScroll = () => Queue.offerUnsafe(queue, scrollArrowsOf(scroller))
				const onMouseMove = (event: Event) => {
					const arrow =
						event.target instanceof Element ? event.target.closest("[data-direction]") : null
					if (arrow === null || scroller === null || timer.handle !== 0) return
					const step = arrow.getAttribute("data-direction") === "up" ? -1 : 1
					timer.handle = window.setInterval(() => {
						const item = scroller.querySelector<HTMLElement>("[role=option]")
						const before = scroller.scrollTop
						scroller.scrollTop = Num.sum(before, Num.multiply(step, item?.offsetHeight ?? 32))
						if (scroller.scrollTop === before) stop()
					}, 40)
				}
				const onMouseOut = (event: Event) => {
					const from =
						event.target instanceof Element ? event.target.closest("[data-direction]") : null
					const to =
						event instanceof MouseEvent && event.relatedTarget instanceof Element
							? event.relatedTarget
							: null
					if (from !== null && (to === null || !from.contains(to))) stop()
				}
				// Placement can constrain the list after mount, before any scroll event fires.
				let firstLayout = true
				const observer = new ResizeObserver(() => {
					if (scroller === null || scroller.clientHeight === 0) return
					if (firstLayout && !alignItem) {
						const selected = scroller.querySelector<HTMLElement>("[role=option][data-selected]")
						if (
							selected &&
							Num.sum(selected.offsetTop, selected.offsetHeight) > scroller.clientHeight
						) {
							scroller.scrollTop = Num.subtract(
								selected.offsetTop,
								Num.divideUnsafe(scroller.clientHeight, 2),
							)
						}
					}
					firstLayout = false
					onScroll()
				})
				if (scroller) observer.observe(scroller)
				scroller?.addEventListener("scroll", onScroll, { passive: true })
				root.addEventListener("mousemove", onMouseMove)
				root.addEventListener("mouseout", onMouseOut)
				return { scroller, observer, onScroll, onMouseMove, onMouseOut, stop }
			}),
			({ scroller, observer, onScroll, onMouseMove, onMouseOut, stop }) =>
				Effect.sync(() => {
					stop()
					observer.disconnect()
					scroller?.removeEventListener("scroll", onScroll)
					root.removeEventListener("mousemove", onMouseMove)
					root.removeEventListener("mouseout", onMouseOut)
				}),
		).pipe(Effect.flatMap(() => Effect.never)),
	)

/** `InternalBackdrop`'s cutout: the backdrop catches outside presses everywhere but the trigger. */
const cutOutTrigger = (backdrop: Element | null, trigger: HTMLElement | null) => {
	if (!(backdrop instanceof HTMLElement) || trigger === null) return
	const { left, top, right, bottom } = trigger.getBoundingClientRect()
	backdrop.style.clipPath = `polygon(0% 0%, 100% 0%, 100% 100%, 0% 100%, 0% 0%, ${left}px ${top}px, ${left}px ${bottom}px, ${right}px ${bottom}px, ${right}px ${top}px, ${left}px ${top}px)`
}

export { optionsOf, selectedIndexOf, selectLabelId } from "./select-view.helpers"

export const SelectOption = Schema.Struct({
	value: Schema.String,
	label: Schema.String,
	/** Listed but not choosable. */
	isDisabled: Schema.optionalKey(Schema.Boolean),
	title: Schema.optionalKey(Schema.String),
})
export type SelectOption = typeof SelectOption.Type

/** What the list shows: groups with a label, separators and loose items, in order. */
export const SelectEntry = Schema.Union([
	Schema.TaggedStruct("Group", {
		label: Schema.String,
		items: Schema.Array(SelectOption),
		/** `<SelectLabel>` in the group (not `SelectGroupLabel`): it labels the Select, not the group. */
		isSelectLabel: Schema.optionalKey(Schema.Boolean),
	}),
	Schema.TaggedStruct("Separator", {}),
	Schema.TaggedStruct("Item", { item: SelectOption }),
])
export type SelectEntry = typeof SelectEntry.Type

export const SelectProps = Schema.Struct({
	/** The element ids' stem (`<id>-trigger`, `<id>-list`, `<id>-item-<n>`). */
	id: Schema.String,
	value: Schema.String,
	entries: Schema.Array(SelectEntry),
	/** `<SelectPositioner alignItemWithTrigger={false}>`: the popup opens below the trigger. */
	alignItemWithTrigger: Schema.optional(Schema.Boolean),
	/** `<Select defaultOpen>`: read once, at mount. */
	initialOpen: Schema.optional(Schema.Boolean),
})
export type SelectProps = typeof SelectProps.Type

export const SelectModel = Schema.Struct({
	...PopupPresence,
	side: Side,
	align: Align,
	highlighted: Schema.NullOr(Schema.Finite),
	isAlignedWithTrigger: Schema.Boolean,
	/** `SelectScrollUpArrow` / `SelectScrollDownArrow`: shown while the list can scroll that way. */
	scrollArrows: Schema.Struct({ up: Schema.Boolean, down: Schema.Boolean }),
})
export type SelectModel = typeof SelectModel.Type

export const SelectMessage = UiSchema.TaggedEnum({
	ClickedTrigger: {},
	PressedTriggerKey: { key: Schema.String },
	PressedListKey: { key: Schema.String },
	HoveredItem: { index: Schema.Finite },
	SelectedItem: { value: Schema.String },
	PressedOutside: {},
	CompletedMountSelect: {},
	ChangedPlacement: { side: Side, align: Align, isAlignedWithTrigger: Schema.Boolean },
	ChangedScrollArrows: { up: Schema.Boolean, down: Schema.Boolean },
	CompletedFocusSelectItem: {},
	PaintedPopup: { generation: Schema.Finite },
	SettledPopupExit: { generation: Schema.Finite },
})
export type SelectMessage = typeof SelectMessage.Type

export const SelectEvents = UiSchema.TaggedEnum({ ChangedValue: { value: Schema.String } })

const Popup = Html.ref("Select.popup", "div")
const Item = Html.ref("Select.item", "div")

/**
 * Inert marker, scroll lock, focus on the selected item, and the first placement over the trigger
 * (`alignItemWithTrigger`); later updates keep it there, or anchor below on fallback. The popup
 * rises to the top layer where it is drawn (`liftToTopLayer`).
 */
export const MountSelect = Mount.makeStream(
	"MountSelect",
	{ args: { id: Schema.String, alignItemWithTrigger: Schema.optional(Schema.Boolean) } },
	(element: Element, { id, alignItemWithTrigger: alignsItem }): Stream.Stream<SelectMessage> => {
		const alignment = { isFirst: alignsItem !== false, isAligned: false }
		return anchoredPopup(element, {
			lift: liftToTopLayer,
			positionerSelector: "[data-slot=select-positioner]",
			popupSelector: "[data-slot=select-popup]",
			config: {
				...positionDefaults,
				anchor: { _tag: "Element", id: triggerId(id) },
				side: "bottom",
				align: "start",
				sideOffset: 4,
				fallbackAxisSide: "none",
			},
			insideSelectors: [`#${CSS.escape(triggerId(id))}`],
			markOutside: Option.some({ mark: true, ariaHidden: false }),
			lockScroll: true,
			focus: Option.some({ returnFocusId: Option.some(triggerId(id)), initialFocus: "first-tabbable" }),
			afterPlace: () =>
				cutOutTrigger(element.firstElementChild, document.getElementById(triggerId(id))),
			placeInstead: (positioner, popup) => {
				if (alignment.isFirst) {
					alignment.isFirst = false
					const trigger = document.getElementById(triggerId(id))
					const scroller = document.getElementById(listId(id))
					positioner.style.position = "fixed"
					alignment.isAligned =
						trigger !== null &&
						scroller !== null &&
						alignItemWithTrigger({
							trigger,
							positioner,
							popup,
							scroller,
							value: htmlOrNull(trigger.querySelector("[data-slot=select-value]")),
							text: htmlOrNull(
								popup.querySelector("[role=option][data-selected]")?.lastElementChild ?? null,
							),
						})
				}
				return alignment.isAligned
			},
		}).pipe(
			Stream.flatMap((event): Stream.Stream<SelectMessage> => {
				switch (event._tag) {
					case "Mounted":
						return Stream.make(SelectMessage.CompletedMountSelect())
					case "Placed": {
						const arrows = scrollArrowsOf(htmlOrNull(document.getElementById(listId(id))))
						return Stream.make(
							SelectMessage.ChangedPlacement({
								side: event.placed.side,
								align: event.placed.align,
								isAlignedWithTrigger: event.placed.isPlacedInstead,
							}),
							SelectMessage.ChangedScrollArrows({ up: arrows.up, down: arrows.down }),
						)
					}
					case "PressedOutside":
						return Stream.make(SelectMessage.PressedOutside())
				}
			}),
			Stream.merge(
				listScrolls(element, id, alignsItem !== false).pipe(
					Stream.map(({ up, down }) => SelectMessage.ChangedScrollArrows({ up, down })),
				),
			),
		)
	},
)

const TRIGGER_KEYS: ReadonlySet<string> = new Set(["ArrowDown", "ArrowUp", "Enter", " "])
const LIST_KEYS: ReadonlySet<string> = new Set([
	"ArrowDown",
	"ArrowUp",
	"Home",
	"End",
	"Enter",
	" ",
	"Escape",
])

/** What the parts read: the props' id and value, and the Model. */
export type SelectPartsState = SelectModel & Readonly<{ id: string; value: string }>

type Attributes = Readonly<Record<string, string | undefined>>

/** The trigger's state attributes (the `trigger` part sets them). */
export const selectTriggerAttributes = (state: SelectPartsState): Attributes => {
	const isOpen = isPopupOpen(state.phase)
	return {
		"aria-controls": isPopupMounted(state.phase) ? listId(state.id) : undefined,
		"aria-expanded": isOpen ? "true" : "false",
		"aria-haspopup": "listbox",
		"data-popup-open": isOpen ? "" : undefined,
		"data-pressed": isOpen ? "" : undefined,
		"data-slot": "select-trigger",
		id: triggerId(state.id),
		role: "combobox",
		type: "button",
	}
}

export const selectPortalAttributes = (state: SelectPartsState): Attributes => ({
	"data-base-ui-portal": "",
	id: `${state.id}-portal`,
})

export const selectPopupAttributes = (state: SelectPartsState): Attributes => ({ id: `${state.id}-popup` })

export const selectListAttributes = (state: SelectPartsState): Attributes => ({
	id: listId(state.id),
	role: "listbox",
	"data-slot": "select-list",
})

export const selectOptionAttributes = (
	state: SelectPartsState,
	index: number,
	option: SelectOption,
): Attributes => {
	const isSelected = option.value === state.value
	const isHighlighted = state.highlighted === index
	return {
		"aria-selected": isSelected ? "true" : "false",
		"aria-disabled": option.isDisabled === true ? "true" : undefined,
		"data-disabled": option.isDisabled === true ? "" : undefined,
		"data-highlighted": isHighlighted ? "" : undefined,
		"data-selected": isSelected ? "" : undefined,
		"data-slot": "select-item",
		id: itemId(state.id, index),
		role: "option",
		tabindex: isHighlighted ? "0" : "-1",
	}
}

const SelectDef = Html.component({
	name: "Select",
	props: SelectProps,
	model: SelectModel,
	message: SelectMessage,
	events: SelectEvents,
})

/** The focus move that follows the highlight. */
const focusItem = (index: number) =>
	HtmlCommand.focus(Item.at(String(index)), () => SelectMessage.CompletedFocusSelectItem())

const enter = (generation: number) =>
	waitForEnter(generation, (generation) => SelectMessage.PaintedPopup({ generation }))

const exit = (generation: number) =>
	waitForExit(Popup, generation, (generation) => SelectMessage.SettledPopupExit({ generation }))

const initialModel = (props: SelectProps): SelectModel => ({
	phase: props.initialOpen === true ? "open" : "closed",
	generation: 0,
	side: "bottom",
	align: "start",
	highlighted: props.initialOpen === true ? selectedIndexOf(props.entries, props.value) : null,
	isAlignedWithTrigger: true,
	scrollArrows: { up: false, down: false },
})

export const Select = SelectDef.make({
	init: ($) => initialModel($.props),
	update: ($, message) => {
		const options = optionsOf($.props.entries)
		const open = (highlighted: number | null) => {
			const fields = opening($.model)
			return fields === undefined
				? $.model
				: $.evolve({
						...fields,
						highlighted,
						isAlignedWithTrigger: true,
						scrollArrows: { up: false, down: false },
					}).run(enter(fields.generation))
		}
		const close = () => {
			const fields = closing($.model)
			return fields === undefined ? $.model : $.evolve(fields).run(exit(fields.generation))
		}
		const select = (value: string) => {
			const fields = closing($.model)
			return fields === undefined
				? $.model
				: $.evolve(fields).run(exit(fields.generation)).emit(SelectEvents.ChangedValue({ value }))
		}
		const highlight = (index: number) => $.evolve({ highlighted: index }).run(focusItem(index))
		return SelectMessage.match(message, {
			// `focusItemOnOpen: "auto"`: a pointer open highlights nothing until an item is hovered.
			ClickedTrigger: () => (isPopupOpen($.model.phase) ? close() : open(null)),
			PressedTriggerKey: () =>
				isPopupOpen($.model.phase) ? $.model : open(selectedIndexOf($.props.entries, $.props.value)),
			PressedListKey: ({ key }) => {
				if (key === "Escape") return close()
				if (isRovingKey(key)) {
					return Option.match(
						nextIndex(
							Arr.map(options, (option) => option.isDisabled !== true),
							$.model.highlighted,
							key,
						),
						{ onNone: () => $.model, onSome: highlight },
					)
				}
				return Option.match(
					Option.flatMap(Option.fromNullishOr($.model.highlighted), (index) =>
						Option.filter(Arr.get(options, index), (option) => option.isDisabled !== true),
					),
					{ onNone: () => $.model, onSome: (option) => select(option.value) },
				)
			},
			HoveredItem: ({ index }) => ($.model.highlighted === index ? $.model : highlight(index)),
			SelectedItem: ({ value }) => select(value),
			PressedOutside: close,
			CompletedMountSelect: () => $.model,
			ChangedPlacement: ({ side, align, isAlignedWithTrigger }) =>
				$.evolve({ side, align, isAlignedWithTrigger }),
			ChangedScrollArrows: ({ up, down }) =>
				$.model.scrollArrows.up === up && $.model.scrollArrows.down === down
					? $.model
					: $.evolve({ scrollArrows: { up, down } }),
			CompletedFocusSelectItem: () => $.model,
			PaintedPopup: ({ generation }) => painted($.model, generation),
			SettledPopupExit: ({ generation }) => settled($.model, generation),
		})
	},
	parts: (p, model) => {
		const { id, value } = p.props
		const state: SelectPartsState = { id, value, ...model }
		return {
			...state,
			/** `<SelectTrigger>`: a click toggles the list; arrows, Enter and Space open it. */
			trigger: p.part("button", (b) =>
				b
					.attrs(selectTriggerAttributes(state))
					.on("click", SelectMessage.ClickedTrigger())
					.on(
						"keydown",
						({ key }) =>
							TRIGGER_KEYS.has(key) ? SelectMessage.PressedTriggerKey({ key }) : undefined,
						{ preventDefault: true },
					),
			),
			/** The portal root: it runs the mount that places the popup and hears presses outside. */
			portal: p.part("div", (b) =>
				b
					.attrs(selectPortalAttributes(state))
					.onMount(MountSelect({ id, alignItemWithTrigger: p.props.alignItemWithTrigger })),
			),
			/** The popup takes the list keys: arrows, Home/End, Enter/Space, Escape. */
			popup: p.part("div", (b) =>
				b
					.ref(Popup)
					.attrs(selectPopupAttributes(state))
					.on(
						"keydown",
						({ key }) => (LIST_KEYS.has(key) ? SelectMessage.PressedListKey({ key }) : undefined),
						{ preventDefault: true },
					),
			),
			list: p.part("div", (b) => b.attrs(selectListAttributes(state))),
			/** One option, by its index in list order. */
			option: p.part("div", (b, index: number, option: SelectOption) => {
				const element = b
					.ref(Item.at(String(index)))
					.attrs(selectOptionAttributes(state, index, option))
				return option.isDisabled === true
					? element
					: element
							.on("pointermove", SelectMessage.HoveredItem({ index }))
							.on("click", SelectMessage.SelectedItem({ value: option.value }))
			}),
		}
	},
})

export type SelectViewInputs<M> = Readonly<{
	entries: ReadonlyArray<SelectEntry>
	/** Omit when the trigger is named by its value alone, as a bare `<SelectTrigger>` is. */
	ariaLabel?: string | undefined
	/** Inside a Base UI field: the field label (and description) that name the trigger. */
	labelledBy?: string | undefined
	describedBy?: string | undefined
	/** The field shows an error: the trigger reads `aria-invalid`. */
	isInvalid?: boolean | undefined
	size?: "sm" | "default" | "lg" | undefined
	className?: string | undefined
	/** `<SelectValue>`'s render function: the trigger's content for the value, listed or not. */
	renderValue?: ((value: string) => View.Children<M, never>) | undefined
	/** A `<SelectItem>`'s children when they are more than its label. */
	renderItem?: ((option: SelectOption) => View.Children<M, never>) | undefined
	/** `<SelectTrigger>` children placed before `<SelectValue>` (an icon). */
	leading?: View.Children<M, never> | undefined
	/** `<Select disabled>`: the trigger and hidden input are disabled and out of the tab order. */
	isDisabled?: boolean | undefined
	/** `<SelectPositioner alignItemWithTrigger={false}>`; pass the same as the `Select` prop. */
	alignItemWithTrigger?: boolean | undefined
	/** `<SelectValue placeholder>`: shown while no listed option matches the value. */
	placeholder?: string | undefined
}>

/** What `SelectView` draws through: a `Select`'s parts, or anything with the same shape. */
export interface SelectViewParts extends SelectPartsState {
	readonly trigger: View.Part<"button", []>
	readonly portal: View.Part<"div", []>
	readonly popup: View.Part<"div", []>
	readonly list: View.Part<"div", []>
	readonly option: View.Part<"div", [index: number, option: SelectOption]>
}

/** The popup sits over the trigger (`data-side="none"`), unless the caller anchors it below. */
const sideOf = (select: SelectViewParts, alignsItem: boolean | undefined): string =>
	alignsItem !== false && select.isAlignedWithTrigger ? "none" : select.side

const SelectItemView = <M>(
	h: Html.H<M>,
	select: SelectViewParts,
	inputs: SelectViewInputs<M>,
	item: SelectOption,
	index: number,
) =>
	select
		.option(h.div, index, item)
		.attrs({ class: cn(selectItemStyles), title: item.title })
		.children(
			item.value === select.value &&
				h.span
					.attrs({ "aria-hidden": "true", class: selectItemIndicatorStyles, "data-selected": "" })
					.children(
						IconTree(h, CheckIcon, "CheckIcon", { className: selectItemIndicatorIconStyles }),
					),
			h.div.class(selectItemTextStyles).children(inputs.renderItem?.(item) ?? [item.label]),
		)

/** Groups, separators and options, numbering options in list order as they render. */
const listChildren = <M>(h: Html.H<M>, select: SelectViewParts, inputs: SelectViewInputs<M>) =>
	Arr.mapAccum(inputs.entries, 0, (start, entry, entryIndex): [number, View.Content<M>] => {
		switch (entry._tag) {
			case "Separator":
				return [
					start,
					h.div.attrs({
						class: selectSeparatorStyles,
						"data-orientation": "horizontal",
						"data-slot": "select-separator",
						role: "presentation",
					}),
				]
			case "Item":
				return [Num.increment(start), SelectItemView(h, select, inputs, entry.item, start)]
			case "Group": {
				const labelId = `${select.id}-group-${entryIndex}`
				const isSelectLabel = entry.isSelectLabel ?? false
				return [
					Num.sum(start, entry.items.length),
					h.div
						.attrs({
							"aria-labelledby": isSelectLabel ? undefined : labelId,
							"data-slot": "select-group",
							role: "group",
						})
						.children(
							isSelectLabel
								? h.div
										.attrs({
											class: selectLabelStyles,
											"data-slot": "select-label",
											id: selectLabelId(select.id),
										})
										.children(entry.label)
								: h.div
										.attrs({
											"aria-hidden": "true",
											class: selectGroupLabelStyles,
											"data-slot": "select-group-label",
											id: labelId,
										})
										.children(entry.label),
							Arr.map(entry.items, (item, offset) =>
								SelectItemView(h, select, inputs, item, Num.sum(start, offset)),
							),
						),
				]
			}
		}
	})[1]

/** `SelectScrollUpArrow` / `SelectScrollDownArrow`, while the list can scroll that way. */
const ScrollArrow = <M>(h: Html.H<M>, side: string, direction: "up" | "down") =>
	h.div
		.attrs({
			"aria-hidden": "true",
			class: direction === "up" ? selectScrollUpArrowStyles : selectScrollDownArrowStyles,
			"data-direction": direction,
			"data-side": side,
			"data-slot": `select-scroll-${direction}-arrow`,
			"data-visible": "",
			style: styleText({ position: "absolute" }),
		})
		.children(
			direction === "up"
				? IconTree(h, ChevronUpIcon, "ChevronUpIcon", { className: selectScrollUpArrowIconStyles })
				: IconTree(h, ChevronDownIcon, "ChevronDownIcon", {
						className: selectScrollDownArrowIconStyles,
					}),
		)

const SelectPortal = <M>(h: Html.H<M>, select: SelectViewParts, inputs: SelectViewInputs<M>) => {
	const isOpen = isPopupOpen(select.phase)
	const side = sideOf(select, inputs.alignItemWithTrigger)
	const state = stateAttributes(select.phase)
	return select
		.portal(h.div)
		.key(`${select.id}-portal`)
		.children(
			h.div.attrs({
				"data-base-ui-inert": "",
				// Base UI's `inert: !open`: a closing list lets the pointer reach the page at once.
				inert: isOpen ? undefined : "",
				role: "presentation",
				style: styleText({ position: "fixed", inset: "0px", userSelect: "none" }),
			}),
			h.div
				.attrs({
					class: cn(selectPositionerStyles, !isOpen && "pointer-events-none"),
					"data-align": select.align,
					...state,
					"data-side": side,
					"data-slot": "select-positioner",
					role: "presentation",
				})
				.children(
					FocusGuard(h, "inside"),
					select
						.popup(h.div)
						.attrs({
							class: selectPopupStyles,
							"data-align": select.align,
							"data-base-ui-focusable": "",
							...state,
							"data-side": side,
							"data-slot": "select-popup",
							role: "presentation",
							tabindex: "-1",
						})
						.children(
							select.scrollArrows.up && ScrollArrow(h, side, "up"),
							// Keep the focused option and scroll position when the up arrow appears.
							h.div
								.key("surface")
								.class(selectPopupSurfaceStyles)
								.children(
									select
										.list(h.div)
										.attrs({
											class: `${cn(selectListStyles)} base-ui-disable-scrollbar`,
											style: styleText({
												position: "relative",
												maxHeight: "100%",
												overflow: "hidden auto",
											}),
										})
										.children(listChildren(h, select, inputs)),
								),
							select.scrollArrows.down && ScrollArrow(h, side, "down"),
						),
					FocusGuard(h, "inside"),
				),
		)
}

/**
 * `<SelectTrigger><SelectValue /></SelectTrigger>` and, while open, its portal: the
 * parts in order, for the caller to place (Base UI renders them as siblings).
 */
export const SelectView = <M>(
	h: Html.H<M>,
	select: SelectViewParts,
	inputs: SelectViewInputs<M>,
): ReadonlyArray<View.Content<M>> => {
	const options = optionsOf(inputs.entries)
	const selected = Arr.findFirst(options, (item) => item.value === select.value)
	const isOpen = isPopupOpen(select.phase)
	const isDisabled = inputs.isDisabled ?? false
	const trigger = select
		.trigger(h.button)
		.key("trigger")
		.attrs({
			"aria-label": inputs.ariaLabel,
			"aria-labelledby": inputs.labelledBy,
			"aria-describedby": inputs.describedBy,
			"aria-invalid": inputs.isInvalid === true ? "true" : undefined,
			class: cn(selectTriggerVariants({ size: inputs.size ?? "default" }), inputs.className),
			"data-disabled": isDisabled ? "" : undefined,
			"data-popup-side": isDisabled ? undefined : select.side,
			tabindex: isDisabled ? "-1" : "0",
		})
		.disabled(isDisabled)
		.children(
			inputs.leading ?? [],
			h.span
				.attrs({
					class: selectValueStyles,
					"data-placeholder":
						inputs.renderValue === undefined && Option.isNone(selected) ? "" : undefined,
					"data-slot": "select-value",
					// The trigger truncates a long value.
					title:
						inputs.renderValue === undefined
							? Option.getOrUndefined(Option.map(selected, (item) => item.label))
							: undefined,
				})
				.children(
					inputs.renderValue?.(select.value) ??
						Option.match(selected, {
							onNone: () => [inputs.placeholder ?? ""],
							onSome: (item) => [item.label],
						}),
				),
			h.span
				.attrs({
					"aria-hidden": "true",
					"data-popup-open": isOpen ? "" : undefined,
					"data-slot": "select-icon",
				})
				.children(
					IconTree(h, ChevronExpandYIcon, "ChevronExpandYIcon", {
						className: selectTriggerIconClassName,
					}),
				),
		)
	const hiddenInput = h.input
		.key("hidden-input")
		.attrs({
			"aria-hidden": "true",
			id: `${triggerId(select.id)}-hidden-input`,
			style: SR_ONLY_STYLE_TEXT,
			tabindex: "-1",
		})
		.disabled(isDisabled)
		.value(select.value)
	return isPopupMounted(select.phase)
		? [
				trigger,
				h.span.key("owner").attrs({
					"aria-owns": `${select.id}-portal`,
					style: styleText({
						clipPath: SR_ONLY_STYLE.clipPath,
						position: "fixed",
						top: "0px",
						left: "0px",
					}),
				}),
				hiddenInput,
				SelectPortal(h, select, inputs),
			]
		: [trigger, hiddenInput]
}
