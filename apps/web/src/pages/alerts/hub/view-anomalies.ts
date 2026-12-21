import { FilterChip } from "@maple/views/kit/FilterChip"
import { RemovableChip } from "@maple/views/kit/RemovableChip"
import { ListToolbar } from "../../../kit/ListToolbar"
import { GridListRow } from "../../../kit/GridListRow"
import { AlertSeverityBadge } from "../../../kit/AlertMarks"
import type { AlertIncidentDocument } from "@maple/domain/http"
import { formatRelativeFrom, toEpochMs } from "@maple/ui/lib/time-format"
import { cn } from "@maple/ui/lib/utils"
import { formatAlertDuration } from "@maple/web-data/alerts/form-utils"
import type { AlertsOverviewReady } from "@maple/web-data/alerts/overview"
import { incidentSubline, incidentTitle } from "@maple/web-data/alerts/overview-derive"
import { Array as Arr, Order } from "effect"
import { stripClass } from "@maple/views/kit/rule.helpers"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { incidentHref } from "../../../kit/alert-links"
import { smartAlertsHref } from "../model/smart/data"
import { inboxTab, type InboxAcknowledge } from "./view-inbox"
import { HubMessage as Message, type InboxSignal, type IncidentStatusFilter } from "./messages"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { BorderedBox } from "@maple/views/kit/BorderedBox"
import { LinkButton } from "@maple/views/kit/Button"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { DividedList } from "@maple/views/kit/Rule"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { EmptyActions } from "@maple/views/kit/SignalEmptyState"
import { HStack } from "@maple/views/kit/Stack"
import { RowNameLink } from "@maple/views/kit/Table"
import { Typography } from "@maple/views/kit/Typography"

type H = Html.H<Message>

const RESOLVED_LIMIT = 50
// Below 520px of list (a phone) a row keeps the incident and how long it lasted; when it resolved drops.
const RESOLVED_GRID =
	"grid grid-cols-[minmax(0,1fr)_auto] items-center gap-4 @min-[520px]/resolved:grid-cols-[minmax(0,1fr)_110px_90px]"
const RESOLVED_WIDE_ONLY = "hidden @min-[520px]/resolved:block"

const STATUS_OPTIONS: ReadonlyArray<{ value: IncidentStatusFilter; label: string }> = [
	{ value: "open", label: "Open" },
	{ value: "resolved", label: "Resolved" },
	{ value: "all", label: "All" },
]

/**
 * The Inbox's filter row: Maple AI Alerts view toggle (for orgs with Maple AI Alerts) or the
 * legacy Anomalies toggle, plus status and service filters when narrowed.
 */
export const inboxFilters = (
	h: H,
	options: Readonly<{
		signal: InboxSignal
		status: IncidentStatusFilter
		serviceName: string | undefined
		hasSmartAlerts: boolean
		hasSmartAlertIncidents: boolean
		openSmartAlerts: number
		openAnomalies: number
		/** Any anomaly incident on hand, open or resolved: the view has something to show. */
		hasAnomalies: boolean
	}>,
): ReadonlyArray<View.Content<Message>> => {
	const showAiChip =
		options.signal === "smart_alert" || (options.hasSmartAlerts && options.hasSmartAlertIncidents)
	const showAnomalyChip = options.signal === "anomaly" || options.hasAnomalies
	return showAiChip || showAnomalyChip
		? [inboxFilterRow(h, { ...options, showAiChip, showAnomalyChip })]
		: []
}

const inboxFilterRow = (
	h: H,
	options: Readonly<{
		signal: InboxSignal
		status: IncidentStatusFilter
		serviceName: string | undefined
		showAiChip: boolean
		showAnomalyChip: boolean
		openSmartAlerts: number
		openAnomalies: number
	}>,
) =>
	ListToolbar(h, {
		className: "pb-0",
		leading: HStack(h, { gap: "2", wrap: true }).children(
			options.showAiChip
				? [
						FilterChip(
							h,
							{
								isPressed: options.signal === "smart_alert",
								onClick: Message.ClickedInboxSignal({
									signal: options.signal === "smart_alert" ? null : "smart_alert",
								}),
								...(options.openSmartAlerts > 0
									? { count: String(options.openSmartAlerts) }
									: undefined),
							},
							["Maple AI"],
						),
					]
				: [],
			options.showAnomalyChip
				? [
						FilterChip(
							h,
							{
								isPressed: options.signal === "anomaly",
								onClick: Message.ClickedInboxSignal({
									signal: options.signal === "anomaly" ? null : "anomaly",
								}),
								...(options.openAnomalies > 0
									? { count: String(options.openAnomalies) }
									: undefined),
							},
							["Anomalies"],
						),
					]
				: [],
			options.signal !== null
				? [
						SegmentedSelect(h, {
							options: STATUS_OPTIONS,
							value: options.status,
							onChange: (status) => Message.ClickedIncidentStatus({ status }),
							ariaLabel:
								options.signal === "smart_alert" ? "Maple AI alert status" : "Anomaly status",
							size: "xs",
						}),
						...(options.serviceName === undefined
							? []
							: [
									RemovableChip(h, {
										label: options.serviceName,
										onRemove: Message.ClickedClearInboxService(),
									}),
								]),
					]
				: [],
		),
	})

/** Nothing to list: the detector watches every service and opens an anomaly here when it finds one. */
const anomaliesEmpty = (h: H, status: IncidentStatusFilter, serviceName: string | undefined) =>
	Empty(h, "rounded-md border border-dashed py-12").children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "PulseIcon", { size: 16 })),
			EmptyTitle(h).children(
				status === "resolved" ? "No anomalies resolved in the last 30 days" : "No anomalies",
				serviceName === undefined ? [] : [` on ${serviceName}`],
			),
			EmptyDescription(h).children(
				`Maple watches error rate, latency, throughput, error spikes and log volume on ${serviceName ?? "every service"}, and opens an anomaly here when one looks unusual against its baseline.`,
			),
		),
	)

const byResolvedDesc = Order.flip(
	Order.mapInput(Order.Number, (incident: AlertIncidentDocument) =>
		toEpochMs(incident.resolvedAt ?? incident.lastTriggeredAt),
	),
)

const resolvedRow = (h: H, incident: AlertIncidentDocument, now: number) =>
	GridListRow(h, { key: incident.id, grid: RESOLVED_GRID }, [
		h.div.class("min-w-0 space-y-1").children(
			HStack(h, { gap: "2", shrink: true }).children(
				AlertSeverityBadge(h, incident.peakSeverity ?? incident.severity),
				RowNameLink(h, {
					href: incidentHref(incident.id),
					name: incidentTitle(incident),
				}),
			),
			Typography(h, { size: "xs", tone: "muted", truncate: true, as: "p" }).children(
				incidentSubline(incident),
			),
		),
		Typography(h, { size: "xs", tone: "muted", numeric: true, className: RESOLVED_WIDE_ONLY }).children(
			incident.resolvedAt === null ? "" : formatRelativeFrom(toEpochMs(incident.resolvedAt), now),
		),
		Typography(h, { size: "xs", numeric: true }).children(
			formatAlertDuration(incident.firstTriggeredAt, incident.resolvedAt),
		),
	])

const resolvedList = (h: H, incidents: ReadonlyArray<AlertIncidentDocument>, now: number) => {
	const shown = Arr.take(Arr.sort(incidents, byResolvedDesc), RESOLVED_LIMIT)
	return h.section.class("space-y-3").children(
		Eyebrow(h, { as: "h3" }, ["Resolved in the last 30 days"]),
		BorderedBox(h, { overflow: "hidden", className: "@container/resolved" }).children(
			h.div(
				h.div
					.class(
						cn(
							RESOLVED_GRID,
							typographyClass({
								size: "xs",
								tone: "muted",
								className: stripClass("head"),
							}),
						),
					)
					.children(
						h.span(
							"Resolved · ",
							String(incidents.length),
							incidents.length > shown.length ? [`, newest ${shown.length}`] : [],
						),
						h.span.class(RESOLVED_WIDE_ONLY).children("Resolved"),
						h.span("Lasted"),
					),
				DividedList(h, { as: "ul", bordered: false }).children(
					Arr.map(shown, (incident) => resolvedRow(h, incident, now)),
				),
			),
		),
	)
}

/** The Anomalies view of the Inbox, over the overview narrowed to anomalies. */
export const anomalyInbox = (
	h: H,
	data: AlertsOverviewReady,
	options: Readonly<{
		status: IncidentStatusFilter
		serviceName: string | undefined
		acknowledge: InboxAcknowledge<Message>
	}>,
) => {
	const resolved = Arr.filter(data.incidents, (incident) => incident.status === "resolved")
	const now = data.timelineRange.max
	const hasOpenView = options.status !== "resolved"
	const hasResolvedView = options.status !== "open"
	// `incidents` also holds recently resolved ones, so the open side reads `openIncidents`.
	const showOpen = hasOpenView && data.openIncidents.length > 0
	const showResolved = hasResolvedView && resolved.length > 0
	if (!showOpen && !showResolved) return anomaliesEmpty(h, options.status, options.serviceName)
	return h.div
		.class("space-y-8")
		.children(
			showOpen ? [inboxTab(h, data, options.acknowledge)] : [],
			showResolved ? [resolvedList(h, resolved, now)] : [],
		)
}

const smartAlertsEmpty = (h: H, status: IncidentStatusFilter, serviceName: string | undefined) =>
	Empty(h, "rounded-md border border-dashed py-12").children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "MagicShieldIcon", { size: 18 })),
			EmptyTitle(h).children(
				status === "resolved"
					? "No Maple AI incidents resolved in the last 30 days"
					: "No open Maple AI incidents",
				serviceName === undefined ? [] : [` on ${serviceName}`],
			),
			EmptyDescription(h).children(
				`Maple AI Alerts scores ${serviceName ?? "every service"} every minute against learned baselines and opens an incident here for each critical alert or warning.`,
			),
		),
		EmptyActions(h).children(
			LinkButton(h, { size: "sm", variant: "outline", href: smartAlertsHref() }, [
				"View Maple AI Alerts & 30d decisions",
				Icon(h, "ArrowRightIcon", { size: 13 }),
			]),
		),
	)

/** The Maple AI Alerts view of the Inbox, over the overview narrowed to `smart_alert` incidents. */
export const smartAlertsInbox = (
	h: H,
	data: AlertsOverviewReady,
	options: Readonly<{
		status: IncidentStatusFilter
		serviceName: string | undefined
		acknowledge: InboxAcknowledge<Message>
	}>,
) => {
	const resolved = Arr.filter(data.incidents, (incident) => incident.status === "resolved")
	const now = data.timelineRange.max
	const hasOpenView = options.status !== "resolved"
	const hasResolvedView = options.status !== "open"
	const showOpen = hasOpenView && data.openIncidents.length > 0
	const showResolved = hasResolvedView && resolved.length > 0
	if (!showOpen && !showResolved) return smartAlertsEmpty(h, options.status, options.serviceName)
	return h.div
		.class("space-y-8")
		.children(
			showOpen
				? [
						inboxTab(
							h,
							data,
							options.acknowledge,
							null,
							true,
							"Maple AI Alerts · auto-detecting across every service",
						),
					]
				: [],
			showResolved ? [resolvedList(h, resolved, now)] : [],
		)
}
