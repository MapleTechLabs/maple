import { shortId } from "@maple/ui/lib/ids"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr, Option } from "effect"
import { AsyncData, Submodel } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { activeFilterChips } from "../../ui/filters/active-filter-chips"
import { errorState } from "../../ui/error-state"
import { listFooter } from "../../ui/list-footer"
import type * as LogsStream from "../../ui/logs/logs-stream"
import { logsStreamToolbar } from "../../ui/logs/logs-stream-toolbar"
import * as LogsStreamView from "../../ui/logs/logs-stream-view"
import { listFooterText } from "../../ui/logs/viewer"
import { skeleton, skeletonList } from "../../ui/skeleton"
import { hstack, vstack, vstackClass } from "../../ui/stack"
import * as ToggleGroup from "../../ui/toggle-group"
import { typography } from "../../ui/typography"
import * as LogDetail from "../log-sheet"
import { allLogs, firstPageOf, hasNextPage, isListEmpty, MAX_RETAINED_LOGS } from "./derive"
import { Message } from "./message"
import type { Model } from "./model"
import { chipId, type LogsQuery, logFilterChips, modeOf } from "./query"
import { patternsList } from "./view-patterns"

/** Forty compact placeholder rows: a shorter row makes the list jump on load. */
const loadingState = (h: HtmlBuilder<Message>): Html =>
	vstack(h, { grow: true, className: "min-h-0" }, [
		skeletonList(h, {
			rows: 40,
			className: "min-h-0 flex-1 gap-0 overflow-hidden rounded-md border",
			renderRow: () =>
				hstack(
					h,
					{ gap: "2", align: "center", className: "h-9 shrink-0 border-b border-border px-3" },
					[
						skeleton(h, "size-1.5 shrink-0 rounded-full"),
						skeleton(h, "h-3 w-16 shrink-0"),
						skeleton(h, "h-3 w-20 shrink-0"),
						skeleton(h, "h-3 flex-1"),
					],
				),
		}),
	])

/** The patterns mode is on: the source mines them and the query asks for them. */
export const isPatternsShown = (model: Model, query: LogsQuery): boolean =>
	model.hasPatterns && modeOf(query) === "patterns"

/**
 * Nothing matched: the host draws its own empty state (its setup guide, its widen-range action)
 * in place of `streamView`.
 */
export const isEmpty = (model: Model, query: LogsQuery): boolean =>
	isPatternsShown(model, query)
		? Option.exists(AsyncData.getData(model.patterns.data), (data) => data.patterns.length === 0)
		: isListEmpty(model)

/** The footer's line: the count, scoped by the trace and the search. */
const footerText = (model: Model, query: LogsQuery): string => {
	const shown = allLogs(firstPageOf(model), model.pagination).length
	const scope = Arr.join(
		[
			query.traceId ? ` in trace ${shortId(query.traceId, "trace")}` : "",
			query.search ? ` matching “${query.search}”` : "",
		],
		"",
	)
	return listFooterText(model.locale, {
		shown,
		noun: `logs${scope}`,
		capped: shown >= MAX_RETAINED_LOGS,
		hasMore: hasNextPage(firstPageOf(model), model.pagination),
	})
}

const modeToggle = (h: HtmlBuilder<Message>, model: Model, query: LogsQuery): Html =>
	ToggleGroup.view(h, {
		model: { ...model.modeToggle, values: [modeOf(query)] },
		toParentMessage: (message) => Message.GotModeToggleMessage({ message }),
		items: [
			{ value: "list", label: "List" },
			{ value: "patterns", label: "Patterns" },
		],
		variant: "outline",
		size: "sm",
		className: "shrink-0",
	})

/** The mode toggle (when the source mines patterns), then the list's columns, wrap and density. */
const toolbar = (h: HtmlBuilder<Message>, model: Model, query: LogsQuery): Html | null => {
	const isPatterns = isPatternsShown(model, query)
	const controls = isPatterns
		? null
		: logsStreamToolbar(h, {
				tooltip: model.toolbarTooltip,
				toTooltipMessage: (message) => Message.GotToolbarTooltipMessage({ message }),
				columnsPopover: model.columnsPopover,
				toColumnsPopoverMessage: (message) => Message.GotColumnsPopoverMessage({ message }),
				columnOptions: Option.getOrElse(AsyncData.getData(model.attributeKeys.data), () => []),
				pinnedColumns: query.columns ?? [],
				onToggleColumn: (key) => Message.ToggledColumn({ key }),
				sections: model.filterSections,
				toSectionsMessage: (message) => Message.GotFilterSectionsMessage({ message }),
				wrap: model.wrap,
				onToggleWrap: Message.ClickedWrap(),
				density: model.density,
				onToggleDensity: Message.ClickedDensity(),
			})
	if (!model.hasPatterns)
		return controls === null ? null : hstack(h, { justify: "end", className: "pb-1.5" }, [controls])
	return hstack(h, { gap: "2", justify: "between", className: "pb-1.5" }, [
		modeToggle(h, model, query),
		...Option.match(AsyncData.getData(model.patterns.data), {
			onNone: () => [],
			onSome: (data) =>
				isPatterns
					? [
							typography(
								h,
								{
									size: "xs",
									tone: "muted",
									numeric: true,
									attributes: data.isTruncated
										? [h.Title("Clustered from the newest logs only")]
										: [],
								},
								[
									`${data.patterns.length.toLocaleString(model.locale)} patterns from ${data.totalSampled.toLocaleString(model.locale)}${data.isTruncated ? "+" : ""} logs`,
								],
							),
						]
					: [],
		}),
		...(controls === null ? [] : [controls]),
	])
}

const toStream = (message: LogsStream.Message) => Message.GotStreamMessage({ message })

const streamArea = (h: HtmlBuilder<Message>, model: Model, inputs: StreamInputs, isWaiting: boolean): Html =>
	h.div(
		[
			h.Class(cn(vstackClass({ grow: true, className: "min-h-0" }), refreshingClass(isWaiting))),
			...(isWaiting ? [h.AriaBusy(true)] : []),
		],
		[
			toolbar(h, model, inputs.query),
			h.submodel({
				slotId: `${model.id}-stream`,
				model: model.stream,
				view: LogsStreamView.view,
				toParentMessage: toStream,
				viewInputs: {
					wrap: model.wrap,
					density: model.density,
					pinnedColumns: inputs.query.columns ?? [],
					searchText: inputs.query.search,
					timeZone: inputs.timeZone,
					isWaiting,
					footerText: footerText(model, inputs.query),
					canFilter: true,
					isBare: true,
					selectedIndex: model.selectedIndex ?? undefined,
				},
			}),
			// A later page failed: said under the count, with the retry.
			...(model.pagination.isFailed
				? [
						listFooter(h, {
							isFailed: true,
							onLoadMore: Message.ClickedRetryNextPage(),
							align: "start",
							className: "shrink-0 py-0",
							children: [h.span([], ["Couldn't load more logs"])],
						}),
					]
				: []),
		],
	)

const listArea = (h: HtmlBuilder<Message>, model: Model, inputs: StreamInputs): Html =>
	AsyncData.matchData(model.firstPage.data, {
		onEmpty: () => loadingState(h),
		onFailure: (failure) =>
			errorState(h, { failure, title: "Couldn't load logs", onRetry: Message.ClickedRetry() }),
		onData: () => streamArea(h, model, inputs, AsyncData.isRefreshing(model.firstPage.data)),
	})

const patternsArea = (h: HtmlBuilder<Message>, model: Model, inputs: StreamInputs): Html =>
	vstack(h, { grow: true, className: "min-h-0" }, [
		toolbar(h, model, inputs.query),
		AsyncData.matchData(model.patterns.data, {
			onEmpty: () => loadingState(h),
			onFailure: (failure) =>
				errorState(h, {
					failure,
					title: "Couldn't load log patterns",
					onRetry: Message.ClickedRetry(),
				}),
			onData: (data) =>
				vstack(h, { grow: true, className: "min-h-0 overflow-hidden rounded-md border" }, [
					patternsList(h, {
						patterns: data.patterns,
						totalSampled: data.totalSampled,
						isDimmed: AsyncData.isRefreshing(model.patterns.data),
					}),
				]),
		}),
	])

export type StreamInputs = Readonly<{ query: LogsQuery; timeZone: string }>

/** The stream with its toolbar, or the patterns list: loading, error and the footer included. */
export const streamView = Submodel.defineView<Model, Message, StreamInputs>((model, inputs, h) =>
	isPatternsShown(model, inputs.query) ? patternsArea(h, model, inputs) : listArea(h, model, inputs),
)

/** The mode toggle and the list's columns, wrap and density, for a host's empty state. */
export const toolbarView = Submodel.defineView<Model, Message, Readonly<{ query: LogsQuery }>>(
	(model, { query }, h) => toolbar(h, model, query) ?? h.div([h.Class("hidden")], []),
)

export type ChipsInputs = Readonly<{ query: LogsQuery; pinnedNamespace: string | null }>

/** The applied filters as removable chips; URL namespace chips hide while an app-wide pin is on. */
export const chipsView = Submodel.defineView<Model, Message, ChipsInputs>(
	(_model, { query, pinnedNamespace }, h) =>
		activeFilterChips(h, {
			chips: Arr.map(
				Arr.filter(
					logFilterChips(query),
					(chip) =>
						pinnedNamespace === null ||
						(chip.param !== "namespaces" && chip.param !== "excludedNamespaces"),
				),
				(chip) => ({
					id: chipId(chip),
					label: chip.label,
					values: chip.values,
					isNegated: chip.negated,
					operator: chip.operator,
					onRemove: Message.RemovedFilterChip({ chipId: chipId(chip) }),
					// The chip's tooltip keeps the full id; the trace page abbreviates to the same 8 characters.
					valueLabel:
						chip.param === "traceId" ? (value: string) => shortId(value, "trace") : undefined,
				}),
			),
			onClearAll: Message.ClickedClearFilterChips(),
		}) ?? h.div([h.Class("hidden")], []),
)

/** The log sheet's inputs, as `LogDetail.view` takes them (the host adds its own tabs). */
export type SheetInputs = LogDetail.ViewInputs

/** The sheet a row opens. */
export const sheetView = Submodel.defineView<Model, Message, SheetInputs>((model, inputs, h) =>
	h.submodel({
		slotId: `${model.id}-detail`,
		model: model.detail,
		view: LogDetail.view,
		viewInputs: inputs,
		toParentMessage: (message) => Message.GotDetailMessage({ message }),
	}),
)
