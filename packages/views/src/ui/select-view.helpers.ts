import { Array, Option } from "effect"

// The framework-free part of `./select-view`: what Effect UI code takes from it.

// The Select's trigger and its popup list of options, groups and labels.

/** `isDisabled`: listed but not choosable. */
export type SelectOption = Readonly<{ value: string; label: string; isDisabled?: boolean; title?: string }>

/** What the list shows: groups with a label, separators and loose items, in order. */
export type SelectEntry =
	| Readonly<{
			_tag: "Group"
			label: string
			items: ReadonlyArray<SelectOption>
			/** `<SelectLabel>` in the group (not `SelectGroupLabel`): it labels the Select, not the group. */
			isSelectLabel?: boolean
	  }>
	| Readonly<{ _tag: "Separator" }>
	| Readonly<{ _tag: "Item"; item: SelectOption }>

/** The options in list order: their index is the highlight and focus index. */
export const optionsOf = (entries: ReadonlyArray<SelectEntry>): ReadonlyArray<SelectOption> =>
	Array.flatMap(entries, (entry) =>
		entry._tag === "Group" ? entry.items : entry._tag === "Item" ? [entry.item] : [],
	)

/** Base UI's `Select.Label` id: every `<SelectLabel>` renders it, and it names the trigger. */
export const selectLabelId = (id: string): string => `${id}-label`

export const selectedIndexOf = (entries: ReadonlyArray<SelectEntry>, value: string): number | null =>
	Option.getOrNull(Array.findFirstIndex(optionsOf(entries), (option) => option.value === value))
