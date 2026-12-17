// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The zone page's props, Model, messages and reads. */
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { INFRA_CHART_TOKENS } from "@maple/views/charts/infra-metric-series"
import * as Chart from "@maple/views/kit/charts/Chart"
import { LinkedCursorMessage } from "@maple/views/kit/charts/LinkedCursor"
import {
	FilterSectionsMessage,
	FilterSectionsModel,
	ReadRememberedFilterSections,
} from "@maple/views/kit/filters/FilterSections"
import { Schema, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { BreakdownDimension } from "../model/cloudflare/data"
import { sortStateOf } from "../../../kit/table-sort"
import { InfraCloudflareZoneSearch, ZONE_TABS } from "../../../route/search"
import { nativePageProps } from "../../../context"
import { TimeSearchPatch } from "../../../kit/TimeRangePicker"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { ReadCloudflareUsage } from "../../../queries/cloudflare-infra"
import {
	ReadCloudflareFilteredZones,
	ReadCloudflareTopTraffic,
	ReadCloudflareZoneBreakdown,
	ReadCloudflareZoneDetail,
	ReadCloudflareZoneDns,
	ReadCloudflareZoneFacets,
	ReadCloudflareZoneSecurity,
} from "../../../queries/cloudflare-zone"
import { type InfraWindow, ResolveInfraWindow } from "../../../queries/infra"
import { CloudflareStatus } from "../../../queries/integrations"
import { FrameFields, reloadSpin, windowArgs } from "../../infra/kit/Frame"
import { valueOf } from "../../infra/kit/results"
import {
	BREAKDOWN_ROW_LIMIT,
	detailFields,
	dimensionOf,
	filterFields,
	filtersOf,
	LIVE_ROW_LIMIT,
	sectionOf,
	serviceNameOf,
	warehouseTimeToMs,
} from "./derive"

export const DEFAULT_PRESET = "12h"
/** The stacked charts name `--chart-2` and the colour-mixed severities too. */
export const THEME_TOKENS = [...INFRA_CHART_TOKENS, "--chart-2", "--severity-fatal", "--primary"]

export const ZoneProps = nativePageProps({ zoneName: Schema.String, search: InfraCloudflareZoneSearch })
export type ZoneProps = typeof ZoneProps.Type

const ZoneTab = Schema.Literals(ZONE_TABS)
export const FilterKey = Schema.Literals([
	"hosts",
	"cacheStatuses",
	"statusClasses",
	"paths",
	"pathContains",
	"countries",
	"methods",
	"protocols",
	"deviceTypes",
])
export type FilterKey = typeof FilterKey.Type
const BreakdownSortKey = Schema.Literals(["key", "requests", "errorRate", "bytes"])

export const ZoneModel = Schema.Struct({
	charts: Schema.Record(Schema.String, Chart.Model),
	tickedMs: Schema.NullOr(Schema.Number),
	dimension: BreakdownDimension,
	breakdownSearch: Schema.String,
	breakdownSort: sortStateOf(BreakdownSortKey),
	liveQuery: Schema.NullOr(Schema.String),
	liveSort: sortStateOf(BreakdownSortKey),
	areChipsExpanded: Schema.Boolean,
	isFilterOpen: Schema.Boolean,
	filterSections: FilterSectionsModel,
	...FrameFields,
})
export type ZoneModel = typeof ZoneModel.Type

export const ZoneMessage = UiSchema.TaggedEnum({
	/** The poll reads the clock so the phase can advance to "stalled". */
	TickedIngestPoll: { nowMs: Schema.Number },
	GotChartMessage: { chartId: Schema.String, message: Chart.Message },
	GotLinkedCursor: { message: LinkedCursorMessage },
	ClickedTab: { tab: ZoneTab },
	ToggledFilter: { key: FilterKey, value: Schema.String },
	RemovedFilterChip: { key: FilterKey, value: Schema.String },
	ClickedClearFilters: {},
	ClickedExpandChips: {},
	ChangedFilterOpen: { open: Schema.Boolean },
	GotFilterSections: { message: FilterSectionsMessage },
	ReadRememberedSections: { remembered: Schema.Record(Schema.String, Schema.Boolean) },
	ClickedDimension: { dimension: BreakdownDimension },
	ChangedBreakdownSearch: { value: Schema.String },
	ClickedSearchLive: {},
	ClickedLeaveLive: {},
	ClickedBreakdownSort: { key: BreakdownSortKey },
	ClickedLiveSort: { key: BreakdownSortKey },
	ClickedRetryBreakdown: {},
	ClickedRetryLiveTraffic: {},
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
})
export type ZoneMessage = typeof ZoneMessage.Type

export const CompleteZoneReloadSpin = reloadSpin("infra-cloudflare-zone/CompleteReloadSpin", (version) =>
	ZoneMessage.CompletedReloadSpin({ version }),
)

export const ReadZoneFilterSections = () =>
	ReadRememberedFilterSections.make({}).pipe(
		Command.map((remembered) => ZoneMessage.ReadRememberedSections({ remembered })),
	)

const rangeOf = (window: AsyncResult.AsyncResult<InfraWindow, unknown>) =>
	AsyncResult.isSuccess(window) ? window.value.window : undefined

export const ZoneDef = Html.component({
	name: "CloudflareZonePage",
	props: ZoneProps,
	model: ZoneModel,
	message: ZoneMessage,
	queries: {
		window: {
			query: ResolveInfraWindow,
			args: ({ props, model }) =>
				windowArgs(props.search, DEFAULT_PRESET, props.context.timeZone, model.refreshVersion),
		},
		status: { query: CloudflareStatus, args: ({ props }) => ({ orgId: props.context.orgId }) },
		usage: { query: ReadCloudflareUsage, args: ({ props }) => ({ orgId: props.context.orgId }) },
		detail: {
			query: ReadCloudflareZoneDetail,
			args: ({ props, queries }) => {
				const range = rangeOf(queries.window)
				return Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(range), (range) => ({
						orgId: props.context.orgId,
						...detailFields(props.zoneName, props.search, range),
					})),
				)
			},
		},
		dns: {
			query: ReadCloudflareZoneDns,
			args: ({ props, queries }) => {
				const range = rangeOf(queries.window)
				return Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(range), (range) => ({
						orgId: props.context.orgId,
						...detailFields(props.zoneName, props.search, range),
					})),
				)
			},
		},
		security: {
			query: ReadCloudflareZoneSecurity,
			args: ({ props, queries }) => {
				const range = rangeOf(queries.window)
				return Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(range), (range) => ({
						orgId: props.context.orgId,
						...detailFields(props.zoneName, props.search, range),
					})),
				)
			},
		},
		facets: {
			query: ReadCloudflareZoneFacets,
			args: ({ props, queries }) => {
				const range = rangeOf(queries.window)
				return Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(range), (range) => ({
						orgId: props.context.orgId,
						serviceName: serviceNameOf(props.zoneName),
						...range,
						...filterFields(filtersOf(props.search)),
					})),
				)
			},
		},
		zones: {
			query: ReadCloudflareFilteredZones,
			args: ({ props, queries }) => {
				const range = rangeOf(queries.window)
				return Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(range), (range) => ({
						orgId: props.context.orgId,
						...range,
						...filterFields(filtersOf(props.search)),
					})),
				)
			},
		},
		// The breakdown mounts under the strips once the detail has rows, on the traffic tab only.
		breakdown: {
			query: ReadCloudflareZoneBreakdown,
			args: ({ props, model, queries }) => {
				const range = rangeOf(queries.window)
				const detail = valueOf(queries.detail)
				const section = sectionOf(props.search, valueOf(queries.dns), valueOf(queries.security))
				const hasRows = detail !== null && (detail.statusBuckets.length > 0 || queries.detail.waiting)
				return range === undefined || section !== "traffic" || !hasRows
					? undefined
					: {
							orgId: props.context.orgId,
							...detailFields(props.zoneName, props.search, range),
							dimension: model.dimension,
							limit: BREAKDOWN_ROW_LIMIT,
						}
			},
		},
		liveTraffic: {
			query: ReadCloudflareTopTraffic,
			args: ({ props, model, queries }) => {
				const range = rangeOf(queries.window)
				const liveDimension = dimensionOf(model.dimension).liveDimension
				return range === undefined || model.liveQuery === null || liveDimension === undefined
					? undefined
					: {
							orgId: props.context.orgId,
							zoneName: props.zoneName,
							dimension: liveDimension,
							startTime: warehouseTimeToMs(range.startTime),
							endTime: warehouseTimeToMs(range.endTime),
							limit: LIVE_ROW_LIMIT,
							contains: model.liveQuery,
						}
			},
		},
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: THEME_TOKENS }) },
	},
})
