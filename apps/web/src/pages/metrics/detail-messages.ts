// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/metrics/$metricName`'s messages, and the Commands that answer with them. */
import { Command, UiSchema } from "effect/ui"
import { defaultWidgetLayout, TimeRangeSchema } from "@maple/domain/http"
import { MetricsQueryDraftSchema, QueryComparisonSchema } from "@maple/query-model"
import { writeClipboard } from "@maple/ui/lib/clipboard"
import * as Chart from "@maple/views/charts/chart"
import { LoadFailure, settleTo } from "@maple/views/data/load-failure"
import { RELOAD_SPIN } from "@maple/views/data/timing.helpers"
import { encodeJson } from "@maple/views/data/request-key"
import { afterCopyStatusHold } from "@maple/views/kit/copy-button.helpers"
import { ToastType } from "@maple/views/kit/toast.helpers"
import { Clock, Duration, Effect, Random, Schema, String as Str } from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { trackProduct } from "../../data/analytics"
import { generateWidgetId, withAddedWidget } from "../dashboards/model/kit/layout"
import { createPayload } from "../dashboards/model/kit/portable"
import { awaitTxid, mutateDashboard, WriteSync } from "../dashboards/model/kit/store"
import type { OrgCollections } from "../../data/collections/org-collections"
import { MapleApiV2Client } from "../../platform/api-clients"
import { AppRoute, hrefOf } from "../../route"
import { TimeSearchPatch } from "../../kit/TimeRangePicker"
import { widgetOf } from "./add-to-dashboard"

export const ChartDisplay = Schema.Literals(["line", "distribution"])

export const MetricDetailMessage = UiSchema.TaggedEnum({
	/** The URL's search now: the where and step drafts follow an outside change. */
	ReadRoute: { href: Schema.String, where: Schema.String, step: Schema.String },
	PickedAggregation: { value: Schema.String },
	PickedGroupBy: { value: Schema.String },
	/** The chart's comparison: `previous_period`, or anything else for none. */
	PickedComparison: { value: Schema.String },
	PickedBreakdownKey: { value: Schema.String },
	/** The where field asks for new text: typed, or a suggestion applied. */
	RequestedWhere: { expression: Schema.String },
	/** Enter with no suggestion open: the where applies now, not after the debounce. */
	SubmittedWhere: {},
	CompletedWhereDebounce: { generation: Schema.Number },
	ChangedStepInput: { value: Schema.String },
	CommittedStepInput: {},
	/** A histogram's chart: its aggregation's line, or the bucket heatmap. */
	ChangedChartDisplay: { display: ChartDisplay },
	GotChartMessage: { message: Chart.Message },
	GotDistributionChartMessage: { message: Chart.Message },
	ClearedCellSelection: {},
	ClickedExemplar: { traceId: Schema.String, spanId: Schema.String },
	ClickedBreakdownValue: { groupBy: Schema.String, value: Schema.String },
	ClickedCreateAlert: {},
	BuiltAlertLink: { url: Schema.String },
	ClickedCopyLink: {},
	CompletedCopyLink: { generation: Schema.Number, isCopied: Schema.Boolean },
	CompletedCopyLinkHold: { generation: Schema.Number },
	ClickedAddToDashboard: {},
	ClosedAddToDashboard: {},
	ChangedNewDashboardName: { value: Schema.String },
	ClickedDashboard: { dashboardId: Schema.String },
	ClickedCreateDashboard: {},
	CompletedAddWidget: { dashboardId: Schema.String, result: Schema.Result(WriteSync, LoadFailure) },
	CompletedCreateDashboard: { result: Schema.Result(Schema.String, LoadFailure) },
	ClickedReload: {},
	/** The chart's failure card: asks again for the page's reads, with no Reload spin. */
	ClickedRetryChart: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: {},
	/** A saved view was picked: the page goes to its URL, its where and step become the drafts. */
	OpenedSavedView: { url: Schema.String, where: Schema.String, step: Schema.String },
	/** A Views menu write failed with no dialog open to say so. */
	RequestedToast: { type: ToastType, title: Schema.String, description: Schema.String },
})
export type MetricDetailMessage = typeof MetricDetailMessage.Type

/** The where commit: 400 ms after the last keystroke. */
export const DebounceMetricWhere = Command.make(
	"metric/DebounceWhere",
	{ args: { generation: Schema.Number } },
	({ generation }) =>
		Effect.as(
			Effect.sleep(Duration.millis(400)),
			MetricDetailMessage.CompletedWhereDebounce({ generation }),
		),
)

/** How long Reload shows its spinner. */
export const CompleteMetricReloadSpin = Command.make(
	"metric/CompleteReloadSpin",
	{ args: { version: Schema.Number } },
	({ version }) =>
		Effect.as(Effect.sleep(RELOAD_SPIN), MetricDetailMessage.CompletedReloadSpin({ version })),
)

/** The page URL, read when Copy link is pressed, onto the clipboard. */
export const CopyMetricLink = Command.make(
	"metric/CopyLink",
	{ args: { generation: Schema.Number } },
	({ generation }) =>
		Effect.map(
			Effect.flatMap(
				Effect.sync(() => window.location.href),
				writeClipboard,
			),
			(isCopied) => MetricDetailMessage.CompletedCopyLink({ generation, isCopied }),
		),
)

/** Holds a finished copy's status for 2s. */
export const HoldMetricLinkStatus = Command.make(
	"metric/HoldLinkStatus",
	{ args: { generation: Schema.Number } },
	({ generation }) => afterCopyStatusHold(MetricDetailMessage.CompletedCopyLinkHold({ generation })),
)

/** Keeps the encoded `chart` param well under practical URL limits. */
const MAX_ENCODED_LENGTH = 12_000
const toBase64Url = (input: string): string =>
	Str.replace(
		/=+$/,
		"",
	)(
		Str.replace(
			/\//g,
			"_",
		)(Str.replace(/\+/g, "-")(btoa(String.fromCharCode(...new TextEncoder().encode(input))))),
	)

/**
 * Create alert: the current query as a chart widget snapshot in the `chart` param. Fresh ids, so
 * it runs here rather than in `update`.
 */
export class BuildMetricAlertLink extends Command.Service<BuildMetricAlertLink>()("metric/BuildAlertLink", {
	args: { query: MetricsQueryDraftSchema, title: Schema.String },
	success: MetricDetailMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			SecureRandom.SecureRandom,
			(random) =>
				({ query, title }) =>
					Effect.gen(function* () {
						const widgetId = yield* random.uuidV4()
						const queryId = yield* random.uuidV4()
						const chart = toBase64Url(
							encodeJson({
								dashboardId: "metrics-explorer",
								widget: {
									id: widgetId,
									visualization: "chart",
									dataSource: {
										kind: "query",
										resultShape: "timeseries",
										queries: [{ ...query, id: queryId }],
									},
									display: { title },
								},
							}),
						)
						const search = chart.length > MAX_ENCODED_LENGTH ? {} : { chart }
						return MetricDetailMessage.BuiltAlertLink({
							url: hrefOf(AppRoute.AlertsCreate({ search })),
						})
					}),
		),
	)
}

const widgetArgs = {
	orgId: Schema.String,
	draft: MetricsQueryDraftSchema,
	/** The catalog's OTel unit for the metric (`ms`, `By`, `1`), `""` when none is declared. */
	declaredUnit: Schema.String,
	/** The chart's comparison, saved with the widget so it draws what the page drew. */
	comparison: Schema.optional(QueryComparisonSchema),
}

/** The explorer's query as a chart widget on an existing dashboard; the write is awaited. */
export class AddMetricWidget extends Command.Service<AddMetricWidget>()("metric/AddWidget", {
	args: { ...widgetArgs, dashboardId: Schema.String },
	success: MetricDetailMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.context<OrgCollections | SecureRandom.SecureRandom>(),
			(context) =>
				({ orgId, dashboardId, draft, declaredUnit, comparison }) =>
					Effect.gen(function* () {
						const nowMs = yield* Clock.currentTimeMillis
						const random = yield* Random.next
						const id = generateWidgetId(nowMs, random)
						const secureRandom = yield* SecureRandom.SecureRandom
						const queryId = yield* secureRandom.uuidV4()
						const widget = widgetOf(draft, declaredUnit, queryId, comparison)
						// A failed persist keeps the dialog open with its error, never a navigation.
						return yield* mutateDashboard(orgId, dashboardId, (document, nowIso) =>
							withAddedWidget(
								document,
								{ id, ...widget, layout: defaultWidgetLayout("chart") },
								nowIso,
							),
						)
					}).pipe(
						Effect.provide(context),
						settleTo((result) => MetricDetailMessage.CompletedAddWidget({ dashboardId, result })),
					),
		),
	)
}

/** A dashboard import with the widget in it: one create, so a not-yet-synced board cannot drop it. */
export class CreateMetricDashboard extends Command.Service<CreateMetricDashboard>()(
	"metric/CreateDashboard",
	{
		args: { ...widgetArgs, name: Schema.String, timeRange: TimeRangeSchema },
		success: MetricDetailMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.all([MapleApiV2Client, Effect.context<OrgCollections | SecureRandom.SecureRandom>()]),
			([client, context]) =>
				({ orgId, name, draft, declaredUnit, timeRange, comparison }) =>
					Effect.gen(function* () {
						const random = yield* SecureRandom.SecureRandom
						const widgetId = yield* random.uuidV4()
						const queryId = yield* random.uuidV4()
						const widget = { id: widgetId, ...widgetOf(draft, declaredUnit, queryId, comparison) }
						const created = yield* client.dashboards.create({
							payload: yield* createPayload({
								name,
								timeRange,
								widgets: [
									{ ...widget, layout: { x: 0, y: 0, ...defaultWidgetLayout("chart") } },
								],
							}),
						})
						// The same `dashboard_created` an import tracks, with the one widget.
						yield* trackProduct("dashboard_created", { widgets: 1 })
						yield* awaitTxid(orgId, created.txid)
						return created.id
					}).pipe(
						Effect.provide(context),
						settleTo((result) => MetricDetailMessage.CompletedCreateDashboard({ result })),
					),
		),
	)
}
