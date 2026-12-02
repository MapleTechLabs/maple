import * as Animation from "@foldkit/ui/animation"
import { Array, Effect, Option, Queue, Schema, Stream, String as Str } from "effect"
import { Mount, type Update } from "foldkit"
import { defineMessageUnion } from "@maple/views/data/tagged-union"
import { anchoredPopup } from "./overlay/anchored"
import { containEscape, keepFocusOnPress } from "./overlay/portal"
import { initPopup, makeTransition, PopupState, portalId } from "./overlay/popup-state"
import { Align, positionDefaults, Side } from "./overlay/position"
import { isRovingKey, nextIndex } from "./overlay/roving"

/**
 * Base UI `Combobox` (multiple, with chips) and `Autocomplete` (`@maple/ui/combobox`,
 * `@maple/ui/autocomplete`): an input that filters a listbox. Focus stays in the input; the
 * highlighted option is its `aria-activedescendant`. The views are in `combobox-view.ts`.
 */

export const Mode = Schema.Literals(["single", "multiple", "autocomplete"])
export type Mode = typeof Mode.Type

export const Model = Schema.Struct({
	...PopupState.fields,
	mode: Mode,
	inputValue: Schema.String,
	highlighted: Schema.NullOr(Schema.Number),
	selected: Schema.Array(Schema.String),
	/** `autoHighlight="always"` (the command palette): the first match stays highlighted. */
	autoHighlight: Schema.Boolean,
})
export type Model = typeof Model.Type

export const inputId = (id: string): string => `${id}-input`
export const listId = (id: string): string => `${id}-list`
export const itemId = (id: string, index: number): string => `${inputId(id)}-${index}`

export const init = (
	id: string,
	mode: Mode,
	options: Readonly<{ selected?: ReadonlyArray<string>; isOpen?: boolean; autoHighlight?: boolean }> = {},
): Model => ({
	...initPopup(id, { isOpen: options.isOpen ?? false, side: "bottom", align: "start" }),
	mode,
	inputValue: mode === "single" ? (options.selected?.[0] ?? "") : "",
	highlighted: options.autoHighlight === true ? 0 : null,
	selected: options.selected ?? [],
	autoHighlight: options.autoHighlight ?? false,
})

/** Base UI's default filter: a case-insensitive "contains" on the option's label. */
export const filterItems = (items: ReadonlyArray<string>, query: string): ReadonlyArray<string> =>
	Str.trim(query) === ""
		? items
		: Array.filter(items, (item) =>
				Str.includes(Str.toLocaleLowerCase()(Str.trim(query)))(Str.toLocaleLowerCase()(item)),
			)

/** The query the list filters by: a single combobox still reading its value shows every item. */
export const queryOf = (model: Model): string =>
	model.mode === "single" && model.inputValue === model.selected[0] ? "" : model.inputValue

/** The items the list shows for the current input. */
export const visibleItems = (model: Model, items: ReadonlyArray<string>): ReadonlyArray<string> =>
	filterItems(items, queryOf(model))

export const Message = /* @__PURE__ */ defineMessageUnion({
	ChangedInput: { value: Schema.String },
	ClickedInput: {},
	ClickedTrigger: {},
	/** A `<ComboboxTrigger>` opening its popup list: the selected value starts highlighted. */
	ClickedTriggerOf: { items: Schema.Array(Schema.String) },
	/** An input click on a single combobox that opens on its selected value, highlighted. */
	ClickedInputOf: { items: Schema.Array(Schema.String), selected: Schema.NullOr(Schema.String) },
	HighlightedItem: { index: Schema.NullOr(Schema.Number) },
	/** `items` unfiltered: `update` filters by the current input, so a key typed in the same frame counts. */
	PressedInputKey: {
		key: Schema.String,
		items: Schema.Array(Schema.String),
		/** The list shows every item whatever is typed (see `SingleViewInputs.isUnfiltered`). */
		isUnfiltered: Schema.optional(Schema.Boolean),
	},
	ClickedItem: { value: Schema.String },
	RemovedChip: { value: Schema.String },
	/** The multi-select's clear button emptied the selection. */
	ClearedSelection: {},
	PressedEscape: {},
	PressedOutside: {},
	CompletedMountCombobox: {},
	ChangedPlacement: { side: Side, align: Align },
	GotAnimationMessage: { message: Animation.Message },
})
export type Message = typeof Message.Type

export const OutMessage = /* @__PURE__ */ defineMessageUnion({
	ChangedSelection: { selected: Schema.Array(Schema.String) },
	ChangedValue: { value: Schema.String },
})
export type OutMessage = typeof OutMessage.Type

// The frame around the popup carries the motion classes, so the exit waits on it.
const transition = makeTransition<Model, Message>(
	(message) => Message.GotAnimationMessage({ message }),
	"WaitForComboboxExit",
	(id) => `#${CSS.escape(portalId(id))} [data-popup-frame]`,
)
export const WaitForComboboxExit = transition.WaitForExit

type UpdateReturn = Update.ReturnWithOutMessage<Model, Message, OutMessage>

const toggle = (selected: ReadonlyArray<string>, value: string): ReadonlyArray<string> =>
	selected.includes(value) ? Array.filter(selected, (item) => item !== value) : [...selected, value]

/** Closing a single combobox puts its value back in the input. */
const closed = (model: Model): UpdateReturn =>
	transition.close({
		...model,
		highlighted: null,
		inputValue: model.mode === "single" ? (model.selected[0] ?? "") : model.inputValue,
	})

/**
 * A multiple combobox toggles the value and stays open; a single one selects it, an autocomplete
 * fills the input, and both close.
 */
const pick = (model: Model, value: string): UpdateReturn => {
	if (model.mode === "multiple") {
		const selected = toggle(model.selected, value)
		return {
			model: { ...model, selected, inputValue: "" },
			outMessage: OutMessage.ChangedSelection({ selected }),
		}
	}
	const selected = model.mode === "single" ? [value] : model.selected
	return {
		...transition.close({ ...model, selected, inputValue: value, highlighted: null }),
		outMessage: OutMessage.ChangedValue({ value }),
	}
}

export const update = (model: Model, message: Message): UpdateReturn =>
	Message.match<UpdateReturn>(message, {
		ChangedInput: ({ value }) =>
			transition.open({ ...model, inputValue: value, highlighted: model.autoHighlight ? 0 : null }),
		ClickedInput: () => transition.open(model),
		ClickedTrigger: () => (model.isOpen ? closed(model) : transition.open(model)),
		ClickedInputOf: ({ items, selected }) => {
			if (model.isOpen) return { model }
			const index = selected === null ? -1 : items.indexOf(selected)
			return transition.open({ ...model, highlighted: index === -1 ? null : index })
		},
		ClickedTriggerOf: ({ items }) => {
			if (model.isOpen) return closed(model)
			const index = model.selected[0] === undefined ? -1 : items.indexOf(model.selected[0])
			return transition.open({ ...model, inputValue: "", highlighted: index === -1 ? null : index })
		},
		HighlightedItem: ({ index }) =>
			model.highlighted === index ? { model } : { model: { ...model, highlighted: index } },
		PressedInputKey: ({ key, items, isUnfiltered }) => {
			const values = isUnfiltered === true ? items : visibleItems(model, items)
			if (key === "Escape") return closed(model)
			if (isRovingKey(key)) {
				const next = nextIndex(
					Array.map(values, () => true),
					model.highlighted,
					key,
				)
				return { model: { ...model, highlighted: Option.getOrNull(next) } }
			}
			return Option.match(
				Option.flatMap(Option.fromNullishOr(model.highlighted), (index) => Array.get(values, index)),
				{ onNone: () => ({ model }), onSome: (value) => pick(model, value) },
			)
		},
		ClickedItem: ({ value }) => pick(model, value),
		RemovedChip: ({ value }) => {
			const selected = Array.filter(model.selected, (item) => item !== value)
			return { model: { ...model, selected }, outMessage: OutMessage.ChangedSelection({ selected }) }
		},
		ClearedSelection: () => ({
			model: { ...model, selected: [] },
			outMessage: OutMessage.ChangedSelection({ selected: [] }),
		}),
		PressedEscape: () => closed(model),
		PressedOutside: () => closed(model),
		CompletedMountCombobox: () => ({ model }),
		ChangedPlacement: ({ side, align }) => ({ model: { ...model, side, align } }),
		GotAnimationMessage: ({ message: animationMessage }) =>
			transition.foldAnimation(model, animationMessage),
	})

/** Portal, inert marker and placement under the anchor (the chips field or the input group). */
export const MountCombobox = /* @__PURE__ */ Mount.defineStream("MountCombobox", {
	args: {
		slot: Schema.String,
		anchorSelector: Schema.String,
		/** Where the popup is placed when not under `anchorSelector` (which still counts as inside). */
		positionSelector: Schema.optional(Schema.String),
		/** A `<ComboboxTrigger>`: focus moves into the popup and returns to this id on close. */
		returnFocusId: Schema.optional(Schema.String),
		sideOffset: Schema.optional(Schema.Number),
	},
	messages: [Message.CompletedMountCombobox, Message.ChangedPlacement, Message.PressedOutside],
	execute: ({ element, slot, anchorSelector, positionSelector, returnFocusId, sideOffset }) =>
		anchoredPopup(element, {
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
			Stream.map((event) => {
				switch (event._tag) {
					case "Mounted":
						return Message.CompletedMountCombobox()
					case "Placed":
						return Message.ChangedPlacement({
							side: event.placed.side,
							align: event.placed.align,
						})
					case "PressedOutside":
						return Message.PressedOutside()
				}
			}),
			Stream.merge(escapeContained(anchorSelector)),
			// A press on the list leaves focus in the input that takes the keys: the field's own, or
			// the popup's search input. Left on the listbox, Escape and Enter reached nothing.
			Stream.merge(pressesKeepFocus(element)),
			// A popup with its own search input: Escape there is stopped at the portal, which the
			// anchor does not enclose. A field's list instead closes once focus leaves the field.
			Stream.merge(
				returnFocusId === undefined
					? focusLeaves(element, anchorSelector)
					: escapeContainedIn(element),
			),
		),
})

type PressedOutside = Extract<Message, { _tag: "PressedOutside" }>

/** Base UI keeps focus in the input while the list is pressed, so typing, Enter and Escape go on working. */
export const pressesKeepFocus = (root: Element): Stream.Stream<never> =>
	Stream.callback<never>(() => keepFocusOnPress(root).pipe(Effect.andThen(Effect.never)))

/** Focus moved (Tab) to something outside the field and its list: the list closes, as on a press outside. */
export const focusLeaves = (
	root: Pick<Element, "contains">,
	anchorSelector: string,
): Stream.Stream<PressedOutside> =>
	Stream.callback<PressedOutside>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const onFocusIn = (event: Event) => {
					const target = event.target
					if (!(target instanceof Element)) return
					if (root.contains(target) || target.closest(anchorSelector) !== null) return
					Queue.offerUnsafe(queue, Message.PressedOutside())
				}
				document.addEventListener("focusin", onFocusIn)
				return onFocusIn
			}),
			(onFocusIn) => Effect.sync(() => document.removeEventListener("focusin", onFocusIn)),
		).pipe(Effect.andThen(Effect.never)),
	)

/** Escape typed in the popup's own input stops at the portal, short of an enclosing dialog or page. */
export const escapeContainedIn = (root: Element): Stream.Stream<never> =>
	Stream.callback<never>(() => containEscape(root).pipe(Effect.andThen(Effect.never)))

/** While the list is open, Escape in the input closes it and stops short of an enclosing dialog. */
export const escapeContained = (anchorSelector: string): Stream.Stream<never> =>
	Stream.callback<never>(() =>
		Option.match(Option.fromNullishOr(document.querySelector(anchorSelector)), {
			onNone: () => Effect.never,
			onSome: (anchor) => containEscape(anchor).pipe(Effect.andThen(Effect.never)),
		}),
	)
