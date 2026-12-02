/** The Railway list's fixture rows and states, shared by its baselines, parity, story tests and lab. */
import { OrgId } from "@maple/domain"
import { RailwayEnvironmentStatus, RailwayIntegrationStatus } from "@maple/domain/http"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Schema } from "effect"
import type { RailwayServiceRow } from "../../../../page/infra-integrations/railway/model"
import type { InfraRailwaySearch } from "../../../../route/search"

export type RailwaySearch = typeof InfraRailwaySearch.Type

export const orgId = Schema.decodeSync(OrgId)("org_acme")
export const WINDOW = { startTime: "2026-10-01 06:00:00", endTime: "2026-10-01 12:00:00" }
export const NOW = Date.UTC(2026, 9, 1, 12)
const SYNCED = NOW - 4 * 60_000

type Answer<A> = { readonly ok: A } | { readonly failed: LoadFailure }

export type RailwayAnswers = Readonly<{
	search?: RailwaySearch
	/** Unset: the read never answers (loading). */
	status?: Answer<RailwayIntegrationStatus>
	services?: Answer<ReadonlyArray<RailwayServiceRow>>
}>

export const environment = (
	environmentId: string,
	overrides: Partial<RailwayEnvironmentStatus> = {},
): RailwayEnvironmentStatus =>
	new RailwayEnvironmentStatus({
		projectId: "prj_shop",
		projectName: "acme-shop",
		environmentId,
		environmentName: environmentId === "env_prod" ? "production" : "staging",
		serviceCount: 3,
		enabled: true,
		lastSyncedAt: SYNCED,
		lastError: null,
		...overrides,
	})

export const status = (
	overrides: Partial<RailwayIntegrationStatus> = {},
	environments: ReadonlyArray<RailwayEnvironmentStatus> = [environment("env_prod"), environment("env_stg")],
): RailwayIntegrationStatus =>
	new RailwayIntegrationStatus({
		connected: true,
		workspaceNames: "Acme",
		connectedByUserId: null,
		connectedAt: NOW - 86_400_000,
		authFailed: false,
		lastSyncedAt: SYNCED,
		lastError: null,
		environments,
		...overrides,
	})

export const service = (
	serviceName: string,
	memoryAvg: number,
	overrides: Partial<RailwayServiceRow> = {},
): RailwayServiceRow => ({
	environmentId: "env_prod",
	serviceId: `svc_${serviceName}`,
	serviceName,
	projectName: "acme-shop",
	environmentName: "production",
	cpuAvg: 0.12,
	cpuMax: 0.4,
	cpuLimit: 8,
	memoryAvg,
	memoryMax: memoryAvg * 1.6,
	memoryLimit: 8e9,
	replicas: 1,
	lastSeen: "2026-10-01 11:58:00",
	...overrides,
})

export const SERVICES: ReadonlyArray<RailwayServiceRow> = [
	service("api", 6.2e8, { cpuAvg: 0.42, cpuMax: 1.8, replicas: 3, cpuLimit: 4, memoryLimit: 4e9 }),
	service("postgres", 1.9e9, { cpuAvg: 0.08, cpuMax: 0.3 }),
	service("worker", 3.1e8, { cpuAvg: 2.4, cpuMax: 12.5, cpuLimit: 16 }),
	service("redis", 4.4e7, { cpuAvg: 0.004, cpuMax: 0.011, memoryLimit: 1e9 }),
	service("web", 2.2e8, {
		environmentId: "env_stg",
		environmentName: "staging",
		lastSeen: "2026-10-01 10:40:00",
	}),
]

/** Every service on the plan's ceiling: no "Of limit" column. */
const UNIFORM_LIMITS = [
	service("api", 6.2e8),
	service("worker", 3.1e8, { serviceName: "", serviceId: "svc_unnamed" }),
]

const failure = (message: string) => toLoadFailure(new Error(message))

const ok = <A>(value: A) => ({ ok: value })

export const RAILWAY_STATES: ReadonlyArray<readonly [string, RailwayAnswers]> = [
	["loading", {}],
	["status-error", { status: { failed: failure("Railway status unavailable") } }],
	["not-connected", { status: ok(status({ connected: false }, [])) }],
	["services-loading", { status: ok(status()) }],
	["services-error", { status: ok(status()), services: { failed: failure("warehouse timeout") } }],
	["empty", { status: ok(status()), services: ok([]) }],
	[
		"syncing-empty",
		{
			status: ok(status({}, [environment("env_prod", { lastSyncedAt: null }), environment("env_stg")])),
			services: ok([]),
		},
	],
	["loaded", { status: ok(status()), services: ok(SERVICES) }],
	["query", { search: { q: "re" }, status: ok(status()), services: ok(SERVICES) }],
	["filtered-empty", { search: { q: "nothing" }, status: ok(status()), services: ok(SERVICES) }],
	[
		"custom-range",
		{
			search: { startTime: "2026-09-30 00:00:00", endTime: "2026-09-30 12:00:00" },
			status: ok(status()),
			services: ok(SERVICES),
		},
	],
	["auth-failed", { status: ok(status({ authFailed: true })), services: ok(SERVICES) }],
	[
		"sync-failing",
		{
			status: ok(status({}, [environment("env_prod", { lastError: "Railway API returned 502" })])),
			services: ok(SERVICES),
		},
	],
	[
		"pending-and-unknown",
		{
			status: ok(status({}, [environment("env_prod", { lastSyncedAt: null })])),
			services: ok(SERVICES),
		},
	],
	["uniform-limits", { status: ok(status()), services: ok(UNIFORM_LIMITS) }],
]
