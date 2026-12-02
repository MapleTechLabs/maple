// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The board's toolbar: variables, the time range, reload and cadence, Add widget, Edit, More. */
import type { TimeRange } from "@maple/domain/http"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { presetLabel } from "@maple/ui/lib/time-preset"
import { Button } from "@maple/views/kit/Button"
import { Icon, type IconName } from "@maple/views/kit/Icon"
import type { MenuEntry } from "@maple/views/kit/MenuView"
import { RowActionsMenu } from "@maple/views/kit/RowActionsMenu"
import { HStack } from "@maple/views/kit/Stack"
import { timeRangeDisplay } from "../../../../page/dashboards/kit/time-range-label"
import { PRESET_VALUES } from "../../../../page/kit/time-controls"
import { resolveRefreshIntervalSeconds } from "../../../../route/dashboard-controls"
import { GatedControl, GatedMenuEntries } from "../../../kit/GatedControl"
import { RefreshControls } from "../../../kit/RefreshControls"
import { TimeRangePicker, TimeRangePickerEvents } from "../../../kit/TimeRangePicker"
import type { ViewProps, WriteGate } from "./def"
import { ViewMessage } from "./messages"

type H = Html.H<ViewMessage>

const item = (value: string, label: string, icon: IconName): MenuEntry<ViewMessage> => ({
	_tag: "Item",
	value,
	label,
	icon,
	className: "whitespace-nowrap",
})

/** Share writes a link, so it needs `dashboards:share`; the rest only read or sit behind edit mode. */
export const moreEntries = (gate: WriteGate): ReadonlyArray<MenuEntry<ViewMessage>> => [
	...(gate.isEditing
		? [
				item("auto-layout", "Auto layout", "GridIcon"),
				item("add-group", "Add group", "LayersIcon"),
				item("variables", "Variables", "BracketsCurlyIcon"),
				item("tags", "Tags", "TagIcon"),
			]
		: []),
	item("history", "Version history", "HistoryIcon"),
	{ _tag: "Separator" },
	...GatedMenuEntries(gate, "dashboards:share", [item("share", "Share…", "LinkIcon")]),
	item("export", "Export as JSON", "DownloadIcon"),
]

/** The trigger's label; a custom window reads like the widget chips ("Last 2 hours", or both ends). */
const timeLabel = (timeRange: TimeRange | null, timeZone: string, nowMs: number | null): string =>
	timeRange === null
		? ""
		: timeRange.type === "relative"
			? presetLabel(timeRange.value)
			: timeRangeDisplay(timeRange.startTime, timeRange.endTime, timeZone, nowMs ?? 0)

export type ToolbarOptions<R = never> = Readonly<{
	gate: WriteGate
	/** Writes are off, or a version is previewed. */
	isReadOnly: boolean
	timeRange: TimeRange | null
	timeZone: string
	nowMs: number | null
	refresh: ViewProps["search"]["refresh"]
	savedRefresh: number | undefined
	isReloading: boolean
	isMoreMenuInitiallyOpen: boolean
	variables: ReadonlyArray<View.Content<ViewMessage, R>>
}>

/** "Add widget" (edit mode) and the Edit / Done toggle; the label hides below 560 px. */
const editButtons = <R>(h: H, options: ToolbarOptions<R>) => {
	const isEdit = options.gate.isEditing
	const label = (text: string) => h.span.class("hidden @min-[560px]/page:inline").children(text)
	return [
		isEdit &&
			Button(h, { variant: "outline", size: "sm", isDisabled: options.isReadOnly }, [
				Icon(h, "PlusIcon").attr("data-icon", "inline-start"),
				label("Add widget"),
			])
				.key("add-widget")
				.attr("aria-label", "Add widget")
				.on("click", ViewMessage.ClickedAddWidget()),
		GatedControl(h, options.gate, "dashboards:edit", (isLocked) =>
			Button(
				h,
				{
					variant: isEdit ? "default" : "outline",
					size: "sm",
					isDisabled: options.isReadOnly || isLocked,
				},
				[
					Icon(h, isEdit ? "CheckIcon" : "PencilIcon").attr("data-icon", "inline-start"),
					label(isEdit ? "Done" : "Edit"),
				],
			)
				// One element across Edit and Done, so focus survives the toggle.
				.key("toggle-edit")
				.attr("aria-label", isEdit ? "Done editing" : "Edit dashboard")
				.on("click", ViewMessage.ClickedToggleEdit()),
		),
	]
}

export const Toolbar = <R>(h: H, options: ToolbarOptions<R>) => {
	const { timeRange, timeZone } = options
	return HStack(h, {
		gap: "2",
		align: "center",
		justify: "end",
		wrap: true,
		className: "@min-[720px]/page:gap-3",
	}).children(
		HStack(h, { align: "center", shrink: true, className: "max-w-full overflow-x-auto" }).children(
			...options.variables,
		),
		TimeRangePicker(h, {
			key: "dashboard-time-range",
			props: {
				id: "dashboard-time-range",
				label: timeLabel(timeRange, timeZone, options.nowMs),
				selectedPreset: timeRange?.type === "relative" ? timeRange.value : undefined,
				presets: PRESET_VALUES,
				timeZone,
			},
			onEmit: (event) =>
				TimeRangePickerEvents.match(event, {
					PickedRange: ({ patch }) => ViewMessage.PickedTimeRange({ patch }),
					RejectedRange: () => undefined,
				}),
		}),
		RefreshControls(h, {
			id: "dashboard-refresh-menu",
			seconds: resolveRefreshIntervalSeconds(options.refresh, options.savedRefresh),
			savedDefault: options.savedRefresh,
			isReloading: options.isReloading,
			onReload: ViewMessage.ClickedReload(),
			onPickedInterval: (seconds) => ViewMessage.PickedRefreshInterval({ seconds }),
		}),
		HStack(h, { gap: "1" }).children(
			...editButtons(h, options),
			RowActionsMenu(h, {
				key: "dashboard-more-menu",
				id: "dashboard-more-menu",
				entries: moreEntries(options.gate),
				label: "More dashboard actions",
				initialOpen: options.isMoreMenuInitiallyOpen,
				onEmit: (event) =>
					event._tag === "SelectedItem"
						? ViewMessage.PickedMoreAction({ value: event.value })
						: undefined,
			}),
		),
	)
}
