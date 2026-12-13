// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The logs explorer's main panel (Effect UI), as `./view`'s `streamView`: the mode toggle and the
 * list's columns, wrap and density, then the virtualized stream (paged as the reader nears its
 * end) or the patterns list, with their loading and error states and the footer. When nothing
 * matched, or the host asks (`showsEmpty`), it draws the toolbar over the host's `empty` slot.
 */
import { Command, Component, UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { shortId } from "@maple/ui/lib/ids"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr, DateTime, Effect, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { LoadFailure } from "../../data/load-failure"
import { encodeJson } from "../../data/request-key"
import { AttributeSource } from "../../kit/attributes/AttributesPanelMessage"
import { ErrorState } from "../../kit/ErrorState"
import {
	FilterSectionsMessage,
	FilterSectionsModel,
	initFilterSections,
	ReadRememberedFilterSections,
	updateFilterSections,
	withRemembered,
} from "../../kit/filters/FilterSections"
import { ListFooter } from "../../kit/ListFooter"
import { LogsStream } from "../../kit/logs/LogsStream"
import { LogsStreamToolbar } from "../../kit/logs/LogsStreamToolbar"
import { saveFile } from "../../lib/save-file"
import { decodeLogExportFormat, LogExportFormat, logExportFile } from "./log-export"
import { Skeleton, SkeletonList } from "../../kit/Skeleton"
import { HStack, VStack } from "../../kit/Stack"
import { focusToggleGroupItem, ToggleGroup } from "../../kit/ToggleGroup"
import { Typography } from "../../kit/Typography"
import { addLogAttributeFilter } from "../../lib/log-attribute-filters"
import {
	LogRecord,
	type LogRowLinks,
	type LogRowView,
	logTimeFormat,
	toLogRowView,
} from "../../kit/logs/log-row-view"
import {
	Density,
	listFooterText,
	readLogsViewPreferences,
	saveLogsViewPreferences,
} from "../../kit/logs/viewer"
import { vstackClass } from "../../kit/stack.helpers"
import { type LogAttributeKey, LogPattern, type LogPatterns, type LogsSearchPage } from "../log-source"
import { ReadLogAttributeKeys, ReadLogPatterns, ReadLogSourceFeatures, SearchLogs } from "../queries"
import { FETCH_THRESHOLD, MAX_RETAINED_LOGS } from "./derive"
import { asksForPatterns, attributeKeysArgs, ExplorerInput, listArgs } from "./input"
import { patternSearchTerm } from "./log-patterns"
import { LogsQuery, modeOf } from "./query"
import { PatternsList } from "./LogsPatterns"

const LinksSchema = Schema.declare(
	(input: unknown): input is LogRowLinks => typeof input === "object" && input !== null && "trace" in input,
)

export const LogsStreamAreaProps = Schema.Struct({
	...ExplorerInput.fields,
	/** Names the stream's ids (`logs`, `local-logs`). */
	id: Schema.String,
	/** Where a row's trace and log links go. */
	links: LinksSchema,
	/** The row the host's sheet shows. */
	selectedIndex: Schema.NullOr(Schema.Number),
	/** A new value is the host's "Jump to latest": back to the newest rows. */
	latestKey: Schema.String,
	/** The host draws its own empty state now (a workspace that never sent logs). */
	showsEmpty: Schema.Boolean,
})
export type LogsStreamAreaProps = typeof LogsStreamAreaProps.Type

export const LogsStreamAreaModel = Schema.Struct({
	/** Stored as `maple.logs.wrap` / `maple.logs.density`, read on entry. */
	wrap: Schema.Boolean,
	density: Density,
	locale: Schema.String,
	isColumnsOpen: Schema.Boolean,
	/** The Columns picker's section (its search and Show more). */
	sections: FilterSectionsModel,
	modeHighlight: Schema.Number,
})
export type LogsStreamAreaModel = typeof LogsStreamAreaModel.Type

const AttributeFilter = {
	source: AttributeSource,
	key: Schema.String,
	value: Schema.String,
	negated: Schema.Boolean,
}

export const LogsStreamAreaMessage = UiSchema.TaggedEnum({
	CompletedReadPreferences: { wrap: Schema.Boolean, density: Density, locale: Schema.String },
	CompletedReadRememberedSections: { remembered: Schema.Record(Schema.String, Schema.Boolean) },
	ClickedWrap: {},
	ClickedDensity: {},
	ChoseExport: { format: Schema.String },
	RequestedOpenColumns: {},
	RequestedCloseColumns: {},
	ToggledColumn: { key: Schema.String },
	ChangedColumnsSection: { message: FilterSectionsMessage },
	ClickedMode: { value: Schema.String, index: Schema.Number },
	PressedModeArrow: { index: Schema.Number },
	ClickedPattern: { pattern: LogPattern },
	ClickedRetry: {},
	ClickedRetryNextPage: {},
	OpenedStreamLog: { index: Schema.Number },
	ChangedStreamInspecting: { isInspecting: Schema.Boolean, isScrolledAway: Schema.Boolean },
	ChoseStreamAttributeFilter: AttributeFilter,
	ChangedStreamWindow: { lastIndex: Schema.Number },
	SettledMainRead: { isEmpty: Schema.Boolean },
})
export type LogsStreamAreaMessage = typeof LogsStreamAreaMessage.Type

export const LogsStreamAreaEvents = UiSchema.TaggedEnum({
	/** A column, the mode, a pattern or an attribute filter: the host writes `query` into its URL. */
	ChangedQuery: { query: LogsQuery },
	/** A row opened in the host's sheet. */
	OpenedLog: { log: LogRecord, index: Schema.Number },
	/** The reader started or stopped inspecting: the host holds its live tail. */
	ChangedInspecting: { isInspecting: Schema.Boolean, isScrolledAway: Schema.Boolean },
	/** The main read answered: whether nothing matched (Local asks for the signal's presence). */
	SettledMainRead: { isEmpty: Schema.Boolean },
})
export type LogsStreamAreaEvents = typeof LogsStreamAreaEvents.Type

/** The view preferences and the number locale, read on entry. */
export const ReadLogsPreferences = Command.make("ReadLogsPreferences", {}, () =>
	Effect.map(readLogsViewPreferences, (preferences) =>
		LogsStreamAreaMessage.CompletedReadPreferences({ ...preferences, locale: navigator.language }),
	),
)

export const SaveLogsPreferences = Command.make(
	"SaveLogsPreferences",
	{ args: { wrap: Schema.Boolean, density: Density } },
	(preferences) => Effect.as(saveLogsViewPreferences(preferences), Component.noop),
)

/** Hands the reader the loaded rows as a file, named by the moment of the export. */
export const DownloadLogs = Command.make(
	"logs/DownloadLogs",
	{ args: { format: LogExportFormat, logs: Schema.Array(LogRecord) } },
	({ format, logs }) =>
		Effect.gen(function* () {
			const now = yield* DateTime.now
			const file = logExportFile(format, logs, DateTime.formatIso(now))
			yield* saveFile(file.name, file.contents, file.type)
			return Component.noop
		}),
)

/** Try again on a failed patterns read. */
export class RetryLogPatterns extends Command.Service<RetryLogPatterns>()("logs/RetryLogPatterns", {
	args: { args: ReadLogPatterns.args },
	invalidates: ({ args }) => [ReadLogPatterns.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

type Features = AsyncResult.AsyncResult<{ readonly hasPatterns: boolean }>

/** The source mines patterns, as far as it has said. */
const hasPatternsOf = (features: Features): boolean =>
	AsyncResult.isSuccess(features) && features.value.hasPatterns

/** The patterns mode is on: the source mines them and the query asks for them. */
const isPatternsShown = (props: LogsStreamAreaProps, features: Features): boolean =>
	hasPatternsOf(features) && asksForPatterns(props)

/** Which main read the query wants; a patterns URL waits for the source to say first. */
const mainReadOf = (props: LogsStreamAreaProps, features: Features): "list" | "patterns" | "pending" =>
	!asksForPatterns(props)
		? "list"
		: AsyncResult.isSuccess(features)
			? features.value.hasPatterns
				? "patterns"
				: "list"
			: "pending"

export type LogsStreamAreaQueries = Readonly<{
	features: Features
	list: AsyncResult.AsyncResult<
		Readonly<{
			items: ReadonlyArray<LogRecord>
			pages: ReadonlyArray<LogsSearchPage>
			more:
				| Readonly<{ _tag: "End" | "Available" | "Loading" }>
				| Readonly<{ _tag: "Failed"; error: LoadFailure }>
		}>,
		LoadFailure
	>
	patterns: AsyncResult.AsyncResult<LogPatterns, LoadFailure>
	attributeKeys: AsyncResult.AsyncResult<ReadonlyArray<LogAttributeKey>, LoadFailure>
}>

/** One retained slice per answer: the row-view memo below keys on this array's identity. */
const retainedLogs = new WeakMap<ReadonlyArray<LogRecord>, ReadonlyArray<LogRecord>>()
const NO_LOGS: ReadonlyArray<LogRecord> = []

const logsOf = (list: LogsStreamAreaQueries["list"]): ReadonlyArray<LogRecord> => {
	if (!AsyncResult.isSuccess(list)) return NO_LOGS
	const items = list.value.items
	const kept = retainedLogs.get(items)
	if (kept !== undefined) return kept
	const taken = Arr.take(items, MAX_RETAINED_LOGS)
	retainedLogs.set(items, taken)
	return taken
}

const hasMoreOf = (list: LogsStreamAreaQueries["list"]): boolean =>
	AsyncResult.isSuccess(list) &&
	list.value.items.length < MAX_RETAINED_LOGS &&
	(list.value.more._tag === "Available" || list.value.more._tag === "Loading")

/** Nothing matched: the toolbar and the host's empty state replace the stream. */
export const isEmptyOf = (props: LogsStreamAreaProps, queries: LogsStreamAreaQueries): boolean =>
	isPatternsShown(props, queries.features)
		? AsyncResult.isSuccess(queries.patterns) && queries.patterns.value.patterns.length === 0
		: AsyncResult.isSuccess(queries.list) && queries.list.value.items.length === 0

/** The row views, built once per logs, pins, zone and links. */
const rowViews = (() => {
	let last: { logs: ReadonlyArray<LogRecord>; key: string; rows: ReadonlyArray<LogRowView> } | null = null
	return (logs: ReadonlyArray<LogRecord>, props: LogsStreamAreaProps): ReadonlyArray<LogRowView> => {
		const pinned = props.query.columns ?? []
		const key = `${Arr.join(pinned, "\u0000")}|${props.timeZone}`
		if (last !== null && last.logs === logs && last.key === key) return last.rows
		const time = logTimeFormat(props.timeZone)
		const rows = Arr.map(logs, (log) => toLogRowView(log, pinned, time, props.links))
		last = { logs, key, rows }
		return rows
	}
})()

/** The footer's line: the count, scoped by the trace and the search. */
const footerText = (locale: string, props: LogsStreamAreaProps, shown: number, hasMore: boolean): string => {
	const { query } = props
	const scope = Arr.join(
		[
			query.traceId ? ` in trace ${shortId(query.traceId, "trace")}` : "",
			query.search ? ` matching “${query.search}”` : "",
		],
		"",
	)
	return listFooterText(locale, {
		shown,
		noun: `logs${scope}`,
		capped: shown >= MAX_RETAINED_LOGS,
		hasMore,
	})
}

type H = Html.H<LogsStreamAreaMessage>

/** Forty compact placeholder rows: a shorter row makes the list jump on load. */
const LoadingState = (h: H) =>
	VStack(h, { grow: true, className: "min-h-0" }).children(
		SkeletonList(h, {
			rows: 40,
			className: "min-h-0 flex-1 gap-0 overflow-hidden rounded-md border",
			renderRow: () =>
				HStack(h, {
					gap: "2",
					align: "center",
					className: "h-9 shrink-0 border-b border-border px-3",
				}).children(
					Skeleton(h, { className: "size-1.5 shrink-0 rounded-full" }),
					Skeleton(h, { className: "h-3 w-16 shrink-0" }),
					Skeleton(h, { className: "h-3 w-20 shrink-0" }),
					Skeleton(h, { className: "h-3 flex-1" }),
				),
		}),
	)

const ModeToggle = (h: H, model: LogsStreamAreaModel, props: LogsStreamAreaProps) =>
	ToggleGroup(h, {
		label: "Logs view",
		values: [modeOf(props.query)],
		highlightedIndex: model.modeHighlight,
		onClick: (value, index) => LogsStreamAreaMessage.ClickedMode({ value, index }),
		onArrow: (index) => LogsStreamAreaMessage.PressedModeArrow({ index }),
		items: [
			{ value: "list", label: "List" },
			{ value: "patterns", label: "Patterns" },
		],
		variant: "outline",
		size: "sm",
		className: "shrink-0",
	})

/** The mode toggle (when the source mines patterns), then the list's columns, wrap and density. */
export const Toolbar = (
	h: H,
	model: LogsStreamAreaModel,
	props: LogsStreamAreaProps,
	queries: LogsStreamAreaQueries,
) => {
	const isPatterns = isPatternsShown(props, queries.features)
	const controls = isPatterns
		? false
		: LogsStreamToolbar(h, {
				isColumnsOpen: model.isColumnsOpen,
				onRequestOpenColumns: LogsStreamAreaMessage.RequestedOpenColumns(),
				onRequestCloseColumns: LogsStreamAreaMessage.RequestedCloseColumns(),
				columnOptions: AsyncResult.isSuccess(queries.attributeKeys)
					? queries.attributeKeys.value
					: [],
				pinnedColumns: props.query.columns ?? [],
				onToggleColumn: (key) => LogsStreamAreaMessage.ToggledColumn({ key }),
				sections: model.sections,
				toSectionsMessage: (message) => LogsStreamAreaMessage.ChangedColumnsSection({ message }),
				wrap: model.wrap,
				onToggleWrap: LogsStreamAreaMessage.ClickedWrap(),
				density: model.density,
				onToggleDensity: LogsStreamAreaMessage.ClickedDensity(),
				exportCount: logsOf(queries.list).length,
				onExport: (format) => LogsStreamAreaMessage.ChoseExport({ format }),
			})
	if (!hasPatternsOf(queries.features))
		return controls === false
			? null
			: HStack(h, { justify: "end", className: "pb-1.5" }).children(controls)
	const patterns = queries.patterns
	return HStack(h, { gap: "2", justify: "between", className: "pb-1.5" }).children(
		ModeToggle(h, model, props),
		isPatterns &&
			AsyncResult.isSuccess(patterns) &&
			Typography(h, { size: "xs", tone: "muted", numeric: true })
				.attr("title", patterns.value.isTruncated ? "Clustered from the newest logs only" : undefined)
				.children(
					`${patterns.value.patterns.length.toLocaleString(model.locale)} patterns from ${patterns.value.totalSampled.toLocaleString(model.locale)}${patterns.value.isTruncated ? "+" : ""} logs`,
				),
		controls,
	)
}

const StreamArea = (
	h: H,
	model: LogsStreamAreaModel,
	props: LogsStreamAreaProps,
	queries: LogsStreamAreaQueries,
	isWaiting: boolean,
) => {
	const logs = logsOf(queries.list)
	const rows = rowViews(logs, props)
	const hasMore = hasMoreOf(queries.list)
	const isNextFailed = AsyncResult.isSuccess(queries.list) && queries.list.value.more._tag === "Failed"
	const root = h.div.class(
		cn(vstackClass({ grow: true, className: "min-h-0" }), refreshingClass(isWaiting)),
	)
	const timestamp = AsyncResult.isSuccess(queries.list) ? queries.list.timestamp : 0
	return (isWaiting ? root.attr("aria-busy", "true") : root).children(
		Toolbar(h, model, props, queries),
		LogsStream(h, {
			key: `${props.id}-stream`,
			props: {
				id: props.id,
				rows,
				wrap: model.wrap,
				density: model.density,
				pinnedColumns: props.query.columns ?? [],
				searchText: props.query.search,
				timeZone: props.timeZone,
				isWaiting,
				footerText: footerText(model.locale, props, logs.length, hasMore),
				canFilter: true,
				isBare: true,
				selectedIndex: props.selectedIndex ?? undefined,
				rowsKey: `${encodeJson(listArgs(props) ?? null)}@${timestamp}`,
				latestKey: props.latestKey,
			},
			onEmit: {
				OpenedLog: ({ index }) => LogsStreamAreaMessage.OpenedStreamLog({ index }),
				ChangedInspecting: (report) => LogsStreamAreaMessage.ChangedStreamInspecting(report),
				ChoseAttributeFilter: (filter) => LogsStreamAreaMessage.ChoseStreamAttributeFilter(filter),
				ChangedWindow: ({ lastIndex }) => LogsStreamAreaMessage.ChangedStreamWindow({ lastIndex }),
			},
		}),
		// A later page failed: said under the count, with the retry.
		isNextFailed &&
			ListFooter(h, {
				isFailed: true,
				onLoadMore: LogsStreamAreaMessage.ClickedRetryNextPage(),
				align: "start",
				className: "shrink-0 py-0",
				children: [h.span("Couldn't load more logs")],
			}),
	)
}

const ListArea = (
	h: H,
	model: LogsStreamAreaModel,
	props: LogsStreamAreaProps,
	queries: LogsStreamAreaQueries,
) =>
	AsyncResult.matchWithError(queries.list, {
		onInitial: () => LoadingState(h),
		onError: (failure) =>
			ErrorState(h, {
				failure,
				title: "Couldn't load logs",
				onRetry: LogsStreamAreaMessage.ClickedRetry(),
			}),
		onDefect: () => LoadingState(h),
		onSuccess: ({ waiting }) => StreamArea(h, model, props, queries, waiting),
	})

const PatternsArea = (
	h: H,
	model: LogsStreamAreaModel,
	props: LogsStreamAreaProps,
	queries: LogsStreamAreaQueries,
) =>
	VStack(h, { grow: true, className: "min-h-0" }).children(
		Toolbar(h, model, props, queries),
		AsyncResult.matchWithError(queries.patterns, {
			onInitial: () => LoadingState(h),
			onError: (failure) =>
				ErrorState(h, {
					failure,
					title: "Couldn't load log patterns",
					onRetry: LogsStreamAreaMessage.ClickedRetry(),
				}),
			onDefect: () => LoadingState(h),
			onSuccess: ({ value, waiting }) =>
				VStack(h, { grow: true, className: "min-h-0 overflow-hidden rounded-md border" }).children(
					PatternsList(h, {
						patterns: value.patterns,
						totalSampled: value.totalSampled,
						isDimmed: waiting,
						onClick: (pattern) => LogsStreamAreaMessage.ClickedPattern({ pattern }),
					}),
				),
		}),
	)

/** The panel for a Model, props and its reads: the component's view. */
export const LogsStreamAreaBody = (
	h: H,
	model: LogsStreamAreaModel,
	props: LogsStreamAreaProps,
	queries: LogsStreamAreaQueries,
	empty: View.Content<LogsStreamAreaMessage>,
) => {
	if (props.showsEmpty || isEmptyOf(props, queries))
		return VStack(h, { gap: "4", grow: true, className: "min-h-0" }).children(
			Toolbar(h, model, props, queries) ?? h.div.class("hidden"),
			empty,
		)
	return isPatternsShown(props, queries.features)
		? PatternsArea(h, model, props, queries)
		: ListArea(h, model, props, queries)
}

export const initialStreamAreaModel: LogsStreamAreaModel = {
	wrap: false,
	density: "compact",
	locale: "en-US",
	isColumnsOpen: false,
	sections: initFilterSections(),
	modeHighlight: 0,
}

const withAttribute = (
	query: LogsQuery,
	filter: Readonly<{ source: "log" | "resource"; key: string; value: string; negated: boolean }>,
): LogsQuery => ({
	...query,
	attrs: addLogAttributeFilter(query.attrs, filter),
})

const changed = (query: LogsQuery) => LogsStreamAreaEvents.ChangedQuery({ query })

export const LogsStreamArea = Html.component({
	name: "LogsStreamArea",
	props: LogsStreamAreaProps,
	model: LogsStreamAreaModel,
	message: LogsStreamAreaMessage,
	events: LogsStreamAreaEvents,
	slots: ["empty"],
	queries: {
		features: { query: ReadLogSourceFeatures, args: () => ({}) },
		list: {
			query: SearchLogs,
			args: ({ props, queries }) =>
				mainReadOf(props, queries.features) === "list" ? listArgs(props) : undefined,
			onChange: (result) =>
				AsyncResult.isSuccess(result)
					? LogsStreamAreaMessage.SettledMainRead({ isEmpty: result.value.items.length === 0 })
					: undefined,
		},
		patterns: {
			query: ReadLogPatterns,
			args: ({ props, queries }) =>
				mainReadOf(props, queries.features) === "patterns" ? listArgs(props) : undefined,
			onChange: (result) =>
				AsyncResult.isSuccess(result)
					? LogsStreamAreaMessage.SettledMainRead({ isEmpty: result.value.patterns.length === 0 })
					: undefined,
		},
		attributeKeys: { query: ReadLogAttributeKeys, args: ({ props }) => attributeKeysArgs(props) },
	},
}).make({
	init: ($) =>
		$.set(initialStreamAreaModel).run(
			ReadLogsPreferences.make({}),
			ReadRememberedFilterSections.make({}).pipe(
				Command.map((remembered) =>
					LogsStreamAreaMessage.CompletedReadRememberedSections({ remembered }),
				),
			),
		),
	update: {
		CompletedReadPreferences: ($, { wrap, density, locale }) => $.evolve({ wrap, density, locale }),
		CompletedReadRememberedSections: ($, { remembered }) =>
			$.evolve({ sections: (sections) => withRemembered(sections, remembered) }),
		ClickedWrap: ($) =>
			$.evolve({ wrap: !$.model.wrap }).run(
				SaveLogsPreferences.make({ wrap: !$.model.wrap, density: $.model.density }),
			),
		ClickedDensity: ($) => {
			const density = $.model.density === "compact" ? "comfortable" : "compact"
			return $.evolve({ density }).run(SaveLogsPreferences.make({ wrap: $.model.wrap, density }))
		},
		// The rows the stream holds, not a new read: an export never differs from what is on screen.
		ChoseExport: ($, { format }) =>
			Option.match(decodeLogExportFormat(format), {
				onNone: () => $.model,
				onSome: (picked) =>
					$.run(DownloadLogs.make({ format: picked, logs: logsOf($.queries.list) })),
			}),
		RequestedOpenColumns: ($) => $.evolve({ isColumnsOpen: true }),
		RequestedCloseColumns: ($) => $.evolve({ isColumnsOpen: false }),
		// The picked keys go in `columns`; none leaves the URL.
		ToggledColumn: ($, { key }) => {
			const { query } = $.props
			const pinned = query.columns ?? []
			const next = Arr.contains(pinned, key) ? Arr.filter(pinned, (k) => k !== key) : [...pinned, key]
			return $.emit(changed({ ...query, columns: next.length > 0 ? next : undefined }))
		},
		ChangedColumnsSection: ($, { message }) => {
			const next = updateFilterSections($.model.sections, message)
			return $.evolve({ sections: next.model }).run(...next.commands)
		},
		ClickedMode: ($, { value, index }) => {
			const moved = $.evolve({ modeHighlight: index })
			return value === modeOf($.props.query)
				? moved
				: moved.emit(
						changed({ ...$.props.query, mode: value === "patterns" ? "patterns" : undefined }),
					)
		},
		PressedModeArrow: ($, { index }) =>
			$.evolve({ modeHighlight: index }).run(focusToggleGroupItem("Logs view", index, Component.noop)),
		// A pattern opens the list, searched by its longest literal run.
		ClickedPattern: ($, { pattern }) => {
			const search = patternSearchTerm(pattern.template) || $.props.query.search
			return $.emit(changed({ ...$.props.query, mode: undefined, search }))
		},
		ClickedRetry: ($) => {
			if (mainReadOf($.props, $.queries.features) === "list") return $.reset("list")
			const args = listArgs($.props)
			return args === undefined ? $.model : $.run(RetryLogPatterns.make({ args }))
		},
		ClickedRetryNextPage: ($) => $.loadMore("list"),
		OpenedStreamLog: ($, { index }) =>
			Option.match(Arr.get(logsOf($.queries.list), index), {
				onNone: () => $.model,
				onSome: (log) => $.emit(LogsStreamAreaEvents.OpenedLog({ log, index })),
			}),
		ChangedStreamInspecting: ($, report) => $.emit(LogsStreamAreaEvents.ChangedInspecting(report)),
		ChoseStreamAttributeFilter: ($, filter) => $.emit(changed(withAttribute($.props.query, filter))),
		// Within `FETCH_THRESHOLD` of the end, the next page; a failed one waits for its retry.
		ChangedStreamWindow: ($, { lastIndex }) => {
			const { list } = $.queries
			const count = logsOf(list).length
			return AsyncResult.isSuccess(list) &&
				!list.waiting &&
				list.value.more._tag === "Available" &&
				hasMoreOf(list) &&
				lastIndex >= 0 &&
				lastIndex >= Num.subtract(count, FETCH_THRESHOLD)
				? $.loadMore("list")
				: $.model
		},
		SettledMainRead: ($, { isEmpty }) => $.emit(LogsStreamAreaEvents.SettledMainRead({ isEmpty })),
	},
	view: (h, model) => LogsStreamAreaBody(h, model, h.props, h.queries, h.slots.empty),
})
