import type { Html } from "effect/ui/html"
import { SERVICE_EDGE_ROW_LIMIT } from "@maple/domain/query-engine"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Alert, AlertDescription } from "@maple/views/kit/Alert"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { PageTitle } from "@maple/views/kit/PageLayout"
import { RefreshButton } from "@maple/views/kit/RefreshButton"
import { ScrollRegion } from "@maple/views/kit/ScrollRegion"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { Select, SelectView } from "@maple/views/kit/Select"
import { ServiceMapLoading } from "@maple/views/kit/service-map/MapLoading"
import { ServicePanel } from "@maple/views/kit/service-map/ServicePanel"
import { ServiceMapView as MapView } from "@maple/views/kit/service-map/ServiceMapView"
import { HStack } from "@maple/views/kit/Stack"
import { DB_NODE_PREFIX, parseDbNodeId } from "@maple/views/service-map/graph/service-map-utils"
import type * as ServiceMap from "@maple/views/service-map/map/service-map"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { AsyncResult } from "effect/reactivity"
import { LONG_RANGE_PRESET_VALUES } from "../../kit/time-range-picker"
import { pickTimeSearch } from "../../kit/view-tabs"
import { DashboardPage } from "../../kit/DashboardPage"
import { environmentEntries } from "../../kit/EnvironmentSwitcher"
import { TimeControls } from "../../kit/TimeControls"
import { TimeRangePicker, TimeRangePickerEvents } from "../../kit/TimeRangePicker"
import { asData } from "../overview/derive"
import { currentWiring, DeclaredBindings, WiringFailure } from "./DeclaredBindings"
import { DatabasePanel } from "./DbPanel"
import {
	ALL_ENVIRONMENTS,
	DEFAULT_PRESET,
	durationSecondsOf,
	type ScopedRows,
	scopedRows,
	selectedEnvironment,
	serviceHrefOf,
	tracesHrefOf,
} from "./derive"
import { ServiceMapEmptyState } from "./EmptyState"
import { ServiceMapMessage as Msg } from "./messages"
import { heldOf, inputsOf, windowsOf } from "./reads"
import { Scene3dView, topologyOf } from "./Scene3dView"
import type { ServiceMapProps, ServiceMapQueries } from "./ServiceMapPage"
import { grantsOf } from "./ServiceMapPage"
import { InfrastructureTab } from "./ServiceInfra"
import { TilesView } from "./TilesView"
import type { ServiceMapModel } from "./update"

// The page's view (Effect UI), as `page/service-map/view`: the header's view switch, environment and
// time controls, then the map (2D, 3D or tiles) with the selected node's panel.

type H = Html.H<Msg>

const VIEW_OPTIONS = [
	{ value: "2d", label: "2D" },
	{ value: "3d", label: "3D" },
	{ value: "tiles", label: "Tiles" },
] as const

const toMap = (message: ServiceMap.Message) => Msg.GotMapMessage({ message })

type MapWiring = ReturnType<typeof currentWiring>

const mapHeader = (
	h: H,
	model: ServiceMapModel,
	props: ServiceMapProps,
	queries: ServiceMapQueries,
	wiring: MapWiring,
) => {
	const search = props.search
	const windows = windowsOf(queries.windows)
	const controls = TimeControls(h, {
		search,
		defaultPreset: DEFAULT_PRESET,
		window: windows === null ? null : windows.window,
		timeZone: props.context.timeZone,
		onReset: Msg.ClickedResetTimeRange(),
		onReload: Msg.ClickedReload(),
		isReloading: model.isReloading,
		reloadControls: RefreshButton(h, {
			onRefresh: Msg.ClickedReload(),
			isPending: model.isReloading,
			isIconOnly: true,
			label: "Reload",
		}),
		trigger: (label) =>
			TimeRangePicker(h, {
				key: "service-map-time-range",
				props: {
					id: "service-map-time-range",
					label:
						props.media.isBelowSm &&
						search.startTime !== undefined &&
						search.timePreset === undefined
							? "Custom range"
							: label,
					startTime: search.startTime,
					endTime: search.endTime,
					timeZone: props.context.timeZone,
					selectedPreset:
						search.timePreset ?? (search.startTime === undefined ? DEFAULT_PRESET : undefined),
					presets: LONG_RANGE_PRESET_VALUES,
				},
				onEmit: (event) =>
					TimeRangePickerEvents.match(event, {
						PickedRange: ({ patch }) => Msg.PickedTimeRange({ patch }),
						RejectedRange: ({ maxRangeSeconds }) => Msg.RejectedTimeRange({ maxRangeSeconds }),
					}),
			}),
	})
	const views = SegmentedSelect<"2d" | "3d" | "tiles", Msg>(h, {
		size: props.media.isBelowSm ? "xs" : "sm",
		ariaLabel: "Service map view",
		options: VIEW_OPTIONS,
		value: search.view ?? "2d",
		onChange: (view) => Msg.ClickedView({ view }),
	})
	const environments = Option.getOrElse(heldOf(queries.facets), () => [])
	const entries = environmentEntries(ALL_ENVIRONMENTS, environments)
	const value = selectedEnvironment(search, heldOf(queries.facets))
	const labelOf = (entry: string) => (entry === ALL_ENVIRONMENTS ? "All environments" : entry)
	return Select(h, {
		key: "service-map-environment",
		props: { id: "service-map-environment", value, entries },
		onEmit: { ChangedValue: ({ value: picked }) => Msg.PickedEnvironment({ value: picked }) },
		view: (select) =>
			HStack(h, { gap: "3", justify: "between", wrap: true, className: "-mb-2" }).children(
				HStack(h, { gap: "3", wrap: true }).children(
					PageTitle(h, { leading: "row" }).children("Service map"),
					views,
				),
				HStack(h, { gap: "2", wrap: true, shrink: true }).children(
					DeclaredBindings(h, wiring, queries, model.isWiringOpen),
					...SelectView(h, select, {
						entries,
						size: "sm",
						ariaLabel: "Environment",
						className: "min-w-0 max-w-48",
						renderValue: (current) => [labelOf(current)],
					}),
					controls,
				),
			),
	})
}

type MapState = Readonly<{
	model: ServiceMapModel
	props: ServiceMapProps
	queries: ServiceMapQueries
	rows: ScopedRows
	durationSeconds: number
	map: ServiceMap.Model
}>

/** The range and environment on the map, which its panels' links keep. */
const linkScopeOf = ({ props, queries }: MapState) => ({
	window: pickTimeSearch(props.search),
	environment: selectedEnvironment(props.search, heldOf(queries.facets)),
})

/** The shared service panel, with the Infrastructure tab only the dashboard can back. */
const serviceDetail = (h: H, state: MapState, serviceId: string) => {
	const { rows, map } = state
	const scope = linkScopeOf(state)
	const workloads = Arr.filter(rows.workloads, (workload) => workload.serviceName === serviceId)
	const runtimes = Arr.filter(rows.runtimes, (runtime) => runtime.serviceName === serviceId)
	return ServicePanel(h, {
		serviceId,
		map,
		overviews: rows.overviews,
		edges: rows.edges,
		platform: Option.getOrUndefined(
			Option.map(
				Arr.findFirst(rows.platforms, (row) => row.serviceName === serviceId),
				(row) => row.platform,
			),
		),
		durationSeconds: state.durationSeconds,
		dbEdges: rows.dbEdges,
		serviceHref: serviceHrefOf(scope),
		tracesHref: tracesHrefOf(scope, serviceId),
		toMapMessage: toMap,
		infrastructure: {
			selected: state.model.serviceTab,
			onSelect: (value) => Msg.PickedServiceTab({ value }),
			count: Num.sum(workloads.length, runtimes.length),
			content: () => InfrastructureTab(h, workloads, runtimes, scope.window),
		},
	})
}

const unboxed = <A, B>(result: AsyncResult.AsyncResult<A, LoadFailure>, f: (a: A) => B) =>
	AsyncData.map(asData(result), f)

/** A database node gets its panel, anything else the service panel. */
const detailPanel = (h: H, state: MapState) => (selectedId: string) => {
	if (!Str.startsWith(DB_NODE_PREFIX)(selectedId)) return serviceDetail(h, state, selectedId)
	const { queries, model } = state
	const node = Option.getOrUndefined(
		Arr.findFirst(state.map.source.rawNodes, (candidate) => candidate.id === selectedId),
	)
	const windows = windowsOf(queries.windows)
	const theme =
		AsyncResult.isSuccess(queries.chartRuntime) && AsyncResult.isSuccess(queries.themeColors)
			? queries.themeColors.value
			: null
	return DatabasePanel(
		h,
		{
			map: state.map,
			dbSummary: unboxed(queries.dbSummary, (box) => box.value),
			branchStats: unboxed(queries.branchStats, (box) => box.value),
			charts: {
				charts: model.dbCharts,
				onChart: (chart, message) => Msg.GotChartMessage({ chart, message }),
				theme,
				timeZone: state.props.context.timeZone,
				nowMs: windows === null ? 0 : windows.nowMs,
			},
			toMapMessage: toMap,
		},
		{
			nodeId: selectedId,
			...parseDbNodeId(selectedId),
			planetscale: node?.data.planetscale,
			rows: state.rows,
			durationSeconds: state.durationSeconds,
			serviceHref: serviceHrefOf(linkScopeOf(state)),
			window: linkScopeOf(state).window,
		},
	)
}

/** The 3D or tile scene in place of the 2D canvas, or `undefined` for 2D. */
const sceneOf = (h: H, state: MapState) => {
	const { model, map } = state
	switch (state.props.search.view) {
		case "3d":
			return () =>
				Scene3dView(h, {
					model: model.scene3d,
					map,
					grants: grantsOf(state.queries),
					toMessage: (message) => Msg.GotScene3dMessage({ message }),
				})
		case "tiles":
			return () =>
				TilesView(
					h,
					model.tiles,
					{
						topology: topologyOf(map),
						selectedId: Option.getOrNull(map.selectedId),
						reducedMotion: map.reducedMotion,
					},
					(message) => Msg.GotTilesMessage({ message }),
				)
		default:
			return undefined
	}
}

/** The API sends its busiest edges only: say when there may be quieter ones, as `service_map` does. */
const edgeLimitNotice = (h: H, queries: ServiceMapQueries) =>
	Option.exists(heldOf(queries.bundle), (bundle) => bundle.value.edges.length >= SERVICE_EDGE_ROW_LIMIT)
		? Alert(h, {
				variant: "info",
				size: "sm",
				role: "status",
				className: "mx-4 my-1 w-auto",
			}).children(
				AlertDescription(h).children(
					`Only the ${SERVICE_EDGE_ROW_LIMIT} busiest connections are shown. Open a service to see the quieter ones it calls.`,
				),
			)
		: null

/** The API dropped the database edges past their budget: say so rather than draw a map with no databases. */
const dbEdgesTimedOutNotice = (h: H, queries: ServiceMapQueries) =>
	Option.match(heldOf(queries.bundle), {
		onNone: () => null,
		onSome: (bundle) =>
			bundle.value.dbEdgesTimedOut
				? Alert(h, {
						variant: "warn",
						size: "sm",
						role: "status",
						className: "mx-4 my-1 w-auto",
					}).children(
						AlertDescription(h).children(
							"Databases took too long to load for this time range and are not shown. A shorter range loads them.",
						),
					)
				: null,
	})

/** The bundle's loading skeleton, its error, or the map. */
const mapArea = (
	h: H,
	model: ServiceMapModel,
	props: ServiceMapProps,
	queries: ServiceMapQueries,
	wiring: MapWiring,
) =>
	AsyncData.matchData(asData(queries.bundle), {
		onEmpty: () => ServiceMapLoading(h),
		onFailure: (failure) =>
			ErrorState(h, { failure, title: "Couldn't load the service map", onRetry: Msg.ClickedReload() }),
		onData: () => {
			const windows = windowsOf(queries.windows)
			const rows = scopedRows(inputsOf(queries).bundle, props.context.pinnedNamespace)
			if (rows === null || windows === null || Option.isNone(model.map)) return ServiceMapLoading(h)
			const state: MapState = {
				model,
				props,
				queries,
				rows,
				durationSeconds: durationSecondsOf(windows.window),
				map: model.map.value,
			}
			const renderScene = sceneOf(h, state)
			return MapView(h, {
				model: state.map,
				onMessage: toMap,
				serviceAction: wiring?.serviceAction,
				renderScene,
				emptyState: ServiceMapEmptyState(h, {
					presence: asData(queries.presence),
					nowMs: windows.nowMs,
					timeZone: props.context.timeZone,
				}),
				detailPanel: detailPanel(h, state),
			})
		},
	})

export const ServiceMapView = (
	h: H,
	model: ServiceMapModel,
	props: ServiceMapProps,
	queries: ServiceMapQueries,
) => {
	const wiring = currentWiring(props, queries)
	return DashboardPage(h, { fill: true, header: mapHeader(h, model, props, queries, wiring) }, [
		Option.match(AsyncData.getError(asData(queries.facets)), {
			onSome: (failure) =>
				ErrorState(h, {
					failure,
					title: "Couldn't load the service map",
					onRetry: Msg.ClickedRetryFacets(),
				}),
			onNone: () =>
				h.div
					.class("contents")
					.children(
						dbEdgesTimedOutNotice(h, queries),
						edgeLimitNotice(h, queries),
						WiringFailure(h, queries),
						ScrollRegion(h).children(mapArea(h, model, props, queries, wiring)),
					),
		}),
	])
}
