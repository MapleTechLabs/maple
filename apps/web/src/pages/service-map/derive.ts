import { AppRoute, hrefOf } from "../../route"
import type { TimeSearch } from "../../kit/view-tabs"
import { parseWarehouseDateTime } from "@maple/query-client"
import { SERVICE_RUNTIME_KINDS } from "@maple/domain/service-runtimes"
import { buildSourceGraph, type SourceGraph } from "@maple/views/service-map/map/graph"
import type { Focus } from "@maple/views/service-map/map/state"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"
import type { TimeWindow } from "../../data/time-range"
import type { ServiceMapSearch } from "../../route/search"
import type {
	CloudflareStats,
	HyperdriveConfig,
	MapBundle,
	PlanetScaleDatabase,
	PlanetScaleStats,
} from "./data"

// The pure halves of the service map page and its view, as `page/service-map/derive` over the
// map's settled reads instead of the Foldkit Model.

export type Search = typeof ServiceMapSearch.Type

/** The "All environments" option, kept in the URL so the explicit choice sticks. */
export const ALL_ENVIRONMENTS = "__all__"

export const DEFAULT_PRESET = "12h"

/**
 * Default to production; before facets resolve assume it exists, only a confirmed no-production
 * org shows all. `facets` is the last answer held, a failed refetch keeping it.
 */
export const selectedEnvironment = (search: Search, facets: Option.Option<ReadonlyArray<string>>): string => {
	const hasProduction = Option.match(facets, {
		onNone: () => true,
		onSome: (environments) => environments.includes("production"),
	})
	return search.environment ?? (hasProduction ? "production" : ALL_ENVIRONMENTS)
}

export const deploymentEnvOf = (environment: string): string | undefined =>
	environment === ALL_ENVIRONMENTS ? undefined : environment

/** What the map shows: its links open the next page on the same range and environment. */
type LinkScope = Readonly<{ window: TimeSearch; environment: string }>

/** The map's reads take an empty environment as no filter, so its links do too. */
const environmentsOf = (environment: string): ReadonlyArray<string> | undefined =>
	environment === ALL_ENVIRONMENTS || environment === "" ? undefined : [environment]

export const serviceHrefOf =
	({ window, environment }: LinkScope) =>
	(serviceName: string): string =>
		hrefOf(
			AppRoute.Service({
				serviceName,
				search: { ...window, environments: environmentsOf(environment) },
			}),
		)

/** Span scope: most services never own a trace's root span. */
export const tracesHrefOf = ({ window, environment }: LinkScope, serviceId: string): string =>
	hrefOf(
		AppRoute.Traces({
			search: {
				...window,
				services: [serviceId],
				deploymentEnvs: environmentsOf(environment),
				rootOnly: false,
			},
		}),
	)

/** The URL's focus (`focusService`, `focusHops`, `focusMode`). */
export const focusOf = (search: Search): Option.Option<Focus> =>
	search.focusService === undefined
		? Option.none()
		: Option.some({
				serviceId: search.focusService,
				hops: search.focusHops ?? 1,
				mode: search.focusMode ?? "dim",
			})

/** Defaults stay out of the URL. */
export const withFocus = (search: Search, focus: Option.Option<Focus>): Search =>
	Option.match(focus, {
		onNone: () => ({ ...search, focusService: undefined, focusHops: undefined, focusMode: undefined }),
		onSome: (next) => ({
			...search,
			focusService: next.serviceId,
			focusHops: next.hops !== 1 ? next.hops : undefined,
			focusMode: next.mode !== "dim" ? next.mode : undefined,
		}),
	})

export const durationSecondsOf = (window: TimeWindow): number =>
	Num.ReducerMax.combine(
		1,
		Num.divideUnsafe(
			Num.subtract(parseWarehouseDateTime(window.endTime), parseWarehouseDateTime(window.startTime)),
			1000,
		),
	)

/** The reads the graph is built from, as each last settled; `null` until one answered. */
export type MapInputs = Readonly<{
	bundle: MapBundle | null
	cloudflare: CloudflareStats | null
	planetscaleStats: PlanetScaleStats | null
	planetscaleInventory: ReadonlyArray<PlanetScaleDatabase>
	hyperdrives: ReadonlyArray<HyperdriveConfig>
}>

export const NO_INPUTS: MapInputs = {
	bundle: null,
	cloudflare: null,
	planetscaleStats: null,
	planetscaleInventory: [],
	hyperdrives: [],
}

/**
 * The client-side namespace pin: drop out-of-namespace services and everything only they touch,
 * and blank `serviceNamespace` (one namespace has nothing left to group).
 */
export const scopedRows = (bundle: MapBundle | null, pinnedNamespace: string | null) => {
	if (bundle === null) return null
	const members =
		pinnedNamespace === null
			? null
			: new Set(
					Arr.map(
						Arr.filter(bundle.overview, (row) => row.serviceNamespace === pinnedNamespace),
						(row) => row.serviceName,
					),
				)
	const isMember = (service: string) => members === null || members.has(service)
	return {
		edges: Arr.filter(
			bundle.edges,
			(edge) => isMember(edge.sourceService) && isMember(edge.targetService),
		),
		dbEdges: Arr.filter(bundle.dbEdges, (edge) => isMember(edge.sourceService)),
		overviews:
			members === null
				? bundle.overview
				: Arr.map(
						Arr.filter(bundle.overview, (row) => isMember(row.serviceName)),
						(row) => ({ ...row, serviceNamespace: "" }),
					),
		workloads: Arr.filter(bundle.workloads, (workload) => isMember(workload.serviceName)),
		runtimes: Arr.filter(bundle.runtimes, (runtime) => isMember(runtime.serviceName)),
		platforms: bundle.platforms,
	}
}
export type ScopedRows = NonNullable<ReturnType<typeof scopedRows>>

/** `buildFlowElements` over the scoped rows and whichever overlays have landed. */
export const sourceGraphOf = (inputs: MapInputs, rows: ScopedRows, window: TimeWindow): SourceGraph => {
	const platforms = new Map(Arr.map(rows.platforms, (row) => [row.serviceName, row.platform]))
	const runtimes = new Map(
		Arr.flatMap(rows.platforms, (row) => (row.runtime ? [[row.serviceName, row.runtime] as const] : [])),
	)
	const identities = new Map(
		Arr.flatMap(rows.platforms, (row) =>
			row.identity === undefined ? [] : [[row.serviceName, row.identity] as const],
		),
	)
	const faasNames = new Map(
		Arr.flatMap(rows.platforms, (row) =>
			row.faasName ? [[row.serviceName, row.faasName] as const] : [],
		),
	)
	return buildSourceGraph({
		edges: [...rows.edges],
		dbEdges: [...rows.dbEdges],
		serviceOverviews: [...rows.overviews],
		durationSeconds: durationSecondsOf(window),
		serviceWorkloads: [...rows.workloads],
		serviceRunsOn: new Map(
			Arr.map(
				rows.runtimes,
				(runtime) => [runtime.serviceName, SERVICE_RUNTIME_KINDS[runtime.kind].short] as const,
			),
		),
		platforms,
		runtimes,
		identities,
		cloudflareServices: inputs.cloudflare?.services ?? [],
		faasNames,
		planetscaleDatabases: new Map(
			Arr.map(inputs.planetscaleInventory, (db) => [Str.toLowerCase(db.name), db]),
		),
		planetscaleStats: inputs.planetscaleStats?.databases ?? [],
		hyperdriveConfigs: inputs.hyperdrives,
	})
}
