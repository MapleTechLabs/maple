/** Cloudflare statuses and usage on the fixture clock, for the card's states, tests and the lab. */
import {
	CloudflareIntegrationStatus,
	CloudflareUsageResponse,
	type CloudflareServiceUsage,
} from "@maple/domain/http"
import { Number as Num, Array as Arr, Schema } from "effect"
import { ABSENT, INTEGRATIONS_NOW } from "../fixture-data"

const NOW = INTEGRATIONS_NOW
const HOUR = 3_600_000
type StatusEncoded = typeof CloudflareIntegrationStatus.Encoded
type ZoneEncoded = StatusEncoded["zones"][number]

const zone = (id: string, name: string, fields: Partial<ZoneEncoded> = {}): ZoneEncoded => ({
	id,
	name,
	enabled: true,
	lastSyncedAt: Num.subtract(NOW, 120_000),
	lastError: null,
	watermarkAt: Num.subtract(NOW, 600_000),
	backfillAt: null,
	watched: true,
	...fields,
})

const LIVE_ZONES: ReadonlyArray<ZoneEncoded> = [
	zone("z1", "acme.com"),
	zone("z2", "api.acme.com"),
	zone("z3", "staging.acme.com", { enabled: false, watched: false }),
]

const WORKERS = {
	enabled: true,
	lastSyncedAt: Num.subtract(NOW, 120_000),
	lastError: null,
	watermarkAt: Num.subtract(NOW, 600_000),
	backfillAt: null,
}

const account = (
	accountId: string,
	accountName: string,
	zones: ReadonlyArray<ZoneEncoded>,
	fields: Partial<NonNullable<StatusEncoded["accounts"]>[number]> = {},
): NonNullable<StatusEncoded["accounts"]>[number] => ({
	accountId,
	accountName,
	connectedByUserId: null,
	scope: "analytics:read zone:read",
	analyticsCapable: true,
	revoked: false,
	zones,
	workers: WORKERS,
	watchNewZones: true,
	...fields,
})

const status = (fields: Partial<StatusEncoded>): CloudflareIntegrationStatus => {
	const zones = fields.zones ?? LIVE_ZONES
	return Schema.decodeSync(CloudflareIntegrationStatus)({
		connected: true,
		accountId: "acc_acme",
		accountName: "Acme",
		connectedByUserId: null,
		scope: "analytics:read zone:read",
		analyticsCapable: true,
		connectedAt: Num.subtract(NOW, Num.multiply(2, 86_400_000)),
		accounts: [account("acc_acme", "Acme", zones)],
		zones,
		workers: WORKERS,
		...fields,
	})
}

/** Two zones and the Workers live, one zone paused by the customer. */
export const CF_LIVE = status({})

const MIXED_ZONES = [
	...LIVE_ZONES,
	zone("z4", "old.acme.com", { lastError: "zone is no longer present in the account" }),
	zone("z5", "docs.acme.com"),
	zone("z6", "cdn.acme.com", { enabled: false }),
	zone("z7", "shop.acme.com", { lastError: "GraphQL error: cannot query field httpRequests1mGroups" }),
]
/** Every row state: live, paused, issue, no data, disabled. */
export const CF_MIXED = status({ zones: MIXED_ZONES, accounts: [account("acc_acme", "Acme", MIXED_ZONES)] })

const BACKFILL_ZONES = [
	zone("z1", "acme.com", { backfillAt: Num.subtract(NOW, Num.multiply(12, HOUR)) }),
	zone("z2", "api.acme.com"),
]
/** Live, the last day still filling in behind. */
export const CF_BACKFILLING = status({
	zones: BACKFILL_ZONES,
	accounts: [account("acc_acme", "Acme", BACKFILL_ZONES)],
})

const FRESH_ZONES = [zone("z1", "acme.com", { lastSyncedAt: null, watermarkAt: null })]
/** Connected five minutes ago: zones known, nothing ingested yet. */
export const CF_COLLECTING = status({
	connectedAt: Num.subtract(NOW, 300_000),
	zones: FRESH_ZONES,
	workers: null,
	accounts: [account("acc_acme", "Acme", FRESH_ZONES, { workers: null })],
})

/** Connected a minute ago: nothing listed yet. */
export const CF_DISCOVERING = status({
	connectedAt: Num.subtract(NOW, 60_000),
	zones: [],
	workers: null,
	accounts: [account("acc_acme", "Acme", [], { workers: null })],
})

/** The grant predates the analytics scopes. */
export const CF_NEEDS_ACCESS = status({
	analyticsCapable: false,
	accounts: [account("acc_acme", "Acme", LIVE_ZONES, { analyticsCapable: false })],
})

/** No analytics scopes, nothing listed. */
export const CF_NEEDS_ACCESS_EMPTY = status({
	analyticsCapable: false,
	zones: [],
	workers: null,
	accounts: [account("acc_acme", "Acme", [], { analyticsCapable: false, workers: null })],
})

const REVOKED_ZONES = Arr.map(LIVE_ZONES, (z) => ({ ...z, lastError: "OAuth token revoked by the user" }))
/** Cloudflare refused the grant: every zone reports it. */
/** Cloudflare refused the account: the poller turned every zone off and left the reason. */
export const CF_REFUSED = status({
	zones: Arr.map(LIVE_ZONES, (z) => ({ ...z, enabled: false, lastError: "Cloudflare: access denied" })),
})
/** Access is back: only the zone the customer paused still carries the refusal. */
export const CF_REFUSAL_OVER = status({
	zones: Arr.map(LIVE_ZONES, (z) =>
		z.watched === false ? { ...z, lastError: "Cloudflare: access denied" } : z,
	),
})
/** Only the account's Workers are refused; its zones stream on. */
export const CF_WORKERS_REFUSED = status({
	workers: { ...WORKERS, enabled: false, lastError: "Cloudflare: access denied" },
})
export const CF_REVOKED = status({
	zones: REVOKED_ZONES,
	accounts: [account("acc_acme", "Acme", REVOKED_ZONES, { revoked: true })],
})

const STAGING_ZONES = Arr.map(Arr.range(1, 9), (n) => zone(`s${n}`, `site-${n}.acme.dev`))
/** Two accounts: one healthy, one without the analytics scopes; enough zones for the dialog's search. */
export const CF_MULTI = status({
	zones: [...LIVE_ZONES, ...STAGING_ZONES],
	accounts: [
		account("acc_acme", "Acme", LIVE_ZONES),
		account("acc_staging", "Acme Staging", STAGING_ZONES, {
			analyticsCapable: false,
			watchNewZones: false,
		}),
	],
})

export const CF_ABSENT = ABSENT.cloudflare

const buckets = (perHour: ReadonlyArray<number>) =>
	Arr.map(perHour, (requests, index) => ({
		bucketStart: Num.sum(
			Num.multiply(Math.floor(Num.divideUnsafe(Num.subtract(NOW, Num.multiply(23, HOUR)), HOUR)), HOUR),
			Num.multiply(index, HOUR),
		),
		requests,
		datapoints: requests,
	}))

const service = (
	kind: CloudflareServiceUsage["kind"],
	displayName: string,
	perHour: ReadonlyArray<number>,
): typeof CloudflareServiceUsage.Encoded => ({
	serviceName: `${kind === "zone" ? "cloudflare" : `cloudflare-${kind}`}/${displayName}`,
	kind,
	displayName,
	totalRequests: Arr.reduce(perHour, 0, (sum, n) => Num.sum(sum, n)),
	totalDatapoints: perHour.length,
	lastDataAt: perHour.length === 0 ? null : Num.subtract(NOW, 900_000),
	buckets: buckets(perHour),
})

const WORKER_NAMES = ["api-router", "auth", "images", "cron-sync", "webhooks", "search", "mailer", "idle"]

const usage = (services: ReadonlyArray<typeof CloudflareServiceUsage.Encoded>, previous: number) =>
	Schema.decodeSync(CloudflareUsageResponse)({
		windowStart: Num.subtract(NOW, Num.multiply(24, HOUR)),
		windowEnd: NOW,
		bucketSeconds: 3600,
		totalRequests: Arr.reduce(services, 0, (sum, s) => Num.sum(sum, s.totalRequests)),
		previousTotalRequests: previous,
		firewallBlockedEvents: 42,
		services,
	})

/** Traffic on two zones, a zone only the warehouse knows, and eight Workers (one idle). */
export const CF_USAGE = usage(
	[
		service("zone", "acme.com", [1200, 1500, 1800, 1400]),
		service("zone", "api.acme.com", [300, 450, 500, 420]),
		service("zone", "legacy.acme.com", [12, 0, 8, 4]),
		...Arr.map(WORKER_NAMES, (name, index) =>
			service(
				"worker",
				name,
				name === "idle"
					? []
					: [Num.multiply(100, Num.subtract(8, index)), 80, Num.multiply(60, Num.increment(index))],
			),
		),
	],
	9000,
)

/** Nothing ingested yet. */
export const CF_USAGE_EMPTY = usage([], 0)
