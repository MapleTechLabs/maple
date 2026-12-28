/** PlanetScale's card states: the Foldkit baselines, the Effect UI parity test and the lab draw each. */
import * as Policy from "@maple/domain/policy"
import {
	V2PlanetScaleDatabaseList,
	V2PlanetScaleIntegration,
	V2PlanetScaleOrganizationList,
} from "@maple/domain/http/v2"
import { DateTime, Number as Num, Schema } from "effect"
import { FAILURE, MEMBER } from "../detail/piece-states"
import { ABSENT, INTEGRATIONS_NOW } from "../fixture-data"

const iso = (agoMs: number) => DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(INTEGRATIONS_NOW, agoMs)))

const status = (fields: Partial<typeof V2PlanetScaleIntegration.Encoded>) =>
	Schema.decodeSync(V2PlanetScaleIntegration)({
		...Schema.encodeSync(V2PlanetScaleIntegration)(ABSENT.planetscale),
		...fields,
	})

const WEBHOOKS_ACTIVE = { state: "active", registered_databases: 2, databases: 2, last_error: null } as const

/** Bound to `acme`, polled two minutes ago, every database's webhook registered, preview branches excluded. */
const LIVE_FIELDS = {
	connected: true,
	organization: "acme",
	detected_permissions: { readDatabases: true },
	metrics_auth: "api",
	api_metrics: { last_polled_at: iso(120_000), last_error: null },
	scrape_target: {
		id: "00000000-0000-4000-8000-000000000001",
		object: "planetscale_integration.scrape_target",
		enabled: true,
		scrape_interval_seconds: 60,
		include_branches: [],
		exclude_branches: ["pr-*"],
		last_scrape_at: null,
		last_scrape_error: null,
	},
	webhooks: WEBHOOKS_ACTIVE,
	metrics_enabled: true,
	events_enabled: true,
	last_inventory_at: iso(300_000),
	last_inventory_error: null,
} satisfies Partial<typeof V2PlanetScaleIntegration.Encoded>

export const PS_LIVE = status(LIVE_FIELDS)
export const PS_SERVICE_TOKEN = status({
	...LIVE_FIELDS,
	metrics_auth: "service_token",
	api_metrics: null,
	scrape_target: { ...LIVE_FIELDS.scrape_target, exclude_branches: [], last_scrape_at: iso(30_000) },
})
/** Branch metrics switched off an hour ago, so the last poll is older than a stall. */
export const PS_METRICS_OFF = status({
	...LIVE_FIELDS,
	metrics_enabled: false,
	api_metrics: { last_polled_at: iso(3_600_000), last_error: null },
})
/** Metrics arrive, but the database listing is refused. */
export const PS_INVENTORY_FAILING = status({
	...LIVE_FIELDS,
	last_inventory_error: "PlanetScale answered 403",
})
export const PS_PENDING_ORG = status({ pending_org_selection: true })
/** Connected, the inventory still listing and no poll landed yet: the card watches for first metrics. */
export const PS_STARTING = status({
	...LIVE_FIELDS,
	api_metrics: { last_polled_at: null, last_error: null },
	last_inventory_at: null,
	webhooks: { state: "pending", registered_databases: 0, databases: 0, last_error: null },
})
export const PS_REVOKED = status({ ...LIVE_FIELDS, revoked_at: iso(3_600_000) })
export const PS_DEGRADED = status({
	...LIVE_FIELDS,
	api_metrics: { last_polled_at: iso(3_600_000), last_error: "PlanetScale answered 503" },
})
export const PS_WEBHOOKS_PENDING = status({
	...LIVE_FIELDS,
	webhooks: { state: "pending", registered_databases: 1, databases: 2, last_error: null },
})
export const PS_WEBHOOKS_FAILING = status({
	...LIVE_FIELDS,
	webhooks: {
		state: "failing",
		registered_databases: 1,
		databases: 2,
		last_error: "POST /webhooks answered 403: missing write_databases",
	},
})
export const PS_WEBHOOKS_OPTIONAL = status({
	...LIVE_FIELDS,
	webhooks: { state: "needs_reauthorization", registered_databases: 0, databases: 2, last_error: null },
})
export const PS_EVENTS_OFF = status({ ...LIVE_FIELDS, events_enabled: false })

const branch = (name: string, production = false) => ({
	id: `branch/${name}`,
	name,
	production,
	ready: true,
})

export const PS_DATABASES = Schema.decodeSync(V2PlanetScaleDatabaseList)({
	object: "planetscale_integration.database_list",
	databases: [
		{
			id: "database/one",
			object: "planetscale_integration.database",
			name: "acme-prod",
			kind: "postgresql",
			state: "ready",
			region: "us-east",
			plan: "scaler_pro",
			branches: [branch("main", true), branch("staging"), branch("pr-12"), branch("pr-13")],
		},
		{
			id: "database/two",
			object: "planetscale_integration.database",
			name: "acme-billing",
			kind: "mysql",
			state: "ready",
			region: "eu-west",
			plan: "base",
			branches: [branch("main", true), branch("preview-7")],
		},
	],
	last_inventory_at: iso(300_000),
})

export const PS_ORGANIZATIONS = Schema.decodeSync(V2PlanetScaleOrganizationList)({
	object: "planetscale_integration.organization_list",
	organizations: [
		{ id: "organization/acme", name: "acme" },
		{ id: "organization/acme-labs", name: "acme-labs" },
	],
})

type Answer<A> = Readonly<{ ok: A }> | Readonly<{ failed: typeof FAILURE }>

export type PlanetscaleCase = Readonly<{
	/** The status answer; absent: still loading. */
	status?: Answer<V2PlanetScaleIntegration>
	/** The inventory answer; absent: still loading. */
	databases?: Answer<V2PlanetScaleDatabaseList>
	grants?: ReadonlyArray<Policy.Permission>
	isStarting?: boolean
	dialog?: "open" | "pending"
	/** The first-metrics watch started 31 minutes before the clock, so it ran out. */
	isWatchExpired?: boolean
	/** The Metrics feature switch flipped off and saving. */
	isFeatureSaving?: boolean
	/** The Edit data dialog: its organizations answer (absent: loading), typed globs, a save out. */
	picker?: Readonly<{
		organizations?: Answer<V2PlanetScaleOrganizationList>
		include?: string
		exclude?: string
		isSaving?: boolean
	}>
}>

const live: PlanetscaleCase = { status: { ok: PS_LIVE }, databases: { ok: PS_DATABASES } }
const orgs = { organizations: { ok: PS_ORGANIZATIONS } } as const

export const PLANETSCALE_STATES: ReadonlyArray<readonly [string, PlanetscaleCase]> = [
	["loading", {}],
	["failed", { status: { failed: FAILURE } }],
	["not-connected", { status: { ok: ABSENT.planetscale } }],
	["pending-org", { status: { ok: PS_PENDING_ORG } }],
	["live", live],
	["live-service-token", { ...live, status: { ok: PS_SERVICE_TOKEN } }],
	["member", { ...live, grants: MEMBER }],
	["starting", { status: { ok: PS_STARTING } }],
	["watch-expired", { status: { ok: PS_STARTING }, isWatchExpired: true }],
	["revoked", { ...live, status: { ok: PS_REVOKED } }],
	["reconnecting", { ...live, status: { ok: PS_REVOKED }, isStarting: true }],
	["degraded", { ...live, status: { ok: PS_DEGRADED } }],
	["inventory-failing", { ...live, status: { ok: PS_INVENTORY_FAILING } }],
	["webhooks-pending", { ...live, status: { ok: PS_WEBHOOKS_PENDING } }],
	["webhooks-failing", { ...live, status: { ok: PS_WEBHOOKS_FAILING } }],
	["webhooks-optional", { ...live, status: { ok: PS_WEBHOOKS_OPTIONAL } }],
	["metrics-off", { ...live, status: { ok: PS_METRICS_OFF } }],
	["events-off", { ...live, status: { ok: PS_EVENTS_OFF } }],
	["feature-saving", { ...live, isFeatureSaving: true }],
	["picker-loading", { ...live, picker: {} }],
	["picker-failed", { ...live, picker: { organizations: { failed: FAILURE } } }],
	["picker", { ...live, picker: orgs }],
	["picker-branches", { ...live, picker: { ...orgs, include: "main, staging, pr-*", exclude: "pr-*" } }],
	["picker-saving", { ...live, picker: { ...orgs, isSaving: true } }],
	["disconnect-open", { ...live, dialog: "open" }],
	["disconnect-pending", { ...live, dialog: "pending" }],
]

/** When the expired watch started: 31 minutes before the fixture clock. */
export const EXPIRED_WATCH_START = Num.subtract(INTEGRATIONS_NOW, Num.multiply(31, 60_000))
