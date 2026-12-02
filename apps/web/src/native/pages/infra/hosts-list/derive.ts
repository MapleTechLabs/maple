/** The hosts list's scopes, sort keys and filter: pure, shared by the page, its band and its tests. */
import { Array as Arr, Schema, String as Str } from "effect"
import { deriveHostStatus, severityLevel } from "../../../../page/infra/kit/format"
import type { HostRow } from "../../../queries/infra"

export const HostScope = Schema.Literals(["saturated", "elevated", "stale"])
export type HostScope = typeof HostScope.Type

export const HostSortKey = Schema.Literals(["hostName", "load15", "lastSeen"])
export type HostSortKey = typeof HostSortKey.Type

export const hostPeak = (host: HostRow): number => Math.max(host.cpuPct, host.memoryPct, host.diskPct)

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

/** The list's filter: scope, then a case-insensitive name match. */
export const filterHosts = (
	hosts: ReadonlyArray<HostRow>,
	scope: HostScope | undefined,
	query: string,
	reference: string,
): ReadonlyArray<HostRow> => {
	const q = Str.toLowerCase(Str.trim(query))
	return Arr.filter(
		hosts,
		(host) =>
			(scope === undefined || hostInScope(host, scope, reference)) &&
			(q === "" || Str.includes(q)(Str.toLowerCase(host.hostName))),
	)
}
