/** The hosts list's scopes, facets, sort keys and filter: pure, shared by the page, its band and its tests. */
import { Number as Num, Array as Arr, Schema, String as Str } from "effect"
import { deriveHostStatus, severityLevel } from "../kit/format"
import type { HostRow } from "../../../queries/infra"

export const HostScope = Schema.Literals(["saturated", "elevated", "stale"])
export type HostScope = typeof HostScope.Type

export const HostSortKey = Schema.Literals(["hostName", "load15", "lastSeen"])
export type HostSortKey = typeof HostSortKey.Type

export const HostFacet = Schema.Literals(["osTypes", "arches", "clouds"])
export type HostFacet = typeof HostFacet.Type

export type HostFacetOption = Readonly<{ name: string; count: number }>

export type HostFacetFilters = Readonly<{
	osTypes?: ReadonlyArray<string> | undefined
	arches?: ReadonlyArray<string> | undefined
	clouds?: ReadonlyArray<string> | undefined
}>

export type HostFacets = Readonly<Record<HostFacet, ReadonlyArray<HostFacetOption>>>

export const hasHostFacetFilters = (filters: HostFacetFilters): boolean =>
	(filters.osTypes?.length ?? 0) > 0 ||
	(filters.arches?.length ?? 0) > 0 ||
	(filters.clouds?.length ?? 0) > 0

const countFacet = (
	hosts: ReadonlyArray<HostRow>,
	pick: (host: HostRow) => string | undefined,
): ReadonlyArray<HostFacetOption> => {
	const counts = new Map<string, number>()
	for (const host of hosts) {
		const raw = pick(host)
		if (raw === undefined) continue
		const value = Str.trim(raw)
		if (value === "") continue
		counts.set(value, Num.increment(counts.get(value) ?? 0))
	}
	return Arr.sort(
		Arr.map([...counts.entries()], ([name, count]): HostFacetOption => ({ name, count })),
		(a: HostFacetOption, b: HostFacetOption) => {
			if (b.count !== a.count) return b.count > a.count ? 1 : -1
			return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
		},
	)
}

/** Counts OS, architecture, and cloud provider options across the loaded host fleet. */
export const deriveHostFacets = (hosts: ReadonlyArray<HostRow>): HostFacets => ({
	osTypes: countFacet(hosts, (host) => host.osType),
	arches: countFacet(hosts, (host) => host.hostArch),
	clouds: countFacet(hosts, (host) => host.cloudProvider),
})

export const hostPeak = (host: HostRow): number =>
	Num.ReducerMax.combineAll([host.cpuPct, host.memoryPct, host.diskPct])

export const hostInScope = (host: HostRow, scope: HostScope, reference: string): boolean => {
	if (scope === "stale") return deriveHostStatus(host.lastSeen, reference) === "ended"
	const level = severityLevel(hostPeak(host))
	return scope === "saturated" ? level === "crit" : level === "warn"
}

export const countHostScopes = (hosts: ReadonlyArray<HostRow>, reference: string) => {
	const saturated = Arr.filter(hosts, (host) => hostInScope(host, "saturated", reference)).length
	const elevated = Arr.filter(
		hosts,
		(host) => !hostInScope(host, "saturated", reference) && hostInScope(host, "elevated", reference),
	).length
	const stale = Arr.filter(hosts, (host) => hostInScope(host, "stale", reference)).length
	return { total: hosts.length, saturated, elevated, stale }
}

const matchesFacet = (selected: ReadonlyArray<string> | undefined, value: string | undefined): boolean => {
	if (selected === undefined || selected.length === 0) return true
	if (value === undefined) return false
	const normalized = Str.trim(value)
	return normalized !== "" && selected.includes(normalized)
}

/** The list's filter: scope, facets, then a case-insensitive name match. */
export const filterHosts = (
	hosts: ReadonlyArray<HostRow>,
	scope: HostScope | undefined,
	query: string,
	reference: string,
	facets: HostFacetFilters = {},
): ReadonlyArray<HostRow> => {
	const q = Str.toLowerCase(Str.trim(query))
	return Arr.filter(
		hosts,
		(host) =>
			(scope === undefined || hostInScope(host, scope, reference)) &&
			matchesFacet(facets.osTypes, host.osType) &&
			matchesFacet(facets.arches, host.hostArch) &&
			matchesFacet(facets.clouds, host.cloudProvider) &&
			(q === "" || Str.includes(q)(Str.toLowerCase(host.hostName))),
	)
}
