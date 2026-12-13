/** The Cloudflare list's fixture rows and states, shared by its baselines, parity, stories and lab. */
import {
	CloudflareAnalyticsZoneStatus,
	type CloudflareConnectedAccountStatus,
	CloudflareIntegrationStatus,
} from "@maple/domain/http"
import { Number as Num, DateTime, Array as Arr, String as Str } from "effect"
import type {
	PlatformResources,
	Status,
	Usage,
	WorkerRow,
	ZoneBucket,
	ZoneRow,
} from "../model/cloudflare/data"
import type { InfraCloudflareSearch } from "../../../route/search"
import {
	DEMO_ACCOUNT_STATUSES,
	DEMO_DURABLE_OBJECTS,
	DEMO_NOW,
	DEMO_WORKERS,
	MAKI_ACCOUNT_ID,
	MAKI_DURABLE_OBJECTS,
	MAKI_QUEUES,
	MAKI_WORKERS,
	MAKI_ZONE_SPARKS,
	MAKI_ZONES,
} from "../../../lab/cloudflare-fixture"
import { type Answer, FAILURE } from "../aws-list/fixture-data"

export { type Answer, FAILURE }

export type CloudflareSearch = typeof InfraCloudflareSearch.Type

export const NOW = DEMO_NOW
const MIN = 60_000

const zoneStatus = (name: string, watermarkAt: number | null) =>
	new CloudflareAnalyticsZoneStatus({
		id: name,
		name,
		enabled: true,
		lastSyncedAt: watermarkAt,
		lastError: null,
		watermarkAt,
	})

export const status = (
	overrides: Partial<ConstructorParameters<typeof CloudflareIntegrationStatus>[0]> = {},
) =>
	new CloudflareIntegrationStatus({
		connected: true,
		accountId: MAKI_ACCOUNT_ID,
		accountName: "Maki Account",
		connectedByUserId: null,
		scope: "analytics",
		analyticsCapable: true,
		connectedAt: Num.subtract(NOW, Num.multiply(Num.multiply(Num.multiply(3, 24), 60), MIN)),
		zones: Arr.map(MAKI_ZONES, (zone) =>
			zoneStatus(zone.zoneName, Num.subtract(NOW, Num.multiply(2, MIN))),
		),
		workers: null,
		...overrides,
	})

/** Hourly buckets over the 12h window, from the lab's sparkline series (keyed by service name). */
export const ZONE_BUCKETS: ReadonlyArray<ZoneBucket> = Arr.flatMap(
	[...MAKI_ZONE_SPARKS],
	([serviceName, values]) =>
		Arr.map(values, (requests, index) => ({
			serviceName,
			zoneName: Str.replace("cloudflare/", "")(serviceName),
			bucket: DateTime.formatIso(
				DateTime.makeUnsafe(
					Num.subtract(NOW, Num.multiply(Num.multiply(Num.subtract(12, index), 60), MIN)),
				),
			),
			requests,
			errors5xx: 0,
			cacheHits: 0,
			bytes: 0,
			visits: 0,
		})),
)

const PLATFORM: PlatformResources = { queues: MAKI_QUEUES, durableObjects: MAKI_DURABLE_OBJECTS }

export type CloudflareAnswers = Readonly<{
	search?: CloudflareSearch
	/** Unset: the read never answers (loading). */
	status?: Answer<Status>
	usage?: Answer<Usage>
	zones?: Answer<ReadonlyArray<ZoneRow>>
	timeseries?: Answer<ReadonlyArray<ZoneBucket>>
	workers?: Answer<ReadonlyArray<WorkerRow>>
	platform?: Answer<PlatformResources>
}>

const DATA = {
	zones: { ok: MAKI_ZONES },
	timeseries: { ok: ZONE_BUCKETS },
	workers: { ok: MAKI_WORKERS },
	platform: { ok: PLATFORM },
} satisfies CloudflareAnswers

const LOADED = { status: { ok: status() }, ...DATA } satisfies CloudflareAnswers

const EMPTY_DATA = {
	zones: { ok: [] },
	timeseries: { ok: [] },
	workers: { ok: [] },
	platform: { ok: { queues: [], durableObjects: [] } },
} satisfies CloudflareAnswers

const MULTI: ReadonlyArray<CloudflareConnectedAccountStatus> = DEMO_ACCOUNT_STATUSES

const MULTI_LOADED = {
	status: { ok: status({ accounts: MULTI }) },
	zones: { ok: MAKI_ZONES },
	timeseries: { ok: ZONE_BUCKETS },
	workers: { ok: DEMO_WORKERS },
	platform: {
		ok: {
			queues: Arr.map(MAKI_QUEUES, (queue) => ({ ...queue, accountId: "acct-maple" })),
			durableObjects: DEMO_DURABLE_OBJECTS,
		},
	},
} satisfies CloudflareAnswers

/** Every state the Foldkit view branched on. */
export const CLOUDFLARE_STATES: ReadonlyArray<readonly [string, CloudflareAnswers]> = [
	["loading", {}],
	["status-failed", { status: { failed: FAILURE } }],
	["not-connected", { status: { ok: status({ connected: false }) } }],
	["needs-permissions", { status: { ok: status({ analyticsCapable: false }) } }],
	["data-loading", { status: { ok: status() } }],
	["loaded", LOADED],
	["workers", { ...LOADED, search: { view: "workers" } }],
	["queues", { ...LOADED, search: { view: "queues" } }],
	["zones-scoped", { ...LOADED, search: { scope: "mostly4xx" } }],
	["zones-query", { ...LOADED, search: { q: "hazel" } }],
	["zones-query-empty", { ...LOADED, search: { q: "nothing-matches" } }],
	["workers-previews", { ...LOADED, search: { view: "workers", previews: true } }],
	["workers-scoped", { ...LOADED, search: { view: "workers", scope: "erroring" } }],
	["no-sparks", { ...LOADED, timeseries: { failed: FAILURE } }],
	["collecting", { ...LOADED, status: { ok: status({ zones: [zoneStatus("maple.dev", null)] }) } }],
	["no-traffic", { status: { ok: status() }, ...EMPTY_DATA }],
	[
		"discovering",
		{
			status: { ok: status({ zones: [], connectedAt: Num.subtract(NOW, Num.multiply(5, MIN)) }) },
			...EMPTY_DATA,
		},
	],
	["stalled", { status: { ok: status({ zones: [] }) }, ...EMPTY_DATA }],
	["multi-account", MULTI_LOADED],
	["multi-account-workers", { ...MULTI_LOADED, search: { view: "workers" } }],
	["multi-account-scoped", { ...MULTI_LOADED, search: { account: "acct-side" } }],
	[
		"custom-range",
		{ ...LOADED, search: { startTime: "2026-10-14 02:00:00", endTime: "2026-10-14 08:00:00" } },
	],
]
