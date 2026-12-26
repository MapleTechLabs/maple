import { isDefaultAnomalyRule } from "@maple/web-data/alerts/anomaly-rule"
import type { AlertIncidentDocument, AlertIncidentId } from "@maple/domain/http"
import { acknowledgedSummary } from "@maple/web-data/alerts/incident-timeline"
import { countLabel } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { formatAlertDuration, formatResolutionDuration } from "@maple/web-data/alerts/form-utils"
import { quietForMs, ruleHeadroom } from "@maple/web-data/alerts/headroom"
import type { AlertsOverviewReady } from "@maple/web-data/alerts/overview"
import {
	blindSpots as deriveBlindSpots,
	fireLanes,
	incidentSubline,
	incidentTitle,
	incidentValues,
} from "@maple/web-data/alerts/overview-derive"
import { ROW_LINK_LIFT } from "@maple/views/kit/table.helpers"
import { incidentHref } from "../../../kit/alert-links"
import { inboxOrder } from "./derive"
import { msIso } from "../../../kit/alert-time"
import { GridListRow } from "../../../kit/GridListRow"
import { AlertSeverityBadge } from "../../../kit/AlertMarks"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { stripClass } from "@maple/views/kit/rule.helpers"
import { Number as Num, Array as Arr } from "effect"
import type { Html } from "effect/ui/html"
import { BorderedBox } from "@maple/views/kit/BorderedBox"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { DividedList } from "@maple/views/kit/Rule"
import { HStack } from "@maple/views/kit/Stack"
import { RowNameLink } from "@maple/views/kit/Table"
import { Typography } from "@maple/views/kit/Typography"
import { blindSpotsList, fireStrip, headroomList } from "./view-inbox-sections"

// Below 680px of list (a phone) the title takes a line of its own; under it the value sits over the
// age, with the button beside both, so the inbox reads without scrolling sideways.
const INCIDENT_GRID =
	"grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 @min-[680px]/inbox:grid-cols-[minmax(0,1fr)_150px_90px_140px] @min-[680px]/inbox:gap-y-4"
const INCIDENT_LEAD = "col-span-2 mb-1 @min-[680px]/inbox:col-span-1 @min-[680px]/inbox:mb-0"
const INCIDENT_FIGURE = "col-start-1 @min-[680px]/inbox:col-start-auto"
const INCIDENT_BUTTON =
	"col-start-2 row-span-2 row-start-2 @min-[680px]/inbox:col-start-auto @min-[680px]/inbox:row-span-1 @min-[680px]/inbox:row-start-auto"
const INCIDENT_WIDE_ONLY = "hidden @min-[680px]/inbox:block"
const SECTIONS_GRID = "grid gap-8 xl:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]"

/**
 * The inbox rows' acknowledge button: the message it sends, and the rows with a request in flight.
 * `null` for a viewer who may not respond to incidents: the rows carry no button.
 */
export type InboxAcknowledge<M> = Readonly<{
	onAcknowledge: (incidentId: AlertIncidentId, acknowledged: boolean) => M
	pendingIds: ReadonlyArray<AlertIncidentId>
}> | null

const isAcknowledged = (incident: AlertIncidentDocument) => incident.acknowledgedAt !== null

export const inboxTab = <M>(
	h: Html.H<M>,
	data: AlertsOverviewReady,
	acknowledge: InboxAcknowledge<M>,
	/** The keyboard-focused open incident, when the page has one. */
	focusedId: string | null = null,
	/** When Maple AI Alerts is active, the default anomaly rule and the synthetic backing rule stay out of blind spots. */
	hasSmartAlerts = false,
	/** Optional summary line override (e.g. for the Maple AI Alerts inbox, which has no manual rule rows). */
	summaryOverride?: string,
) => {
	const { rules, incidents, openIncidents, derivedByRuleId, statesByRule, timelineRange } = data
	const visibleRules = hasSmartAlerts
		? Arr.filter(rules, (r) => !isDefaultAnomalyRule(r) && r.signalType !== "smart_alert")
		: Arr.filter(rules, (r) => r.signalType !== "smart_alert")
	const now = timelineRange.max
	const sorted = inboxOrder(openIncidents)
	const spots = deriveBlindSpots(visibleRules, derivedByRuleId)
	const lanes = fireLanes(incidents, timelineRange)
	const held = Arr.filter(sorted, (i) => i.holdReason !== null).length
	const acknowledged = Arr.filter(sorted, (i) => i.holdReason === null && isAcknowledged(i)).length
	const firing = Num.subtract(Num.subtract(sorted.length, held), acknowledged)
	const enabledRuleIds = Arr.map(
		Arr.filter(visibleRules, (r) => r.enabled),
		(r) => r.id,
	)
	const disabled = Num.subtract(visibleRules.length, enabledRuleIds.length)
	const isQuiet = sorted.length === 0

	const summary =
		summaryOverride ??
		Arr.join(
			[
				`${countLabel(enabledRuleIds.length, "rule")} watching`,
				spots.length > 0
					? `${spots.length} ${spots.length === 1 ? "needs" : "need"} a look`
					: "all evaluating and routed",
				...(disabled > 0 ? [`${disabled} disabled`] : []),
			],
			" · ",
		)

	const sections = h.div
		.class(SECTIONS_GRID)
		.children(fireStrip(h, lanes, incidents, timelineRange, enabledRuleIds), blindSpotsList(h, spots))

	return h.div
		.class("space-y-8")
		.children(
			h.div
				.class("space-y-1.5")
				.children(
					Heading(h, { level: 2, variant: "title", className: "tabular-nums" }).children(
						isQuiet ? "Nothing firing" : `${firing} firing`,
						isQuiet ? [quietStreak(h, incidents, now)] : [],
						acknowledged > 0
							? [
									Typography(h, { tone: "muted", weight: "normal" }).children(
										" · ",
										String(acknowledged),
										" acknowledged",
									),
								]
							: [],
						held > 0
							? [
									Typography(h, { tone: "muted", weight: "normal" }).children(
										" · ",
										String(held),
										" waiting on data",
									),
								]
							: [],
					),
					Typography(h, { size: "xs", tone: "muted", mono: true, as: "p" }).children(summary),
				),
			isQuiet
				? [
						headroomList(h, ruleHeadroom(rules, statesByRule, incidents), now),
						lanes.length === 0 && spots.length === 0
							? Typography(h, { size: "xs", tone: "muted", mono: true, as: "p" }).children(
									"No rule fired in the last 24 hours · no blind spots: every enabled rule is evaluating and routed.",
								)
							: sections,
					]
				: [openIncidentsList(h, sorted, now, acknowledge, focusedId), sections],
		)
}

const quietStreak = <M>(h: Html.H<M>, incidents: ReadonlyArray<AlertIncidentDocument>, now: number) => {
	const quietFor = quietForMs(incidents, now)
	return Typography(h, { tone: "muted", weight: "normal" }).children(
		" · ",
		quietFor === null ? "quiet for 24h+" : `quiet for ${formatResolutionDuration(quietFor)}`,
	)
}

const openIncidentsList = <M>(
	h: Html.H<M>,
	incidents: ReadonlyArray<AlertIncidentDocument>,
	now: number,
	acknowledge: InboxAcknowledge<M>,
	focusedId: string | null,
) =>
	BorderedBox(h, { overflow: "hidden", className: "@container/inbox" }).children(
		h.div(
			h.div
				.class(
					cn(
						INCIDENT_GRID,
						typographyClass({ size: "xs", tone: "muted", className: stripClass("head") }),
					),
				)
				.children(
					h.span.class(INCIDENT_LEAD).children("Open · ", String(incidents.length)),
					h.span.class(INCIDENT_WIDE_ONLY).children("Now / threshold"),
					h.span.class(INCIDENT_WIDE_ONLY).children("Open for"),
					acknowledge === null ? [] : [h.span.class("sr-only").children("Acknowledge")],
				),
			DividedList(h, { as: "ul", bordered: false }).children(
				Arr.map(incidents, (incident) =>
					openIncidentRow(h, incident, now, acknowledge, incident.id === focusedId),
				),
			),
		),
	)

const openIncidentRow = <M>(
	h: Html.H<M>,
	incident: AlertIncidentDocument,
	now: number,
	acknowledge: InboxAcknowledge<M>,
	isFocused: boolean,
) => {
	const isHeld = incident.holdReason !== null
	const acked = acknowledgedSummary(incident)
	const tone = incident.severity === "critical" ? "error" : "warning"
	return GridListRow(h, { key: incident.id, grid: INCIDENT_GRID, isFocused }, [
		h.span
			.class(
				cn(
					"absolute inset-y-2 left-0 w-0.5 rounded-full",
					isHeld || acked !== null
						? "bg-foreground-subtle"
						: incident.severity === "critical"
							? "bg-severity-error"
							: "bg-severity-warn",
				),
			)
			.attr("aria-hidden", "true"),
		h.div.class(cn("min-w-0 space-y-1", INCIDENT_LEAD)).children(
			HStack(h, { gap: "2", shrink: true }).children(
				isHeld
					? Badge(h, { variant: "meta" }).children("Held")
					: AlertSeverityBadge(h, incident.severity),
				incident.signalType === "smart_alert"
					? Badge(h, { variant: "outline", size: "sm", className: "shrink-0 gap-1" }).children(
							Icon(h, "SparkleStarIcon", { size: 11, className: "text-primary" }),
							"Maple AI",
						)
					: [],
				RowNameLink(h, {
					href: incidentHref(incident.id),
					name: isHeld ? `${incident.ruleName}: waiting on data` : incidentTitle(incident),
				}),
			),
			Typography(h, { size: "xs", tone: "muted", truncate: true, as: "p" }).children(
				acked === null ? incidentSubline(incident) : `${acked} · ${incidentSubline(incident)}`,
			),
		),
		Typography(h, {
			size: "xs",
			numeric: true,
			className: cn("whitespace-nowrap", INCIDENT_FIGURE),
		}).children(
			isHeld
				? Typography(h, { tone: "muted" }).children("no data")
				: Typography(h, { tone }).children(incidentValues(incident).now),
			incidentValues(incident).threshold === null
				? []
				: [Typography(h, { tone: "muted" }).children(" / ", incidentValues(incident).threshold)],
		),
		Typography(h, { size: "xs", numeric: true, className: INCIDENT_FIGURE }).children(
			Typography(h, { tone: "muted", className: "@min-[680px]/inbox:hidden" }).children("open "),
			formatAlertDuration(incident.firstTriggeredAt, msIso(now)),
		),
		...(acknowledge === null ? [] : [acknowledgeCell(h, incident, acknowledge, acked === null)]),
	])
}

/** Lifted above the row's stretched link, so the click acknowledges instead of navigating. */
const acknowledgeCell = <M>(
	h: Html.H<M>,
	incident: AlertIncidentDocument,
	acknowledge: NonNullable<InboxAcknowledge<M>>,
	isUnacknowledged: boolean,
) =>
	HStack(h, { justify: "end", className: cn(ROW_LINK_LIFT, INCIDENT_BUTTON) }).children(
		Button(
			h,
			{ variant: "outline", size: "sm", isLoading: acknowledge.pendingIds.includes(incident.id) },
			isUnacknowledged ? [Icon(h, "CheckIcon"), "Acknowledge"] : ["Unacknowledge"],
		)
			.attr(
				"aria-label",
				`${isUnacknowledged ? "Acknowledge" : "Unacknowledge"} ${incidentTitle(incident)}`,
			)
			.on("click", acknowledge.onAcknowledge(incident.id, isUnacknowledged)),
	)
