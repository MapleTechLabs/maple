// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `/logs` in Maple Local: the shared logs explorer pieces in Local's page shell, with Local's own
 * range, Refresh and setup guide. Its Model, messages and reads are in `def.ts`.
 */
import { Component } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { isSameFailure, type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { addLogAttributeFilter } from "@maple/views/lib/log-attribute-filters"
import { LogsFilterChips } from "@maple/views/logs/explorer/LogsFilterChips"
import { LogsRail, LogsRailEvents } from "@maple/views/logs/explorer/LogsRail"
import { LogsStreamArea, LogsStreamAreaEvents } from "@maple/views/logs/explorer/LogsStreamArea"
import { LogsVolume } from "@maple/views/logs/explorer/LogsVolume"
import { activeFilterCount, hasActiveFilters, type LogsQuery } from "@maple/views/logs/explorer/query"
import { RefreshLogs } from "@maple/views/logs/queries"
import { LogSheet, LogSheetEvents } from "@maple/views/logs/sheet/LogSheet"
import { VStack } from "@maple/views/kit/Stack"
import type { LogRowLinks } from "@maple/views/ui/logs/log-row-view"
import { Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { WIDEST_RANGE } from "../../../lib/time"
import { traceHash } from "../../../page/kit/log-sheet"
import { hrefFor } from "../../../route"
import { hasNewDataSince, type NativePageProps, presenceOf, rangeOf } from "../../context"
import { PageShell } from "../../kit/PageShell"
import { LocalSignalEmptyState } from "../../kit/SignalEmptyState"
import { RefreshButton, TimeRangeSelect, Toolbar, ToolbarStats } from "../../kit/Toolbar"
import { localRequestsLayer, Navigate, RefetchedInPlace, RememberRange, RequestPresence } from "../../outbox"
import {
	clearedHash,
	CompleteLocalLogsReloadSpin,
	explorerInputOf,
	hashFor,
	initialLocalLogsModel,
	LocalLogsDef,
	type LocalLogsModel,
	LocalLogsMessage,
	localLogsDataLayers,
	queryOfProps,
	rangeHash,
} from "./def"

type Queries = Parameters<Parameters<typeof LocalLogsDef.view>[0]>[0]["queries"]
type H = Html.H<LocalLogsMessage>

/** A trace opens in Local's trace page; Local has no page for a single log, so no permalink. */
const LOCAL_LOG_LINKS: LogRowLinks = {
	trace: (traceId) => hrefFor(`/traces/${encodeURIComponent(traceId)}`),
	log: Option.none(),
}

const failureOf = <A>(result: AsyncResult.AsyncResult<A, LoadFailure>): LoadFailure | null =>
	AsyncResult.isFailure(result)
		? Option.getOrElse(AsyncResult.error(result), () => toLoadFailure(result.cause))
		: null

/** The list's error panel already explains a failure the volume strip shares. */
const isSharedFailure = (queries: Queries): boolean => {
	const list = failureOf(queries.list)
	const volume = failureOf(queries.volume)
	return list !== null && volume !== null && isSameFailure(list, volume)
}

const changed = (query: LogsQuery) => LocalLogsMessage.ChangedQuery({ query })

/** What the stream draws under its toolbar when nothing matched or Local never took logs. */
const EmptyBody = (h: H, props: NativePageProps, query: LogsQuery) =>
	LocalSignalEmptyState(h, {
		signal: "logs",
		isFiltered: hasActiveFilters(query),
		onClearFilters: LocalLogsMessage.ClickedClearFilters(),
		range: rangeOf(props.context),
		onWidenRange: LocalLogsMessage.ClickedWidenRange(),
		presence: presenceOf(props.context, "logs"),
		nowMs: props.context.presenceNowMs,
		timeZone: props.context.timeFormat.timeZone,
		guide: { id: "logs-empty", endpoint: props.context.env.otlpEndpoint },
	})

/** The page for a Model, its props and its reads: the component's view. */
export const LocalLogsView = (h: H, model: LocalLogsModel, props: NativePageProps, queries: Queries) => {
	const query = queryOfProps(props)
	const input = explorerInputOf(props, queries.window)
	const timeZone = props.context.timeFormat.timeZone
	const sinceMs = AsyncResult.isSuccess(queries.window) ? queries.window.value.anchorMs : 0
	const log = model.sheetLog
	return h.div.class("contents").children(
		PageShell(
			h,
			{
				// Local's rail width and inset, as every other Local page's filter rail.
				sidebar: VStack(h, { className: "h-full min-h-0 w-56 shrink-0 px-4" }).children(
					LogsRail(h, {
						key: "local-logs-rail",
						props: { ...input, mainFailure: failureOf(queries.list) },
						onEmit: (event) =>
							LogsRailEvents.match(event, {
								ChangedQuery: ({ query: next }) => changed(next),
								RequestedClearNamespacePin: () => undefined,
							}),
					}),
				),
				toolbar: Toolbar(h).children(
					ToolbarStats(h, "ml-auto shrink-0").children(
						RefreshButton(h, {
							isSpinning: model.isReloading,
							hasNewData: hasNewDataSince(props.context, sinceMs),
							onRefresh: LocalLogsMessage.ClickedRefresh(),
						}),
						TimeRangeSelect(h, rangeOf(props.context), (range) =>
							LocalLogsMessage.ChangedRange({ range }),
						),
					),
				),
				activeFilterCount: activeFilterCount(query),
				isFilterDrawerOpen: model.isFilterDrawerOpen,
				onOpenFilters: LocalLogsMessage.ClickedOpenFilters(),
				onCloseFilters: LocalLogsMessage.ClosedFilters(),
			},
			VStack(h, { className: "h-full min-h-0 p-4" }).children(
				// Local's windows are presets around the clock, so its volume strip offers no drag.
				!isSharedFailure(queries) &&
					LogsVolume(h, {
						key: "local-logs-volume",
						props: { ...input, canSelectRange: false },
					}),
				h.div
					.class("pt-3")
					.children(LogsFilterChips(h, { query, pinnedNamespace: null, onChange: changed })),
				LogsStreamArea(h, {
					key: "local-logs-stream",
					props: {
						...input,
						id: "local-logs",
						links: LOCAL_LOG_LINKS,
						selectedIndex: model.isSheetOpen ? model.sheetIndex : null,
						latestKey: "0",
						showsEmpty: false,
					},
					onEmit: (event) =>
						LogsStreamAreaEvents.match(event, {
							ChangedQuery: ({ query: next }) => changed(next),
							OpenedLog: ({ log: opened, index }) =>
								LocalLogsMessage.OpenedLog({ log: opened, index }),
							ChangedInspecting: () => undefined,
							SettledMainRead: ({ isEmpty }) =>
								isEmpty ? LocalLogsMessage.SettledEmpty() : undefined,
						}),
					slots: { empty: EmptyBody(h, props, query) },
				}),
			),
		),
		LogSheet(h, {
			key: "local-logs-sheet",
			props: {
				id: "local-logs-sheet",
				log,
				open: model.isSheetOpen,
				isPage: false,
				session: String(model.sheetSession),
				scope: input.scope,
				pinnedNamespace: null,
				// Local has no Infrastructure tab.
				hasInfra: false,
				timeZone,
				hourCycle: "h23",
				canFilter: true,
				logPagePath: null,
				traceHref: traceHash,
			},
			onEmit: (event) =>
				LogSheetEvents.match(event, {
					RequestedClose: () => LocalLogsMessage.RequestedCloseSheet(),
					Copied: () => undefined,
					ChoseAttributeFilter: (filter) => LocalLogsMessage.ChoseSheetAttributeFilter(filter),
					SelectedLog: ({ log: picked }) => LocalLogsMessage.SelectedSheetLog({ log: picked }),
				}),
			slots: { infrastructure: h.text("") },
		}),
	)
}

const navigate = (hash: string, isReplace = false) => Navigate.make({ hash, isReplace })

export const LocalLogsPageNoDeps = LocalLogsDef.make({
	init: () => initialLocalLogsModel,
	update: {
		ClickedRefresh: ($) => {
			if ($.model.isReloading) return $.model
			const refreshVersion = $.model.refreshVersion + 1
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshLogs.make({}))
				.run(RefetchedInPlace.make({}))
				.run(CompleteLocalLogsReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ChangedRange: ($, { range }) => $.run(RememberRange.make({ range, hash: rangeHash($.props, range) })),
		ClickedWidenRange: ($) =>
			$.run(RememberRange.make({ range: WIDEST_RANGE, hash: rangeHash($.props, WIDEST_RANGE) })),
		ClickedClearFilters: ($) => $.run(navigate(clearedHash($.props))),
		// Filter tweaks replace the history entry, as the Foldkit explorer's did.
		ChangedQuery: ($, { query }) => $.run(navigate(hashFor($.props, query), true)),
		OpenedLog: ($, { log, index }) =>
			$.evolve({
				sheetLog: log,
				sheetIndex: index,
				isSheetOpen: true,
				sheetSession: $.model.sheetSession + 1,
			}),
		RequestedCloseSheet: ($) => $.evolve({ isSheetOpen: false }),
		SelectedSheetLog: ($, { log }) => $.evolve({ sheetLog: log, sheetIndex: null }),
		ChoseSheetAttributeFilter: ($, filter) => {
			const query = queryOfProps($.props)
			return $.run(
				navigate(
					hashFor($.props, { ...query, attrs: addLogAttributeFilter(query.attrs, filter) }),
					true,
				),
			)
		},
		ClickedOpenFilters: ($) => $.evolve({ isFilterDrawerOpen: true }),
		ClosedFilters: ($) => $.evolve({ isFilterDrawerOpen: false }),
		SettledEmpty: ($) => $.run(RequestPresence.make({})),
	},
	view: (h, model) => LocalLogsView(h, model, h.props, h.queries),
})

/** The page drawn at a given Model (a sheet open), its reads live: tests and parity. */
export const localLogsProbe = (model: LocalLogsModel) =>
	LocalLogsDef.make({
		init: () => model,
		update: ($) => $.model,
		view: (h, current) => LocalLogsView(h, current, h.props, h.queries),
	})

export const LocalLogsPage = LocalLogsPageNoDeps.pipe(
	Component.provide([...localLogsDataLayers, ...localRequestsLayer]),
)
