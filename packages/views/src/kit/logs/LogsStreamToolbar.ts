// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr } from "effect"
import { triggerId } from "../overlay/popup-state.helpers"
import type { Density } from "./viewer"
import { Button } from "../Button"
import { Badge } from "../Display"
import { FilterSection } from "../filters/FilterSection"
import type { FilterSectionsMessage, FilterSectionsModel } from "../filters/FilterSections"
import { Icon } from "../Icon"
import { Menu } from "../Menu"
import { type MenuEntry, MenuView } from "../MenuView"
import { Popover, PopoverPortal, PopoverWithTrigger } from "../Popover"
import { Toggle } from "../Toggle"
import { Tooltip, TooltipPortal } from "../Tooltip"
import { Typography } from "../Typography"

// The logs stream's toolbar (Effect UI): the Columns
// picker, wrap and density, under one shared tooltip. The page owns the
// picker's `open` and hears its requests.

/** A key the Columns picker offers, with how often it occurs. */
export type ColumnOption = Readonly<{ name: string; count: number }>

const POPOVER_ID = "logs-columns-popover"
// The popover anchors to its trigger by id, so the tooltip shares the popover's trigger id.
const COLUMNS_TRIGGER = triggerId(POPOVER_ID)
const WRAP_TRIGGER = "logs-wrap-trigger"
const DENSITY_TRIGGER = "logs-density-trigger"
const TOOLTIP_ID = "logs-toolbar-tooltip"
const EXPORT_ID = "logs-export-menu"

export type LogsStreamToolbarOptions<M> = Readonly<{
	isColumnsOpen: boolean
	onRequestOpenColumns: M
	onRequestCloseColumns: M
	/** The keys on offer; pinned keys missing from it are added so they can be unpinned. */
	columnOptions: ReadonlyArray<ColumnOption>
	pinnedColumns: ReadonlyArray<string>
	onToggleColumn: (key: string) => M
	sections: FilterSectionsModel
	toSectionsMessage: (message: FilterSectionsMessage) => M
	wrap: boolean
	onToggleWrap: M
	density: Density
	onToggleDensity: M
	/** How many rows are loaded: what an export holds. None disables the menu. */
	exportCount: number
	/** The format picked in the Export menu (`csv` or `json`). */
	onExport: (format: string) => M
	className?: string | undefined
}>

/** The tooltip text for each trigger. */
const tipOf = <M>(options: LogsStreamToolbarOptions<M>, id: string): string =>
	id === WRAP_TRIGGER
		? options.wrap
			? "Stop wrapping lines"
			: "Wrap long lines"
		: id === DENSITY_TRIGGER
			? options.density === "comfortable"
				? "Comfortable rows"
				: "Compact rows"
			: "Pin attributes as columns"

const ColumnsContent = <M>(h: Html.H<M>, options: LogsStreamToolbarOptions<M>) => {
	const offered = options.columnOptions
	const all = [
		...offered,
		...Arr.map(
			Arr.filter(options.pinnedColumns, (key) => !Arr.some(offered, (option) => option.name === key)),
			(name) => ({ name, count: 0 }),
		),
	]
	if (all.length === 0)
		return Typography(h, { size: "xs", tone: "muted", as: "p", className: "py-2" }).children(
			"No attribute keys in this window",
		)
	return FilterSection(h, {
		title: "Columns",
		options: all,
		selected: options.pinnedColumns,
		isSearchable: true,
		sections: options.sections,
		toSectionsMessage: options.toSectionsMessage,
		onToggle: options.onToggleColumn,
	})
}

/** The Columns picker, wrap and density toggles, sharing one tooltip. */
const exportEntries = <M>(count: number): ReadonlyArray<MenuEntry<M>> => [
	{ _tag: "Label", label: `${count.toLocaleString("en-US")} loaded ${count === 1 ? "row" : "rows"}` },
	{ _tag: "Item", value: "csv", label: "Download CSV" },
	{ _tag: "Item", value: "json", label: "Download JSON" },
]

/** The loaded rows as a file: a pick-one menu, since the export has two formats and no settings. */
const ExportMenu = <M>(h: Html.H<M>, options: LogsStreamToolbarOptions<M>) =>
	Menu(h, {
		key: EXPORT_ID,
		props: { id: EXPORT_ID, align: "end" },
		onEmit: (event) => (event._tag === "SelectedItem" ? options.onExport(event.value) : undefined),
		view: (menu) =>
			MenuView(h, menu, {
				entries: exportEntries(options.exportCount),
				toView: ({ trigger, withTrigger }) =>
					h.span.class("contents").children(
						withTrigger(
							trigger(
								Button(
									h,
									{
										variant: "outline",
										size: "sm",
										slot: "dropdown-menu-trigger",
										isDisabled: options.exportCount === 0,
									},
									[
										Icon(h, "DownloadIcon", {
											size: 14,
											className: "text-muted-foreground",
										}),
										"Export",
									],
								),
							).attr("aria-label", "Export the loaded rows"),
						),
					),
			}),
	})

export const LogsStreamToolbar = <M>(h: Html.H<M>, options: LogsStreamToolbarOptions<M>) =>
	Tooltip(h, {
		key: TOOLTIP_ID,
		props: { id: TOOLTIP_ID },
		view: (tooltip) =>
			h.div.class(cn("flex shrink-0 items-center justify-end gap-1.5", options.className)).children(
				Popover(h, {
					key: POPOVER_ID,
					props: { id: POPOVER_ID, open: options.isColumnsOpen },
					onEmit: (event) =>
						event._tag === "RequestedOpen"
							? options.onRequestOpenColumns
							: options.onRequestCloseColumns,
					view: (popover) =>
						h.div.class("contents").children(
							...PopoverWithTrigger(
								h,
								popover,
								tooltip
									.trigger(
										popover.trigger(
											Button(
												h,
												{
													variant: "outline",
													size: "sm",
													slot: "tooltip-trigger",
												},
												[
													Icon(h, "ThumbtackIcon", {
														size: 14,
														className: "text-muted-foreground",
													}),
													"Columns",
													options.pinnedColumns.length > 0 &&
														Badge(h, {
															variant: "secondary",
															size: "sm",
															className: "tabular-nums",
														}).children(String(options.pinnedColumns.length)),
												],
											).attr("aria-label", "Pin attributes as columns"),
										),
										COLUMNS_TRIGGER,
									)
									.attr("data-slot", "tooltip-trigger"),
								PopoverPortal(h, popover, { className: "w-72" }).children(
									ColumnsContent(h, options),
								),
							),
						),
				}),
				tooltip
					.trigger(
						Toggle(
							h,
							{
								variant: "outline",
								size: "sm",
								isPressed: options.wrap,
								onClick: options.onToggleWrap,
							},
							[Icon(h, "TextWrapIcon", { size: 14 })],
						).attr("aria-label", "Wrap long log lines"),
						WRAP_TRIGGER,
					)
					.attr("data-slot", "tooltip-trigger"),
				tooltip
					.trigger(
						Toggle(
							h,
							{
								variant: "outline",
								size: "sm",
								isPressed: options.density === "comfortable",
								onClick: options.onToggleDensity,
							},
							[Icon(h, "LineHeightIcon", { size: 14 })],
						).attr("aria-label", "Toggle comfortable row density"),
						DENSITY_TRIGGER,
					)
					.attr("data-slot", "tooltip-trigger"),
				ExportMenu(h, options),
				TooltipPortal(h, tooltip)?.children(tipOf(options, tooltip.triggerId)) ?? null,
			),
	})
