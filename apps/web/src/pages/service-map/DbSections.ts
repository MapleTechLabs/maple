// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { HyperdriveNodeInfo } from "@maple/views/service-map/graph/service-map-hyperdrive"
import type { PlanetScaleNodeMetrics } from "@maple/views/service-map/graph/service-map-utils"
import {
	countLabel,
	EMPTY_VALUE,
	formatLatency,
	formatNumber,
	formatPercent,
	formatRate,
	pluralize,
} from "@maple/ui/lib/format"
import { latencyToneClass } from "@maple/ui/lib/latency-tone"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Option, Array as Arr, String as Str } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { lagClass, utilizationClass } from "../infra-integrations/model/planetscale/metrics"
import { formatLag, formatStoragePercent } from "@maple/views/charts/planetscale-metric-series"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { AppRoute, hrefOf } from "../../route"
import { PageDocsLink } from "../../kit/SignalEmptyState"
import type { BranchStats, DbSummary } from "./data"
import { MetricTile, MetricValue, sampled, TagBadge } from "@maple/views/kit/service-map/PanelParts"
import { type DbChartsInputs, QueryActivityCharts } from "./DbCharts"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Separator } from "@maple/views/kit/Display"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Grid } from "@maple/views/kit/Grid"
import { Icon } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { SkeletonBlock } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { TruncatedId } from "@maple/views/kit/TruncatedId"
import { Typography } from "@maple/views/kit/Typography"
import { ErrorRateValue } from "@maple/views/kit/Values"

// The database panel's sections (Effect UI), as `page/service-map/view-db-sections`: Hyperdrive configs,
// PlanetScale health and branches, query activity and the top query shapes.

/** A failed read as the panels show it: a small critical Alert with `displayError`'s copy. */
export const FailureAlert = <M, A>(
	h: Html.H<M>,
	data: AsyncData.AsyncData<A, LoadFailure>,
): Option.Option<View.Content<M>> =>
	Option.map(AsyncData.getError(data), (failure) =>
		Alert(h, { variant: "crit", size: "sm" }).children(
			AlertTitle(h, "text-severity-error").children(failure.title),
			AlertDescription(h).children(failure.message),
		),
	)

const sectionHeading = <M>(
	h: Html.H<M>,
	mark: View.Content<M>,
	title: string,
	trailing: ReadonlyArray<View.Content<M> | string>,
) =>
	HStack(h, { gap: "1.5" }).children(
		mark,
		Eyebrow(h, { as: "h4" }, [title]),
		h.span.class("ml-auto text-3xs text-muted-foreground").children(trailing),
	)

const hyperdriveOrigin = <M>(h: Html.H<M>, config: HyperdriveNodeInfo) => {
	if (config.matched !== undefined)
		return TextLink(h, {
			href: hrefOf(AppRoute.InfraPlanetscaleDatabase({ dbName: config.matched.name, search: {} })),
			tone: "foreground",
			className: "flex min-w-0 gap-1.5",
		}).children(
			Icon(h, "PlanetScaleIcon", { size: 12, className: "shrink-0 text-muted-foreground" }),
			Typography(h, { mono: true, truncate: true }).children(config.matched.name),
			Typography(h, { size: "3xs", tone: "muted", className: "shrink-0" }).children(
				config.matched.kind === "postgresql" ? "Postgres" : "MySQL",
				" on PlanetScale",
			),
		)
	if (config.isPlanetScaleHost)
		return HStack(h, {
			gap: "1.5",
			align: "center",
			shrink: true,
			as: "span",
			className: "text-muted-foreground",
		}).children(
			Icon(h, "PlanetScaleIcon", { size: 12, className: "shrink-0" }),
			Typography(h, { mono: true, truncate: true }).children(config.originDatabase),
			Typography(h, { size: "3xs", className: "shrink-0" }).children("PlanetScale (not in inventory)"),
		)
	return HStack(h, {
		gap: "1.5",
		align: "center",
		shrink: true,
		as: "span",
		className: "text-muted-foreground",
	}).children(
		Typography(h, { mono: true, truncate: true }).children(config.originDatabase),
		config.originHost
			? Typography(h, { size: "3xs", tone: "subtle", truncate: true }).children(config.originHost)
			: Typography(h, { size: "3xs", tone: "subtle", className: "shrink-0" }).children(
					"private origin",
				),
	)
}

/** The org's Hyperdrive configs with the origin each one fronts. */
export const HyperdriveSection = <M>(h: Html.H<M>, configs: ReadonlyArray<HyperdriveNodeInfo>) =>
	h.div.class("space-y-3").children(
		Separator(h, "horizontal", undefined),
		sectionHeading(
			h,
			Icon(h, "CloudflareIcon", { size: 12, className: "shrink-0 text-muted-foreground" }),
			"Hyperdrive configs",
			[countLabel(configs.length, "config")],
		),
		h.div.class("space-y-1.5").children(
			Arr.map(configs, (config) =>
				Panel(h, { text: "xs", className: "px-2.5 py-2" }).children(
					HStack(h, { gap: "2", justify: "between" }).children(
						HStack(h, { gap: "1.5", shrink: true }).children(
							Typography(h, { tone: "foreground", weight: "medium", truncate: true }).children(
								config.name,
							),
							TagBadge(h, [config.originScheme]),
						),
						TruncatedId(h, {
							value: config.id,
							length: 8,
							className: "shrink-0 text-3xs text-foreground-subtle",
						}),
					),
					HStack(h, { gap: "1.5", align: "center", className: "mt-1.5 text-2xs" }).children(
						Icon(h, "ArrowRightIcon", {
							size: 12,
							className: "shrink-0 text-foreground-subtle",
						}),
						hyperdriveOrigin(h, config),
					),
				),
			),
		),
	)

const planetscaleStats = <M>(h: Html.H<M>, stats: NonNullable<PlanetScaleNodeMetrics["stats"]>) =>
	Grid(h, { cols: 2, gapX: "6", gapY: "4" }).children(
		MetricTile(h, "Connections", MetricValue(h, undefined, [formatRate(stats.connectionsAvg)]), [
			"peak ",
			formatRate(stats.connectionsMax),
		]),
		MetricTile(
			h,
			"CPU (max)",
			MetricValue(h, cn(utilizationClass(stats.cpuMaxPercent)), [
				formatPercent(Num.divideUnsafe(stats.cpuMaxPercent, 100)),
			]),
		),
		MetricTile(
			h,
			"Memory (max)",
			MetricValue(h, cn(utilizationClass(stats.memMaxPercent)), [
				formatPercent(Num.divideUnsafe(stats.memMaxPercent, 100)),
			]),
		),
		MetricTile(
			h,
			"Storage (max)",
			MetricValue(
				h,
				cn(stats.storageUsedPercent !== null && utilizationClass(stats.storageUsedPercent)),
				[
					stats.storageUsedPercent === null
						? EMPTY_VALUE
						: formatStoragePercent(stats.storageUsedPercent),
				],
			),
		),
		MetricTile(
			h,
			"Replica lag (max)",
			MetricValue(h, cn(lagClass(stats.replicaLagMaxSeconds)), [formatLag(stats.replicaLagMaxSeconds)]),
		),
	)

const branchRows = <M>(
	h: Html.H<M>,
	branchStatsData: AsyncData.AsyncData<BranchStats, LoadFailure>,
	planetscale: PlanetScaleNodeMetrics,
): ReadonlyArray<View.Content<M>> => {
	if (AsyncData.isFailure(branchStatsData)) return []
	const branchStats = Option.match(AsyncData.getData(branchStatsData), {
		onNone: () => [],
		onSome: (stats) => stats.branches,
	})
	const infoByName = new Map(Arr.map(planetscale.branches, (branch) => [branch.name, branch]))
	const statNames = new Set(Arr.map(branchStats, (row) => row.branch))
	const idle = Arr.filter(planetscale.branches, (branch) => !statNames.has(branch.name))
	if (branchStats.length === 0 && idle.length === 0) return []
	return [
		h.div.class("space-y-1.5").children(
			Arr.map(branchStats, (row) =>
				Panel(h, {
					text: "xs",
					className: "flex-row items-center justify-between gap-2 px-2.5 py-2",
				}).children(
					HStack(h, { gap: "1.5", shrink: true }).children(
						Typography(h, {
							size: "2xs",
							tone: "foreground",
							mono: true,
							truncate: true,
						}).children(row.branch),
						infoByName.get(row.branch)?.production === true ? [TagBadge(h, ["prod"])] : [],
					),
					HStack(h, {
						gap: "3",
						align: "center",
						className: "shrink-0 text-3xs tabular-nums text-muted-foreground",
					}).children(
						h.span(formatRate(row.connectionsAvg), " conns"),
						h.span
							.class(cn(utilizationClass(row.cpuMaxPercent)))
							.children(formatPercent(Num.divideUnsafe(row.cpuMaxPercent, 100)), " cpu"),
						h.span
							.class(cn(lagClass(row.replicaLagMaxSeconds)))
							.children(formatLag(row.replicaLagMaxSeconds), " lag"),
					),
				),
			),
			Arr.map(idle, (branch) =>
				Panel(h, {
					edge: "subtle",
					text: "xs",
					className: "flex-row items-center justify-between gap-2 px-2.5 py-2 opacity-70",
				}).children(
					HStack(h, { gap: "1.5", shrink: true }).children(
						Typography(h, { size: "2xs", tone: "muted", mono: true, truncate: true }).children(
							branch.name,
						),
						branch.production ? [TagBadge(h, ["prod"])] : [],
					),
					Typography(h, { size: "3xs", tone: "muted", className: "shrink-0" }).children(
						branch.ready ? "no metrics" : "not ready",
					),
				),
			),
		),
	]
}

/**
 * Scraped health and the per-branch breakdown.
 * TODO(planetscale-insights): the Insights top queries (`topQueries` on the PlanetScale database page) are not ported; their heading shows alone.
 */
export const PlanetscaleSection = <M>(
	h: Html.H<M>,
	branchStatsData: AsyncData.AsyncData<BranchStats, LoadFailure>,
	planetscale: PlanetScaleNodeMetrics,
) =>
	h.div
		.class("space-y-3")
		.children(
			Separator(h, "horizontal", undefined),
			sectionHeading(
				h,
				Icon(h, "PlanetScaleIcon", { size: 12, className: "shrink-0 text-muted-foreground" }),
				"PlanetScale",
				[
					planetscale.kind === "postgresql" ? "Postgres" : "MySQL",
					" · ",
					String(planetscale.branchCount),
					" ",
					pluralize(planetscale.branchCount, "branch", "branches"),
				],
			),
			planetscale.stats === undefined
				? Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
						"No PlanetScale metrics in this window yet; the scraper delivers them within a minute of connecting.",
					)
				: planetscaleStats(h, planetscale.stats),
			Option.toArray(FailureAlert(h, branchStatsData)),
			branchRows(h, branchStatsData, planetscale),
			h.div
				.class("space-y-2")
				.children(Eyebrow(h, { as: "h5" }, ["Top queries (PlanetScale Insights)"])),
		)

type SummaryResponse = DbSummary

/** A skeleton while the first answer loads, the empty note, or the two plots. */
export const QueryActivity = <M>(
	h: Html.H<M>,
	charts: DbChartsInputs<M>,
	response: SummaryResponse | null,
	isWaiting: boolean,
) => {
	if (response === null && isWaiting) return SkeletonBlock(h, { height: "44" })
	if (response === null || response.timeseries.length === 0)
		return EmptyMessage(h, {
			dashed: true,
			edge: "subtle",
			fill: "faint",
			size: "xs",
			className: "flex h-44 flex-col items-center justify-center gap-1.5",
		}).children(
			"No database query spans in this window",
			h.span("Database nodes need spans with db.system."),
			PageDocsLink(h, "otelConventions"),
		)
	return QueryActivityCharts(h, charts, response)
}

/** Whitespace collapsed, long statements cut in the middle. */
const formatQueryLabel = (value: string): string => {
	const collapsed = Str.trim(Str.replace(/\s+/g, " ")(value))
	if (collapsed.length <= 96) return collapsed || "unknown query"
	return `${Str.slice(0, 78)(collapsed)}…${Str.slice(-16)(collapsed)}`
}

export const TopQueries = <M>(
	h: Html.H<M>,
	response: SummaryResponse | null,
): ReadonlyArray<View.Content<M>> =>
	response === null || response.topQueries.length === 0
		? []
		: [
				h.div.class("space-y-3").children(
					Separator(h, "horizontal", undefined),
					Eyebrow(h, { as: "h4" }, ["Top query shapes"]),
					h.div.class("space-y-1.5").children(
						Arr.map(response.topQueries, (query) =>
							Panel(h, { className: "px-2.5 py-2" }).children(
								HStack(h, { gap: "2", align: "start", justify: "between" }).children(
									h.p
										.class(
											"min-w-0 flex-1 truncate font-mono text-2xs font-medium text-foreground",
										)
										.children(formatQueryLabel(query.queryLabel)),
									ErrorRateValue(h, {
										rate: query.errorRate,
										className: "shrink-0 text-3xs",
									}),
								),
								HStack(h, {
									align: "center",
									wrap: true,
									className: "mt-1.5 gap-x-3 gap-y-1 text-3xs text-muted-foreground",
								}).children(
									Typography(h, { numeric: true }).children(
										sampled(
											query.estimatedQueryCount > Num.increment(query.queryCount),
											formatNumber(query.estimatedQueryCount),
										),
										" ",
										"calls",
									),
									Typography(h, { numeric: true }).children(
										"p50",
										" ",
										h.span
											.class(latencyToneClass(query.p50DurationMs, "p50"))
											.children(formatLatency(query.p50DurationMs)),
									),
									Typography(h, { numeric: true }).children(
										"p95",
										" ",
										h.span
											.class(latencyToneClass(query.p95DurationMs, "p95"))
											.children(formatLatency(query.p95DurationMs)),
									),
									Typography(h, { truncate: true }).children(
										query.serviceCount > 1
											? `${query.serviceCount} services`
											: query.sampleService,
									),
								),
							),
						),
					),
				),
			]
