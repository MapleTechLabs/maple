// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/infra/cloudflare/workers/$scriptName`: one Worker; another script is another instance. */
import { Component, Subscription, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { chartBucketSeconds, INFRA_CHART_TOKENS } from "@maple/views/charts/infra-metric-series"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import * as Chart from "@maple/views/kit/charts/Chart"
import { LinkedCursorMessage } from "@maple/views/kit/charts/LinkedCursor"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { Array as Arr, Clock, Duration, Effect, Order, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { pollTicks } from "../../../../data/poll"
import { ingestPhaseOf } from "../../../../page/infra-integrations/cloudflare/ingest"
import {
	untracedExceptions,
	workerOutcomeTotals,
} from "../../../../page/infra-integrations/cloudflare/worker-signals"
import { PROVIDERS } from "../../../../page/kit/providers"
import { AppRoute, hrefOf } from "../../../../route"
import { InfraCloudflareWorkerSearch } from "../../../../route/search"
import type { WorkerDetail } from "../../../../page/infra-integrations/cloudflare/data"
import { platformSource } from "../../../root/shell/source-link"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { reportBreadcrumbs, reportSource } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { CorrelationStrips } from "../../../kit/CorrelationStrips"
import { DashboardPage } from "../../../kit/DashboardPage"
import { rejectedRangeTitle, TimeSearchPatch } from "../../../kit/TimeRangePicker"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import {
	ReadCloudflareReleases,
	ReadCloudflareUsage,
	ReadCloudflareWorkerDetail,
	ReadCloudflareWorkers,
	ReadCloudflarePlatform,
	RefreshCloudflareIngest,
	RefreshCloudflareInfra,
} from "../../../queries/cloudflare-infra"
import { type InfraWindow, ResolveInfraWindow } from "../../../queries/infra"
import { CloudflareStatus } from "../../../queries/integrations"
import {
	FrameControls,
	FrameFields,
	initFrame,
	pickedSearch,
	reloadSpin,
	resetSearch,
	windowArgs,
	windowOf,
} from "../../infra/kit/Frame"
import { failureOf, valueOf } from "../../infra/kit/results"
import { type PageData, pageOf } from "./derive"
import { buildStrips, Header, Outcomes, Rail, TraceGapCallout } from "./view"

export const DEFAULT_PRESET = "12h"
const WORKER_SERVICE_PREFIX = "cloudflare-worker/"
/** The poll while a connection is still settling. */
const INGEST_POLL = Duration.seconds(30)
/** The failure and Durable Object strips name `--severity-fatal` and `--chart-2` too. */
const THEME_TOKENS = [...INFRA_CHART_TOKENS, "--severity-fatal", "--chart-2"]

export const WorkerProps = nativePageProps({ scriptName: Schema.String, search: InfraCloudflareWorkerSearch })
export type WorkerProps = typeof WorkerProps.Type

export const WorkerMessage = UiSchema.TaggedEnum({
	/** The poll reads the clock so the phase can advance to "stalled". */
	TickedIngestPoll: { nowMs: Schema.Number },
	GotChartMessage: { chartId: Schema.String, message: Chart.Message },
	GotLinkedCursor: { message: LinkedCursorMessage },
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
})
export type WorkerMessage = typeof WorkerMessage.Type
const Msg = WorkerMessage

export const CompleteWorkerReloadSpin = reloadSpin("infra-cloudflare-worker/CompleteReloadSpin", (version) =>
	Msg.CompletedReloadSpin({ version }),
)

const windowFields = <E>(window: AsyncResult.AsyncResult<InfraWindow, E>) =>
	AsyncResult.isSuccess(window) ? window.value.window : undefined

const windowed = <A>(
	props: WorkerProps,
	window: AsyncResult.AsyncResult<InfraWindow, unknown>,
	more: (w: { startTime: string; endTime: string }) => A,
) => {
	const w = windowFields(window)
	return w === undefined ? undefined : { orgId: props.context.orgId, ...w, ...more(w) }
}

const WorkerDef = Html.component({
	name: "CloudflareWorkerPage",
	props: WorkerProps,
	model: Schema.Struct({
		charts: Schema.Record(Schema.String, Chart.Model),
		tickedMs: Schema.NullOr(Schema.Number),
		...FrameFields,
	}),
	message: WorkerMessage,
	queries: {
		window: {
			query: ResolveInfraWindow,
			args: ({ props, model }) =>
				windowArgs(props.search, DEFAULT_PRESET, props.context.timeZone, model.refreshVersion),
		},
		status: { query: CloudflareStatus, args: ({ props }) => ({ orgId: props.context.orgId }) },
		usage: { query: ReadCloudflareUsage, args: ({ props }) => ({ orgId: props.context.orgId }) },
		detail: {
			query: ReadCloudflareWorkerDetail,
			args: ({ props, queries }) =>
				windowed(props, queries.window, (w) => ({
					serviceName: `${WORKER_SERVICE_PREFIX}${props.scriptName}`,
					bucketSeconds: chartBucketSeconds(w.startTime, w.endTime),
					accountId: props.search.account,
				})),
		},
		workers: {
			query: ReadCloudflareWorkers,
			args: ({ props, queries }) => windowed(props, queries.window, () => ({})),
		},
		platform: {
			query: ReadCloudflarePlatform,
			args: ({ props, queries }) => windowed(props, queries.window, () => ({})),
		},
		releases: {
			query: ReadCloudflareReleases,
			args: ({ props, queries }) =>
				windowed(props, queries.window, () => ({ services: [props.scriptName] })),
		},
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: THEME_TOKENS }) },
	},
})

/** Infrastructure, Cloudflare's Workers, then this Worker. */
export const breadcrumbsOf = (scriptName: string) => [
	{ label: "Infrastructure", href: "/infra" },
	{ label: PROVIDERS.cloudflare.name, href: `${PROVIDERS.cloudflare.infraHref}?view=workers` },
	{ label: scriptName },
]

const navigate = (props: WorkerProps, search: WorkerProps["search"]) =>
	Navigate.make({
		url: hrefOf(AppRoute.InfraCloudflareWorker({ scriptName: props.scriptName, search })),
		isReplace: false,
	})

const INIT_CHART = Chart.init()

type LoadedInputs = Readonly<{
	detail: WorkerDetail
	data: PageData
	theme: ThemeColors
	timeZone: string
	charts: Readonly<Record<string, Chart.Model>>
	isWaiting: boolean
}>

/** The trace gap (when spans missed most exceptions), the strips, then the outcomes. */
const LoadedBody = (h: Html.H<WorkerMessage>, inputs: LoadedInputs) => {
	const { detail, data } = inputs
	const exceptions = workerOutcomeTotals(detail.outcomeBuckets).exceptions
	const untraced = untracedExceptions(exceptions, data.traced?.errors ?? null)
	return h.div.class("space-y-6").children(
		untraced === null || data.traced === null
			? null
			: TraceGapCallout(h, exceptions, data.traced.errors, data.traced.service),
		CorrelationStrips(h, {
			strips: buildStrips(h, detail, data),
			xDomain: Arr.sort(
				[
					...new Set(
						Arr.map(
							[
								...detail.outcomeBuckets,
								...detail.latencyBuckets,
								...detail.durableObjectBuckets,
							],
							(b) => b.bucket,
						),
					),
				],
				Order.String,
			),
			markers: data.markers,
			isWaiting: inputs.isWaiting,
			theme: inputs.theme,
			timeZone: inputs.timeZone,
			charts: inputs.charts,
			onChart: (chartId, message) => Msg.GotChartMessage({ chartId, message }),
			onLinkedCursor: (message) => Msg.GotLinkedCursor({ message }),
		}),
		Outcomes(h, detail),
	)
}

export const WorkerPageNoDeps = WorkerDef.make({
	init: ($) => $.set({ charts: {}, tickedMs: null, ...initFrame() }),
	update: {
		TickedIngestPoll: ($, { nowMs }) =>
			$.evolve({ tickedMs: nowMs }).run(RefreshCloudflareIngest.make({})),
		GotChartMessage: ($, { chartId, message }) =>
			$.evolve({
				charts: {
					...$.model.charts,
					[chartId]: Chart.update($.model.charts[chartId] ?? INIT_CHART, message).model,
				},
			}),
		GotLinkedCursor: ($) => $.model,
		ClickedReload: ($) => {
			const refreshVersion = $.model.refreshVersion + 1
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshCloudflareInfra.make({}))
				.run(CompleteWorkerReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedResetTimeRange: ($) => $.run(navigate($.props, resetSearch($.props.search, DEFAULT_PRESET))),
		PickedTimeRange: ($, { patch }) => $.run(navigate($.props, pickedSearch($.props.search, patch))),
		RejectedTimeRange: ($, { maxRangeSeconds }) =>
			$.run(
				ShowToast.make({
					type: "error",
					title: rejectedRangeTitle(maxRangeSeconds),
					description: "",
				}),
			),
	},
	subscriptions: ($) => {
		const nowMs = $.model.tickedMs ?? windowOf($.queries.window)?.nowMs ?? 0
		const phase = ingestPhaseOf(valueOf($.queries.status), valueOf($.queries.usage), nowMs)
		return [
			Subscription.make(
				"cloudflare-worker-ingest-poll",
				phase !== null && phase.kind !== "live",
				(settling) =>
					settling
						? pollTicks(INGEST_POLL).pipe(
								Stream.mapEffect(() =>
									Effect.map(Clock.currentTimeMillis, (tickMs) =>
										Msg.TickedIngestPoll({ nowMs: tickMs }),
									),
								),
							)
						: Stream.empty,
			),
			reportBreadcrumbs(breadcrumbsOf($.props.scriptName)),
			reportSource(platformSource("cloudflare")),
		]
	},
	view: (h, model) => {
		const props = h.props
		const queries = h.queries
		const timeZone = props.context.timeZone
		const window = windowOf(queries.window)
		const data = pageOf({
			scriptName: props.scriptName,
			search: props.search,
			window: window?.window ?? null,
			status: valueOf(queries.status),
			workers: valueOf(queries.workers),
			platform: valueOf(queries.platform),
			releases: valueOf(queries.releases),
		})
		const theme = AsyncResult.isSuccess(queries.chartRuntime) ? valueOf(queries.themeColors) : null
		const hero = Header(h, props.scriptName, data)
		const loading = h.div
			.class("space-y-6")
			.children(Skeleton(h, { className: "h-96 w-full" }), Skeleton(h, { className: "h-32 w-full" }))
		const detail = valueOf(queries.detail)
		const failure = failureOf(queries.detail)
		const body =
			detail === null
				? failure === null
					? loading
					: ErrorState(h, { failure })
				: theme === null
					? loading
					: LoadedBody(h, {
							detail,
							data,
							theme,
							timeZone,
							charts: model.charts,
							isWaiting: queries.detail.waiting,
						})
		return h.div.class("contents").children(
			DashboardPage(
				h,
				{
					gap: "md",
					titleContent: hero.title,
					actions: FrameControls(h, {
						id: "cloudflare-worker-time-range",
						search: props.search,
						defaultPreset: DEFAULT_PRESET,
						window,
						isReloading: model.isReloading,
						isFailed: false,
						onReset: Msg.ClickedResetTimeRange(),
						onReload: Msg.ClickedReload(),
						onPick: (patch) => Msg.PickedTimeRange({ patch }),
						onReject: (maxRangeSeconds) => Msg.RejectedTimeRange({ maxRangeSeconds }),
					}),
					rightPanel: Rail(h, data, timeZone),
				},
				[hero.body, body],
			),
		)
	},
})

export const WorkerPage = WorkerPageNoDeps.pipe(
	Component.provide([
		ResolveInfraWindow.layer,
		CloudflareStatus.layer,
		ReadCloudflareUsage.layer,
		ReadCloudflareWorkerDetail.layer,
		ReadCloudflareWorkers.layer,
		ReadCloudflarePlatform.layer,
		ReadCloudflareReleases.layer,
		LoadChartRuntime.layer,
		ReadThemeColors.layer,
		RefreshCloudflareIngest.layer,
		RefreshCloudflareInfra.layer,
		...appRequestsLayer,
	]),
)
