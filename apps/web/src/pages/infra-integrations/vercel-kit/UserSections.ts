// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Vercel project page's dependencies, Speed Insights and Web Analytics sections (Effect UI), as
 * `page/infra-integrations/vercel/sections`.
 */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type {
	VercelInfraDependency,
	VercelSpeedInsightsResponse,
	VercelWebAnalyticsResponse,
	VercelWebAnalyticsTop,
	VercelWebVital,
} from "@maple/domain/http"
import { ERROR_RATE_TEXT, errorRateLevel } from "@maple/ui/lib/error-rate"
import { EMPTY_VALUE, formatErrorRate, formatLatency, formatNumber } from "@maple/ui/lib/format"
import { TONE_TEXT, type Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { RemovableChip } from "@maple/views/kit/RemovableChip"
import { HStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, Option } from "effect"
import { percentOf } from "../model/vercel/integration/vercel-model"
import {
	VITAL_EXPLAINERS,
	type VitalRating,
	vitalRating,
	vitalsByKey,
	WEB_VITALS,
} from "../model/vercel/list-model"
import { LEAD_COLUMN } from "../model/vercel/view-parts"
import { ColumnHead, DataTable, DataTableEmpty } from "../../../kit/DataTable"
import { SectionHeading } from "../../../kit/SectionHeading"
import { StatRail, StatRailItem, StatRailLoading } from "../../../kit/StatRail"
import { PickableRow, type RowPick } from "./Rows"
import { type DrainOff, NUM, ReadSection, type SectionRead, TableLoading, TRACES_OFF } from "./Sections"

type H<M> = Html.H<M>
type Content<M> = View.Content<M> | null

// Dependencies

const DependencyRow = <M>(h: H<M>, dependency: VercelInfraDependency, pick: RowPick<M> | undefined) => {
	const rate = Num.divideUnsafe(percentOf(dependency.errors, dependency.calls) ?? 0, 100)
	return PickableRow(h, { key: dependency.host, pick }, [
		Typography(h, { size: "xs", tone: "foreground", mono: true, truncate: true, className: LEAD_COLUMN })
			.attrs({ title: dependency.host })
			.children(dependency.host),
		h.span.class(cn(NUM, "w-[88px]")).children(formatNumber(dependency.calls)),
		h.span
			.class(cn(NUM, "w-[88px]", ERROR_RATE_TEXT[errorRateLevel(rate)]))
			.children(formatErrorRate(rate)),
		h.span.class(cn(NUM, "hidden w-[80px] md:block")).children(formatLatency(dependency.p50DurationMs)),
		h.span.class(cn(NUM, "w-[80px]")).children(formatLatency(dependency.p95DurationMs)),
	])
}

/** The hosts a project's functions called: calls, failures and latency, beside the service map. */
export const DependenciesSection = <M>(
	h: H<M>,
	options: Readonly<{
		read: SectionRead<ReadonlyArray<VercelInfraDependency>, M>
		tracesEnabled: boolean
		serviceMapHref: string
		/** Rows narrow the charts above to invocations that called their host. */
		select?: Readonly<{ host: string | undefined; onSelect: (host: string) => M }> | undefined
	}>,
) =>
	ReadSection(h, {
		title: "Dependencies",
		hint:
			options.select === undefined
				? "outbound calls from this project's functions"
				: "outbound calls from this project's functions · click a host to chart its callers",
		actions: Typography(h, { size: "xs" }).children(
			TextLink(h, { href: options.serviceMapHref, tone: "muted" }).children("Open in the service map"),
		),
		read: options.read,
		off: options.tracesEnabled ? null : TRACES_OFF,
		failure: "Couldn't load dependencies",
		loading: () => TableLoading(h, "Dependencies"),
		body: (dependencies) => [
			DataTable(
				h,
				{ ariaLabel: "Dependencies" },
				[
					ColumnHead<M>(h, { label: "Host", width: LEAD_COLUMN }),
					ColumnHead<M>(h, { label: "Calls", width: "w-[88px]", align: "right" }),
					ColumnHead<M>(h, { label: "Errors", width: "w-[88px]", align: "right" }),
					ColumnHead<M>(h, {
						label: "p50",
						width: "w-[80px]",
						align: "right",
						hidden: "hidden md:flex",
					}),
					ColumnHead<M>(h, { label: "p95", width: "w-[80px]", align: "right" }),
				],
				dependencies.length === 0
					? [DataTableEmpty(h, ["No outbound calls in this window"])]
					: Arr.map(dependencies, (dependency) => {
							const select = options.select
							return DependencyRow(
								h,
								dependency,
								Option.getOrUndefined(
									Option.map(Option.fromUndefinedOr(select), (select) => ({
										isSelected: select.host === dependency.host,
										onClick: select.onSelect(dependency.host),
									})),
								),
							)
						}),
			),
		],
	})

// Picks

/** Rows that narrow their section to one value (the web analytics breakdowns' behaviour). */
export type SectionPick<D extends string, M> = Readonly<{
	/** The picked dimension and value, or null when nothing is picked. */
	picked: Readonly<{ by: D; value: string }> | null
	/** A row's click, or (with null) the chip's way back to everything. */
	onPick: (by: D, value: string | null) => M
}>

/** The picked value above a section's figures, removable. */
const PickedLine = <D extends string, M>(
	h: H<M>,
	pick: SectionPick<D, M> | undefined,
	labels: Readonly<Record<D, string>>,
): ReadonlyArray<Content<M>> =>
	pick === undefined || pick.picked === null
		? []
		: [
				HStack(h, { gap: "2" }).children(
					Typography(h, { size: "xs", tone: "muted" }).children("Showing"),
					RemovableChip(h, {
						label: `${labels[pick.picked.by]} = ${pick.picked.value === "" ? "(none)" : pick.picked.value}`,
						onRemove: pick.onPick(pick.picked.by, null),
					}),
				),
			]

/** A row's toggle within a section's pick, when the section has one. */
const rowPick = <D extends string, M>(
	pick: SectionPick<D, M> | undefined,
	by: D,
	value: string,
): RowPick<M> | undefined =>
	Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(pick), (pick) => ({
			isSelected: pick.picked !== null && pick.picked.by === by && pick.picked.value === value,
			onClick: pick.onPick(by, value),
		})),
	)

export type VitalsDimension = "route" | "device"
const VITALS_LABELS = { route: "route", device: "device" } as const satisfies Record<VitalsDimension, string>

export type VisitsDimension = "page" | "referrer" | "country"
const VISITS_LABELS = {
	page: "page",
	referrer: "referrer",
	country: "country",
} as const satisfies Record<VisitsDimension, string>

// Speed Insights

const RATING_TONE = { good: "ok", needsImprovement: "warn", poor: "crit" } as const satisfies Record<
	VitalRating,
	Tone
>
const RATING_LABEL = {
	good: "good",
	needsImprovement: "needs improvement",
	poor: "poor",
} as const satisfies Record<VitalRating, string>

const vitalText = (metric: VercelWebVital, p75: number | undefined) =>
	p75 === undefined ? EMPTY_VALUE : metric === "CLS" ? p75.toFixed(2) : formatLatency(p75)

const VitalsTable = <M>(
	h: H<M>,
	title: string,
	keyLabel: string,
	readings: VercelSpeedInsightsResponse["routes"],
	by: VitalsDimension,
	pick: SectionPick<VitalsDimension, M> | undefined,
) => {
	const rows = vitalsByKey(readings)
	return h.section.class("min-w-0 space-y-3").children(
		SectionHeading(h, { title, hint: "p75", count: String(rows.length) }),
		DataTable(
			h,
			{ ariaLabel: title },
			[
				ColumnHead<M>(h, { label: keyLabel, width: "w-0 flex-1 min-w-[160px]" }),
				...Arr.map(WEB_VITALS, (metric) =>
					ColumnHead<M>(h, {
						label: metric,
						width: "w-[64px]",
						align: "right",
						tooltip: VITAL_EXPLAINERS[metric],
					}),
				),
				ColumnHead<M>(h, {
					label: "Samples",
					width: "w-[72px]",
					align: "right",
					hidden: "hidden md:flex",
				}),
			],
			rows.length === 0
				? [DataTableEmpty(h, ["No readings in this window"])]
				: Arr.map(rows, (row) =>
						PickableRow(h, { key: row.key, pick: rowPick(pick, by, row.key) }, [
							Typography(h, {
								size: "xs",
								tone: "foreground",
								mono: true,
								truncate: true,
								className: "w-0 min-w-[160px] flex-1",
							})
								.attrs({ title: row.key })
								.children(row.key === "" ? "(unknown)" : row.key),
							...Arr.map(WEB_VITALS, (metric) => {
								const p75 = row.p75[metric]
								return h.span
									.class(
										cn(
											NUM,
											"w-[64px]",
											Option.getOrUndefined(
												Option.map(
													Option.fromUndefinedOr(p75),
													(p75) => TONE_TEXT[RATING_TONE[vitalRating(metric, p75)]],
												),
											),
										),
									)
									.children(vitalText(metric, p75))
							}),
							h.span
								.class(cn(NUM, "hidden w-[72px] md:block"))
								.children(formatNumber(row.samples)),
						]),
					),
		),
	)
}

const SPEED_INSIGHTS_OFF: DrainOff = {
	lead: "Speed Insights is off.",
	text: "Turn on the Speed Insights drain to see each page's Core Web Vitals from real visits.",
}

const SpeedInsightsBody = <M>(
	h: H<M>,
	data: VercelSpeedInsightsResponse,
	pick: SectionPick<VitalsDimension, M> | undefined,
): ReadonlyArray<Content<M>> => {
	const overall = vitalsByKey(data.metrics)[0]
	const picked = PickedLine(h, pick, VITALS_LABELS)
	if (overall === undefined)
		return [...picked, DataTableEmpty(h, ["No Speed Insights readings in this window"])]
	return [
		...picked,
		StatRail(h, { columns: 5 }).children(
			...Arr.map(WEB_VITALS, (metric) => {
				const p75 = overall.p75[metric]
				const rating = p75 === undefined ? null : vitalRating(metric, p75)
				return StatRailItem(h, {
					eyebrow: metric,
					eyebrowTooltip: VITAL_EXPLAINERS[metric],
					value: vitalText(metric, p75),
					tone: rating === null ? "neutral" : RATING_TONE[rating],
					subline: rating === null ? "no readings" : RATING_LABEL[rating],
				})
			}),
		),
		data.routes.length === 0 && data.devices.length === 0
			? null
			: h.div
					.class("grid grid-cols-1 gap-6 xl:grid-cols-3")
					.children(
						h.div
							.class("xl:col-span-2")
							.children(VitalsTable(h, "By route", "Route", data.routes, "route", pick)),
						VitalsTable(h, "By device", "Device", data.devices, "device", pick),
					),
	]
}

/** p75 of each Web Vital, rated; by route and device when the read is one project's. */
export const SpeedInsightsSection = <M>(
	h: H<M>,
	options: Readonly<{
		read: SectionRead<VercelSpeedInsightsResponse, M>
		enabled: boolean
		/** Route and device rows narrow the vitals and the other table to them. */
		pick?: SectionPick<VitalsDimension, M> | undefined
	}>,
) =>
	ReadSection(h, {
		title: "Speed Insights",
		hint:
			options.pick === undefined
				? "p75 from real visits"
				: "p75 from real visits · click a route or device to narrow to it",
		read: options.read,
		off: options.enabled ? null : SPEED_INSIGHTS_OFF,
		failure: "Couldn't load Speed Insights",
		loading: () => [StatRailLoading(h, 5, 5)],
		body: (data) => SpeedInsightsBody(h, data, options.pick),
	})

// Web Analytics

const WEB_ANALYTICS_OFF: DrainOff = {
	lead: "Web Analytics is off.",
	text: "Turn on the Web Analytics drain to see page views, visitors, referrers and custom events.",
}

type TopTableOptions<M> = Readonly<{
	title: string
	label: string
	countLabel: string
	rows: ReadonlyArray<VercelWebAnalyticsTop>
	/** The dimension a click narrows by; custom events have none. */
	by?: VisitsDimension | undefined
	pick?: SectionPick<VisitsDimension, M> | undefined
}>

const TopTable = <M>(h: H<M>, options: TopTableOptions<M>) =>
	h.section.class("min-w-0 space-y-3").children(
		SectionHeading(h, { title: options.title, count: String(options.rows.length) }),
		DataTable(
			h,
			{ ariaLabel: options.title },
			[
				ColumnHead<M>(h, { label: options.label, width: "w-0 flex-1 min-w-[140px]" }),
				ColumnHead<M>(h, { label: options.countLabel, width: "w-[80px]", align: "right" }),
				ColumnHead<M>(h, { label: "Devices", width: "w-[72px]", align: "right" }),
			],
			options.rows.length === 0
				? [DataTableEmpty(h, ["None in this window"])]
				: Arr.map(options.rows, (row) =>
						PickableRow(
							h,
							{
								key: row.value,
								pick:
									options.by === undefined
										? undefined
										: rowPick(options.pick, options.by, row.value),
							},
							[
								Typography(h, {
									size: "xs",
									tone: "foreground",
									mono: true,
									truncate: true,
									className: "w-0 min-w-[140px] flex-1",
								})
									.attrs({ title: row.value })
									.children(row.value === "" ? "(none)" : row.value),
								h.span.class(cn(NUM, "w-[80px]")).children(formatNumber(row.count)),
								h.span.class(cn(NUM, "w-[72px]")).children(formatNumber(row.devices)),
							],
						),
					),
		),
	)

const WebAnalyticsBody = <M>(
	h: H<M>,
	data: VercelWebAnalyticsResponse,
	options: Readonly<{ compact: boolean; pick?: SectionPick<VisitsDimension, M> | undefined }>,
): ReadonlyArray<Content<M>> => {
	const picked = PickedLine(h, options.pick, VISITS_LABELS)
	if (data.summary.pageViews === 0 && data.summary.customEvents === 0)
		return [...picked, DataTableEmpty(h, ["No page views in this window"])]
	const pages = TopTable(h, {
		title: "Top pages",
		label: "Path",
		countLabel: "Views",
		rows: data.pages,
		by: "page",
		pick: options.pick,
	})
	return [
		...picked,
		StatRail(h, { columns: 3 }).children(
			StatRailItem(h, { eyebrow: "Page views", value: formatNumber(data.summary.pageViews) }),
			StatRailItem(h, {
				eyebrow: "Unique devices",
				value: formatNumber(data.summary.uniqueDevices),
				subline: "device ids rotate daily",
			}),
			StatRailItem(h, { eyebrow: "Custom events", value: formatNumber(data.summary.customEvents) }),
		),
		options.compact
			? pages
			: h.div.class("grid grid-cols-1 gap-6 lg:grid-cols-2").children(
					pages,
					TopTable(h, {
						title: "Referrers",
						label: "Referrer",
						countLabel: "Views",
						rows: data.referrers,
						by: "referrer",
						pick: options.pick,
					}),
					TopTable(h, {
						title: "Countries",
						label: "Country",
						countLabel: "Views",
						rows: data.countries,
						by: "country",
						pick: options.pick,
					}),
					TopTable(h, {
						title: "Custom events",
						label: "Event",
						countLabel: "Count",
						rows: data.events,
					}),
				),
	]
}

/** Page views, devices and custom events; every breakdown, or only top pages (`compact`). */
export const WebAnalyticsSection = <M>(
	h: H<M>,
	options: Readonly<{
		read: SectionRead<VercelWebAnalyticsResponse, M>
		enabled: boolean
		compact: boolean
		/** Page, referrer and country rows narrow the figures and the other tables to them. */
		pick?: SectionPick<VisitsDimension, M> | undefined
	}>,
) =>
	ReadSection(h, {
		title: "Web Analytics",
		hint:
			options.pick === undefined
				? "from Vercel Web Analytics"
				: "from Vercel Web Analytics · click a page, referrer or country to narrow to it",
		read: options.read,
		off: options.enabled ? null : WEB_ANALYTICS_OFF,
		failure: "Couldn't load Web Analytics",
		loading: () => [StatRailLoading(h, 3, 3)],
		body: (data) => WebAnalyticsBody(h, data, options),
	})
