// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/service-map`: the service map. One instance per org; search changes arrive as props. */
import { Component, Subscription } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as Policy from "@maple/domain/policy"
import * as Chart from "@maple/views/charts/chart"
import * as ServiceMap from "@maple/views/service-map/map/service-map"
import { Option, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { isClerkAuthEnabled } from "../../../platform/auth-mode"
import { ServiceMapSearch } from "../../../route/search"
import { appRequestsLayer, ShowToast } from "../../app-requests"
import { nativePageProps } from "../../context"
import { rejectedRangeTitle } from "../../kit/TimeRangePicker"
import { LoadChartRuntime, ReadThemeColors } from "../../queries/chart-env"
import {
	GetPlanetScaleBranchStats,
	GetServiceDbSummary,
	GetServiceMapBundle,
	GetServiceMapCloudflare,
	GetServiceMapFacets,
	GetServiceMapPlanetScale,
	ListCloudflareHyperdrives,
	ListPlanetScaleInventory,
	ReadServiceMapStored,
	ResolveServiceMapWindow,
} from "../../queries/service-map"
import { ReadSessionGrants } from "../../queries/session-grants"
import { ReadSignalPresence } from "../../queries/users"
import { DB_CHART_TOKENS } from "./DbCharts"
import {
	ALL_ENVIRONMENTS,
	DEFAULT_PRESET,
	deploymentEnvOf,
	scopedRows,
	selectedEnvironment,
	sourceGraphOf,
} from "./derive"
import {
	LoadServiceMapWorld,
	RefreshServiceMap,
	RetryServiceMapFacets,
	SaveServiceMapWorld,
	ServiceMapMessage as Msg,
} from "./messages"
import { dbSummaryInput, heldOf, inputsOf, selectedDatabase, sourceKeyOf, windowsOf } from "./reads"
import {
	init,
	navigateTo,
	readRoute,
	readSource,
	reload,
	searchHref,
	type Step,
	type StepContext,
	ServiceMapModel,
	syncTiles,
	withMapStep,
	withScene3d,
	withTiles,
} from "./update"
import { ServiceMapView } from "./View"

export const ServiceMapProps = nativePageProps({ search: ServiceMapSearch })
export type ServiceMapProps = typeof ServiceMapProps.Type

const environmentOf = (
	props: ServiceMapProps,
	facets: AsyncResult.AsyncResult<ReadonlyArray<string>, unknown>,
) => selectedEnvironment(props.search, heldOf(facets))

export const ServiceMapDef = Html.component({
	name: "ServiceMapPage",
	props: ServiceMapProps,
	model: ServiceMapModel,
	message: Msg,
	queries: {
		windows: {
			query: ResolveServiceMapWindow,
			args: ({ props, model }) => ({
				startTime: props.search.startTime,
				endTime: props.search.endTime,
				preset: props.search.timePreset ?? DEFAULT_PRESET,
				timeZone: props.context.timeZone,
				refreshVersion: model.refreshVersion,
			}),
		},
		facets: {
			query: GetServiceMapFacets,
			args: ({ props, model, queries }) => {
				const windows = windowsOf(queries.windows)
				return windows === null
					? undefined
					: {
							orgId: props.context.orgId,
							window: windows.facetsWindow,
							refresh: model.refreshVersion > 0,
						}
			},
		},
		bundle: {
			query: GetServiceMapBundle,
			args: ({ props, queries }) => {
				const windows = windowsOf(queries.windows)
				return windows === null
					? undefined
					: {
							orgId: props.context.orgId,
							input: {
								startTime: windows.window.startTime,
								endTime: windows.window.endTime,
								deploymentEnv: deploymentEnvOf(environmentOf(props, queries.facets)),
							},
						}
			},
		},
		cloudflare: {
			query: GetServiceMapCloudflare,
			args: ({ props, queries }) => {
				const windows = windowsOf(queries.windows)
				return windows === null ? undefined : { orgId: props.context.orgId, window: windows.window }
			},
		},
		planetscaleStats: {
			query: GetServiceMapPlanetScale,
			args: ({ props, queries }) => {
				const windows = windowsOf(queries.windows)
				return windows === null ? undefined : { orgId: props.context.orgId, window: windows.window }
			},
		},
		planetscaleInventory: {
			query: ListPlanetScaleInventory,
			args: ({ props }) => ({ orgId: props.context.orgId }),
		},
		hyperdrives: {
			query: ListCloudflareHyperdrives,
			args: ({ props }) => ({ orgId: props.context.orgId }),
		},
		stored: { query: ReadServiceMapStored, args: ({ props }) => ({ orgId: props.context.orgId }) },
		// The selected database's summary, and the branches of a PlanetScale node.
		dbSummary: {
			query: GetServiceDbSummary,
			args: ({ props, model, queries }) => {
				const windows = windowsOf(queries.windows)
				const database = selectedDatabase(model.map)
				return windows === null || Option.isNone(database)
					? undefined
					: {
							orgId: props.context.orgId,
							input: dbSummaryInput(
								database.value,
								windows.window,
								deploymentEnvOf(environmentOf(props, queries.facets)),
							),
						}
			},
		},
		branchStats: {
			query: GetPlanetScaleBranchStats,
			args: ({ props, model, queries }) => {
				const windows = windowsOf(queries.windows)
				const planetscale = Option.flatMapNullishOr(
					selectedDatabase(model.map),
					(db) => db.planetscale,
				)
				return windows === null || Option.isNone(planetscale)
					? undefined
					: {
							orgId: props.context.orgId,
							input: {
								database: planetscale.value.database,
								startTime: windows.window.startTime,
								endTime: windows.window.endTime,
							},
						}
			},
		},
		presence: { query: ReadSignalPresence, args: ({ props }) => ({ orgId: props.context.orgId }) },
		// Self-hosted mode has no session and holds every permission.
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) => (isClerkAuthEnabled ? { orgId: props.context.orgId } : undefined),
		},
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: DB_CHART_TOKENS }) },
	},
})

export type ServiceMapQueries = Parameters<Parameters<typeof ServiceMapDef.view>[0]>[0]["queries"]

/** The viewer's permissions: every one off Clerk, none until (or unless) the session answers. */
export const grantsOf = (queries: Pick<ServiceMapQueries, "grants">): ReadonlyArray<Policy.Permission> =>
	!isClerkAuthEnabled
		? Policy.allPermissions
		: Option.getOrElse(
				Option.flatMapNullishOr(heldOf(queries.grants), (grants) => grants),
				() => [],
			)

export { ALL_ENVIRONMENTS }

const contextOf = (props: ServiceMapProps): StepContext => ({
	orgId: props.context.orgId,
	search: props.search,
})

export const ServiceMapPageNoDeps = ServiceMapDef.make({
	init: ($) => $.set(init($.props.search)),
	update: (($, message) => {
		const context = contextOf($.props)
		const apply = (result: Step) => {
			const synced = syncTiles(result)
			return $.set(synced.model).run(...synced.commands)
		}
		const model = $.model
		return Msg.match(message, {
			ReadRoute: ({ href }) => apply(readRoute(model, href, context)),
			ReadSource: ({ source, stored }) => apply(readSource(model, source, stored, context)),
			GotMapMessage: ({ message: inner }) =>
				Option.match(model.map, {
					onNone: () => model,
					onSome: (map) => apply(withMapStep(model, ServiceMap.update(map, inner), context)),
				}),
			GotScene3dMessage: ({ message: inner }) => apply(withScene3d(model, inner, context)),
			GotTilesMessage: ({ message: inner }) => apply(withTiles(model, inner, context)),
			GotChartMessage: ({ chart, message: inner }) =>
				$.evolve({
					dbCharts: {
						...model.dbCharts,
						[chart]: Chart.update(model.dbCharts[chart], inner).model,
					},
				}),
			// An answer for another org (the user switched while it was in flight) is dropped.
			CompletedLoadWorld: ({ orgId, result }) =>
				orgId === context.orgId
					? apply(withScene3d(model, { _tag: "LoadedWorld", result }, context))
					: model,
			CompletedSaveWorld: ({ orgId, batch, result }) =>
				orgId === context.orgId
					? apply(withScene3d(model, { _tag: "SettledWorldOps", batch, result }, context))
					: model,
			ClickedReload: () => {
				const next = reload(model)
				return $.set(next.model)
					.run(...next.commands)
					.run(RefreshServiceMap.make({}))
			},
			CompletedReloadSpin: ({ version }) =>
				version === model.refreshVersion ? $.evolve({ isReloading: false }) : model,
			ClickedRetryFacets: () => $.run(RetryServiceMapFacets.make({})),
			ClickedResetTimeRange: () =>
				$.run(
					navigateTo({
						...$.props.search,
						startTime: undefined,
						endTime: undefined,
						timePreset: DEFAULT_PRESET,
					}),
				),
			PickedTimeRange: ({ patch }) => $.run(navigateTo({ ...$.props.search, ...patch })),
			RejectedTimeRange: ({ maxRangeSeconds }) =>
				$.run(
					ShowToast.make({
						type: "error",
						title: rejectedRangeTitle(maxRangeSeconds),
						description: "",
					}),
				),
			// "All environments" stays in the URL as `__all__`, so it sticks.
			PickedEnvironment: ({ value }) => $.run(navigateTo({ ...$.props.search, environment: value })),
			ClickedView: ({ view }) => $.run(navigateTo({ ...$.props.search, view })),
			PickedServiceTab: ({ value }) => $.evolve({ serviceTab: value }),
			CompletedFocusPerspective: () => model,
		})
	}) satisfies Parameters<typeof ServiceMapDef.make>[0]["update"],
	subscriptions: ($) => {
		const windows = windowsOf($.queries.windows)
		const reads = $.queries
		const stored = heldOf(reads.stored)
		const rows = scopedRows(inputsOf(reads).bundle, $.props.context.pinnedNamespace)
		const isReady = windows !== null && rows !== null && Option.isSome(stored)
		return [
			Subscription.make("service-map-route", searchHref($.props.search), (href) =>
				Stream.make(Msg.ReadRoute({ href })),
			),
			Subscription.make(
				"service-map-source",
				isReady ? sourceKeyOf(reads, windows.window, $.props.context.pinnedNamespace) : "",
				(key) =>
					key === "" || !isReady
						? Stream.empty
						: Stream.make(
								Msg.ReadSource({
									source: sourceGraphOf(inputsOf(reads), rows, windows.window),
									stored: stored.value,
								}),
							),
			),
			// Starts once the map exists, so its first emit reaches the map it gates.
			Subscription.make("service-map-motion", Option.isSome($.model.map), (hasMap) =>
				hasMap
					? Stream.map(ServiceMap.reducedMotionChanges, (message) => Msg.GotMapMessage({ message }))
					: Stream.empty,
			),
		]
	},
	view: (h, model) => ServiceMapView(h, model, h.props, h.queries),
})

/** The page drawn at a given Model (a laid-out, selected map): parity renders and lab stills. */
export const serviceMapProbe = (model: ServiceMapModel) =>
	ServiceMapDef.make({
		init: ($) => $.set(model),
		update: ($) => $.model,
		view: (h, current) => ServiceMapView(h, current, h.props, h.queries),
	})

/** Every read and write the page needs from the app. */
export const serviceMapLayers = [
	ResolveServiceMapWindow.layer,
	GetServiceMapFacets.layer,
	GetServiceMapBundle.layer,
	GetServiceMapCloudflare.layer,
	GetServiceMapPlanetScale.layer,
	ListPlanetScaleInventory.layer,
	ListCloudflareHyperdrives.layer,
	ReadServiceMapStored.layer,
	GetServiceDbSummary.layer,
	GetPlanetScaleBranchStats.layer,
	ReadSignalPresence.layer,
	ReadSessionGrants.layer,
	LoadChartRuntime.layer,
	ReadThemeColors.layer,
	RefreshServiceMap.layer,
	RetryServiceMapFacets.layer,
	LoadServiceMapWorld.layer,
	SaveServiceMapWorld.layer,
	...appRequestsLayer,
]

export const ServiceMapPage = ServiceMapPageNoDeps.pipe(Component.provide(serviceMapLayers))
