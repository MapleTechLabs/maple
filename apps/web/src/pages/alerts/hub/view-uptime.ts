import { ListToolbar, ToolbarStat } from "../../../kit/ListToolbar"
import { GatedLinkButton } from "../../../kit/GatedControl"
import { ListEmpty } from "../../../kit/ListEmpty"
import { pluralize } from "@maple/ui/lib/format"
import { Array as Arr, Schema } from "effect"
import { newMonitorHref } from "../../../kit/uptime/commands"
import {
	displayStatus,
	formatShare,
	matchesStatus,
	type StatusFilter,
	summarize,
	type UptimeMonitor,
} from "../../../kit/uptime/derive"
import { HubMessage as Message } from "./messages"
import { UptimeKindFilter, UptimeStatusFilter } from "./messages"
import type { HubState as Model } from "./state"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Icon } from "@maple/views/kit/Icon"
import { SelectControl, selectOption } from "@maple/views/kit/SelectControl"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { HStack } from "@maple/views/kit/Stack"

export type H = Html.H<Message>

// The checks strip shares the slack with the name, so no column floats in dead space.
// Below 860px of list (a phone) a row keeps the monitor, its uptime and its menu; the checks strip
// and latencies drop instead of the list scrolling sideways.
export const ROW_GRID =
	"grid grid-cols-[minmax(0,1fr)_56px_28px] items-center gap-x-5 @min-[860px]/uptime:grid-cols-[minmax(220px,1.25fr)_minmax(160px,1fr)_56px_64px_64px_64px_28px]"
export const WIDE_ONLY = "hidden @min-[860px]/uptime:block"
export const RECENT_SLOTS = 40

export const KIND_FILTERS: ReadonlyArray<{ value: UptimeKindFilter; label: string }> = [
	{ value: "all", label: "All types" },
	{ value: "http", label: "HTTP" },
	{ value: "tcp", label: "TCP" },
	{ value: "dns", label: "DNS" },
	{ value: "multistep", label: "Multi-step" },
	{ value: "heartbeat", label: "Heartbeat" },
]

const isKindFilter = Schema.is(UptimeKindFilter)
const isStatusFilter = Schema.is(UptimeStatusFilter)

/** The URL's monitor type and status; one it does not know filters nothing. */
export const uptimeKindOf = (kind: string | undefined): UptimeKindFilter =>
	isKindFilter(kind) ? kind : "all"
export const uptimeStatusOf = (status: string | undefined): UptimeStatusFilter =>
	isStatusFilter(status) ? status : "all"

export const uptimeEmptyState = (h: H, model: Model, serviceName: string | undefined) =>
	ListEmpty(h, {
		icon: "GlobeIcon",
		title: "No monitors yet",
		description: [
			"Maple checks a URL, port or DNS record from outside on a schedule, or waits for your cron job to ping it. Each check is a trace, and a failing one opens an incident.",
		],
		actions: [
			GatedLinkButton(
				h,
				model,
				"uptime_monitors:manage",
				{ size: "sm", href: newMonitorHref({ serviceName }) },
				[Icon(h, "PlusIcon"), "New monitor"],
			),
		],
		docs: "uptimeChecks",
	})

/** The window's figures as the toolbar readout: the total, what is down now and the recent uptime. */
export const readout = (
	h: H,
	monitors: ReadonlyArray<UptimeMonitor>,
): ReadonlyArray<View.Content<Message>> => {
	const summary = summarize(monitors)
	const downNames = Arr.map(
		Arr.filter(monitors, (monitor) => displayStatus(monitor) === "down"),
		(monitor) => monitor.name,
	)
	return [
		ToolbarStat(h, { value: String(summary.total), label: pluralize(summary.total, "monitor") }),
		ToolbarStat(h, {
			value: String(summary.down),
			label: "down",
			dot: summary.down > 0 ? "crit" : undefined,
			// The rows sort down first; the tooltip names them without a scroll.
		}).attr("title", downNames.length === 0 ? undefined : Arr.join(downNames, ", ")),
		ToolbarStat(h, {
			value: formatShare(summary.share),
			label: "uptime, recent checks",
			dot: summary.share !== null && summary.share < 1 ? "warn" : undefined,
		}),
	]
}

export const statusSegments = (h: H, model: Model, monitors: ReadonlyArray<UptimeMonitor>) => {
	const count = (filter: StatusFilter) =>
		Arr.filter(monitors, (monitor) => matchesStatus(monitor, filter)).length
	const options: ReadonlyArray<{ value: StatusFilter; label: string }> = [
		{ value: "all", label: "All" },
		{ value: "down", label: "Down" },
		{ value: "degraded", label: "Degraded" },
		{ value: "paused", label: "Paused" },
	]
	return SegmentedSelect(h, {
		ariaLabel: "Monitor status",
		size: "sm",
		value: uptimeStatusOf(model.props.search.status),
		onChange: (filter) => Message.ClickedUptimeStatus({ filter }),
		options: Arr.map(options, (option) => ({
			value: option.value,
			label: `${option.label} ${count(option.value)}`,
			ariaLabel: `${option.label} ${count(option.value)}`,
		})),
	})
}

export const toolbar = (h: H, model: Model, monitors: ReadonlyArray<UptimeMonitor>) =>
	ListToolbar(h, {
		leading: statusSegments(h, model, monitors),
		className: "pb-0",
		trailing: [
			SearchInput(h, {
				id: "uptime-filter",
				shortcutFocus: "search",
				value: model.props.search.q ?? "",
				placeholder: "Filter monitors…",
				ariaLabel: "Filter monitors by name or target",
				onInput: (value) => Message.ChangedUptimeQuery({ value }),
				onClear: Message.ChangedUptimeQuery({ value: "" }),
				className: "w-64",
			}),
			SelectControl(h, {
				id: "uptime-kind",
				value: uptimeKindOf(model.props.search.kind),
				size: "sm",
				className: "w-36",
				ariaLabel: "Monitor type",
				entries: Arr.map(KIND_FILTERS, (kind) => selectOption(kind.value, kind.label)),
				onChange: (value) => Message.ChangedUptimeKind({ kind: uptimeKindOf(value) }),
			}),
			HStack(h, { gap: "3" }).children(readout(h, monitors)),
		],
	})
