/**
 * The log detail sheet (Effect UI), as `../log-sheet`: a right-hand sheet for one log (hero, meta
 * strip, error banner, tabs), or with `isPage` every panel laid out for the log's own page. The
 * parent owns `open` and the log; a new `session` (a row opened from the list) starts on the
 * Attributes tab, another log in the same session keeps the tab. The panels read through
 * `LogSource` while they are on show. The Infrastructure tab is the app's: its `infrastructure` slot.
 */
import { Command, UiSchema, View } from "effect/ui"
import { Html } from "effect/ui/html"
import { writeClipboard } from "@maple/ui/lib/clipboard"
import { Number as Num, Array as Arr, Effect, Schema, String as Str, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { LoadFailure } from "../../data/load-failure"
import type { TraceSpans } from "../log-source"
import { AttributeSource } from "../../kit/attributes/AttributesPanelMessage"
import { AttributesPanel } from "../../kit/attributes/AttributesPanel"
import { CopyStatus } from "../../kit/CopyButton"
import { afterCopyStatusHold } from "../../kit/copy-button.helpers"
import { Dialog } from "../../kit/Dialog"
import { DialogPortal, DialogTitle } from "../../kit/DialogView"
import { Icon } from "../../kit/Icon"
import { Panel, PanelBody, PanelHeader } from "../../kit/Panel"
import { ScrollArea } from "../../kit/ScrollArea"
import { VStack } from "../../kit/Stack"
import { TabsView } from "../../kit/Tabs"
import { Tooltip, TooltipPortal } from "../../kit/Tooltip"
import type { IconName } from "../../kit/icon.helpers"
import { LogRecord } from "../../kit/logs/log-row-view"
import { vstackClass } from "../../kit/stack.helpers"
import { TAB_LABELS, tabValues } from "../log-sheet/derive"
import { contextInput, contextKey, instanceAttribute, traceLogsInput } from "../log-sheet/panels"
import { ListLogs, ReadTraceSpans } from "../queries"
import {
	ContextPanel,
	ErrorBanner,
	HeroCloseButton,
	HeroHeader,
	MetaStrip,
	RawPanel,
	type SheetState,
	type SheetTooltip,
	showsErrorBanner,
	type TraceHref,
	TraceTimeline,
	tooltipContent,
} from "./LogSheetView"
import { LOG_PAGE_GRID_CLASS, SHEET_TAB_PANEL_CLASS } from "../classes"

const TraceHrefSchema = Schema.declare((input: unknown): input is TraceHref => typeof input === "function")

export const LogSheetProps = Schema.Struct({
	id: Schema.String,
	/** The log on show; kept by the parent while the sheet animates out. */
	log: Schema.NullOr(LogRecord),
	open: Schema.Boolean,
	/** `/logs/$logId`: every panel shows at once, outside a sheet. */
	isPage: Schema.Boolean,
	/** Names one opening of the sheet: a new one starts on the Attributes tab. */
	session: Schema.String,
	/** The org (or Local's tenant) the panel reads are keyed under, and its namespace pin. */
	scope: Schema.String,
	pinnedNamespace: Schema.NullOr(Schema.String),
	/** The app fills the `infrastructure` slot for this log. */
	hasInfra: Schema.Boolean,
	timeZone: Schema.String,
	hourCycle: Schema.optional(Schema.Literals(["h12", "h23"])),
	/** The attributes' Filter actions, where the app can filter by them. */
	canFilter: Schema.Boolean,
	/** The app's path for one log's page, before its key; null: no full-page link or permalink. */
	logPagePath: Schema.NullOr(Schema.String),
	traceHref: TraceHrefSchema,
	/** The tab the first session opens on, read once at mount (a lab state). */
	initialTab: Schema.optional(Schema.String),
})
export type LogSheetProps = typeof LogSheetProps.Type

const DetailCopy = Schema.Struct({ id: Schema.String, status: CopyStatus, generation: Schema.Number })

export const LogSheetModel = Schema.Struct({
	/** The log the per-log fields below belong to (`contextKey`): another log starts them fresh. */
	forLog: Schema.String,
	isHeroExpanded: Schema.Boolean,
	isErrorExpanded: Schema.Boolean,
	contextScope: Schema.Literals(["instance", "service"]),
	scopeHighlight: Schema.Number,
	/** The selected tab, for the session it was picked in. */
	tab: Schema.String,
	tabSession: Schema.String,
	/** The last copy from the hero, the meta strip or the panels, and its status. */
	copy: DetailCopy,
})
export type LogSheetModel = typeof LogSheetModel.Type

export const LogSheetMessage = UiSchema.TaggedEnum({
	RequestedCloseSheet: {},
	SelectedTab: { value: Schema.String },
	ClickedShowFullMessage: {},
	ToggledErrorExpanded: {},
	ClickedContextScope: { value: Schema.String, index: Schema.Number },
	PressedContextScopeArrow: { index: Schema.Number },
	ClickedLog: { log: LogRecord },
	ClickedCopy: { copyId: Schema.String, text: Schema.String },
	ClickedCopyPermalink: { copyId: Schema.String, path: Schema.String },
	SucceededWriteSheetClipboard: { generation: Schema.Number, copyId: Schema.String },
	FailedWriteSheetClipboard: { generation: Schema.Number, copyId: Schema.String },
	CompletedWaitSheetCopyStatus: { generation: Schema.Number },
	ChoseAttributeFilterInPanel: {
		source: AttributeSource,
		key: Schema.String,
		value: Schema.String,
		negated: Schema.Boolean,
	},
})
export type LogSheetMessage = typeof LogSheetMessage.Type

export const LogSheetEvents = UiSchema.TaggedEnum({
	/** Close, Escape or a press outside: the parent stops showing the sheet. */
	RequestedClose: {},
	/** A copy finished: the app toasts it (`label` absent: "Copied to clipboard"). */
	Copied: { label: Schema.UndefinedOr(Schema.String), isOk: Schema.Boolean },
	ChoseAttributeFilter: {
		source: AttributeSource,
		key: Schema.String,
		value: Schema.String,
		negated: Schema.Boolean,
	},
	/** A log picked from the context or the trace timeline. */
	SelectedLog: { log: LogRecord },
})
export type LogSheetEvents = typeof LogSheetEvents.Type

/** Each copy control's toast label; the copyable values pass none. */
const COPY_LABELS = new Map([
	["hero-message", "message"],
	["meta-link", "Link to log"],
	["meta-json", "Log JSON"],
	["raw-json", "Log JSON"],
	["error-body", "Error"],
	["error-prompt", "error as an AI prompt"],
])

const copied = (copyId: string, generation: number, isOk: boolean) =>
	isOk
		? LogSheetMessage.SucceededWriteSheetClipboard({ generation, copyId })
		: LogSheetMessage.FailedWriteSheetClipboard({ generation, copyId })

export const WriteSheetClipboard = Command.make(
	"WriteSheetClipboard",
	{ args: { text: Schema.String, generation: Schema.Number, copyId: Schema.String } },
	({ text, generation, copyId }) =>
		Effect.map(writeClipboard(text), (isOk) => copied(copyId, generation, isOk)),
)

/** The log's permalink: the origin is read when copying, never in the view. */
export const WriteSheetPermalink = Command.make(
	"WriteSheetPermalink",
	{ args: { path: Schema.String, generation: Schema.Number, copyId: Schema.String } },
	({ path, generation, copyId }) =>
		Effect.suspend(() => writeClipboard(`${window.location.origin}${path}`)).pipe(
			Effect.map((isOk) => copied(copyId, generation, isOk)),
		),
)

export const WaitSheetCopyStatus = Command.make(
	"WaitSheetCopyStatus",
	{ args: { generation: Schema.Number } },
	({ generation }) => afterCopyStatusHold(LogSheetMessage.CompletedWaitSheetCopyStatus({ generation })),
)

const TAB_ID_BASE = 900

const TAB_ICONS = new Map<string, IconName>([
	["attributes", "CircleInfoIcon"],
	["trace", "PulseIcon"],
	["context", "UnorderedListIcon"],
	["raw", "SquareTerminalIcon"],
	["infrastructure", "ServerIcon"],
])

const FRESH = {
	isHeroExpanded: false,
	isErrorExpanded: false,
	contextScope: "instance",
	scopeHighlight: 0,
} as const

/** The per-log fields as they stand for `log`: defaults until something was done on it. */
const perLog = (model: LogSheetModel, log: LogRecord | null) =>
	log !== null && model.forLog === contextKey(log) ? model : { ...model, ...FRESH }

/** The tab on show: the session's pick when this log has it, else Attributes. */
const selectedTabOf = (model: LogSheetModel, props: LogSheetProps): string => {
	const values = props.log === null ? ["attributes"] : tabValues(props.log, props.hasInfra)
	return model.tabSession === props.session && Arr.contains(values, model.tab) ? model.tab : "attributes"
}

const isShowing = (model: LogSheetModel, props: LogSheetProps, tab: string) =>
	props.isPage || (props.open && selectedTabOf(model, props) === tab)

const scopedInstanceOf = (model: LogSheetModel, log: LogRecord) => {
	const instance = instanceAttribute(log)
	return instance !== undefined && perLog(model, log).contextScope === "instance" ? instance : undefined
}

const traceArgs = (model: LogSheetModel, props: LogSheetProps) => {
	const { log } = props
	return log === null ||
		log.traceId === undefined ||
		log.traceId === "" ||
		!isShowing(model, props, "trace")
		? undefined
		: { log, traceId: log.traceId }
}

/**
 * Another log reads its own window of the trace. Until that lands, the rows held stay up when they
 * are the same trace's, so the row just opened keeps its focus; another trace's never show.
 */
export const traceLogsOf = (
	result: AsyncResult.AsyncResult<ReadonlyArray<LogRecord>, LoadFailure>,
	log: LogRecord,
): AsyncResult.AsyncResult<ReadonlyArray<LogRecord>, LoadFailure> =>
	AsyncResult.isSuccess(result) && result.waiting && result.value[0]?.traceId !== log.traceId
		? AsyncResult.initial(true)
		: result

const contextArgs = (model: LogSheetModel, props: LogSheetProps, side: "before" | "after") => {
	const { log } = props
	if (log === null || !isShowing(model, props, "context")) return undefined
	const request = contextInput(log, scopedInstanceOf(model, log), side, props.pinnedNamespace)
	return Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(request), (request) => ({ scope: props.scope, request })),
	)
}

const LogSheetDef = Html.component({
	name: "LogSheet",
	props: LogSheetProps,
	model: LogSheetModel,
	message: LogSheetMessage,
	events: LogSheetEvents,
	slots: ["infrastructure"],
	queries: {
		traceLogs: {
			query: ListLogs,
			args: ({ model, props }) => {
				const trace = traceArgs(model, props)
				return Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(trace), (trace) => ({
						scope: props.scope,
						request: traceLogsInput(trace.traceId, trace.log.timestamp, props.pinnedNamespace),
					})),
				)
			},
		},
		traceSpans: {
			query: ReadTraceSpans,
			dropPrevious: true,
			args: ({ model, props }) => {
				const trace = traceArgs(model, props)
				return Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(trace), (trace) => ({
						scope: props.scope,
						traceId: trace.traceId,
						timestamp: trace.log.timestamp,
					})),
				)
			},
		},
		contextBefore: {
			query: ListLogs,
			dropPrevious: true,
			args: ({ model, props }) => contextArgs(model, props, "before"),
		},
		contextAfter: {
			query: ListLogs,
			dropPrevious: true,
			args: ({ model, props }) => contextArgs(model, props, "after"),
		},
	},
})

/** The panels' reads as the view takes them. */
export type LogSheetQueries = Readonly<{
	traceLogs: AsyncResult.AsyncResult<ReadonlyArray<LogRecord>, LoadFailure>
	traceSpans: AsyncResult.AsyncResult<TraceSpans, LoadFailure>
	contextBefore: AsyncResult.AsyncResult<ReadonlyArray<LogRecord>, LoadFailure>
	contextAfter: AsyncResult.AsyncResult<ReadonlyArray<LogRecord>, LoadFailure>
}>
type H = Html.H<LogSheetMessage>

/** Writes a per-log field, starting the log's fields fresh when they were another log's. */
const forThisLog = (
	model: LogSheetModel,
	props: LogSheetProps,
	patch: Partial<LogSheetModel>,
): LogSheetModel => ({
	...perLog(model, props.log),
	forLog: props.log === null ? "" : contextKey(props.log),
	...patch,
})

const startCopy = (model: LogSheetModel, copyId: string) => {
	const generation = Num.increment(model.copy.generation)
	return { copy: { id: copyId, status: "idle" as const, generation }, generation }
}

const settled = (model: LogSheetModel, generation: number, status: CopyStatus) =>
	generation === model.copy.generation ? { ...model, copy: { ...model.copy, status } } : model

const stateOf = (
	model: LogSheetModel,
	props: LogSheetProps,
	queries: LogSheetQueries,
	log: LogRecord,
): SheetState<LogSheetMessage> => {
	const current = perLog(model, log)
	const instance = instanceAttribute(log)
	return {
		id: props.id,
		log,
		timeZone: props.timeZone,
		hourCycle: props.hourCycle,
		traceHref: props.traceHref,
		logPagePath: props.logPagePath,
		isHeroExpanded: current.isHeroExpanded,
		isErrorExpanded: current.isErrorExpanded,
		copyStatusOf: (copyId) => (model.copy.id === copyId ? model.copy.status : "idle"),
		scopedInstance: instance !== undefined && current.contextScope === "instance" ? instance : undefined,
		scopeValue: current.contextScope,
		scopeHighlight: current.scopeHighlight,
		traceLogs: traceLogsOf(queries.traceLogs, log),
		traceSpans: queries.traceSpans,
		contextBefore: queries.contextBefore,
		contextAfter: queries.contextAfter,
		messages: {
			clickedCopy: (copyId, text) => LogSheetMessage.ClickedCopy({ copyId, text }),
			clickedCopyPermalink: (copyId, path) => LogSheetMessage.ClickedCopyPermalink({ copyId, path }),
			clickedShowFullMessage: LogSheetMessage.ClickedShowFullMessage(),
			toggledErrorExpanded: LogSheetMessage.ToggledErrorExpanded(),
			clickedLog: (picked) => LogSheetMessage.ClickedLog({ log: picked }),
			clickedScope: (value, index) => LogSheetMessage.ClickedContextScope({ value, index }),
			pressedScopeArrow: (index) => LogSheetMessage.PressedContextScopeArrow({ index }),
			clickedTraceLink: props.isPage ? undefined : LogSheetMessage.RequestedCloseSheet(),
		},
	}
}

const Attributes = (h: H, props: LogSheetProps, log: LogRecord, canFilter: boolean) =>
	AttributesPanel(h, {
		key: `${props.id}-attributes-${contextKey(log)}`,
		props: {
			id: `${props.id}-attributes`,
			logAttributes: log.logAttributes,
			resourceAttributes: log.resourceAttributes,
			canFilter,
		},
		onEmit: { ChoseAttributeFilter: (filter) => LogSheetMessage.ChoseAttributeFilterInPanel(filter) },
	})

const scrolled = (h: H, props: LogSheetProps, tab: string, child: View.Content<LogSheetMessage>) => [
	ScrollArea(h, { className: "h-full", idPrefix: `${props.id}-${tab}-scroll` }).children(
		h.div.class("p-3").children(child),
	),
]

const SheetTabs = (
	h: H,
	state: SheetState<LogSheetMessage>,
	props: LogSheetProps,
	selected: string,
	infrastructure: View.Content<LogSheetMessage>,
) => {
	const values = tabValues(state.log, props.hasInfra)
	const panel = (value: string) => {
		switch (value) {
			case "attributes":
				return scrolled(h, props, value, Attributes(h, props, state.log, props.canFilter))
			case "trace":
				return scrolled(h, props, value, TraceTimeline(h, state) ?? h.div)
			case "context":
				return [ContextPanel(h, state)]
			case "raw":
				return scrolled(h, props, value, RawPanel(h, state))
			case "infrastructure":
				return props.hasInfra ? scrolled(h, props, value, infrastructure) : undefined
			default:
				return undefined
		}
	}
	return TabsView(h, {
		key: `${props.id}-tabs-${Arr.join(values, ",")}`,
		idBase: TAB_ID_BASE,
		values,
		selected,
		variant: "underline",
		labels: Arr.map(values, (value) => TAB_LABELS.get(value) ?? value),
		className: vstackClass({ grow: true, className: "min-h-0" }),
		listClassName: "shrink-0 px-4",
		panelClassName: SHEET_TAB_PANEL_CLASS,
		tabContent: (value, label) => [
			Icon(h, TAB_ICONS.get(value) ?? "CircleInfoIcon", { size: 14 }),
			` ${label}`,
		],
		panel,
		hasPanel: () => true,
		panelClassNameFor: (value) => (value === "context" ? "p-3" : undefined),
		onSelect: (value) => LogSheetMessage.SelectedTab({ value }),
	})
}

/**
 * The meta strip's one Tooltip around `content`; its portal goes after the content. `before` and
 * `after` are built by the sheet's render, so a hover (the tooltip's own render) does not rebuild them.
 */
const WithTooltip = (
	h: H,
	props: LogSheetProps,
	state: SheetState<LogSheetMessage>,
	parts: Readonly<{
		before: View.Content<LogSheetMessage>
		content: (tooltip: SheetTooltip) => ReadonlyArray<View.Content<LogSheetMessage> | false | null>
		after?: View.Content<LogSheetMessage> | undefined
	}>,
) =>
	Tooltip(h, {
		key: `${props.id}-tooltip-${contextKey(state.log)}`,
		props: { id: `${props.id}-tooltip` },
		view: (tooltip) =>
			h.div
				.class("contents")
				.children(
					parts.before,
					...parts.content(tooltip),
					parts.after ?? null,
					TooltipPortal(h, tooltip)?.children(tooltipContent(state, tooltip.triggerId)),
				),
	})

/** The sheet (or the page's panels) for a Model, props and the panels' reads: the component's view. */
export const LogSheetBody = (
	h: H,
	model: LogSheetModel,
	props: LogSheetProps,
	queries: LogSheetQueries,
	infrastructure: View.Content<LogSheetMessage>,
) => {
	const { log } = props
	if (log === null) return View.text("")
	const state = stateOf(model, props, queries, log)
	if (props.isPage) {
		const trace = TraceTimeline(h, state)
		return h.div.class("contents").children(
			Panel(h, { tone: "background" }).children(
				WithTooltip(h, props, state, {
					before: HeroHeader(h, state, false),
					content: (tooltip) => [
						MetaStrip(h, state, tooltip, false),
						showsErrorBanner(log) ? ErrorBanner(h, state, tooltip) : null,
					],
				}),
			),
			h.div
				.class(LOG_PAGE_GRID_CLASS)
				.children(
					Panel(h).children(
						PanelHeader(h, { title: "Attributes" }),
						PanelBody(h, "p-3").children(Attributes(h, props, log, false)),
					),
					VStack(h, { gap: "3" }).children(
						trace !== null && Panel(h, { padded: "sm" }).children(trace),
						Panel(h, { padded: "sm" }).children(
							ContextPanel(h, state, "max-h-[420px] flex-none"),
						),
						Panel(h, { padded: "sm" }).children(RawPanel(h, state)),
					),
				),
		)
	}
	return Dialog(h, {
		key: `${props.id}-sheet`,
		props: { id: props.id, kind: "sheet", open: props.open, hasTrigger: false },
		onEmit: {
			RequestedClose: () => LogSheetMessage.RequestedCloseSheet(),
			RequestedOpen: () => undefined,
		},
		view: (dialog) =>
			DialogPortal(h, dialog, {
				className: "p-0",
				size: "wide",
				side: "right",
				showCloseButton: false,
				hasDescription: false,
			})?.children(
				DialogTitle(h, "sheet", props.id, "sr-only").children("Log: ", Str.slice(0, 80)(log.body)),
				WithTooltip(h, props, state, {
					before: HeroHeader(h, state, dialog.close(HeroCloseButton(h))),
					content: (tooltip) => [
						MetaStrip(h, state, tooltip),
						showsErrorBanner(log) ? ErrorBanner(h, state, tooltip) : null,
					],
					after: SheetTabs(h, state, props, selectedTabOf(model, props), infrastructure),
				}),
			) ?? View.text(""),
	})
}

/** A sheet nothing was done in yet. */
export const initialSheetModel: LogSheetModel = {
	forLog: "",
	...FRESH,
	tab: "attributes",
	tabSession: "",
	copy: { id: "", status: "idle", generation: 0 },
}

export const LogSheet = LogSheetDef.make({
	init: ($) =>
		$.props.initialTab === undefined
			? initialSheetModel
			: { ...initialSheetModel, tab: $.props.initialTab, tabSession: $.props.session },
	update: {
		RequestedCloseSheet: ($) => $.emit(LogSheetEvents.RequestedClose()),
		SelectedTab: ($, { value }) => $.evolve({ tab: value, tabSession: $.props.session }),
		ClickedShowFullMessage: ($) =>
			forThisLog($.model, $.props, { isHeroExpanded: !perLog($.model, $.props.log).isHeroExpanded }),
		ToggledErrorExpanded: ($) =>
			forThisLog($.model, $.props, { isErrorExpanded: !perLog($.model, $.props.log).isErrorExpanded }),
		// Pressing the chosen scope keeps it, as `onValueChange` ignores an empty value.
		ClickedContextScope: ($, { value, index }) =>
			value === "instance" || value === "service"
				? forThisLog($.model, $.props, { contextScope: value, scopeHighlight: index })
				: $.model,
		PressedContextScopeArrow: ($, { index }) => forThisLog($.model, $.props, { scopeHighlight: index }),
		ClickedLog: ($, { log }) => $.emit(LogSheetEvents.SelectedLog({ log })),
		ClickedCopy: ($, { copyId, text }) => {
			const started = startCopy($.model, copyId)
			return $.evolve({ copy: started.copy }).run(
				WriteSheetClipboard.make({ text, generation: started.generation, copyId }),
			)
		},
		ClickedCopyPermalink: ($, { copyId, path }) => {
			const started = startCopy($.model, copyId)
			return $.evolve({ copy: started.copy }).run(
				WriteSheetPermalink.make({ path, generation: started.generation, copyId }),
			)
		},
		SucceededWriteSheetClipboard: ($, { generation, copyId }) => {
			const toast = LogSheetEvents.Copied({ label: COPY_LABELS.get(copyId), isOk: true })
			return generation === $.model.copy.generation
				? $.evolve({ copy: settled($.model, generation, "copied").copy })
						.run(WaitSheetCopyStatus.make({ generation }))
						.emit(toast)
				: $.emit(toast)
		},
		FailedWriteSheetClipboard: ($, { generation, copyId }) => {
			const toast = LogSheetEvents.Copied({ label: COPY_LABELS.get(copyId), isOk: false })
			return generation === $.model.copy.generation
				? $.evolve({ copy: settled($.model, generation, "error").copy })
						.run(WaitSheetCopyStatus.make({ generation }))
						.emit(toast)
				: $.emit(toast)
		},
		CompletedWaitSheetCopyStatus: ($, { generation }) =>
			generation === $.model.copy.generation
				? $.evolve({ copy: { ...$.model.copy, status: "idle" } })
				: $.model,
		ChoseAttributeFilterInPanel: ($, filter) => $.emit(LogSheetEvents.ChoseAttributeFilter(filter)),
	},
	view: (h, model) => LogSheetBody(h, model, h.props, h.queries, h.slots.infrastructure),
})
