// The service page's states its parity baselines draw: the route, the context and every read's answer.
import type { V2SourceMap } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import type { ServiceRuntime } from "../../../page/kit/service-runtimes"
import type { Commit } from "../../../page/kit/service-metrics/points"
import type { UptimeMonitor } from "../../../page/kit/uptime/derive"
import { downMonitor, httpMonitor } from "../../../page/kit/uptime/test-monitors"
import type { ServiceSearch } from "../../../route/search"
import {
	LAB_API_OVERVIEW,
	LAB_ENDPOINT_DETAILS,
	LAB_ENDPOINT_SERIES,
	LAB_ENDPOINTS,
	LAB_NOW,
	LAB_STATUS_ROWS,
} from "../../../lab/service-api-fixture"
import { PROFILES_NOW, PROFILES_PROFILE, PROFILES_SERVICE } from "../../../lab/service-profiles-fixture"
import {
	RUNTIMES_COMMITS,
	RUNTIMES_DEPENDENCIES,
	RUNTIMES_DEPLOY_AFTER,
	RUNTIMES_DEPLOY_BEFORE,
	RUNTIMES_DEPLOYS,
	RUNTIMES_ISSUES,
	RUNTIMES_NOW,
	RUNTIMES_OPERATIONS,
	RUNTIMES_POINTS,
	RUNTIMES_RELEASES,
	RUNTIMES_RUNTIMES,
	RUNTIMES_SERVICE,
	RUNTIMES_SHIPPED,
	RUNTIMES_SOURCE_MAPS,
	RUNTIMES_USAGE,
	SHA_DEPLOY,
} from "../../../lab/service-runtimes-fixture"
import type {
	ApiBucket,
	ApiOverview,
	DependencyBundle,
	Endpoint,
	EndpointDetail,
	Issue,
	OverviewData,
	Operation,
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
		Readonly<{ monitors: ReadonlyArray<UptimeMonitor>; grants: ReadonlyArray<Policy.PermissionName> }>
	>
	sourceMaps?: Answer<Readonly<{ maps: ReadonlyArray<V2SourceMap>; hasMore: boolean }>>
	workloads?: Answer<ReadonlyArray<Workload>>
	runtimes?: Answer<ReadonlyArray<ServiceRuntime>>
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
	hasProfiling?: boolean
	audience?: "scoped"
	answers: DetailAnswers
}>

const NOTHING_RUNS: DetailAnswers = {
	workloads: [],
	runtimes: [],
	uptime: { monitors: [], grants: [] },
	sourceMaps: { maps: [], hasMore: false },
}

/** Every Overview read of `fleet-api` answered from the runtimes lab fixture. */
const FLEET: DetailAnswers = {
	overview: {
		points: RUNTIMES_POINTS,
		releases: RUNTIMES_RELEASES,
		environments: ["production", "staging"],
	},
	operations: RUNTIMES_OPERATIONS,
	issues: RUNTIMES_ISSUES,
	deploys: RUNTIMES_DEPLOYS,
	usage: RUNTIMES_USAGE,
	uptime: { monitors: [], grants: Policy.allPermissions },
	sourceMaps: { maps: RUNTIMES_SOURCE_MAPS, hasMore: false },
	workloads: [],
	runtimes: RUNTIMES_RUNTIMES,
	dependencies: RUNTIMES_DEPENDENCIES,
	commits: RUNTIMES_COMMITS,
	deployBefore: RUNTIMES_DEPLOY_BEFORE,
	deployAfter: RUNTIMES_DEPLOY_AFTER,
	shipped: RUNTIMES_SHIPPED,
}

const MINUTE = 60_000

/** Ten deploys over the hour, newest first: past the eight the panel lists before "Show all". */
const MANY_DEPLOYS: ServiceDeploys = {
	deploys: Array.from({ length: 10 }, (_, index) => ({
		serviceName: RUNTIMES_SERVICE,
		environment: index % 2 === 0 ? "production" : "staging",
		commitSha: `v1.${20 - index}.0`,
		firstSeen: new Date(RUNTIMES_NOW - (5 + index * 5) * MINUTE).toISOString(),
		afterSpans: 900,
		afterErrors: index === 3 ? 60 : 2,
		afterP95Ms: index === 5 ? 180 : 80,
		beforeSpans: 900,
		beforeErrors: 2,
		beforeP95Ms: 80,
	})),
	verifyWindowSeconds: 1800,
	readUntil: new Date(RUNTIMES_NOW).toISOString(),
}

/** An unconnected repository: the first resolvable deploy's lookup fails as not connected. */
const NOT_CONNECTED: ReadonlyMap<string, CommitAnswer> = new Map([
	[SHA_DEPLOY, { failedWith: "IntegrationsNotConnectedError" }],
])

const API: DetailAnswers = {
	overview: { points: [], releases: [], environments: ["production"] },
	endpoints: LAB_ENDPOINTS,
	apiOverview: LAB_API_OVERVIEW,
	endpointSeries: LAB_ENDPOINT_SERIES,
	statusBreakdown: LAB_STATUS_ROWS,
	endpointDetails: LAB_ENDPOINT_DETAILS,
}

const PROFILES: DetailAnswers = { overview: { points: [], releases: [], environments: ["production"] } }

const fleet = (name: string, search: Search, answers: DetailAnswers): DetailState => ({
	name,
	serviceName: RUNTIMES_SERVICE,
	search: { timePreset: "1h", ...search },
	nowMs: RUNTIMES_NOW,
	answers,
})

/** Each state the baselines hold the page to. */
export const DETAIL_STATES: ReadonlyArray<DetailState> = [
	fleet("overview-loading", {}, {}),
	fleet("overview-failed", {}, { ...FLEET, overview: "failed" }),
	fleet("overview-loaded", {}, FLEET),
	fleet("overview-environment", { environments: ["production"] }, FLEET),
	fleet(
		"overview-uptime",
		{},
		{
			...FLEET,
			uptime: {
				monitors: [
					downMonitor({ service_name: RUNTIMES_SERVICE }),
					httpMonitor({ service_name: "other" }),
				],
				grants: Policy.allPermissions,
			},
		},
	),
	fleet(
		"overview-uptime-member",
		{},
		{ ...FLEET, uptime: { monitors: [httpMonitor({ service_name: RUNTIMES_SERVICE })], grants: [] } },
	),
	fleet("overview-panels-failed", {}, { ...FLEET, issues: "failed", deploys: "failed" }),
	fleet("overview-panels-loading", {}, { overview: FLEET.overview }),
	fleet(
		"overview-empty",
		{},
		{
			...NOTHING_RUNS,
			overview: { points: [], releases: [], environments: [] },
			operations: [],
			issues: [],
			deploys: {
				deploys: [],
				verifyWindowSeconds: 1800,
				readUntil: new Date(RUNTIMES_NOW).toISOString(),
			},
			usage: { totals: { logs: 0, traces: 0, metrics: 0, dataSize: 0 }, previous: null },
			dependencies: { serviceEdges: [], dbEdges: [], externalEdges: [] },
		},
	),
	fleet("overview-many-deploys", {}, { ...FLEET, deploys: MANY_DEPLOYS }),
	fleet("overview-not-connected", {}, { ...FLEET, commits: NOT_CONNECTED }),
	fleet("overview-deploy-open", { deploy: SHA_DEPLOY, deployEnv: "production" }, FLEET),
	fleet("operations", { tab: "operations" }, FLEET),
	fleet("operations-loading", { tab: "operations" }, { overview: FLEET.overview }),
	fleet("operations-failed", { tab: "operations" }, { overview: FLEET.overview, operations: "failed" }),
	fleet("dependencies", { tab: "dependencies" }, FLEET),
	fleet(
		"dependencies-failed",
		{ tab: "dependencies" },
		{ overview: FLEET.overview, dependencies: "failed" },
	),
	fleet("unknown-tab", { tab: "nope" }, FLEET),
	{ ...fleet("scoped", { tab: "operations" }, FLEET), audience: "scoped" },
	{ name: "api", serviceName: "ingest", search: { tab: "api" }, nowMs: LAB_NOW, answers: API },
	{
		name: "api-endpoint-open",
		serviceName: "ingest",
		search: { tab: "api", endpoint: "POST /v1/traces" },
		nowMs: LAB_NOW,
		answers: API,
	},
	{ name: "api-loading", serviceName: "ingest", search: { tab: "api" }, nowMs: LAB_NOW, answers: PROFILES },
	{
		name: "api-failed",
		serviceName: "ingest",
		search: { tab: "api" },
		nowMs: LAB_NOW,
		answers: { ...API, endpoints: "failed" },
	},
	{
		name: "profiles",
		serviceName: PROFILES_SERVICE,
		search: { timePreset: "1h", tab: "profiles" },
		nowMs: PROFILES_NOW,
		hasProfiling: true,
		answers: { ...PROFILES, profile: PROFILES_PROFILE },
	},
	{
		name: "profiles-empty",
		serviceName: PROFILES_SERVICE,
		search: { timePreset: "1h", tab: "profiles" },
		nowMs: PROFILES_NOW,
		hasProfiling: true,
		answers: { ...PROFILES, profile: null },
	},
	{
		name: "profiles-failed",
		serviceName: PROFILES_SERVICE,
		search: { timePreset: "1h", tab: "profiles" },
		nowMs: PROFILES_NOW,
		hasProfiling: true,
		answers: { ...PROFILES, profile: "failed" },
	},
	{
		name: "profiles-hidden",
		serviceName: PROFILES_SERVICE,
		search: { timePreset: "1h", tab: "profiles" },
		nowMs: PROFILES_NOW,
		answers: { ...FLEET, overview: PROFILES.overview },
	},
]
