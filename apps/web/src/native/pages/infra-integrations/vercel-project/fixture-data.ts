/**
 * The Vercel project page's states for its baselines (and, later, parity, stories and lab), over the
 * lab's Vercel fixtures. Those read `Date.now()` when loaded: a test pins the clock to `NOW` before
 * importing this module (`vi.hoisted`), so the drawn times hold still.
 */
import {
	type VercelAiGatewayResponse,
	type VercelDeploymentSummary,
	type VercelInfraBreakdownRow,
	type VercelInfraDependency,
	type VercelInfraFunction,
	type VercelInfraFunctionBucket,
	type VercelInfraLatencyBucket,
	type VercelInfraProject,
	type VercelInfraProjectDetailResponse,
	type VercelInfraRequestBucket,
	VercelIntegrationStatus,
	type VercelSpeedInsightsResponse,
	type VercelWebAnalyticsResponse,
} from "@maple/domain/http"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import {
	VERCEL_ALL_DRAINS_STATUS,
	VERCEL_API_AI_GATEWAY,
	VERCEL_API_DEPLOYMENTS,
	VERCEL_API_DETAIL,
	VERCEL_BREAKDOWN,
	VERCEL_BUCKETS,
	VERCEL_DEPENDENCIES,
	VERCEL_EMPTY_AI_GATEWAY,
	VERCEL_EMPTY_SPEED_INSIGHTS,
	VERCEL_EMPTY_WEB_ANALYTICS,
	VERCEL_FUNCTION_BUCKETS,
	VERCEL_FUNCTIONS,
	VERCEL_LATENCY_BUCKETS,
	VERCEL_PROJECT_SPEED_INSIGHTS,
	VERCEL_PROJECTS,
	VERCEL_STATUS,
	VERCEL_WEB_ANALYTICS,
} from "../../../../lab/vercel-infra-fixtures"
import type { InfraVercelProjectSearch } from "../../../../route/search"

export { NOW, orgId } from "../vercel-list/fixture-data"

export type VercelProjectSearch = typeof InfraVercelProjectSearch.Type

/** The project every state shows unless it names another. */
export const PROJECT_ID = "prj_api"

type Answer<A> = { readonly ok: A } | { readonly failed: LoadFailure }

export type ProjectAnswers = Readonly<{
	projectId?: string
	search?: VercelProjectSearch
	status?: Answer<VercelIntegrationStatus>
	projects?: Answer<ReadonlyArray<VercelInfraProject>>
	buckets?: Answer<ReadonlyArray<VercelInfraRequestBucket>>
	latency?: Answer<ReadonlyArray<VercelInfraLatencyBucket>>
	breakdown?: Answer<ReadonlyArray<VercelInfraBreakdownRow>>
	detail?: Answer<VercelInfraProjectDetailResponse>
	deployments?: Answer<ReadonlyArray<VercelDeploymentSummary>>
	aiGateway?: Answer<VercelAiGatewayResponse>
	functions?: Answer<ReadonlyArray<VercelInfraFunction>>
	functionSeries?: Answer<ReadonlyArray<VercelInfraFunctionBucket>>
	dependencies?: Answer<ReadonlyArray<VercelInfraDependency>>
	speedInsights?: Answer<VercelSpeedInsightsResponse>
	webAnalytics?: Answer<VercelWebAnalyticsResponse>
	/** The chart library and theme colours are in, so the charts draw. */
	chartEnv?: boolean
}>

const failure = (message: string) => ({ failed: toLoadFailure(new Error(message)) })
const ok = <A>(value: A) => ({ ok: value })

/** Every read answered, every drain on. */
const LOADED: ProjectAnswers = {
	status: ok(VERCEL_ALL_DRAINS_STATUS),
	projects: ok(VERCEL_PROJECTS),
	buckets: ok(VERCEL_BUCKETS),
	latency: ok(VERCEL_LATENCY_BUCKETS),
	breakdown: ok(VERCEL_BREAKDOWN.rows),
	detail: ok(VERCEL_API_DETAIL),
	deployments: ok(VERCEL_API_DEPLOYMENTS),
	aiGateway: ok(VERCEL_API_AI_GATEWAY),
	functions: ok(VERCEL_FUNCTIONS),
	functionSeries: ok(VERCEL_FUNCTION_BUCKETS),
	dependencies: ok(VERCEL_DEPENDENCIES),
	speedInsights: ok(VERCEL_PROJECT_SPEED_INSIGHTS),
	webAnalytics: ok(VERCEL_WEB_ANALYTICS),
	chartEnv: true,
}

const { aiGateway: _aiGateway, ...AI_PENDING } = LOADED

/** The default drains: logs and traces, AI Gateway; no Speed Insights or Web Analytics. */
const DEFAULT_DRAINS: ProjectAnswers = { ...LOADED, status: ok(VERCEL_STATUS) }

const NO_TRACES = new VercelIntegrationStatus({ ...VERCEL_ALL_DRAINS_STATUS, tracesEnabled: false })
const NO_LOGS = new VercelIntegrationStatus({ ...VERCEL_ALL_DRAINS_STATUS, logsEnabled: false })
const NO_AI = new VercelIntegrationStatus({ ...VERCEL_ALL_DRAINS_STATUS, aiGatewayEnabled: false })

export const PROJECT_STATES: ReadonlyArray<readonly [string, ProjectAnswers]> = [
	["loading", {}],
	["status-error", { ...LOADED, status: failure("Vercel status unavailable") }],
	["reads-loading", { status: ok(VERCEL_ALL_DRAINS_STATUS), chartEnv: true }],
	["loaded", LOADED],
	["charts-loading", { ...LOADED, chartEnv: false }],
	["default-drains", DEFAULT_DRAINS],
	["unknown-project", { ...LOADED, projectId: "prj_gone" }],
	["requests-failed", { ...LOADED, buckets: failure("requests unavailable") }],
	["detail-failed", { ...LOADED, detail: failure("error logs unavailable") }],
	["breakdown-failed", { ...LOADED, breakdown: failure("breakdown unavailable") }],
	["logs-off", { ...LOADED, status: ok(NO_LOGS) }],
	["breakdown-by-status", { ...LOADED, search: { by: "status", status: "5xx" } }],
	["breakdown-filtered", { ...LOADED, search: { filterBy: "path", filterValue: "/api/checkout" } }],
	["functions", { ...LOADED, search: { tab: "functions" } }],
	["functions-route", { ...LOADED, search: { tab: "functions", route: "/api/checkout" } }],
	["functions-traces-off", { ...LOADED, status: ok(NO_TRACES), search: { tab: "functions" } }],
	[
		"functions-failed",
		{
			...LOADED,
			search: { tab: "functions" },
			functions: failure("functions unavailable"),
			functionSeries: failure("function series unavailable"),
			dependencies: failure("dependencies unavailable"),
		},
	],
	["builds", { ...LOADED, search: { tab: "builds" } }],
	["builds-empty", { ...LOADED, search: { tab: "builds" }, deployments: ok([]) }],
	[
		"builds-failed",
		{ ...LOADED, search: { tab: "builds" }, deployments: failure("deployments unavailable") },
	],
	["users", { ...LOADED, search: { tab: "users" } }],
	["users-picked", { ...LOADED, search: { tab: "users", vitalsBy: "device", vitalsValue: "mobile" } }],
	["users-off", { ...DEFAULT_DRAINS, search: { tab: "users" } }],
	[
		"users-empty",
		{
			...LOADED,
			search: { tab: "users" },
			speedInsights: ok(VERCEL_EMPTY_SPEED_INSIGHTS),
			webAnalytics: ok(VERCEL_EMPTY_WEB_ANALYTICS),
		},
	],
	["ai-gateway", { ...LOADED, search: { tab: "aiGateway" } }],
	["ai-gateway-empty", { ...LOADED, search: { tab: "aiGateway" }, aiGateway: ok(VERCEL_EMPTY_AI_GATEWAY) }],
	["ai-gateway-off", { ...LOADED, status: ok(NO_AI), search: { tab: "aiGateway" } }],
	["ai-gateway-loading", { ...AI_PENDING, search: { tab: "aiGateway" } }],
	[
		"custom-range",
		{ ...LOADED, search: { startTime: "2026-09-30 00:00:00", endTime: "2026-09-30 12:00:00" } },
	],
]
