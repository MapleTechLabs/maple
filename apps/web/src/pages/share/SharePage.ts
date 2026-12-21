/**
 * `/share/$token`: a public dashboard or chart, outside the shell. The token resolves through a
 * query; the page measures its tiles and sends what changed in batches of four, one in flight.
 */
import { Command, Component, Subscription, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { encodeJson } from "@maple/views/data/request-key"
import type { ChartRuntime } from "@maple/views/charts/chart-runtime"
import { Duration, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { pollTicks } from "../../data/poll"
import { WIDGET_CHART_TOKENS } from "../dashboards/kit/chart-tokens"
import { localSectionView, withActiveTab, withSectionCollapsed } from "../dashboards/kit/section-view-state"
import { AppRoute, hrefOf } from "../../route"
import { appRequestsLayer, Navigate } from "../../app-requests"
import { reportBreadcrumbs } from "../../chrome"
import { LoadChartRuntime, ReadThemeColors } from "../../queries/chart-env"
import { ResolveShareLink } from "../../queries/share"
import {
	entryModel,
	ShareMessage,
	type ShareModel,
	ShareModel as ShareModelSchema,
	ShareProps,
	type ShareSearchValue,
	type SharedDashboard,
} from "./def"
import {
	completeBatch,
	type FlushInputs,
	flush,
	refreshSecondsOf,
	reload,
	resolveShareWindow,
	shareTimeZoneOf,
	type Step,
} from "./logic"
import {
	ApplyShareAppearance,
	FetchBatch,
	GoToSignIn,
	ReadFrame,
	ReadReloadClock,
	ReadShareClock,
	RetryShareLink,
	WaitFlushFrame,
} from "./messages"
import { EmbedShell, ErrorCard, NotEmbeddableCard, ShareBody, ShareSkeleton, Shell } from "./view"

export const ShareDef = Html.component({
	name: "SharePage",
	props: ShareProps,
	model: ShareModelSchema,
	message: ShareMessage,
	queries: {
		share: { query: ResolveShareLink, args: ({ props }) => ({ token: props.token }) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: WIDGET_CHART_TOKENS }) },
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
	},
})

type Impl = Parameters<typeof ShareDef.make>[0]
type Queries = Parameters<Impl["view"]>[0]["queries"]

/** The resolved board, once the token answered with one. */
export const shareOf = (queries: Pick<Queries, "share">): SharedDashboard | null =>
	AsyncResult.isSuccess(queries.share) && queries.share.value._tag === "Ready"
		? queries.share.value.share
		: null

const chartRuntimeOf = (queries: Queries): ChartRuntime =>
	AsyncResult.isSuccess(queries.chartRuntime)
		? { _tag: "Ready" }
		: AsyncResult.isFailure(queries.chartRuntime)
			? { _tag: "Failed", reason: "The chart library could not load" }
			: { _tag: "Loading" }

/** What the appearance mount changes: a `?theme=` override, an embed's backdrop, or nothing. */
export const appearanceOf = (search: ShareSearchValue): { theme: string | null; isEmbed: boolean } | null => {
	const theme = search.theme === "light" || search.theme === "dark" ? search.theme : null
	const isEmbed = search.embed === true
	return theme === null && !isEmbed ? null : { theme, isEmbed }
}

type Update = Extract<Impl["update"], { readonly ClickedReload: unknown }>
type Dollar = Parameters<Update["ClickedReload"]>[0]

const inputsOf = ($: Dollar): FlushInputs => ({
	token: $.props.token,
	search: $.props.search,
	share: shareOf($.queries),
	pageTimeZone: $.props.context.timeZone,
})

/** The step's Model, and its batch sent. */
const applied = ($: Dollar, step: Step) =>
	step.fetch === null ? $.set(step.model) : $.set(step.model).run(FetchBatch.make(step.fetch))

const impl = {
	init: ($) => $.set(entryModel).run(ReadFrame.make({}), ReadShareClock.make({})),
	update: {
		CompletedReadShareClock: ($, { nowMs }) => $.evolve({ nowMs }),
		CompletedReadFrame: ($, { isFramed }) => $.evolve({ isFramed }),
		// A new search: the window re-resolves and changed keys refetch.
		ChangedSearch: ($) => applied($, flush($.model, inputsOf($))),
		MeasuredTile: ($, { widgetId, maxDataPoints }) => {
			if ($.model.options[widgetId] === maxDataPoints) return $.model
			const options = { ...$.model.options, [widgetId]: maxDataPoints }
			return $.model.isFlushScheduled
				? $.evolve({ options })
				: $.evolve({ options, isFlushScheduled: true }).run(WaitFlushFrame.make({}))
		},
		MeasuredGrid: ($, { width }) => $.evolve({ gridWidth: width }),
		CompletedWaitFlushFrame: ($) =>
			applied($, flush({ ...$.model, isFlushScheduled: false }, inputsOf($))),
		CompletedFetchBatch: ($, answer) => applied($, completeBatch($.model, $.props.token, answer)),
		ClickedReload: ($) => $.evolve({ clockRead: "Reload" }).run(ReadReloadClock.make({})),
		TickedAutoRefresh: ($) => $.evolve({ clockRead: "AutoRefresh" }).run(ReadReloadClock.make({})),
		CompletedReadReloadClock: ($, { nowMs }) => applied($, reload({ ...$.model, nowMs }, inputsOf($))),
		PickedRefreshInterval: ($, { seconds }) =>
			$.run(
				Navigate.make({
					url: hrefOf(
						AppRoute.Share({
							token: $.props.token,
							search: { ...$.props.search, refresh: seconds },
						}),
					),
					isReplace: true,
				}),
			),
		ClickedSectionChevron: ($, { sectionId, collapsed }) =>
			$.evolve({
				sectionView: (view) => localSectionView(withSectionCollapsed(view, sectionId, collapsed)),
			}),
		ClickedSectionTab: ($, { sectionId, tabId }) =>
			$.evolve({ sectionView: (view) => localSectionView(withActiveTab(view, sectionId, tabId)) }),
		ClickedSignIn: ($) => $.run(GoToSignIn.make({}).pipe(Command.asNoop)),
		ClickedRetryResolve: ($) => $.run(RetryShareLink.make({})),
	},
	subscriptions: ($) => {
		const share = shareOf($.queries)
		const window =
			share === null
				? null
				: resolveShareWindow($.model, $.props.search, share, $.props.context.timeZone)
		const seconds = window === null ? 0 : refreshSecondsOf($.props.search, share)
		return [
			reportBreadcrumbs([]),
			Subscription.make("share-search", encodeJson($.props.search), () =>
				Stream.make(ShareMessage.ChangedSearch()),
			),
			// The URL's or the board's cadence, once the window resolved.
			Subscription.make("share-auto-refresh", seconds, (every) =>
				every <= 0
					? Stream.empty
					: pollTicks(Duration.seconds(every)).pipe(
							Stream.map(() => ShareMessage.TickedAutoRefresh()),
						),
			),
		]
	},
	view: (h, model) => {
		const props = h.props
		const queries = h.queries
		const search = props.search
		const isEmbed = search.embed === true
		const appearance = appearanceOf(search)
		const timeZone = shareTimeZoneOf(search, props.context.timeZone)
		const resolved = AsyncResult.isSuccess(queries.share)
			? queries.share.value
			: AsyncResult.isFailure(queries.share)
				? ({
						_tag: "Failed",
						error: {
							_tag: "Unavailable",
							message: "Couldn't load this dashboard. Try again later.",
						},
					} as const)
				: null
		const share = resolved?._tag === "Ready" ? resolved.share : null
		const wrap = <C extends View.Children<ShareMessage>>(children: C, title?: string) =>
			isEmbed
				? EmbedShell(h, children, share === null ? "widget" : share.scope)
				: Shell(h, children, title)
		// Checked after resolve: `embeddable` is the server's answer for this token.
		const page =
			resolved === null
				? wrap([ShareSkeleton(h)])
				: resolved._tag === "Failed"
					? wrap([ErrorCard(h, resolved.error)])
					: model.isFramed && !resolved.share.embeddable
						? isEmbed
							? EmbedShell(h, [NotEmbeddableCard(h)], "widget")
							: Shell(h, [NotEmbeddableCard(h)])
						: wrap(
								[
									ShareBody(h, {
										model,
										timeZone,
										themeColors: AsyncResult.isSuccess(queries.themeColors)
											? queries.themeColors.value
											: null,
										chartRuntime: chartRuntimeOf(queries),
										share: resolved.share,
										window: resolveShareWindow(
											model,
											search,
											resolved.share,
											props.context.timeZone,
										),
										isEmbed,
										refreshSeconds: refreshSecondsOf(search, resolved.share),
									}),
								],
								resolved.share.dashboard.name,
							)
		return h.div
			.class("contents")
			.children(
				appearance === null
					? page
					: h.div.class("contents").onMount(ApplyShareAppearance(appearance)).children(page),
			)
	},
} satisfies Impl

export const SharePageNoDeps = ShareDef.make(impl)

/** The page seeded with `seed` over its entry Model, for parity renders and the lab. */
export const seededSharePage = (seed: Partial<ShareModel>) =>
	ShareDef.make({ ...impl, init: ($) => $.set({ ...entryModel, ...seed }) })

export const sharePageLayers = [
	ResolveShareLink.layer,
	RetryShareLink.layer,
	ReadThemeColors.layer,
	LoadChartRuntime.layer,
	FetchBatch.layer,
] as const

export const SharePage = SharePageNoDeps.pipe(Component.provide([...sharePageLayers, ...appRequestsLayer]))
