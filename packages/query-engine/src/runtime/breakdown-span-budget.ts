// Span budget for raw `traces` breakdowns: decide from `service_usage` counts
// whether a breakdown can finish inside its time limit, before running it.

import type { AttributeFilter } from "@maple/domain/query-engine"
import {
	MAX_RAW_BREAKDOWN_SPANS,
	MIN_SPAN_ESTIMATE_RANGE_SECONDS,
	formatRangeSeconds,
} from "@maple/query-client"
import { spanFieldOf } from "@maple/domain/where-clause"
import { inclusionValues, soleValue } from "../ch/queries/query-helpers"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"

export interface SpanBudgetFilter {
	readonly serviceName?: string | undefined
	readonly serviceNames?: ReadonlyArray<string> | undefined
	readonly excludedServiceNames?: ReadonlyArray<string> | undefined
	readonly matchModes?: { readonly serviceName?: "contains" } | undefined
	readonly attributeFilters?: ReadonlyArray<AttributeFilter> | undefined
	readonly resourceAttributeFilters?: ReadonlyArray<AttributeFilter> | undefined
}

export interface SpanBudgetVerdict {
	readonly estimatedSpans: number
	/** Present when the estimate is over budget. */
	readonly exceeded?: {
		readonly message: string
		readonly details: ReadonlyArray<string>
		/** The widest window that fits, in whole hours; absent when not even an hour does. */
		readonly fittingRangeSeconds?: number
	}
}

const SECONDS_PER_HOUR = 3600

/**
 * Whether a per-service span count can size this breakdown. A positive span or resource
 * attribute `equals` (non-empty, outside an `or` group) is the one prefiltered by the attribute index.
 * A span field (`span.kind`, `status.code`) is a column compare with no such prefilter.
 */
export function spanBudgetApplies(filter: SpanBudgetFilter, rangeSeconds: number): boolean {
	if (rangeSeconds <= MIN_SPAN_ESTIMATE_RANGE_SECONDS) return false
	const indexPrefiltered = (f: AttributeFilter) =>
		(f.or === undefined || f.or.length === 0) &&
		!f.negated &&
		f.mode === "equals" &&
		(f.value ?? "") !== ""
	return !(
		Arr.some(
			filter.attributeFilters ?? [],
			(f) => indexPrefiltered(f) && Option.isNone(spanFieldOf(f.key)),
		) || Arr.some(filter.resourceAttributeFilters ?? [], indexPrefiltered)
	)
}

const compactCount = (n: number): string =>
	n >= 1e9
		? `${Num.divideUnsafe(n, 1e9).toFixed(1)}B`
		: n >= 1e6
			? `${Num.round(Num.divideUnsafe(n, 1e6), 0)}M`
			: `${Num.round(n, 0)}`

/** Mirrors the breakdown's service WHERE: `inclusionValues` + `matchOrIn`, then exclusions. */
const serviceMatcher = (filter: SpanBudgetFilter): ((name: string) => boolean) => {
	const values = inclusionValues(filter.serviceName, filter.serviceNames)
	const needle = filter.matchModes?.serviceName === "contains" && values ? soleValue(values) : undefined
	const excluded = new Set(filter.excludedServiceNames ?? [])
	const included = (name: string) =>
		values === undefined ||
		(needle !== undefined
			? Str.includes(Str.toLowerCase(needle))(Str.toLowerCase(name))
			: values.includes(name))
	return (name) => !excluded.has(name) && included(name)
}

export interface SpanVolumeRow {
	readonly serviceName: string
	readonly spanCount: number
	readonly firstHourSpanCount: number
	readonly lastHourSpanCount: number
}

export interface SpanBudgetWindow {
	readonly startMs: number
	readonly endMs: number
}

const HOUR_MS = Num.multiply(SECONDS_PER_HOUR, 1000)

/**
 * Hourly counts minus the parts of the two boundary hours outside the window. An
 * in-progress last hour holds less than a full hour, so this errs toward running.
 */
const spansInWindow = (row: SpanVolumeRow, window: SpanBudgetWindow): number => {
	const startHourMs = Num.multiply(Math.floor(Num.divideUnsafe(window.startMs, HOUR_MS)), HOUR_MS)
	const endHourMs = Num.multiply(Math.floor(Num.divideUnsafe(window.endMs, HOUR_MS)), HOUR_MS)
	const before = Num.divideUnsafe(Num.subtract(window.startMs, startHourMs), HOUR_MS)
	const after = Num.divideUnsafe(Num.subtract(Num.sum(endHourMs, HOUR_MS), window.endMs), HOUR_MS)
	return Num.ReducerMax.combine(
		0,
		Num.subtract(
			Num.subtract(row.spanCount, Num.multiply(row.firstHourSpanCount, before)),
			Num.multiply(row.lastHourSpanCount, after),
		),
	)
}

export function rawBreakdownSpanVerdict(
	rows: ReadonlyArray<SpanVolumeRow>,
	filter: SpanBudgetFilter,
	window: SpanBudgetWindow,
	budget: number = MAX_RAW_BREAKDOWN_SPANS,
): SpanBudgetVerdict {
	const matches = serviceMatcher(filter)
	const estimatedSpans = Num.round(
		Arr.reduce(rows, 0, (total, row) =>
			matches(row.serviceName) ? Num.sum(total, spansInWindow(row, window)) : total,
		),
		0,
	)
	const rangeSeconds = Num.divideUnsafe(Num.subtract(window.endMs, window.startMs), 1000)
	if (estimatedSpans <= budget) return { estimatedSpans }

	// Multiply first: `budget / (spans / hours)` lands on 59.999… for an exact 60.
	const fittingHours = Math.floor(
		Num.divideUnsafe(
			Num.divideUnsafe(Num.multiply(budget, rangeSeconds), SECONDS_PER_HOUR),
			estimatedSpans,
		),
	)
	const narrower =
		fittingHours >= 1
			? `Narrow the time range to ${formatRangeSeconds(Num.multiply(fittingHours, SECONDS_PER_HOUR))} or less`
			: "Narrow the time range to under an hour"
	return {
		estimatedSpans,
		exceeded: {
			message: "Breakdown would scan too many spans",
			details: [
				`This window holds about ${compactCount(estimatedSpans)} spans for the selected services; a breakdown over raw spans can aggregate about ${compactCount(budget)} before it times out`,
				`${narrower}, or filter to fewer services`,
			],
			...(fittingHours >= 1
				? { fittingRangeSeconds: Num.multiply(fittingHours, SECONDS_PER_HOUR) }
				: undefined),
		},
	}
}
