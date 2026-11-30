import * as LogsExplorer from "@maple/views/logs/explorer"
import { vstack } from "@maple/views/ui/stack"
import { Array as Arr } from "effect"
import { Submodel } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { queryOf } from "../../route"
import { rangeOf } from "../contract"
import type { PageViewInputs } from "../kit/inputs"
import { sheetClock, traceHash } from "../kit/log-sheet"
import { pageShell } from "../kit/page-shell"
import { signalEmptyState } from "../kit/signal-empty-state"
import { refreshButton, timeRangeSelect, toolbar, toolbarStats } from "../kit/toolbar"
import { Message } from "./message"
import type { Model } from "./model"
import { logsQueryOf } from "./query"

// The Logs page: the shared explorer (rail, volume strip, chips, stream or patterns, sheet) in
// Local's page shell, with Local's own range, Refresh and setup guide.

const toExplorer = (message: LogsExplorer.Message) => Message.GotExplorerMessage({ message })

const toCopy = (id: string, message: Parameters<typeof Message.GotCopyMessage>[0]["message"]) =>
	Message.GotCopyMessage({ id, message })

/** The facets narrowing the list, counted on the small-screen Filters button. */
const railFilterCount = (query: LogsExplorer.LogsQuery): number =>
	Arr.filter(
		[
			query.services,
			query.severities,
			query.deploymentEnvs,
			query.namespaces,
			query.excludedServices,
			query.excludedSeverities,
			query.excludedDeploymentEnvs,
			query.excludedNamespaces,
		],
		(values) => (values?.length ?? 0) > 0,
	).length

const emptyState = (
	h: HtmlBuilder<Message>,
	model: Model,
	inputs: PageViewInputs,
	query: LogsExplorer.LogsQuery,
): Html =>
	signalEmptyState(h, {
		signal: "logs",
		isFiltered: LogsExplorer.hasActiveFilters(query),
		onClearFilters: Message.ClickedClearFilters(),
		range: rangeOf(inputs.context),
		onWidenRange: Message.ClickedWidenRange(),
		presence: inputs.presenceOf("logs"),
		nowMs: inputs.presenceNowMs,
		timeZone: inputs.context.timeFormat.timeZone,
		guide: {
			id: "logs-empty",
			endpoint: inputs.context.env.otlpEndpoint,
			copies: model.copies,
			toCopyMessage: toCopy,
		},
	})

export const view = Submodel.defineView<Model, Message, PageViewInputs>((model, inputs, h) => {
	const query = logsQueryOf(queryOf(inputs.context.location))
	const timeZone = inputs.context.timeFormat.timeZone
	const sinceMs = model.maybeAnchorMs._tag === "Some" ? model.maybeAnchorMs.value : 0
	return pageShell(
		h,
		{
			onOpenFilters: Message.ClickedOpenFilters(),
			// Local's rail width and inset, as `filterRailFrame` gives every other page.
			sidebar: h.div(
				[h.Class("h-full w-56 shrink-0 px-4")],
				[
					h.submodel({
						slotId: "local-logs-rail",
						model: model.explorer,
						view: LogsExplorer.railView,
						viewInputs: { query, pinnedNamespace: null },
						toParentMessage: toExplorer,
					}),
				],
			),
			toolbar: toolbar(h, [
				toolbarStats(
					h,
					[
						refreshButton(h, {
							isSpinning: model.isRefreshing,
							hasNewData: inputs.hasNewDataSince(sinceMs),
							onRefresh: Message.ClickedRefresh(),
						}),
						timeRangeSelect(h, rangeOf(inputs.context), (range) =>
							Message.ChangedRange({ range }),
						),
					],
					"ml-auto shrink-0",
				),
			]),
			activeFilterCount: railFilterCount(query),
		},
		[
			vstack(h, { className: "h-full min-h-0 p-4" }, [
				h.submodel({
					slotId: "local-logs-volume",
					model: model.explorer,
					view: LogsExplorer.volumeView,
					viewInputs: { timeZone, canSelectRange: false },
					toParentMessage: toExplorer,
				}),
				h.div(
					[h.Class("pt-3")],
					[
						h.submodel({
							slotId: "local-logs-chips",
							model: model.explorer,
							view: LogsExplorer.chipsView,
							viewInputs: { query, pinnedNamespace: null },
							toParentMessage: toExplorer,
						}),
					],
				),
				LogsExplorer.isEmpty(model.explorer, query)
					? vstack(h, { grow: true, className: "min-h-0" }, [
							h.submodel({
								slotId: "local-logs-empty-toolbar",
								model: model.explorer,
								view: LogsExplorer.toolbarView,
								viewInputs: { query },
								toParentMessage: toExplorer,
							}),
							emptyState(h, model, inputs, query),
						])
					: h.submodel({
							slotId: "local-logs-stream",
							model: model.explorer,
							view: LogsExplorer.streamView,
							viewInputs: { query, timeZone },
							toParentMessage: toExplorer,
						}),
			]),
			h.submodel({
				slotId: "local-logs-sheet",
				model: model.explorer,
				view: LogsExplorer.sheetView,
				viewInputs: {
					...sheetClock(inputs.context.timeFormat),
					canFilter: true,
					traceHref: traceHash,
				},
				toParentMessage: toExplorer,
			}),
		],
	)
})
