// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/infra/aws/$kind/$name`: one resource's tiles and charts; another resource is a new instance. */
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { AWS_INFRA_KIND_IDS, AWS_INFRA_KINDS, type AwsInfraKindId } from "@maple/domain/aws-infra"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { chartBucketSeconds, INFRA_CHART_TOKENS } from "@maple/views/charts/infra-metric-series"
import { Badge } from "@maple/views/kit/Display"
import { LinkButton } from "@maple/views/kit/Button"
import * as Chart from "@maple/views/kit/charts/Chart"
import { LinkedCursorMessage } from "@maple/views/kit/charts/LinkedCursor"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { HStack } from "@maple/views/kit/Stack"
import { Number as Num, Array as Arr, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { keysOf } from "../model/aws/derive"
import { bucketRows } from "./charts"
import { PROVIDERS } from "../../../kit/providers"
import { zoomSearchPatch } from "../../../kit/chart-zoom"
import { AppRoute, hrefOf } from "../../../route"
import { InfraAwsResourceSearch } from "../../../route/search"
import { platformSource } from "../../../root/shell/source-link"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { reportBreadcrumbs, reportSource } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { DashboardPage } from "../../../kit/DashboardPage"
import { DetailTitle } from "../../../kit/DetailHeader"
import { IntegrationNotConnected } from "../../../kit/InfraIntegrationParts"
import { MetricChartsLoading } from "../../../kit/MetricChartCards"
import { StatRailLoading } from "../../../kit/StatRail"
import { rejectedRangeTitle, TimeSearchPatch } from "../../../kit/TimeRangePicker"
import {
	ReadAwsSeries,
	ReadTracedServices,
	RefreshAwsInfra,
	RetryAwsSeries,
} from "../../../queries/aws-infra"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { ResolveInfraWindow } from "../../../queries/infra"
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
import { consoleHref, AWS_ACCOUNT, AWS_REGION } from "./console"
import { AwsIconMark, judgementOf, ResourceBody } from "./view"

export const DEFAULT_PRESET = "6h"

export const AwsResourceProps = nativePageProps({
	kind: Schema.String,
	name: Schema.String,
	search: InfraAwsResourceSearch,
})
export type AwsResourceProps = typeof AwsResourceProps.Type
type Search = AwsResourceProps["search"]

export const AwsResourceMessage = UiSchema.TaggedEnum({
	ClickedRetry: {},
	GotLinkedCursor: { message: LinkedCursorMessage },
	GotChartMessage: { chartId: Schema.String, message: Chart.Message },
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
})
export type AwsResourceMessage = typeof AwsResourceMessage.Type
const Msg = AwsResourceMessage

export const CompleteAwsResourceReloadSpin = reloadSpin("infra-aws-resource/CompleteReloadSpin", (version) =>
	Msg.CompletedReloadSpin({ version }),
)

/** Null for a kind this page does not know: it says so instead of reading. */
export const kindOf = (kind: string): AwsInfraKindId | null =>
	Option.getOrNull(Arr.findFirst(AWS_INFRA_KIND_IDS, (id) => id === kind))

const windowFields = (
	window: AsyncResult.AsyncResult<
		{ readonly window: { readonly startTime: string; readonly endTime: string } },
		unknown
	>,
) => (AsyncResult.isSuccess(window) ? window.value.window : undefined)

const AwsResourceDef = Html.component({
	name: "AwsResourcePage",
	props: AwsResourceProps,
	model: Schema.Struct({ charts: Schema.Record(Schema.String, Chart.Model), ...FrameFields }),
	message: AwsResourceMessage,
	queries: {
		window: {
			query: ResolveInfraWindow,
			args: ({ props, model }) =>
				windowArgs(props.search, DEFAULT_PRESET, props.context.timeZone, model.refreshVersion),
		},
		series: {
			query: ReadAwsSeries,
			args: ({ props, queries }) => {
				const window = windowFields(queries.window)
				const kind = kindOf(props.kind)
				return window === undefined || kind === null
					? undefined
					: {
							orgId: props.context.orgId,
							...window,
							bucketSeconds: chartBucketSeconds(window.startTime, window.endTime),
							kind,
							keys: keysOf(kind, props.name, props.search),
						}
			},
		},
		// Only an ECS service or a Lambda function runs as a traced service.
		traced: {
			query: ReadTracedServices,
			args: ({ props, queries }) => {
				const window = windowFields(queries.window)
				const kind = kindOf(props.kind)
				return window === undefined || (kind !== "ecs" && kind !== "lambda")
					? undefined
					: { orgId: props.context.orgId, ...window }
			},
		},
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: INFRA_CHART_TOKENS }) },
	},
})

/** Infrastructure, AWS, then this resource. */
export const breadcrumbsOf = (name: string) => [
	{ label: "Infrastructure", href: "/infra" },
	{ label: PROVIDERS.aws.name, href: PROVIDERS.aws.infraHref },
	{ label: name },
]

const navigate = (props: AwsResourceProps, search: Search) =>
	Navigate.make({
		url: hrefOf(AppRoute.InfraAwsResource({ kind: kindOf(props.kind) ?? "", name: props.name, search })),
		isReplace: false,
	})

const BADGE = { crit: "crit", warn: "warn", idle: "muted", ok: "ok" } as const

const INIT_CHART = Chart.init()

const Loading = (h: Html.H<AwsResourceMessage>) =>
	h.div.class("space-y-4").children(StatRailLoading(h, 4, 4), MetricChartsLoading(h, 2))

export const AwsResourcePageNoDeps = AwsResourceDef.make({
	init: ($) => $.set({ charts: {}, ...initFrame() }),
	update: {
		ClickedRetry: ($) => $.run(RetryAwsSeries.make({})),
		GotLinkedCursor: ($, { message }) =>
			LinkedCursorMessage.match(message, {
				CompletedMountLinkedCursor: () => $.model,
				SelectedChartRange: (range) =>
					$.run(navigate($.props, { ...$.props.search, ...zoomSearchPatch(range) })),
			}),
		GotChartMessage: ($, { chartId, message }) =>
			$.evolve({
				charts: {
					...$.model.charts,
					[chartId]: Chart.update($.model.charts[chartId] ?? INIT_CHART, message),
				},
			}),
		ClickedReload: ($) => {
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshAwsInfra.make({}))
				.run(CompleteAwsResourceReloadSpin.make({ version: refreshVersion }))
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
	subscriptions: ($) => [
		reportBreadcrumbs(breadcrumbsOf($.props.name)),
		reportSource(platformSource("aws")),
	],
	view: (h, model) => {
		const props = h.props
		const queries = h.queries
		const kind = kindOf(props.kind)
		const region = props.search.region ?? ""
		const cluster = props.search.cluster ?? ""
		const account = props.search.account
		const window = windowOf(queries.window)
		const points = valueOf(queries.series)
		const rows = kind === null || points === null ? [] : bucketRows(kind, points)
		const judgement = kind === null || rows.length === 0 ? null : judgementOf(kind, rows)
		const failure = failureOf(queries.series)
		const charted =
			AsyncResult.isSuccess(queries.chartRuntime) && AsyncResult.isSuccess(queries.themeColors)
		const windowMs =
			window === null
				? 0
				: Num.subtract(toEpochMs(window.window.endTime), toEpochMs(window.window.startTime))
		const description = Arr.join(
			[
				...(cluster === "" ? [] : [`${cluster} cluster`]),
				...(region === "" ? [] : [region]),
				...(account === undefined ? [] : [account]),
			],
			" · ",
		)
		const body =
			kind === null
				? IntegrationNotConnected(h, {
						icon: AwsIconMark(h),
						title: "Maple does not read this kind of resource",
						description: "Go back to the AWS overview to pick a resource it streams.",
						integration: "aws",
						actionLabel: "Manage accounts",
						actionVariant: "outline",
					})
				: points === null
					? failure === null
						? Loading(h)
						: ErrorState(h, {
								failure,
								title: "Couldn't load the metrics",
								onRetry: Msg.ClickedRetry(),
							})
					: ResourceBody(h, {
							kind,
							name: props.name,
							rows,
							windowMs,
							traced: queries.traced,
							theme: charted ? valueOf(queries.themeColors) : null,
							charts: model.charts,
							initChart: INIT_CHART,
							onChart: (chartId, message) => Msg.GotChartMessage({ chartId, message }),
							onLinkedCursor: (message) => Msg.GotLinkedCursor({ message }),
							timeZone: props.context.timeZone,
							isWaiting: queries.series.waiting,
						})
		return h.div.class("contents").children(
			DashboardPage(
				h,
				{
					gap: "md",
					titleContent: DetailTitle(h, {
						kind: [kind === null ? "Resource" : AWS_INFRA_KINDS[kind].label],
						title: [props.name],
						trailing:
							judgement === null
								? []
								: [
										Badge(h, { variant: BADGE[judgement.health] }).children(
											judgement.reason ?? "Healthy",
										),
									],
						description: description === "" ? undefined : [description],
					}),
					actions: HStack(h, { gap: "2", wrap: true }).children(
						kind === null || !AWS_REGION.test(region)
							? null
							: LinkButton(
									h,
									{
										size: "sm",
										variant: "outline",
										href: consoleHref(
											kind,
											props.name,
											region,
											cluster,
											AWS_ACCOUNT.test(account ?? "") ? account : undefined,
										),
									},
									["Open in AWS console", Icon(h, "ExternalLinkIcon", { size: 12 })],
								).attrs({ target: "_blank", rel: "noopener noreferrer" }),
						FrameControls(h, {
							id: "aws-resource-time-range",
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
					),
				},
				[body],
			),
		)
	},
})

export const AwsResourcePage = AwsResourcePageNoDeps.pipe(
	Component.provide([
		ResolveInfraWindow.layer,
		ReadAwsSeries.layer,
		ReadTracedServices.layer,
		LoadChartRuntime.layer,
		ReadThemeColors.layer,
		RefreshAwsInfra.layer,
		RetryAwsSeries.layer,
		...appRequestsLayer,
	]),
)
