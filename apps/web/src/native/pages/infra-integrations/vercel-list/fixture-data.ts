/**
 * The Vercel list's states for its baselines (and, later, parity, stories and lab), over the lab's
 * Vercel fixtures. Those read `Date.now()` when loaded: a test pins the clock to `NOW` before
 * importing this module (`vi.hoisted`), so the drawn times hold still.
 */
import { OrgId } from "@maple/domain"
import {
	type VercelAiGatewayResponse,
	type VercelDeploymentSummary,
	type VercelInfraLatencyBucket,
	type VercelInfraProject,
	type VercelInfraRequestBucket,
	VercelIntegrationStatus,
	type VercelSpeedInsightsResponse,
	type VercelWebAnalyticsResponse,
} from "@maple/domain/http"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Schema } from "effect"
import {
	VERCEL_AI_GATEWAY,
	VERCEL_BUCKETS,
	VERCEL_EMPTY_AI_GATEWAY,
	VERCEL_EMPTY_SPEED_INSIGHTS,
	VERCEL_EMPTY_WEB_ANALYTICS,
	VERCEL_LATENCY_BUCKETS,
	VERCEL_PROJECTS,
	VERCEL_SPEED_INSIGHTS,
	VERCEL_STATUS,
	VERCEL_TEAM_DEPLOYMENTS,
	VERCEL_TRACES_ONLY_PROJECTS,
	VERCEL_TRACES_ONLY_STATUS,
	VERCEL_WEB_ANALYTICS,
} from "../../../../lab/vercel-infra-fixtures"
import type { InfraVercelSearch } from "../../../../route/search"

export type VercelSearch = typeof InfraVercelSearch.Type

export const orgId = Schema.decodeSync(OrgId)("org_acme")
/** The clock the fixtures are read under. */
export const NOW = Date.UTC(2026, 9, 1, 12)

type Answer<A> = { readonly ok: A } | { readonly failed: LoadFailure }

export type VercelAnswers = Readonly<{
	search?: VercelSearch
	status?: Answer<VercelIntegrationStatus>
	projects?: Answer<ReadonlyArray<VercelInfraProject>>
	buckets?: Answer<ReadonlyArray<VercelInfraRequestBucket>>
	latency?: Answer<ReadonlyArray<VercelInfraLatencyBucket>>
	aiGateway?: Answer<VercelAiGatewayResponse>
	deployments?: Answer<ReadonlyArray<VercelDeploymentSummary>>
	speedInsights?: Answer<VercelSpeedInsightsResponse>
	webAnalytics?: Answer<VercelWebAnalyticsResponse>
	/** The chart library and theme colours are in, so the strips draw. */
	chartEnv?: boolean
}>

const failure = (message: string) => toLoadFailure(new Error(message))
const ok = <A>(value: A) => ({ ok: value })

const LOADED: VercelAnswers = {
	status: ok(VERCEL_STATUS),
	projects: ok(VERCEL_PROJECTS),
	buckets: ok(VERCEL_BUCKETS),
	latency: ok(VERCEL_LATENCY_BUCKETS),
	aiGateway: ok(VERCEL_AI_GATEWAY),
	deployments: ok(VERCEL_TEAM_DEPLOYMENTS),
	speedInsights: ok(VERCEL_SPEED_INSIGHTS),
	webAnalytics: ok(VERCEL_WEB_ANALYTICS),
	chartEnv: true,
}

export const VERCEL_STATES: ReadonlyArray<readonly [string, VercelAnswers]> = [
	["loading", {}],
	["status-error", { status: { failed: failure("Vercel status unavailable") } }],
	[
		"not-connected",
		{ status: ok(new VercelIntegrationStatus({ ...VERCEL_STATUS, connected: false, team: null })) },
	],
	["projects-loading", { status: ok(VERCEL_STATUS) }],
	["projects-error", { status: ok(VERCEL_STATUS), projects: { failed: failure("warehouse timeout") } }],
	["no-data", { ...LOADED, projects: ok([]) }],
	["loaded", LOADED],
	["charts-loading", { ...LOADED, chartEnv: false }],
	["reads-loading", { status: ok(VERCEL_STATUS), projects: ok(VERCEL_PROJECTS), chartEnv: true }],
	[
		"traces-only",
		{ ...LOADED, status: ok(VERCEL_TRACES_ONLY_STATUS), projects: ok(VERCEL_TRACES_ONLY_PROJECTS) },
	],
	["scoped", { ...LOADED, search: { scope: "erroring" } }],
	["searched", { ...LOADED, search: { q: "store" } }],
	["searched-empty", { ...LOADED, search: { q: "nothing-matches" } }],
	[
		"panels-failed",
		{
			...LOADED,
			buckets: { failed: failure("requests unavailable") },
			latency: { failed: failure("latency unavailable") },
			aiGateway: { failed: failure("AI Gateway unavailable") },
			deployments: { failed: failure("deployments unavailable") },
			speedInsights: { failed: failure("Speed Insights unavailable") },
			webAnalytics: { failed: failure("Web Analytics unavailable") },
		},
	],
	[
		"panels-empty",
		{
			...LOADED,
			aiGateway: ok(VERCEL_EMPTY_AI_GATEWAY),
			deployments: ok([]),
			speedInsights: ok(VERCEL_EMPTY_SPEED_INSIGHTS),
			webAnalytics: ok(VERCEL_EMPTY_WEB_ANALYTICS),
		},
	],
	[
		"custom-range",
		{ ...LOADED, search: { startTime: "2026-09-30 00:00:00", endTime: "2026-09-30 12:00:00" } },
	],
]
