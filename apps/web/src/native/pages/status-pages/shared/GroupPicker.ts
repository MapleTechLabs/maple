// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Combobox } from "@maple/views/kit/Combobox"
import { ComboboxPickerView, triggerIdOf } from "@maple/views/kit/ComboboxPicker"
import { Icon } from "@maple/views/kit/Icon"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, String as Str } from "effect"
import { ButtonField, LabelledField } from "./Fields"

// A component's Group as a dropdown (Effect UI), as `page/status-pages/shared/group-picker` draws
// it: pick one of the page's groups (or none), or type a new name and click Create. The builder
// and Settings > Monitors share it. The kit `Combobox` keeps the list open state; the page keeps
// what is typed (`onSearch`), which decides the items, and hears the pick (`onPick`).

/** The list's values: none, a group of the page, or a group typed to create. */
const NONE = "none"
const groupItem = (name: string) => `group:${name}`
const createItem = (name: string) => `create:${name}`

/** The value of each kind of item, for a click sent without the list (tests, the lab). */
export const groupPickerValue = { none: NONE, group: groupItem, create: createItem } as const

/** The group an item stands for, `""` for none. */
export const groupOfItem = (value: string): string =>
	Str.startsWith("group:")(value)
		? Str.slice("group:".length)(value)
		: Str.startsWith("create:")(value)
			? Str.slice("create:".length)(value)
			: ""

/** The page's groups, in page order, each once. */
export const groupsOf = (groups: ReadonlyArray<string | null>): ReadonlyArray<string> =>
	Arr.dedupe(
		Arr.flatMap(groups, (group) => (group === null || Str.trim(group) === "" ? [] : [Str.trim(group)])),
	)

/** The list for what is typed: matching groups, "No group" while nothing is typed, and Create for a new name. */
export const groupPickerItems = (query: string, groups: ReadonlyArray<string>): ReadonlyArray<string> => {
	const typed = Str.trim(query)
	const needle = Str.toLowerCase(typed)
	const matching = Arr.filter(groups, (group) => Str.includes(needle)(Str.toLowerCase(group)))
	const isNew = typed !== "" && !Arr.some(groups, (group) => Str.toLowerCase(group) === needle)
	return [
		...(typed === "" ? [NONE] : []),
		...Arr.map(matching, groupItem),
		...(isNew ? [createItem(typed)] : []),
	]
}

export type GroupPickerOptions<M> = Readonly<{
	/** The combobox's id stem, unique per page. */
	id: string
	/** What is typed in the list's search, `""` when closed or picked. */
	query: string
	/** The page's groups, in page order. */
	groups: ReadonlyArray<string>
	/** The component's group now, `""` for none. */
	current: string
	isDisabled: boolean
	/** The search changed. */
	onSearch: (query: string) => M
	/** A group picked or created, `""` for none. */
	onPick: (group: string) => M
}>

const ItemView = <M>(h: Html.H<M>, value: string): View.Children<M, never> =>
	value === NONE
		? [Typography(h, { tone: "muted" }).children("No group")]
		: Str.startsWith("create:")(value)
			? [
					HStack(h, { gap: "1.5", align: "center" }).children(
						Icon(h, "PlusIcon", { size: 12 }),
						`Create "${groupOfItem(value)}"`,
					),
				]
			: [groupOfItem(value)]

/** The Group field: a dropdown of the page's groups that also creates one. */
export const GroupPickerField = <M>(h: Html.H<M>, options: GroupPickerOptions<M>) => {
	const current = Str.trim(options.current)
	const id = options.id
	if (options.isDisabled)
		return ButtonField(h, {
			id: triggerIdOf(id),
			label: "Group",
			value: current,
			placeholder: "No group",
			isDisabled: true,
			onClick: options.onSearch(""),
		})
	// A group just created, not saved yet, is listed (and ticked) too.
	const items = groupPickerItems(options.query, groupsOf([...options.groups, current]))
	return LabelledField(
		h,
		{ id: triggerIdOf(id), label: "Group" },
		Combobox(h, {
			key: `${id}-combobox`,
			props: {
				id,
				mode: "single",
				items,
				selected: [current === "" ? NONE : groupItem(current)],
				isUnfiltered: true,
			},
			onEmit: (event) =>
				event._tag === "ChangedValue"
					? options.onPick(groupOfItem(event.value))
					: event._tag === "ChangedInput"
						? options.onSearch(event.value)
						: undefined,
			view: (combobox) =>
				h.div.class("min-w-0").children(
					ComboboxPickerView(h, combobox, {
						items,
						ariaLabel: current === "" ? "Group" : `Group: ${current}`,
						searchPlaceholder: "Find or create a group…",
						emptyText: "Type a name to create a group",
						trigger: [current === "" ? "No group" : current],
						isPlaceholder: current === "",
						triggerClassName: "w-full",
						popupWidth: "trigger",
						renderItem: (value) => ItemView(h, value),
					}),
				),
		}),
	)
}
