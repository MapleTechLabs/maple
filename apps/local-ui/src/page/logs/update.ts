import { LOCAL_ORG_ID } from "@maple/query-engine/local"
import type { RequestMode } from "@maple/views/data/keyed"
import * as LogsExplorer from "@maple/views/logs/explorer"
import type { LogRowLinks } from "@maple/views/ui/logs/log-row-view"
import { Option } from "effect"
import { AsyncData, Command, type Update } from "foldkit"
import type { Resources } from "../../platform/resources"
import { boundsForRange, snapToMinute, WIDEST_RANGE } from "../../lib/time"
import { hrefFor, queryOf } from "../../route"
import { type PageContext, PageOutMessage, rangeOf, withParams } from "../contract"
import { updateCopy } from "../kit/copies"
import { ReadClock, ReadRefreshClock } from "./command"
import { Message } from "./message"
import type { Model } from "./model"
import { logsQueryOf, paramsOf } from "./query"

export type UpdateReturn = Update.ReturnWithOutMessage<Model, Message, PageOutMessage, Resources>
export type InitReturn = Readonly<{
	model: Model
	commands: ReadonlyArray<Command.Command<Message, never, Resources>>
}>

/** A trace opens in Local's trace page; Local has no page for a single log, so no permalink. */
const LOCAL_LOG_LINKS: LogRowLinks = {
	trace: (traceId) => hrefFor(`/traces/${encodeURIComponent(traceId)}`),
	log: Option.none(),
}

const toExplorer = (message: LogsExplorer.Message) => Message.GotExplorerMessage({ message })

/** What the explorer reads from the page: the hash's filters and the window around the anchor. */
export const explorerInput = (model: Model, context: PageContext): LogsExplorer.Input => ({
	query: logsQueryOf(queryOf(context.location)),
	window: Option.getOrNull(
		Option.map(model.maybeAnchorMs, (anchorMs) => boundsForRange(rangeOf(context), anchorMs)),
	),
	pinnedNamespace: null,
	timeZone: context.timeFormat.timeZone,
	scope: LOCAL_ORG_ID,
	links: LOCAL_LOG_LINKS,
})

/** The active mode's main read is still loading: Refresh keeps spinning. */
const isMainReadBusy = (explorer: LogsExplorer.Model, query: LogsExplorer.LogsQuery) => {
	const isBusy = (data: AsyncData.AsyncData<unknown, unknown>) =>
		AsyncData.isLoading(data) || AsyncData.isRefreshing(data)
	return LogsExplorer.isPatternsShown(explorer, query)
		? isBusy(explorer.patterns.data)
		: isBusy(explorer.firstPage.data)
}

/** The explorer's step, its asks answered: a query into the hash, a copy into a toast. */
const liftExplorer = (model: Model, step: LogsExplorer.Return, context: PageContext): UpdateReturn => {
	const query = logsQueryOf(queryOf(context.location))
	const next: Model = {
		...model,
		explorer: step.model,
		isRefreshing: model.isRefreshing && isMainReadBusy(step.model, query),
	}
	const commands = Command.mapMessages(step.commands ?? [], toExplorer)
	const out = step.outMessage
	// The empty state reads the signal's presence: the root answers it once the list comes back empty.
	const isNewlyEmpty =
		!LogsExplorer.isEmpty(model.explorer, query) && LogsExplorer.isEmpty(step.model, query)
	if (out === undefined)
		return isNewlyEmpty
			? { model: next, commands, outMessage: PageOutMessage.RequestedSignalPresence() }
			: { model: next, commands }
	const outMessage = LogsExplorer.OutMessage.match<PageOutMessage | undefined>(out, {
		ChangedQuery: ({ query: changed, isReplace }) =>
			PageOutMessage.RequestedNavigation({
				hash: withParams(context.location, paramsOf(changed)),
				isReplace,
			}),
		// Local's windows are presets around the clock, so its volume strip offers no drag.
		ChoseTimeRange: () => undefined,
		Copied: () => undefined,
		ClickedClearNamespacePin: () => undefined,
		OpenedLog: () => undefined,
	})
	return outMessage === undefined ? { model: next, commands } : { model: next, commands, outMessage }
}

const loadExplorer = (model: Model, context: PageContext, mode: RequestMode = "Load"): UpdateReturn =>
	liftExplorer(model, LogsExplorer.load(model.explorer, explorerInput(model, context), mode), context)

export const init = (context: PageContext): InitReturn => {
	const searchText = logsQueryOf(queryOf(context.location)).search
	const explorer = LogsExplorer.init({
		id: "local-logs",
		...(searchText !== undefined && { searchText }),
	})
	return {
		model: {
			_tag: "LogsPage",
			maybeAnchorMs: Option.none(),
			explorer: explorer.model,
			query: logsQueryOf(queryOf(context.location)),
			isRefreshing: false,
			copies: {},
		},
		commands: [ReadClock(), ...Command.mapMessages(explorer.commands, toExplorer)],
	}
}

/** The hash changed (a filter, the range, a column): every read whose key moved goes out. */
export const locationChanged = (model: Model, context: PageContext): UpdateReturn => {
	const query = logsQueryOf(queryOf(context.location))
	const explorer = LogsExplorer.followSearch(model.explorer, model.query, query)
	return loadExplorer({ ...model, explorer, query }, context)
}

const setRange = (model: Model, context: PageContext, range: string): UpdateReturn => ({
	model,
	outMessage: PageOutMessage.RememberedRange({ range, hash: withParams(context.location, { range }) }),
})

export const update = (model: Model, message: Message, context: PageContext): UpdateReturn =>
	Message.match<UpdateReturn>(message, {
		CompletedReadClock: ({ nowMs }) =>
			loadExplorer({ ...model, maybeAnchorMs: Option.some(snapToMinute(nowMs)) }, context),
		GotExplorerMessage: ({ message: inner }) =>
			liftExplorer(
				model,
				LogsExplorer.update(model.explorer, inner, explorerInput(model, context)),
				context,
			),
		ClickedOpenFilters: () => ({ model, outMessage: PageOutMessage.RequestedFilterDrawer() }),
		ClickedRefresh: () =>
			model.isRefreshing
				? { model }
				: { model: { ...model, isRefreshing: true }, commands: [ReadRefreshClock()] },
		CompletedReadRefreshClock: ({ nowMs }) => {
			const next = snapToMinute(nowMs)
			// A new minute re-anchors the window (new keys); else the main read refetches in place.
			if (Option.getOrNull(model.maybeAnchorMs) !== next)
				return loadExplorer({ ...model, maybeAnchorMs: Option.some(next) }, context)
			return {
				...loadExplorer(model, context, "Refresh"),
				outMessage: PageOutMessage.RefetchedInPlace(),
			}
		},
		ChangedRange: ({ range }) => setRange(model, context, range),
		ClickedWidenRange: () => setRange(model, context, WIDEST_RANGE),
		ClickedClearFilters: () => {
			const query = logsQueryOf(queryOf(context.location))
			return {
				model: { ...model, explorer: LogsExplorer.withSearchText(model.explorer, "") },
				outMessage: PageOutMessage.RequestedNavigation({
					hash: withParams(context.location, paramsOf(LogsExplorer.withoutFilters(query))),
					isReplace: false,
				}),
			}
		},
		GotCopyMessage: ({ id, message: child }) => {
			const next = updateCopy(model.copies, id, child, (copyId, copyMessage) =>
				Message.GotCopyMessage({ id: copyId, message: copyMessage }),
			)
			return { model: { ...model, copies: next.copies }, commands: next.commands }
		},
	})
