// BOUNDARY-FILE: Direct route payloads vary by caller and are normalized only for cache identity.
import type { QueryEngineExecuteRequest } from "@maple/domain/query-engine"
import { canonicalJSON, normalizeCacheSetArrays } from "@maple/query-client"
import {
	Number as Num,
	DateTime,
	Array as Arr,
	Match,
	Option,
	Record as Rec,
	Schema,
	String as Str,
} from "effect"
import { parseWarehouseDateTime } from "../datetime"
import { resolveDirectRouteCachePolicy, type DirectRouteCachePolicyInput } from "./cache-policy"

const CACHE_SNAP_S = 15

const WAREHOUSE_SNAP_TIME_RE = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?$/

/**
 * Snap a Tinybird datetime to a window. Used to align cache keys so that
 * concurrent requests within the same window share an entry. Larger windows
 * trade staleness for hit-rate.
 */
export function snapToWindow(dateStr: string, windowSeconds: number): string {
	// Defensive: a malformed/undefined timestamp must never crash the cache-key
	// path (it would surface as an opaque TypeError inside EdgeCacheService.
	// getOrCompute). Pass it through unchanged so the key stays deterministic.
	if (typeof dateStr !== "string") return dateStr
	if (!WAREHOUSE_SNAP_TIME_RE.test(dateStr)) return dateStr
	if (windowSeconds <= 0 || windowSeconds > 3600) return dateStr
	// Snap by deriving epoch ms, flooring, formatting back. Handles cross-minute
	// and cross-hour boundaries cleanly for windows up to 1h.
	const ms = parseWarehouseDateTime(dateStr)
	if (Number.isNaN(ms)) return dateStr
	const snappedMs = Num.multiply(
		Math.floor(Num.divideUnsafe(ms, Num.multiply(windowSeconds, 1000))),
		Num.multiply(windowSeconds, 1000),
	)
	const iso = DateTime.formatIso(DateTime.makeUnsafe(snappedMs))
	return `${Str.slice(0, 10)(iso)} ${Str.slice(11, 19)(iso)}`
}

/**
 * Discovery queries (attribute keys/values, facets) change slowly because
 * they're driven by what's been ingested. Use a wider snap window so
 * concurrent dashboard widgets share cache entries.
 */
export function snapWindowForQueryKind(kind: string): number {
	return Match.value(kind).pipe(
		Match.when("attributeKeys", () => 300), // 5 min
		Match.when("metricScopes", () => 300), // a metric's libraries change on deploys
		Match.when("attributeValues", () => 60), // 1 min
		Match.when("promqlLabelValues", () => 60), // a label's values, as attributeValues
		// 15 min — environments / commit SHAs / service names rarely change,
		// and the dashboard route reuses this cache for demo-detection + the
		// environment dropdown (was a heavy `serviceOverview` probe). This is
		// the gate on the dashboard critical path, so a wider window cuts
		// cold-miss frequency ~3× vs 5 min; a new service/env appearing up to
		// 15 min late in the dropdown is fine. Wider snap also collapses
		// near-simultaneous calls whose `startTime` ISO strings drift by
		// milliseconds between renders (useEffectiveTimeRange recomputes
		// `new Date()` per render).
		Match.when("facets", () => 900),
		Match.orElse(() => CACHE_SNAP_S),
	)
}

/** The TTL matches the snap window for each query kind. */
export const cacheTtlForQueryKind = (kind: string): number => snapWindowForQueryKind(kind)

// Numeric route policies and discovery queries can snap more coarsely than
// the requested range. Two disjoint ranges could then have identical keys.
function rangeSnapSeconds(startTime: unknown, endTime: unknown, seconds: number): number {
	if (seconds === 0 || typeof startTime !== "string" || typeof endTime !== "string") return seconds
	const width = Num.subtract(parseWarehouseDateTime(endTime), parseWarehouseDateTime(startTime))
	return width > Num.multiply(seconds, 1000) ? seconds : 0
}

// Even aligned exact bounds must key apart from a formerly snapped answer.
const timeKey = (value: string, seconds: number) => `s${seconds}:${snapToWindow(value, seconds)}`

/**
 * The query is canonicalized, not `JSON.stringify`d. The same widget reaches
 * this path from the dashboard builder, a saved template, and the MCP widget
 * tools, and those producers build the `QuerySpec` with different key insertion
 * order — which `JSON.stringify` faithfully preserves into three distinct keys
 * for one query. `canonicalJSON` is the same normalizer the bucket cache's
 * fingerprint uses, so both layers agree on when two queries are the same.
 */
export function buildCacheKey(
	orgId: string,
	dataScopeKey: string,
	request: QueryEngineExecuteRequest,
	snapWindowSeconds?: number,
): string {
	const { startTime, endTime, query } = request
	const snap = rangeSnapSeconds(startTime, endTime, snapWindowSeconds ?? snapWindowForQueryKind(query.kind))
	return `${orgId}:${dataScopeKey}:${timeKey(startTime, snap)}:${timeKey(endTime, snap)}:${canonicalJSON(normalizeCacheSetArrays(query))}`
}

const DIRECT_CACHE_SNAP_KEYS = new Set(["startTime", "endTime"])

const encodeJsonOption = Schema.encodeOption(Schema.fromJsonString(Schema.Unknown))
/** `JSON.stringify`: an absent payload keys as `undefined`, as it always has. */
const stringifyJson = (value: unknown): string | undefined => Option.getOrUndefined(encodeJsonOption(value))

function normalizeDirectCacheValue(value: unknown, snapWindowSeconds: number, parentKey?: string): unknown {
	if (value == null) return value
	if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
		if (parentKey && DIRECT_CACHE_SNAP_KEYS.has(parentKey) && typeof value === "string") {
			return timeKey(value, snapWindowSeconds)
		}
		return value
	}

	if (Arr.isArray(value)) {
		return Arr.map(value, (item) => normalizeDirectCacheValue(item, snapWindowSeconds))
	}

	if (typeof value === "object") {
		// Registry keys wrap the window in `input`; inspect each pair together.
		const snap =
			"startTime" in value && "endTime" in value
				? rangeSnapSeconds(value.startTime, value.endTime, snapWindowSeconds)
				: snapWindowSeconds
		return Rec.fromEntries(
			Arr.map(
				Arr.filter(
					Rec.toEntries(value as Record<string, unknown>),
					([, nestedValue]) => nestedValue !== undefined,
				).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
				([key, nestedValue]) => [key, normalizeDirectCacheValue(nestedValue, snap, key)],
			),
		)
	}

	// bigint, symbol or function: every other type returned above.
	return typeof value === "bigint" || typeof value === "symbol" || typeof value === "function"
		? value.toString()
		: value
}

/** `dataScopeKey` is the reader's data scope (`Policy.dataScopeKey`): a limited role keys apart. */
export function buildDirectRouteCacheKey(
	orgId: string,
	dataScopeKey: string,
	routeName: string,
	payload: unknown,
	policyInput: DirectRouteCachePolicyInput = CACHE_SNAP_S,
): string {
	const policy = resolveDirectRouteCachePolicy(policyInput)
	return `direct:v${policy.version}:${orgId}:${dataScopeKey}:${routeName}:${stringifyJson(normalizeDirectCacheValue(normalizeCacheSetArrays(payload), policy.snapWindowSeconds))}`
}
