/**
 * `/errors` in Maple Local: error types grouped by fingerprint over a filter rail, each card
 * opening its recent traces. Its Model, messages and reads are in `def.ts`.
 */
import { Command, Component } from "effect/ui"
import type { Html } from "effect/ui/html"
import { getServiceColor } from "@maple/ui/lib/colors"
import { formatErrorRate } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { FilterSection, SingleCheckboxFilter } from "@maple/views/kit/filters/FilterSection"
import { FilterSidebarBody, FilterSidebarHeader } from "@maple/views/kit/filters/FilterSidebar"
import {
	initFilterSections,
	ReadRememberedFilterSections,
	updateFilterSections,
	withRemembered,
} from "@maple/views/kit/filters/FilterSections"
import { Icon } from "@maple/views/kit/Icon"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { WIDEST_RANGE } from "../../lib/time"
import { hasNewDataSince, type NativePageProps, presenceOf, rangeOf } from "../../context"
import { PageShell } from "../../kit/PageShell"
import { EmptyNotice, FilterRailFrame } from "../../kit/Placeholders"
import { LocalSignalEmptyState } from "../../kit/SignalEmptyState"
import { RefreshButton, TimeRangeSelect, Toolbar, ToolbarStat, ToolbarStats } from "../../kit/Toolbar"
import {
	localRequestsLayer,
	onRefreshRequested,
	RefetchedInPlace,
	RememberRange,
	RequestPresence,
} from "../../requests"
import {
	CompleteErrorsReloadSpin,
	errorsArgsOf,
	LocalErrorsDef,
	type LocalErrorsModel,
	LocalErrorsMessage,
	localErrorsDataLayers,
	paramsHash,
	RefreshErrors,
	searchParamsOf,
} from "./def"
import { ErrorTypeCard } from "./ErrorTypeCard"
import { ERROR_TYPES_LIMIT, errorsFiltersOf } from "./fetch"
import { replaceHash as replace } from "../page-helpers"

type Queries = Parameters<Parameters<typeof LocalErrorsDef.view>[0]>[0]["queries"]
type H = Html.H<LocalErrorsMessage>

const Rail = (
	h: H,
	model: LocalErrorsModel,
	props: NativePageProps,
	queries: Queries,
	activeFilterCount: number,
) => {
	const filters = errorsFiltersOf(searchParamsOf(props))
	const facetsResult = queries.facets
	const facets = Option.getOrNull(AsyncResult.value(facetsResult))
	const facetsFailure =
		AsyncResult.isFailure(facetsResult) && Option.isNone(AsyncResult.value(facetsResult))
			? Option.getOrElse(AsyncResult.error(facetsResult), () => toLoadFailure(facetsResult.cause))
			: null
	const toSections = (message: Parameters<typeof LocalErrorsMessage.GotFilterSections>[0]["message"]) =>
		LocalErrorsMessage.GotFilterSections({ message })
	return FilterRailFrame(h, { isWaiting: queries.facets.waiting }).children(
		FilterSidebarHeader(
			h,
			activeFilterCount > 0 ? { onClear: LocalErrorsMessage.ClickedClearFilters() } : {},
		),
		...FilterSidebarBody(h, "errors-filters", [
			SingleCheckboxFilter(h, {
				title: "Root spans only",
				isChecked: filters.rootOnly,
				onToggle: LocalErrorsMessage.ToggledRootOnly(),
			}),
			...(facetsFailure !== null
				? [
						ErrorState(h, {
							failure: facetsFailure,
							title: "Couldn't load filters",
							variant: "inline",
							onRetry: LocalErrorsMessage.ClickedRefresh(),
						}),
					]
				: [
						FilterSection(h, {
							title: "Service",
							options: facets?.services ?? [],
							selected: filters.service ? [filters.service] : [],
							isSearchable: true,
							sections: model.sections,
							toSectionsMessage: toSections,
							onToggle: (name) =>
								LocalErrorsMessage.ToggledFacetOption({ param: "service", name }),
							colorOf: getServiceColor,
						}),
						FilterSection(h, {
							title: "Environment",
							options: facets?.environments ?? [],
							selected: filters.env ? [filters.env] : [],
							isSearchable: true,
							sections: model.sections,
							toSectionsMessage: toSections,
							onToggle: (name) => LocalErrorsMessage.ToggledFacetOption({ param: "env", name }),
						}),
					]),
		]),
	)
}

const Content = (h: H, props: NativePageProps, queries: Queries, activeFilterCount: number) => {
	const byType = queries.byType
	if (AsyncResult.isInitial(byType) || (byType.waiting && Option.isNone(AsyncResult.value(byType))))
		return SkeletonList(h, { rows: 6, gap: "2", className: "p-4", rowClassName: "h-[68px] rounded-md" })
	if (AsyncResult.isFailure(byType) && Option.isNone(AsyncResult.value(byType)))
		return ErrorState(h, {
			failure: Option.getOrElse(AsyncResult.error(byType), () => toLoadFailure(byType.cause)),
			title: "Couldn't load errors",
			onRetry: LocalErrorsMessage.ClickedRefresh(),
		})
	const rows = Option.getOrElse(AsyncResult.value(byType), () => [])
	const tracesPresence = presenceOf(props.context, "traces")
	if (rows.length === 0)
		return activeFilterCount === 0 && tracesPresence.status === "present"
			? EmptyNotice(h, {
					icon: Icon(h, "CircleWarningIcon"),
					title: "No errors in this window",
					hint: "Errors appear when spans arrive with an Error status. None did in this window.",
				})
			: LocalSignalEmptyState(h, {
					signal: "traces",
					noun: "errors",
					isFiltered: activeFilterCount > 0,
					onClearFilters: LocalErrorsMessage.ClickedClearFilters(),
					range: rangeOf(props.context),
					onWidenRange: LocalErrorsMessage.ClickedWidenRange(),
					presence: tracesPresence,
					nowMs: props.context.presenceNowMs,
					timeZone: props.context.timeFormat.timeZone,
					guide: { id: "errors-empty", endpoint: props.context.env.otlpEndpoint },
				})
	const windowNowMs = AsyncResult.isSuccess(queries.window) ? queries.window.value.nowMs : 0
	const args = errorsArgsOf(props, queries.window) ?? null
	return h.div.class(cn("space-y-2 p-4", byType.waiting && "opacity-60")).children(
		Arr.map(rows, (row) =>
			ErrorTypeCard(h, {
				key: row.fingerprintHash,
				props: {
					row,
					search: props.context.location.search,
					args,
					nowMs: Num.ReducerMax.combine(windowNowMs, props.context.clockMs),
					timeZone: props.context.timeFormat.timeZone,
				},
			}),
		),
		rows.length >= ERROR_TYPES_LIMIT &&
			Typography(h, { size: "xs", tone: "muted", className: "px-1 pt-1" }).children(
				`Showing the ${ERROR_TYPES_LIMIT} most frequent error types. Filter the list or narrow the time range to see others.`,
			),
	)
}

const LocalErrorsView = (h: H, model: LocalErrorsModel, props: NativePageProps, queries: Queries) => {
	const filters = errorsFiltersOf(searchParamsOf(props))
	const activeFilterCount = Arr.filter([filters.service, filters.env, filters.rootOnly], Boolean).length
	const summaryResult = queries.summary
	const stats = Option.getOrNull(Option.flatMap(AsyncResult.value(summaryResult), Option.fromNullishOr))
	const summaryFailure =
		AsyncResult.isFailure(summaryResult) && Option.isNone(AsyncResult.value(summaryResult))
			? Option.getOrElse(AsyncResult.error(summaryResult), () => toLoadFailure(summaryResult.cause))
			: null
	const windowNowMs = AsyncResult.isSuccess(queries.window) ? queries.window.value.nowMs : 0
	return PageShell(
		h,
		{
			sidebar: Rail(h, model, props, queries, activeFilterCount),
			toolbar: Toolbar(h).children(
				summaryFailure !== null
					? ErrorState(h, {
							failure: summaryFailure,
							title: "Couldn't load error summary",
							variant: "quiet",
							onRetry: LocalErrorsMessage.ClickedRefresh(),
						})
					: ToolbarStats(h, "flex-wrap").children(
							ToolbarStat(h, {
								value: Num.round(stats?.totalErrors ?? 0, 0),
								label: "errors",
								isDanger: true,
							}),
							ToolbarStat(h, {
								value: Num.round(stats?.affectedTracesCount ?? 0, 0),
								label: "affected traces",
							}),
							Typography(h, {
								size: "sm",
								tone: "muted",
								className: "whitespace-nowrap",
							}).children(
								Typography(h, {
									tone: "foreground",
									weight: "medium",
									numeric: true,
								}).children(formatErrorRate(stats?.errorRate ?? 0)),
								" ",
								"error rate",
							),
						),
				ToolbarStats(h, "shrink-0").children(
					RefreshButton(h, {
						isSpinning: model.isReloading,
						hasNewData: hasNewDataSince(props.context, windowNowMs),
						onRefresh: LocalErrorsMessage.ClickedRefresh(),
					}),
					TimeRangeSelect(h, rangeOf(props.context), (range) =>
						LocalErrorsMessage.ChangedRange({ range }),
					),
				),
			),
			activeFilterCount,
			isFilterDrawerOpen: model.isFilterDrawerOpen,
			onOpenFilters: LocalErrorsMessage.ClickedOpenFilters(),
			onCloseFilters: LocalErrorsMessage.ClosedFilters(),
		},
		Content(h, props, queries, activeFilterCount),
	)
}

const ReadErrorsSections = () =>
	ReadRememberedFilterSections.make({}).pipe(
		Command.map((remembered) => LocalErrorsMessage.ReadRememberedSections({ remembered })),
	)

export const initialLocalErrorsModel: LocalErrorsModel = {
	refreshVersion: 0,
	isReloading: false,
	sections: initFilterSections(),
	isFilterDrawerOpen: false,
}

const update: Parameters<typeof LocalErrorsDef.make>[0]["update"] = {
	ClickedRefresh: ($) => {
		if ($.model.isReloading) return $.model
		const refreshVersion = Num.increment($.model.refreshVersion)
		return $.evolve({ refreshVersion, isReloading: true })
			.run(RefreshErrors.make({}))
			.run(RefetchedInPlace.make({}))
			.run(CompleteErrorsReloadSpin.make({ version: refreshVersion }))
	},
	CompletedReloadSpin: ($, { version }) =>
		version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
	ChangedRange: ($, { range }) =>
		$.run(RememberRange.make({ range, hash: paramsHash($.props, { range }) })),
	ClickedWidenRange: ($) =>
		$.run(
			RememberRange.make({ range: WIDEST_RANGE, hash: paramsHash($.props, { range: WIDEST_RANGE }) }),
		),
	ToggledRootOnly: ($) =>
		$.run(
			replace(
				paramsHash($.props, { root: errorsFiltersOf(searchParamsOf($.props)).rootOnly ? null : "1" }),
			),
		),
	ToggledFacetOption: ($, { param, name }) =>
		$.run(
			replace(
				paramsHash($.props, { [param]: searchParamsOf($.props).get(param) === name ? null : name }),
			),
		),
	ClickedClearFilters: ($) => $.run(replace(paramsHash($.props, { service: null, env: null, root: null }))),
	GotFilterSections: ($, { message }) => {
		const next = updateFilterSections($.model.sections, message)
		return $.evolve({ sections: next.model }).run(...next.commands)
	},
	ReadRememberedSections: ($, { remembered }) =>
		$.evolve({ sections: withRemembered($.model.sections, remembered) }),
	ClickedOpenFilters: ($) => $.evolve({ isFilterDrawerOpen: true }),
	ClosedFilters: ($) => $.evolve({ isFilterDrawerOpen: false }),
	SettledEmpty: ($) => $.run(RequestPresence.make({})),
}

export const LocalErrorsPageNoDeps = LocalErrorsDef.make({
	init: ($) => $.set(initialLocalErrorsModel).run(ReadErrorsSections()),
	update,
	// The stale-data notice's Try again refetches as Refresh does.
	subscriptions: () => [onRefreshRequested(LocalErrorsMessage.ClickedRefresh())],
	view: (h, model) => LocalErrorsView(h, model, h.props, h.queries),
})

export const LocalErrorsPage = LocalErrorsPageNoDeps.pipe(
	Component.provide([...localErrorsDataLayers, ...localRequestsLayer]),
)
