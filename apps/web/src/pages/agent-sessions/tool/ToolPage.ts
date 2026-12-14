// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/agent-sessions/tools/$tool`: one tool's calls, failures and sessions, and an error group in full. */
import { Command, Component, Subscription } from "effect/ui"
import { Html, HtmlSubscription } from "effect/ui/html"
import { writeClipboard } from "@maple/ui/lib/clipboard"
import * as Chart from "@maple/views/charts/chart"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { chartBucketSecondsBetween } from "@maple/views/lib/infra-chart-units"
import { Number as Num, Array as Arr, Effect, Option, Record as Rec, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import * as AsyncData from "@maple/views/data/async-data"
import type { TimeWindow } from "../../../data/time-range"
import { nextSort } from "../../../kit/table-sort"
import { DEFAULT_TOOL_PRESET, toolSelection } from "../../../kit/tools/model"
import type { Selection } from "../../../kit/tools/reads"
import { errorTrendBucket } from "../../../kit/tools/tool-error-display"
import { AppRoute, hrefOf } from "../../../route"
import { appRequestsLayer, Navigate } from "../../../app-requests"
import { reportBreadcrumbs } from "../../../chrome"
import { type AgentWindow, ResolveAgentWindow } from "../../../queries/agent-evals"
import {
	GetAiToolCurrentTotals,
	GetAiToolErrorDetail,
	GetAiToolErrors,
	GetAiToolErrorSamples,
	GetAiToolSessions,
} from "../../../queries/agent-tool"
import { GetAgentFacets, GetAiToolSeries } from "../../../queries/agent-tools"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { AGENT_SESSIONS_CRUMB, RefreshAgentSessions, reloadSpin, resetSearch } from "../Parts"
import { type Search, ToolMessage, ToolModel, ToolProps } from "./messages"
import { currentOf, type ModalKey, occurrencesOf, pagingOf } from "./modal-data"
import { GRID_TOKENS } from "./ToolCharts"
import { rangeOf, ToolPageView } from "./ToolView"

export const CompleteToolReloadSpin = reloadSpin("agent-tool/CompleteReloadSpin", (version) =>
	ToolMessage.CompletedReloadSpin({ version }),
)

/** "Copy link": the page's own URL, which holds the group and its narrowing. */
export const CopyToolErrorLink = Command.make("agent-tool/CopyErrorLink", {}, () =>
	Effect.map(
		Effect.flatMap(
			Effect.sync(() => window.location.href),
			writeClipboard,
		),
		(isCopied) => ToolMessage.CompletedCopyLink({ isCopied }),
	),
)

export const CopyToolErrorArguments = Command.make(
	"agent-tool/CopyErrorArguments",
	{ args: { text: Schema.String } },
	({ text }) =>
		Effect.map(writeClipboard(text), (isCopied) => ToolMessage.CompletedCopyArguments({ isCopied })),
)

/** Brings the opened sample into view in the samples list. */
export const ScrollToolErrorSample = Command.make(
	"agent-tool/ScrollErrorSample",
	{ args: { index: Schema.Number } },
	({ index }) =>
		Effect.as(
			Effect.sync(() =>
				document
					.querySelectorAll('[data-slot="tool-error-sample"]')
					.item(index)
					?.scrollIntoView({ block: "nearest" }),
			),
			Component.noop,
		),
)

type Resolved = AsyncResult.AsyncResult<AgentWindow, unknown>

/** The tool is pinned from the route: a `?tool=` carried in cannot disagree with the page. */
export const selectionOf = (props: ToolProps, window: TimeWindow): Selection => ({
	...toolSelection(props.search, window),
	tool: props.toolName,
	search: undefined,
})

const windowOf = (window: Resolved) => (AsyncResult.isSuccess(window) ? window.value : undefined)

const withWindow = <A>(window: Resolved, f: (resolved: AgentWindow) => A) => {
	const resolved = windowOf(window)
	return Option.getOrUndefined(Option.map(Option.fromUndefinedOr(resolved), f))
}

export const sessionsInputOf = (props: ToolProps, window: TimeWindow) => {
	const selection = selectionOf(props, window)
	return {
		startTime: window.startTime,
		endTime: window.endTime,
		tool: props.toolName,
		service: selection.service,
		env: selection.env,
		model: selection.model,
	}
}

/** The groups of the Errors read in its own order: what the modal opens on and steps through. */
const fingerprintsOf = (
	errors: AsyncResult.AsyncResult<{ data: ReadonlyArray<{ fingerprint: string }> }, unknown>,
) => (AsyncResult.isSuccess(errors) ? Arr.map(errors.value.data, (row) => row.fingerprint) : [])

/** The group the URL opens, once the Errors read holds it: a stale `?error=` opens nothing. */
const openGroupOf = (props: ToolProps, errors: Parameters<typeof fingerprintsOf>[0]) => {
	const error = props.search.error
	return error !== undefined && fingerprintsOf(errors).includes(error) ? error : undefined
}

/** The open group and its narrowing, as one key: a new one starts its samples over. */
export const narrowingOf = (search: Search) =>
	`${search.error ?? ""}|${search.session ?? ""}|${search.variant ?? ""}`

const navigate = (toolName: string, search: Search) =>
	Navigate.make({ url: hrefOf(AppRoute.AgentSessionTool({ toolName, search })), isReplace: false })

const ToolDef = Html.component({
	name: "AgentToolPage",
	props: ToolProps,
	model: ToolModel,
	message: ToolMessage,
	queries: {
		window: {
			query: ResolveAgentWindow,
			args: ({ props, model }) => ({
				startTime: props.search.startTime,
				endTime: props.search.endTime,
				preset: props.search.timePreset ?? DEFAULT_TOOL_PRESET,
				timeZone: props.context.timeZone,
				refreshVersion: model.refreshVersion,
			}),
		},
		series: {
			query: GetAiToolSeries,
			args: ({ props, queries }) =>
				withWindow(queries.window, ({ window }) => {
					const range = rangeOf(window)
					return {
						orgId: props.context.orgId,
						selection: selectionOf(props, window),
						bucketSeconds: chartBucketSecondsBetween(range.startMs, range.endMs),
						isScope: true,
					}
				}),
		},
		totals: {
			query: GetAiToolCurrentTotals,
			args: ({ props, queries }) =>
				withWindow(queries.window, ({ window }) => ({
					orgId: props.context.orgId,
					selection: selectionOf(props, window),
				})),
		},
		errors: {
			query: GetAiToolErrors,
			args: ({ props, queries }) =>
				withWindow(queries.window, ({ window }) => {
					const range = rangeOf(window)
					return {
						orgId: props.context.orgId,
						selection: selectionOf(props, window),
						bucketSeconds: errorTrendBucket(range.startMs, range.endMs).seconds,
					}
				}),
		},
		sessions: {
			query: GetAiToolSessions,
			args: ({ props, queries }) =>
				withWindow(queries.window, ({ window }) => ({
					orgId: props.context.orgId,
					input: sessionsInputOf(props, window),
				})),
		},
		facets: {
			query: GetAgentFacets,
			args: ({ props, queries }) =>
				withWindow(queries.window, ({ window }) => ({
					orgId: props.context.orgId,
					...window,
				})),
		},
		/** The open group's facts, read once the Errors read holds it. */
		detail: {
			query: GetAiToolErrorDetail,
			args: ({ props, queries }) => {
				const fingerprint = openGroupOf(props, queries.errors)
				return Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(fingerprint), (fingerprint) =>
						withWindow(queries.window, ({ window }) => ({
							orgId: props.context.orgId,
							selection: selectionOf(props, window),
							fingerprint,
						})),
					),
				)
			},
		},
		/** The open group's samples: the first page, then each "Load more" cursor. */
		samples: {
			queryMany: GetAiToolErrorSamples,
			args: ({ props, model, queries }) => {
				const fingerprint = openGroupOf(props, queries.errors)
				const resolved = windowOf(queries.window)
				if (fingerprint === undefined || resolved === undefined) return []
				const base = {
					orgId: props.context.orgId,
					selection: selectionOf(props, resolved.window),
					fingerprint,
					session: props.search.session,
					variant: props.search.variant,
				}
				return [
					{ ...base, before: undefined },
					...Arr.map(model.cursors, (before) => ({ ...base, before })),
				]
			},
		},
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: GRID_TOKENS }) },
	},
})

type Queries = Parameters<Parameters<typeof ToolDef.view>[0]>[0]["queries"]

/** A read as the Foldkit page held it, so the views read it as they did. */
const slotOf = <A>(
	result: AsyncResult.AsyncResult<A, LoadFailure>,
): { data: AsyncData.AsyncData<A, LoadFailure> } => ({
	data: AsyncResult.matchWithError(result, {
		onInitial: () => AsyncData.Loading(),
		onError: (error) => AsyncData.Failure({ error }),
		onDefect: (defect) => AsyncData.Failure({ error: toLoadFailure(defect) }),
		onSuccess: ({ value }) =>
			result.waiting ? AsyncData.Refreshing({ data: value }) : AsyncData.Success({ data: value }),
	}),
})

/** The modal's samples pages, newest first, as its views read them. */
const pagesOf = (samples: Queries["samples"]) => Arr.map(samples, (entry) => slotOf(entry.result))

/** An update's `$`, for the modal helpers its handlers share. */
type Impl = Parameters<typeof ToolDef.make>[0]
type Current = Parameters<
	Extract<Impl["update"], { readonly ClickedLoadMore: unknown }>["ClickedLoadMore"]
>[0]

const samplesState = ($: Current) => ({ pages: pagesOf($.queries.samples), selected: $.model.selected })

/** Past the loaded samples: the next page's cursor, or a failed page read again. */
const loadMore = ($: Current) => {
	const pages = pagesOf($.queries.samples)
	const paging = pagingOf({ pages })
	if (paging === "failed") return $.run(RefreshAgentSessions.make({}))
	if (paging !== "more") return $.model
	const cursor = Option.getOrUndefined(
		Option.flatMap(Option.fromUndefinedOr(pages.at(-1)), (page) =>
			Option.flatMap(AsyncData.getData(page.data), (value) => Option.fromUndefinedOr(value.nextCursor)),
		),
	)
	return cursor === undefined ? $.model : $.evolve({ cursors: Arr.append($.model.cursors, cursor) })
}

/** A new sample opens and is scrolled to; past the end loads the next page. */
const select = ($: Current, index: number) => {
	if (index < 0) return $.model
	if (index >= occurrencesOf(samplesState($)).length)
		return pagingOf(samplesState($)) === "more" ? loadMore($) : $.model
	const isSame = index === $.model.selected
	return $.evolve({
		selected: index,
		isSampleClosed: false,
		isFullArguments: isSame ? $.model.isFullArguments : false,
		argumentsCopy: isSame ? $.model.argumentsCopy : "idle",
	}).run(ScrollToolErrorSample.make({ index }))
}

/** ↑/↓ and the header arrows: the next group in the Errors read's order, unnarrowed. */
const step = ($: Current, offset: -1 | 1) => {
	const fingerprints = fingerprintsOf($.queries.errors)
	const index = fingerprints.indexOf($.props.search.error ?? "")
	const next = fingerprints[Num.sum(index, offset)]
	return next === undefined || index === -1
		? $.model
		: $.run(
				navigate($.props.toolName, {
					...$.props.search,
					error: next,
					session: undefined,
					variant: undefined,
				}),
			)
}

/** ↑/↓ step through the groups (only inside the list), j/k through the samples. */
export const modalKeyOf = (key: string, index: number, total: number): ModalKey | undefined => {
	if (key === "ArrowUp" && index > 0) return "StepUp"
	if (key === "ArrowDown" && index >= 0 && index < Num.decrement(total)) return "StepDown"
	if (key === "j") return "OlderSample"
	if (key === "k") return "NewerSample"
	return undefined
}

const FRESH_SAMPLES = {
	cursors: [],
	selected: 0,
	isSampleClosed: false,
	isFullArguments: false,
	argumentsCopy: "idle",
} as const

export const makeToolPage = (initial: Readonly<{ errorsSort?: ToolModel["errorsSort"] | undefined }> = {}) =>
	ToolDef.make({
		init: ($) =>
			$.set({
				refreshVersion: 0,
				isReloading: false,
				errorsSort: initial.errorsSort ?? { key: "calls", dir: "desc" },
				isErrorsExpanded: false,
				charts: {},
				narrowing: narrowingOf($.props.search),
				...FRESH_SAMPLES,
				linkCopy: "idle",
			}),
		update: {
			ClickedReload: ($) => {
				const refreshVersion = Num.increment($.model.refreshVersion)
				return $.evolve({ refreshVersion, isReloading: true })
					.run(RefreshAgentSessions.make({}))
					.run(CompleteToolReloadSpin.make({ version: refreshVersion }))
			},
			CompletedReloadSpin: ($, { version }) =>
				version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
			ClickedResetTimeRange: ($) => $.run(navigate($.props.toolName, resetSearch($.props.search))),
			PickedTimeRange: ($, { patch }) =>
				$.run(navigate($.props.toolName, { ...$.props.search, ...patch })),
			RejectedTimeRange: ($) => $.model,
			ToggledFailingOnly: ($) =>
				$.run(
					navigate($.props.toolName, {
						...$.props.search,
						failing: $.props.search.failing === true ? undefined : true,
					}),
				),
			RemovedModelChip: ($) =>
				$.run(navigate($.props.toolName, { ...$.props.search, model: undefined })),
			// Opening another group drops the session and variant the last one was narrowed to.
			ClickedErrorRow: ($, { fingerprint }) =>
				$.run(
					navigate($.props.toolName, {
						...$.props.search,
						error: fingerprint,
						session: undefined,
						variant: undefined,
					}),
				),
			ClickedErrorsSort: ($, { key }) => $.evolve({ errorsSort: nextSort($.model.errorsSort, key) }),
			ToggledErrorsExpanded: ($) => $.evolve({ isErrorsExpanded: !$.model.isErrorsExpanded }),
			PickedFacet: ($, { facet, value }) =>
				$.run(navigate($.props.toolName, { ...$.props.search, [facet]: value })),
			GotChartMessage: ($, { chartId, message }) =>
				$.evolve({
					charts: Rec.set(
						$.model.charts,
						chartId,
						Chart.update(
							Option.getOrElse(Rec.get($.model.charts, chartId), () => Chart.init()),
							message,
						),
					),
				}),
			ClickedLoadMore: ($) => loadMore($),
			ClickedSample: ($, { index }) =>
				index === currentOf({ pages: pagesOf($.queries.samples), selected: $.model.selected })
					? $.evolve({ isSampleClosed: !$.model.isSampleClosed })
					: select($, index),
			PressedModalKey: ($, { key }) => {
				const current = currentOf({ pages: pagesOf($.queries.samples), selected: $.model.selected })
				switch (key) {
					case "StepUp":
						return step($, -1)
					case "StepDown":
						return step($, 1)
					case "OlderSample":
						return select($, Num.increment(current))
					case "NewerSample":
						return select($, Num.decrement(current))
				}
			},
			ClickedStep: ($, { offset }) => step($, offset),
			ClickedVariant: ($, { variant }) =>
				$.run(navigate($.props.toolName, { ...$.props.search, variant })),
			ClickedSession: ($, { session }) =>
				$.run(navigate($.props.toolName, { ...$.props.search, session })),
			// Closing drops the group and its narrowing from the URL; the dialog follows the URL.
			ClickedClose: ($) =>
				$.run(
					navigate($.props.toolName, {
						...$.props.search,
						error: undefined,
						session: undefined,
						variant: undefined,
					}),
				),
			ClickedCopyLink: ($) => $.run(CopyToolErrorLink.make({})),
			CompletedCopyLink: ($, { isCopied }) => $.evolve({ linkCopy: isCopied ? "copied" : "failed" }),
			ClickedCopyArguments: ($, { text }) => $.run(CopyToolErrorArguments.make({ text })),
			CompletedCopyArguments: ($, { isCopied }) =>
				$.evolve({ argumentsCopy: isCopied ? "copied" : "failed" }),
			ToggledFullArguments: ($) => $.evolve({ isFullArguments: !$.model.isFullArguments }),
			ReadNarrowing: ($, { narrowing }) =>
				narrowing === $.model.narrowing ? $.model : $.evolve({ narrowing, ...FRESH_SAMPLES }),
		},
		subscriptions: ($) => {
			const fingerprints = fingerprintsOf($.queries.errors)
			const index = fingerprints.indexOf(openGroupOf($.props, $.queries.errors) ?? "")
			return [
				reportBreadcrumbs([
					AGENT_SESSIONS_CRUMB,
					{ label: "Tools", href: "/agent-sessions/tools" },
					{ label: $.props.toolName },
				]),
				Subscription.make("agent-tool-narrowing", narrowingOf($.props.search), (narrowing) =>
					Stream.make(ToolMessage.ReadNarrowing({ narrowing })),
				),
				index >= 0 &&
					HtmlSubscription.onDocument(
						"keydown",
						({ key, editable, meta, ctrl, alt }) => {
							if (editable || meta || ctrl || alt) return undefined
							const modalKey = modalKeyOf(key, index, fingerprints.length)
							return Option.getOrUndefined(
								Option.map(Option.fromUndefinedOr(modalKey), (modalKey) =>
									ToolMessage.PressedModalKey({ key: modalKey }),
								),
							)
						},
						{ preventDefault: true },
					),
			]
		},
		view: (h, model) => {
			const { props, queries } = h
			const resolved = windowOf(queries.window)
			return ToolPageView(
				h,
				{
					toolName: props.toolName,
					search: props.search,
					window: resolved?.window ?? null,
					nowMs: resolved?.nowMs ?? 0,
					series: slotOf(queries.series),
					totals: slotOf(queries.totals),
					errors: slotOf(queries.errors),
					sessions: slotOf(queries.sessions),
					facets: slotOf(queries.facets),
					charts: model.charts,
					themeColors: AsyncResult.isSuccess(queries.themeColors)
						? queries.themeColors.value
						: null,
					isChartReady:
						AsyncResult.isSuccess(queries.chartRuntime) ||
						AsyncResult.isFailure(queries.chartRuntime),
					isReloading: model.isReloading,
					errorsSort: model.errorsSort,
					isErrorsExpanded: model.isErrorsExpanded,
					errorModal: {
						fingerprint: openGroupOf(props, queries.errors) ?? null,
						detail: slotOf(queries.detail),
						pages: pagesOf(queries.samples),
						selected: model.selected,
						isSampleClosed: model.isSampleClosed,
						linkCopy: model.linkCopy,
						isFullArguments: model.isFullArguments,
						argumentsCopy: model.argumentsCopy,
					},
				},
				props.context.timeZone,
			)
		},
	})

export const ToolPageNoDeps = makeToolPage()

export const toolLayers = [
	ResolveAgentWindow.layer,
	GetAiToolSeries.layer,
	GetAiToolCurrentTotals.layer,
	GetAiToolErrors.layer,
	GetAiToolSessions.layer,
	GetAgentFacets.layer,
	GetAiToolErrorDetail.layer,
	GetAiToolErrorSamples.layer,
	LoadChartRuntime.layer,
	ReadThemeColors.layer,
	RefreshAgentSessions.layer,
	...appRequestsLayer,
] as const

export const ToolPage = ToolPageNoDeps.pipe(Component.provide(toolLayers))
