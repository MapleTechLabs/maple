// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { AlertIncidentDocument, AlertIncidentId, AlertRuleDocument } from "@maple/domain/http"
import { acknowledgedSummary } from "@maple/web-data/alerts/incident-timeline"
import { countLabel } from "@maple/ui/lib/format"
import { formatRelativeShortFrom, toEpochMs } from "@maple/ui/lib/time-format"
import { cn } from "@maple/ui/lib/utils"
import {
	displaySignalType,
	formatAlertDuration,
	formatResolutionDuration,
	formatSignalValue,
} from "@maple/web-data/alerts/form-utils"
import { quietForMs, type RuleHeadroom, ruleHeadroom } from "@maple/web-data/alerts/headroom"
import type { AlertsOverviewReady } from "@maple/web-data/alerts/overview"
import {
	type BlindSpot,
	type BlindSpotKind,
	blindSpots as deriveBlindSpots,
	type FireLane,
	fireLanes,
	headroomTone,
	incidentSubline,
	incidentTitle,
	incidentValues,
} from "@maple/web-data/alerts/overview-derive"
import { ROW_LINK_LIFT } from "@maple/views/ui/table"
import { HEADROOM_FILL, HEADROOM_TEXT } from "../../../../page/alerts/shared/headroom-tone"
import { incidentHref, ruleHref } from "../../../../page/kit/alert-links"
import { inboxOrder } from "./derive"
import { msIso } from "../../../../page/kit/alert-time"
import { GridListRow } from "../../../kit/GridListRow"
import { AlertSeverityBadge } from "../../../kit/AlertMarks"
import { typographyClass } from "@maple/views/ui/typography"
import { stripClass } from "@maple/views/ui/rule"
import { Array as Arr } from "effect"
import type { Html } from "@effect/ui/html"
import { styleText } from "@maple/views/kit/style-text"
import { BorderedBox } from "@maple/views/kit/BorderedBox"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { barFillClass } from "@maple/views/kit/Meter"
import { DividedList } from "@maple/views/kit/Rule"
import { HStack } from "@maple/views/kit/Stack"
import { RowLink } from "@maple/views/kit/Table"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"

const HOUR_MS = 60 * 60 * 1000
// Below 680px of list (a phone) the title takes a line of its own; under it the value sits over the
// age, with the button beside both, so the inbox reads without scrolling sideways.
const INCIDENT_GRID =
	"grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 @min-[680px]/inbox:grid-cols-[minmax(0,1fr)_150px_90px_140px] @min-[680px]/inbox:gap-y-4"
const INCIDENT_LEAD = "col-span-2 mb-1 @min-[680px]/inbox:col-span-1 @min-[680px]/inbox:mb-0"
const INCIDENT_FIGURE = "col-start-1 @min-[680px]/inbox:col-start-auto"
const INCIDENT_BUTTON =
	"col-start-2 row-span-2 row-start-2 @min-[680px]/inbox:col-start-auto @min-[680px]/inbox:row-span-1 @min-[680px]/inbox:row-start-auto"
const INCIDENT_WIDE_ONLY = "hidden @min-[680px]/inbox:block"
const MAX_LANES = 8
const MAX_HEADROOM_ROWS = 8
// Below `sm` the bar has no room: the row keeps the name, the value and when it was checked.
const HEADROOM_GRID =
	"grid grid-cols-[minmax(0,1fr)_auto_44px] items-center gap-4 sm:grid-cols-[minmax(0,220px)_minmax(0,1fr)_130px_44px]"
const SECTIONS_GRID = "grid gap-8 xl:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]"

type Range = Readonly<{ min: number; max: number }>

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
) => {
	const { rules, incidents, openIncidents, derivedByRuleId, statesByRule, timelineRange } = data
	const now = timelineRange.max
	const sorted = inboxOrder(openIncidents)
	const spots = deriveBlindSpots(rules, derivedByRuleId)
	const lanes = fireLanes(incidents, timelineRange)
	const held = Arr.filter(sorted, (i) => i.holdReason !== null).length
	const acknowledged = Arr.filter(sorted, (i) => i.holdReason === null && isAcknowledged(i)).length
	const firing = sorted.length - held - acknowledged
	const enabledRuleIds = Arr.map(
		Arr.filter(rules, (r) => r.enabled),
		(r) => r.id,
	)
	const disabled = rules.length - enabledRuleIds.length
	const isQuiet = sorted.length === 0

	const summary = Arr.join(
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
	const tone = incident.severity === "critical" ? "text-severity-error" : "text-severity-warn"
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
				RowLink(h, { href: incidentHref(incident.id), className: "min-w-0 truncate font-medium" })
					.attr("title", incidentTitle(incident))
					.children(isHeld ? `${incident.ruleName}: waiting on data` : incidentTitle(incident)),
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
				: h.span.class(tone).children(incidentValues(incident).now),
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

const fireStrip = <M>(
	h: Html.H<M>,
	lanes: ReadonlyArray<FireLane>,
	incidents: ReadonlyArray<AlertIncidentDocument>,
	range: Range,
	enabledRuleIds: ReadonlyArray<string>,
) => {
	const inWindow = Arr.filter(incidents, (i) => toEpochMs(i.firstTriggeredAt) >= range.min)
	const resolved = Arr.filter(inWindow, (i) => i.resolvedAt !== null)
	const mttr =
		resolved.length === 0
			? "n/a"
			: formatResolutionDuration(
					Arr.reduce(
						resolved,
						0,
						(sum, i) =>
							sum +
							(toEpochMs(i.resolvedAt ?? i.firstTriggeredAt) - toEpochMs(i.firstTriggeredAt)),
					) / resolved.length,
				)
	const shown = lanes.slice(0, MAX_LANES)
	const fired = new Set(Arr.map(lanes, (lane) => lane.ruleId))
	const quiet = Arr.filter(enabledRuleIds, (id) => !fired.has(id)).length
	const hiddenFired = lanes.length - shown.length
	const footer = Arr.join(
		Arr.filter(
			[
				hiddenFired > 0 ? `+ ${hiddenFired} more fired` : null,
				quiet > 0 ? countLabel(quiet, "quiet rule") : null,
			],
			(part) => part !== null,
		),
		" · ",
	)
	const span = range.max - range.min

	return h.section
		.class("space-y-3")
		.children(
			HStack(h, { gap: "4", align: "baseline", justify: "between" }).children(
				Eyebrow(h, { as: "h3" }, ["Last 24 hours"]),
				Typography(h, { size: "xs", tone: "muted", mono: true }).children(
					`${countLabel(inWindow.length, "incident")} · MTTR ${mttr} · ${countLabel(lanes.length, "rule")} fired`,
				),
			),
			shown.length === 0
				? EmptyMessage(h, { className: "border-t" }).children("No rule fired in the last 24 hours")
				: DividedList(h, { as: "ul", bordered: false, className: "border-y" }).children(
						Arr.map(shown, (lane) => fireLaneRow(h, lane)),
					),
			h.div
				.class(
					"grid grid-cols-[minmax(0,180px)_minmax(0,1fr)] gap-4 font-mono text-2xs text-muted-foreground",
				)
				.children(
					h.span(footer),
					HStack(h, { align: "stretch", justify: "between" }).children(
						h.span(String(Math.round(span / HOUR_MS)), "h ago"),
						h.span(String(Math.round(span / HOUR_MS / 2)), "h ago"),
						h.span("Now"),
					),
				),
		)
}

const fireLaneRow = <M>(h: Html.H<M>, lane: FireLane) =>
	h.li
		.class("grid grid-cols-[minmax(0,180px)_minmax(0,1fr)] items-center gap-4 py-2")
		.key(lane.ruleId)
		.children(
			TextLink(h, {
				href: ruleHref(lane.ruleId),
				tone: "inherit",
				size: "sm",
				className: "block truncate",
			})
				.attr("title", lane.ruleName)
				.children(lane.ruleName),
			h.div.class("relative h-2.5 rounded-xs bg-surface-strong").children(
				Arr.map(lane.bars, (bar) =>
					h.span
						.class(
							cn(
								"absolute inset-y-0 rounded-xs",
								bar.held
									? "bg-foreground-subtle"
									: bar.severity === "critical"
										? "bg-severity-error"
										: "bg-severity-warn",
								!bar.open && "opacity-70",
							),
						)
						.key(bar.id)
						.attr(
							"style",
							styleText({
								left: `${bar.start * 100}%`,
								width: `${(bar.end - bar.start) * 100}%`,
							}),
						),
				),
			),
		)

const BLIND_SPOT_META = new Map<BlindSpotKind, { label: string; action: string; className: string }>([
	["error", { label: "Error", action: "Fix", className: "text-severity-error" }],
	["stale", { label: "Stale", action: "Check", className: "text-severity-warn" }],
	["few-samples", { label: "Few samples", action: "Tune", className: "text-severity-warn" }],
	["no-data", { label: "No data", action: "Tune", className: "text-severity-warn" }],
	["slowed", { label: "Slowed down", action: "Fix query", className: "text-severity-warn" }],
	["unrouted", { label: "Unrouted", action: "Route", className: "text-severity-warn" }],
	["delivery", { label: "Delivery", action: "Check", className: "text-severity-warn" }],
])

const blindSpotsList = <M>(h: Html.H<M>, spots: ReadonlyArray<BlindSpot>) =>
	h.section
		.class("space-y-3")
		.children(
			HStack(h, { gap: "4", align: "baseline", justify: "between" }).children(
				Eyebrow(h, { as: "h3", className: "shrink-0 whitespace-nowrap" }, ["Blind spots"]),
				h.span
					.class("min-w-0 truncate font-prose text-xs text-muted-foreground")
					.children("Rules that can't fire, notify or keep up"),
			),
			spots.length === 0
				? h.p
						.class("border-t py-4 text-sm text-muted-foreground")
						.children("Every enabled rule is evaluating and routed somewhere.")
				: DividedList(h, { as: "ul", bordered: false, className: "border-t" }).children(
						Arr.map(spots, (spot) => blindSpotRow(h, spot)),
					),
		)

const blindSpotRow = <M>(h: Html.H<M>, spot: BlindSpot) => {
	const meta = BLIND_SPOT_META.get(spot.kind) ?? { label: spot.kind, action: "Check", className: "" }
	return h.li
		.class(
			"group relative grid grid-cols-[88px_minmax(0,1fr)_auto] items-center gap-4 py-2.5 hover:bg-surface-sunken active:bg-surface-sunken",
		)
		.key(spot.rule.id)
		.children(
			h.span
				.class(cn(typographyClass({ size: "xs", mono: true }), meta.className))
				.children(meta.label),
			h.div.class("min-w-0").children(
				Typography(h, { size: "sm", truncate: true, as: "p" }).children(spot.rule.name),
				Typography(h, {
					size: "xs",
					tone: "muted",
					truncate: true,
					as: "p",
					className: "font-prose",
				})
					.attr("title", spot.detail)
					.children(spot.detail),
			),
			RowLink(h, {
				href: ruleHref(spot.rule.id),
				className:
					"inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-foreground group-hover:bg-surface-sunken group-active:bg-surface-sunken",
			}).children(
				meta.action,
				Icon(h, "ArrowRightIcon", { className: "size-3 text-muted-foreground" }),
			),
		)
}

const ruleValue = (rule: AlertRuleDocument, value: number): string => {
	const draft = rule.queryBuilderDraft
	return formatSignalValue(
		displaySignalType({
			signalType: rule.signalType,
			...(draft != null && {
				queryBuilderDraft: {
					dataSource: draft.dataSource ?? "",
					aggregation: draft.aggregation ?? "",
				},
			}),
		}),
		value,
	)
}

const headroomList = <M>(h: Html.H<M>, rows: ReadonlyArray<RuleHeadroom>, now: number) => {
	const shown = rows.slice(0, MAX_HEADROOM_ROWS)
	const hidden = rows.length - shown.length
	return h.section
		.class("space-y-3")
		.children(
			HStack(h, { gap: "4", align: "baseline", justify: "between" }).children(
				Eyebrow(h, { as: "h3" }, ["Headroom"]),
				Typography(h, { size: "xs", tone: "muted", mono: true }).children(
					"latest check against each threshold",
				),
			),
			shown.length === 0
				? EmptyMessage(h, { className: "border-t" }).children(
						"No rule has reported a value yet. The first checks land within a minute.",
					)
				: DividedList(h, { as: "ul", bordered: false, className: "border-y" }).children(
						Arr.map(shown, (row) => headroomRow(h, row, now)),
					),
			hidden > 0
				? [
						Typography(h, { size: "2xs", tone: "muted", mono: true, as: "p" }).children(
							"+ ",
							countLabel(hidden, "more rule"),
						),
					]
				: [],
		)
}

const headroomRow = <M>(h: Html.H<M>, row: RuleHeadroom, now: number) => {
	const { rule, closeness } = row
	const tone = headroomTone(row)
	const valueTone = HEADROOM_TEXT[tone]
	const isFloor = rule.comparator === "lt" || rule.comparator === "lte"
	return h.li
		.class(cn(HEADROOM_GRID, "relative py-2.5 hover:bg-surface-sunken active:bg-surface-sunken"))
		.key(rule.id)
		.children(
			h.div.class("min-w-0").children(
				RowLink(h, { href: ruleHref(rule.id), className: "block truncate text-sm" })
					.attr("title", rule.name)
					.children(rule.name),
				row.groupLabel !== null
					? [
							Typography(h, {
								size: "2xs",
								tone: "muted",
								mono: true,
								truncate: true,
								as: "p",
							}).children(row.groupLabel),
						]
					: [],
			),
			h.div
				.class("relative hidden h-1.5 rounded-full bg-surface-strong sm:block")
				.attr("aria-hidden", "true")
				.children(
					closeness !== null
						? [
								h.span
									.class(barFillClass(HEADROOM_FILL[tone]))
									.attr(
										"style",
										styleText({ width: `${Math.max(closeness * 100, 1.5)}%` }),
									),
							]
						: [],
					h.span
						.class("absolute -inset-y-0.5 right-0 w-px bg-foreground/70")
						.attr("aria-hidden", "true"),
				),
			h.span
				.class("truncate text-right text-xs tabular-nums")
				.children(
					h.span.class(valueTone).children(ruleValue(rule, row.value)),
					Typography(h, { tone: "muted" }).children(
						isFloor ? " / min " : " / ",
						ruleValue(rule, rule.threshold),
					),
				),
			h.span
				.class("text-right font-mono text-2xs text-muted-foreground")
				.children(row.checkedAt === null ? "" : formatRelativeShortFrom(row.checkedAt, now)),
		)
}
