/** The Supabase list's fixture rows and states, shared by its baselines, parity, story tests and lab. */
import { OrgId } from "@maple/domain"
import {
	SupabaseIntegrationStatus,
	SupabaseLogIssuesResponse,
	SupabaseProjectInsights,
} from "@maple/domain/http"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Schema } from "effect"
import type {
	SupabaseFleetInsights,
	SupabaseProjectRow,
} from "../../../../page/infra-integrations/supabase/model"
import type { InfraSupabaseSearch } from "../../../../route/search"

export type SupabaseSearch = typeof InfraSupabaseSearch.Type

export const orgId = Schema.decodeSync(OrgId)("org_acme")
export const NOW = Date.UTC(2026, 9, 1, 12)
export const WINDOW = { startTime: "2026-10-01 06:00:00", endTime: "2026-10-01 12:00:00" }

type Answer<A> = { readonly ok: A } | { readonly failed: LoadFailure }

export type SupabaseAnswers = Readonly<{
	search?: SupabaseSearch
	status?: Answer<SupabaseIntegrationStatus>
	projects?: Answer<ReadonlyArray<SupabaseProjectRow>>
	issues?: Answer<SupabaseLogIssuesResponse>
	insights?: SupabaseFleetInsights
}>

export const project = (
	ref: string,
	name: string,
	metricsEnabled: boolean,
	lifecycle = "ACTIVE_HEALTHY",
	logsEnabled = metricsEnabled,
) => ({
	ref,
	name,
	region: "eu-central-1",
	status: lifecycle,
	metricsEnabled,
	logDrainEnabled: false,
	logDrainError: null,
	logDrainSourceId: null,
	logDrains: [],
	logDrainsCheckedAt: null,
	logsEnabled,
	logsLastPolledAt: null,
	logsError: null,
	lastSeenAt: NOW,
})

const PROJECTS = [
	project("storefrontaaaaaaaaaa", "storefront", true),
	project("newprojectaaaaaaaaaa", "new-project", true),
	project("sandboxaaaaaaaaaaaaa", "sandbox", false, "INACTIVE"),
]

export const status = (
	overrides: Readonly<Record<string, unknown>> = {},
	projects: ReadonlyArray<ReturnType<typeof project>> = PROJECTS,
) =>
	Schema.decodeUnknownSync(SupabaseIntegrationStatus)({
		configured: true,
		connected: true,
		organization: { id: "o1", slug: "acme", name: "Acme" },
		connectedByUserId: null,
		connectedAt: null,
		revoked: false,
		lastDiscoveryAt: NOW,
		lastDiscoveryError: null,
		projects,
		...overrides,
	})

export const row = (projectRef: string, overrides: Partial<SupabaseProjectRow> = {}): SupabaseProjectRow => ({
	projectRef,
	cpuAvg: 0.2,
	cpuMax: 0.35,
	memoryAvg: 0.5,
	memoryMax: 0.62,
	memoryTotal: 1e9,
	diskUsedMax: 0.14,
	diskSize: 8e9,
	dbSize: 10_802_867,
	connectionsAvg: 5,
	connectionsMax: 7,
	maxConnections: 60,
	requests: 1_000,
	requestsPerMinute: 2.8,
	errors5xx: 4,
	issueCount: 12,
	lastSeen: "2026-10-01 12:00:00",
	...overrides,
})

const lint = (level: "ERROR" | "WARN", title: string, advisor = "security") => ({
	advisor,
	name: title,
	title,
	level,
	categories: ["SECURITY"],
	description: "",
	detail: "",
	remediation: "",
	schema: null,
	object: null,
	objectType: null,
	cacheKey: title,
})

export const insights = (projectRef: string, checked = true) =>
	Schema.decodeUnknownSync(SupabaseProjectInsights)({
		projectRef,
		advisors: checked
			? {
					error: [lint("ERROR", "RLS disabled in public")],
					warn: [lint("WARN", "Unindexed foreign keys", "performance")],
					info: [],
				}
			: { error: [], warn: [], info: [] },
		advisorsCheckedAt: checked ? NOW : null,
		advisorsError: null,
		topQueries: [],
		queriesCheckedAt: null,
		queriesError: null,
	})

export const issues = (count: number) =>
	Schema.decodeUnknownSync(SupabaseLogIssuesResponse)({
		issues: Array.from({ length: count }, (_, index) => ({
			projectRef: index % 2 === 0 ? "storefrontaaaaaaaaaa" : "newprojectaaaaaaaaaa",
			source: index % 3 === 0 ? "postgres_logs" : "edge_logs",
			message: `relation "orders_${index}" does not exist`,
			maxSeverity: index === 0 ? 17 : 13,
			count: 120 - index * 10,
			lastSeen: "2026-10-01 11:59:00",
		})),
	})

const ROWS = [row("storefrontaaaaaaaaaa"), row("sandboxaaaaaaaaaaaaa", { connectionsMax: 58, cpuAvg: 0.93 })]

const failure = (message: string) => toLoadFailure(new Error(message))
const ok = <A>(value: A) => ({ ok: value })

const FLEET: SupabaseFleetInsights = {
	insights: [insights("storefrontaaaaaaaaaa"), insights("newprojectaaaaaaaaaa")],
	failedRefs: [],
}

const LOADED: SupabaseAnswers = {
	status: ok(status()),
	projects: ok(ROWS),
	issues: ok(issues(8)),
	insights: FLEET,
}

export const SUPABASE_STATES: ReadonlyArray<readonly [string, SupabaseAnswers]> = [
	["loading", {}],
	["status-error", { status: { failed: failure("Supabase status unavailable") } }],
	["not-connected", { status: ok(status({ connected: false, organization: null }, [])) }],
	[
		"not-configured",
		{ status: ok(status({ configured: false, connected: false, organization: null }, [])) },
	],
	["projects-loading", { status: ok(status()) }],
	["projects-error", { status: ok(status()), projects: { failed: failure("warehouse timeout") } }],
	["no-projects", { status: ok(status({}, [])), projects: ok([]) }],
	["loaded", LOADED],
	["revoked", { ...LOADED, status: ok(status({ revoked: true })) }],
	["panels-loading", { status: ok(status()), projects: ok(ROWS) }],
	[
		"panels-failed",
		{
			...LOADED,
			issues: { failed: failure("log issues unavailable") },
			insights: { insights: [], failedRefs: ["storefrontaaaaaaaaaa", "newprojectaaaaaaaaaa"] },
		},
	],
	[
		"no-logs",
		{
			...LOADED,
			status: ok(
				status({}, [project("storefrontaaaaaaaaaa", "storefront", true, "ACTIVE_HEALTHY", false)]),
			),
			projects: ok([row("storefrontaaaaaaaaaa")]),
			issues: ok(issues(0)),
			insights: { insights: [insights("storefrontaaaaaaaaaa", false)], failedRefs: [] },
		},
	],
	[
		"quiet",
		{
			...LOADED,
			issues: ok(issues(0)),
			insights: {
				insights: [
					Schema.decodeUnknownSync(SupabaseProjectInsights)({
						...insights("storefrontaaaaaaaaaa", false),
						advisorsCheckedAt: NOW,
					}),
				],
				failedRefs: ["sandboxaaaaaaaaaaaaa"],
			},
		},
	],
	["orphaned", { ...LOADED, projects: ok([...ROWS, row("goneaaaaaaaaaaaaaaaa")]) }],
	[
		"custom-range",
		{ ...LOADED, search: { startTime: "2026-09-30 00:00:00", endTime: "2026-09-30 12:00:00" } },
	],
]
