/** The PlanetScale pages' fixture status, inventory and stats, and the list's states (baselines, parity, stories, lab). */
import { OrgId } from "@maple/domain"
import type { V2PlanetScaleDatabase } from "@maple/domain/http/v2"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Schema } from "effect"
import type {
	DatabaseList,
	DatabaseStat,
	PlanetscaleStatus,
} from "../../../../page/infra-integrations/planetscale/data"
import type { InfraPlanetscaleSearch } from "../../../../route/search"

export type PlanetscaleSearch = typeof InfraPlanetscaleSearch.Type

export const orgId = Schema.decodeSync(OrgId)("org_acme")
export const NOW = Date.UTC(2026, 9, 1, 12)
export const WINDOW = { startTime: "2026-10-01 00:00:00", endTime: "2026-10-01 12:00:00" }
const JUST_NOW = "2026-10-01T11:58:00.000Z"

type Answer<A> = { readonly ok: A } | { readonly failed: LoadFailure }

export type PlanetscaleAnswers = Readonly<{
	search?: PlanetscaleSearch
	status?: Answer<PlanetscaleStatus>
	databases?: Answer<DatabaseList>
	stats?: Answer<ReadonlyArray<DatabaseStat>>
}>

export const status = (overrides: Partial<PlanetscaleStatus> = {}): PlanetscaleStatus => ({
	object: "planetscale_integration",
	connected: true,
	pending_org_selection: false,
	organization: "acme",
	connected_by_user_id: null,
	detected_permissions: { readMetricsEndpoints: true },
	metrics_auth: "api",
	api_metrics: { last_polled_at: JUST_NOW, last_error: null },
	scrape_target: null,
	webhooks: { state: "active", registered_databases: 3, databases: 3, last_error: null },
	last_inventory_at: JUST_NOW,
	last_inventory_error: null,
	revoked_at: null,
	expires_at: null,
	...overrides,
})

export const database = (
	name: string,
	kind: string,
	region: string,
	state: string | null = "ready",
	branches: ReadonlyArray<string> = ["main"],
): V2PlanetScaleDatabase => ({
	id: `database/${name}`,
	object: "planetscale_integration.database",
	name,
	kind,
	state,
	region,
	plan: "scaler_pro",
	branches: Arr.map(branches, (branch, index) => ({
		id: `branch/${name}-${branch}`,
		name: branch,
		production: index === 0,
		ready: true,
	})),
})

export const DATABASES: ReadonlyArray<V2PlanetScaleDatabase> = [
	database("maple", "postgresql", "us-east", "ready", ["main", "staging"]),
	database("maple-eu", "postgresql", "eu-central"),
	database("billing", "mysql", "us-west", "sleeping"),
]

export const inventory = (
	databases: ReadonlyArray<V2PlanetScaleDatabase> = DATABASES,
	lastInventoryAt: string | null = JUST_NOW,
): DatabaseList => ({
	object: "planetscale_integration.database_list",
	last_inventory_at: lastInventoryAt,
	databases,
})

export const stat = (
	name: string,
	connectionsAvg: number,
	cpu: number,
	mem: number,
	storage: number | null,
	lag: number,
): DatabaseStat => ({
	database: name,
	connectionsAvg,
	connectionsMax: connectionsAvg,
	cpuMaxPercent: cpu,
	memMaxPercent: mem,
	replicaLagMaxSeconds: lag,
	storageUsedPercent: storage,
})

export const STATS: ReadonlyArray<DatabaseStat> = [
	stat("maple", 125.366, 35, 94, 83, 5.28),
	stat("maple-eu", 41.166, 45, 91, 60, 7.63),
	stat("billing", 12, 8, 40, null, 0.4),
]

const failure = (message: string) => toLoadFailure(new Error(message))
const ok = <A>(value: A) => ({ ok: value })

const LOADED: PlanetscaleAnswers = {
	status: ok(status()),
	databases: ok(inventory()),
	stats: ok(STATS),
}

/** No metric ever landed: the setup card, and the table without its metric columns. */
const NEVER = status({ api_metrics: { last_polled_at: null, last_error: null } })

export const PLANETSCALE_STATES: ReadonlyArray<readonly [string, PlanetscaleAnswers]> = [
	["loading", {}],
	["status-error", { status: { failed: failure("PlanetScale status unavailable") } }],
	["not-connected", { status: ok(status({ connected: false, organization: null })) }],
	["inventory-loading", { status: ok(status()) }],
	["inventory-error", { status: ok(status()), databases: { failed: failure("inventory unavailable") } }],
	["no-databases", { status: ok(status()), databases: ok(inventory([])), stats: ok([]) }],
	["loaded", LOADED],
	["stats-loading", { status: ok(status()), databases: ok(inventory()) }],
	["stats-error", { ...LOADED, stats: { failed: failure("warehouse timeout") } }],
	["never-collected", { ...LOADED, status: ok(NEVER), stats: ok([]) }],
	["revoked", { ...LOADED, status: ok(status({ revoked_at: "2026-10-01T10:00:00.000Z" })) }],
	[
		"metrics-failing",
		{
			...LOADED,
			status: ok(status({ api_metrics: { last_polled_at: JUST_NOW, last_error: "401 Unauthorized" } })),
		},
	],
	["inventory-stale", { ...LOADED, databases: ok(inventory(DATABASES, "2026-10-01T08:00:00.000Z")) }],
	["inventory-failing", { ...LOADED, status: ok(status({ last_inventory_error: "403 Forbidden" })) }],
	[
		"custom-range",
		{ ...LOADED, search: { startTime: "2026-09-30 00:00:00", endTime: "2026-09-30 12:00:00" } },
	],
]
