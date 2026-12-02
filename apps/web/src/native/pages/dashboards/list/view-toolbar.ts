// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The dashboards list's toolbar: scope, search, the Tags filter, the sort menu and the count. */
import type * as Policy from "@maple/domain/policy"
import type { Html } from "@effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { Combobox, type ComboboxViewParts } from "@maple/views/kit/Combobox"
import { ComboboxHiddenInput, ComboboxInputField, ComboboxListPopup } from "@maple/views/kit/ComboboxView"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { LockedControl } from "@maple/views/kit/LockedControl"
import { Menu } from "@maple/views/kit/Menu"
import { type MenuEntry, MenuView } from "@maple/views/kit/MenuView"
import { isPopupMounted, isPopupOpen } from "@maple/views/kit/presence"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr } from "effect"
import { DASHBOARD_SORT_OPTIONS, type DashboardSortOption } from "../../../../page/dashboards/kit/summary"
import { GatedMenuEntries } from "../../../kit/GatedControl"
import { ListToolbar, ToolbarCount } from "../../../kit/ListToolbar"
import { isFilteringOf, type Scope, type Search, scopeOf, tagsOf } from "./data"
import { ListMessage } from "./messages"

type H = Html.H<ListMessage>

export const SORT_MENU_ID = "dashboards-sort-menu"
export const TAG_FILTER_ID = "dashboards-tag-filter"

const SORT_LABELS = {
	updated: "Recently updated",
	created: "Recently created",
	"name-asc": "Name A–Z",
	"name-desc": "Name Z–A",
	widgets: "Most widgets",
} satisfies Record<DashboardSortOption, string>

const SCOPE_OPTIONS = [
	{ value: "all", label: "All" },
	{ value: "favorites", label: "Favorites" },
] as const

/** The Tags button: its open, side and placeholder flags as Base UI's trigger draws them. */
const TagTrigger = (h: H, combobox: ComboboxViewParts) => {
	const selected = combobox.selected
	const isOpen = isPopupOpen(combobox.phase)
	return combobox
		.pickerTrigger(
			Button(
				h,
				{ variant: "outline", size: "sm", className: "shrink-0 gap-1.5", slot: "combobox-trigger" },
				[
					"Tags",
					selected.length > 0 &&
						Badge(h, { mono: true, size: "xs", className: "ml-1.5 px-1.5" }).children(
							String(selected.length),
						),
					Icon(h, "ChevronDownIcon", { className: "text-muted-foreground" }),
				],
			),
		)
		.attrs({
			"aria-label": "Tags",
			tabindex: "0",
			"data-popup-side": isOpen ? combobox.side : undefined,
			"data-pressed": isOpen ? "" : undefined,
			"data-placeholder": selected.length === 0 ? "" : undefined,
		})
}

const TagPopup = (h: H, combobox: ComboboxViewParts, allTags: ReadonlyArray<string>) =>
	ComboboxListPopup(h, combobox, {
		slot: "combobox",
		items: allTags,
		emptyText: "No tags match",
		anchorSelector: `#${TAG_FILTER_ID}-trigger`,
		className: "w-64",
		renderItem: (tag) => [
			HStack(h, { gap: "2", shrink: true, as: "span" }).children(
				Typography(h, { truncate: true, className: "min-w-0 flex-1" }).children(tag),
			),
		],
		trigger: {
			returnFocusId: `${TAG_FILTER_ID}-trigger`,
			header: h.div.class("border-border border-b p-2").children(
				ComboboxInputField(h, combobox, {
					placeholder: "Filter tags…",
					size: "sm",
					showTrigger: false,
					hasDismiss: false,
					startAddon: Icon(h, "MagnifierIcon"),
				}),
			),
			footer:
				combobox.selected.length === 0
					? []
					: [
							h.div
								.class("border-border border-t p-1.5")
								.children(
									combobox.clearSelection(
										Button(
											h,
											{
												className: "w-full justify-start",
												size: "sm",
												variant: "ghost-muted",
											},
											["Clear tags"],
										),
									),
								),
						],
		},
	})

/** Disabled with its reason while no dashboard carries a tag; else the multi-select combobox. */
const TagFilter = (h: H, search: Search, allTags: ReadonlyArray<string>) =>
	allTags.length === 0
		? LockedControl(
				h,
				"Add tags to a dashboard to filter by them.",
				Button(h, { variant: "outline", size: "sm", className: "shrink-0", isDisabled: true }, [
					"Tags",
				]),
				{ className: "shrink-0" },
			)
		: Combobox(h, {
				key: TAG_FILTER_ID,
				props: { id: TAG_FILTER_ID, mode: "multiple", items: allTags, selected: tagsOf(search) },
				onEmit: (event) =>
					event._tag === "ChangedSelection"
						? ListMessage.ChangedTagFilter({ selected: event.selected, cause: event.cause })
						: undefined,
				view: (combobox) =>
					h.div
						.class("contents")
						.children(
							TagTrigger(h, combobox),
							ComboboxHiddenInput(h, {
								...combobox,
								mode: "single",
								inputValue: Arr.join(combobox.selected, ","),
							}),
							isPopupMounted(combobox.phase) && TagPopup(h, combobox, allTags),
						),
			})

const SortMenu = (h: H, sort: DashboardSortOption) =>
	Menu(h, {
		key: SORT_MENU_ID,
		props: { id: SORT_MENU_ID, align: "start" },
		onEmit: (event) =>
			event._tag === "SelectedRadio" ? ListMessage.PickedSort({ value: event.value }) : undefined,
		view: (menu) =>
			MenuView(h, menu, {
				entries: [
					{
						_tag: "RadioGroup",
						label: "Sort by",
						items: Arr.map(DASHBOARD_SORT_OPTIONS, (option) => ({
							value: option,
							label: SORT_LABELS[option],
							isChecked: option === sort,
						})),
					},
				],
				toView: ({ trigger, withTrigger }) =>
					h.div
						.class("contents")
						.children(
							withTrigger(
								trigger(
									Button(h, { variant: "outline", size: "sm", className: "shrink-0" }, [
										SORT_LABELS[sort],
									]),
								),
							),
						),
			}),
	})

export type ToolbarInputs = Readonly<{
	search: Search
	searchDraft: string
	sort: DashboardSortOption
	allTags: ReadonlyArray<string>
	total: number
	scoped: number
}>

export const Toolbar = (h: H, inputs: ToolbarInputs) =>
	ListToolbar(h, {
		leading: SegmentedSelect<Scope, ListMessage>(h, {
			options: SCOPE_OPTIONS,
			value: scopeOf(inputs.search),
			onChange: (scope) => ListMessage.ChangedScope({ scope }),
			ariaLabel: "Filter dashboards by favorite",
			size: "sm",
			className: "shrink-0",
		}),
		trailing: [
			SearchInput(h, {
				id: "dashboards-search",
				size: "sm",
				className: cn("max-w-sm", "w-full min-w-0 sm:w-70"),
				placeholder: "Search dashboards…",
				value: inputs.searchDraft,
				onInput: (value) => ListMessage.ChangedSearchDraft({ value }),
				onClear: ListMessage.ChangedSearchDraft({ value: "" }),
			}),
			TagFilter(h, inputs.search, inputs.allTags),
			SortMenu(h, inputs.sort),
			ToolbarCount(h).children(
				isFilteringOf(inputs.search) || scopeOf(inputs.search) === "favorites"
					? `${inputs.scoped} of ${inputs.total}`
					: `${inputs.total} of ${inputs.total}`,
			),
		],
	})

/** The reason in the menu itself: a tooltip would break the menu's roving focus. */
const READ_ONLY_NOTE: ReadonlyArray<MenuEntry<ListMessage>> = [
	{ _tag: "Separator" },
	{
		_tag: "Label",
		label: "Dashboard store unreachable, writes are disabled",
		className: "font-normal text-3xs leading-snug",
	},
]

/**
 * Export reads what the list holds, so it survives a write failure and needs no permission; the rest
 * write, so they don't, and need `dashboards:edit`.
 */
export const rowMenuEntries = (
	grants: ReadonlyArray<Policy.Permission>,
	isReadOnly: boolean,
): ReadonlyArray<MenuEntry<ListMessage>> => [
	{
		_tag: "Group",
		entries: GatedMenuEntries(
			{ grants },
			"dashboards:edit",
			[
				{ _tag: "Item", value: "export", label: "Export JSON" },
				{ _tag: "Item", value: "duplicate", label: "Duplicate", isDisabled: isReadOnly },
				{ _tag: "Item", value: "tags", label: "Edit tags…", isDisabled: isReadOnly },
				{ _tag: "Separator" },
				{
					_tag: "Item",
					value: "delete",
					label: "Delete",
					variant: "destructive",
					isDisabled: isReadOnly,
				},
				...(isReadOnly ? READ_ONLY_NOTE : []),
			],
			["export"],
		),
	},
]
