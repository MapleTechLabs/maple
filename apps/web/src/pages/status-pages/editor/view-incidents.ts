// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Incidents and Maintenance tabs: what is open or coming, then what is over. A row opens the
 * incident in the side sheet. A tab with nothing ever posted explains itself instead.
 */
import { floor } from "@maple/math"
import type { StatusPageIncidentKind } from "@maple/domain"
import type { V2StatusPageIncident } from "@maple/domain/http/v2"
import type { View } from "effect/ui"
import { INCIDENT_STATUS_LABEL } from "@maple/status-page"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { formatDateInTimezone } from "@maple/ui/lib/timezone-format"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { DocsLink } from "@maple/views/kit/DocsLink"
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyMessage,
	EmptyTitle,
} from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { Pressable } from "@maple/views/kit/Pressable"
import { EmptyActions } from "@maple/views/kit/SignalEmptyState"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	TruncatedTableCell,
} from "@maple/views/kit/Table"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { Typography } from "@maple/views/kit/Typography"
import { clickableRowClass } from "@maple/views/kit/table.helpers"
import { emptyFrameClass } from "@maple/views/kit/empty.helpers"
import { Number as Num, Array as Arr, Option } from "effect"
import { docsUrl } from "../../../kit/docs"
import { IMPACT_LABEL, IMPACT_TONE, isOpenIncident } from "../model/shared/derive"
import { GatedControl } from "../../../kit/GatedControl"
import { RelativeTime } from "../../../kit/RelativeTime"
import { SectionHeading } from "../../../kit/SectionHeading"
import { StatusBadge } from "../../../kit/StatusBadge"
import { WindowLine } from "../marks"
import { EditorMessage as Msg } from "./messages"
import { componentsOf, type Ctx, grantsModel, incidentsOf, statusReadsReady } from "./reads"
import type { H, TimeInputs } from "./view"

type Cell = ReadonlyArray<View.Content<Msg> | string>

type Column = Readonly<{
	label: string
	className?: string
	cell: (incident: V2StatusPageIncident) => Cell
}>

/** "2h 40m", "24m", "<1m". */
const durationLabel = (ms: number): string => {
	const minutes = Num.round(Num.divideUnsafe(ms, 60_000), 0)
	if (minutes < 1) return "<1m"
	const hours = floor(Num.divideUnsafe(minutes, 60))
	const rest = Num.remainder(minutes, 60)
	return hours === 0 ? `${rest}m` : rest === 0 ? `${hours}h` : `${hours}h ${rest}m`
}

/**
 * How long completed maintenance ran: from its first In progress update to its completion, else
 * its scheduled window; `null` with neither.
 */
export const maintenanceDurationMs = (incident: V2StatusPageIncident): number | null => {
	const started = Arr.reduce(incident.updates, null as number | null, (earliest, update) =>
		update.status !== "in_progress"
			? earliest
			: Num.ReducerMin.combine(earliest ?? Infinity, toEpochMs(update.created_at)),
	)
	if (started !== null && incident.resolved_at !== null)
		return Num.subtract(toEpochMs(incident.resolved_at), started)
	return incident.scheduled_start === null || incident.scheduled_end === null
		? null
		: Num.subtract(toEpochMs(incident.scheduled_end), toEpochMs(incident.scheduled_start))
}

const componentNames = (c: Ctx, incident: V2StatusPageIncident): string => {
	const names = Arr.map(
		Arr.filter(componentsOf(c), (component) => incident.component_ids.includes(component.id)),
		(component) => component.name,
	)
	return names.length === 0 ? "None" : Arr.join(names, ", ")
}

/** The title cell: the button that opens the incident, with its tone square and a draft marker. */
const TitleCell = (h: H, incident: V2StatusPageIncident) =>
	TruncatedTableCell(h).children(
		HStack(h, { gap: "2" }).children(
			isOpenIncident(incident) &&
				StatusDot(h, {
					tone: incident.kind === "maintenance" ? "info" : IMPACT_TONE[incident.impact],
					size: "lg",
					className: "rounded-xs",
				}),
			Pressable(h, { className: "min-w-0 truncate text-left text-sm font-medium" })
				.on("click", Msg.ClickedIncident({ incidentId: incident.id }))
				.children(incident.title),
			!incident.published && StatusBadge(h, "draft"),
		),
	)

const IncidentTable = (
	h: H,
	options: Readonly<{
		title: string
		empty: string
		rows: ReadonlyArray<V2StatusPageIncident>
		first: string
		columns: ReadonlyArray<Column>
	}>,
) =>
	VStack(h, { gap: "3", as: "section" })
		.attr("aria-label", options.title)
		.children(
			SectionHeading(h, { title: options.title }),
			options.rows.length === 0
				? EmptyMessage(h, { dashed: true, className: "px-4 py-6" }).children(options.empty)
				: Panel(h, {}).children(
						Table(h, { ariaLabel: options.title, className: "table-fixed" }).children(
							TableHeader(h).children(
								TableRow(h).children(
									TableHead(h, [options.first], "px-4"),
									...Arr.map(options.columns, (column) =>
										TableHead(h, [column.label], column.className ?? "w-40 px-3"),
									),
								),
							),
							TableBody(h).children(
								Arr.map(options.rows, (incident) =>
									TableRow(h, clickableRowClass(false))
										.key(incident.id)
										.on("click", Msg.ClickedIncident({ incidentId: incident.id }))
										.children(
											TitleCell(h, incident),
											...Arr.map(options.columns, (column) =>
												TableCell(h, "px-3 text-xs text-muted-foreground").children(
													column.cell(incident),
												),
											),
										),
								),
							),
						),
					),
		)

const ofKind = (c: Ctx, kind: StatusPageIncidentKind) =>
	Arr.filter(incidentsOf(c), (incident) => incident.kind === kind)

/** Declare incident or Schedule maintenance, locked without the post grant. */
export const PostButton = (h: H, c: Ctx, kind: StatusPageIncidentKind) =>
	GatedControl(h, grantsModel(c), "status_page_incidents:post", (isDisabled) => {
		const button = Button(
			h,
			{ size: "sm", isDisabled },
			kind === "incident"
				? [Icon(h, "PlusIcon"), "Declare incident"]
				: [Icon(h, "CalendarIcon"), "Schedule maintenance"],
		)
		return isDisabled ? button : button.on("click", Msg.ClickedNewIncident({ kind }))
	})

/** The reads are in and nothing of this kind was ever posted: the tab shows its empty state. */
export const isEmptyTab = (c: Ctx, kind: StatusPageIncidentKind): boolean =>
	statusReadsReady(c) && ofKind(c, kind).length === 0

const EMPTY_COPY = {
	incident: {
		icon: "CircleWarningIcon",
		title: "No incidents yet",
		description:
			"An incident tells visitors something is broken: which components are affected, how badly, and what you are doing about it. Post updates until it is resolved; it then stays in the page's history. Under Settings, a linked monitor can open one for you when it goes down.",
	},
	maintenance: {
		icon: "CalendarIcon",
		title: "No maintenance yet",
		description:
			"Scheduled maintenance tells visitors ahead of time when components will be down or degraded for planned work. It shows as upcoming on the page, starts at its window's start and can complete on its own when the window ends.",
	},
} as const

const EmptyTab = (h: H, c: Ctx, kind: StatusPageIncidentKind) => {
	const copy = EMPTY_COPY[kind]
	return Empty(h, emptyFrameClass("solid")).children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, copy.icon)),
			EmptyTitle(h).children(copy.title),
			EmptyDescription(h).children(copy.description),
		),
		EmptyActions(h).children(
			PostButton(h, c, kind),
			DocsLink(h, docsUrl("statusPages", "incidents-and-maintenance-notices")),
		),
	)
}

export const IncidentsTab = (h: H, c: Ctx, time: TimeInputs) => {
	const incidents = ofKind(c, "incident")
	if (incidents.length === 0) return EmptyTab(h, c, "incident")
	const components = (incident: V2StatusPageIncident) => [componentNames(c, incident)]
	return VStack(h, { gap: "8" }).children(
		IncidentTable(h, {
			title: "Active",
			empty: "No open incidents.",
			first: "Incident",
			rows: Arr.filter(incidents, isOpenIncident),
			columns: [
				{ label: "Status", cell: (incident) => [INCIDENT_STATUS_LABEL[incident.status]] },
				{ label: "Components", cell: components },
				{
					label: "Started",
					cell: (incident) => [
						RelativeTime(h, {
							value: incident.started_at,
							nowMs: time.nowMs,
							timeZone: time.timeZone,
						}),
					],
				},
			],
		}),
		IncidentTable(h, {
			title: "Resolved",
			empty: "No resolved incidents yet.",
			first: "Incident",
			rows: Arr.filter(incidents, (incident) => !isOpenIncident(incident)),
			columns: [
				{ label: "Impact", cell: (incident) => [IMPACT_LABEL[incident.impact]] },
				{ label: "Components", cell: components },
				{
					label: "Date",
					cell: (incident) => [
						Timestamp(h, {
							value: incident.resolved_at ?? incident.started_at,
							timeZone: time.timeZone,
							label: formatDateInTimezone(incident.resolved_at ?? incident.started_at, {
								timeZone: time.timeZone,
								withYear: false,
							}),
						}),
					],
				},
			],
		}),
	)
}

/** Whether the maintenance completes on its own, as the list shows it. */
const EndsBadge = (h: H, incident: V2StatusPageIncident) =>
	incident.auto_complete
		? Badge(h, { variant: "ok", pill: true }).children("Auto-complete")
		: Badge(h, { variant: "meta", pill: true }).children("You complete it")

/**
 * When in-progress maintenance ends: a countdown, or once a manual one runs past its window, how
 * far over it is with the button that completes it.
 */
const endsCell = (h: H, c: Ctx, incident: V2StatusPageIncident, time: TimeInputs): Cell => {
	if (incident.scheduled_end === null) return ["–"]
	const overMs = Num.subtract(time.nowMs, toEpochMs(incident.scheduled_end))
	if (overMs < 0)
		return [
			RelativeTime(h, { value: incident.scheduled_end, nowMs: time.nowMs, timeZone: time.timeZone }),
		]
	if (incident.auto_complete) return ["Completing now"]
	return [
		HStack(h, { gap: "3", justify: "between" }).children(
			Typography(h, { tone: "warning", className: "whitespace-nowrap" }).children(
				`${durationLabel(overMs)} over`,
			),
			GatedControl(h, grantsModel(c), "status_page_incidents:post", (isDisabled) =>
				Button(h, { variant: "outline", size: "xs", isDisabled }, ["Complete"]).on(
					"click",
					// Only the innermost handler hears a click, so the row stays closed.
					Msg.ClickedPostUpdate({ incidentId: incident.id, isResolving: true }),
				),
			),
		),
	]
}

/** Who completed it, by its latest completion (updates are newest first): the sweep or a person. */
const completedBy = (incident: V2StatusPageIncident): string =>
	Option.match(
		Arr.findFirst(incident.updates, (update) => update.status === "completed"),
		{
			onNone: () => "Manually",
			onSome: (update) => (update.source === "auto" ? "Automatically" : "Manually"),
		},
	)

export const MaintenanceTab = (h: H, c: Ctx, time: TimeInputs) => {
	const maintenance = ofKind(c, "maintenance")
	if (maintenance.length === 0) return EmptyTab(h, c, "maintenance")
	const components = (incident: V2StatusPageIncident) => [componentNames(c, incident)]
	const window = (incident: V2StatusPageIncident): Cell =>
		WindowLine(h, incident, time.timeZone) ?? ["Not set"]
	const inProgress = Arr.filter(maintenance, (incident) => incident.status === "in_progress")
	const whenItEnds: Column = {
		label: "When it ends",
		className: "w-40 px-3",
		cell: (incident) => [EndsBadge(h, incident)],
	}
	return VStack(h, { gap: "8" }).children(
		inProgress.length > 0 &&
			IncidentTable(h, {
				title: "In progress",
				empty: "",
				first: "Maintenance",
				rows: inProgress,
				columns: [
					{ label: "Window", className: "w-72 px-3", cell: window },
					{ label: "Components", cell: components },
					whenItEnds,
					{
						label: "Ends",
						className: "w-48 px-3",
						cell: (incident) => endsCell(h, c, incident, time),
					},
				],
			}),
		IncidentTable(h, {
			title: "Upcoming",
			empty: "No maintenance scheduled.",
			first: "Maintenance",
			rows: Arr.filter(maintenance, (incident) => incident.status === "scheduled"),
			columns: [
				{ label: "Window", className: "w-72 px-3", cell: window },
				{ label: "Components", cell: components },
				whenItEnds,
				{
					label: "Starts",
					className: "w-48 px-3",
					cell: (incident) => [
						RelativeTime(h, {
							value: incident.scheduled_start ?? incident.started_at,
							nowMs: time.nowMs,
							timeZone: time.timeZone,
						}),
					],
				},
			],
		}),
		IncidentTable(h, {
			title: "Completed",
			empty: "No completed maintenance yet.",
			first: "Maintenance",
			rows: Arr.filter(maintenance, (incident) => !isOpenIncident(incident)),
			columns: [
				{ label: "Window", className: "w-72 px-3", cell: window },
				{ label: "Components", cell: components },
				{ label: "Completed", className: "w-40 px-3", cell: (incident) => [completedBy(incident)] },
				{
					label: "Duration",
					className: "w-48 px-3",
					cell: (incident) => {
						const ms = maintenanceDurationMs(incident)
						return [ms === null ? "–" : durationLabel(ms)]
					},
				},
			],
		}),
	)
}

/** The open incident count on the Incidents tab. */
export const openIncidentCount = (c: Ctx): number => Arr.filter(ofKind(c, "incident"), isOpenIncident).length
