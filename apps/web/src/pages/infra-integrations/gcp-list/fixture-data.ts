/** The Google Cloud list's fixture reads and states, shared by its baselines (and, once ported, parity, stories and lab). */
import { GcpResourcesResponse } from "@maple/domain/http"
import { encodePublicId, PublicIdPrefixes, V2GcpIntegration } from "@maple/domain/http/v2"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { DateTime, Option, Number as Num, Array as Arr, Schema, String as Str } from "effect"
import type { FleetRead, GcpStatus, Resources, SparkRead } from "../model/gcp/data"
import type { InfraGcpSearch } from "../../../route/search"
import { CLOUD_SQL_INSTANCES, END, FLEET, SPARKLINE_READS } from "../../../lab/gcp-infra-fixture"
import { type Answer, FAILURE } from "../cloudflare-list/fixture-data"

export { type Answer, FAILURE }

export type GcpSearch = typeof InfraGcpSearch.Type

/** The fixture's window ends now. */
export const NOW =
	Option.getOrUndefined(DateTime.make(`${Str.replace(" ", "T")(END)}Z`))?.epochMilliseconds ?? Number.NaN

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms))

type ConnectorOverrides = Readonly<Record<string, unknown>>

const connector = (index: number, overrides: ConnectorOverrides = {}) => ({
	id: encodePublicId(PublicIdPrefixes.gcpConnector, `00000000-0000-4000-8000-00000000000${index}`),
	object: "gcp_connector",
	scope_type: "organization",
	scope_id: "123456789",
	project_id: "acme-prod",
	logs_enabled: true,
	metrics_enabled: true,
	security_enabled: false,
	created_at: iso(Num.subtract(NOW, Num.multiply(86_400_000, 7))),
	last_log_received_at: iso(Num.subtract(NOW, 60_000)),
	last_log_error: null,
	applied_logs_enabled: true,
	applied_metrics_enabled: true,
	setup_reported_at: iso(Num.subtract(NOW, Num.multiply(86_400_000, 6))),
	last_metrics_received_at: iso(Num.subtract(NOW, 60_000)),
	last_metrics_error: null,
	discovered_project_count: 3,
	last_resources_error: null,
	...overrides,
})

/** The integration with these connectors (none: not connected). */
export const gcpStatus = (connectors: ReadonlyArray<ConnectorOverrides | null>): GcpStatus =>
	Schema.decodeUnknownSync(V2GcpIntegration)({
		object: "gcp_integration",
		metrics_available: true,
		connectors: Arr.map(connectors, (overrides, index) =>
			connector(Num.increment(index), overrides ?? {}),
		),
	})

export const CONNECTED = gcpStatus([null])

export const FLEET_READS: ReadonlyArray<FleetRead> = FLEET
export const SPARK_READS: ReadonlyArray<SparkRead> = SPARKLINE_READS

const SQL_INSTANCE = "sqladmin.googleapis.com/Instance"

/** `acme-prod:orders-db` is in `acme-prod`. */
const projectOf = (id: string) => Str.split(":")(id)[0]

/** The Cloud SQL inventory the view reads its tiers and limits from. */
export const CLOUD_SQL_INVENTORY: Resources = new GcpResourcesResponse({
	resources: Arr.map(CLOUD_SQL_INSTANCES, ({ id, name, ...details }) => ({
		name: `//cloudsql.googleapis.com/projects/${projectOf(id)}/instances/${name}`,
		assetType: SQL_INSTANCE,
		projectId: projectOf(id),
		location: "us-central1",
		displayName: null,
		state: "RUNNABLE",
		labels: {},
		details,
	})),
	total: CLOUD_SQL_INSTANCES.length,
	types: [{ assetType: SQL_INSTANCE, count: CLOUD_SQL_INSTANCES.length }],
	projects: ["acme-prod", "acme-data", "acme-staging"],
})

const resource = (assetType: string, project: string, path: string, labels: Record<string, string> = {}) => ({
	name: `//${path}`,
	assetType,
	projectId: project,
	location: "us-central1",
	displayName: null,
	state: "ACTIVE",
	labels,
	details: null,
})

/** The Resources view's inventory: a few types over two projects. */
export const RESOURCES: Resources = new GcpResourcesResponse({
	resources: [
		resource(
			"run.googleapis.com/Service",
			"acme-prod",
			"run.googleapis.com/projects/acme-prod/locations/us-central1/services/checkout-api",
			{ team: "payments" },
		),
		resource(
			"pubsub.googleapis.com/Topic",
			"acme-prod",
			"pubsub.googleapis.com/projects/acme-prod/topics/orders",
		),
		resource(
			"storage.googleapis.com/Bucket",
			"acme-data",
			"storage.googleapis.com/projects/_/buckets/acme-exports",
		),
	],
	total: 3,
	types: [
		{ assetType: "run.googleapis.com/Service", count: 1 },
		{ assetType: "pubsub.googleapis.com/Topic", count: 1 },
		{ assetType: "storage.googleapis.com/Bucket", count: 1 },
	],
	projects: ["acme-data", "acme-prod"],
})

export const NO_RESOURCES: Resources = new GcpResourcesResponse({
	resources: [],
	total: 0,
	types: [],
	projects: [],
})

/** The URL's search: the fixtures cover 12 hours, so the window does too unless a state picks one. */
export const searchOf = (answers: GcpListAnswers): GcpSearch =>
	answers.search?.startTime === undefined
		? { timePreset: "12h", ...answers.search }
		: (answers.search ?? {})

export type GcpListAnswers = Readonly<{
	search?: GcpSearch
	/** Unset: the read never answers (loading). */
	status?: Answer<GcpStatus>
	fleet?: Answer<ReadonlyArray<FleetRead>>
	sparks?: Answer<ReadonlyArray<SparkRead>>
	cloudSqlInventory?: Answer<Resources>
	resources?: Answer<Resources>
	/** False holds the chart library unloaded. */
	charts?: boolean
}>

const LOADED = {
	status: { ok: CONNECTED },
	fleet: { ok: FLEET_READS },
	sparks: { ok: SPARK_READS },
} satisfies GcpListAnswers

const failed = (failure: LoadFailure) => ({ failed: failure })

/** Every state the Foldkit view branched on. */
export const GCP_LIST_STATES: ReadonlyArray<readonly [string, GcpListAnswers]> = [
	["loading", {}],
	["status-failed", { status: failed(FAILURE) }],
	["not-connected", { status: { ok: gcpStatus([]) } }],
	[
		"setup-pending",
		{
			status: {
				ok: gcpStatus([
					{
						setup_reported_at: null,
						created_at: iso(Num.subtract(NOW, 60_000)),
						last_metrics_received_at: null,
						applied_metrics_enabled: false,
					},
				]),
			},
		},
	],
	[
		"metrics-off",
		{
			status: {
				ok: gcpStatus([
					{
						metrics_enabled: false,
						applied_metrics_enabled: false,
						last_metrics_received_at: null,
					},
				]),
			},
			fleet: { ok: [] },
		},
	],
	[
		"waiting",
		{
			status: {
				ok: gcpStatus([
					{ last_metrics_received_at: null, setup_reported_at: iso(Num.subtract(NOW, 60_000)) },
				]),
			},
			fleet: { ok: [] },
		},
	],
	["fleet-loading", { status: LOADED.status }],
	["fleet-failed", { status: LOADED.status, fleet: failed(FAILURE) }],
	["services", LOADED],
	["sparks-loading", { status: LOADED.status, fleet: LOADED.fleet }],
	["charts-loading", { ...LOADED, charts: false }],
	["pubsub", { ...LOADED, search: { view: "pubsub" } }],
	[
		"cloud-sql",
		{ ...LOADED, search: { view: "cloudSql" }, cloudSqlInventory: { ok: CLOUD_SQL_INVENTORY } },
	],
	["cloud-sql-inventory-loading", { ...LOADED, search: { view: "cloudSql" } }],
	["searched", { ...LOADED, search: { q: "checkout" } }],
	["scoped", { ...LOADED, search: { scope: "serving5xx" } }],
	["project", { ...LOADED, search: { project: "acme-prod" } }],
	["region", { ...LOADED, search: { region: "us-central1" } }],
	["resources", { ...LOADED, search: { view: "resources" }, resources: { ok: RESOURCES } }],
	[
		"resources-filtered",
		{
			...LOADED,
			search: { view: "resources", type: "run.googleapis.com/Service", project: "acme-prod" },
			resources: { ok: RESOURCES },
		},
	],
	["resources-loading", { ...LOADED, search: { view: "resources" } }],
	["resources-failed", { ...LOADED, search: { view: "resources" }, resources: failed(FAILURE) }],
	["resources-empty", { ...LOADED, search: { view: "resources" }, resources: { ok: NO_RESOURCES } }],
	[
		"custom-range",
		{ ...LOADED, search: { startTime: "2026-10-14 02:00:00", endTime: "2026-10-14 08:00:00" } },
	],
]
