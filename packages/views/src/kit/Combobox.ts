import { Mount, UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { Array as Arr, Option, Schema, Stream, String as Str } from "effect"
import {
	escapeContained,
	escapeContainedIn,
	filterItems,
	focusLeaves,
	inputId,
	itemId,
	listId,
	Mode,
	pressesKeepFocus,
} from "./combobox.helpers"
import { anchoredPopup } from "./overlay/anchored"
import { Align, positionDefaults, Side } from "./overlay/position"
import { isRovingKey, nextIndex } from "./overlay/roving"
import { liftToTopLayer } from "./overlay/top-layer"
import {
	closing,
	isPopupMounted,
	isPopupOpen,
	opening,
	painted,
	PopupPresence,
	settled,
	waitForEnter,
	waitForExit,
	type PopupPhase,
} from "./presence"

// Base UI `Combobox` (single, or multiple with chips) and `Autocomplete` (Effect UI): an input
// that filters a listbox, as `../ui/combobox` runs it. Focus stays in the input; the highlighted
// option is its `aria-activedescendant`. `Combobox` is headless: it owns the open state, the
// typed text and the highlight, and its parts carry the ids, ARIA and handlers. The views that
// draw it as the Foldkit kit does are in `./ComboboxView`, `./Autocomplete` and `./ComboboxPicker`.
// The caller owns the selection: a pick is `ChangedValue` or `ChangedSelection`.

export { filterItems, inputId, itemId, listId, Mode } from "./combobox.helpers"

export const ComboboxProps = Schema.Struct({
	/** The element ids' stem (`<id>-input`, `<id>-list`, `<id>-input-<n>`). */
	id: Schema.String,
	mode: Mode,
	/** Every item, unfiltered (unless `isUnfiltered`): the keys move through the ones shown. */
	items: Schema.Array(Schema.String),
	/** The selection: one value for a single combobox, none for an autocomplete. */
	selected: Schema.Array(Schema.String),
	/** The list shows every item whatever is typed: the caller filters `items` by the query. */
	isUnfiltered: Schema.optional(Schema.Boolean),
	/** Opening from the input highlights the selected item (a single Base UI combobox with a value). */
	highlightsSelected: Schema.optional(Schema.Boolean),
	/** `autoHighlight="always"` (the command palette): the first match stays highlighted. */
	autoHighlight: Schema.optional(Schema.Boolean),
	/**
	 * A multiple combobox that takes any text: Enter with nothing highlighted, a comma or leaving the
	 * field adds what is typed, and Backspace in an empty input removes the last chip.
	 */
	acceptsTyped: Schema.optional(Schema.Boolean),
	/** `defaultOpen`: read once, at mount. */
	initialOpen: Schema.optional(Schema.Boolean),
	/** An autocomplete's text at mount (an edit form's saved value); read once. */
	initialInput: Schema.optional(Schema.String),
	/** What a closed single combobox's input reads for its value (a name for a `name::type` value). */
	selectedLabel: Schema.optional(Schema.String),
})
export type ComboboxProps = typeof ComboboxProps.Type

export const ComboboxModel = Schema.Struct({
	...PopupPresence,
	side: Side,
	align: Align,
	inputValue: Schema.String,
	highlighted: Schema.NullOr(Schema.Finite),
})
export type ComboboxModel = typeof ComboboxModel.Type

export const ComboboxMessage = UiSchema.TaggedEnum({
	ChangedInput: { value: Schema.String },
	ClickedInput: {},
	/** The chevron beside the input. */
	ClickedTrigger: {},
	/** A `<ComboboxTrigger>` opening its popup list: the search starts empty, the pick highlighted. */
	ClickedPickerTrigger: {},
	HighlightedItem: { index: Schema.NullOr(Schema.Finite) },
	PressedInputKey: { key: Schema.String },
	/** Focus left an input that takes typed text. */
	BlurredInput: {},
	ClickedItem: { value: Schema.String },
	RemovedChip: { value: Schema.String },
	/** The multi-select's clear button emptied the selection. */
	ClearedSelection: {},
	PressedOutside: {},
	CompletedMountCombobox: {},
	ChangedPlacement: { side: Side, align: Align },
	PaintedPopup: { generation: Schema.Finite },
	SettledPopupExit: { generation: Schema.Finite },
})
export type ComboboxMessage = typeof ComboboxMessage.Type

/** What changed a multiple combobox's selection: a caller that treats typed text as an entry needs to know. */
export const SelectionCause = Schema.Literals(["Picked", "Entered", "RemovedChip", "Cleared"])
export type SelectionCause = typeof SelectionCause.Type

export const ComboboxEvents = UiSchema.TaggedEnum({
	/**
	 * A multiple combobox's new selection, and what changed it: a list item clicked (`Picked`), Enter
	 * on the highlighted one or typed text added (`Entered`), a chip removed (`RemovedChip`) or the
	 * clear button.
	 */
	ChangedSelection: { selected: Schema.Array(Schema.String), cause: SelectionCause },
	/** A single combobox's pick, or the text an autocomplete pick filled in. */
	ChangedValue: { value: Schema.String },
	/** What the input now holds, for a caller that filters `items` itself. */
	ChangedInput: { value: Schema.String },
})

/** The query the list filters by: a single combobox still reading its value shows every item. */
export const queryOf = (
	state: Readonly<{ mode: Mode; inputValue: string; selected: ReadonlyArray<string> }>,
) => (state.mode === "single" && state.inputValue === state.selected[0] ? "" : state.inputValue)

/** The items the list shows for the current input. */
export const visibleItems = (
	state: Readonly<{
		mode: Mode
		inputValue: string
		selected: ReadonlyArray<string>
		items: ReadonlyArray<string>
		isUnfiltered?: boolean | undefined
	}>,
): ReadonlyArray<string> =>
	state.isUnfiltered === true ? state.items : filterItems(state.items, queryOf(state))

/** The frame around the popup carries the motion classes, so the exit waits on it. */
const Frame = Html.ref("Combobox.frame", "span")

const PlacedEvent = Schema.Union([
	ComboboxMessage.cases.CompletedMountCombobox,
	ComboboxMessage.cases.ChangedPlacement,
	ComboboxMessage.cases.PressedOutside,
])
type PlacedEvent = typeof PlacedEvent.Type

/** Inert marking and placement under the anchor (the chips field or the input group), lifted to the top layer in place. */
export const MountCombobox = Mount.makeStream(
	"MountCombobox",
	{
		args: {
			slot: Schema.String,
			anchorSelector: Schema.String,
			/** Where the popup is placed when not under `anchorSelector` (which still counts as inside). */
			positionSelector: Schema.optional(Schema.String),
			/** A `<ComboboxTrigger>`: focus moves into the popup and returns to this id on close. */
			returnFocusId: Schema.optional(Schema.String),
			sideOffset: Schema.optional(Schema.Finite),
		},
	},
	(element: Element, { slot, anchorSelector, positionSelector, returnFocusId, sideOffset }) =>
		anchoredPopup(element, {
			lift: liftToTopLayer,
			positionerSelector: `[data-slot=${slot}-positioner]`,
			popupSelector: `[data-slot=${slot}-popup]`,
			config: {
				...positionDefaults,
				anchor: { _tag: "Selector", selector: positionSelector ?? anchorSelector },
				side: "bottom",
				align: "start",
				sideOffset: sideOffset ?? 4,
				fallbackAxisSide: "none",
				// `ComboboxPositioner` passes `lazyFlip: true`: a flipped list keeps its side while open.
				lazyFlip: true,
			},
			insideSelectors: [anchorSelector],
			markOutside: Option.some({ mark: true, ariaHidden: true, keep: [anchorSelector] }),
			lockScroll: false,
			focus:
				returnFocusId === undefined
					? Option.none()
					: Option.some({
							returnFocusId: Option.some(returnFocusId),
							initialFocus: "first-tabbable",
						}),
		}).pipe(
			Stream.map((event): PlacedEvent => {
				switch (event._tag) {
					case "Mounted":
						return ComboboxMessage.CompletedMountCombobox()
					case "Placed":
						return ComboboxMessage.ChangedPlacement({
							side: event.placed.side,
							align: event.placed.align,
						})
					case "PressedOutside":
						return ComboboxMessage.PressedOutside()
				}
			}),
			Stream.merge(escapeContained(anchorSelector)),
			// A press on the list leaves focus in the input that takes the keys.
			Stream.merge(pressesKeepFocus(element)),
			// A popup with its own search input stops Escape at the portal; a field's list closes once
			// focus leaves the field.
			Stream.merge(
				returnFocusId === undefined
					? focusLeaves(element, anchorSelector).pipe(
							Stream.map(() => ComboboxMessage.PressedOutside()),
						)
					: escapeContainedIn(element),
			),
		),
)

export type MountComboboxArgs = Parameters<typeof MountCombobox>[0]

/** What the parts read: the props and the Model. */
export type ComboboxPartsState = ComboboxModel &
	Readonly<{
		id: string
		mode: Mode
		items: ReadonlyArray<string>
		selected: ReadonlyArray<string>
		isUnfiltered?: boolean | undefined
	}>

type Attributes = Readonly<Record<string, string | undefined>>

/** How a view draws the input: its slot and name, and how the popup state reads on it. */
export type ComboboxInputOptions = Readonly<{
	slot: string
	ariaLabel?: string | undefined
	placeholder?: string | undefined
	/** An inline list (the command palette) has no popup side, and Escape is the page's. */
	isInline?: boolean | undefined
	/** The field reads closed although open: a chips field with no list to show. */
	readsClosed?: boolean | undefined
	/** The input shows the query rather than the value (a picker's search field). */
	showsQuery?: boolean | undefined
}>

/** The input's combobox attributes and popup state (the `input` part sets them, with its value). */
export const comboboxInputAttributes = (
	state: ComboboxPartsState,
	options: ComboboxInputOptions,
): Attributes => {
	const isOpen = options.readsClosed !== true && isPopupOpen(state.phase)
	const isVisible = options.readsClosed !== true && isPopupMounted(state.phase)
	return {
		"aria-activedescendant": state.highlighted === null ? undefined : itemId(state.id, state.highlighted),
		"aria-autocomplete": "list",
		"aria-controls": isVisible ? listId(state.id) : undefined,
		"aria-expanded": isOpen ? "true" : "false",
		"aria-haspopup": "listbox",
		"aria-label": options.ariaLabel,
		autocapitalize: "none",
		autocomplete: "off",
		autocorrect: "off",
		"data-popup-open": isOpen ? "" : undefined,
		"data-popup-side": isOpen && options.isInline !== true ? state.side : undefined,
		"data-pressed": isOpen ? "" : undefined,
		"data-slot": options.slot,
		id: inputId(state.id),
		placeholder: options.placeholder,
		role: "combobox",
		spellcheck: "false",
	}
}

/** What the input shows. */
export const comboboxInputValue = (state: ComboboxPartsState, options: ComboboxInputOptions): string =>
	options.showsQuery === true ? queryOf(state) : state.inputValue

/** The chevron beside the input. */
export const comboboxTriggerAttributes = (state: ComboboxPartsState): Attributes => ({
	"aria-expanded": isPopupOpen(state.phase) ? "true" : "false",
	"aria-haspopup": "listbox",
	"aria-label": "Show options",
	"data-slot": "combobox-trigger",
	type: "button",
})

/** A `<ComboboxTrigger>` that opens the popup with its own search input. */
export const comboboxPickerTriggerAttributes = (state: ComboboxPartsState): Attributes => {
	const isOpen = isPopupOpen(state.phase)
	return {
		id: `${state.id}-trigger`,
		"aria-expanded": isOpen ? "true" : "false",
		"aria-haspopup": "dialog",
		role: "combobox",
		"aria-controls": isPopupMounted(state.phase) ? `${state.id}-popup` : undefined,
		"data-popup-open": isOpen ? "" : undefined,
	}
}

export const comboboxPortalAttributes = (
	state: ComboboxPartsState,
	options: Readonly<{ nestedIn?: string | undefined }>,
): Attributes => ({
	"data-base-ui-portal": "",
	"data-nested-in": options.nestedIn,
	id: `${state.id}-portal`,
})

/** The listbox; a picker's list (focus in its search input) names its active option itself. */
export const comboboxListAttributes = (
	state: ComboboxPartsState,
	options: Readonly<{ slot: string; hasOwnSearch: boolean }>,
): Attributes => ({
	"aria-multiselectable": state.mode === "multiple" ? "true" : undefined,
	"aria-activedescendant":
		options.hasOwnSearch && state.highlighted !== null ? itemId(state.id, state.highlighted) : undefined,
	"data-slot": `${options.slot}-list`,
	id: listId(state.id),
	role: "listbox",
	tabindex: "-1",
})

/** One option; an autocomplete's options carry no selection. */
export const comboboxItemAttributes = (
	state: ComboboxPartsState,
	value: string,
	index: number,
	slot: "combobox" | "autocomplete",
): Attributes => {
	const isSelected = slot === "combobox" && Arr.contains(state.selected, value)
	return {
		"aria-selected": slot === "combobox" ? (isSelected ? "true" : "false") : undefined,
		"data-highlighted": state.highlighted === index ? "" : undefined,
		"data-selected": isSelected ? "" : undefined,
		"data-slot": `${slot}-item`,
		id: itemId(state.id, index),
		role: "option",
	}
}

const INPUT_KEYS: ReadonlySet<string> = new Set(["ArrowDown", "ArrowUp", "Home", "End", "Enter"])

const ComboboxDef = Html.component({
	name: "Combobox",
	props: ComboboxProps,
	model: ComboboxModel,
	message: ComboboxMessage,
	events: ComboboxEvents,
})

const enter = (generation: number) =>
	waitForEnter(generation, (generation) => ComboboxMessage.PaintedPopup({ generation }))

const exit = (generation: number) =>
	waitForExit(Frame, generation, (generation) => ComboboxMessage.SettledPopupExit({ generation }))

const toggle = (selected: ReadonlyArray<string>, value: string): ReadonlyArray<string> =>
	Arr.contains(selected, value) ? Arr.filter(selected, (item) => item !== value) : [...selected, value]

const initialModel = (props: ComboboxProps): ComboboxModel => ({
	phase: props.initialOpen === true ? "open" : "closed",
	generation: 0,
	side: "bottom",
	align: "start",
	inputValue:
		props.mode === "single"
			? (props.selectedLabel ?? props.selected[0] ?? "")
			: (props.initialInput ?? ""),
	highlighted: props.autoHighlight === true ? 0 : null,
})

const indexIn = (items: ReadonlyArray<string>, value: string | undefined): number | null =>
	value === undefined ? null : Option.getOrNull(Arr.findFirstIndex(items, (item) => item === value))

export const Combobox = ComboboxDef.make({
	init: ($) => initialModel($.props),
	update: ($, message) => {
		const props = $.props
		const open = (fields: Partial<Pick<ComboboxModel, "inputValue" | "highlighted">>) => {
			const next = opening($.model)
			return next === undefined
				? $.evolve(fields)
				: $.evolve({ ...fields, ...next }).run(enter(next.generation))
		}
		/** Closing a single combobox puts its value back in the input. */
		const close = (inputValue?: string) => {
			const next = closing($.model)
			const fields = {
				highlighted: null,
				inputValue:
					inputValue ??
					(props.mode === "single"
						? (props.selectedLabel ?? props.selected[0] ?? "")
						: $.model.inputValue),
			}
			return next === undefined
				? $.evolve(fields)
				: $.evolve({ ...fields, ...next }).run(exit(next.generation))
		}
		/** A multiple combobox toggles the value and stays open; a single one or an autocomplete closes. */
		const pick = (value: string, cause: SelectionCause) =>
			props.mode === "multiple"
				? $.evolve({ inputValue: "" }).emit(
						ComboboxEvents.ChangedSelection({ selected: toggle(props.selected, value), cause }),
					)
				: close(value).emit(ComboboxEvents.ChangedValue({ value }))
		/** Adds the text as typed; the caller normalizes it. */
		const addTyped = () => {
			const typed = Str.trim($.model.inputValue)
			return props.acceptsTyped !== true || typed === ""
				? $.model
				: $.evolve({ inputValue: "", highlighted: null }).emit(
						ComboboxEvents.ChangedSelection({
							selected: Arr.dedupe([...props.selected, typed]),
							cause: "Entered",
						}),
					)
		}
		return ComboboxMessage.match(message, {
			ChangedInput: ({ value }) =>
				open({ inputValue: value, highlighted: props.autoHighlight === true ? 0 : null }).emit(
					ComboboxEvents.ChangedInput({ value }),
				),
			ClickedInput: () => {
				if (props.highlightsSelected !== true) return open({})
				if (isPopupOpen($.model.phase)) return $.model
				return open({ highlighted: indexIn(props.items, props.selected[0]) })
			},
			ClickedTrigger: () => (isPopupOpen($.model.phase) ? close() : open({})),
			ClickedPickerTrigger: () =>
				isPopupOpen($.model.phase)
					? close()
					: open({ inputValue: "", highlighted: indexIn(props.items, props.selected[0]) }),
			HighlightedItem: ({ index }) =>
				$.model.highlighted === index ? $.model : $.evolve({ highlighted: index }),
			PressedInputKey: ({ key }) => {
				const values = visibleItems({ ...props, inputValue: $.model.inputValue })
				if (key === "Escape") return close()
				if (key === ",") return addTyped()
				if (key === "Backspace")
					return $.emit(
						ComboboxEvents.ChangedSelection({
							selected: Arr.dropRight(props.selected, 1),
							cause: "RemovedChip",
						}),
					)
				if (isRovingKey(key)) {
					const next = nextIndex(
						Arr.map(values, () => true),
						$.model.highlighted,
						key,
					)
					return $.evolve({ highlighted: Option.getOrNull(next) })
				}
				return Option.match(
					Option.flatMap(Option.fromNullishOr($.model.highlighted), (index) =>
						Arr.get(values, index),
					),
					{ onNone: addTyped, onSome: (value) => pick(value, "Entered") },
				)
			},
			BlurredInput: addTyped,
			ClickedItem: ({ value }) => pick(value, "Picked"),
			RemovedChip: ({ value }) =>
				$.emit(
					ComboboxEvents.ChangedSelection({
						selected: Arr.filter(props.selected, (item) => item !== value),
						cause: "RemovedChip",
					}),
				),
			ClearedSelection: () =>
				$.emit(ComboboxEvents.ChangedSelection({ selected: [], cause: "Cleared" })),
			PressedOutside: () => close(),
			CompletedMountCombobox: () => $.model,
			ChangedPlacement: ({ side, align }) => $.evolve({ side, align }),
			PaintedPopup: ({ generation }) => painted($.model, generation),
			SettledPopupExit: ({ generation }) => settled($.model, generation),
		})
	},
	parts: (p, model) => {
		const state: ComboboxPartsState = {
			...model,
			id: p.props.id,
			mode: p.props.mode,
			items: p.props.items,
			selected: p.props.selected,
			isUnfiltered: p.props.isUnfiltered,
		}
		/** Keys that only typed text needs; Backspace edits the text while there is any. */
		const isTypedKey = (key: string): boolean =>
			p.props.acceptsTyped === true &&
			(key === "," || (key === "Backspace" && model.inputValue === "" && p.props.selected.length > 0))
		/** Escape closes an open list; with none open it is left to the dialog around the input. */
		const isListKey = (key: string, isInline: boolean): boolean =>
			key === "Escape" ? !isInline && isPopupOpen(model.phase) : INPUT_KEYS.has(key)
		return {
			...state,
			query: queryOf(state),
			/** The input: typing filters and opens, arrows move the highlight, Enter picks it. */
			input: p.part("input", (b, options: ComboboxInputOptions) => {
				const input = b
					.attrs(comboboxInputAttributes(state, options))
					.value(comboboxInputValue(state, options))
					.on("input", ({ value }) => ComboboxMessage.ChangedInput({ value }))
					.on("click", ComboboxMessage.ClickedInput())
					.on(
						"keydown",
						({ key }) =>
							isTypedKey(key) || isListKey(key, options.isInline === true)
								? ComboboxMessage.PressedInputKey({ key })
								: undefined,
						{ preventDefault: true },
					)
				return p.props.acceptsTyped === true
					? input.on("blur", ComboboxMessage.BlurredInput())
					: input
			}),
			/** The chevron beside the input toggles the list. */
			trigger: p.part("button", (b) =>
				b.attrs(comboboxTriggerAttributes(state)).on("click", ComboboxMessage.ClickedTrigger()),
			),
			/** A `<ComboboxTrigger>` button that opens the list with its own search input. */
			pickerTrigger: p.part("button", (b) =>
				b
					.attrs(comboboxPickerTriggerAttributes(state))
					.on("click", ComboboxMessage.ClickedPickerTrigger()),
			),
			/** The portal root runs the mount that places the popup and hears presses outside. */
			portal: p.part(
				"div",
				(b, args: MountComboboxArgs & Readonly<{ nestedIn?: string | undefined }>) =>
					b.attrs(comboboxPortalAttributes(state, args)).onMount(
						MountCombobox({
							slot: args.slot,
							anchorSelector: args.anchorSelector,
							positionSelector: args.positionSelector,
							returnFocusId: args.returnFocusId,
							sideOffset: args.sideOffset,
						}),
					),
			),
			/** The frame carries the motion classes: the exit transition is read from it. */
			frame: p.part("span", (b) => b.ref(Frame)),
			list: p.part("div", (b, options: Readonly<{ slot: string; hasOwnSearch: boolean }>) =>
				b.attrs(comboboxListAttributes(state, options)),
			),
			item: p.part("div", (b, value: string, index: number, slot: "combobox" | "autocomplete") =>
				b
					.attrs(comboboxItemAttributes(state, value, index, slot))
					.on("pointermove", ComboboxMessage.HighlightedItem({ index }))
					.on("click", ComboboxMessage.ClickedItem({ value })),
			),
			/**
			 * A row another view draws (a command palette's): the highlight follows the pointer and a
			 * click picks `value`, unless `isPickedOnClick` is false (the caller handles the click).
			 */
			option: p.part(
				["div", "a"],
				(b, value: string, index: number, isPickedOnClick: boolean = true) => {
					const hovered = b.on("pointermove", ComboboxMessage.HighlightedItem({ index }))
					return isPickedOnClick
						? hovered.on("click", ComboboxMessage.ClickedItem({ value }))
						: hovered
				},
			),
			/** A chip's remove button. */
			removeChip: p.part("button", (b, value: string) =>
				b.on("click", ComboboxMessage.RemovedChip({ value })),
			),
			/** Empties the selection. */
			clearSelection: p.part("button", (b) => b.on("click", ComboboxMessage.ClearedSelection())),
			/** An autocomplete's clear button: empties the input. */
			clearInput: p.part("button", (b) => b.on("click", ComboboxMessage.ChangedInput({ value: "" }))),
		}
	},
})

/** What the combobox views draw through: a `Combobox`'s parts, or anything with the same shape. */
export interface ComboboxViewParts extends ComboboxPartsState {
	readonly query: string
	readonly input: View.Part<"input", [options: ComboboxInputOptions]>
	readonly trigger: View.Part<"button", []>
	readonly pickerTrigger: View.Part<"button", []>
	readonly portal: View.Part<"div", [args: MountComboboxArgs & Readonly<{ nestedIn?: string | undefined }>]>
	readonly frame: View.Part<"span", []>
	readonly list: View.Part<"div", [options: Readonly<{ slot: string; hasOwnSearch: boolean }>]>
	readonly item: View.Part<"div", [value: string, index: number, slot: "combobox" | "autocomplete"]>
	readonly option: View.Part<"div" | "a", [value: string, index: number, isPickedOnClick?: boolean]>
	readonly removeChip: View.Part<"button", [value: string]>
	readonly clearSelection: View.Part<"button", []>
	readonly clearInput: View.Part<"button", []>
}

export type { PopupPhase }
