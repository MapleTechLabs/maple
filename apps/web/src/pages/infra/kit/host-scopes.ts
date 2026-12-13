// The hosts fleet's scope rules, framework-free.

import * as Num from "effect/Number"
import type { ListHostsResponse } from "@maple/domain/http"
import { deriveHostStatus, severityLevel } from "./format"

type HostRow = ListHostsResponse["data"][number]

export type HostScope = "saturated" | "elevated" | "stale"

/**
 * Hosts the list asks for. The query orders by last seen, so past this the
 * oldest hosts drop first; the page says so rather than counting a sample.
 */
export const HOST_LIST_LIMIT = 1000

/** A host's worst utilization across CPU, memory and disk, 0..1. */
export function hostPeak(host: HostRow): number {
	return Num.ReducerMax.combineAll([host.cpuPct, host.memoryPct, host.diskPct])
}

export function hostInScope(host: HostRow, scope: HostScope, reference: string): boolean {
	if (scope === "stale") return deriveHostStatus(host.lastSeen, reference) === "ended"
	const level = severityLevel(hostPeak(host))
	return scope === "saturated" ? level === "crit" : level === "warn"
}

export function countHostScopes(hosts: ReadonlyArray<HostRow>, reference: string) {
	let saturated = 0
	let elevated = 0
	let stale = 0
	for (const host of hosts) {
		if (hostInScope(host, "saturated", reference)) saturated = Num.increment(saturated)
		else if (hostInScope(host, "elevated", reference)) elevated = Num.increment(elevated)
		if (hostInScope(host, "stale", reference)) stale = Num.increment(stale)
	}
	return { total: hosts.length, saturated, elevated, stale }
}
