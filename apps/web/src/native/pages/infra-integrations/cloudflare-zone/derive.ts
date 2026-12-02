/** The zone page's derived data (as the Foldkit `cloudflare/zone/derive`), over plain read values. */
import type { Tone } from "@maple/ui/lib/tone"
import { chartBucketSeconds } from "@maple/views/charts/infra-metric-series"
import { Array as Arr, Option, String as Str } from "effect"
import type {
	BreakdownDimension,
	Status,
	ZoneDetail,
	ZoneDns,
	ZoneRow,
	ZoneSecurity,
} from "../../../../page/infra-integrations/cloudflare/data"
import {
	type CloudflareFilterKey,
	type CloudflareFilters,
	filtersFromSearch,
} from "../../../../page/infra-integrations/cloudflare/filters"
import { classifyZone, ZONE_HEALTH_TONE } from "../../../../page/infra-integrations/cloudflare/list-model"
import { zoneSignalTotals } from "../../../../page/infra-integrations/cloudflare/zone-signals"
import type { InfraCloudflareZoneSearch, ZONE_TABS } from "../../../../route/search"

export type ZoneSearch = typeof InfraCloudflareZoneSearch.Type
export type ZoneTab = (typeof ZONE_TABS)[number]
export type BreakdownSortKey = "key" | "requests" | "errorRate" | "bytes"

const ZONE_SERVICE_PREFIX = "cloudflare/"
/** Rows the server returns per dimension. */
export const BREAKDOWN_ROW_LIMIT = 100
/** Rows Cloudflare's live lookup returns. */
export const LIVE_ROW_LIMIT = 50

export const serviceNameOf = (zoneName: string) => `${ZONE_SERVICE_PREFIX}${zoneName}`

export const filtersOf = (search: ZoneSearch): CloudflareFilters => filtersFromSearch(search)

export type DimensionDef = Readonly<{
	id: BreakdownDimension
	tab: string
	column: string
	noun: string
	filterKey: CloudflareFilterKey
	liveDimension?: "host" | "path"
}>

const PATHS: DimensionDef = {
	id: "path",
	tab: "Paths",
	column: "Path",
	noun: "paths",
	filterKey: "paths",
	liveDimension: "path",
}

export const DIMENSIONS: ReadonlyArray<DimensionDef> = [
	PATHS,
	{ id: "host", tab: "Hosts", column: "Host", noun: "hosts", filterKey: "hosts", liveDimension: "host" },
	{ id: "country", tab: "Countries", column: "Country", noun: "countries", filterKey: "countries" },
	{ id: "method", tab: "Methods", column: "Method", noun: "methods", filterKey: "methods" },
	{
		id: "statusClass",
		tab: "Status",
		column: "Status class",
		noun: "status classes",
		filterKey: "statusClasses",
	},
	{
		id: "cacheStatus",
		tab: "Cache",
		column: "Cache status",
		noun: "cache statuses",
		filterKey: "cacheStatuses",
	},
]

export const dimensionOf = (dimension: BreakdownDimension): DimensionDef =>
	Option.getOrElse(
		Arr.findFirst(DIMENSIONS, (def) => def.id === dimension),
		() => PATHS,
	)

/** The filter fields as request fields: absent filters stay absent. */
export const filterFields = (filters: CloudflareFilters) => ({
	hosts: filters.hosts,
	cacheStatuses: filters.cacheStatuses,
	statusClasses: filters.statusClasses,
	paths: filters.paths,
	pathContains: filters.pathContains,
	countries: filters.countries,
	methods: filters.methods,
	protocols: filters.protocols,
	deviceTypes: filters.deviceTypes,
})

export type WindowRange = Readonly<{ startTime: string; endTime: string }>

/** The detail, DNS and security reads' fields. */
export const detailFields = (zoneName: string, search: ZoneSearch, window: WindowRange) => ({
	serviceName: serviceNameOf(zoneName),
	startTime: window.startTime,
	endTime: window.endTime,
	bucketSeconds: chartBucketSeconds(window.startTime, window.endTime),
	...filterFields(filtersOf(search)),
})

export const warehouseTimeToMs = (value: string) => new Date(`${Str.replace(" ", "T")(value)}Z`).getTime()

export type ZoneRailDns = Readonly<{ queries: number; alwaysNxdomain: number }>

/** Null while loading or when the zone has no DNS analytics. */
export const dnsSummaryOf = (dns: ZoneDns | null): ZoneRailDns | null => {
	if (dns === null || (dns.names.length === 0 && dns.buckets.length === 0)) return null
	return {
		queries: Arr.reduce(dns.buckets, 0, (acc, b) => acc + b.queries),
		alwaysNxdomain: Arr.filter(dns.names, (n) => n.queries > 0 && n.nxdomain >= n.queries).length,
	}
}

/** Null while loading; zero means the dataset is live but quiet. */
export const firewallEventsOf = (security: ZoneSecurity | null): number | null =>
	security === null ? null : Arr.reduce(security.buckets, 0, (acc, b) => acc + b.events)

export type ZoneTabOption = Readonly<{ value: ZoneTab; label: string }>

export const tabsOf = (dns: ZoneDns | null, security: ZoneSecurity | null): ReadonlyArray<ZoneTabOption> => {
	const events = firewallEventsOf(security)
	return [
		{ value: "traffic", label: "Traffic" },
		...(dnsSummaryOf(dns) === null ? [] : [{ value: "dns" as const, label: "DNS" }]),
		...(events === null || events === 0 ? [] : [{ value: "security" as const, label: "Security" }]),
	]
}

/** The section the page renders: a tab without its dataset falls back to traffic. */
export const sectionOf = (
	search: ZoneSearch,
	dns: ZoneDns | null,
	security: ZoneSecurity | null,
): ZoneTab => {
	const tab = search.tab ?? "traffic"
	if (tab === "dns" && dnsSummaryOf(dns) !== null) return "dns"
	const events = firewallEventsOf(security)
	if (tab === "security" && events !== null && events > 0) return "security"
	return "traffic"
}

export const zoneRowOf = (zoneName: string, zones: ReadonlyArray<ZoneRow> | null): ZoneRow | null =>
	Option.getOrNull(Arr.findFirst(zones ?? [], (zone) => zone.serviceName === serviceNameOf(zoneName)))

export type ZoneAccount = Readonly<{ id: string; name: string; multi: boolean; zoneError: string | null }>

export const zoneAccountOf = (zoneName: string, status: Status | null): ZoneAccount | null => {
	if (status === null) return null
	const accounts = status.accounts ?? []
	const found = Arr.findFirst(accounts, (a) => Arr.some(a.zones, (zone) => zone.name === zoneName))
	if (Option.isNone(found)) return null
	const account = found.value
	return {
		id: account.accountId,
		name: account.accountName ?? account.accountId,
		multi: accounts.length > 1,
		zoneError: Arr.findFirst(account.zones, (zone) => zone.name === zoneName).pipe(
			Option.flatMapNullishOr((zone) => zone.lastError),
			Option.getOrNull,
		),
	}
}

export const severityOf = (detail: ZoneDetail | null): Tone | null => {
	if (detail === null) return null
	const totals = zoneSignalTotals(detail.statusBuckets, detail.cacheBuckets)
	return ZONE_HEALTH_TONE[classifyZone(totals.requests, totals.serverErrorRate, totals.clientErrorRate)]
}

export const breakdownReason = (dimension: DimensionDef) =>
	`This breakdown is grouped by ${Str.toLowerCase(dimension.column)}`
