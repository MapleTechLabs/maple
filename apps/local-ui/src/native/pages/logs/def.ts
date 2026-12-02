// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Local logs page's Model, messages and reads (`LocalLogsPage.ts` draws it).
 *
 * `/logs` in Maple Local: the shared logs explorer pieces (rail, volume strip, chips, stream or
 * patterns, sheet) over `LogSource`, in Local's page shell with its range, Refresh and setup guide.
 * The dashboard composes the same pieces in its own frame (`apps/web/src/native/pages/logs`).
 */
import { Command, Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { LOCAL_ORG_ID } from "@maple/query-engine/local"
import { RELOAD_SPIN } from "@maple/views/data/timing"
import { type ExplorerInput, facetsArgs, listArgs, volumeArgs } from "@maple/views/logs/explorer/input"
import { RetryLogFacets } from "@maple/views/logs/explorer/LogsRail"
import { RetryLogPatterns } from "@maple/views/logs/explorer/LogsStreamArea"
import { LogsQuery, modeOf, withoutFilters } from "@maple/views/logs/explorer/query"
import {
	logQueriesLayer,
	ReadLogFacets,
	ReadLogSourceFeatures,
	ReadLogVolume,
	RefreshLogs,
	SearchLogs,
} from "@maple/views/logs/queries"
import { LogRecord } from "@maple/views/ui/logs/log-row-view"
import { Clock, Effect, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { boundsForRange, snapToMinute } from "../../../lib/time"
import { withParams } from "../../../page/contract"
import { logsQueryOf, paramsOf } from "../../../page/logs/query"
import { queryOf } from "../../../route"
import { NativePageProps, pageContextOf, rangeOf } from "../../context"

export const LocalLogsModel = Schema.Struct({
	/** Reloads so far; each reads the clock again and refetches every log read. */
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
	/** The sheet's log, kept while the sheet animates out, and its row in the stream. */
	sheetLog: Schema.NullOr(LogRecord),
	sheetIndex: Schema.NullOr(Schema.Number),
	isSheetOpen: Schema.Boolean,
	/** One opening of the sheet from the list: a new one starts on the Attributes tab. */
	sheetSession: Schema.Number,
	/** The Filters drawer below `md`. */
	isFilterDrawerOpen: Schema.Boolean,
})
export type LocalLogsModel = typeof LocalLogsModel.Type

const AttributeFilter = {
	source: Schema.Literals(["log", "resource"]),
	key: Schema.String,
	value: Schema.String,
	negated: Schema.Boolean,
}

export const LocalLogsMessage = UiSchema.TaggedEnum({
	ClickedRefresh: {},
	CompletedReloadSpin: { version: Schema.Number },
	ChangedRange: { range: Schema.String },
	ClickedWidenRange: {},
	ClickedClearFilters: {},
	/** A filter, the search, a column, the mode or a pattern: the hash follows `query`. */
	ChangedQuery: { query: LogsQuery },
	OpenedLog: { log: LogRecord, index: Schema.Number },
	RequestedCloseSheet: {},
	SelectedSheetLog: { log: LogRecord },
	ChoseSheetAttributeFilter: AttributeFilter,
	ClickedOpenFilters: {},
	ClosedFilters: {},
	/** The stream settled empty: the root reads (or reuses) the signal's presence. */
	SettledEmpty: {},
})
export type LocalLogsMessage = typeof LocalLogsMessage.Type

export const ResolvedLocalWindow = Schema.Struct({
	window: Schema.Struct({ startTime: Schema.String, endTime: Schema.String }),
	/** The anchor: the clock snapped to its minute, so reads seconds apart share one key. */
	anchorMs: Schema.Number,
})
export type ResolvedLocalWindow = typeof ResolvedLocalWindow.Type

/** The range around the clock, snapped to the minute; it reads again on each Refresh. */
export class ResolveLocalLogsWindow extends Query.Service<ResolveLocalLogsWindow>()(
	"local/ResolveLogsWindow",
	{
		args: { range: Schema.String, refreshVersion: Schema.Number },
		success: ResolvedLocalWindow,
		staleTime: "Infinity",
	},
) {
	static readonly layer = this.toLayer(({ range }) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => {
			const anchorMs = snapToMinute(nowMs)
			return { window: boundsForRange(range, anchorMs), anchorMs }
		}),
	)
}

/** How long Refresh shows its spinner. */
export const CompleteLocalLogsReloadSpin = Command.make(
	"local/CompleteLogsReloadSpin",
	{ args: { version: Schema.Number } },
	({ version }) => Effect.as(Effect.sleep(RELOAD_SPIN), LocalLogsMessage.CompletedReloadSpin({ version })),
)

/** The hash's explorer query. */
export const queryOfProps = (props: NativePageProps): LogsQuery =>
	logsQueryOf(queryOf(props.context.location))

/** What the explorer pieces read from the page: the hash's query, the window and the zone. */
export const explorerInputOf = (
	props: NativePageProps,
	window: AsyncResult.AsyncResult<ResolvedLocalWindow>,
): ExplorerInput => ({
	scope: LOCAL_ORG_ID,
	query: queryOfProps(props),
	window: AsyncResult.isSuccess(window) ? window.value.window : null,
	pinnedNamespace: null,
	timeZone: props.context.timeFormat.timeZone,
})

type Features = AsyncResult.AsyncResult<{ readonly hasPatterns: boolean }>

/** Whether the main read is the list: a patterns hash waits for the source to say it mines them. */
const isListRead = (query: LogsQuery, features: Features): boolean =>
	modeOf(query) !== "patterns" || (AsyncResult.isSuccess(features) && !features.value.hasPatterns)

export const LocalLogsDef = Html.component({
	name: "LocalLogsPage",
	props: NativePageProps,
	model: LocalLogsModel,
	message: LocalLogsMessage,
	queries: {
		window: {
			query: ResolveLocalLogsWindow,
			args: ({ props, model }) => ({
				range: rangeOf(props.context),
				refreshVersion: model.refreshVersion,
			}),
		},
		features: { query: ReadLogSourceFeatures, args: () => ({}) },
		// The stream's own reads, shared by args: the page reads whether they are empty or failed.
		list: {
			query: SearchLogs,
			args: ({ props, queries }) =>
				isListRead(queryOfProps(props), queries.features)
					? listArgs(explorerInputOf(props, queries.window))
					: undefined,
		},
		volume: {
			query: ReadLogVolume,
			args: ({ props, queries }) => volumeArgs(explorerInputOf(props, queries.window)),
		},
		facets: {
			query: ReadLogFacets,
			args: ({ props, queries }) => facetsArgs(explorerInputOf(props, queries.window)),
		},
	},
})

export const initialLocalLogsModel: LocalLogsModel = {
	refreshVersion: 0,
	isReloading: false,
	sheetLog: null,
	sheetIndex: null,
	isSheetOpen: false,
	sheetSession: 0,
	isFilterDrawerOpen: false,
}

/** The same page with new explorer params; the legacy spellings drop. */
export const hashFor = (props: NativePageProps, query: LogsQuery): string =>
	withParams(pageContextOf(props.context).location, paramsOf(query))

export const rangeHash = (props: NativePageProps, range: string): string =>
	withParams(props.context.location, { range })

export const clearedHash = (props: NativePageProps): string =>
	hashFor(props, withoutFilters(queryOfProps(props)))

/** The page's own reads and its children's, each replaceable by a fixture. */
export const localLogsDataLayers = [
	ResolveLocalLogsWindow.layer,
	RefreshLogs.layer,
	RetryLogFacets.layer,
	RetryLogPatterns.layer,
	logQueriesLayer,
] as const
