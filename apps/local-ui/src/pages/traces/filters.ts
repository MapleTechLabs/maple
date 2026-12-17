import { Number as Num, Array as Arr, Record as Rec, Option } from "effect"
// The traces list's filters from the hash query.

export interface TraceFilters {
	readonly search: string | undefined
	readonly service: string | undefined
	readonly span: string | undefined
	readonly errorsOnly: boolean
	readonly method: string | undefined
	readonly status: string | undefined
	readonly env: string | undefined
	readonly ns: string | undefined
	readonly minDurationMs: number | undefined
	readonly maxDurationMs: number | undefined
	readonly scope: "root" | "spans"
}

/** The span-name match: a facet pick is exact, else the toolbar search matches by substring. */
export const spanMatchOf = (filters: TraceFilters) =>
	filters.span
		? { spanName: filters.span }
		: filters.search
			? { spanName: filters.search, matchModes: { spanName: "contains" as const } }
			: {}

/** The duration bounds that are set. */
export const durationBoundsOf = (filters: TraceFilters) => ({
	...Option.match(Option.fromUndefinedOr(filters.minDurationMs), {
		onNone: () => undefined,
		onSome: (minDurationMs) => ({ minDurationMs }),
	}),
	...Option.match(Option.fromUndefinedOr(filters.maxDurationMs), {
		onNone: () => undefined,
		onSome: (maxDurationMs) => ({ maxDurationMs }),
	}),
})

/** Parse a URL param as a non-negative integer; anything else means "unset". */
export const parseNonNegativeInt = (raw: string | null): number | undefined => {
	if (!raw) return undefined
	const parsed = Number(raw)
	return Number.isFinite(parsed) && parsed >= 0 ? Num.round(parsed, 0) : undefined
}

export const FILTER_KEYS = [
	"service",
	"span",
	"errors",
	"method",
	"status",
	"env",
	"ns",
	"minDur",
	"maxDur",
] as const

export const filtersOf = (query: URLSearchParams): TraceFilters => ({
	search: query.get("q") || undefined,
	service: query.get("service") || undefined,
	span: query.get("span") || undefined,
	errorsOnly: query.get("errors") === "1",
	method: query.get("method") || undefined,
	status: query.get("status") || undefined,
	env: query.get("env") || undefined,
	ns: query.get("ns") || undefined,
	minDurationMs: parseNonNegativeInt(query.get("minDur")),
	maxDurationMs: parseNonNegativeInt(query.get("maxDur")),
	scope: query.get("scope") === "spans" ? "spans" : "root",
})

export const activeFilterCount = (query: URLSearchParams): number =>
	Arr.filter(FILTER_KEYS, (key) => Boolean(query.get(key))).length

/** Every sidebar filter, the search and the span scope. */
export const clearedFilters = (): Readonly<Record<string, null>> => ({
	...Rec.fromEntries(Arr.map(FILTER_KEYS, (key) => [key, null])),
	q: null,
	scope: null,
})
