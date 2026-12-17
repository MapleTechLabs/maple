import { CLOUDFLARE_BREAKDOWN_OTHER_KEY } from "@maple/domain/cloud-platform"
import { BREAKDOWN_OTHER_LABEL } from "../lib/cloudflare-constants"
import { OTHER_COLOR } from "@maple/ui/lib/colors"
import { resolveSeriesColors } from "@maple/ui/lib/semantic-series-colors"
import { type ChartSpec, specCache } from "./chart-spec"
import { type LongRow, transformRows } from "./infra-metric-series"
import { resolveColor, type ThemeColors } from "./theme-colors"
import { Number as Num, Array as Arr, Order, Record as Rec, String as Str, Option } from "effect"

// The stacked breakdown chart's data side: the tail fold, the stack order and the palette, resolved for
// the canvas. The card and legend are the page's.

export type StackedBreakdownSpec = Extract<ChartSpec, { readonly _tag: "StackedBreakdown" }>

/** Series ceiling for a dimension with no fixed vocabulary. */
const MAX_SERIES = 6

/** The pooled-tail sentinel is a wire value, never a label. */
export const breakdownSeriesLabel = (name: string) =>
	name === CLOUDFLARE_BREAKDOWN_OTHER_KEY ? BREAKDOWN_OTHER_LABEL : name

/** `foldTail`: cap an open vocabulary at `MAX_SERIES`, pooling the rest into one `other` per bucket. */
const foldTail = (rows: ReadonlyArray<LongRow>): ReadonlyArray<LongRow> => {
	const totals = Arr.reduce(rows, new Map<string, number>(), (acc, row) =>
		acc.set(row.attributeValue, Num.sum(acc.get(row.attributeValue) ?? 0, row.value)),
	)
	if (totals.size <= Num.increment(MAX_SERIES)) return rows
	const keep = new Set(
		Arr.map(
			Arr.sort(
				totals.entries(),
				Order.flip(Order.mapInput(Order.Number, (entry: readonly [string, number]) => entry[1])),
			).slice(0, MAX_SERIES),
			([name]) => name,
		),
	)
	const pooled = Arr.reduce(
		Arr.filter(rows, (row) => !keep.has(row.attributeValue)),
		new Map<string, number>(),
		(acc, row) => acc.set(row.bucket, Num.sum(acc.get(row.bucket) ?? 0, row.value)),
	)
	return [
		...Arr.filter(rows, (row) => keep.has(row.attributeValue)),
		...Arr.map([...pooled], ([bucket, value]) => ({
			bucket,
			attributeValue: CLOUDFLARE_BREAKDOWN_OTHER_KEY,
			value,
		})),
	]
}

export type StackedBreakdownOptions = Readonly<{
	rows: ReadonlyArray<LongRow>
	/** Fixed colours (CSS values) for a closed vocabulary. */
	colors: Readonly<Record<string, string>>
	/** Fixed stack order; unlisted series append after, alphabetically. */
	order: ReadonlyArray<string>
	theme: ThemeColors
	timeZone: string
	gradientPrefix: string
	unit?: StackedBreakdownSpec["unit"]
	showTotal?: boolean
	xDomainMs?: readonly [number, number]
	marginLeft?: number
	breaks?: ReadonlyArray<string>
	marginTop?: number | undefined
}>

export type StackedBreakdown = Readonly<{
	spec: StackedBreakdownSpec
	/** Series in stack order with their unresolved colour, for the card's legend. */
	legend: ReadonlyArray<Readonly<{ name: string; label: string; color: string }>>
	isEmpty: boolean
}>

const buildBreakdown = (options: StackedBreakdownOptions): StackedBreakdown => {
	const bounded = options.order.length > 0 ? options.rows : foldTail(options.rows)
	const transformed = transformRows(bounded)
	const rank = new Map(Arr.map(options.order, (name, index) => [name, index]))
	const rankOf = (name: string) =>
		name === CLOUDFLARE_BREAKDOWN_OTHER_KEY
			? Number.MAX_SAFE_INTEGER
			: (rank.get(name) ?? options.order.length)
	const series = Arr.sort(
		transformed.series,
		Order.combine(Order.mapInput(Order.Number, rankOf), (a: string, b: string) =>
			Str.localeCompare(b)(a),
		),
	)
	const identityColors = resolveSeriesColors(
		Arr.filter(
			series,
			(name) => options.colors[name] === undefined && name !== CLOUDFLARE_BREAKDOWN_OTHER_KEY,
		),
	)
	const paletteOf = (name: string) =>
		options.colors[name] ??
		(name === CLOUDFLARE_BREAKDOWN_OTHER_KEY ? OTHER_COLOR : (identityColors.get(name) ?? OTHER_COLOR))
	const legend = Arr.map(series, (name) => ({
		name,
		label: breakdownSeriesLabel(name),
		color: paletteOf(name),
	}))
	return {
		legend,
		isEmpty: transformed.data.length === 0,
		spec: {
			_tag: "StackedBreakdown",
			rows: bounded,
			series,
			labels: Rec.fromEntries(Arr.map(legend, ({ name, label }) => [name, label])),
			colors: Rec.fromEntries([
				...Arr.map(legend, ({ name, color }) => [name, resolveColor(options.theme, color)] as const),
				["border", resolveColor(options.theme, "--border")],
				["background", resolveColor(options.theme, "--background")],
			]),
			timeZone: options.timeZone,
			gradientPrefix: options.gradientPrefix,
			...Option.match(Option.fromUndefinedOr(options.unit), {
				onNone: () => undefined,
				onSome: (unit) => ({ unit }),
			}),
			...Option.match(Option.fromUndefinedOr(options.showTotal), {
				onNone: () => undefined,
				onSome: (showTotal) => ({ showTotal }),
			}),
			...Option.match(Option.fromUndefinedOr(options.xDomainMs), {
				onNone: () => undefined,
				onSome: (xDomainMs) => ({ xDomainMs: [...xDomainMs] }),
			}),
			...Option.match(Option.fromUndefinedOr(options.marginLeft), {
				onNone: () => undefined,
				onSome: (marginLeft) => ({ marginLeft }),
			}),
			...Option.match(Option.fromUndefinedOr(options.breaks), {
				onNone: () => undefined,
				onSome: (breaks) => ({ breaks: [...breaks] }),
			}),
			...Option.match(Option.fromUndefinedOr(options.marginTop), {
				onNone: () => undefined,
				onSome: (marginTop) => ({ marginTop }),
			}),
		},
	}
}

const cachedBreakdown = specCache(
	(rows: StackedBreakdownOptions["rows"], rest: Omit<StackedBreakdownOptions, "rows">) =>
		buildBreakdown({ ...rest, rows }),
)

/** The chart over `options`; a re-render over the same rows array (a hover) gets the same spec back. */
export const stackedBreakdown = (options: StackedBreakdownOptions): StackedBreakdown => {
	const { rows, ...rest } = options
	return cachedBreakdown(rows, rest)
}
