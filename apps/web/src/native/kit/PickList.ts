// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { AlertDestinationRow } from "@maple/web-data/collections/alerts"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { Menu } from "@maple/views/kit/Menu"
import { type MenuEntry, MenuView } from "@maple/views/kit/MenuView"
import { Panel } from "@maple/views/kit/Panel"
import { Pressable } from "@maple/views/kit/Pressable"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option } from "effect"

// `page/kit/pick-list` and `page/kit/destination-picker` (Effect UI), same markup: what a form has
// picked, each removable (and in order, movable), then an "Add" menu of the rest. The menu is a
// component of its own; a pick comes back through `onPick`.

const moveLabel = (label: string, direction: "up" | "down", context: string | undefined): string =>
	context === undefined ? `Move ${label} ${direction}` : `Move ${label} ${direction} in ${context}`

/** One picked entry: its media, its name and how to remove or move it. */
export type PickedEntry<M> = Readonly<{
	key: string
	label: string
	media: View.Content<M>
	/** A muted note after the name ("on call: Ben Brook"). */
	detail?: string | undefined
	removeLabel: string
	onRemove: M
	/** Present on an ordered list: the up and down buttons, disabled at its ends. */
	move?: Readonly<{ up: M | null; down: M | null; context?: string | undefined }> | undefined
}>

const MoveButton = <M>(
	h: Html.H<M>,
	entry: PickedEntry<M>,
	direction: "up" | "down",
	message: M | null,
	isDisabled: boolean,
) => {
	const button = IconButton(
		h,
		{
			label: moveLabel(entry.label, direction, entry.move?.context),
			isDisabled: isDisabled || message === null,
			className: "text-muted-foreground",
		},
		[Icon(h, direction === "up" ? "ArrowUpIcon" : "ArrowDownIcon")],
	)
	return message === null ? button : button.on("click", message)
}

const ADD_ROW =
	"flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-muted-foreground hover:bg-surface-sunken active:bg-surface-sunken hover:text-foreground active:text-foreground"

export const PickList = <M>(
	h: Html.H<M>,
	options: Readonly<{
		/** The menu's id (`<id>-trigger`...), stable for the form. */
		menuId: string
		entries: ReadonlyArray<PickedEntry<M>>
		/** What an empty pick means, in one line. */
		emptyText: string
		/** The menu's entries; no add row while there are none. */
		addEntries: ReadonlyArray<MenuEntry<M>>
		addLabel: string
		onPick: (value: string) => M
		/** A save in flight: the picks show, but nothing can be removed, moved or added. */
		isDisabled?: boolean | undefined
		/** Names the list in its remove and add buttons ("step 2") when a form shows several. */
		context?: string | undefined
	}>,
) => {
	const isDisabled = options.isDisabled ?? false
	const inContext = options.context === undefined ? "" : ` in ${options.context}`
	return Panel(h, { className: "divide-y shadow-none" }).children(
		Arr.map(options.entries, (entry) =>
			HStack(h, { gap: "2", className: "px-3 py-2" })
				.key(entry.key)
				.children(
					entry.media,
					Typography(h, { size: "sm", truncate: true, className: "min-w-0 flex-1" }).children(
						entry.label,
						entry.detail !== undefined &&
							Typography(h, { size: "xs", tone: "muted" }).children(` · ${entry.detail}`),
					),
					entry.move !== undefined && MoveButton(h, entry, "up", entry.move.up, isDisabled),
					entry.move !== undefined && MoveButton(h, entry, "down", entry.move.down, isDisabled),
					IconButton(
						h,
						{
							label: `${entry.removeLabel}${inContext}`,
							className: "text-muted-foreground",
							isDisabled,
						},
						[Icon(h, "XmarkIcon")],
					).on("click", entry.onRemove),
				),
		),
		options.entries.length === 0 &&
			Typography(h, { size: "sm", tone: "muted", as: "p", className: "px-3 py-2.5" }).children(
				options.emptyText,
			),
		options.addEntries.length > 0 &&
			Menu(h, {
				key: options.menuId,
				props: { id: options.menuId, align: "start" },
				onEmit: (event) => (event._tag === "SelectedItem" ? options.onPick(event.value) : undefined),
				view: (menu) =>
					MenuView(h, menu, {
						entries: options.addEntries,
						className: "w-72",
						toView: ({ trigger, withTrigger }) =>
							h.span.class("contents").children(
								withTrigger(
									trigger(
										Pressable(h, {
											className: ADD_ROW,
											isDisabled,
											label:
												options.context === undefined
													? undefined
													: `${options.addLabel} to ${options.context}`,
										}).children(Icon(h, "PlusIcon", { size: 14 }), options.addLabel),
									),
								),
							),
					}),
			}),
	)
}

/** The alert destinations a form notifies, each removable, then an "Add destination" menu of the rest. */
export const DestinationPicker = <M, Id extends string>(
	h: Html.H<M>,
	options: Readonly<{
		menuId: string
		/** The synced destinations; `null` until they arrive. */
		rows: ReadonlyArray<AlertDestinationRow> | null
		selectedIds: ReadonlyArray<Id>
		onPick: (id: string) => M
		onRemove: (id: Id) => M
		emptyText: string
		isDisabled?: boolean | undefined
		context?: string | undefined
	}>,
) => {
	const rows = options.rows ?? []
	// `null` until destinations sync: a neutral name, not "unavailable", for the saved ones.
	const fallback = options.rows === null ? "Destination" : "Unavailable destination"
	const nameOf = (id: Id) =>
		Option.getOrElse(
			Option.map(
				Arr.findFirst(rows, (row) => row.id === id),
				(row) => row.name,
			),
			() => fallback,
		)
	const available = Arr.filter(rows, (row) => !Arr.some(options.selectedIds, (id) => id === row.id))
	return PickList(h, {
		menuId: options.menuId,
		entries: Arr.map(options.selectedIds, (id) => {
			const name = nameOf(id)
			return {
				key: id,
				label: name,
				media: Icon(h, "BellIcon", { className: "text-muted-foreground" }),
				removeLabel: `Stop notifying ${name}`,
				onRemove: options.onRemove(id),
			}
		}),
		emptyText: options.emptyText,
		addEntries: Arr.map(available, (row): MenuEntry<M> => ({
			_tag: "Item",
			value: row.id,
			label: row.name,
		})),
		addLabel: "Add destination",
		onPick: options.onPick,
		isDisabled: options.isDisabled,
		context: options.context,
	})
}

/** The destination a menu pick adds, if it is a synced one not already chosen. */
export const pickedDestination = (
	picked: string,
	rows: ReadonlyArray<AlertDestinationRow> | null,
	selectedIds: ReadonlyArray<string>,
): Option.Option<string> =>
	!Arr.contains(selectedIds, picked) && Arr.some(rows ?? [], (row) => row.id === picked)
		? Option.some(picked)
		: Option.none()
