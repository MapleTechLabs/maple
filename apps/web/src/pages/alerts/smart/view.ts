/** The Smart Alerts page's decision parts: the status line, the filter, the table and its empties. */
import type { AlertIncidentDocument } from "@maple/domain/http"
import type { V2SmartAlertsShadow, V2SmartAlertsShadowDecision } from "@maple/domain/http/v2"
import type { SmartAlertsShadowDecisionKind } from "@maple/domain/smart-alerts-shadow"
import type { Html } from "effect/ui/html"
import { EMPTY_VALUE, formatNumber, pluralize } from "@maple/ui/lib/format"
import { incidentTitle } from "@maple/web-data/alerts/overview-derive"
import { CardFrame, CardFrameHeader, CardFramePanel, CardAction } from "@maple/views/kit/Card"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { DrawDitherField } from "@maple/views/kit/DitherField"
import { Heading } from "@maple/views/kit/Heading"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Meter } from "@maple/views/kit/Meter"
import { DividedList } from "@maple/views/kit/Rule"
import { ServiceLabel } from "@maple/views/kit/ServiceLabel"
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatFigure } from "@maple/views/kit/StatFigure"
import { StatusDot } from "@maple/views/kit/StatusDot"
import {
	RowNameLink,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	TruncatedTableCell,
} from "@maple/views/kit/Table"
import { TableSkeleton } from "@maple/views/kit/TableSkeleton"
import { TabsView } from "@maple/views/kit/Tabs"
import { TextLink } from "@maple/views/kit/TextLink"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { ToneGlyph } from "@maple/views/kit/ToneGlyph"
import { tooltipTrigger } from "@maple/views/kit/TooltipTrigger"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Number as Num, Option } from "effect"
import { alertsHref, incidentHref } from "../../../kit/alert-links"
import { AlertSeverityBadge } from "../../../kit/AlertMarks"
import { ListEmpty } from "../../../kit/ListEmpty"
import { ListToolbar } from "../../../kit/ListToolbar"
import { SectionHeading } from "../../../kit/SectionHeading"
import { MutedRelativeTime } from "../../../kit/RelativeTime"
import { AppRoute, hrefOf } from "../../../route"
import {
	DECISION_BADGE,
	DECISION_KIND_LABEL,
	DECISION_KIND_MEANING,
	DECISION_KINDS,
	alertCountSummary,
	decisionKey,
	decisionLabel,
	decisionMeaning,
	evidenceText,
	reasonText,
	STATUS_BADGE,
	STATUS_LABEL,
	totalDecisions,
} from "../model/smart/decisions"
import { SmartAlertsMessage } from "./messages"

type H = Html.H<SmartAlertsMessage>
type Kind = SmartAlertsShadowDecisionKind

/** The page's clock and zone; `nowMs` is 0 until the clock is read. */
export type Clock = Readonly<{ nowMs: number; timeZone: string }>

/** "Scored through 2 minutes ago"; the absolute time until the clock is read. */
const Since = (h: H, prefix: string, value: string, clock: Clock) =>
	clock.nowMs === 0
		? Typography(h, { size: "xs", tone: "muted" }).children(
				Timestamp(h, { value, timeZone: clock.timeZone, prefix }),
			)
		: MutedRelativeTime(h, { value, nowMs: clock.nowMs, timeZone: clock.timeZone, prefix })

/** Calibration so far: the minutes as text beside a plain bar. */
const Warmup = (h: H, shadow: V2SmartAlertsShadow) => {
	const text = `${formatNumber(shadow.warmup_minutes)} of ${formatNumber(shadow.warmup_required_minutes)} minutes`
	return HStack(h, { gap: "2" }).children(
		Meter(h, {
			value: shadow.warmup_minutes,
			max: shadow.warmup_required_minutes,
			label: "Calibration",
			valueText: text,
			tone: "neutral",
			track: "muted",
			className: "w-24",
		}),
		Typography(h, { size: "xs", tone: "muted", numeric: true }).children(text),
	)
}

export type OpenIncidentsStatus =
	| Readonly<{ _tag: "Loading" }>
	| Readonly<{ _tag: "Unavailable" }>
	| Readonly<{ _tag: "Ready"; count: number }>

/** Where the AI engine stands: signature dithered summary bar with live status, active count, alerts and noise held. */
export const StatusLine = (
	h: H,
	shadow: V2SmartAlertsShadow,
	clock: Clock,
	openIncidents: OpenIncidentsStatus = { _tag: "Ready", count: 0 },
) => {
	const counts = shadow.decision_counts
	const realAlerts = Num.sum(counts.page, counts.warn)
	const evaluated = Num.sum(realAlerts, counts.held)
	const suppressedPct =
		evaluated > 0 ? Num.round(Num.multiply(Num.divideUnsafe(counts.held, evaluated), 100), 0) : null
	const activeStat =
		openIncidents._tag === "Ready"
			? openIncidents.count > 0
				? {
						value: String(openIncidents.count),
						unit: pluralize(openIncidents.count, "incident"),
						valueClassName: "text-severity-error",
						caption: "Unified with Alerts Inbox",
					}
				: {
						value: "Quiet",
						unit: undefined,
						valueClassName: "text-success",
						caption: "All services within baseline",
					}
			: {
					value: EMPTY_VALUE,
					unit: undefined,
					valueClassName: "text-muted-foreground",
					caption:
						openIncidents._tag === "Unavailable"
							? "Live incidents unavailable"
							: "Syncing live incidents…",
				}

	return h.div
		.attrs({ role: "group", "aria-label": "Maple AI Alerts status" })
		.class("relative overflow-hidden rounded-xl border border-primary-a4 bg-card")
		.children(
			h.div
				.attrs({ "aria-hidden": "true" })
				.class(
					"pointer-events-none absolute inset-x-0 top-0 h-px bg-linear-to-r from-transparent via-primary to-transparent",
				),
			h.canvas
				.attrs({ "aria-hidden": "true", "data-reach": "0.45" })
				.class("pointer-events-none absolute inset-0 size-full opacity-20")
				.onMount(DrawDitherField()),
			h.div
				.attrs({ "aria-hidden": "true" })
				.class(
					"pointer-events-none absolute inset-0 bg-linear-to-r from-card/65 via-card/90 to-card/95",
				),
			h.div.class("relative z-10 grid grid-cols-2 gap-4 p-4 sm:p-5 lg:grid-cols-4").children(
				VStack(h, { gap: "1.5", className: "min-w-0" }).children(
					Eyebrow(h, { as: "span" }, ["Engine status"]),
					HStack(h, { gap: "2", align: "center", wrap: true }).children(
						ToneGlyph(h, { iconName: "MagicShieldIcon", tone: "live" }),
						Badge(h, { variant: STATUS_BADGE[shadow.status], size: "sm" }).children(
							STATUS_LABEL[shadow.status],
						),
					),
					shadow.status === "warming_up" && Warmup(h, shadow),
					shadow.status === "stalled" &&
						shadow.reported_at !== null &&
						Since(h, "Last report", shadow.reported_at, clock),
					shadow.processed_through !== null &&
						Since(h, "Scored through", shadow.processed_through, clock),
				),
				VStack(h, {
					gap: "1",
					className: "min-w-0 lg:border-l lg:border-border-subtle/80 lg:pl-4",
				}).children(
					StatFigure(h, {
						label: "Active now",
						value: activeStat.value,
						unit: activeStat.unit,
						size: "md",
						valueClassName: activeStat.valueClassName,
						caption: activeStat.caption,
					}),
				),
				VStack(h, {
					gap: "1",
					className: "min-w-0 lg:border-l lg:border-border-subtle/80 lg:pl-4",
				}).children(
					StatFigure(h, {
						label: "Real alerts · 30d",
						value: formatNumber(realAlerts),
						size: "md",
						caption: alertCountSummary(counts),
					}),
				),
				VStack(h, {
					gap: "1",
					className: "min-w-0 lg:border-l lg:border-border-subtle/80 lg:pl-4",
				}).children(
					StatFigure(h, {
						label: "Noise held back · 30d",
						value: formatNumber(counts.held),
						unit: pluralize(counts.held, "spike"),
						size: "md",
						caption:
							suppressedPct !== null
								? `${suppressedPct}% of spikes suppressed`
								: "Suppressed before waking anyone",
					}),
				),
			),
		)
}

/** The status line's place while the status is read. */
export const StatusLineSkeleton = (h: H) => Skeleton(h, { className: "h-24 w-full rounded-xl" })

/** Open Maple AI Alerts incidents, linking straight to their incident detail pages. */
export const OpenIncidentsCard = (h: H, incidents: ReadonlyArray<AlertIncidentDocument>, clock: Clock) =>
	CardFrame(h)
		.attrs({ role: "region", "aria-labelledby": "open-incidents-title" })
		.children(
			CardFrameHeader(h, "grid-rows-1").children(
				Heading(h, {
					id: "open-incidents-title",
					level: 2,
					variant: "subsection",
					className: "flex items-center gap-2",
				}).children(
					StatusDot(h, {
						tone: Arr.some(incidents, (i) => i.severity === "critical") ? "crit" : "warn",
					}),
					"Open incidents",
					Badge(h, { variant: "muted", pill: true, size: "dense" }).children(
						formatNumber(incidents.length),
					),
				),
				CardAction(h, "row-span-1 self-center").children(
					LinkButton(h, { href: alertsHref({}), size: "xs", variant: "outline" }, ["View inbox"]),
				),
			),
			CardFramePanel(h).children(
				DividedList(h, { as: "ul", bordered: false }).children(
					Arr.map(incidents, (incident) =>
						HStack(h, {
							as: "li",
							gap: "3",
							align: "center",
							justify: "between",
							wrap: true,
							className:
								"relative px-4 py-3 max-sm:gap-y-1.5 hover:bg-surface-sunken active:bg-surface-sunken",
						})
							.key(incident.id)
							.children(
								HStack(h, {
									gap: "2",
									align: "center",
									className:
										"min-w-0 flex-1 max-sm:contents max-sm:[&>a]:order-last max-sm:[&>a]:w-full max-sm:[&>a]:whitespace-normal max-sm:[&>a]:wrap-anywhere",
								}).children(
									AlertSeverityBadge(h, incident.severity),
									RowNameLink(h, {
										href: incidentHref(incident.id),
										name: incidentTitle(incident),
									}),
								),
								Since(h, "Opened", incident.firstTriggeredAt, clock),
							),
					),
				),
			),
		)

const ALL = "all"
const FILTER_VALUES: ReadonlyArray<string> = [ALL, ...DECISION_KINDS]
const FILTER_LABELS: ReadonlyArray<string> = [
	"All",
	...Arr.map(DECISION_KINDS, (kind) => DECISION_KIND_LABEL[kind]),
]

/** The kind a filter tab's value names; `null` for All and for anything else. */
export const kindOfFilter = (value: string): Kind | null =>
	Option.getOrNull(Arr.findFirst(DECISION_KINDS, (kind) => kind === value))

const countOf = (counts: V2SmartAlertsShadow["decision_counts"], value: string): number => {
	const kind = kindOfFilter(value)
	return kind === null ? totalDecisions(counts) : counts[kind]
}

/** All, then each decision kind with how many are stored; counts wait for the status. */
export const DecisionFilter = (
	h: H,
	selected: Kind | null,
	counts: V2SmartAlertsShadow["decision_counts"] | null,
) =>
	ListToolbar(h, {
		className: "pb-0",
		leading: TabsView(h, {
			key: "smart-alerts-decision-tabs",
			idBase: 0,
			values: FILTER_VALUES,
			selected: selected ?? ALL,
			labels: FILTER_LABELS,
			ariaLabel: "Filter decisions",
			className: "min-w-0 max-w-full",
			wrapList: (list) => h.div.class("max-w-full overflow-x-auto").children(list),
			size: "sm",
			count: (value) => (counts === null ? undefined : formatNumber(countOf(counts, value))),
			panel: () => undefined,
			onSelect: (value) => SmartAlertsMessage.SelectedDecision({ value }),
		}),
	})

/** One line under the filter: what the picked kind means, or how the kinds divide. */
export const Legend = (h: H, selected: Kind | null) =>
	Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
		selected === null
			? "Critical alerts, updates and warnings go to the destinations above, when any are set. Held, review and diagnostic rows never notify."
			: `${DECISION_KIND_MEANING[selected]}.`,
	)

export const DECISIONS_HEADING_ID = "smart-alerts-decisions-heading"

/** The list's heading: everything Smart Alerts decided, sent or not. */
export const DecisionsHeading = (h: H) =>
	SectionHeading(h, { id: DECISIONS_HEADING_ID, title: "Decisions", hint: "Kept for 30 days" })

const HEADS = ["Time", "Decision", "Service", "Reason"] as const

const DecisionReason = (h: H, decision: V2SmartAlertsShadowDecision) => {
	const signal = decision.decision === "held" ? decision.evidence?.signal : undefined
	const reason = reasonText(signal ? `${signal} · ${decision.reason}` : decision.reason)
	const detail = decision.evidence && evidenceText(decision.evidence)
	return TruncatedTableCell(h, "min-w-64").children(
		Typography(h, { size: "xs", tone: reason ? "muted" : "faint", truncate: true, as: "div" })
			.attr("title", reason)
			.children(reason || EMPTY_VALUE),
		detail
			? Typography(h, { size: "xs", tone: "muted", as: "div" })
					.class("whitespace-normal break-words")
					.children(detail)
			: null,
	)
}

const DecisionRow = (h: H, decision: V2SmartAlertsShadowDecision, timeZone: string) =>
	TableRow(h)
		.key(decisionKey(decision))
		.children(
			TableCell(h).children(
				Typography(h, { size: "xs", tone: "muted" }).children(
					Timestamp(h, { value: decision.minute, timeZone }),
				),
			),
			TableCell(h).children(
				Badge(h, { variant: DECISION_BADGE[decision.decision], size: "sm" })
					.attrs(tooltipTrigger(decisionMeaning(decision)))
					.children(decisionLabel(decision)),
			),
			TableCell(h).children(
				TextLink(h, {
					href: hrefOf(AppRoute.Service({ serviceName: decision.service_name, search: {} })),
					tone: "foreground",
					isPrimaryOnHover: true,
					className: "max-w-56",
				}).children(ServiceLabel(h, { serviceName: decision.service_name, dot: "sm", size: "sm" })),
			),
			DecisionReason(h, decision),
		)

export const DecisionsTable = (
	h: H,
	decisions: ReadonlyArray<V2SmartAlertsShadowDecision>,
	timeZone: string,
) =>
	Table(h, { ariaLabel: "Maple AI Alerts decisions" }).children(
		TableHeader(h).children(TableRow(h).children(Arr.map(HEADS, (head) => TableHead(h, [head])))),
		TableBody(h).children(Arr.map(decisions, (decision) => DecisionRow(h, decision, timeZone))),
	)

/** The table's frame and columns while page one is read; the reason takes the spare width. */
export const DecisionsSkeleton = (h: H) =>
	TableSkeleton(h, {
		columns: [
			{ header: "Time", width: 190, skeleton: "w-32" },
			{ header: "Decision", width: 160, skeleton: "w-20" },
			{ header: "Service", width: 200, skeleton: "w-28" },
			{ header: "Reason", skeleton: "w-80 max-w-full" },
		],
		rows: 8,
	})

/** What "Load more" has to go on: the next cursor, a page in flight, or a later page that failed. */
export type Paging = Readonly<{ cursor: string | null; isLoadingMore: boolean }>

/** "Load more" while there is a next page; a page in flight shows its spinner and takes no click. */
export const LoadMore = (h: H, paging: Paging) => {
	const button = Button(h, { variant: "outline", size: "sm", isLoading: paging.isLoadingMore }, [
		"Load more",
	])
	return HStack(h, { justify: "center", className: "border-t py-3" }).children(
		paging.cursor === null
			? button
			: button.on("click", SmartAlertsMessage.ClickedLoadMore({ cursor: paging.cursor })),
	)
}

/** Why no decision is stored yet, by where the worker stands. */
const EMPTY_REASON = (shadow: V2SmartAlertsShadow): string => {
	switch (shadow.status) {
		case "waiting":
			return "The worker has not reported for this organization yet."
		case "warming_up":
			return `Decisions start after ${formatNumber(shadow.warmup_required_minutes)} minutes of calibration.`
		case "scoring":
			return "A quiet service produces none."
		case "stalled":
			return "None were stored before the worker stopped reporting."
	}
}

/** No rows: nothing of the picked kind, or nothing stored at all. */
export const DecisionsEmpty = (h: H, shadow: V2SmartAlertsShadow, selected: Kind | null) =>
	selected === null
		? ListEmpty(h, {
				icon: "RadarIcon",
				title: "No decisions yet",
				description: [EMPTY_REASON(shadow)],
			})
		: FilteredEmpty(h, {
				noun: "decisions",
				description: `Nothing is stored under "${DECISION_KIND_LABEL[selected]}". Decisions are kept for 30 days.`,
				onClear: SmartAlertsMessage.ClickedClearFilter(),
				clearLabel: "Show all decisions",
				className: "py-12 md:py-16",
			})
