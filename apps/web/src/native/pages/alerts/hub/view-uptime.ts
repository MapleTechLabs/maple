// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { ListToolbar, ToolbarStat } from "../../../kit/ListToolbar"
import { GatedLinkButton } from "../../../kit/GatedControl"
import { ListEmpty } from "../../../kit/ListEmpty"
import { RowActionsMenu } from "@maple/views/kit/RowActionsMenu"
import { countLabel, pluralize } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Option, Array as Arr } from "effect"
import { nativeOption } from "@maple/views/ui/native-select"
import { ROW_LINK_LIFT } from "@maple/views/ui/table"
import { monitorHref, newMonitorHref } from "../../../../page/kit/uptime/commands"
import {
	displayStatus,
	formatMs,
	formatShare,
	KIND_LABEL,
	matchesQuery,
	latencyPercentiles,
	matchesStatus,
	type StatusFilter,
	summarize,
	targetLine,
	type UptimeMonitor,
	uptimeShare,
} from "../../../../page/kit/uptime/derive"
import { UptimeStatusSquare } from "../../../kit/AlertMarks"
import { RecentChecksStrip, UptimeStatusChip } from "../../../kit/UptimeParts"
import { HubMessage as Message } from "./messages"
import type { MenuEntry } from "@maple/views/kit/MenuView"
import { monitorMenuId } from "./def"
import type { UptimeKindFilter } from "./messages"
import type { HubState as Model } from "./state"
import {
	groupMonitors,
	type MonitorGroup,
	monitorNamespace,
	NO_NAMESPACE,
	type ServiceNamespaces,
} from "./uptime-groups"
import { typographyClass } from "@maple/views/ui/typography"
import { GatedMenuEntries } from "../../../kit/GatedControl"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { BorderedBox } from "@maple/views/kit/BorderedBox"
import { Badge } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { NativeSelect } from "@maple/views/kit/NativeSelect"
import { DividedList } from "@maple/views/kit/Rule"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { RowLink } from "@maple/views/kit/Table"
import { Typography } from "@maple/views/kit/Typography"

type H = Html.H<Message>

// The checks strip shares the slack with the name, so no column floats in dead space.
// Below 860px of list (a phone) a row keeps the monitor, its uptime and its menu; the checks strip
// and latencies drop instead of the list scrolling sideways.
const ROW_GRID =
	"grid grid-cols-[minmax(0,1fr)_56px_28px] items-center gap-x-5 @min-[860px]/uptime:grid-cols-[minmax(220px,1.25fr)_minmax(160px,1fr)_56px_64px_64px_64px_28px]"
const WIDE_ONLY = "hidden @min-[860px]/uptime:block"
const RECENT_SLOTS = 40

const KIND_FILTERS: ReadonlyArray<{ value: UptimeKindFilter; label: string }> = [
	{ value: "all", label: "All types" },
	{ value: "http", label: "HTTP" },
	{ value: "tcp", label: "TCP" },
	{ value: "dns", label: "DNS" },
	{ value: "heartbeat", label: "Heartbeat" },
]

const isKindFilter = (value: string): value is UptimeKindFilter =>
	Arr.some(KIND_FILTERS, (kind) => kind.value === value)

const uptimeEmptyState = (h: H, model: Model, serviceName: string | undefined) =>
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
const readout = (h: H, monitors: ReadonlyArray<UptimeMonitor>): ReadonlyArray<View.Content<Message>> => {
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

const statusSegments = (h: H, model: Model, monitors: ReadonlyArray<UptimeMonitor>) => {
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

const toolbar = (h: H, model: Model, monitors: ReadonlyArray<UptimeMonitor>) =>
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

const rowMenu = (h: H, model: Model, monitor: UptimeMonitor) => {
	const menuId = monitorMenuId(monitor.id)
	const entries: ReadonlyArray<MenuEntry<Message>> = [
		{
			_tag: "Item",
			value: "toggle",
			label: monitor.enabled ? "Pause" : "Resume",
			icon: monitor.enabled ? "MediaPauseIcon" : "MediaPlayIcon",
			isDisabled: model.model.togglingMonitorIds.includes(monitor.id),
		},
		{ _tag: "Item", value: "edit", label: "Edit", icon: "PencilIcon" },
		{ _tag: "Separator" },
		{ _tag: "Item", value: "delete", label: "Delete", icon: "TrashIcon", variant: "destructive" },
	]
	return RowActionsMenu(h, {
		key: menuId,
		id: menuId,
		entries: GatedMenuEntries(model, "uptime_monitors:manage", entries),
		label: `Actions for ${monitor.name}`,
		className: ROW_LINK_LIFT,
		onEmit: (event) =>
			event._tag === "SelectedItem"
				? Message.PickedRowAction({ menuId, value: event.value })
				: undefined,
	})
}

const PERCENTILE_COLUMNS = [
	{ key: "p50", label: "P50" },
	{ key: "p95", label: "P95" },
	{ key: "p99", label: "P99" },
] as const
const PERCENTILE_TITLE = "Response time over the monitor's recent checks"

/** P50, P95 and P99 of the recent checks; heartbeats have no response time. */
const latencyCells = (h: H, monitor: UptimeMonitor): ReadonlyArray<View.Content<Message>> => {
	const percentiles = latencyPercentiles(monitor.state.recent)
	return Arr.map(PERCENTILE_COLUMNS, (column) =>
		h.span
			.class(
				cn(
					typographyClass({ size: "xs", numeric: true, className: "text-right" }),
					WIDE_ONLY,
					column.key === "p50" ? "text-foreground" : "text-muted-foreground",
				),
			)
			.children(monitor.kind === "heartbeat" ? "–" : formatMs(percentiles[column.key])),
	)
}

/** Type, then the target unless the name already says it: `HTTP · api.maple.dev/health`. */
const subline = (monitor: UptimeMonitor, nowMs: number): string => {
	const target = targetLine(monitor, nowMs)
	return target === monitor.name ? KIND_LABEL[monitor.kind] : `${KIND_LABEL[monitor.kind]} · ${target}`
}

const monitorRow = (h: H, model: Model, monitor: UptimeMonitor, nowMs: number) => {
	const isPaused = displayStatus(monitor) === "paused"
	const recent = monitor.state.recent
	return h.li
		.class("relative py-3 pr-2 pl-4 hover:bg-surface-faint active:bg-surface-faint")
		.key(monitor.id)
		.children(
			h.div.class(ROW_GRID).children(
				HStack(h, { gap: "3", align: "start", shrink: true }).children(
					HStack(h, { align: "center", as: "span", className: "h-5 shrink-0" }).children(
						UptimeStatusSquare(h, monitor),
					),
					h.div.class("min-w-0").children(
						HStack(h, { gap: "2", shrink: true }).children(
							RowLink(h, {
								href: monitorHref(monitor.id),
								className: typographyClass({
									size: "sm",
									weight: "medium",
									truncate: true,
								}),
							}).children(monitor.name),
							displayStatus(monitor) === "up" ? [] : [UptimeStatusChip(h, monitor, nowMs)],
						),
						Typography(h, {
							size: "xs",
							tone: "muted",
							mono: true,
							truncate: true,
							as: "p",
						}).children(subline(monitor, nowMs)),
					),
				),
				h.div
					.class(cn("min-w-0", WIDE_ONLY))
					.children(RecentChecksStrip(h, { recent, slots: RECENT_SLOTS, isMuted: isPaused })),
				Typography(h, { size: "xs", numeric: true, className: "text-right" }).children(
					isPaused ? "–" : formatShare(uptimeShare(recent)),
				),
				latencyCells(h, monitor),
				rowMenu(h, model, monitor),
			),
		)
}

const namespaceLabel = (h: H, namespace: string) =>
	namespace === NO_NAMESPACE
		? Badge(h, { variant: "muted" }).children("No namespace")
		: Badge(h, { variant: "secondary" }).children(namespace)

const groupHeader = (h: H, [namespace, monitors]: MonitorGroup) =>
	HStack(h, { gap: "2", align: "center", as: "li", className: "bg-surface-sunken py-2 pr-2 pl-4" })
		.key(`ns-${namespace}`)
		.children(
			namespaceLabel(h, namespace),
			Typography(h, { size: "xs", tone: "muted" }).children(countLabel(monitors.length, "monitor")),
		)

const table = (h: H, model: Model, groups: ReadonlyArray<MonitorGroup>, nowMs: number) =>
	BorderedBox(h, { overflow: "hidden", className: "@container/uptime" }).children(
		h.div(
			h.div.class(cn(ROW_GRID, "border-b py-2 pr-2 pl-4")).children(
				Eyebrow(h, {}, ["Monitor"]),
				Eyebrow(h, { className: WIDE_ONLY }, ["Recent checks"]),
				Eyebrow(h, { className: "text-right" }, ["Uptime"]),
				Arr.map(PERCENTILE_COLUMNS, (column) =>
					Eyebrow(h, { className: cn("text-right", WIDE_ONLY) }, [column.label]).attr(
						"title",
						PERCENTILE_TITLE,
					),
				),
				h.span,
			),
			DividedList(h, { as: "ul", bordered: false }).children(
				Arr.flatMap(groups, (group) => [
					// One unnamed group is the plain list, no header.
					...(groups.length > 1 || group[0] !== NO_NAMESPACE ? [groupHeader(h, group)] : []),
					...Arr.map(group[1], (monitor) => monitorRow(h, model, monitor, nowMs)),
				]),
			),
		),
	)

/**
 * The monitors in view: a pinned namespace keeps only its own, as the services list does, once the
 * namespaces are known. Unknown namespaces (still loading, or the read failed) leave the list whole.
 */
const scoped = (
	monitors: ReadonlyArray<UptimeMonitor>,
	namespaces: Option.Option<ServiceNamespaces>,
	pinnedNamespace: string | null,
): ReadonlyArray<UptimeMonitor> =>
	pinnedNamespace === null
		? monitors
		: Option.match(namespaces, {
				onNone: () => monitors,
				onSome: (known) =>
					Arr.filter(monitors, (monitor) => monitorNamespace(monitor, known) === pinnedNamespace),
			})

const loaded = (
	h: H,
	model: Model,
	all: ReadonlyArray<UptimeMonitor>,
	nowMs: number,
	pinnedNamespace: string | null,
) => {
	if (all.length === 0) return uptimeEmptyState(h, model, model.props.search.serviceName)
	const namespaces =
		model.namespaces._tag === "Loaded" ? Option.some(model.namespaces.value) : Option.none()
	const monitors = scoped(all, namespaces, pinnedNamespace)
	if (monitors.length === 0)
		return FilteredEmpty(h, {
			noun: "monitors",
			description: `No monitor checks a service in the ${pinnedNamespace ?? ""} namespace. Clear the namespace pin to see every monitor.`,
		})
	const rows = Arr.filter(
		monitors,
		(monitor) =>
			matchesStatus(monitor, model.model.uptimeStatus) &&
			(model.model.uptimeKind === "all" || monitor.kind === model.model.uptimeKind) &&
			matchesQuery(monitor, model.model.uptimeQuery, nowMs),
	)
	return VStack(h, { gap: "4" }).children(
		toolbar(h, model, monitors),
		rows.length === 0
			? FilteredEmpty(h, {
					noun: "monitors",
					description: "Nothing matches the search, status and type.",
					onClear: Message.ClickedClearUptimeFilters(),
					clearLabel: "Clear filters",
				})
			: table(
					h,
					model,
					// Pinned to one namespace, the groups would be one header over the whole list.
					pinnedNamespace === null
						? groupMonitors(
								rows,
								Option.getOrElse(namespaces, () => ({})),
							)
						: [[NO_NAMESPACE, rows]],
					nowMs,
				),
	)
}

export const uptimeTab = (h: H, model: Model, nowMs: number, pinnedNamespace: string | null) => {
	const read = model.monitors
	if (read._tag === "Failed")
		return ErrorState(h, {
			failure: read.failure,
			title: "Couldn't load monitors",
			onRetry: Message.ClickedRetryMonitors(),
			className: "py-12",
		})
	return read._tag === "Loading" ? loadingState(h) : loaded(h, model, read.value, nowMs, pinnedNamespace)
}

const loadingState = (h: H) =>
	VStack(h, { gap: "4" }).children(
		Skeleton(h, { className: "h-9 w-2/3" }),
		Skeleton(h, { className: "h-64 w-full" }),
	)
