import {
	type BreakdownRowKind,
	asFiniteNumber,
	type BreakdownRow,
	cellText,
	pickValueField,
	toBreakdownRows,
} from "./series/breakdown-rows"
import { resolveSeriesColors } from "@maple/ui/lib/semantic-series-colors"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"

// The funnel chart's stage derivation: rows folded into stages, grouped rows into one bar
// per group.

export interface StageGroup {
	readonly name: string
	readonly color: string
	readonly value: number
	readonly widthPct: number
	readonly pctOfFirst: number
}

export interface Stage extends BreakdownRow {
	readonly color: string
	readonly widthPct: number
	readonly pctOfFirst: number
	readonly pctOfPrev: number | null
	readonly groups: ReadonlyArray<StageGroup>
}

const BAR_MIN_PCT = 0.04

/** `dropTrailingZeroRows`: keep one zero stage right after the last non-zero one. */
export const dropTrailingZeroRows = <T extends BreakdownRow>(rows: ReadonlyArray<T>): ReadonlyArray<T> => {
	const end = Option.match(
		Arr.findLastIndex(rows, (row) => row.value > 0),
		{ onNone: () => 1, onSome: (lastNonZero) => Num.sum(lastNonZero, 2) },
	)
	return rows.slice(0, Num.ReducerMin.combine(rows.length, end))
}

type Row = Readonly<Record<string, unknown>>
type GroupedStage = BreakdownRow & { readonly byGroup: ReadonlyMap<string, number> }

const isGroupedRow = (row: Row): boolean => typeof row.group === "string"

const toGroupedStages = (source: ReadonlyArray<Row>, valueField: string) => {
	const groups = [...new Set(Arr.map(source, (row) => String(row.group)))]
	const order: Array<string> = []
	const byName = new Map<string, { unnamed: boolean; value: number; byGroup: Map<string, number> }>()
	Arr.forEach(source, (row) => {
		const raw = Str.trim(cellText(row.name))
		const name = raw === "" ? "(no value)" : raw
		const existing = byName.get(name)
		const stage = existing ?? { unnamed: raw === "", value: 0, byGroup: new Map<string, number>() }
		if (existing === undefined) {
			byName.set(name, stage)
			order.push(name)
		}
		const value = asFiniteNumber(row[valueField])
		const group = String(row.group)
		stage.byGroup.set(group, Num.sum(stage.byGroup.get(group) ?? 0, value))
		stage.value = Num.sum(stage.value, value)
	})
	const stages: ReadonlyArray<GroupedStage> = Arr.flatMap(order, (name) => {
		const stage = byName.get(name)
		return stage === undefined ? [] : [{ name, ...stage }]
	})
	return { stages, groups }
}

export type FunnelStages = Readonly<{
	stages: ReadonlyArray<Stage>
	legend: ReadonlyArray<{ readonly name: string; readonly color: string }>
}>

const groupedFunnel = (source: ReadonlyArray<Row>, valueField: string): FunnelStages => {
	const { stages: folded, groups } = toGroupedStages(source, valueField)
	const rows = dropTrailingZeroRows(folded)
	const max = Arr.reduce(rows, 0, (acc, r) => Num.ReducerMax.combine(acc, r.value))
	const first = rows[0]
	if (max <= 0 || first === undefined) return { stages: [], legend: [] }
	const groupMax = Arr.reduce(rows, 0, (acc, r) =>
		Num.ReducerMax.combineAll([acc, ...Arr.map(groups, (group) => r.byGroup.get(group) ?? 0)]),
	)
	const colors = resolveSeriesColors(groups)
	return {
		legend: Arr.map(groups, (name) => ({ name, color: colors.get(name) ?? "" })),
		stages: Arr.map(rows, (row, idx): Stage => {
			const prev = rows[Num.decrement(idx)]?.value
			return {
				name: row.name,
				unnamed: row.unnamed,
				value: row.value,
				color: "",
				widthPct: Num.ReducerMax.combine(BAR_MIN_PCT, Num.divideUnsafe(row.value, max)),
				pctOfFirst: first.value > 0 ? Num.divideUnsafe(row.value, first.value) : 0,
				pctOfPrev:
					idx === 0 || prev === undefined || prev <= 0 ? null : Num.divideUnsafe(row.value, prev),
				groups: Arr.map(groups, (group): StageGroup => {
					const value = row.byGroup.get(group) ?? 0
					const groupFirst = first.byGroup.get(group) ?? 0
					return {
						name: group,
						color: colors.get(group) ?? "",
						value,
						widthPct:
							groupMax > 0
								? Num.ReducerMax.combine(
										value > 0 ? BAR_MIN_PCT : 0,
										Num.divideUnsafe(value, groupMax),
									)
								: 0,
						pctOfFirst: groupFirst > 0 ? Num.divideUnsafe(value, groupFirst) : 0,
					}
				}),
			}
		}),
	}
}

export const funnelStages = (source: ReadonlyArray<Row>, rowKind?: BreakdownRowKind): FunnelStages => {
	const valueField = pickValueField(source)
	const grouped = Arr.filter(source, isGroupedRow)
	if (grouped.length > 0 && grouped.length === source.length) return groupedFunnel(grouped, valueField)
	const rows = dropTrailingZeroRows(toBreakdownRows(source, valueField, rowKind))
	const max = Arr.reduce(rows, 0, (acc, r) => Num.ReducerMax.combine(acc, r.value))
	const first = rows[0]?.value ?? 0
	if (max <= 0) return { stages: [], legend: [] }
	const colors = resolveSeriesColors(Arr.map(rows, (row) => row.name))
	return {
		legend: [],
		stages: Arr.map(rows, (row, idx): Stage => {
			const prev = rows[Num.decrement(idx)]?.value
			return {
				...row,
				color: colors.get(row.name) ?? "",
				widthPct: Num.ReducerMax.combine(BAR_MIN_PCT, Num.divideUnsafe(row.value, max)),
				pctOfFirst: first > 0 ? Num.divideUnsafe(row.value, first) : 0,
				pctOfPrev:
					idx === 0 || prev === undefined || prev <= 0 ? null : Num.divideUnsafe(row.value, prev),
				groups: [],
			}
		}),
	}
}
