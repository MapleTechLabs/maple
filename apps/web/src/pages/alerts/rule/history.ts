/** The rule's History tab: its triggers, top contributors and every incident it opened. */
import type { AlertIncidentDocument, AlertRuleDocument } from "@maple/domain/http"
import type { Html } from "effect/ui/html"
import { EMPTY_VALUE } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import {
	computeIncidentStats,
	formatAlertDateTimeFull,
	formatAlertDuration,
	formatSignalValue,
	recordedDisplaySignal,
} from "@maple/web-data/alerts/form-utils"
import { timeToAcknowledge } from "@maple/web-data/alerts/incident-timeline"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { DocsLink } from "@maple/views/kit/DocsLink"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { Meter } from "@maple/views/kit/Meter"
import { Panel, PanelBody, PanelHeader } from "@maple/views/kit/Panel"
import { RowActionsMenu } from "@maple/views/kit/RowActionsMenu"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { EmptyActions } from "@maple/views/kit/SignalEmptyState"
import { HStack, VStack } from "@maple/views/kit/Stack"
import {
	ROW_LINK_LIFT,
	RowLink,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@maple/views/kit/Table"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Array as Arr, Option, String as Str } from "effect"
import { msIso } from "../../../kit/alert-time"
import { docsUrl } from "../../../kit/docs"
import { incidentHref, incidentIssueHref } from "../../../kit/alert-links"
import { AlertStatusBadge } from "../../../kit/AlertMarks"
import { SectionHeading } from "../../../kit/SectionHeading"
import { StatRail, StatRailItem } from "../../../kit/StatRail"
import { RuleMessage as Msg, type StateFilter } from "./messages"
import type { RuleModel } from "./model"

type H = Html.H<Msg>

const INCIDENT_RENDER_LIMIT = 100

/** Incident row menus are `incident:<id>`. */
export const incidentMenuId = (incidentId: string) => `incident:${incidentId}`

const IncidentRow = (
	h: H,
	rule: AlertRuleDocument,
	incident: AlertIncidentDocument,
	timeZone: string,
	nowMs: number,
) => {
	const isOpen = incident.status === "open"
	const menuId = incidentMenuId(incident.id)
	const group = incident.groupLabel ?? incident.groupKey ?? "all"
	return TableRow(h).children(
		TableCell(h).children(
			AlertStatusBadge(h, isOpen ? (incident.holdReason != null ? "held" : "firing") : "resolved"),
		),
		TableCell(h).children(
			h.span
				.attrs({
					class: "block max-w-[180px] truncate font-mono text-muted-foreground",
					title: group,
				})
				.children(group),
		),
		TableCell(h).children(
			HStack(h, { gap: "1", align: "stretch", wrap: true }).children(
				Badge(h, { variant: "secondary", textSize: "xs", mono: true }).children(
					Str.replace("_", " ")(rule.signalType),
					":",
					" ",
					formatSignalValue(recordedDisplaySignal(incident, rule), incident.lastObservedValue),
				),
				Badge(h, { variant: "secondary", textSize: "xs", mono: true }).children(
					"threshold:",
					" ",
					formatSignalValue(recordedDisplaySignal(incident, rule), incident.threshold),
				),
			),
		),
		TableCell(h, "text-xs").children(
			RowLink(h, { href: incidentHref(incident.id) }).children(
				formatAlertDateTimeFull(incident.firstTriggeredAt, timeZone),
			),
		),
		TableCell(h).children(
			VStack(h, { gap: "0.5" }).children(
				h.span
					.class(
						cn(
							typographyClass({ size: "xs", numeric: true }),
							isOpen && "text-severity-error font-medium",
						),
					)
					.children(
						formatAlertDuration(incident.firstTriggeredAt, incident.resolvedAt ?? msIso(nowMs)),
					),
				// How long it stood before anyone first acknowledged it; nothing when nobody did.
				Option.match(Option.fromNullishOr(timeToAcknowledge(incident)), {
					onNone: () => null,
					onSome: (waited) =>
						Typography(h, {
							size: "xs",
							tone: "muted",
							numeric: true,
							className: "whitespace-nowrap",
						}).children(`acked in ${waited}`),
				}),
			),
		),
		TableCell(h).children(
			incident.errorIssueId != null
				? TextLink(h, {
						href: incidentIssueHref(incident.errorIssueId, incident),
						weight: "normal",
						size: "xs",
						className: cn("underline-offset-4", ROW_LINK_LIFT),
					}).children("View")
				: Typography(h, { size: "xs", tone: "subtle" }).children(EMPTY_VALUE),
		),
		TableCell(h).children(
			HStack(h, { gap: "1", align: "center", justify: "end", className: ROW_LINK_LIFT }).children(
				RowActionsMenu(h, {
					key: menuId,
					id: menuId,
					entries: [
						{ _tag: "Item", value: "open", label: "Open incident" },
						{
							_tag: "Item",
							value: "investigate",
							label: "Open investigation",
							icon: "ChatBubbleSparkleIcon",
						},
						{ _tag: "Item", value: "all", label: "View all incidents" },
					],
					label: "Incident actions",
					onEmit: (event) =>
						Msg.PickedIncidentAction({
							incidentId: incident.id,
							action: event._tag === "SelectedItem" ? event.value : "",
						}),
				}),
			),
		),
	)
}

const NoIncidents = (h: H, filter: StateFilter) =>
	Empty(h, "py-12").children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "CheckIcon", { size: 18 })),
			EmptyTitle(h).children("No incidents"),
			EmptyDescription(h).children(
				filter === "all"
					? "This rule has not fired. It opens an incident when the threshold is crossed."
					: `This rule has no ${filter} incidents.`,
			),
		),
		EmptyActions(h).children(
			filter !== "all" &&
				Button(h, { variant: "outline", size: "sm" }, ["Show all incidents"]).on(
					"click",
					Msg.ClickedStateFilter({ filter: "all" }),
				),
			DocsLink(h, docsUrl("incidents")),
		),
	)

export const HistoryTab = (
	h: H,
	model: RuleModel,
	rule: AlertRuleDocument,
	ruleIncidents: ReadonlyArray<AlertIncidentDocument>,
	timeZone: string,
) => {
	const stats = computeIncidentStats([...ruleIncidents])
	const maxContributorCount = stats.topContributors[0]?.[1] ?? 1
	const filtered =
		model.stateFilter === "all"
			? ruleIncidents
			: Arr.filter(ruleIncidents, (i) => i.status === model.stateFilter)
	const visible = model.isShowingAllIncidents ? filtered : filtered.slice(0, INCIDENT_RENDER_LIMIT)
	const filterOptions: ReadonlyArray<{ value: StateFilter; label: string }> = [
		{ value: "all", label: "All" },
		{ value: "open", label: "Fired" },
		{ value: "resolved", label: "Resolved" },
	]
	return h.div.class("space-y-6").children(
		HStack(h, { justify: "between" }).children(
			h.div.children(
				SectionHeading(h, { title: "History" }),
				Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
					String(stats.totalTriggered),
					" total triggers",
				),
			),
			SegmentedSelect(h, {
				options: filterOptions,
				value: model.stateFilter,
				onChange: (filter) => Msg.ClickedStateFilter({ filter }),
				size: "sm",
				ariaLabel: "Filter incidents",
			}),
		),
		StatRail(h, { columns: 2 }).children(
			StatRailItem(h, { size: "sm", eyebrow: "Total triggered", value: String(stats.totalTriggered) }),
			StatRailItem(h, { size: "sm", eyebrow: "Avg resolution", value: stats.avgResolution }),
		),
		stats.topContributors.length > 0 &&
			Panel(h, {}).children(
				PanelHeader(h, { title: "Top contributors" }),
				PanelBody(h, "space-y-2 p-5").children(
					Arr.map(stats.topContributors, ([groupKey, count]) =>
						HStack(h, { gap: "2" })
							.key(groupKey)
							.children(
								Badge(h, {
									variant: "outline",
									className: "min-w-0 max-w-[160px] shrink justify-start",
								})
									.attr("title", groupKey)
									.children(Typography(h, { truncate: true }).children(groupKey)),
								Meter(h, {
									value: count,
									max: maxContributorCount,
									track: "muted",
									className: "h-2 flex-1",
									fillClassName:
										count === maxContributorCount
											? "bg-severity-error"
											: "bg-severity-warn",
								}),
								Typography(h, {
									size: "xs",
									tone: "muted",
									numeric: true,
									className: "shrink-0",
								}).children(String(count), "/", String(stats.totalTriggered)),
							),
					),
				),
			),
		filtered.length === 0
			? NoIncidents(h, model.stateFilter)
			: Table(h).children(
					TableHeader(h).children(
						TableRow(h).children(
							TableHead(h, ["State"], "w-24"),
							TableHead(h, ["Group"], "w-44"),
							TableHead(h, ["Labels"]),
							TableHead(h, ["Triggered at"], "w-44"),
							TableHead(h, ["Duration"], "w-28"),
							TableHead(h, ["Issue"], "w-16"),
							TableHead(h, [], "w-[50px]"),
						),
					),
					TableBody(h).children(
						Arr.map(visible, (incident) => IncidentRow(h, rule, incident, timeZone, model.nowMs)),
					),
				),
		visible.length < filtered.length &&
			HStack(h, { align: "stretch", justify: "center", className: "pt-3" }).children(
				Button(h, { variant: "outline", size: "sm" }, [
					`Show all ${filtered.length.toLocaleString("en-US")}`,
				]).on("click", Msg.ClickedShowAllIncidents()),
			),
	)
}
