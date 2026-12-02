import { Array, Effect, Option, Queue, Schema, Stream, String as Str } from "effect"
import { containEscape, keepFocusOnPress } from "./overlay/portal"
import { initPopup, PopupState } from "./overlay/popup-state.helpers"

// The framework-free part of `./combobox`: what Effect UI code takes from it.

/**
 * Base UI `Combobox` (multiple, with chips) and `Autocomplete` (`@maple/ui/combobox`,
 * `@maple/ui/autocomplete`): an input that filters a listbox. Focus stays in the input; the
 * highlighted option is its `aria-activedescendant`. The views are in `combobox-view.ts`.
 */

export const Mode = Schema.Literals(["single", "multiple", "autocomplete"])
export type Mode = typeof Mode.Type

export const inputId = (id: string): string => `${id}-input`
export const listId = (id: string): string => `${id}-list`
export const itemId = (id: string, index: number): string => `${inputId(id)}-${index}`

/** Base UI's default filter: a case-insensitive "contains" on the option's label. */
export const filterItems = (items: ReadonlyArray<string>, query: string): ReadonlyArray<string> =>
	Str.trim(query) === ""
		? items
		: Array.filter(items, (item) =>
				Str.includes(Str.toLocaleLowerCase()(Str.trim(query)))(Str.toLocaleLowerCase()(item)),
			)

/** Base UI keeps focus in the input while the list is pressed, so typing, Enter and Escape go on working. */
export const pressesKeepFocus = (root: Element): Stream.Stream<never> =>
	Stream.callback<never>(() => keepFocusOnPress(root).pipe(Effect.andThen(Effect.never)))

/** Focus moved (Tab) to something outside the field and its list: the list closes, as on a press outside. */
export const focusLeaves = (root: Pick<Element, "contains">, anchorSelector: string): Stream.Stream<void> =>
	Stream.callback<void>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const onFocusIn = (event: Event) => {
					const target = event.target
					if (!(target instanceof Element)) return
					if (root.contains(target) || target.closest(anchorSelector) !== null) return
					Queue.offerUnsafe(queue, undefined)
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
