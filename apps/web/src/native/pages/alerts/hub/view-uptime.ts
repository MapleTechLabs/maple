// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { ListToolbar, ToolbarStat } from "../../../kit/ListToolbar"
import { GatedLinkButton } from "../../../kit/GatedControl"
import { ListEmpty } from "../../../kit/ListEmpty"
import { pluralize } from "@maple/ui/lib/format"
import { Array as Arr } from "effect"
import { nativeOption } from "@maple/views/ui/native-select.helpers"
import { newMonitorHref } from "../../../../page/kit/uptime/commands"
import {
	displayStatus,
	formatShare,
	matchesStatus,
	type StatusFilter,
	summarize,
	type UptimeMonitor,
} from "../../../../page/kit/uptime/derive"
import { HubMessage as Message } from "./messages"
import type { UptimeKindFilter } from "./messages"
import type { HubState as Model } from "./state"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Icon } from "@maple/views/kit/Icon"
import { NativeSelect } from "@maple/views/kit/NativeSelect"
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
	{ value: "heartbeat", label: "Heartbeat" },
]

export const isKindFilter = (value: string): value is UptimeKindFilter =>
	Arr.some(KIND_FILTERS, (kind) => kind.value === value)

export const uptimeEmptyState = (h: H, model: Model, serviceName: string | undefined) =>
	ListEmpty(h, {
		icon: "GlobeIcon",
		title: "No uptime checks yet",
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
		value: model.model.uptimeStatus,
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
				value: model.model.uptimeQuery,
				placeholder: "Filter monitors…",
				ariaLabel: "Filter monitors by name or target",
				onInput: (value) => Message.ChangedUptimeQuery({ value }),
				onClear: Message.ChangedUptimeQuery({ value: "" }),
				className: "w-64",
			}),
			NativeSelect(
				h,
				{ size: "sm", className: "w-36", defaultValue: model.model.uptimeKind },
				Arr.map(KIND_FILTERS, (kind) => nativeOption(kind.value, kind.label)),
			)
				.attr("aria-label", "Monitor type")
				.key(`uptime-kind-${model.model.uptimeKind}`)
				.on("change", ({ value }) =>
					Message.ChangedUptimeKind({ kind: isKindFilter(value) ? value : "all" }),
				),
			HStack(h, { gap: "3" }).children(readout(h, monitors)),
		],
	})
