/**
 * What the Vercel project page reads, as the Foldkit page's `sync`: the rail's reads on every tab,
 * the active tab's beside them, each drain-fed read only while its drain is on.
 */
import type { VercelIntegrationStatus } from "@maple/domain/http"
import type { TimeWindow } from "../../../../data/time-range"
import {
	type BreakdownInput,
	type FunctionSeriesInput,
	type ProjectInput,
	type SeriesInput,
	seriesInput,
	type WindowInput,
} from "../../../../page/infra-integrations/vercel/data"
import type { InfraVercelProjectSearch, VercelBreakdownBy, VercelProjectTab } from "../../../../route/search"

type Search = typeof InfraVercelProjectSearch.Type

export const tabOf = (search: Search): VercelProjectTab => {
	switch (search.tab) {
		case undefined:
			return "traffic"
		case "dependencies":
			return "functions"
		case "speedInsights":
		case "webAnalytics":
			return "users"
		default:
			return search.tab
	}
}

export const breakdownByOf = (search: Search): VercelBreakdownBy => search.by ?? "path"

/** The traffic tab's breakdown filter: a clicked row's dimension and value, when both are set. */
export const requestFilterOf = (
	search: Search,
): Readonly<{ filterBy: VercelBreakdownBy; filterValue: string }> | null =>
	search.filterBy === undefined || search.filterValue === undefined
		? null
		: { filterBy: search.filterBy, filterValue: search.filterValue }

export type ReadsInput = Readonly<{
	orgId: string
	projectId: string
	search: Search
	window: TimeWindow
	/** Null while it loads: the drain-fed reads that need it wait. */
	status: VercelIntegrationStatus | null
}>

type Org = Readonly<{ orgId: string }>

/** Each read's args, or `undefined` while its tab is not shown or its drain is off. */
export type Reads = Readonly<{
	projects: (Org & Readonly<{ startTime: string; endTime: string }>) | undefined
	buckets: (Org & SeriesInput) | undefined
	latency: (Org & SeriesInput) | undefined
	breakdown: (Org & BreakdownInput) | undefined
	detail: (Org & ProjectInput) | undefined
	aiGateway: (Org & SeriesInput) | undefined
	functions: (Org & ProjectInput) | undefined
	functionSeries: (Org & FunctionSeriesInput) | undefined
	dependencies: (Org & ProjectInput) | undefined
	speedInsights: (Org & WindowInput) | undefined
	webAnalytics: (Org & WindowInput) | undefined
}>

const when = <A>(isOn: boolean, args: A): A | undefined => (isOn ? args : undefined)

export const readsOf = ({ orgId, projectId, search, window, status }: ReadsInput): Reads => {
	const tab = tabOf(search)
	const traces = status?.tracesEnabled === true
	const org = { orgId }
	const series = { ...seriesInput(window), projectId }
	const filter = requestFilterOf(search)
	// The request series and the breakdown narrow to the clicked row; latency comes from traces,
	// which carry none of the breakdown's log attributes, so it is not read while a filter is on.
	const requestSeries: SeriesInput = filter === null ? series : { ...series, ...filter }
	const detail = { startTime: window.startTime, endTime: window.endTime, projectId }
	const dimension = breakdownByOf(search)
	const unfiltered: BreakdownInput =
		search.status === undefined
			? { ...detail, dimension }
			: { ...detail, dimension, status: search.status }
	const breakdown: BreakdownInput = filter === null ? unfiltered : { ...unfiltered, ...filter }
	const byRoute: FunctionSeriesInput =
		search.route === undefined ? series : { ...series, route: search.route }
	const functionSeries: FunctionSeriesInput =
		search.host === undefined ? byRoute : { ...byRoute, host: search.host }
	const speed: WindowInput =
		search.vitalsBy === undefined || search.vitalsValue === undefined
			? detail
			: { ...detail, filterBy: search.vitalsBy, filterValue: search.vitalsValue }
	const web: WindowInput =
		search.visitsBy === undefined || search.visitsValue === undefined
			? detail
			: { ...detail, filterBy: search.visitsBy, filterValue: search.visitsValue }
	const traffic = tab === "traffic"
	return {
		projects: { ...org, startTime: window.startTime, endTime: window.endTime },
		buckets: when(traffic, { ...org, ...requestSeries }),
		latency: when(traffic && traces && filter === null, { ...org, ...series }),
		breakdown: when(traffic, { ...org, ...breakdown }),
		detail: when(traffic, { ...org, ...detail }),
		aiGateway: when(tab === "aiGateway" && status?.aiGatewayEnabled === true, { ...org, ...series }),
		functions: when(traces, { ...org, ...detail }),
		functionSeries: when(tab === "functions" && traces, { ...org, ...functionSeries }),
		dependencies: when(traces, { ...org, ...detail }),
		speedInsights: when(tab === "users" && status?.speedInsightsEnabled === true, { ...org, ...speed }),
		webAnalytics: when(tab === "users" && status?.webAnalyticsEnabled === true, { ...org, ...web }),
	}
}
