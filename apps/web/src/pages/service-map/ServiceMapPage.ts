/** `/service-map`: the service map. One instance per org; search changes arrive as props. */
import { parseWarehouseDateTime } from "@maple/query-client"
import { ReadTopology } from "../../queries/deployments"
import { Component, Subscription } from "effect/ui"
import { Html } from "effect/ui/html"
import * as Policy from "@maple/domain/policy"
import * as ServiceMap from "@maple/views/service-map/map/service-map"
import { Option, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { isClerkAuthEnabled } from "../../platform/auth-mode"
import { ServiceMapSearch } from "../../route/search"
import { appRequestsLayer } from "../../app-requests"
import { nativePageProps } from "../../context"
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
import { DEFAULT_PRESET, deploymentEnvOf, scopedRows, selectedEnvironment, sourceGraphOf } from "./derive"
import {
	LoadServiceMapWorld,
	RefreshServiceMap,
	RetryServiceMapFacets,
	SaveServiceMapWorld,
	ServiceMapMessage as Msg,
} from "./messages"
import { dbSummaryInput, heldOf, inputsOf, selectedDatabase, sourceKeyOf, windowsOf } from "./reads"
import { init, searchHref, type StepContext, ServiceMapModel, update } from "./update"
import { wiringState } from "./DeclaredBindings"
import { sourceForView } from "./wiring"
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
			onChange: (result) =>
				AsyncResult.isFailure(result) ? Msg.ChangedWiringOpen({ open: false }) : undefined,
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
		topology: {
			query: ReadTopology,
			// The dialog unmounts without wiring. A later successful retry must not reopen it.
			onChange: (result) =>
				AsyncResult.isFailure(result) || (AsyncResult.isSuccess(result) && result.value.length === 0)
					? Msg.ChangedWiringOpen({ open: false })
					: undefined,
			dropPrevious: true,
			args: ({ props, queries }) => {
				const windows = windowsOf(queries.windows)
				const environment = deploymentEnvOf(environmentOf(props, queries.facets))
				return props.context.canReadDeployments &&
					props.context.pinnedNamespace === null &&
					windows &&
					environment
					? {
							orgId: props.context.orgId,
							environments: [environment],
							asOf: parseWarehouseDateTime(windows.window.endTime),
						}
					: undefined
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

const contextOf = (props: ServiceMapProps): StepContext => ({
	orgId: props.context.orgId,
	search: props.search,
})

export const ServiceMapPageNoDeps = ServiceMapDef.make({
	init: ($) => $.set(init($.props.search)),
	update: ($, message) => {
		const next = update($.model, message, contextOf($.props))
		return $.set(next.model).run(...next.commands)
	},
	subscriptions: ($) => {
		const windows = windowsOf($.queries.windows)
		const reads = $.queries
		const stored = heldOf(reads.stored)
		const pinnedNamespace = $.props.context.pinnedNamespace
		const bundle = Option.getOrNull(heldOf(reads.bundle))
		const rows = scopedRows(bundle?.value ?? null, pinnedNamespace)
		const wiring = wiringState($.props, reads)
		const view = $.props.search.view ?? "2d"
		const environment = environmentOf($.props, reads.facets)
		const focusService = view === "2d" ? undefined : $.props.search.focusService
		const isReady = windows !== null && bundle !== null && rows !== null && Option.isSome(stored)
		return [
			Subscription.make("service-map-route", searchHref($.props.search), (href) =>
				Stream.make(Msg.ReadRoute({ href })),
			),
			Subscription.make(
				"service-map-source",
				isReady
					? `${view}|${focusService ?? ""}|${environment}|${sourceKeyOf(reads, windows.window, pinnedNamespace, wiring)}`
					: "",
				(key) => {
					if (key === "" || !isReady) return Stream.empty
					const graph = sourceGraphOf(inputsOf(reads), rows, windows.window)
					const source = sourceForView(graph, wiring, {
						view,
						focusService,
						input: bundle.input,
						environment,
						pinnedNamespace,
						window: windows.window,
					})
					return Stream.make(Msg.ReadSource({ source, stored: stored.value }))
				},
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
	ReadTopology.layer,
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
] as const

export const ServiceMapPage = ServiceMapPageNoDeps.pipe(Component.provide(serviceMapLayers))
