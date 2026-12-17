// Inputs and read responses for the service detail page.
import type { V2SourceMap } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import type { ServiceRuntime } from "../../kit/service-runtimes"
import type { Commit } from "../../kit/service-metrics/points"
import type { UptimeMonitor } from "../../kit/uptime/derive"
import type { ServiceSearch } from "../../route/search"
import type {
	ApiBucket,
	ApiOverview,
	DependencyBundle,
	Endpoint,
	EndpointDetail,
	Issue,
	OverviewData,
	Operation,
	RuntimeMetrics,
	ServiceDeploys,
	ServiceProfile,
	StatusRow,
	Usage,
	Workload,
} from "./data"

type Search = typeof ServiceSearch.Type

/** A read's answer: the value, a failure, or `undefined` for a read still out. */
export type Answer<A> = A | "failed" | undefined

/** A commit lookup: the commit, or the error tag it failed with. */
export type CommitAnswer = Commit | Readonly<{ failedWith: string }>

export type DetailAnswers = Readonly<{
	overview?: Answer<OverviewData>
	operations?: Answer<ReadonlyArray<Operation>>
	issues?: Answer<ReadonlyArray<Issue>>
	deploys?: Answer<ServiceDeploys>
	usage?: Answer<Usage>
	uptime?: Answer<
		Readonly<{ monitors: ReadonlyArray<UptimeMonitor>; grants: ReadonlyArray<Policy.Permission> }>
	>
	sourceMaps?: Answer<Readonly<{ maps: ReadonlyArray<V2SourceMap>; hasMore: boolean }>>
	workloads?: Answer<ReadonlyArray<Workload>>
	runtimes?: Answer<ReadonlyArray<ServiceRuntime>>
	runtimeMetrics?: Answer<RuntimeMetrics>
	dependencies?: Answer<DependencyBundle>
	endpoints?: Answer<ReadonlyArray<Endpoint>>
	apiOverview?: Answer<ApiOverview>
	endpointSeries?: Answer<ReadonlyArray<ApiBucket>>
	statusBreakdown?: Answer<ReadonlyArray<StatusRow>>
	endpointDetails?: ReadonlyMap<string, EndpointDetail>
	profile?: Answer<ServiceProfile>
	commits?: ReadonlyMap<string, CommitAnswer>
	deployBefore?: Answer<ReadonlyArray<Operation>>
	deployAfter?: Answer<ReadonlyArray<Operation>>
	shipped?: Answer<ServiceDeploys>
}>

export type DetailState = Readonly<{
	name: string
	serviceName: string
	search: Search
	nowMs: number
	audience?: "scoped"
	answers: DetailAnswers
}>
