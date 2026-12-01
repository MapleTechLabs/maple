// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import { Array as Arr, Record as Rec } from "effect"
import {
	comboboxInputAttributes,
	comboboxInputValue,
	comboboxItemAttributes,
	comboboxListAttributes,
	comboboxPickerTriggerAttributes,
	comboboxPortalAttributes,
	type ComboboxPartsState,
	comboboxTriggerAttributes,
	type ComboboxViewParts,
	queryOf,
} from "../Combobox"

// Parity tests draw a combobox view at any state without a running `Combobox`: each part sets the
// attributes the real one sets, without its handlers, ref or mount (none of them is markup).

type Attributes = Readonly<Record<string, string | undefined>>

/** A part that sets what the real one sets, without its handlers, ref or mount. */
const standIn =
	<Tag extends string, Args extends ReadonlyArray<unknown>>(
		attributes: (...args: Args) => Attributes,
	): View.Part<Tag, Args> =>
	(builder, ...args) =>
		Arr.reduce(
			Rec.toEntries(attributes(...args)),
			// An attribute set to `undefined` is not drawn: this only types the start of the chain.
			builder.attr("data-stand-in", undefined),
			(element, [name, value]) => element.attr(name, value),
		)

/** A combobox's parts at `state`, for a view drawn outside a running instance. */
export const standInParts = (state: ComboboxPartsState): ComboboxViewParts => ({
	...state,
	query: queryOf(state),
	input: standIn((options) => ({
		...comboboxInputAttributes(state, options),
		value: comboboxInputValue(state, options),
	})),
	trigger: standIn(() => comboboxTriggerAttributes(state)),
	pickerTrigger: standIn(() => comboboxPickerTriggerAttributes(state)),
	portal: standIn((args) => comboboxPortalAttributes(state, args)),
	frame: standIn(() => ({})),
	list: standIn((options) => comboboxListAttributes(state, options)),
	item: standIn((value, index, slot) => comboboxItemAttributes(state, value, index, slot)),
	option: standIn((_value: string, _index: number, _isPickedOnClick?: boolean) => ({})),
	removeChip: standIn((_value: string) => ({})),
	clearSelection: standIn(() => ({})),
	clearInput: standIn(() => ({})),
})
