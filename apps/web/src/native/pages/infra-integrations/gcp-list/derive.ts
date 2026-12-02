/** The Google Cloud list's derived data (as the Foldkit `gcp/list/derive`), over plain read values. */
import { Array as Arr } from "effect"
import type { TimeWindow } from "../../../../data/time-range"
import { gcpMetricsState } from "../../../../page/infra-integrations/gcp/connector-state"
import type {
	FleetRead,
	GcpStatus,
	Resources,
	ResourcesQuery,
	SparkRead,
} from "../../../../page/infra-integrations/gcp/data"
import { gcpCloudSqlInstances } from "../../../../page/infra-integrations/gcp/inventory"
import {
	gcpListRows,
	gcpListScope,
	gcpRequestedView,
	gcpSparklineBucketSeconds,
	gcpSparks,
	gcpWindowSeconds,
	NO_GCP_SPARKS,
} from "../../../../page/infra-integrations/gcp/list-model"
import {
	gcpInfraNotice,
	gcpInfraSetupPending,
	type GcpView,
} from "../../../../page/infra-integrations/gcp/tabs"
import type { InfraGcpSearch } from "../../../../route/search"

type Search = typeof InfraGcpSearch.Type

/** The connections that collect metrics; none when metrics are off on all of them. */
export const metricsConnectors = (status: GcpStatus) =>
	Arr.filter(status.connectors, (connector) => connector.metrics_enabled)

export type MetricsConnectors = ReturnType<typeof metricsConnectors>

/** While a connection waits on its script or its first read, the status is re-read faster. */
export const isSettling = (status: GcpStatus, nowMs: number): boolean =>
	Arr.some(status.connectors, (connector) => {
		const kind = gcpMetricsState(connector, nowMs).kind
		return kind === "setup-pending" || kind === "setup-running" || kind === "waiting"
	})

export type PageState =
	| Readonly<{ _tag: "NotConnected" }>
	| Readonly<{ _tag: "SetupPending" }>
	| Readonly<{ _tag: "Infra"; connectors: MetricsConnectors }>

export const pageStateOf = (status: GcpStatus, nowMs: number): PageState => {
	if (status.connectors.length === 0) return { _tag: "NotConnected" }
	const connectors = metricsConnectors(status)
	if (connectors.length > 0 && gcpInfraSetupPending(connectors, nowMs)) return { _tag: "SetupPending" }
	return { _tag: "Infra", connectors }
}

export const requestedViewOf = (search: Search): GcpView | undefined =>
	gcpRequestedView(search.view, search.tab)

/** The seconds the fleet was read over; 0 before the window resolves. */
export const windowSecondsOf = (window: TimeWindow | null): number =>
	window === null ? 0 : gcpWindowSeconds(window.startTime, window.endTime)

export const sparksWindow = (window: TimeWindow) => ({
	...window,
	bucketSeconds: gcpSparklineBucketSeconds(window.startTime, window.endTime),
})

export const sparksOf = (window: TimeWindow | null, reads: ReadonlyArray<SparkRead> | null) =>
	window === null || reads === null ? NO_GCP_SPARKS : gcpSparks(reads, sparksWindow(window))

/** No metric connections and nothing collected before: the page asks to turn metrics on. */
export const isMetricsOff = (connectors: MetricsConnectors, fleet: ReadonlyArray<FleetRead> | null) =>
	connectors.length === 0 && fleet !== null && fleet.length === 0

/** `gcpListScope` over the fleet's rows, for which view shows (no sparklines, no inventory). */
export const listScopeOf = (search: Search, fleet: ReadonlyArray<FleetRead> | null, collecting: boolean) =>
	gcpListScope(
		fleet === null ? null : gcpListRows(fleet, NO_GCP_SPARKS, 0),
		{ view: requestedViewOf(search), project: search.project, region: search.region },
		collecting,
	)

/** The Cloud SQL inventory's instances, read only while that view shows. */
export const cloudSqlInstancesOf = (view: GcpView, inventory: Resources | null) =>
	view !== "cloudSql" || inventory === null ? undefined : gcpCloudSqlInstances(inventory.resources)

/** What the connections say, above the lists; `null` while the fleet loads. */
export const noticeOf = (
	fleet: ReadonlyArray<FleetRead> | null,
	connectors: MetricsConnectors,
	nowMs: number,
) => (fleet === null ? null : gcpInfraNotice(connectors, fleet.length > 0, nowMs))

/** The Resources view's query: an empty param is no filter. */
export const resourcesQueryOf = (search: Search): ResourcesQuery => {
	const typed: ResourcesQuery =
		search.type === undefined || search.type === "" ? {} : { assetType: search.type }
	return search.project === undefined || search.project === ""
		? typed
		: { ...typed, projectId: search.project }
}
