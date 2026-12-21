// Shared constants and helpers used by the CH DSL queries.

import type { AttributeFilter } from "@maple/domain/query-engine"
import {
	type SpanField,
	attributeOfFilterKey,
	spanFieldOf,
	storedSpanFieldValue,
} from "@maple/domain/where-clause"
import type { AttributeIndexMode } from "./capabilities"

export {
	METRIC_NEEDS,
	TRACE_LIST_MV_ATTR_MAP,
	TRACE_LIST_MV_RESOURCE_MAP,
	type MetricNeed,
} from "@maple/query-client/traces-shared"

import * as CH from "@maple-dev/effect-orm/expr"
import { DATAPOINT_ATTRIBUTE_SPELLINGS } from "@maple/domain/infra-rollup"
import { normalizedSpanNameExpr } from "@maple/domain/tinybird/span-display-name"
import { currentThenDeprecated, deprecatedThenCurrent, semconvSpellings } from "@maple/domain/semconv"
import * as T from "@maple-dev/effect-orm/clickhouse"
import { sql } from "@maple-dev/effect-orm/clickhouse"
import { Array as Arr, Option, Record as Rec } from "effect"

type AttributeMapName = "SpanAttributes" | "LogAttributes" | "ResourceAttributes" | "Attributes"
type Spellings = Readonly<Record<string, Arr.NonEmptyReadonlyArray<string>>>

const SPAN_SPELLINGS = semconvSpellings("span")
const HTTP_METHOD_KEYS = deprecatedThenCurrent("http.method")
const HTTP_STATUS_KEYS = deprecatedThenCurrent("http.status_code")
const withUrlAuthority = (key: string): Arr.NonEmptyReadonlyArray<string> =>
	Arr.append(
		Option.getOrElse(Rec.get(SPAN_SPELLINGS, key), () => Arr.of(key)),
		"url.authority",
	)

// Keys renamed across semconv versions, from `SEMCONV_RENAMES`: a filter on either spelling matches
// rows that carry either key. The typed spelling is read first, so a saved filter keeps its meaning
// on a row that dual-emits another value (`db.system=mssql`, `db.system.name=microsoft.sql_server`).
const SPAN_SEMCONV_ALIASES = {
	...SPAN_SPELLINGS,
	// Legacy first under both spellings, as `trace_list_mv` extracts them: facet counts must agree.
	"http.method": HTTP_METHOD_KEYS,
	"http.request.method": HTTP_METHOD_KEYS,
	"http.status_code": HTTP_STATUS_KEYS,
	"http.response.status_code": HTTP_STATUS_KEYS,
	// `url.authority` is the service map's last fallback for an HTTP target.
	"server.address": withUrlAuthority("server.address"),
	"http.host": withUrlAuthority("http.host"),
	// Kept here, not in the rename table: a row there is also proposed to users as an ingest rename.
	"rpc.system": ["rpc.system", "rpc.system.name"],
	"rpc.system.name": ["rpc.system.name", "rpc.system"],
} satisfies Spellings

const DEPLOYMENT_ENV_KEYS = currentThenDeprecated("deployment.environment")

// Resource renames. The environment is canonical first, matching `DEPLOYMENT_ENV_SQL`'s coalesce order.
const RESOURCE_SEMCONV_ALIASES = {
	...semconvSpellings("resource"),
	"deployment.environment": DEPLOYMENT_ENV_KEYS,
	"deployment.environment.name": DEPLOYMENT_ENV_KEYS,
} satisfies Spellings

// Log attributes carry the span keys (`http.*`, `db.*`, `url.*`); `Attributes` is product-event props as
// well as datapoint labels, so its host-key spellings are opted into by the metrics reader only.
const SEMCONV_ALIASES_BY_MAP = {
	SpanAttributes: SPAN_SEMCONV_ALIASES,
	LogAttributes: SPAN_SEMCONV_ALIASES,
	ResourceAttributes: RESOURCE_SEMCONV_ALIASES,
	Attributes: {},
} satisfies Record<AttributeMapName, Spellings>

/** A datapoint label read in every spelling, the typed key first, as a filter on it reads it. */
export const datapointAttributeExpr = (
	attributes: { readonly get: (key: string) => CH.Expr<string> },
	key: string,
): CH.Expr<string> => {
	const keys = Option.getOrElse(Rec.get(DATAPOINT_ATTRIBUTE_SPELLINGS, key), () => Arr.of(key))
	return Arr.reduceRight(
		Arr.initNonEmpty(keys),
		attributes.get(Arr.lastNonEmpty(keys)),
		(expr, spelling) => {
			const candidate = attributes.get(spelling)
			return CH.if_(candidate.neq(""), candidate, expr)
		},
	)
}

/** A span field filter with its values in the stored spelling. Substring matches keep the text as typed. */
const storedSpanFieldFilter = (field: SpanField, af: AttributeFilter): AttributeFilter =>
	af.mode === "equals" || af.mode === "in"
		? {
				...af,
				...Option.match(Option.fromUndefinedOr(af.value), {
					onNone: () => undefined,
					onSome: (value) => ({ value: storedSpanFieldValue(field, value) }),
				}),
				...Option.match(Option.fromUndefinedOr(af.values), {
					onNone: () => undefined,
					onSome: (values) => ({
						values: Arr.map(values, (value) => storedSpanFieldValue(field, value)),
					}),
				}),
			}
		: af

/** A span attribute filter as a column compare reads it: kind and status in their stored spelling. */
export const storedSpanFilter = (af: AttributeFilter): AttributeFilter =>
	Option.match(spanFieldOf(af.key), {
		onNone: () => af,
		onSome: (field) => storedSpanFieldFilter(field, af),
	})

/** `if(map[k0] != '', map[k0], if(map[k1] != '', …))` — first non-empty alias. */
function coalescedMapGet(
	mapExpr: CH.Expr<Record<string, string>>,
	keys: Arr.NonEmptyReadonlyArray<string>,
): CH.Expr<string> {
	return Arr.reduceRight(
		Arr.initNonEmpty(keys),
		CH.mapGet(mapExpr, Arr.lastNonEmpty(keys)),
		(expr, key) => {
			const candidate = CH.mapGet(mapExpr, key)
			return CH.if_(candidate.neq(""), candidate, expr)
		},
	)
}

/** `mapContains(map, k0) OR mapContains(map, k1) OR …` */
function anyMapContains(
	mapExpr: CH.Expr<Record<string, string>>,
	keys: Arr.NonEmptyReadonlyArray<string>,
): CH.Condition {
	return Arr.reduce(Arr.tailNonEmpty(keys), CH.mapContains(mapExpr, Arr.headNonEmpty(keys)), (cond, key) =>
		cond.or(CH.mapContains(mapExpr, key)),
	)
}

/**
 * Rewrites an HTTP server span name to the display form used by the UI and by
 * `trace_list_mv.SpanName`: spanName `"http.server GET"` + route → `"GET /api/users"`.
 * Centralized so the MV, span-hierarchy query, and span-name filter stay in
 * sync — drift between them caused the "Root Span" quick filter to return zero rows.
 */
export function httpDisplaySpanName(
	spanName: CH.Expr<string>,
	route: CH.Expr<string>,
	urlPath: CH.Expr<string>,
): CH.Expr<string> {
	return normalizedSpanNameExpr(spanName, route, urlPath)
}

// Attribute arrays are stored as JSON text. Each element is read back as its value (a string
// unquoted, a number or boolean as written), so the match does not depend on how the writer
// escaped it. Text that is not a JSON array yields no elements.
export const jsonArrayElements = (value: CH.Expr<string>): CH.Expr<ReadonlyArray<string>> =>
	sql(
		T.array(T.string),
	)`arrayMap(x -> if(startsWith(x, '"'), JSONExtractString(x), x), JSONExtractArrayRaw(${value}))`

/** The predicate a filter puts on one string value. `exists` depends on where the value lives. */
export function valueCondition(colExpr: CH.Expr<string>, af: AttributeFilter): CH.Condition {
	const value = af.value ?? ""
	if (af.mode === "contains") return CH.positionCaseInsensitive(colExpr, CH.lit(value)).gt(0)
	if (af.mode === "has") return CH.has(jsonArrayElements(colExpr), CH.lit(value))
	if (af.mode === "in") {
		// No index prefilter: bloom/text candidates are per-value, so an OR of N
		// of them plus the exact IN reads more granules than the IN alone once N
		// grows. The IN over the coalesced alias expression is already exact.
		const values = af.values ?? []
		// `x IN ()` is a ClickHouse syntax error, and an empty candidate set
		// matches nothing by definition: emit a constant-false predicate so a
		// `negated` empty filter still correctly excludes nothing.
		return values.length === 0 ? CH.rawCond("0") : CH.inList(colExpr, values)
	}
	// A missing key reads as "" and would coerce to 0, so `attr.x < 5` must not
	// match rows that lack `x`.
	const numeric = CH.toFloat64OrZero(colExpr)
	const present = colExpr.neq("")
	if (af.mode === "gt") return present.and(numeric.gt(Number(value)))
	if (af.mode === "gte") return present.and(numeric.gte(Number(value)))
	if (af.mode === "lt") return present.and(numeric.lt(Number(value)))
	if (af.mode === "lte") return present.and(numeric.lte(Number(value)))
	return colExpr.eq(value)
}

function spanFieldCondition(field: SpanField, af: AttributeFilter): CH.Condition {
	const column = CH.dynamicColumn(field.column)
	// A field holds one value, so membership is equality: read as a JSON array it would match nothing.
	const scalar: AttributeFilter = af.mode === "has" ? { ...af, mode: "equals" } : af
	const positive =
		scalar.mode === "exists"
			? column.neq("")
			: valueCondition(column, storedSpanFieldFilter(field, scalar))
	return af.negated ? CH.not(positive) : positive
}

export function buildAttrFilterCondition(
	af: AttributeFilter,
	mapName: AttributeMapName,
	requestedIndexMode: AttributeIndexMode = "none",
	/** Overrides the map's own spellings: metrics pass the host datapoint keys' (`DATAPOINT_ATTRIBUTE_SPELLINGS`). */
	spellings: Spellings = SEMCONV_ALIASES_BY_MAP[mapName],
): CH.Condition {
	// An `(a OR b)` group. Each member keeps its own exact predicate; the index
	// prefilters are skipped, since an OR of per-member candidates is no narrower
	// than the exact OR and only adds granule reads.
	if (af.or !== undefined && af.or.length > 0) {
		const { or, ...first } = af
		// One flat OR: a chained `.or()` per member nests past ClickHouse's max_parser_depth.
		return CH.or(
			...Arr.map([first, ...or], (member) =>
				buildAttrFilterCondition(member, mapName, "none", spellings),
			),
		)
	}
	const spanField = mapName === "SpanAttributes" ? spanFieldOf(af.key) : Option.none()
	if (Option.isSome(spanField)) return spanFieldCondition(spanField.value, af)

	// `Attributes` (product events, metric datapoints) carries no skip index, so the exact predicate stands alone.
	const indexMode: AttributeIndexMode = mapName === "Attributes" ? "none" : requestedIndexMode
	const mapExpr = CH.dynamicColumn<Record<string, string>>(mapName)
	// Attributes renamed across OTel semconv versions match either spelling,
	// mirroring trace_list_mv (span attributes) and the MVs' pre-extracted
	// `DeploymentEnv` (resource attributes).
	// `attr.span.kind` is how a span filter names the attribute that shares a span field's name.
	// Other maps have no span fields, so their keys are read as written.
	const attributeKey = mapName === "SpanAttributes" ? attributeOfFilterKey(af.key) : af.key
	const keys: Arr.NonEmptyReadonlyArray<string> = Option.getOrElse(
		Rec.get<string, Arr.NonEmptyReadonlyArray<string>>(spellings, attributeKey),
		() => Arr.of(attributeKey),
	)
	const colExpr: CH.Expr<string> = coalescedMapGet(mapExpr, keys)
	const value = af.value ?? ""
	// Several old keys fold into one current key and can sit on one row (`net.host.port` and
	// `net.peer.port` into `server.port`). With the typed key absent, any non-empty one may match.
	const laterSpellings = Arr.drop(keys, 2)
	const matching = (test: (stored: CH.Expr<string>) => CH.Condition): CH.Condition =>
		Arr.match(laterSpellings, {
			onEmpty: () => test(colExpr),
			onNonEmpty: (later) =>
				test(colExpr).or(
					CH.mapGet(mapExpr, Arr.headNonEmpty(keys))
						.eq("")
						.and(
							CH.or(
								...Arr.map(later, (key) => {
									const stored = CH.mapGet(mapExpr, key)
									return stored.neq("").and(test(stored))
								}),
							),
						),
				),
		})

	/**
	 * OR one index prefilter per aliased key. `undefined` when there are no keys
	 * to prefilter on, in which case the exact predicate stands alone — an
	 * alias table never yields an empty list, but a prefilter over no keys is
	 * `has(…, NULL)` rather than a wider read.
	 */
	const orOverKeys = (make: (key: string) => CH.Condition): CH.Condition | undefined =>
		Arr.reduce<string, CH.Condition | undefined>(keys, undefined, (acc, key) =>
			acc === undefined ? make(key) : acc.or(make(key)),
		)
	/** `exact`, behind a "one of the keys is present" index candidate when the index can serve one. */
	const behindKeyCandidate = (exact: CH.Condition): CH.Condition => {
		if (af.negated || indexMode === "none") return exact
		const candidate = orOverKeys((key) => CH.has(CH.mapKeys(mapExpr), CH.lit(key)))
		return candidate === undefined ? exact : candidate.and(exact)
	}

	const positive = ((): CH.Condition => {
		if (af.mode === "exists") {
			// ClickHouse `Map` lookups return the value type's default (`''`) for a
			// missing key, and instrumentation also writes genuinely empty values.
			// `mapContains` alone therefore let `''` rows through, so an `exists`
			// filter still produced a "(no value)" bucket in breakdowns — exactly
			// what the user was filtering out. Require a non-empty value too, which
			// makes `!exists` (the `NOT (...)` wrapper below) mean "absent or empty".
			return behindKeyCandidate(anyMapContains(mapExpr, keys).and(colExpr.neq("")))
		}
		// Array membership needs the key present; no value index can hold one element of the JSON text.
		const exactValue = matching((stored) => valueCondition(stored, af))
		if (af.mode === "has") return behindKeyCandidate(exactValue)
		if (af.mode !== "equals") return exactValue
		const exact = matching((stored) => stored.eq(value))
		// Empty values intentionally share ClickHouse Map's "missing key returns
		// default empty string" behavior. A KV-items prefilter would exclude
		// missing keys and change that contract, so keep the baseline predicate.
		if (af.negated || value === "" || indexMode === "none") return exact

		if (indexMode === "text") {
			const itemColumnByMap = {
				SpanAttributes: "SpanAttributeItems",
				LogAttributes: "LogAttributeItems",
				ResourceAttributes: "ResourceAttributeItems",
			} as const
			if (mapName === "Attributes") return exact
			const items = CH.dynamicColumn<ReadonlyArray<string>>(itemColumnByMap[mapName])
			const candidate = orOverKeys((key) =>
				CH.has(items, CH.concat(key, CH.rawExpr("char(31)", T.string), value)),
			)
			return candidate === undefined ? exact : candidate.and(exact)
		}

		// Bloom filters index keys and values independently. The original map
		// equality remains as exact confirmation, preventing cross-key matches.
		const keyCandidate = orOverKeys((key) => CH.has(CH.mapKeys(mapExpr), CH.lit(key)))
		const valueCandidate = CH.has(CH.mapValues(mapExpr), CH.lit(value))
		return keyCandidate === undefined
			? valueCandidate.and(exact)
			: keyCandidate.and(valueCandidate).and(exact)
	})()

	return af.negated ? CH.not(positive) : positive
}
