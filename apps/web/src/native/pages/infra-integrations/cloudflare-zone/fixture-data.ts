/** The Cloudflare zone page's fixture reads and states, shared by its baselines (and, once ported, parity, stories and lab). */
import { CloudflareAnalyticsZoneStatus, CloudflareInfraZoneFacetsResponse } from "@maple/domain/http"
import { Array as Arr } from "effect"
import type {
	Status,
	TopTraffic,
	ZoneBreakdown,
	ZoneDetail,
	ZoneDns,
	ZoneFacets,
	ZoneRow,
	ZoneSecurity,
} from "../../../../page/infra-integrations/cloudflare/data"
import type { InfraCloudflareZoneSearch } from "../../../../route/search"
import {
	MAPLE_DEV_CACHE,
	MAPLE_DEV_PATHS,
	MAPLE_DEV_ROW,
	MAPLE_DEV_STATUS,
} from "../../../../lab/cloudflare-fixture"
import { type Answer, FAILURE, NOW, orgId, status } from "../cloudflare-list/fixture-data"

export { type Answer, FAILURE, NOW, orgId }

export type ZoneSearch = typeof InfraCloudflareZoneSearch.Type

export const ZONE = MAPLE_DEV_ROW.zoneName

const ZONE_STATUS = status({
	zones: [
		new CloudflareAnalyticsZoneStatus({
			id: ZONE,
			name: ZONE,
			enabled: true,
			lastSyncedAt: NOW,
			lastError: null,
			watermarkAt: NOW,
		}),
	],
})

export const DETAIL: ZoneDetail = {
	statusBuckets: MAPLE_DEV_STATUS,
	cacheBuckets: MAPLE_DEV_CACHE,
	latencyBuckets: [],
	ignoredFilters: [],
	latencyIgnoredFilters: [],
}

/** 4.4M queries, 4 names that only NXDOMAIN. */
export const DNS: ZoneDns = {
	buckets: [{ bucket: "2026-10-14 00:00:00", responseCode: "NOERROR", queries: 4_400_000 }],
	names: Arr.map(["a", "b", "c", "d"], (name) => ({
		queryName: `${name}.maple.dev`,
		queries: 1,
		nxdomain: 1,
	})),
	ignoredFilters: [],
}

export const SECURITY: ZoneSecurity = {
	buckets: [
		{ bucket: "2026-10-14 02:00:00", action: "block", events: 120 },
		{ bucket: "2026-10-14 03:00:00", action: "managed_challenge", events: 40 },
	],
	top: [
		{ source: "firewallManaged", action: "block", ruleId: "100015", host: "maple.dev", events: 120 },
		{
			source: "waf",
			action: "managed_challenge",
			ruleId: "rate-limit",
			host: "api.maple.dev",
			events: 40,
		},
	],
	ignoredFilters: [],
}

const facet = (names: ReadonlyArray<string>) =>
	Arr.map(names, (name, index) => ({ name, count: 100 - index * 10 }))

export const FACETS: ZoneFacets = new CloudflareInfraZoneFacetsResponse({
	data: {
		hosts: facet(["maple.dev", "api.maple.dev"]),
		cacheStatuses: facet(["hit", "miss", "dynamic"]),
		statusClasses: facet(["2xx", "4xx", "5xx"]),
		paths: facet(["/", "/docs"]),
		countries: facet(["US", "DE"]),
		methods: facet(["GET", "POST"]),
		protocols: facet(["HTTP/2"]),
		deviceTypes: facet(["desktop", "mobile"]),
	},
})

export type ZoneAnswers = Readonly<{
	search?: ZoneSearch
	/** Unset: the read never answers (loading). */
	status?: Answer<Status>
	detail?: Answer<ZoneDetail>
	dns?: Answer<ZoneDns>
	security?: Answer<ZoneSecurity>
	facets?: Answer<ZoneFacets>
	zones?: Answer<ReadonlyArray<ZoneRow>>
	breakdown?: Answer<ZoneBreakdown>
	/** The live long-tail lookup, once asked for. */
	liveTraffic?: Answer<TopTraffic>
	/** False holds the chart library unloaded. */
	charts?: boolean
}>

const LOADED = {
	status: { ok: ZONE_STATUS },
	detail: { ok: DETAIL },
	dns: { ok: DNS },
	security: { ok: SECURITY },
	facets: { ok: FACETS },
	zones: { ok: [MAPLE_DEV_ROW] },
	breakdown: { ok: MAPLE_DEV_PATHS },
} satisfies ZoneAnswers

/** Every state the Foldkit view branched on. */
export const ZONE_STATES: ReadonlyArray<readonly [string, ZoneAnswers]> = [
	["loading", {}],
	["loaded", LOADED],
	["charts-loading", { ...LOADED, charts: false }],
	["detail-failed", { ...LOADED, detail: { failed: FAILURE } }],
	["breakdown-failed", { ...LOADED, breakdown: { failed: FAILURE } }],
	[
		"breakdown-loading",
		{
			status: LOADED.status,
			detail: LOADED.detail,
			dns: LOADED.dns,
			security: LOADED.security,
			facets: LOADED.facets,
			zones: LOADED.zones,
		},
	],
	["dns", { ...LOADED, search: { tab: "dns" } }],
	["dns-failed", { ...LOADED, search: { tab: "dns" }, dns: { failed: FAILURE } }],
	["security", { ...LOADED, search: { tab: "security" } }],
	["filtered", { ...LOADED, search: { statusClasses: ["5xx"], countries: ["US"] } }],
	["path-contains", { ...LOADED, search: { pathContains: "/api" } }],
	[
		"custom-range",
		{ ...LOADED, search: { startTime: "2026-10-14 02:00:00", endTime: "2026-10-14 08:00:00" } },
	],
]
