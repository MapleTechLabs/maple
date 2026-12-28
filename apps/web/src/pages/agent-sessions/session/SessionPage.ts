/** `/agent-sessions/$sessionId`: one session's Overview, Traces, Flow and Transcript views. */
import { Command, Component, Subscription } from "effect/ui"
import { Html, HtmlSubscription } from "effect/ui/html"
import { breadcrumbSessionId, buildBackToSessionsHref, resolveWindow } from "@maple/agent-sessions"
import { AI_EVALUATION_SESSION_MAX_TRACES, AI_EVALUATION_SESSION_SCORES_TAIL_MS } from "@maple/domain/http"
import { formatWarehouseDateTime } from "@maple/query-client"
import { writeClipboard } from "@maple/ui/lib/clipboard"
import { isDialogOpen } from "@maple/ui/lib/keyboard"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { afterCopyStatusHold } from "@maple/views/kit/copy-button.helpers"
import { Number as Num, Array as Arr, Duration, Effect, Option, Schema, Stream, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { RefreshAgentSessions } from "../Parts"
import { detectionKey } from "../model/kit/detected-models"
import { AppRoute, hrefOf } from "../../../route"
import { appRequestsLayer, Navigate } from "../../../app-requests"
import { reportBreadcrumbs } from "../../../chrome"
import { DetectAgentModels } from "../../../queries/agent-sessions-list"
import {
	GetAgentSessionFirstPage,
	GetAgentSessionMorePage,
	GetAgentSessionScores,
	GetAgentSessionTotals,
	ResolveAgentSessionClock,
	SESSION_TOO_LARGE_TAG,
	type MorePageArgs,
	type SessionArgs,
	type SessionTotals,
	type SpansPage,
} from "../../../queries/agent-session"
import type { LoadFailure } from "@maple/views/data/load-failure"
import {
	afterFailed,
	afterLanded,
	type LandedPage,
	retried,
	type SessionData,
	sessionDataOf,
	startedDrain,
	viewOf,
} from "./data"
import {
	type ListsState,
	type Search,
	SessionMessage as Msg,
	SessionModel,
	SessionProps,
	type SessionView,
} from "./messages"
import { landed, listsOf, moveCursor, type SpanKey } from "./navigation"
import { landingOf } from "./Panels"
import { SessionPageView } from "./SessionView"
import { waterfallRowsOf } from "./waterfall-rows"
import { emptyWindow } from "../model/kit/virtualize"
import { SpanId, TraceId } from "@maple/domain"
import {
	LOG_LIMIT,
	SpanDetailQuery,
	SpanLogsQuery,
	SpanQueriesLayer,
} from "@maple/views/kit/traces/SpanQueries"
import { ParseSessionMarkdown } from "../../../queries/agent-session"
import { bodyUpdate, forSpan } from "./popover-update"
import * as Canvas from "@maple/views/service-map/xyflow/canvas"
import { flowLanesOf } from "./Flow"
import { MAX_ZOOM, MIN_ZOOM } from "./flow-layout"
import { activeTab, popoverKeyOf, popoverSpanOf } from "./SpanPopover"
import { popoverMarkdown } from "./SpanPopoverMessages"
import { transcriptMarkdown, transcriptRows } from "./transcript-rows"
import { freshSpanPanel } from "./messages"
import { spanMessages } from "@maple/agent-sessions"

const argsOf = (props: SessionProps): SessionArgs => ({
	orgId: props.context.orgId,
	sessionId: props.sessionId,
	window: resolveWindow(props.search.t, props.search.end) ?? null,
})

/** The first page read's identity: a new one starts the drain over. */
export const readKeyOf = (args: SessionArgs) =>
	`${args.sessionId}|${args.window?.startTime ?? ""}|${args.window?.endTime ?? ""}`

/** One background request's identity within the drain. */
const requestKeyOf = (args: MorePageArgs) =>
	`${readKeyOf(args)}|${args.scope}|${args.after.timestamp}|${args.after.spanId}|${args.limit}|${args.attempt}`

const TRACE_ID = /^[0-9a-f]{32}$/

/** The scores read over the session's loaded traces (at most the read's cap); none without one. */
const scoresArgsOf = (
	props: SessionProps,
	data: SessionData,
	startMs: number,
	endMs: number,
	attempt: number,
) => {
	const traceIds = Arr.take(
		Arr.filter(Arr.dedupe(Arr.map(data.spans, (span) => span.traceId)), (id) => TRACE_ID.test(id)),
		AI_EVALUATION_SESSION_MAX_TRACES,
	)
	if (traceIds.length === 0 || !Number.isFinite(startMs) || !Number.isFinite(endMs)) return undefined
	return {
		orgId: props.context.orgId,
		sessionId: props.sessionId,
		window: {
			startTime: formatWarehouseDateTime(startMs),
			endTime: formatWarehouseDateTime(Num.sum(endMs, AI_EVALUATION_SESSION_SCORES_TAIL_MS)),
		},
		traceIds,
		attempt,
	}
}

const decodeTraceId = Schema.decodeUnknownOption(TraceId)
const decodeSpanId = Schema.decodeUnknownOption(SpanId)

/** The popover's span and the tab it shows, once the session is in and a view that draws it has `?span=`. */
const popoverOf = (props: SessionProps, model: SessionModel, queries: FirstQueries) => {
	const data = dataOf(queries, model)
	const found = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(data), (data) => popoverSpanOf(props.search, data)),
	)
	if (data === undefined || found === undefined) return undefined
	const tab = activeTab(model.spanTab, found.span, data.toolResults)
	const ids = Option.all({
		traceId: decodeTraceId(found.span.traceId),
		spanId: decodeSpanId(found.span.spanId),
	})
	return { span: found.span, tab, ids: Option.getOrUndefined(ids) }
}

/** Every markdown body on the page now, for the parse queries. */
const markdownTexts = (props: SessionProps, model: SessionModel, queries: FirstQueries) => {
	const data = dataOf(queries, model)
	if (data !== undefined && viewOf(props.search.view) === "transcript")
		return transcriptMarkdown(model.openRows, transcriptRows(model, data))
	const open = popoverOf(props, model, queries)
	return open === undefined || open.tab !== "messages"
		? []
		: popoverMarkdown(model.openRows, spanMessages(open.span), popoverKeyOf(open.span.spanId))
}

export const SessionDef = Html.component({
	name: "AgentSessionPage",
	props: SessionProps,
	model: SessionModel,
	message: Msg,
	queries: {
		clock: {
			query: ResolveAgentSessionClock,
			args: ({ props }) => ({ sessionId: props.sessionId }),
			onChange: (result) => (AsyncResult.isSuccess(result) ? Msg.LandedClock() : undefined),
		},
		first: {
			query: GetAgentSessionFirstPage,
			args: ({ props }) => argsOf(props),
			onChange: (result) =>
				AsyncResult.isSuccess(result) && !result.waiting
					? Msg.LandedFirstPage({ nextCursor: result.value.nextCursor })
					: undefined,
		},
		/** The background pages, in the drain's order; only the last one is ever in flight. */
		more: {
			queryMany: GetAgentSessionMorePage,
			args: ({ props, model }) => {
				const args = argsOf(props)
				return model.more.key === readKeyOf(args)
					? Arr.map(model.more.requests, (request) => ({ ...args, ...request }))
					: []
			},
			onChange: (results, changes) => {
				const index = Num.decrement(results.length)
				const last = results[index]
				if (
					last === undefined ||
					!Arr.some(changes, (change) => requestKeyOf(change.args) === requestKeyOf(last.args))
				)
					return undefined
				const key = readKeyOf(last.args)
				if (AsyncResult.isSuccess(last.result))
					return Msg.LandedMorePage({ key, index, nextCursor: last.result.value.nextCursor })
				if (AsyncResult.isFailure(last.result)) {
					const error = AsyncResult.error(last.result)
					const isTooLarge = error._tag === "Some" && error.value._tag === SESSION_TOO_LARGE_TAG
					return Msg.FailedMorePage({ key, index, isTooLarge })
				}
				return undefined
			},
		},
		totals: {
			query: GetAgentSessionTotals,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.first) && queries.first.value.nextCursor !== null
					? argsOf(props)
					: undefined,
			onChange: (result) => (AsyncResult.isSuccess(result) ? Msg.LandedTotals() : undefined),
		},
		/** The eval scores on the loaded traces, once the drain is done (`llmEvals` orgs only). */
		scores: {
			query: GetAgentSessionScores,
			args: ({ props, model, queries }) => {
				const data = dataOf(queries, model)
				if (data === undefined || props.context.hasLlmEvals !== true) return undefined
				if (data.progress !== undefined && model.more.status === "loading") return undefined
				const { startMs, endMs } = boundsOf(data, totalsOf(queries))
				return scoresArgsOf(props, data, startMs, endMs, model.scoresAttempt)
			},
		},
		/** The open span's full attributes, once its Details tab shows. */
		spanDetail: {
			query: SpanDetailQuery,
			args: ({ props, model, queries }) => {
				const open = popoverOf(props, model, queries)
				if (open === undefined || open.tab !== "details" || open.ids === undefined) return undefined
				return {
					...open.ids,
					timestamp: open.span.timestamp,
					readsCache: false,
					refreshKey: String(
						model.spanPanel.spanId === open.span.spanId ? model.spanPanel.detailAttempt : 0,
					),
				}
			},
		},
		/** The open span's logs, once its Logs tab shows. */
		spanLogs: {
			query: SpanLogsQuery,
			args: ({ props, model, queries }) => {
				const open = popoverOf(props, model, queries)
				if (open === undefined || open.tab !== "logs" || open.ids === undefined) return undefined
				return {
					...open.ids,
					startTime: open.span.timestamp,
					durationMs: open.span.durationMs,
					limit: LOG_LIMIT,
					readsCache: false,
					refreshKey: "",
				}
			},
		},
		/** The markdown bodies on the page, each parsed once. */
		markdown: {
			queryMany: ParseSessionMarkdown,
			args: ({ props, model, queries }) =>
				Arr.map(Arr.dedupe(markdownTexts(props, model, queries)), (text) => ({ text })),
		},
		/** The catalog's answer for the session's models, for the views that draw model marks. */
		detect: {
			query: DetectAgentModels,
			args: ({ props, model, queries }) => {
				const view = viewOf(props.search.view)
				const data = dataOf(queries, model)
				return data === undefined || (view !== "overview" && view !== "trace")
					? undefined
					: { key: detectionKey(Arr.map(data.summary.models, (usage) => usage.model)) }
			},
		},
	},
})

export type SessionQueries = Parameters<Parameters<typeof SessionDef.view>[0]>[0]["queries"]

type Read<A> = AsyncResult.AsyncResult<A, LoadFailure>
type FirstQueries = Readonly<{
	first: Read<SpansPage>
	more: ReadonlyArray<Readonly<{ args: MorePageArgs; result: Read<SpansPage> }>>
}>

/** The background pages landed so far, in order, with their scopes. */
const landedOf = (more: FirstQueries["more"]): ReadonlyArray<LandedPage> =>
	Arr.flatMap(more, (entry) =>
		AsyncResult.isSuccess(entry.result) ? [{ scope: entry.args.scope, page: entry.result.value }] : [],
	)

/** What every view reads, once the first page is in. */
export const dataOf = (queries: FirstQueries, model: SessionModel): SessionData | undefined =>
	AsyncResult.isSuccess(queries.first)
		? sessionDataOf(queries.first.value, landedOf(queries.more), model.more.status)
		: undefined

const totalsOf = (queries: Readonly<{ totals: Read<SessionTotals> }>): SessionTotals | undefined =>
	AsyncResult.isSuccess(queries.totals) ? queries.totals.value : undefined

/** The session's bounds: the totals' for a large session once read, the loaded spans' otherwise. */
const boundsOf = (
	data: SessionData,
	totals: SessionTotals | undefined,
): Readonly<{ startMs: number; endMs: number }> => ({
	startMs: totals?.startTime === undefined ? data.summary.startMs : toEpochMs(totals.startTime),
	endMs: totals?.endTime === undefined ? data.summary.endMs : toEpochMs(totals.endTime),
})

export const CopySessionId = Command.make(
	"agent-session/CopyId",
	{ args: { text: Schema.String } },
	({ text }) => Effect.map(writeClipboard(text), (isCopied) => Msg.CompletedCopyId({ isCopied })),
)

/** The id's check (or cross) holds 2s, then the id shows its copy glyph again. */
export const WaitSessionCopyHold = Command.make(
	"agent-session/WaitCopyHold",
	{ args: { generation: Schema.Number } },
	({ generation }) => afterCopyStatusHold(Msg.ElapsedCopyHold({ generation })),
)

/** "Check the Tools section": brings the Overview's ledger into view. */
export const ScrollSessionToTools = Command.make("agent-session/ScrollToTools", {}, () =>
	Effect.as(
		Effect.sync(() =>
			document
				.querySelector("[data-session-tools]")
				?.scrollIntoView({ behavior: "auto", block: "start" }),
		),
		Component.noop,
	),
)

/** The search string the route renders, for the back-to-list crumb. */
export const searchStrOf = (sessionId: string, search: Search): string => {
	const href = hrefOf(AppRoute.AgentSession({ sessionId, search }))
	return Option.match(Str.indexOf("?")(href), { onNone: () => "", onSome: (at) => Str.slice(at)(href) })
}

const sessionHref = (sessionId: string, search: Search) =>
	hrefOf(AppRoute.AgentSession({ sessionId, search }))

type Impl = Parameters<typeof SessionDef.make>[0]
export type Current = Parameters<
	Extract<Impl["update"], { readonly LandedTotals: unknown }>["LandedTotals"]
>[0]

/** A session whose last span is this recent may go on: nothing marks its end, and a turn can wait hours. */
const STILL_WRITING_MS = Duration.toMillis(Duration.days(1))

/** The link's bounds stamped into the URL once the session's are known: a reload reads the same window. */
const stamp = ($: Current, model: SessionModel) => {
	const data = dataOf($.queries, model)
	const totals = totalsOf($.queries)
	if (data === undefined || data.spans.length === 0 || $.props.search.t !== undefined) return model
	if (data.progress !== undefined && totals === undefined) return model
	const { startMs, endMs } = boundsOf(data, totals)
	// A session still writing has no end yet: a stamped one would hide what comes next from a reload.
	const { clock } = $.queries
	if (!AsyncResult.isSuccess(clock) || Num.subtract(clock.value.nowMs, endMs) < STILL_WRITING_MS)
		return model
	const url = sessionHref($.props.sessionId, {
		...$.props.search,
		t: formatWarehouseDateTime(startMs),
		end: formatWarehouseDateTime(endMs),
	})
	return model.stamped === url
		? model
		: $.set({ ...model, stamped: url }).run(Navigate.make({ url, isReplace: true }))
}

/** A step of the drain, at the position it answers; a stale or dropped page changes nothing. */
const stepDrain = (
	$: Current,
	key: string,
	index: number,
	next: (more: SessionModel["more"]) => SessionModel["more"],
) => {
	const { more } = $.model
	if (key !== more.key || index !== Num.decrement(more.requests.length) || more.status !== "loading")
		return $.model
	return stamp($, { ...$.model, more: next(more) })
}

const navigate = ($: Current, search: Search, isReplace: boolean) =>
	Navigate.make({ url: sessionHref($.props.sessionId, search), isReplace })

/** Opening a span is a step Back may undo; moving the popover or closing it is not. */
const selectSpan = ($: Current, spanId: string | undefined, patch: Partial<SessionModel> = {}) =>
	$.evolve({ revealedSpanId: null, ...forSpan($.model, spanId), ...patch }).run(
		navigate($, { ...$.props.search, span: spanId }, $.props.search.span !== undefined),
	)

/** The open view's lists, a fresh start when the model kept another view's. */
const listsHere = ($: Current) => listsOf($.model.lists, viewOf($.props.search.view))

const evolveLists = ($: Current, f: (lists: ListsState) => ListsState) => $.evolve({ lists: f(listsHere($)) })

const pressedSpanKey = ($: Current, key: SpanKey) => {
	const data = dataOf($.queries, $.model)
	const lists = listsHere($)
	switch (key) {
		case "Next":
		case "Previous":
			return data === undefined
				? $.model
				: $.evolve({
						lists: moveCursor(lists, waterfallRowsOf($.model, data), key === "Next" ? 1 : -1),
					})
		case "Open":
			return lists.focusedSpanId === null ? $.model : selectSpan($, lists.focusedSpanId)
		case "Escape":
			return $.props.search.span !== undefined
				? selectSpan($, undefined)
				: $.evolve({ lists: { ...lists, focusedSpanId: null } })
	}
}

const pickView = ($: Current, view: string) =>
	view === viewOf($.props.search.view)
		? $.model
		: $.evolve({ revealedSpanId: null, isFlowRelaid: false }).run(
				navigate($, { ...$.props.search, view }, false),
			)

/** A filter change lays the open flow out again. */
const isFlowOpen = ($: Current) => viewOf($.props.search.view) === "flow"

const toggledIn = (values: ReadonlyArray<string>, value: string): ReadonlyArray<string> =>
	values.includes(value) ? Arr.filter(values, (candidate) => candidate !== value) : [...values, value]

const VIEW_KEYS = new Map<string, SessionView>([
	["1", "overview"],
	["2", "trace"],
	["3", "flow"],
	["4", "transcript"],
])

const SPAN_KEYS = new Map<string, SpanKey>([
	["j", "Next"],
	["J", "Next"],
	["ArrowDown", "Next"],
	["k", "Previous"],
	["K", "Previous"],
	["ArrowUp", "Previous"],
	["Enter", "Open"],
	["Escape", "Escape"],
])

const isInteractiveTarget = (target: unknown): boolean =>
	target instanceof HTMLElement &&
	target.closest("button, a, [role='button'], [role='menuitem'], [role='option']") !== null

/** The page's Model on entry, from the link's search. */
export const initialSessionModel = (search: Search): SessionModel => ({
	query: search.tool ?? "",
	options: {
		agentSpansOnly: true,
		collapseIdle: true,
		mergeRepeats: false,
		showThinking: true,
		showPayloads: false,
	},
	isDisplayOpen: false,
	collapsedTurns: [],
	openRows: [],
	checksChoice: { passed: null, skipped: null },
	ledgerOpen: null,
	revealedSpanId: null,
	copy: { status: "idle", generation: 0 },
	more: { key: "", firstCursor: null, requests: [], status: "loading" },
	scoresAttempt: 0,
	stamped: null,
	clampedBodies: [],
	payloadCopy: { key: null, status: "idle", generation: 0 },
	codeCopy: { code: null, generation: 0 },
	spanTab: null,
	spanPanel: freshSpanPanel(search.span ?? null),
	flowCanvas: Canvas.init({ minZoom: MIN_ZOOM, maxZoom: MAX_ZOOM, fitOnInit: Option.none() }),
	isFlowRelaid: false,
	lists: listsOf(
		{
			view: "",
			waterfallWindow: emptyWindow,
			transcriptWindow: emptyWindow,
			focusedSpanId: null,
			scroll: null,
			landed: false,
		},
		viewOf(search.view),
	),
})

export const makeSessionPage = () =>
	SessionDef.make({
		init: ($) => $.set(initialSessionModel($.props.search)),
		update: {
			LandedFirstPage: ($, { nextCursor }) => {
				const key = readKeyOf(argsOf($.props))
				return stamp(
					$,
					$.model.more.key === key ? $.model : { ...$.model, more: startedDrain(key, nextCursor) },
				)
			},
			LandedMorePage: ($, { key, index, nextCursor }) =>
				stepDrain($, key, index, (more) => afterLanded(more, nextCursor)),
			FailedMorePage: ($, { key, index, isTooLarge }) =>
				stepDrain($, key, index, (more) => afterFailed(more, isTooLarge)),
			LandedTotals: ($) => stamp($, $.model),
			LandedClock: ($) => stamp($, $.model),
			ClickedRetrySession: ($) => $.run(RefreshAgentSessions.make({})),
			ClickedRetryLoad: ($) => $.evolve({ more: retried($.model.more) }),
			ClickedRetryScores: ($) => $.evolve({ scoresAttempt: Num.increment($.model.scoresAttempt) }),
			PickedView: ($, { view }) => pickView($, view),
			PressedViewKey: ($, { view }) => pickView($, view),
			ChangedDisplayOpen: ($, { open }) => $.evolve({ isDisplayOpen: open }),
			ChangedQuery: ($, { value }) => $.evolve({ query: value, isFlowRelaid: isFlowOpen($) }),
			ClickedClearFilters: ($) =>
				$.evolve({
					query: "",
					options: { ...$.model.options, agentSpansOnly: false },
					isFlowRelaid: isFlowOpen($),
				}),
			ToggledOption: ($, { option }) =>
				$.evolve({
					options: { ...$.model.options, [option]: !$.model.options[option] },
					isFlowRelaid: isFlowOpen($),
				}),
			GotFlowCanvasMessage: ($, { message }) => {
				const data = dataOf($.queries, $.model)
				const positions =
					data === undefined
						? []
						: Arr.flatMap(flowLanesOf($.model, data), (lane) =>
								Arr.map(lane.nodes, (node) => ({
									id: node.key,
									position: { x: node.x, y: node.y },
								})),
							)
				return $.evolve({ flowCanvas: Canvas.update($.model.flowCanvas, message, positions) })
			},
			// "Top of the session at 1:1": a reset rather than a fit, which clamps unpredictably.
			ClickedResetFlowView: ($) =>
				$.evolve({ flowCanvas: { ...$.model.flowCanvas, viewport: { x: 0, y: 0, zoom: 1 } } }),
			ToggledTurn: ($, { turnId }) =>
				$.evolve({ collapsedTurns: toggledIn($.model.collapsedTurns, turnId) }),
			ToggledRow: ($, { key }) => $.evolve({ openRows: toggledIn($.model.openRows, key) }),
			ClickedSpan: ($, { spanId }) => selectSpan($, spanId),
			ToggledChecks: ($, { which, isOpen }) =>
				$.evolve({ checksChoice: { ...$.model.checksChoice, [which]: isOpen } }),
			ToggledLedgerTool: ($, { name }) =>
				$.evolve({ ledgerOpen: $.model.ledgerOpen === name ? null : name }),
			ClickedOpenTools: ($) => $.run(ScrollSessionToTools.make({})),
			ClickedCopyId: ($, { text }) =>
				$.evolve({
					copy: { ...$.model.copy, generation: Num.increment($.model.copy.generation) },
				}).run(CopySessionId.make({ text })),
			CompletedCopyId: ($, { isCopied }) =>
				$.evolve({ copy: { ...$.model.copy, status: isCopied ? "copied" : "error" } }).run(
					WaitSessionCopyHold.make({ generation: $.model.copy.generation }),
				),
			ChangedWaterfallWindow: ($, { window }) =>
				evolveLists($, (lists) => ({ ...lists, waterfallWindow: window })),
			ChangedTranscriptWindow: ($, { window }) =>
				evolveLists($, (lists) => ({ ...lists, transcriptWindow: window })),
			ClickedWaterfallSpan: ($, { spanId }) =>
				selectSpan($, $.props.search.span === spanId ? undefined : spanId, {
					lists: { ...listsHere($), focusedSpanId: spanId },
				}),
			PressedSpanKey: ($, { key }) => pressedSpanKey($, key),
			SpentLanding: ($, { view, spanId }) => {
				const data = dataOf($.queries, $.model)
				if (data === undefined || view !== viewOf($.props.search.view)) return $.model
				const landing = landingOf({ model: $.model, props: $.props, data }, view)
				return landing === undefined || landing.spanId !== spanId
					? $.model
					: $.evolve({ lists: landed(listsHere($), landing, view === "trace") })
			},
			...bodyUpdate,
			ClickedCloseSpan: ($) => selectSpan($, undefined),
			ClickedOpenInTraceView: ($) => {
				const search = { ...$.props.search, span: undefined }
				return $.evolve({ revealedSpanId: $.props.search.span ?? null }).run(
					navigate($, { ...search, view: "trace" }, false),
				)
			},
			ElapsedCopyHold: ($, { generation }) =>
				generation === $.model.copy.generation
					? $.evolve({ copy: { status: "idle", generation } })
					: $.model,
		},
		subscriptions: ($) => {
			const first = $.queries.first
			const hasViews = AsyncResult.isSuccess(first) && first.value.data.length > 0
			const last = AsyncResult.isSuccess(first)
				? first.value.data.length === 0
					? "Not found"
					: breadcrumbSessionId($.props.sessionId)
				: AsyncResult.isFailure(first)
					? "Error"
					: "Loading…"
			const view = viewOf($.props.search.view)
			const data = dataOf($.queries, $.model)
			const landing = Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(data), (data) =>
					landingOf({ model: $.model, props: $.props, data }, view),
				),
			)
			const isWaterfall = view === "trace" && hasViews
			return [
				// The landing the view drew becomes the view's own cursor and scroll.
				landing !== undefined &&
					Subscription.make(
						"agent-session-landing",
						`${view}|${landing.spanId}|${landing.index}`,
						() =>
							Stream.make(
								Msg.SpentLanding({ view, spanId: landing.spanId, index: landing.index }),
							),
					),
				// The waterfall's keyboard span cursor: suspended while a dialog owns the keyboard. It listens in the
				// capture phase: one document listener per event and phase, and the view keys hold the bubble one.
				isWaterfall &&
					HtmlSubscription.onDocument(
						"keydown",
						({ key, editable, meta, ctrl, alt, shift }) => {
							const spanKey = SPAN_KEYS.get(key)
							if (spanKey === undefined || meta || ctrl || alt || editable || isDialogOpen())
								return undefined
							if ((spanKey === "Next" || spanKey === "Previous") && shift) return undefined
							// A keydown lands on the focused element: Enter on a control is the control's.
							if (spanKey === "Open" && isInteractiveTarget(document.activeElement))
								return undefined
							return Msg.PressedSpanKey({ key: spanKey })
						},
						{ capture: true },
					),
				reportBreadcrumbs([
					{
						label: "Agent sessions",
						href: buildBackToSessionsHref(searchStrOf($.props.sessionId, $.props.search)),
					},
					{ label: last },
				]),
				// The `session.view*` hotkeys: 1/2/3/4 switch views, once the views are on the page.
				hasViews &&
					HtmlSubscription.onDocument(
						"keydown",
						({ key, editable, meta, ctrl, alt, shift }) => {
							const view = VIEW_KEYS.get(key)
							if (
								view === undefined ||
								editable ||
								meta ||
								ctrl ||
								alt ||
								shift ||
								isDialogOpen()
							)
								return undefined
							return Msg.PressedViewKey({ view })
						},
						{ preventDefault: true },
					),
			]
		},
		view: (h, model) => SessionPageView(h, { model, props: h.props, queries: h.queries }),
	})

export const SessionPageNoDeps = makeSessionPage()

export const sessionLayers = [
	ResolveAgentSessionClock.layer,
	GetAgentSessionFirstPage.layer,
	GetAgentSessionMorePage.layer,
	GetAgentSessionTotals.layer,
	GetAgentSessionScores.layer,
	DetectAgentModels.layer,
	RefreshAgentSessions.layer,
	SpanQueriesLayer,
	ParseSessionMarkdown.layer,
	...appRequestsLayer,
] as const

export const SessionPage = SessionPageNoDeps.pipe(Component.provide(sessionLayers))
