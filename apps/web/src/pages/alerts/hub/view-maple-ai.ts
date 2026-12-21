/** Maple AI Alerts surfaces inside the Alerts hub: the flagship Rules hero engine and the Inbox sentinel bar. */
import type { AlertDestinationDocument, AlertIncidentDocument } from "@maple/domain/http"
import type { V2SmartAlertsSettings, V2SmartAlertsShadow } from "@maple/domain/http/v2"
import type { Html } from "effect/ui/html"
import { countLabel, formatNumber, pluralize } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { incidentTitle } from "@maple/web-data/alerts/overview-derive"
import { LinkButton } from "@maple/views/kit/Button"
import { BorderedBox } from "@maple/views/kit/BorderedBox"
import { Badge } from "@maple/views/kit/Display"
import { DrawDitherField } from "@maple/views/kit/DitherField"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { Meter } from "@maple/views/kit/Meter"
import { DividedList } from "@maple/views/kit/Rule"
import { SelectableRow } from "@maple/views/kit/SelectableRow"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatFigure } from "@maple/views/kit/StatFigure"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Number as Num, Option } from "effect"
import { alertsHref, incidentHref } from "../../../kit/alert-links"
import { AlertSeverityBadge } from "../../../kit/AlertMarks"
import { ProviderLogo } from "../../../kit/ProviderLogo"
import { MutedRelativeTime } from "../../../kit/RelativeTime"
import { smartAlertsHref } from "../model/smart/data"
import { alertCountSummary, STATUS_BADGE, STATUS_LABEL } from "../model/smart/decisions"
import type { HubState, Read } from "./state"

const destinationsFor = (
	ids: ReadonlyArray<string>,
	destinations: ReadonlyArray<AlertDestinationDocument>,
): ReadonlyArray<AlertDestinationDocument> => {
	const byId = new Map<string, AlertDestinationDocument>(Arr.map(destinations, (d) => [d.id, d]))
	return Arr.flatMap(ids, (id) => {
		const dest = byId.get(id)
		return dest === undefined ? [] : [dest]
	})
}

const routingSummary = (
	settingsRead: Read<V2SmartAlertsSettings>,
	destinations: ReadonlyArray<AlertDestinationDocument>,
	isDestinationsLoaded: boolean,
	isDestinationsFailed: boolean,
) => {
	if (settingsRead._tag === "Loading")
		return {
			isLoading: true,
			isUnavailable: false,
			isShadowOnly: false,
			isDisabledOnly: false,
			disabledCount: 0,
			pages: [] as ReadonlyArray<AlertDestinationDocument>,
			warnings: [] as ReadonlyArray<AlertDestinationDocument>,
			text: null,
		}
	if (settingsRead._tag === "Failed")
		return {
			isLoading: false,
			isUnavailable: true,
			isShadowOnly: false,
			isDisabledOnly: false,
			disabledCount: 0,
			pages: [] as ReadonlyArray<AlertDestinationDocument>,
			warnings: [] as ReadonlyArray<AlertDestinationDocument>,
			text: "Routing settings unavailable",
		}
	const settings = settingsRead.value
	const hasConfiguredIds =
		settings.page_destination_ids.length > 0 || settings.warning_destination_ids.length > 0
	if (hasConfiguredIds && isDestinationsFailed)
		return {
			isLoading: false,
			isUnavailable: true,
			isShadowOnly: false,
			isDisabledOnly: false,
			disabledCount: 0,
			pages: [] as ReadonlyArray<AlertDestinationDocument>,
			warnings: [] as ReadonlyArray<AlertDestinationDocument>,
			text: "Destinations unavailable",
		}
	if (hasConfiguredIds && !isDestinationsLoaded)
		return {
			isLoading: true,
			isUnavailable: false,
			isShadowOnly: false,
			isDisabledOnly: false,
			disabledCount: 0,
			pages: [] as ReadonlyArray<AlertDestinationDocument>,
			warnings: [] as ReadonlyArray<AlertDestinationDocument>,
			text: null,
		}
	const allPages = destinationsFor(settings.page_destination_ids, destinations)
	const allWarnings = destinationsFor(settings.warning_destination_ids, destinations)
	const pages = Arr.filter(allPages, (d) => d.enabled)
	const warnings = Arr.filter(allWarnings, (d) => d.enabled)
	const disabledCount = Arr.dedupe(
		Arr.map(
			Arr.filter([...allPages, ...allWarnings], (d) => !d.enabled),
			(d) => d.id,
		),
	).length
	if (allPages.length === 0 && allWarnings.length === 0)
		return {
			isLoading: false,
			isUnavailable: false,
			isShadowOnly: true,
			isDisabledOnly: false,
			disabledCount: 0,
			pages,
			warnings,
			text: "Recording only — add a destination to start alerting",
		}
	if (pages.length === 0 && warnings.length === 0)
		return {
			isLoading: false,
			isUnavailable: false,
			isShadowOnly: false,
			isDisabledOnly: true,
			disabledCount,
			pages,
			warnings,
			text: `${countLabel(disabledCount, "destination")} disabled — alerts paused`,
		}
	return {
		isLoading: false,
		isUnavailable: false,
		isShadowOnly: false,
		isDisabledOnly: false,
		disabledCount,
		pages,
		warnings,
		text: null,
	}
}

const openAiIncidents = (s: HubState): ReadonlyArray<AlertIncidentDocument> =>
	Option.match(s.overview, {
		onNone: () => [],
		onSome: (data) => Arr.filter(data.openIncidents, (i) => i.signalType === "smart_alert"),
	})

const statusOf = (read: Read<V2SmartAlertsShadow>): V2SmartAlertsShadow | null =>
	read._tag === "Loaded" ? read.value : null

const WarmupMeter = <M>(h: Html.H<M>, shadow: V2SmartAlertsShadow) => {
	const text = `${formatNumber(shadow.warmup_minutes)}/${formatNumber(shadow.warmup_required_minutes)}m`
	return HStack(h, { gap: "2", align: "center" }).children(
		Meter(h, {
			value: shadow.warmup_minutes,
			max: shadow.warmup_required_minutes,
			label: "Calibration",
			valueText: text,
			tone: "neutral",
			track: "muted",
			className: "w-20",
		}),
		Typography(h, { size: "xs", tone: "muted", numeric: true }).children(text),
	)
}

const DestinationPills = <M>(h: Html.H<M>, label: string, items: ReadonlyArray<AlertDestinationDocument>) =>
	HStack(h, { gap: "2", align: "center", className: "min-w-0" }).children(
		Typography(h, { size: "xs", tone: "muted", className: "w-14 shrink-0" }).children(label),
		HStack(h, { gap: "1.5", align: "center", wrap: true, className: "min-w-0 flex-1" }).children(
			Arr.map(Arr.take(items, 2), (dest) =>
				HStack(h, {
					gap: "1.5",
					align: "center",
					className:
						"max-w-full rounded-md border border-border-subtle bg-surface-sunken px-2 py-0.5",
				})
					.key(dest.id)
					.children(
						ProviderLogo(h, {
							type: dest.type,
							size: 14,
							isBare: true,
							isLogoBroken: false,
							className: "flex shrink-0",
							chatConnector: dest.chatConnector ?? undefined,
						}),
						Typography(h, { size: "xs", weight: "medium", truncate: true }).children(dest.name),
					),
			),
			items.length > 2 &&
				Typography(h, { size: "xs", tone: "muted" }).children(`+${Num.subtract(items.length, 2)}`),
		),
	)

const ActiveAiIncidentRow = <M>(h: Html.H<M>, incident: AlertIncidentDocument, s: HubState) =>
	SelectableRow(h, {
		isSelected: false,
		href: incidentHref(incident.id),
		className: "group flex items-center justify-between gap-3 px-3.5 py-2.5",
	})
		.key(incident.id)
		.children(
			HStack(h, { gap: "2.5", align: "center", className: "min-w-0 flex-1" }).children(
				AlertSeverityBadge(h, incident.severity),
				Typography(h, { size: "sm", weight: "medium", truncate: true }).children(
					incidentTitle(incident),
				),
			),
			HStack(h, { gap: "2.5", align: "center", className: "shrink-0" }).children(
				s.nowMs > 0 &&
					MutedRelativeTime(h, {
						value: incident.firstTriggeredAt,
						nowMs: s.nowMs,
						timeZone: s.props.context.timeZone,
					}),
				Typography(h, {
					size: "xs",
					tone: "muted",
					className: "group-hover:text-foreground group-active:text-foreground",
				}).children("Inspect →"),
			),
		)

/**
 * The flagship Maple AI Alerts engine pinned at the top of Rules: Maple's autonomous primary layer
 * above any custom threshold rules the team adds.
 */
export const MapleAiHeroCard = <M>(h: Html.H<M>, s: HubState) => {
	const shadow = statusOf(s.smartAlertsStatus)
	const open = openAiIncidents(s)
	const criticalCount = Arr.filter(open, (i) => i.severity === "critical").length
	const warningCount = Num.subtract(open.length, criticalCount)
	const routing = routingSummary(
		s.smartAlertsSettings,
		s.destinations,
		s.isDestinationsLoaded,
		s.isDestinationsFailed,
	)
	const counts = shadow?.decision_counts ?? null
	const totalEvaluatedDecisions =
		counts === null ? 0 : Num.sum(Num.sum(counts.page, counts.warn), counts.held)
	const suppressedPct =
		counts !== null && totalEvaluatedDecisions > 0
			? Num.round(Num.multiply(Num.divideUnsafe(counts.held, totalEvaluatedDecisions), 100), 0)
			: null

	const isStatusFailed = s.smartAlertsStatus._tag === "Failed"
	const isStatusLoading = s.smartAlertsStatus._tag === "Loading"
	const isWarming = shadow?.status === "warming_up"
	const isWaiting = shadow?.status === "waiting"
	const activeValue =
		open.length > 0
			? String(open.length)
			: isStatusFailed
				? "Unavailable"
				: isStatusLoading
					? "—"
					: isWarming
						? "Calibrating"
						: isWaiting
							? "Waiting"
							: "Quiet"
	const activeValueClass =
		open.length > 0
			? criticalCount > 0
				? "text-severity-error"
				: "text-severity-warn"
			: isStatusFailed || isStatusLoading
				? "text-muted-foreground"
				: isWarming || isWaiting
					? "text-foreground"
					: "text-success"
	const activeCaption =
		open.length === 0
			? isStatusFailed
				? "Couldn't read Maple AI Alerts status"
				: isStatusLoading
					? "Checking Maple AI Alerts status…"
					: isWarming && shadow !== null
						? `Learning normal baselines (${formatNumber(shadow.warmup_minutes)}/${formatNumber(shadow.warmup_required_minutes)}m)`
						: isWaiting
							? "Send service telemetry to start baseline learning"
							: shadow?.status === "stalled"
								? "Scorer stalled — check telemetry"
								: "All services within learned baselines"
			: Arr.join(
					[
						...(criticalCount > 0 ? [`${criticalCount} critical`] : []),
						...(warningCount > 0 ? [`${warningCount} warning`] : []),
					],
					" · ",
				)

	return h.section
		.attrs({ "aria-label": "Maple AI Alerts" })
		.class(
			cn(
				"relative overflow-hidden rounded-xl border bg-card",
				open.length > 0 && criticalCount > 0 ? "border-severity-error-a4" : "border-primary-a4",
			),
		)
		.children(
			// Signature Maple amber hairline along the top edge.
			h.div
				.attrs({ "aria-hidden": "true" })
				.class(
					cn(
						"pointer-events-none absolute inset-x-0 top-0 h-px bg-linear-to-r from-transparent to-transparent",
						open.length > 0 && criticalCount > 0 ? "via-severity-error" : "via-primary",
					),
				),
			// Maple's 8x8 ordered-dither amber wave backdrop behind the flagship card.
			h.canvas
				.attrs({ "aria-hidden": "true", "data-reach": "0.52" })
				.class("pointer-events-none absolute inset-0 size-full opacity-25")
				.onMount(DrawDitherField()),
			// Contrast scrim so numbers and copy stay crisp over the dither field.
			h.div
				.attrs({ "aria-hidden": "true" })
				.class(
					"pointer-events-none absolute inset-0 bg-linear-to-r from-card/65 via-card/90 to-card/95",
				),
			VStack(h, { gap: "4", className: "relative z-10 p-5 sm:p-6" }).children(
				// Header row: flagship identity + live status + primary action.
				HStack(h, { gap: "4", align: "start", justify: "between", wrap: true }).children(
					HStack(h, { gap: "3", align: "start", className: "min-w-0 flex-1" }).children(
						HStack(h, {
							align: "center",
							justify: "center",
							as: "span",
							className:
								"mt-0.5 size-10 shrink-0 rounded-lg border border-primary-a4 bg-primary-a2 text-primary",
						}).children(Icon(h, "MagicShieldIcon", { size: 22 })),
						VStack(h, { gap: "1.5", className: "min-w-0 flex-1" }).children(
							HStack(h, { gap: "2", align: "center", wrap: true }).children(
								Heading(h, { level: 2, variant: "title" }).children("Maple AI Alerts"),
								Badge(h, { variant: "outline", size: "sm" }).children("Built-in · Always on"),
								shadow !== null
									? Badge(h, { variant: STATUS_BADGE[shadow.status], size: "sm" }).children(
											STATUS_LABEL[shadow.status],
										)
									: s.smartAlertsStatus._tag === "Loading"
										? Skeleton(h, { className: "h-5 w-16" })
										: null,
								shadow?.status === "warming_up" && WarmupMeter(h, shadow),
								shadow?.processed_through != null &&
									s.nowMs > 0 &&
									MutedRelativeTime(h, {
										value: shadow.processed_through,
										nowMs: s.nowMs,
										timeZone: s.props.context.timeZone,
										prefix: "scored",
									}),
							),
							Typography(h, {
								size: "sm",
								tone: "muted",
								as: "p",
								className: "max-w-2xl",
							}).children(
								"Auto-detects outages, error spikes, and slowdowns across every service and alerts you when something goes wrong in production — filtering out noise before it wakes you.",
							),
						),
					),
					LinkButton(
						h,
						{
							size: "sm",
							variant: routing.isShadowOnly ? "default" : "outline",
							href: smartAlertsHref(),
						},
						[
							routing.isShadowOnly ? "Enable alerting" : "Configure & decision log",
							Icon(h, "ArrowRightIcon", { size: 13 }),
						],
					),
				),

				// 3-column live telemetry grid.
				h.div
					.class("grid grid-cols-1 gap-4 border-t border-border-subtle/80 pt-4 sm:grid-cols-3")
					.children(
						// Column 1: Active now
						VStack(h, { gap: "1", className: "min-w-0" }).children(
							StatFigure(h, {
								label: "Active right now",
								value: activeValue,
								unit: open.length > 0 ? pluralize(open.length, "incident") : undefined,
								size: "md",
								valueClassName: activeValueClass,
								caption: activeCaption,
							}),
						),
						// Column 2: Noise suppressed (30d)
						VStack(h, {
							gap: "1",
							className: "min-w-0 sm:border-l sm:border-border-subtle/80 sm:pl-4",
						}).children(
							counts !== null && !isWarming && !isWaiting
								? StatFigure(h, {
										label: "Noise filtered · 30d",
										value: formatNumber(counts.held),
										unit: pluralize(counts.held, "spike held", "spikes held"),
										size: "md",
										caption:
											suppressedPct !== null
												? `${suppressedPct}% noise suppressed · ${alertCountSummary(counts)}`
												: alertCountSummary(counts),
									})
								: StatFigure(h, {
										label: "Noise filtered · 30d",
										value: "—",
										size: "md",
										caption:
											isWarming && shadow !== null
												? `Scoring starts after ${formatNumber(shadow.warmup_required_minutes)}m calibration`
												: isStatusFailed
													? "Score status unavailable"
													: "Waiting for first service scores",
									}),
						),
						// Column 3: Routing
						VStack(h, {
							gap: "1.5",
							className: "min-w-0 sm:border-l sm:border-border-subtle/80 sm:pl-4",
						}).children(
							Eyebrow(h, { as: "span" }, ["Alert routing"]),
							routing.isLoading
								? Skeleton(h, { className: "h-10 w-full" })
								: routing.isUnavailable
									? Typography(h, { size: "xs", tone: "muted" }).children(
											"Couldn't load alert routing.",
										)
									: routing.isShadowOnly
										? VStack(h, { gap: "1" }).children(
												Typography(h, {
													size: "sm",
													weight: "medium",
													tone: "warning",
												}).children("Shadow mode"),
												Typography(h, { size: "xs", tone: "muted" }).children(
													"Recording decisions only — connect a destination to receive alerts.",
												),
											)
										: routing.isDisabledOnly
											? VStack(h, { gap: "1" }).children(
													Typography(h, {
														size: "sm",
														weight: "medium",
														tone: "warning",
													}).children("Destinations disabled"),
													Typography(h, { size: "xs", tone: "muted" }).children(
														`${countLabel(routing.disabledCount, "configured destination")} disabled — enable one to receive alerts.`,
													),
												)
											: VStack(h, { gap: "1.5" }).children(
													routing.pages.length > 0 &&
														DestinationPills(h, "Critical", routing.pages),
													routing.warnings.length > 0 &&
														DestinationPills(h, "Warnings", routing.warnings),
													routing.disabledCount > 0 &&
														Typography(h, {
															size: "xs",
															tone: "warning",
														}).children(
															`${countLabel(routing.disabledCount, "destination")} disabled`,
														),
												),
						),
					),

				// Live open AI incidents surfaced right inside the hero module.
				open.length > 0 &&
					VStack(h, { gap: "2" }).children(
						HStack(h, { gap: "2", align: "center", justify: "between" }).children(
							HStack(h, { gap: "1.5", align: "center" }).children(
								StatusDot(h, { tone: criticalCount > 0 ? "crit" : "warn" }),
								Eyebrow(h, { as: "h3" }, [
									`Active Maple AI ${pluralize(open.length, "incident")}`,
								]),
							),
							TextLink(h, {
								href: alertsHref({ signal: "smart_alert" }, "inbox"),
								size: "xs",
								tone: "muted",
								isPrimaryOnHover: true,
							}).children(`View all in Inbox (${open.length}) →`),
						),
						BorderedBox(h, { overflow: "hidden" }).children(
							DividedList(h, { as: "div", bordered: false }).children(
								Arr.map(Arr.take(open, 3), (incident) => ActiveAiIncidentRow(h, incident, s)),
							),
						),
					),
			),
		)
}

const InboxRoute = <M>(
	h: Html.H<M>,
	label: "Critical" | "Warnings" | "Critical & warning alerts",
	destinations: ReadonlyArray<AlertDestinationDocument>,
) => {
	const names = Arr.join(
		Arr.map(destinations, (d) => d.name),
		", ",
	)
	return HStack(h, { gap: "1.5", shrink: true }).children(
		Typography(h, {
			size: "xs",
			tone: "muted",
			className: label === "Critical & warning alerts" ? "shrink-0" : "w-14 shrink-0",
		}).children(label),
		Icon(h, "ArrowRightIcon", { size: 12, className: "shrink-0 text-muted-foreground" }),
		Typography(h, { size: "xs", weight: "medium", truncate: true }).attr("title", names).children(names),
	)
}

const InboxRouting = <M>(h: Html.H<M>, routing: ReturnType<typeof routingSummary>) => {
	if (routing.isLoading) return Skeleton(h, { className: "h-4 w-40 max-w-full" })
	if (routing.text !== null)
		return Typography(h, { size: "xs", tone: routing.isUnavailable ? "muted" : "warning" }).children(
			routing.text,
		)

	const { pages, warnings, disabledCount } = routing
	const shared =
		pages.length === warnings.length &&
		Arr.every(pages, (page) => Arr.some(warnings, (warning) => warning.id === page.id))
	return VStack(h, { gap: "1", shrink: true }).children(
		shared && InboxRoute(h, "Critical & warning alerts", pages),
		!shared && pages.length > 0 && InboxRoute(h, "Critical", pages),
		!shared && warnings.length > 0 && InboxRoute(h, "Warnings", warnings),
		disabledCount > 0 &&
			HStack(h, { gap: "1.5" }).children(
				Icon(h, "BellSlashIcon", { size: 12, className: "text-muted-foreground" }),
				Typography(h, { size: "xs", tone: "muted", numeric: true }).children(
					`${countLabel(disabledCount, "destination")} disabled`,
				),
			),
	)
}

const InboxScoring = <M>(h: Html.H<M>, s: HubState, shadow: V2SmartAlertsShadow | null) =>
	HStack(h, { gap: "3", shrink: true }).children(
		HStack(h, {
			as: "span",
			justify: "center",
			className: "size-9 shrink-0 rounded-lg bg-primary-a2 text-primary",
		}).children(Icon(h, "MagicShieldIcon", { size: 20 })),
		VStack(h, { gap: "0.5", shrink: true }).children(
			HStack(h, { gap: "2", wrap: true }).children(
				Typography(h, { size: "sm", weight: "semibold" }).children("Maple AI Alerts"),
				shadow !== null
					? Badge(h, { variant: STATUS_BADGE[shadow.status], size: "sm" }).children(
							STATUS_LABEL[shadow.status],
						)
					: s.smartAlertsStatus._tag === "Loading"
						? Skeleton(h, { className: "h-4 w-14" })
						: Badge(h, { variant: "muted", size: "sm" }).children("Status unavailable"),
			),
			HStack(h, { gap: "2", wrap: true }).children(
				shadow?.status === "warming_up" && WarmupMeter(h, shadow),
				shadow?.processed_through != null &&
					s.nowMs > 0 &&
					MutedRelativeTime(h, {
						value: shadow.processed_through,
						nowMs: s.nowMs,
						timeZone: s.props.context.timeZone,
						prefix: "Last scored",
					}),
			),
		),
	)

const InboxFiltered = <M>(h: Html.H<M>, held: number) =>
	held > 0 &&
	h.div
		.class(
			"flex shrink-0 flex-wrap items-baseline gap-2 @lg/ai:flex-col @lg/ai:gap-0.5 @lg/ai:border-r @lg/ai:pr-6",
		)
		.children(
			Typography(h, {
				size: "ui",
				weight: "medium",
				numeric: true,
			}).children(`${countLabel(held, "spike")} filtered`),
			Typography(h, {
				size: "xs",
				tone: "muted",
				className: "@max-lg/ai:border-l @max-lg/ai:pl-2",
			}).children("Last 30 days"),
		)

/** The Inbox keeps scoring, noise filtering and delivery separate so a stalled scorer is easy to spot. */
export const MapleAiInboxStrip = <M>(h: Html.H<M>, s: HubState) => {
	const shadow = statusOf(s.smartAlertsStatus)
	const routing = routingSummary(
		s.smartAlertsSettings,
		s.destinations,
		s.isDestinationsLoaded,
		s.isDestinationsFailed,
	)
	const held = shadow?.decision_counts?.held ?? 0

	return BorderedBox(h, { as: "section", card: true, overflow: "hidden", className: "@container/ai" })
		.attrs({ "aria-label": "Maple AI Alerts" })
		.children(
			h.div
				.class(
					"grid grid-cols-1 items-center gap-x-6 gap-y-3 px-4 py-3 @lg/ai:grid-cols-[1fr_auto] @4xl/ai:grid-cols-[auto_1fr_auto]",
				)
				.children(
					InboxScoring(h, s, shadow),
					h.div
						.class(
							"flex min-w-0 flex-col gap-3 border-t pt-3 @lg/ai:col-span-2 @lg/ai:flex-row @lg/ai:items-center @lg/ai:gap-6 @4xl/ai:col-span-1 @4xl/ai:min-h-9 @4xl/ai:border-t-0 @4xl/ai:border-l @4xl/ai:pt-0 @4xl/ai:pl-6",
						)
						.children(InboxFiltered(h, held), InboxRouting(h, routing)),
					LinkButton(
						h,
						{
							href: smartAlertsHref(),
							variant: routing.isShadowOnly ? "default" : "outline",
							size: "sm",
							className: "@lg/ai:col-start-2 @lg/ai:row-start-1 @4xl/ai:col-start-3",
						},
						[
							Typography(h, { size: "ui" }).children(
								routing.isShadowOnly ? "Enable alerting" : "Decision log & settings",
							),
							Icon(h, "ArrowRightIcon", { size: 14 }),
						],
					),
				),
		)
}
