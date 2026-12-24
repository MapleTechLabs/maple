/**
 * Cross-signal and intra-infra navigation helpers for core infra detail pages (Effect UI).
 * Matches the right-rail Explore pattern used on newer cloud infra pages (`gcp-workload/Rail.ts`).
 */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { quoteWhereValue } from "@maple/domain/where-clause"
import type { MetricsQueryDraftSchema } from "@maple/query-model"
import { DetailRailGroup, DetailRailLink, DetailRailMetaRow } from "@maple/views/kit/DetailRail"
import { TextLink } from "@maple/views/kit/TextLink"
import { Icon } from "@maple/views/kit/Icon"
import type { IconName } from "@maple/views/kit/icon.helpers"
import { Typography } from "@maple/views/kit/Typography"
import { applyLogsWhereClause } from "@maple/views/logs/explorer/advanced-filter-sync"
import { Array as Arr } from "effect"
import { encodeChartParam } from "../../alerts/model/shared/chart-param"
import { HeroChip } from "../../../kit/InfraDetailParts"
import type { TimeSearch } from "../../../kit/view-tabs"
import { AppRoute, hrefOf } from "../../../route"
import { logsHref, type SearchInput } from "../../logs/list-search"
import { withClause } from "../../traces/list-edits"

export type RailNavItem = Readonly<{
	label: string
	href: string
	icon: IconName
	hint?: string | undefined
}>

/**
 * Carries explicit time bounds/preset, or materializes the source page's default preset so
 * destination views (Logs, Traces, sibling infra pages) open on the same displayed window.
 */
export const effectiveTimeSearch = (search: TimeSearch, defaultPreset: string): TimeSearch =>
	search.timePreset !== undefined || search.startTime !== undefined || search.endTime !== undefined
		? { startTime: search.startTime, endTime: search.endTime, timePreset: search.timePreset }
		: { startTime: undefined, endTime: undefined, timePreset: defaultPreset }

export type ResourceAttrCondition =
	| readonly [key: string, value: string | undefined]
	| readonly [key: string, value: string | undefined, options: Readonly<{ allowEmpty: true }>]

/** Builds a Maple where-clause over OTel resource attributes (`resource.key = "value"`). */
export const resourceWhereClause = (attributes: ReadonlyArray<ResourceAttrCondition>): string =>
	Arr.join(
		Arr.flatMap(attributes, ([key, value, options]) =>
			value !== undefined && (options?.allowEmpty === true || value !== "")
				? [`resource.${key} = ${quoteWhereValue(value)}`]
				: [],
		),
		" AND ",
	)

/** Deep-link to `/logs` filtered by one or more OTel resource attributes in the active window. */
export const logsHrefForResource = (
	attributes: ReadonlyArray<ResourceAttrCondition>,
	timeSearch: TimeSearch,
): string => {
	const whereClause = resourceWhereClause(attributes)
	const search: SearchInput = timeSearch
	return logsHref(whereClause === "" ? search : applyLogsWhereClause(search, whereClause))
}

/** Deep-link to `/traces` filtered by one or more OTel resource attributes in the active window. */
export const tracesHrefForResource = (
	attributes: ReadonlyArray<ResourceAttrCondition>,
	timeSearch: TimeSearch,
): string => {
	const whereClause = resourceWhereClause(attributes)
	return hrefOf(
		AppRoute.Traces({
			// What runs on the resource seldom starts a trace: list its spans.
			search:
				whereClause === ""
					? { ...timeSearch, rootOnly: false }
					: withClause({ ...timeSearch, rootOnly: false }, whereClause),
		}),
	)
}

/** Deep-link to `/alerts/new` with a rule on one of the resource's gauges, for that resource alone. */
export const createAlertHref = (
	options: Readonly<{
		title: string
		metricName: string
		attributes: ReadonlyArray<ResourceAttrCondition>
	}>,
): string => {
	const query: typeof MetricsQueryDraftSchema.Type = {
		id: "infra-metric",
		name: "A",
		dataSource: "metrics",
		metricName: options.metricName,
		metricType: "gauge",
		aggregation: "avg",
		whereClause: resourceWhereClause(options.attributes),
		groupBy: [],
	}
	const chart = encodeChartParam("infra", {
		id: options.metricName,
		visualization: "chart",
		dataSource: { kind: "query", resultShape: "timeseries", queries: [query] },
		display: { title: options.title },
	})
	return hrefOf(AppRoute.AlertsCreate({ search: chart === undefined ? {} : { chart } }))
}

/** Deep-link to `/metrics/$metricName` filtered by OTel resource attributes in the active window. */
export const metricExplorerHref = (
	options: Readonly<{
		metricName: string
		type?: "gauge" | "sum" | "histogram" | undefined
		attributes: ReadonlyArray<ResourceAttrCondition>
		extraClauses?: ReadonlyArray<string> | undefined
		groupBy?: string | undefined
		timeSearch: TimeSearch
	}>,
): string => {
	const resourceWhere = resourceWhereClause(options.attributes)
	const parts = Arr.filter([resourceWhere, ...(options.extraClauses ?? [])], (part) => part !== "")
	const where = Arr.join(parts, " AND ")
	return hrefOf(
		AppRoute.Metric({
			metricName: options.metricName,
			search: {
				...options.timeSearch,
				type: options.type,
				where: where === "" ? undefined : where,
				groupBy: options.groupBy === "" ? undefined : options.groupBy,
			},
		}),
	)
}

const RailLinkRow = <M>(h: Html.H<M>, item: RailNavItem) =>
	DetailRailLink(h, item.href)
		.key(`${item.label}-${item.href}`)
		.children(
			Icon(h, item.icon, {
				size: 14,
				className: "shrink-0 text-muted-foreground group-hover:text-foreground",
			}),
			Typography(h, { truncate: true, className: "min-w-0 flex-1" }).children(item.label),
			item.hint !== undefined &&
				item.hint !== "" &&
				Typography(h, {
					size: "2xs",
					tone: "muted",
					mono: true,
					truncate: true,
					className: "max-w-28 shrink-0",
				}).children(item.hint),
			Icon(h, "ChevronRightIcon", {
				size: 12,
				className: "shrink-0 text-foreground-faint group-hover:text-foreground",
			}),
		)

/** A right-rail navigation group ("Explore", "Related"), skipped when empty. */
export const RailLinksGroup = <M>(
	h: Html.H<M>,
	title: string,
	items: ReadonlyArray<RailNavItem | null | undefined>,
) => {
	const present = Arr.filter(items, (item): item is RailNavItem => item !== null && item !== undefined)
	if (present.length === 0) return null
	return DetailRailGroup(h, title).children(...Arr.map(present, (item) => RailLinkRow(h, item)))
}

/** A HeroChip wrapped in an anchor so topology chips navigate cleanly. */
export const ClickableHeroChip = <M>(
	h: Html.H<M>,
	content: string | ReadonlyArray<View.Content<M> | string>,
	href: string,
	title?: string,
) =>
	h.a
		.attrs({
			href,
			class: "inline-flex min-w-0 rounded-sm hover:opacity-85 active:opacity-85 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
		})
		.children(HeroChip(h, content, title))

/** A copyable resource attribute row. */
export const CopyableMetaRow = <M>(h: Html.H<M>, label: string, value: string | null | undefined) =>
	DetailRailMetaRow(h, { label, value, copyable: true })

/** A copyable resource attribute row whose value links to the target resource page. */
export const LinkedMetaRow = <M>(
	h: Html.H<M>,
	options: Readonly<{ label: string; value: string | null | undefined; href: string }>,
) =>
	DetailRailMetaRow(h, {
		label: options.label,
		value: options.value,
		copyable: true,
		display:
			options.value !== null && options.value !== undefined && options.value !== ""
				? TextLink(h, {
						href: options.href,
						tone: "inherit",
						isUnderlined: true,
						isPrimaryOnHover: true,
					}).children(options.value)
				: undefined,
	})
