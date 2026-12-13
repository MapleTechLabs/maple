// Span kind, status and attribute predicates of the trace tools, in the query engine's shape.
import { Effect, Option, Result, Array as Arr, String as Str } from "effect"
import {
	SPAN_FIELD_FILTERS,
	attributeOfFilterKey,
	spanFieldOf,
	storedSpanFieldValue,
	type SpanFieldKey,
} from "@maple/domain/where-clause"
import { McpInvalidInputError } from "../tools/types"
import {
	engineAttributeFilters,
	type AttributeFilterParam,
	type AttributeScope,
	type EngineAttributeFilter,
} from "./attribute-filters"
import { pickAttributeScope, type KnownAttributeKeys } from "./attribute-scope"
import * as P from "./params"

// Lower case, so the registry reads `Client` and `CLIENT` as the published value.
export const SPAN_KINDS = ["internal", "server", "client", "producer", "consumer", "unspecified"] as const
export const STATUS_CODES = ["ok", "error", "unset"] as const

export const spanKindParam = (description: string) => P.optionalOneOf(SPAN_KINDS, description)
export const statusCodeParam = (description: string) => P.optionalOneOf(STATUS_CODES, description)

/** A kind or status parameter as the engine's filter on that span field, in its stored spelling. */
export const spanFieldFilter = (key: SpanFieldKey, value: string): EngineAttributeFilter => ({
	key,
	mode: "equals",
	value: storedSpanFieldValue(SPAN_FIELD_FILTERS[key], value),
})

/** An attribute predicate with the map it reads. */
export interface ScopedTraceFilter {
	readonly scope: AttributeScope
	readonly filter: EngineAttributeFilter
}

const isSpanField = (key: string) => Option.isSome(spanFieldOf(key))

/** Why a kind or status filter can match nothing: a value the field never holds. */
const spanFieldValueRefusal = (filter: EngineAttributeFilter): Option.Option<string> =>
	Option.flatMap(spanFieldOf(filter.key), (field) => {
		// `has` on a span field is an equality too: the field holds one value.
		const exact = filter.mode === "equals" || filter.mode === "in" || filter.mode === "has"
		if (field.values.length === 0 || !exact) return Option.none()
		const given = filter.mode === "in" ? (filter.values ?? []) : [filter.value ?? ""]
		return Option.map(
			Arr.findFirst(given, (value) => !Arr.contains(field.values, storedSpanFieldValue(field, value))),
			(unknown) =>
				`"${filter.key}" has no value "${unknown}". Valid values: ${Arr.join(field.values, ", ")}.`,
		)
	})

/**
 * A filter list of a trace tool, each entry on the map it reads. `span.kind`, `status.code` and
 * `status.message` are the span's own fields unless `scope` says resource; a kind or status the
 * field never holds is refused, since it would match nothing.
 */
export const scopedTraceFilters = Effect.fn("McpTool.scopedTraceFilters")(function* <E, R>(
	name: "attribute_filters" | "any_span_filters" | "attribute_key",
	entries: ReadonlyArray<AttributeFilterParam> | undefined,
	known: Effect.Effect<KnownAttributeKeys, E, R>,
	/** A cap below the shared one, checked first so the message names the cap that applies. */
	max?: number,
) {
	const refuse = (message: string) =>
		new McpInvalidInputError({
			message,
			parameter: name,
			example:
				name === "attribute_key"
					? 'attribute_key="user.id" attribute_value="abc123"'
					: `${name}=[{"key":"http.route","value":"/checkout"}]`,
		})
	if (max !== undefined && (entries ?? []).length > max) {
		return yield* refuse(`${name} takes at most ${max} conditions; got ${(entries ?? []).length}.`)
	}
	const parsed = engineAttributeFilters(entries ?? [])
	if (Result.isFailure(parsed)) {
		return yield* refuse(Str.replace("attribute_filters", name)(parsed.failure))
	}
	// Span field keys are matched in lower case, as the where clause reads them.
	const named = Arr.map(parsed.success, (entry) => {
		const lower = Str.toLowerCase(entry.filter.key)
		return entry.scope !== "resource" && isSpanField(lower)
			? { scope: "span" as const, filter: { ...entry.filter, key: lower } }
			: entry
	})
	const unknownValue = Arr.findFirst(named, (entry) =>
		entry.scope === "resource" ? Option.none() : spanFieldValueRefusal(entry.filter),
	)
	if (Option.isSome(unknownValue)) return yield* refuse(`${name} ${unknownValue.value}`)

	const keys = Arr.some(named, (entry) => entry.scope === undefined) ? yield* known : undefined
	// `attr.span.kind` names the span attribute `span.kind`, which is how the span keys list it.
	const inferred = (key: string): AttributeScope =>
		keys === undefined || Arr.contains(keys.primary, attributeOfFilterKey(key))
			? "span"
			: pickAttributeScope(key, keys.primary, keys.resource)
	return Arr.map(named, (entry): ScopedTraceFilter => ({
		scope: entry.scope ?? inferred(entry.filter.key),
		filter: entry.filter,
	}))
})

/** The filters of one scope, in the engine's shape. */
export const filtersOn = (
	filters: ReadonlyArray<ScopedTraceFilter>,
	scope: AttributeScope,
): ReadonlyArray<EngineAttributeFilter> =>
	Arr.map(
		Arr.filter(filters, (entry) => entry.scope === scope),
		(entry) => entry.filter,
	)

/** A filter as a tool result echoes it, and as the same parameter takes it back. */
export const echoedFilter = (entry: ScopedTraceFilter) => ({ ...entry.filter, scope: entry.scope })

/** One echoed filter in a result's scope lines: `not tags has blue (resource)`. */
export const describeFilter = (filter: {
	readonly key: string
	readonly mode: string
	readonly value?: string | undefined
	readonly values?: ReadonlyArray<string> | undefined
	readonly negated?: boolean | undefined
	readonly scope: AttributeScope
}): string => {
	const operator = filter.mode === "equals" ? "=" : filter.mode
	const operand = filter.mode === "in" ? `(${Arr.join(filter.values ?? [], ", ")})` : (filter.value ?? "")
	const text = Str.trim(`${filter.key} ${operator} ${operand}`)
	return `${filter.negated === true ? "not " : ""}${text}${filter.scope === "resource" ? " (resource)" : ""}`
}

/** Kind and status code are set on every span, so `exists` on them says nothing about a trace. */
const alwaysPresent = ({ scope, filter }: ScopedTraceFilter) =>
	scope === "span" &&
	filter.mode === "exists" &&
	Option.exists(spanFieldOf(filter.key), (field) => field.values.length > 0)

/**
 * Why an any-span filter list cannot run: a condition every span meets, or a value that also
 * matches a missing key.
 */
export const anySpanFilterRefusal = (filters: ReadonlyArray<ScopedTraceFilter>): Option.Option<string> => {
	const everySpan = Arr.findFirst(filters, alwaysPresent)
	if (Option.isSome(everySpan)) {
		const { key } = everySpan.value.filter
		return Option.some(
			`any_span_filters "${key}" with mode exists is true of every span, so it selects every trace or none. Give it a value: {"key":"${key}","value":"..."}.`,
		)
	}
	return Option.map(
		Arr.findFirst(filters, ({ filter }) =>
			filter.mode === "in"
				? Arr.some(filter.values ?? [], (value) => value === "")
				: filter.mode !== "exists" && (filter.value ?? "") === "",
		),
		({ filter }) =>
			`any_span_filters "${filter.key}" needs a non-empty value. For traces where no span has the attribute, use {"key":"${filter.key}","mode":"exists","negated":true}.`,
	)
}
