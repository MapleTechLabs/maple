import { Number as Num, Array as Arr, Order, String as Str } from "effect"

// Framework-free state, ids and helpers the Effect UI kit reads.

// A filter rail section of checkbox values, searchable when long. Alt+click on a label toggles the
// exclusion: `OnClick` carries no modifiers, so the root's `altClickExclude` Subscription reads it
// and presses the row's Exclude action (`data-alt-exclude`).

export type FilterOption = Readonly<{ name: string; count: number }>

/** Matches rendered while searching; past this the answer is a longer search term. */
const MAX_SEARCH_RESULTS = 50

export const visibleFilterOptions = (input: {
	readonly options: ReadonlyArray<FilterOption>
	readonly selected: ReadonlyArray<string>
	readonly excluded: ReadonlyArray<string>
	readonly search: string
	readonly isShowingAll: boolean
	readonly maxVisible: number
	/** What a row shows; the search matches it as well as the value. */
	readonly labelOf?: (name: string) => string
}) => {
	const chosen = new Set([...input.selected, ...input.excluded])
	const present = new Set(Arr.map(input.options, (option) => option.name))
	const missing = Arr.map(
		Arr.filter([...chosen], (name) => !present.has(name)),
		(name) => ({ name, count: 0 }),
	)
	const ordered =
		chosen.size === 0
			? input.options
			: Arr.sort(
					[...input.options, ...missing],
					Order.flip(
						Order.mapInput(Order.Number, (option: { readonly name: string }) =>
							Number(chosen.has(option.name)),
						),
					),
				)
	if (input.search === "") {
		return {
			visible: input.isShowingAll ? ordered : ordered.slice(0, input.maxVisible),
			hasMore: Num.ReducerMax.combine(0, Num.subtract(ordered.length, input.maxVisible)),
			overflowingMatches: 0,
		}
	}
	const needle = Str.toLowerCase(input.search)
	const matches = Arr.filter(
		ordered,
		(option) =>
			Str.includes(needle)(Str.toLowerCase(option.name)) ||
			(input.labelOf !== undefined &&
				Str.includes(needle)(Str.toLowerCase(input.labelOf(option.name)))),
	)
	return {
		visible: matches.slice(0, MAX_SEARCH_RESULTS),
		hasMore: 0,
		overflowingMatches: Num.ReducerMax.combine(0, Num.subtract(matches.length, MAX_SEARCH_RESULTS)),
	}
}
