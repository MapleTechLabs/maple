// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Cloudflare list's component definition: props, Model, messages and the reads. */
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { chartBucketSeconds } from "@maple/views/charts/infra-metric-series"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { sortStateOf } from "../../../../page/kit/table-sort"
import { InfraCloudflareSearch, WORKER_SCOPES, ZONE_SCOPES, CLOUDFLARE_VIEWS } from "../../../../route/search"
import { nativePageProps } from "../../../context"
import { TimeSearchPatch } from "../../../kit/TimeRangePicker"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import {
	ReadCloudflarePlatform,
	ReadCloudflareUsage,
	ReadCloudflareWorkers,
	ReadCloudflareZones,
	ReadCloudflareZoneSeries,
} from "../../../queries/cloudflare-infra"
import { type InfraWindow, ResolveInfraWindow } from "../../../queries/infra"
import { CloudflareStatus } from "../../../queries/integrations"
import { FrameFields, reloadSpin, windowArgs } from "../../infra/kit/Frame"

export const DEFAULT_PRESET = "12h"

/** The sparkline reads `--chart-2`; the chart runtime is shared with every infra chart. */
export const THEME_TOKENS = ["--chart-2"]

export const ZoneSortKey = Schema.Literals([
	"zoneName",
	"requests",
	"errorRate",
	"clientErrorRate",
	"cacheHitRate",
	"bytes",
	"ttfbP99Ms",
])
export type ZoneSortKey = typeof ZoneSortKey.Type

export const QueueSortKey = Schema.Literals([
	"queueName",
	"backlogMessages",
	"backlogMessagesMax",
	"consumerConcurrency",
])
export type QueueSortKey = typeof QueueSortKey.Type

export const CloudflareListProps = nativePageProps({ search: InfraCloudflareSearch })
export type CloudflareListProps = typeof CloudflareListProps.Type
export type CloudflareSearch = CloudflareListProps["search"]

export const CloudflareListMessage = UiSchema.TaggedEnum({
	TickedIngestPoll: {},
	TickedClock: { nowMs: Schema.Number },
	ClickedView: { view: Schema.Literals(CLOUDFLARE_VIEWS) },
	ClickedScope: { scope: Schema.optional(Schema.Literals([...ZONE_SCOPES, ...WORKER_SCOPES])) },
	ChangedSearch: { value: Schema.String },
	ClickedClearSearch: {},
	ToggledPreviews: {},
	ClickedAccount: { accountId: Schema.optional(Schema.String) },
	ClickedManageAccounts: {},
	ClickedZoneSort: { key: ZoneSortKey },
	ClickedQueueSort: { key: QueueSortKey },
	ClickedRetryStatus: {},
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
	/** A sparkline's own chart messages: nothing to keep. */
	GotSparklineMessage: {},
})
export type CloudflareListMessage = typeof CloudflareListMessage.Type

export const CloudflareListModel = Schema.Struct({
	zoneSort: sortStateOf(ZoneSortKey),
	queueSort: sortStateOf(QueueSortKey),
	/** The live clock's last tick: "synced 2m ago" ages while the page stays open. */
	tickedMs: Schema.NullOr(Schema.Number),
	...FrameFields,
})
export type CloudflareListModel = typeof CloudflareListModel.Type

export const CompleteCloudflareReloadSpin = reloadSpin("infra-cloudflare/CompleteReloadSpin", (version) =>
	CloudflareListMessage.CompletedReloadSpin({ version }),
)

const windowFields = <E>(window: AsyncResult.AsyncResult<InfraWindow, E>) =>
	AsyncResult.isSuccess(window) ? window.value.window : undefined

/** The data reads start once the status says connected with analytics scopes. */
const isReadable = <E>(
	status: AsyncResult.AsyncResult<{ readonly connected: boolean; readonly analyticsCapable: boolean }, E>,
) => AsyncResult.isSuccess(status) && status.value.connected && status.value.analyticsCapable

export const CloudflareListDef = Html.component({
	name: "CloudflareListPage",
	props: CloudflareListProps,
	model: CloudflareListModel,
	message: CloudflareListMessage,
	queries: {
		window: {
			query: ResolveInfraWindow,
			args: ({ props, model }) =>
				windowArgs(props.search, DEFAULT_PRESET, props.context.timeZone, model.refreshVersion),
		},
		status: { query: CloudflareStatus, args: ({ props }) => ({ orgId: props.context.orgId }) },
		usage: { query: ReadCloudflareUsage, args: ({ props }) => ({ orgId: props.context.orgId }) },
		zones: {
			query: ReadCloudflareZones,
			args: ({ props, queries }) => {
				const window = windowFields(queries.window)
				return window === undefined || !isReadable(queries.status)
					? undefined
					: { orgId: props.context.orgId, ...window }
			},
		},
		timeseries: {
			query: ReadCloudflareZoneSeries,
			args: ({ props, queries }) => {
				const window = windowFields(queries.window)
				return window === undefined || !isReadable(queries.status)
					? undefined
					: {
							orgId: props.context.orgId,
							...window,
							bucketSeconds: chartBucketSeconds(window.startTime, window.endTime),
						}
			},
		},
		workers: {
			query: ReadCloudflareWorkers,
			args: ({ props, queries }) => {
				const window = windowFields(queries.window)
				return window === undefined || !isReadable(queries.status)
					? undefined
					: { orgId: props.context.orgId, ...window }
			},
		},
		platform: {
			query: ReadCloudflarePlatform,
			args: ({ props, queries }) => {
				const window = windowFields(queries.window)
				return window === undefined || !isReadable(queries.status)
					? undefined
					: { orgId: props.context.orgId, ...window }
			},
		},
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: THEME_TOKENS }) },
	},
})

export type H = Html.H<CloudflareListMessage>
