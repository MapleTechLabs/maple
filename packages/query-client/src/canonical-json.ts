// BOUNDARY-FILE: This module intentionally carries opaque values; callers decode them before domain use.
/**
 * Deterministic stringification for cache keys.
 *
 * Every cache key that embeds a query object has to survive the same hazard:
 * two semantically identical `QuerySpec`s built by different producers (the
 * dashboard builder, a saved template, the MCP widget tools, alerting) carry
 * their keys in different insertion order, and `JSON.stringify` preserves that
 * order. Hashing the raw output therefore mints a fresh cache entry for a query
 * the cache already holds — a silent, unattributable hit-rate loss.
 *
 * Lives at the package root rather than inside `caching/` so the `runtime`
 * key builders can share it without `runtime` depending on `caching`. Pure —
 * safe for the driver-free root barrel.
 */

import { Option, Schema, Array as Arr, Record as Rec, String as Str } from "effect"

const encodeJsonOption = Schema.encodeOption(Schema.fromJsonString(Schema.Unknown))

const compareCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

/**
 * Explicit allowlist of set-like primitive filter array keys whose element order
 * has no semantic meaning (IN / NOT IN predicates). Normalizing these avoids
 * cache fragmentation when callers pass the same set in different orders.
 *
 * Ordered keys (`groupBy`, `groupByAttributeKeys`, `groupByResourceAttributeKeys`,
 * `columns`, `orderBy`) are intentionally excluded.
 */
export const CACHE_SET_KEYS: ReadonlySet<string> = new Set([
	"commitShas",
	"deploymentEnvs",
	"environments",
	"errorLabels",
	"eventNames",
	"excludedCommitShas",
	"excludedDeploymentEnvs",
	"excludedEnvironments",
	"excludedErrorLabels",
	"excludedEventNames",
	"excludedHosts",
	"excludedKinds",
	"excludedNamespaces",
	"excludedPagePaths",
	"excludedServiceNames",
	"excludedServices",
	"excludedServiceVersions",
	"excludedSeverities",
	"excludedSources",
	"excludedSpanNames",
	"fingerprintHashes",
	"groupIds",
	"hosts",
	"kinds",
	"namespaces",
	"pagePaths",
	"serviceNames",
	"services",
	"serviceVersions",
	"severities",
	"sources",
	"spanNames",
	"userIds",
	"values",
])

const isCachePrimitive = (value: unknown): value is string | number | boolean =>
	typeof value === "string" || typeof value === "number" || typeof value === "boolean"

const hasContainsMatchMode = (value: unknown): boolean => {
	if (value === null || value === undefined || typeof value !== "object" || Arr.isArray(value)) {
		return false
	}
	for (const [key, entry] of Rec.toEntries(value)) {
		if (entry === "contains" && (key === "mode" || Str.includes("match")(Str.toLowerCase(key)))) {
			return true
		}
		if (
			key === "matchModes" &&
			entry !== null &&
			entry !== undefined &&
			typeof entry === "object" &&
			!Arr.isArray(entry) &&
			Arr.some(Rec.values(entry), (mode) => mode === "contains")
		) {
			return true
		}
	}
	return false
}

/**
 * Deduplicate and sort primitive arrays under keys in {@link CACHE_SET_KEYS}.
 * Ordered arrays (`groupBy*`, `columns`, `orderBy`, object arrays) stay untouched.
 * When an enclosing object carries a `"contains"` `matchModes` entry, multiplicity
 * is preserved (1 element uses substring matching; 2+ uses `IN`).
 * Ancestor-only cycle tracking preserves shared DAG references.
 */
export const normalizeCacheSetArrays = (value: unknown): unknown => {
	const seen = new WeakSet()
	const walk = (v: unknown, parentKey?: string, preserveDuplicates = false): unknown => {
		if (v === null || v === undefined || typeof v !== "object") return v
		if (seen.has(v)) return null
		seen.add(v)
		let result: unknown
		if (Arr.isArray(v)) {
			const normalized = Arr.map(v, (item) => walk(item))
			if (
				parentKey !== undefined &&
				CACHE_SET_KEYS.has(parentKey) &&
				Arr.every(normalized, isCachePrimitive)
			) {
				if (preserveDuplicates) {
					const tagged = Arr.map(
						normalized,
						(item) =>
							[Option.getOrElse(encodeJsonOption(item), () => String(item)), item] as const,
					)
					tagged.sort(([a], [b]) => compareCodeUnit(a, b))
					result = Arr.map(tagged, ([, item]) => item)
				} else {
					const byEncoded = new Map<string, string | number | boolean>()
					for (const item of normalized) {
						const encoded = Option.getOrElse(encodeJsonOption(item), () => String(item))
						if (!byEncoded.has(encoded)) byEncoded.set(encoded, item)
					}
					result = Arr.map(
						[...byEncoded.entries()].sort(([a], [b]) => compareCodeUnit(a, b)),
						([, item]) => item,
					)
				}
			} else {
				result = normalized
			}
		} else {
			const keepDups = hasContainsMatchMode(v)
			const entries = Arr.map(
				Arr.filter(Rec.toEntries(v), ([, nested]) => nested !== undefined),
				([key, nested]) => [key, walk(nested, key, keepDups)] as const,
			)
			result = Rec.fromEntries(entries)
		}
		seen.delete(v)
		return result
	}
	return walk(value)
}

/**
 * Recursively sort object keys (in deterministic UTF-16 code-unit order) and
 * drop `undefined`. Arrays preserve order — element order is meaningful in a
 * `QuerySpec` (an ORDER BY list is not a set), so callers that know a given
 * field is set-like must normalize it themselves. Non-serializable values are
 * coerced with `String(...)`; only true ancestor cycles (objects or arrays)
 * collapse to `null`, so shared DAG references serialize in full.
 */
export const canonicalJSON = (value: unknown): string => {
	const seen = new WeakSet()
	const walk = (v: unknown): unknown => {
		if (v === null) return null
		if (v === undefined) return undefined
		if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v
		if (typeof v === "bigint") return v.toString()
		if (Arr.isArray(v)) {
			if (seen.has(v)) return null
			seen.add(v)
			const mapped = Arr.map(v, (item) => walk(item))
			seen.delete(v)
			return mapped
		}
		if (typeof v === "object") {
			if (seen.has(v)) return null
			seen.add(v)
			const entries = Arr.map(
				Arr.filter(Rec.toEntries(v), ([, nested]) => nested !== undefined),
				([key, nested]) => [key, walk(nested)] as const,
			).sort(([a], [b]) => compareCodeUnit(a, b))
			const record = Rec.fromEntries(entries)
			seen.delete(v)
			return record
		}
		// symbol or function: every other type returned above.
		return typeof v === "symbol" || typeof v === "function" ? v.toString() : null
	}
	// Only a top-level `undefined` has no JSON form; it keys as `null`.
	return Option.getOrElse(encodeJsonOption(walk(value)), () => "null")
}
